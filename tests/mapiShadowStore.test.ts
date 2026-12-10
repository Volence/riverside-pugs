import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SHADOW_ROUTE, mapiShadowRoutes, type ShadowSlotKey, type ShadowUpload } from '../src/mapiShadowIngest.js';
import { DEFAULT_SHADOW_MAX_AGE_DAYS, DEFAULT_SHADOW_MAX_BYTES, SHADOW_STORE_TABLE, SqliteShadowStore, shadowRetentionFromEnv, type ShadowRetention } from '../src/mapiShadowStore.js';
import { compareRecordWithPug } from '../src/mapiShadowCompare.js';
import { readMapiRecord } from '../src/mapiRecord.js';
import { buildRecord } from './helpers/mapiRecordBuild.js';

const TOKEN = 'test-shadow-token';
const MAP = 'l4d_vs_hospital01_apartment';
const KEY: ShadowSlotKey = { matchId: 4242, attempt: 1, mapOrdinal: 0, half: 2 };

let dir = '';
let file = '';
let app: FastifyInstance | null = null;
const stores: SqliteShadowStore[] = [];

beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'mapi-shadow-store-')); file = join(dir, 'sub', 'mapi-shadow.db'); });
afterEach(async () => {
  await app?.close(); app = null;
  for (const s of stores.splice(0)) { try { s.close(); } catch { /* already closed */ } }
  rmSync(dir, { recursive: true, force: true });
});

const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
const open = (path = file, retention?: ShadowRetention) => { const s = new SqliteShadowStore(path, retention); stores.push(s); return s; };

function uploadOf(bytes: Buffer, final: 'complete' | 'partial' = 'complete', key: ShadowSlotKey = KEY): ShadowUpload {
  const report = compareRecordWithPug(readMapiRecord(bytes), { ...key, expectedMap: MAP });
  return { key, sha256: sha(bytes), size: bytes.length, final, bytes: new Uint8Array(bytes), receivedAt: '2026-12-09T03:00:00.000Z', report };
}

/** A Fastify app with the route on, backed by a store on `file`. Closing the app does not close the store. */
async function serve(store: SqliteShadowStore) {
  await app?.close();
  app = Fastify();
  await app.register(mapiShadowRoutes, {
    enabled: true, token: TOKEN, store,
    pugContext: (k) => (k.matchId === 4242 ? { expectedMap: MAP, inventory: null } : null),
    now: () => new Date('2026-12-09T03:00:00Z'),
  });
  await app.ready();
  return app;
}

function upload(a: FastifyInstance, body: Buffer, h: Record<string, string> = {}) {
  return a.inject({
    method: 'POST', url: SHADOW_ROUTE, payload: body,
    headers: {
      'content-type': 'application/octet-stream', 'x-mapi-shadow-token': TOKEN,
      'x-mapi-match': '4242', 'x-mapi-attempt': '1', 'x-mapi-map': '0', 'x-mapi-half': '2',
      'x-mapi-final': 'complete', 'x-mapi-sha256': sha(body), ...h,
    },
  });
}

