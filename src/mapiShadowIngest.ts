import { createHash, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { readMapiRecord, MapiRecordError, type MapiRecord } from './mapiRecord.js';
import { compareRecordWithPug, type ShadowContext, type ShadowReport } from './mapiShadowCompare.js';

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
 * uploader states them in headers; the record's own header must not
 * contradict PUG (its match_id, when the server was given one, and its map).
 * From API 0.8 the record header also carries attempt and map_ordinal; the
 * shadow report compares them, the route does not refuse on them.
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

export async function mapiShadowRoutes(app: FastifyInstance, opts: ShadowRouteOptions): Promise<void> {
  const token = opts.token?.trim() ?? '';
  if (!opts.enabled || !token) return; // disabled: the route does not exist
  const store = opts.store ?? new MemoryShadowStore();
  const now = opts.now ?? (() => new Date());
  const want = sha256(token);

  await app.register(async (r) => {
    r.addContentTypeParser('application/octet-stream', { parseAs: 'buffer', bodyLimit: SHADOW_BODY_LIMIT }, (_req, body, done) => done(null, body));
    // Auth before the body is read, so an unauthenticated caller cannot make the site buffer 16 MB.
    r.addHook('onRequest', async (req, reply) => {
      const got = req.headers['x-mapi-shadow-token'];
      if (typeof got !== 'string' || !timingSafeEqual(sha256(got), want)) return reply.code(404).send({ error: 'not found' });
    });

    r.post(SHADOW_ROUTE, { bodyLimit: SHADOW_BODY_LIMIT }, async (req, reply) => {
      const h = req.headers;
      const matchId = intHeader(h, 'x-mapi-match', 1, 2 ** 31 - 1);
      const attempt = intHeader(h, 'x-mapi-attempt', 1, 1000);
      const mapOrdinal = intHeader(h, 'x-mapi-map', 0, 63);
      const half = intHeader(h, 'x-mapi-half', 1, 2) as 1 | 2 | null;
      const final = header(h, 'x-mapi-final');
      const bodySha = header(h, 'x-mapi-sha256')?.toLowerCase() ?? null;
      if (matchId === null || attempt === null || mapOrdinal === null || half === null) {
        return reply.code(400).send({ error: 'x-mapi-match, x-mapi-attempt, x-mapi-map and x-mapi-half are required integers (half 1 or 2)' });
      }
      if (final !== 'complete' && final !== 'partial') return reply.code(400).send({ error: "x-mapi-final must be 'complete' or 'partial'" });
      if (!bodySha || !/^[0-9a-f]{64}$/.test(bodySha)) return reply.code(400).send({ error: 'x-mapi-sha256 must be the body sha256 (hex)' });
      const body = req.body;
      if (!(body instanceof Uint8Array) || body.byteLength === 0) return reply.code(400).send({ error: 'body must be the record bytes (application/octet-stream)' });
      const digest = sha256(body).toString('hex');
      if (digest !== bodySha) return reply.code(400).send({ error: 'body does not match x-mapi-sha256' });

      const key: ShadowSlotKey = { matchId, attempt, mapOrdinal, half };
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
      if (rec.header?.matchId && rec.header.matchId !== wantRecordId) {
        return reply.code(409).send({ error: 'the record header names another match', record: rec.header.matchId });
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
