import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SHADOW_ROUTE, mapiShadowRoutes, type ShadowSlotKey, type ShadowUpload } from '../src/mapiShadowIngest.js';
import { SHADOW_STORE_TABLE, SqliteShadowStore } from '../src/mapiShadowStore.js';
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
const open = (path = file) => { const s = new SqliteShadowStore(path); stores.push(s); return s; };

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