describe('SqliteShadowStore: a durable store in a file of its own', () => {
  it('creates its file (and directory) with exactly one table, and nothing of PUG', () => {
    const s = open();
    expect(s.size).toBe(0);
    s.close();
    const raw = new Database(file, { readonly: true });
    const tables = (raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as { name: string }[]).map((t) => t.name);
    raw.close();
    expect(tables).toEqual([SHADOW_STORE_TABLE]);
  });

  it('get of an empty slot is undefined; put then get returns the same upload, bytes and report included', () => {
    const s = open();
    expect(s.get(KEY)).toBeUndefined();
    const u = uploadOf(buildRecord({ header: { matchId: '4242' } }));
    s.put(u);
    const got = s.get(KEY)!;
    expect(got.key).toEqual(KEY);
    expect(got.sha256).toBe(u.sha256);
    expect(got.size).toBe(u.size);
    expect(got.final).toBe('complete');
    expect(got.receivedAt).toBe(u.receivedAt);
    expect(Buffer.from(got.bytes).equals(Buffer.from(u.bytes))).toBe(true);
    expect(got.report).toEqual(JSON.parse(JSON.stringify(u.report)));
    expect(got.report.authority).toBe('pug-dump');
    expect(s.size).toBe(1);
  });

  it('survives a close and reopen: the upload is still there, byte for byte', () => {
    const body = buildRecord();
    const first = open();
    first.put(uploadOf(body));
    first.close();
    const second = open();
    const got = second.get(KEY)!;
    expect(sha(got.bytes)).toBe(sha(body));
    expect(got.final).toBe('complete');
    expect(second.size).toBe(1);
  });

  it('one row per slot: a put on a held slot replaces it; other slots are untouched', () => {
    const s = open();
    const whole = buildRecord();
    const early = whole.subarray(0, whole.length - 20);
    s.put(uploadOf(Buffer.from(early), 'partial'));
    s.put(uploadOf(whole, 'complete', { ...KEY, half: 1 }));
    s.put(uploadOf(whole, 'complete', { ...KEY, attempt: 2 }));
    s.put(uploadOf(whole, 'complete', { ...KEY, mapOrdinal: 1 }));
    s.put(uploadOf(whole, 'complete', { ...KEY, matchId: 4243 }));
    expect(s.size).toBe(5);
    s.put(uploadOf(whole, 'complete'));
    expect(s.size).toBe(5);
    expect(s.get(KEY)!.final).toBe('complete');
    expect(s.get(KEY)!.size).toBe(whole.length);
    expect(s.list(4242).map((r) => `${r.key.matchId}:${r.key.attempt}:${r.key.mapOrdinal}:${r.key.half}`))
      .toEqual(['4242:1:0:1', '4242:1:0:2', '4242:1:1:2', '4242:2:0:2']);
    expect(s.list().length).toBe(5);
    expect(s.list(4243)[0]).toMatchObject({ final: 'complete', verdict: 'agree', size: whole.length });
  });

  it('refuses an upload whose size does not match its bytes, and a half or final outside the contract', () => {
    const s = open();
    const u = uploadOf(buildRecord());
    expect(() => s.put({ ...u, size: u.size + 1 })).toThrow(/does not match/);
    expect(() => s.put({ ...u, key: { ...KEY, half: 3 as unknown as 1 } })).toThrow();
    expect(() => s.put({ ...u, final: 'whole' as unknown as 'complete' })).toThrow();
    expect(s.size).toBe(0);
  });
});

