import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { readMapiRecord, MapiRecordError, type MapiRecord } from './mapiRecord.js';
import { compareRecordWithPug, recordIdentity, type ShadowContext, type ShadowReport } from './mapiShadowCompare.js';

/**
 * Private shadow upload of Mod API match records. DISABLED BY DEFAULT:
 * src/server.ts registers it only when MAPI_SHADOW_INGEST is exactly '1' and
 * MAPI_SHADOW_TOKEN is not empty. Contract: docs/mapi-shadow-ingest.md.
 *
 * Owner decision 4 (MOD-API-PLAYBOOK.md): the PUG dump stays the authority.
 * This route writes only to its own ShadowStore (in memory by default; the
 * server gives it src/mapiShadowStore.ts, a SQLite file of its own) and reads
 * PUG only through the injected `pugContext` lookup (the server gives it
 * src/mapiShadowPugContext.ts, whose statements are checked read-only). It
 * has no database handle, and nothing it stores is read by a score, a
 * ranking or a result.
 *
 * Identity: one upload slot per (match, attempt, map ordinal, half). The
 * uploader states them in headers; the record must not contradict PUG: its
 * header map, and the match it names (the header's match_id, or for a map
 * already running when the id was named, its record.match_identity frames).
 * From API 0.8 the record header also carries attempt and map_ordinal; the
 * shadow report compares them, the route does not refuse on them.
 *
 * Signing (optional, `hmacSecret`, MAPI_SHADOW_HMAC_SECRET): x-mapi-signature
 * is HMAC-SHA256 over shadowSigningString() (the slot, the final tag and the
 * body sha256), checked before the body is read; missing or wrong is a 401.
 * Unset, the route is token-only exactly as before.
 *
 * Idempotency, per slot:
 *   same bytes again              -> 200, duplicate: true (nothing changes)
 *   partial, then bytes extending -> 200, superseded: true (a later flush of
 *     it (the old file is a prefix)    the same file; complete or still partial)
 *   anything else                 -> 409 (a complete slot is final; a partial
 *                                    slot only grows)
 *
 * Complete vs partial: the uploader says which it believes (x-mapi-final);
 * the decoded file must agree. `complete` is accepted only when the file
 * reads complete by the API 0.8 rule (FOR-PUG.md section 6; the C++ and
 * Python readers' rule): its schema lists record.end, its last frame is a
 * whole record.end, and that frame's count equals the frames before it. A
 * claimed-complete file that reads partial (cut between frames, cut inside a
 * frame, anything after the end frame, a wrong count) or unknown (written
 * before 0.8: no record.end row) is refused (422): fail closed, never stored
 * as complete. A claimed-partial file that decodes complete is stored as
 * partial (the uploader knows the map was still running).
 */

export const SHADOW_ROUTE = '/api/mapi/shadow-record';
export const SHADOW_BODY_LIMIT = 16 * 1024 * 1024;

export type ShadowFinal = 'complete' | 'partial';

export interface ShadowSlotKey { matchId: number; attempt: number; mapOrdinal: number; half: 1 | 2 }

export interface ShadowUpload {
  key: ShadowSlotKey;
  sha256: string;
  size: number;
  /** The stored tag: 'complete' only when the uploader said so AND the file decodes complete. */
  final: ShadowFinal;
  bytes: Uint8Array;
  receivedAt: string;
  report: ShadowReport;
}

export interface ShadowStore {
  get(key: ShadowSlotKey): ShadowUpload | undefined;
  put(upload: ShadowUpload): void;
}

export const slotId = (k: ShadowSlotKey) => `${k.matchId}:${k.attempt}:${k.mapOrdinal}:${k.half}`;

/** The default store: process memory, gone on restart. The durable one is
 *  SqliteShadowStore (src/mapiShadowStore.ts): its own table in its own file,
 *  never a column on matches or match_rounds. */
export class MemoryShadowStore implements ShadowStore {
  private slots = new Map<string, ShadowUpload>();
  get(key: ShadowSlotKey) { return this.slots.get(slotId(key)); }
  put(u: ShadowUpload) { this.slots.set(slotId(u.key), u); }
  get size() { return this.slots.size; }
}

export interface ShadowRouteOptions {
  /** Must be true to register anything. Default false. */
  enabled?: boolean;
  /** Shared secret the uploader sends as x-mapi-shadow-token. No token, no route. */
  token?: string | null;
  store?: ShadowStore;
  /** Read-only lookup of what PUG knows for this slot, or null for a match
   *  PUG does not know (the upload is then refused). */
  /** Optional HMAC-SHA256 key. When set (not empty after trim) every upload
   *  must carry x-mapi-signature: sha256=<hex of shadowSignature()>, checked
   *  before the body is read; missing or wrong is a 401. Unset: token only. */
  hmacSecret?: string | null;
  pugContext: (key: ShadowSlotKey) => Omit<ShadowContext, 'matchId' | 'attempt' | 'mapOrdinal' | 'half'> | null;
  now?: () => Date;
}

