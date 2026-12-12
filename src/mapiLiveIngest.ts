import { createHash, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { BOX_HEADER, BOX_SIGNATURE_HEADER, type BoxKeyring, isBoxId } from './mapiBoxKeys.js';
import { LIVE_FILE_MAX_BYTES, MapiLiveFeed, type LiveEvent, type LiveGuard } from './mapiLiveFeed.js';
import type { ShadowContext } from './mapiShadowCompare.js';
import type { ShadowSlotKey } from './mapiShadowIngest.js';

/**
 * The live feed's routes (docs/mapi-shadow-ingest.md, "Live feed").
 * DISABLED BY DEFAULT: src/server.ts registers them only when
 * MAPI_LIVE_INGEST is exactly '1', MAPI_LIVE_TOKEN is not empty and a box
 * secret is configured (src/mapiBoxKeys.ts). A live chunk is always signed;
 * there is no token-only form.
 *
 * POST /api/mapi/live-chunk   (protocol mapi-live-v1, from the box sidecar)
 *
 *   body: the next bytes of the growing .mapirec.part, at most 256 KiB
 *   x-mapi-live-token    transport secret; wrong or missing is a 404
 *   x-mapi-server        the box id
 *   x-mapi-match, x-mapi-attempt, x-mapi-map, x-mapi-half   the slot
 *   x-mapi-file-started  the <unix> of the .part name (a restarted round is a new file)
 *   x-mapi-offset        byte offset of this chunk in the file
 *   x-mapi-sha256        sha256 of the body
 *   x-mapi-sent-ms       the sender's wall clock, ms
 *   x-mapi-signature     sha256=<HMAC-SHA256(the box's secret, liveSigningString())>
 *
 * Checks, in order: the token (404), the headers (400), the signature with
 * the box's own secret (401; an unknown box gets the same answer), the
 * sender's clock within 60 s of the site's (401, bounds a replay), the
 * offset against the stored length (409 with `stored`, so the sidecar
 * resumes there; a chunk the site already has is 200 duplicate), the body
 * against its sha256 (400), the decode (422: the first bytes must be a
 * MAPIREC1 record with a schema frame), then the identity (409: the record
 * names another match or map; 404: PUG does not know the match).
 *
 * The signature and the clock are checked before the body is read.
 *
 * GET /api/mapi/live                      the feeds being written, by public id
 * GET /api/mapi/live/:publicId/events     the newest public events as JSON (?after=<cursor>)
 * GET /api/mapi/live/:publicId/stream     the same as Server-Sent Events, as they arrive
 *
 * The GET routes serve the public audience only (src/mapiLiveFeed.ts lists
 * what that is). Nothing here writes to PUG: the feed is memory, and PUG is
 * read through the same read-only lookup as the shadow upload.
 */

export const LIVE_ROUTE = '/api/mapi/live-chunk';
export const LIVE_PUBLIC_PREFIX = '/api/mapi/live';
export const LIVE_TOKEN_HEADER = 'x-mapi-live-token';
export const LIVE_CHUNK_MAX_BYTES = 256 * 1024;
export const LIVE_CLOCK_SKEW_MS = 60_000;
export const LIVE_MAX_STREAMS = 512;
/** A viewer that has this much unsent is cut off (it reconnects with its cursor). */
export const LIVE_STREAM_BACKLOG_BYTES = 1024 * 1024;

export interface LiveChunkHeaders {
  box: string;
  key: ShadowSlotKey;
  fileStarted: number;
  offset: number;
  length: number;
  sha256: string;
  sentMs: number;
}

/**
 * The string a box signs for one chunk:
 *
 *   mapi-live-v1\n<server>\n<match>\n<attempt>\n<map>\n<half>\n<file_started>\n<offset>\n<length>\n<sha256>\n<sent_ms>
 *
 * integers in plain decimal, the sha256 in lowercase hex. It binds the box,
 * the slot, the file, the place in the file, the exact bytes and the time.
 */
export function liveSigningString(h: LiveChunkHeaders): string {
  return ['mapi-live-v1', h.box, h.key.matchId, h.key.attempt, h.key.mapOrdinal, h.key.half, h.fileStarted, h.offset, h.length, h.sha256.toLowerCase(), h.sentMs].join('\n');
}

export interface LiveRouteOptions {
  /** Must be true to register anything. Default false. */
  enabled?: boolean;
  /** Shared transport secret the sidecar sends as x-mapi-live-token. No token, no route. */
  token?: string | null;
  /** The box secrets. Null, or a keyring with nothing in it: no route. */
  boxKeys: BoxKeyring | null;
  feed?: MapiLiveFeed;
  /** The same read-only lookup the shadow upload uses; null for a match PUG does not know. */
  pugContext: (key: ShadowSlotKey) => Pick<ShadowContext, 'expectedMap' | 'expectedRecordMatchId'> | null;
  now?: () => number;
  /** False: only the ingest route, no public GET routes. Default true. */
  publicRoutes?: boolean;
}

type Headers = Record<string, string | string[] | undefined>;
const sha256 = (b: Uint8Array | string) => createHash('sha256').update(b).digest();
const text = (h: Headers, name: string): string | null => { const v = h[name]; return typeof v === 'string' ? v.trim() : null; };
function int(h: Headers, name: string, min: number, max: number): number | null {
  const v = text(h, name);
  if (v === null || !/^\d{1,15}$/.test(v)) return null;
  const n = Number(v);
  return n >= min && n <= max ? n : null;
}

/** The chunk headers, checked; a string is the 400 message. */
export function liveChunkHeaders(h: Headers): LiveChunkHeaders | string {
  const box = text(h, BOX_HEADER);
  const matchId = int(h, 'x-mapi-match', 1, 2 ** 31 - 1);
  const attempt = int(h, 'x-mapi-attempt', 1, 1000);
  const mapOrdinal = int(h, 'x-mapi-map', 0, 63);
  const half = int(h, 'x-mapi-half', 1, 2) as 1 | 2 | null;
  const fileStarted = int(h, 'x-mapi-file-started', 1, 2 ** 40);
  const offset = int(h, 'x-mapi-offset', 0, LIVE_FILE_MAX_BYTES);
  const length = int(h, 'content-length', 0, Number.MAX_SAFE_INTEGER);
  const sha = text(h, 'x-mapi-sha256')?.toLowerCase() ?? null;
  const sentMs = int(h, 'x-mapi-sent-ms', 1, 2 ** 50);
  if (!isBoxId(box)) return `${BOX_HEADER} must be the box id`;
  if (matchId === null || attempt === null || mapOrdinal === null || half === null) return 'x-mapi-match, x-mapi-attempt, x-mapi-map and x-mapi-half are required integers (half 1 or 2)';
  if (fileStarted === null || offset === null || sentMs === null) return 'x-mapi-file-started, x-mapi-offset and x-mapi-sent-ms are required integers';
  if (length === null || length === 0) return 'content-length is required and the body must not be empty';
  if (!sha || !/^[0-9a-f]{64}$/.test(sha)) return 'x-mapi-sha256 must be the body sha256 (hex)';
  return { box, key: { matchId, attempt, mapOrdinal, half }, fileStarted, offset, length, sha256: sha, sentMs };
}

export async function mapiLiveRoutes(app: FastifyInstance, opts: LiveRouteOptions): Promise<void> {
  const token = opts.token?.trim() ?? '';
  const keys = opts.boxKeys;
  if (!opts.enabled || !token || !keys || keys.mode === 'none') return; // disabled: the routes do not exist
  const feed = opts.feed ?? new MapiLiveFeed();
  const now = opts.now ?? Date.now;
  const want = sha256(token);
  const checked = new WeakMap<object, LiveChunkHeaders>();
  // What PUG expects of each file being fed, looked up once at its first chunk.
  const expect = new Map<string, { recordId: string; map: string | undefined }>();
  const fileKey = (h: LiveChunkHeaders) => `${h.key.matchId}:${h.key.attempt}:${h.key.mapOrdinal}:${h.key.half}:${h.fileStarted}`;

  await app.register(async (r) => {
    r.addContentTypeParser('application/octet-stream', { parseAs: 'buffer', bodyLimit: LIVE_CHUNK_MAX_BYTES }, (_req, body, done) => done(null, body));
    r.addHook('onRequest', async (req, reply) => {
      const got = req.headers[LIVE_TOKEN_HEADER];
      if (typeof got !== 'string' || !timingSafeEqual(sha256(got), want)) return reply.code(404).send({ error: 'not found' });
      const h = liveChunkHeaders(req.headers);
      if (typeof h === 'string') return reply.code(400).send({ error: h });
      if (h.length > LIVE_CHUNK_MAX_BYTES) return reply.code(413).send({ error: `a chunk is at most ${LIVE_CHUNK_MAX_BYTES} bytes` });
      const v = keys.verify(h.box, liveSigningString(h), req.headers[BOX_SIGNATURE_HEADER]);
      // One answer for an unknown box and a wrong signature.
      if (!v.ok) return reply.code(401).send({ error: `missing or invalid ${BOX_SIGNATURE_HEADER}` });
      if (Math.abs(now() - h.sentMs) > LIVE_CLOCK_SKEW_MS) return reply.code(401).send({ error: 'x-mapi-sent-ms is too far from the site clock' });
      checked.set(req, h);
    });

    r.post(LIVE_ROUTE, { bodyLimit: LIVE_CHUNK_MAX_BYTES }, async (req, reply) => {
      const h = checked.get(req);
      if (!h) return reply.code(401).send({ error: `missing or invalid ${BOX_SIGNATURE_HEADER}` });
      const body = req.body;
      if (!(body instanceof Uint8Array) || body.byteLength !== h.length) return reply.code(400).send({ error: 'body must be the chunk bytes (application/octet-stream) of the signed length' });

      const fk = fileKey(h);
      let exp = expect.get(fk);
      if (!exp && h.offset === 0) {
        const ctx = opts.pugContext(h.key);
        if (!ctx) return reply.code(404).send({ error: 'PUG does not know this match or map' });
        exp = { recordId: ctx.expectedRecordMatchId ?? String(h.key.matchId), map: ctx.expectedMap ?? undefined };
      }
      // The identity rule of the shadow upload, on the frames as they come:
      // the header, or a later record.match_identity, must not name another match.
      const guard: LiveGuard = ({ header }, frames) => {
        if (!exp) return null;
        if (header?.matchId && header.matchId !== exp.recordId) return 'the record header names another match';
        for (const f of frames) {
          if (f.decoded && f.name === 'record.match_identity' && typeof f.value?.match_id === 'string' && f.value.match_id !== '' && f.value.match_id !== exp.recordId) {
            return 'record.match_identity names another match';
          }
        }
        if (header?.map && exp.map && header.map.toLowerCase() !== exp.map.toLowerCase()) return 'the record header names another map';
        return null;
      };

      const res = feed.append({ ...h.key, box: h.box, fileStarted: h.fileStarted, offset: h.offset, sha256: h.sha256, bytes: body }, guard);
      if (res.ok) {
        if (exp && !expect.has(fk)) {
          expect.set(fk, exp);
          // Bounded: the oldest files' expectations go first.
          while (expect.size > 256) expect.delete(expect.keys().next().value as string);
        }
        return reply.send({ ok: true, duplicate: res.duplicate, stored: res.stored, frames: res.frames, ended: res.ended, feed: res.publicId });
      }
      const status = res.code === 'sha' ? 400 : res.code === 'unreadable' ? 422 : 409;
      return reply.code(status).send({ error: res.error, code: res.recordCode ?? res.code, stored: res.stored });
    });
  });

  if (opts.publicRoutes === false) return;
  let streams = 0;
  // Open streams are ended when the server closes, so a viewer never holds a shutdown.
  const openStreams = new Set<() => void>();
  app.addHook('preClose', async () => { for (const end of [...openStreams]) end(); });
  const after = (v: unknown): number => {
    const n = typeof v === 'string' && /^\d{1,15}$/.test(v) ? Number(v) : 0;
    return Number.isSafeInteger(n) ? n : 0;
  };

  app.get(LIVE_PUBLIC_PREFIX, async () => ({
    delayMs: feed.delayMs,
    feeds: feed.list().map((f) => ({ publicId: f.publicId, matchId: f.matchId, map: f.map, startedAt: f.startedAt, lastAt: f.lastAt, cursor: f.cursor, files: f.files })),
  }));

  app.get<{ Params: { publicId: string }; Querystring: { after?: string } }>(`${LIVE_PUBLIC_PREFIX}/:publicId/events`, async (req, reply) => {
    const out = feed.events(req.params.publicId, 'public', after(req.query.after));
    if (!out) return reply.code(404).send({ error: 'no such live feed' });
    return reply.header('cache-control', 'no-store').send({ ...out, delayMs: feed.delayMs });
  });

  app.get<{ Params: { publicId: string }; Querystring: { after?: string } }>(`${LIVE_PUBLIC_PREFIX}/:publicId/stream`, (req, reply) => {
    const id = req.params.publicId;
    if (!feed.has(id)) return reply.code(404).send({ error: 'no such live feed' });
    if (streams >= LIVE_MAX_STREAMS) return reply.code(503).send({ error: 'too many live viewers' });
    const from = after(req.headers['last-event-id'] ?? req.query.after);
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', connection: 'keep-alive', 'x-accel-buffering': 'no' });
    streams++;
    let off: (() => void) | null = null;
    let ping: NodeJS.Timeout | null = null;
    let open = true;
    const end = () => {
      if (!open) return;
      open = false;
      streams--;
      openStreams.delete(end);
      off?.();
      if (ping) clearInterval(ping);
      res.end();
    };
    const write = (ev: LiveEvent) => {
      if (!open) return;
      if (res.writableLength > LIVE_STREAM_BACKLOG_BYTES) { end(); return; }
      res.write(`id: ${ev.n}\nevent: frame\ndata: ${JSON.stringify(ev)}\n\n`);
    };
    openStreams.add(end);
    res.write(`retry: 2000\n: mapi live feed, delay ${feed.delayMs} ms\n\n`);
    off = feed.subscribe(id, 'public', write, from);
    if (!open) off?.();
    ping = setInterval(() => { if (open) res.write(': ping\n\n'); }, 15_000);
    ping.unref();
    req.raw.on('close', end);
    res.on('error', end);
  });
}