describe('mapiShadowRoutes on the durable store: the contract holds across a restart', () => {
  it('stores once; after a restart the same bytes are a duplicate and other bytes on the complete slot are a 409', async () => {
    const body = buildRecord({ header: { matchId: '4242' } });
    let store = open();
    let a = await serve(store);
    const first = await upload(a, body);
    expect(first.statusCode).toBe(200);
    expect(first.json()).toMatchObject({ ok: true, slot: '4242:1:0:2', duplicate: false, superseded: false, final: 'complete', verdict: 'agree' });
    await a.close(); app = null;
    store.close();

    store = open();
    a = await serve(store);
    expect(store.size).toBe(1);
    const again = await upload(a, body);
    expect(again.statusCode).toBe(200);
    expect(again.json()).toMatchObject({ ok: true, duplicate: true, superseded: false, final: 'complete', verdict: 'agree' });
    const other = await upload(a, buildRecord({ header: { matchId: '4242', buildId: 'other' } }));
    expect(other.statusCode).toBe(409);
    expect(store.size).toBe(1);
    expect(sha(store.get(KEY)!.bytes)).toBe(sha(body));
    expect(store.get(KEY)!.receivedAt).toBe('2026-12-09T03:00:00.000Z');
  });

  it('a partial slot kept across a restart still only grows: superseded by an extension, 409 for anything else', async () => {
    const whole = buildRecord();
    const early = Buffer.from(whole.subarray(0, whole.length - 20));
    let store = open();
    let a = await serve(store);
    const p = await upload(a, early, { 'x-mapi-final': 'partial' });
    expect(p.json()).toMatchObject({ ok: true, final: 'partial', verdict: 'incomplete', superseded: false });
    await a.close(); app = null;
    store.close();

    store = open();
    a = await serve(store);
    const notExtending = await upload(a, buildRecord({ header: { buildId: 'x' } }), { 'x-mapi-final': 'partial' });
    expect(notExtending.statusCode).toBe(409);
    expect(store.get(KEY)!.size).toBe(early.length);
    const dupPartial = await upload(a, early, { 'x-mapi-final': 'partial' });
    expect(dupPartial.json()).toMatchObject({ duplicate: true, final: 'partial' });
    const done = await upload(a, whole);
    expect(done.statusCode).toBe(200);
    expect(done.json()).toMatchObject({ ok: true, superseded: true, final: 'complete', verdict: 'agree' });
    expect(store.size).toBe(1);
    expect(store.get(KEY)!.size).toBe(whole.length);
    const after = await upload(a, early, { 'x-mapi-final': 'partial' });
    expect(after.statusCode).toBe(409); // complete is final
  });

  it('nothing refused is stored: 400, 404, 409 and 422 leave the file empty', async () => {
    const store = open();
    const a = await serve(store);
    const whole = buildRecord();
    expect((await upload(a, whole, { 'x-mapi-sha256': '0'.repeat(64) })).statusCode).toBe(400);
    expect((await upload(a, whole, { 'x-mapi-half': '3' })).statusCode).toBe(400);
    expect((await upload(a, whole, { 'x-mapi-shadow-token': 'nope' })).statusCode).toBe(404);
    expect((await upload(a, whole, { 'x-mapi-match': '7' })).statusCode).toBe(404); // PUG does not know it
    expect((await upload(a, buildRecord({ header: { matchId: '9999' } }))).statusCode).toBe(409);
    expect((await upload(a, buildRecord({ header: { map: 'l4d_vs_farm01_hilltop' } }))).statusCode).toBe(409);
    expect((await upload(a, Buffer.from('not a record at all'))).statusCode).toBe(422);
    const cut = await upload(a, Buffer.from(whole.subarray(0, whole.length - 3)));
    expect(cut.statusCode).toBe(422);
    expect(cut.json()).toMatchObject({ status: 'partial' });
    const old = await upload(a, buildRecord({ api: '0.7' }));
    expect(old.statusCode).toBe(422);
    expect(old.json()).toMatchObject({ status: 'unknown' });
    expect(store.size).toBe(0);
  });
});