const sha256 = (b: Uint8Array | string) => createHash('sha256').update(b).digest();

function header(h: Record<string, string | string[] | undefined>, name: string): string | null {
  const v = h[name];
  return typeof v === 'string' ? v.trim() : null;
}

function intHeader(h: Record<string, string | string[] | undefined>, name: string, min: number, max: number): number | null {
  const v = header(h, name);
  if (v === null || !/^\d{1,10}$/.test(v)) return null;
  const n = Number(v);
  return n >= min && n <= max ? n : null;
}

function isPrefix(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength > b.byteLength) return false;
  return Buffer.from(a.buffer, a.byteOffset, a.byteLength).equals(Buffer.from(b.buffer, b.byteOffset, a.byteLength));
}

export const SHADOW_SIGNATURE_HEADER = 'x-mapi-signature';

interface SlotHeaders { key: ShadowSlotKey; final: ShadowFinal; bodySha: string }

/** The slot headers, checked; a string is the 400 message. */
function slotHeaders(h: Record<string, string | string[] | undefined>): SlotHeaders | string {
  const matchId = intHeader(h, 'x-mapi-match', 1, 2 ** 31 - 1);
  const attempt = intHeader(h, 'x-mapi-attempt', 1, 1000);
  const mapOrdinal = intHeader(h, 'x-mapi-map', 0, 63);
  const half = intHeader(h, 'x-mapi-half', 1, 2) as 1 | 2 | null;
  const final = header(h, 'x-mapi-final');
  const bodySha = header(h, 'x-mapi-sha256')?.toLowerCase() ?? null;
  if (matchId === null || attempt === null || mapOrdinal === null || half === null) {
    return 'x-mapi-match, x-mapi-attempt, x-mapi-map and x-mapi-half are required integers (half 1 or 2)';
  }
  if (final !== 'complete' && final !== 'partial') return "x-mapi-final must be 'complete' or 'partial'";
  if (!bodySha || !/^[0-9a-f]{64}$/.test(bodySha)) return 'x-mapi-sha256 must be the body sha256 (hex)';
  return { key: { matchId, attempt, mapOrdinal, half }, final, bodySha };
}

/**
 * The string an uploader signs (docs/mapi-shadow-ingest.md, "Signing"):
 *
 *   mapi-shadow-v1\n<match>\n<attempt>\n<map>\n<half>\n<final>\n<sha256>
 *
 * integers in plain decimal, final as sent ('complete' or 'partial'), the
 * body's sha256 in lowercase hex. The route checks the body against that
 * sha256 before anything else reads it, so one signature binds the slot, the
 * final tag and the exact bytes: a signed upload cannot be replayed into
 * another slot, flipped from partial to complete, or given other bytes.
 */
export function shadowSigningString(key: ShadowSlotKey, final: ShadowFinal, bodySha256Hex: string): string {
  return ['mapi-shadow-v1', key.matchId, key.attempt, key.mapOrdinal, key.half, final, bodySha256Hex.toLowerCase()].join('\n');
}

/** HMAC-SHA256(secret, shadowSigningString(...)) in lowercase hex. The key is the
 *  secret's UTF-8 text as configured (trimmed), not bytes its hex spells. */
export function shadowSignature(secret: string, key: ShadowSlotKey, final: ShadowFinal, bodySha256Hex: string): string {
  return createHmac('sha256', secret.trim()).update(shadowSigningString(key, final, bodySha256Hex)).digest('hex');
}

/** True when `got` is `sha256=<64 hex>` equal to the expected signature. Never throws. */
function signatureOk(got: string | string[] | undefined, want: string): boolean {
  if (typeof got !== 'string') return false;
  const m = /^sha256=([0-9a-fA-F]{64})$/.exec(got.trim());
  if (!m) return false;
  return timingSafeEqual(Buffer.from(m[1].toLowerCase(), 'hex'), Buffer.from(want, 'hex'));
}

