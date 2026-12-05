import { createHash } from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { MemoryShadowStore, SHADOW_ROUTE, mapiShadowRoutes, slotId, type ShadowRouteOptions } from '../src/mapiShadowIngest.js';
import { buildRecord, roundStart } from './helpers/mapiRecordBuild.js';

const TOKEN = 'test-shadow-token';
const MAP = 'l4d_vs_hospital01_apartment';

let app: FastifyInstance | null = null;
afterEach(async () => { await app?.close(); app = null; });

async function make(o: Partial<ShadowRouteOptions> = {}) {
  const store = new MemoryShadowStore();
  app = Fastify();
  await app.register(mapiShadowRoutes, {
    enabled: true, token: TOKEN, store,
    pugContext: (k) => (k.matchId === 4242 ? { expectedMap: MAP, inventory: null } : null),
    now: () => new Date('2026-12-05T12:00:00Z'),
    ...o,
  });
  await app.ready();
  return { app, store };
}

const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');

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

describe('mapiShadowRoutes: off unless asked', () => {
  it('registers nothing by default, or without a token', async () => {
    for (const o of [{ enabled: undefined }, { enabled: false }, { enabled: true, token: '' }, { enabled: true, token: null }]) {
      const { app: a } = await make(o);
      const res = await upload(a, buildRecord());
      expect(res.statusCode).toBe(404);
      await a.close();
      app = null;
    }
  });

  it('a wrong or missing token gets 404 and nothing is stored', async () => {
    const { app: a, store } = await make();
    expect((await upload(a, buildRecord(), { 'x-mapi-shadow-token': 'nope' })).statusCode).toBe(404);
    const res = await a.inject({ method: 'POST', url: SHADOW_ROUTE, payload: buildRecord(), headers: { 'content-type': 'application/octet-stream' } });
    expect(res.statusCode).toBe(404);
    expect(store.size).toBe(0);
  });
});

describe('mapiShadowRoutes: identity, completeness, idempotency', () => {
  it('stores a complete record once; the same bytes again are a duplicate', async () => {
    const { app: a, store } = await make();
    const body = buildRecord({ header: { matchId: '4242' } });
    const first = await upload(a, body);
    expect(first.statusCode).toBe(200);
    expect(first.json()).toMatchObject({ ok: true, slot: '4242:1:0:2', duplicate: false, superseded: false, final: 'complete', verdict: 'agree' });
    const again = await upload(a, body);
    expect(again.json()).toMatchObject({ ok: true, duplicate: true, final: 'complete' });
    expect(store.size).toBe(1);
    const held = store.get({ matchId: 4242, attempt: 1, mapOrdinal: 0, half: 2 })!;
    expect(held.report.authority).toBe('pug-dump');
    expect(held.receivedAt).toBe('2026-12-05T12:00:00.000Z');
  });

  it('a complete slot is final: other bytes are refused', async () => {
    const { app: a } = await make();
    await upload(a, buildRecord());
    const other = await upload(a, buildRecord({ header: { buildId: 'other' } }));
    expect(other.statusCode).toBe(409);
  });

  it('a partial slot grows: a later flush that extends it supersedes it; a different file does not', async () => {
    const { app: a, store } = await make();
    const whole = buildRecord();
    const early = whole.subarray(0, whole.length - 20); // cut mid-frame: the server still writing
    const p = await upload(a, early, { 'x-mapi-final': 'partial' });
    expect(p.json()).toMatchObject({ final: 'partial', verdict: 'incomplete' });
    const notExtending = await upload(a, buildRecord({ header: { buildId: 'x' } }), { 'x-mapi-final': 'partial' });
    expect(notExtending.statusCode).toBe(409);
    const done = await upload(a, whole);
    expect(done.json()).toMatchObject({ ok: true, superseded: true, final: 'complete', verdict: 'agree' });
    expect(store.get({ matchId: 4242, attempt: 1, mapOrdinal: 0, half: 2 })!.size).toBe(whole.length);
  });

  it('a file claimed complete that reads truncated or partial is refused, never stored as complete', async () => {
    const { app: a, store } = await make();
    const whole = buildRecord();
    const cut = await upload(a, whole.subarray(0, whole.length - 3));
    expect(cut.statusCode).toBe(422);
    expect(cut.json().error).toMatch(/claimed complete but the file reads truncated/);
    const oneOpenHalf = buildRecord({ halves: 1, extra: [roundStart(5000, 1)] }); // half 2 started, never ended
    const open = await upload(a, oneOpenHalf);
    expect(open.statusCode).toBe(422);
    expect(open.json().error).toMatch(/reads partial/);
    expect(store.size).toBe(0);
  });

  it('attempts and halves are separate slots', async () => {
    const { app: a, store } = await make();
    const body = buildRecord();
    await upload(a, body);
    await upload(a, body, { 'x-mapi-attempt': '2' });
    await upload(a, body, { 'x-mapi-half': '1' });
    expect(store.size).toBe(3);
    expect(slotId({ matchId: 4242, attempt: 2, mapOrdinal: 0, half: 2 })).toBe('4242:2:0:2');
  });

  it('refuses a record that names another match or map, or a match PUG does not know', async () => {
    const { app: a, store } = await make();
    expect((await upload(a, buildRecord({ header: { matchId: '777' } }))).statusCode).toBe(409);
    expect((await upload(a, buildRecord({ header: { map: 'l4d_vs_farm01_hilltop' } }))).statusCode).toBe(409);
    expect((await upload(a, buildRecord(), { 'x-mapi-match': '5' })).statusCode).toBe(404);
    expect(store.size).toBe(0);
  });

  it('refuses bad headers, a body that does not match its digest, and bytes that are no record', async () => {
    const { app: a } = await make();
    const body = buildRecord();
    expect((await upload(a, body, { 'x-mapi-half': '3' })).statusCode).toBe(400);
    expect((await upload(a, body, { 'x-mapi-attempt': '0' })).statusCode).toBe(400);
    expect((await upload(a, body, { 'x-mapi-match': '-1' })).statusCode).toBe(400);
    expect((await upload(a, body, { 'x-mapi-final': 'maybe' })).statusCode).toBe(400);
    expect((await upload(a, body, { 'x-mapi-sha256': '0'.repeat(64) })).statusCode).toBe(400);
    const junk = Buffer.from('NOTAMAPIREC1 at all');
    const res = await upload(a, junk);
    expect(res.statusCode).toBe(422);
    expect(res.json()).toMatchObject({ code: 'magic' });
  });
});