describe('SqliteShadowStore retention', () => {
  const BODY = buildRecord({ header: { matchId: '4242' } });
  const at = (iso: string, key: Partial<ShadowSlotKey> = {}, body: Buffer = BODY): ShadowUpload => ({ ...uploadOf(body, 'complete', { ...KEY, ...key }), receivedAt: iso });
  const slots = (s: SqliteShadowStore) => s.list().map((r) => `${r.key.matchId}:${r.key.attempt}:${r.key.mapOrdinal}:${r.key.half}`);

  it('defaults: 30 days and 512 MiB', () => {
    expect(open().retention).toEqual({ maxAgeDays: 30, maxBytes: 512 * 1024 * 1024 });
    expect(DEFAULT_SHADOW_MAX_AGE_DAYS).toBe(30);
    expect(DEFAULT_SHADOW_MAX_BYTES).toBe(536_870_912);
  });

  it('age: a put drops rows older than maxAgeDays before the new row; rows inside the window are untouched', () => {
    const s = open(file, { maxAgeDays: 30, maxBytes: 0 });
    s.put(at('2026-10-01T00:00:00.000Z', { matchId: 1 }));
    s.put(at('2026-10-25T00:00:00.000Z', { matchId: 2 }));
    expect(slots(s)).toEqual(['1:1:0:2', '2:1:0:2']); // 24 days apart: inside the window
    s.put(at('2026-11-20T00:00:00.000Z', { matchId: 3 })); // cutoff 2026-10-21: 1 goes
    expect(slots(s)).toEqual(['2:1:0:2', '3:1:0:2']);
    const before = s.get({ ...KEY, matchId: 3 })!;
    s.put(at('2026-12-20T00:00:00.000Z', { matchId: 4 })); // cutoff 2026-11-20T00:00Z: 2 goes, 3 is exactly 30 days old and stays
    expect(slots(s)).toEqual(['3:1:0:2', '4:1:0:2']);
    const after = s.get({ ...KEY, matchId: 3 })!;
    expect(after.receivedAt).toBe(before.receivedAt);
    expect(Buffer.from(after.bytes).equals(Buffer.from(before.bytes))).toBe(true);
    expect(after.report).toEqual(before.report);
  });

  it('prune(nowMs) on demand: counts what went; a second run is a no-op', () => {
    const s = open(file, { maxAgeDays: 7, maxBytes: 0 });
    s.put(at('2026-12-01T00:00:00.000Z', { matchId: 1 }));
    s.put(at('2026-12-01T00:00:00.000Z', { matchId: 2 }));
    s.put(at('2026-12-09T00:00:00.000Z', { matchId: 3 })); // 1 and 2 are 8 days older: gone
    expect(slots(s)).toEqual(['3:1:0:2']);
    expect(s.prune(Date.parse('2026-12-10T00:00:00Z'))).toEqual({ expired: 0, evicted: 0 });
    expect(s.prune(Date.parse('2026-12-17T00:00:00Z'))).toEqual({ expired: 1, evicted: 0 });
    expect(s.size).toBe(0);
    expect(s.prune(Date.parse('2026-12-17T00:00:00Z'))).toEqual({ expired: 0, evicted: 0 });
  });

  it('bytes: the oldest rows go until the total is at most maxBytes; ties by slot; the newest row is kept', () => {
    const n = BODY.length;
    const s = open(file, { maxAgeDays: 0, maxBytes: 3 * n });
    s.put(at('2026-12-01T00:00:00.000Z', { matchId: 5 }));
    s.put(at('2026-12-01T00:00:00.000Z', { matchId: 2 })); // same time as 5: the lower slot goes first
    s.put(at('2026-12-02T00:00:00.000Z', { matchId: 1 }));
    expect(s.totalBytes).toBe(3 * n);
    s.put(at('2026-12-03T00:00:00.000Z', { matchId: 9 }));
    expect(slots(s)).toEqual(['1:1:0:2', '5:1:0:2', '9:1:0:2']);
    s.put(at('2026-12-04T00:00:00.000Z', { matchId: 7 }));
    expect(slots(s)).toEqual(['1:1:0:2', '7:1:0:2', '9:1:0:2']);
    expect(s.totalBytes).toBe(3 * n);
  });

  it('bytes: a row bigger than the cap on its own is kept by its own put and goes at the next one', () => {
    const s = open(file, { maxAgeDays: 0, maxBytes: 10 });
    s.put(at('2026-12-01T00:00:00.000Z', { matchId: 1 }));
    expect(slots(s)).toEqual(['1:1:0:2']);
    expect(s.prune(Date.parse('2026-12-01T00:00:00Z'), { ...KEY, matchId: 1 })).toEqual({ expired: 0, evicted: 0 });
    s.put(at('2026-12-02T00:00:00.000Z', { matchId: 2 }));
    expect(slots(s)).toEqual(['2:1:0:2']);
    expect(s.prune()).toEqual({ expired: 0, evicted: 1 }); // with nothing kept, an over-cap row goes too
    expect(s.size).toBe(0);
  });

  it('a superseding put of a held slot counts its new size once and keeps its own row', () => {
    const whole = buildRecord();
    const early = Buffer.from(whole.subarray(0, whole.length - 20));
    const s = open(file, { maxAgeDays: 0, maxBytes: whole.length + early.length });
    s.put({ ...uploadOf(early, 'partial'), receivedAt: '2026-12-01T00:00:00.000Z' });
    s.put(at('2026-12-01T00:00:01.000Z', { matchId: 2 }, early));
    s.put({ ...uploadOf(whole, 'complete'), receivedAt: '2026-12-01T00:00:02.000Z' }); // KEY grows: total whole + early fits
    expect(slots(s)).toEqual(['2:1:0:2', '4242:1:0:2']);
    expect(s.get(KEY)!.size).toBe(whole.length);
  });

  it('caps of 0 are off: nothing is pruned however old or large', () => {
    const s = open(file, { maxAgeDays: 0, maxBytes: 0 });
    s.put(at('2000-01-01T00:00:00.000Z', { matchId: 1 }));
    s.put(at('2026-12-01T00:00:00.000Z', { matchId: 2 }));
    expect(s.prune(Date.parse('2099-01-01T00:00:00Z'))).toEqual({ expired: 0, evicted: 0 });
    expect(s.size).toBe(2);
  });

  it('within both caps nothing is touched: every row byte for byte as before', () => {
    const s = open(file, { maxAgeDays: 30, maxBytes: 100 * BODY.length });
    for (let i = 1; i <= 6; i++) s.put(at(`2026-12-0${i}T00:00:00.000Z`, { matchId: i }));
    const raw = () => { const d = new Database(file, { readonly: true }); const rows = d.prepare(`SELECT * FROM ${SHADOW_STORE_TABLE} ORDER BY match_id`).all(); d.close(); return rows; };
    const before = raw();
    expect(s.prune(Date.parse('2026-12-07T00:00:00Z'))).toEqual({ expired: 0, evicted: 0 });
    expect(raw()).toEqual(before);
    expect(before.length).toBe(6);
  });

  it('refuses a negative or non-finite cap', () => {
    expect(() => new SqliteShadowStore(':memory:', { maxAgeDays: -1 })).toThrow(/maxAgeDays/);
    expect(() => new SqliteShadowStore(':memory:', { maxBytes: Number.NaN })).toThrow(/maxBytes/);
  });

  it('shadowRetentionFromEnv: defaults, explicit values, 0 to disable, junk keeps the default with a warning', () => {
    expect(shadowRetentionFromEnv({})).toEqual({ retention: { maxAgeDays: 30, maxBytes: 536_870_912 }, warnings: [] });
    expect(shadowRetentionFromEnv({ MAPI_SHADOW_MAX_AGE_DAYS: ' 7 ', MAPI_SHADOW_MAX_BYTES: '1048576' }).retention).toEqual({ maxAgeDays: 7, maxBytes: 1_048_576 });
    expect(shadowRetentionFromEnv({ MAPI_SHADOW_MAX_AGE_DAYS: '0', MAPI_SHADOW_MAX_BYTES: '0' }).retention).toEqual({ maxAgeDays: 0, maxBytes: 0 });
    expect(shadowRetentionFromEnv({ MAPI_SHADOW_MAX_AGE_DAYS: '0.5', MAPI_SHADOW_MAX_BYTES: '' }).retention).toEqual({ maxAgeDays: 0.5, maxBytes: 536_870_912 });
    const bad = shadowRetentionFromEnv({ MAPI_SHADOW_MAX_AGE_DAYS: '-3', MAPI_SHADOW_MAX_BYTES: '1e9' });
    expect(bad.retention).toEqual({ maxAgeDays: 30, maxBytes: 536_870_912 });
    expect(bad.warnings).toHaveLength(2);
  });
});
