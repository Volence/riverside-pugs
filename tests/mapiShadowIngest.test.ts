import { createHash, createHmac } from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { MemoryShadowStore, SHADOW_ROUTE, mapiShadowRoutes, shadowSignature, shadowSigningString, slotId, type ShadowRouteOptions } from '../src/mapiShadowIngest.js';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildRecord, countFrames, endFrame, frame, matchIdentity, roundEnd, roundStart } from './helpers/mapiRecordBuild.js';

const REC1 = join(import.meta.dirname, 'fixtures/mapiRecord/rec1');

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

  it('x-mapi-final: complete is refused (422) unless the file reads complete by the record.end rule', async () => {
    const { app: a, store } = await make();
    const whole = buildRecord();
    const open = buildRecord({ end: false });
    const n = countFrames(open.subarray(12));
    const refused: [string, Buffer, RegExp][] = [
      ['cut inside the end frame', whole.subarray(0, whole.length - 3), /ends inside a frame/],
      ['cut inside an earlier frame', whole.subarray(0, whole.length - 30), /ends inside a frame/],
      ['cut between frames: no record.end frame', open, /no record\.end frame/],
      ['a frame after record.end', Buffer.concat([whole, roundEnd(10000)]), /1 frame\(s\) follow record\.end/],
      ['an unknown frame after record.end', Buffer.concat([whole, frame(0x9999, Buffer.from([1]))]), /follow record\.end/],
      ['loose bytes after record.end', Buffer.concat([whole, Buffer.from([0])]), /ends inside a frame/],
      ['count one short', Buffer.concat([open, endFrame(9999, n - 1)]), /record\.end counts 5 frames before it, the file has 6/],
      ['count one over', Buffer.concat([open, endFrame(9999, n + 1)]), /record\.end counts 7 frames before it, the file has 6/],
      ['an end frame that does not decode', Buffer.concat([open, frame(0x0c27, Buffer.from([1, 2]))]), /does not decode/],
    ];
    for (const [name, body, why] of refused) {
      const res = await upload(a, body);
      expect(res.statusCode, name).toBe(422);
      expect(res.json(), name).toMatchObject({ error: 'claimed complete but the file reads partial', status: 'partial' });
      expect(res.json().reasons.join('; '), name).toMatch(why);
    }
    expect(store.size).toBe(0);
    // A round left open does not make a closed file partial: the map changed mid-round, record.end says so.
    const openRound = await upload(a, buildRecord({ halves: 1, extra: [roundStart(5000, 1)] }));
    expect(openRound.statusCode).toBe(200);
    expect(openRound.json()).toMatchObject({ final: 'complete' });
  });

  it('a file from before API 0.8 reads unknown: refused as complete, stored when claimed partial', async () => {
    const { app: a, store } = await make();
    const old = buildRecord({ api: '0.7' });
    const res = await upload(a, old);
    expect(res.statusCode).toBe(422);
    expect(res.json()).toMatchObject({ error: 'claimed complete but the file reads unknown', status: 'unknown' });
    expect(res.json().reasons[0]).toMatch(/written before API 0\.8/);
    expect(store.size).toBe(0);
    const asPartial = await upload(a, old, { 'x-mapi-final': 'partial' });
    expect(asPartial.statusCode).toBe(200);
    expect(asPartial.json()).toMatchObject({ final: 'partial', verdict: 'incomplete' });
  });

  it('the real rec1 files: the closed 0.8 record is accepted as complete, the cuts, the crash .part and the 0.7 file are not', async () => {
    const { app: a, store } = await make({
      pugContext: () => ({ expectedMap: MAP, expectedRecordMatchId: 'rec1-b77', inventory: null }),
    });
    const file = (n: string) => readFileSync(join(REC1, n));
    for (const [n, status] of [['cut-between.mapirec', 'partial'], ['cut-midframe.mapirec', 'partial'], ['crash-vb.mapirec.part', 'partial'], ['old-0.7-729671081.mapirec', 'unknown']] as const) {
      const res = await upload(a, file(n));
      expect(res.statusCode, n).toBe(422);
      expect(res.json().status, n).toBe(status);
    }
    expect(store.size).toBe(0);
    // The server's own order: flushes of the .part while the map runs, then the closed file.
    const growing = await upload(a, file('cut-between.mapirec'), { 'x-mapi-final': 'partial' });
    expect(growing.json()).toMatchObject({ ok: true, final: 'partial', verdict: 'incomplete' });
    const done = await upload(a, file('complete-vh.mapirec'));
    expect(done.statusCode).toBe(200);
    expect(done.json()).toMatchObject({ ok: true, superseded: true, final: 'complete', verdict: 'agree' });
    expect(store.get({ matchId: 4242, attempt: 1, mapOrdinal: 0, half: 2 })!.report.record).toMatchObject({ status: 'complete', endReason: 'map_end', frames: 140 });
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

describe('mapiShadowRoutes: a match id named after the map started (record.match_identity)', () => {
  it('stores a record whose header is empty and whose match_identity names this match; refuses one naming another', async () => {
    const { app: a, store } = await make();
    const ok = await upload(a, buildRecord({ extra: [matchIdentity(14535, '4242', 1, 1)] }));
    expect(ok.statusCode).toBe(200);
    expect(store.get({ matchId: 4242, attempt: 1, mapOrdinal: 0, half: 2 })!.report.record).toMatchObject({ matchId: '4242', identitySource: 'match_identity' });
    const other = await upload(a, buildRecord({ extra: [matchIdentity(14535, '777', 1, 1)] }), { 'x-mapi-half': '1' });
    expect(other.statusCode).toBe(409);
    expect(other.json()).toMatchObject({ error: 'the record record.match_identity names another match', record: '777' });
    const later = await upload(a, buildRecord({ header: { matchId: '4242' }, extra: [matchIdentity(500, '778', 1, 1)] }), { 'x-mapi-half': '1' });
    expect(later.statusCode).toBe(409);
    expect(later.json()).toMatchObject({ record: '778' });
    expect(store.size).toBe(1);
  });
});

describe('mapiShadowRoutes: optional HMAC-SHA256 signing', () => {
  const SECRET = 'shadow-hmac-secret';
  const KEY = { matchId: 4242, attempt: 1, mapOrdinal: 0, half: 2 as const };
  const sign = (body: Buffer, o: { key?: typeof KEY | { matchId: number; attempt: number; mapOrdinal: number; half: 1 | 2 }; final?: 'complete' | 'partial'; secret?: string } = {}) =>
    `sha256=${shadowSignature(o.secret ?? SECRET, o.key ?? KEY, o.final ?? 'complete', sha(body))}`;

  it('pins the signing string and the HMAC (a vector an uploader can check against)', () => {
    const digest = 'ab'.repeat(32);
    expect(shadowSigningString(KEY, 'complete', digest.toUpperCase())).toBe(`mapi-shadow-v1\n4242\n1\n0\n2\ncomplete\n${digest}`);
    const want = createHmac('sha256', SECRET).update(`mapi-shadow-v1\n4242\n1\n0\n2\ncomplete\n${digest}`).digest('hex');
    expect(shadowSignature(SECRET, KEY, 'complete', digest)).toBe(want);
    expect(shadowSignature(`  ${SECRET}\n`, KEY, 'complete', digest)).toBe(want); // the configured secret is trimmed
  });

  it('secret unset, empty or blank: token only, no signature needed (unchanged)', async () => {
    for (const hmacSecret of [undefined, null, '', '   ']) {
      const { app: a, store } = await make({ hmacSecret });
      const res = await upload(a, buildRecord());
      expect(res.statusCode, String(hmacSecret)).toBe(200);
      expect(store.size).toBe(1);
      await a.close(); app = null;
    }
  });

  it('secret set: a valid signature stores (either hex case), and a duplicate still needs one', async () => {
    const { app: a, store } = await make({ hmacSecret: SECRET });
    const body = buildRecord();
    const ok = await upload(a, body, { 'x-mapi-signature': sign(body) });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ ok: true, duplicate: false });
    expect((await upload(a, body, { 'x-mapi-signature': `sha256=${sign(body).slice('sha256='.length).toUpperCase()}` })).json()).toMatchObject({ duplicate: true });
    expect((await upload(a, body)).statusCode).toBe(401);
    expect(store.size).toBe(1);
  });

  it('secret set: missing, malformed, wrong-length, wrong-key, tampered-body and replayed-into-another-slot signatures are 401 and store nothing', async () => {
    const seen: unknown[] = [];
    const store = new MemoryShadowStore();
    const { app: a } = await make({ hmacSecret: SECRET, store, pugContext: (k) => { seen.push(k); return k.matchId === 4242 ? { expectedMap: MAP, inventory: null } : null; } });
    const body = buildRecord();
    const good = sign(body);
    const cases: [string, Record<string, string>][] = [
      ['missing', {}],
      ['empty', { 'x-mapi-signature': '' }],
      ['no prefix', { 'x-mapi-signature': good.slice('sha256='.length) }],
      ['other algorithm', { 'x-mapi-signature': good.replace('sha256=', 'sha1=') }],
      ['short hex', { 'x-mapi-signature': good.slice(0, -2) }],
      ['long hex', { 'x-mapi-signature': `${good}00` }],
      ['odd hex', { 'x-mapi-signature': good.slice(0, -1) }],
      ['not hex', { 'x-mapi-signature': `sha256=${'zz'.repeat(32)}` }],
      ['wrong key', { 'x-mapi-signature': sign(body, { secret: 'other-secret' }) }],
      ['another slot (half)', { 'x-mapi-signature': good, 'x-mapi-half': '1' }],
      ['another slot (match)', { 'x-mapi-signature': good, 'x-mapi-match': '4243' }],
      ['another slot (attempt)', { 'x-mapi-signature': good, 'x-mapi-attempt': '2' }],
      ['another slot (map)', { 'x-mapi-signature': good, 'x-mapi-map': '1' }],
      ['final flipped', { 'x-mapi-signature': sign(body, { final: 'partial' }) }],
    ];
    for (const [what, h] of cases) {
      const res = await upload(a, body, h);
      expect(res.statusCode, what).toBe(401);
      expect(res.json(), what).toMatchObject({ error: 'missing or invalid x-mapi-signature' });
    }
    // tampered body: signed for the old bytes, the sha256 header updated to the new ones
    const tampered = buildRecord({ header: { buildId: 'tampered' } });
    expect((await upload(a, tampered, { 'x-mapi-signature': good })).statusCode).toBe(401);
    // tampered body with the old sha256 header kept: the signature verifies, the body check refuses (400)
    expect((await upload(a, tampered, { 'x-mapi-signature': good, 'x-mapi-sha256': sha(body) })).statusCode).toBe(400);
    // the wrong token is still a 404, before the signature is looked at
    expect((await upload(a, body, { 'x-mapi-signature': good, 'x-mapi-shadow-token': 'nope' })).statusCode).toBe(404);
    expect(store.size).toBe(0);
    expect(seen).toEqual([]); // nothing reached PUG's lookup
  });

  it('secret set: bad slot headers are still a 400 (the signature cannot be checked without them)', async () => {
    const { app: a } = await make({ hmacSecret: SECRET });
    const body = buildRecord();
    expect((await upload(a, body, { 'x-mapi-signature': sign(body), 'x-mapi-half': '3' })).statusCode).toBe(400);
    expect((await upload(a, body, { 'x-mapi-signature': sign(body), 'x-mapi-sha256': 'xyz' })).statusCode).toBe(400);
  });
});