export async function mapiShadowRoutes(app: FastifyInstance, opts: ShadowRouteOptions): Promise<void> {
  const token = opts.token?.trim() ?? '';
  if (!opts.enabled || !token) return; // disabled: the route does not exist
  const store = opts.store ?? new MemoryShadowStore();
  const now = opts.now ?? (() => new Date());
  const want = sha256(token);
  const hmacSecret = opts.hmacSecret?.trim() ?? '';

  await app.register(async (r) => {
    r.addContentTypeParser('application/octet-stream', { parseAs: 'buffer', bodyLimit: SHADOW_BODY_LIMIT }, (_req, body, done) => done(null, body));
    // Auth before the body is read, so an unauthenticated caller cannot make the site buffer 16 MB.
    r.addHook('onRequest', async (req, reply) => {
      const got = req.headers['x-mapi-shadow-token'];
      if (typeof got !== 'string' || !timingSafeEqual(sha256(got), want)) return reply.code(404).send({ error: 'not found' });
      if (!hmacSecret) return;
      // Signed uploads: the signature covers the slot headers and the body's
      // sha256, so it is checked here too, before the body is read.
      const sh = slotHeaders(req.headers);
      if (typeof sh === 'string') return reply.code(400).send({ error: sh });
      if (!signatureOk(req.headers[SHADOW_SIGNATURE_HEADER], shadowSignature(hmacSecret, sh.key, sh.final, sh.bodySha))) {
        return reply.code(401).send({ error: `missing or invalid ${SHADOW_SIGNATURE_HEADER}` });
      }
    });

    r.post(SHADOW_ROUTE, { bodyLimit: SHADOW_BODY_LIMIT }, async (req, reply) => {
      const sh = slotHeaders(req.headers);
      if (typeof sh === 'string') return reply.code(400).send({ error: sh });
      const { key, final, bodySha } = sh;
      const { matchId, attempt, mapOrdinal, half } = key;
      const body = req.body;
      if (!(body instanceof Uint8Array) || body.byteLength === 0) return reply.code(400).send({ error: 'body must be the record bytes (application/octet-stream)' });
      const digest = sha256(body).toString('hex');
      if (digest !== bodySha) return reply.code(400).send({ error: 'body does not match x-mapi-sha256' });

      const prev = store.get(key);
      if (prev && prev.sha256 === digest) {
        return reply.send({ ok: true, slot: slotId(key), duplicate: true, superseded: false, final: prev.final, verdict: prev.report.verdict });
      }

      let rec: MapiRecord;
      try {
        rec = readMapiRecord(body, { maxBytes: SHADOW_BODY_LIMIT });
      } catch (err) {
        if (err instanceof MapiRecordError) return reply.code(422).send({ error: `unreadable record: ${err.message}`, code: err.code });
        throw err;
      }
      if (final === 'complete' && rec.completeness.status !== 'complete') {
        return reply.code(422).send({
          error: `claimed complete but the file reads ${rec.completeness.status}`,
          status: rec.completeness.status,
          reasons: rec.completeness.reasons,
        });
      }

      const ctx = opts.pugContext(key);
      if (!ctx) return reply.code(404).send({ error: 'PUG does not know this match or map' });
      const wantRecordId = ctx.expectedRecordMatchId ?? String(matchId);
      // The header's match id, or for a map already running when the id was
      // named, the record.match_identity frame's; any naming of another match refuses.
      const ident = recordIdentity(rec);
      const named = ident ? [ident.matchId, ...ident.others.map((o) => o.matchId)] : [];
      const wrong = named.find((id) => id !== wantRecordId);
      if (wrong !== undefined) {
        return reply.code(409).send({ error: `the record ${ident!.source === 'header' && wrong === ident!.matchId ? 'header' : 'record.match_identity'} names another match`, record: wrong });
      }
      if (rec.header?.map && ctx.expectedMap && rec.header.map.toLowerCase() !== ctx.expectedMap.toLowerCase()) {
        return reply.code(409).send({ error: 'the record header names another map', record: rec.header.map, pug: ctx.expectedMap });
      }

      let superseded = false;
      if (prev) {
        if (prev.final === 'complete') return reply.code(409).send({ error: 'this slot already holds a complete record with other bytes' });
        if (!isPrefix(prev.bytes, body)) return reply.code(409).send({ error: 'a partial record only grows: the new bytes do not extend the stored ones' });
        superseded = true;
      }

      const report = compareRecordWithPug(rec, { ...ctx, matchId, attempt, mapOrdinal, half });
      const stored: ShadowUpload = {
        key, sha256: digest, size: body.byteLength,
        final: final === 'complete' ? 'complete' : 'partial',
        bytes: new Uint8Array(body), receivedAt: now().toISOString(), report,
      };
      store.put(stored);
      return reply.send({ ok: true, slot: slotId(key), duplicate: false, superseded, final: stored.final, verdict: report.verdict });
    });
  });
}
