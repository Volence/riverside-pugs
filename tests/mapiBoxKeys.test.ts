import { createHash, createHmac } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { openDb, type DB } from '../src/db.js';
import { BOX_SECRETS_ENV, BoxKeyring, boxKeyringFromEnv, boxSignature, boxSignatureHeader, isBoxId, parseBoxSecrets } from '../src/mapiBoxKeys.js';
import {
  MemoryShadowStore, SHADOW_ROUTE, mapiShadowRoutes, shadowBoxSignature, shadowBoxSigningString, shadowSignature, slotId,
  type ShadowFinal, type ShadowRouteOptions, type ShadowSlotKey,
} from '../src/mapiShadowIngest.js';
import { SHADOW_STORE_TABLE, SqliteShadowStore } from '../src/mapiShadowStore.js';
import { buildServer } from '../src/server.js';
import { stubOrchestrator } from './helpers.js';
import { buildRecord } from './helpers/mapiRecordBuild.js';

/**
 * One HMAC secret per server box (Ruling 686 c): the keyring, its
 * configuration, and the record upload route checked with it.
 */

const RIVER = 'riverside-1';
const DALLAS = 'dallas-2';
const K_RIVER = 'river-secret-0123456789abcdef0123456789abcdef';
const K_DALLAS = 'dallas-secret-0123456789abcdef0123456789abcde';
const K_SINGLE = 'one-shared-secret-0123456789abcdef0123456789';
const BOXES = { [RIVER]: K_RIVER, [DALLAS]: K_DALLAS };

describe('the box secret map', () => {
  it('reads a JSON object of box id to secret', () => {
    const p = parseBoxSecrets(JSON.stringify({ [RIVER]: ` ${K_RIVER} `, [DALLAS]: K_DALLAS }));
    expect(p.errors).toEqual([]);
    expect(p.warnings).toEqual([]);
    expect([...p.secrets]).toEqual([[RIVER, K_RIVER], [DALLAS, K_DALLAS]]);
  });

  it('refuses what is not a map, a bad box id and an empty secret, by name', () => {
    expect(parseBoxSecrets('{').errors).toEqual([`${BOX_SECRETS_ENV}: not JSON (want an object of box id to secret)`]);
    for (const bad of ['[]', '"x"', '7', 'null']) expect(parseBoxSecrets(bad).errors, bad).toEqual([`${BOX_SECRETS_ENV}: want a JSON object of box id to secret`]);
    const p = parseBoxSecrets(JSON.stringify({ 'Riverside 1': K_RIVER, [DALLAS]: '  ', ok: 7, [RIVER]: K_RIVER }), 'the file');
    expect(p.errors).toEqual([
      'the file: "Riverside 1" is not a box id (1 to 64 of a-z 0-9 . _ -, beginning with a letter or digit)',
      `the file: box ${DALLAS} has no secret (want a string that is not empty)`,
      'the file: box ok has no secret (want a string that is not empty)',
    ]);
    expect([...p.secrets.keys()]).toEqual([RIVER]);
  });

  it('warns about a short secret, a secret two boxes share and an empty map, and never prints a secret', () => {
    const p = parseBoxSecrets(JSON.stringify({ a: 'short-secret', b: K_RIVER, c: K_RIVER }));
    expect(p.errors).toEqual([]);
    expect(p.warnings).toEqual([
      `${BOX_SECRETS_ENV}: the secret of box a is shorter than 32 characters`,
      `${BOX_SECRETS_ENV}: boxes b and c have the same secret (one secret per box is the point)`,
    ]);
    expect(JSON.stringify(p.warnings)).not.toContain('short-secret');
    expect(JSON.stringify(p.warnings)).not.toContain(K_RIVER);
    expect(parseBoxSecrets('{}').warnings).toEqual([`${BOX_SECRETS_ENV}: the object names no box`]);
  });

  it('box ids: lower case letters, digits, dot, underscore, dash; 1 to 64; no leading punctuation', () => {
    for (const ok of ['a', 'riverside-1', 'dallas_2.b', '9', 'x'.repeat(64)]) expect(isBoxId(ok), ok).toBe(true);
    for (const bad of ['', 'A', '-a', '.a', 'a b', 'a/b', 'x'.repeat(65), 'riverside\n1', null, undefined, 7]) expect(isBoxId(bad), String(bad)).toBe(false);
  });

  it('the environment: a variable, a file, both, and what is wrong with them', () => {
    const none = boxKeyringFromEnv({});
    expect(none.errors).toEqual([]);
    expect(none.keyring?.mode).toBe('none');

    const inline = boxKeyringFromEnv({ MAPI_BOX_HMAC_SECRETS: JSON.stringify(BOXES) });
    expect(inline.errors).toEqual([]);
    expect(inline.keyring?.mode).toBe('per-box');
    expect(inline.keyring?.boxes).toEqual([DALLAS, RIVER]);

    const files: Record<string, string> = { '/etc/pug/boxes.json': JSON.stringify({ [RIVER]: K_RIVER }) };
    const read = (p: string) => { if (!(p in files)) throw new Error('ENOENT'); return files[p]; };
    const both = boxKeyringFromEnv({ MAPI_BOX_HMAC_SECRETS_FILE: '/etc/pug/boxes.json', MAPI_BOX_HMAC_SECRETS: JSON.stringify({ [DALLAS]: K_DALLAS }) }, read);
    expect(both.errors).toEqual([]);
    expect(both.keyring?.boxes).toEqual([DALLAS, RIVER]);

    const clash = boxKeyringFromEnv({ MAPI_BOX_HMAC_SECRETS_FILE: '/etc/pug/boxes.json', MAPI_BOX_HMAC_SECRETS: JSON.stringify({ [RIVER]: K_DALLAS }) }, read);
    expect(clash.keyring).toBeNull();
    expect(clash.errors).toEqual([`box ${RIVER} has two different secrets (MAPI_BOX_HMAC_SECRETS_FILE and MAPI_BOX_HMAC_SECRETS)`]);

    const gone = boxKeyringFromEnv({ MAPI_BOX_HMAC_SECRETS_FILE: '/nope.json' }, read);
    expect(gone.keyring).toBeNull();
    expect(gone.errors).toEqual(['MAPI_BOX_HMAC_SECRETS_FILE: cannot read /nope.json']);

    // a broken map is never half used, and never falls back to the single secret
    const broken = boxKeyringFromEnv({ MAPI_BOX_HMAC_SECRETS: '{"riverside-1":""}', MAPI_SHADOW_HMAC_SECRET: K_SINGLE });
    expect(broken.keyring).toBeNull();

    const single = boxKeyringFromEnv({ MAPI_SHADOW_HMAC_SECRET: ` ${K_SINGLE} ` });
    expect(single.keyring?.mode).toBe('single');
    expect(single.warnings).toEqual([]);

    const moving = boxKeyringFromEnv({ MAPI_BOX_HMAC_SECRETS: JSON.stringify({ [RIVER]: K_RIVER, [DALLAS]: K_SINGLE }), MAPI_SHADOW_HMAC_SECRET: K_SINGLE });
    expect(moving.keyring?.mode).toBe('per-box');
    expect(moving.keyring?.legacySingle).toBe(true);
    expect(moving.warnings).toHaveLength(2);
    expect(moving.warnings[0]).toMatch(/an upload that names no box is still accepted with the single secret/);
    expect(moving.warnings[1]).toBe(`box ${DALLAS} uses the single secret as its own`);
  });
});

describe('BoxKeyring.verify', () => {
  const ring = new BoxKeyring({ boxSecrets: BOXES });
  const S = 'mapi-test-v1\nriverside-1\n42';

  it('pins the signature (a vector a box can check against)', () => {
    expect(boxSignature(K_RIVER, S)).toBe(createHmac('sha256', K_RIVER).update(S).digest('hex'));
    expect(boxSignatureHeader(K_RIVER, S)).toBe(`sha256=${boxSignature(K_RIVER, S)}`);
    expect(boxSignature(` ${K_RIVER}\n`, S)).toBe(boxSignature(K_RIVER, S));
  });

  it('accepts a box signing as itself, in either hex case', () => {
    expect(ring.verify(RIVER, S, boxSignatureHeader(K_RIVER, S))).toEqual({ ok: true, box: RIVER, mode: 'per-box' });
    expect(ring.verify(DALLAS, S, boxSignatureHeader(K_DALLAS, S).toUpperCase().replace('SHA256=', 'sha256='))).toEqual({ ok: true, box: DALLAS, mode: 'per-box' });
  });

  it('refuses another box\'s secret, a tampered string, an unknown box, and a signature that is absent or malformed', () => {
    const good = boxSignatureHeader(K_RIVER, S);
    // the wrong box key: Dallas's secret signing as Riverside, and Riverside's own signature offered as Dallas
    expect(ring.verify(RIVER, S, boxSignatureHeader(K_DALLAS, S))).toEqual({ ok: false, reason: 'bad_signature' });
    expect(ring.verify(DALLAS, S, good)).toEqual({ ok: false, reason: 'bad_signature' });
    // a tampered payload
    expect(ring.verify(RIVER, `${S}3`, good)).toEqual({ ok: false, reason: 'bad_signature' });
    // an unknown box id, even with a signature made by a real box's secret
    expect(ring.verify('riverside-9', S, good)).toEqual({ ok: false, reason: 'unknown_box' });
    expect(ring.verify('Not A Box', S, good)).toEqual({ ok: false, reason: 'unknown_box' });
    expect(ring.verify('riverside-9', S, undefined)).toEqual({ ok: false, reason: 'unknown_box' });
    for (const none of [null, undefined, '']) expect(ring.verify(none, S, good)).toEqual({ ok: false, reason: 'no_box' });
    expect(ring.verify(RIVER, S, undefined)).toEqual({ ok: false, reason: 'missing' });
    expect(ring.verify(RIVER, S, '')).toEqual({ ok: false, reason: 'missing' });
    expect(ring.verify(RIVER, S, ['a', 'b'])).toEqual({ ok: false, reason: 'missing' });
    for (const bad of [good.slice(7), good.replace('sha256=', 'sha1='), good.slice(0, -2), `${good}00`, `sha256=${'zz'.repeat(32)}`]) {
      expect(ring.verify(RIVER, S, bad), bad).toEqual({ ok: false, reason: 'malformed' });
    }
  });

  it('single secret: every box is checked with the one secret (a test harness); no secret: nothing verifies', () => {
    const single = new BoxKeyring({ singleSecret: K_SINGLE });
    expect(single.mode).toBe('single');
    expect(single.verify(RIVER, S, boxSignatureHeader(K_SINGLE, S))).toEqual({ ok: true, box: RIVER, mode: 'single' });
    expect(single.verify(null, S, boxSignatureHeader(K_SINGLE, S))).toEqual({ ok: true, box: null, mode: 'single' });
    expect(single.verify(RIVER, S, boxSignatureHeader(K_RIVER, S))).toEqual({ ok: false, reason: 'bad_signature' });
    expect(single.verifySingle(S, boxSignatureHeader(K_SINGLE, S))).toEqual({ ok: true, box: null, mode: 'single' });
    const none = new BoxKeyring();
    expect(none.mode).toBe('none');
    expect(none.verify(RIVER, S, boxSignatureHeader(K_RIVER, S))).toEqual({ ok: false, reason: 'no_keys' });
    expect(none.verifySingle(S, boxSignatureHeader(K_RIVER, S))).toEqual({ ok: false, reason: 'no_keys' });
  });

  it('a box map beside a single secret: a named box is never checked with the single secret', () => {
    const moving = new BoxKeyring({ boxSecrets: BOXES, singleSecret: K_SINGLE });
    expect(moving.mode).toBe('per-box');
    expect(moving.verify(RIVER, S, boxSignatureHeader(K_SINGLE, S))).toEqual({ ok: false, reason: 'bad_signature' });
    expect(moving.verify('riverside-9', S, boxSignatureHeader(K_SINGLE, S))).toEqual({ ok: false, reason: 'unknown_box' });
    expect(moving.verifySingle(S, boxSignatureHeader(K_SINGLE, S))).toEqual({ ok: true, box: null, mode: 'single' });
    expect(new BoxKeyring({ boxSecrets: BOXES }).verifySingle(S, boxSignatureHeader(K_SINGLE, S))).toEqual({ ok: false, reason: 'no_box' });
  });

  it('refuses to be built with a bad box id or an empty secret', () => {
    expect(() => new BoxKeyring({ boxSecrets: { 'Bad Box': K_RIVER } })).toThrow(RangeError);
    expect(() => new BoxKeyring({ boxSecrets: { [RIVER]: ' ' } })).toThrow(RangeError);
    expect(new BoxKeyring({ boxSecrets: new Map([[RIVER, K_RIVER]]) }).has(RIVER)).toBe(true);
  });
});

// ---- the record upload route, checked per box

const TOKEN = 'test-shadow-token';
const MAP = 'l4d_vs_hospital01_apartment';
const KEY: ShadowSlotKey = { matchId: 4242, attempt: 1, mapOrdinal: 0, half: 2 };
const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');

let app: FastifyInstance | null = null;
afterEach(async () => { await app?.close(); app = null; });

async function make(o: Partial<ShadowRouteOptions> = {}) {
  const store = new MemoryShadowStore();
  app = Fastify();
  await app.register(mapiShadowRoutes, {
    enabled: true, token: TOKEN, store,
    pugContext: (k) => (k.matchId === 4242 ? { expectedMap: MAP, inventory: null } : null),
    now: () => new Date('2026-12-12T12:00:00Z'),
    ...o,
  });
  await app.ready();
  return { app, store };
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

/** The headers a box sends: its id and its own signature over the v2 string. */
const asBox = (box: string, secret: string, body: Buffer, o: { key?: Partial<ShadowSlotKey>; final?: ShadowFinal } = {}) => ({
  'x-mapi-server': box,
  'x-mapi-signature': `sha256=${shadowBoxSignature(secret, box, { ...KEY, ...o.key }, o.final ?? 'complete', sha(body))}`,
});
const REFUSED = { error: 'missing or invalid x-mapi-signature' };

describe('record upload: one secret per server box', () => {
  const body = buildRecord({ header: { matchId: '4242' } });
  const perBox = () => make({ boxKeys: new BoxKeyring({ boxSecrets: BOXES }) });

  it('pins the v2 signing string and its HMAC', () => {
    const digest = 'ab'.repeat(32);
    expect(shadowBoxSigningString(RIVER, KEY, 'complete', digest.toUpperCase())).toBe(`mapi-shadow-v2\n${RIVER}\n4242\n1\n0\n2\ncomplete\n${digest}`);
    expect(shadowBoxSignature(K_RIVER, RIVER, KEY, 'complete', digest))
      .toBe(createHmac('sha256', K_RIVER).update(`mapi-shadow-v2\n${RIVER}\n4242\n1\n0\n2\ncomplete\n${digest}`).digest('hex'));
  });

  it('a box signing as itself stores the record, and the slot remembers the box', async () => {
    const { app: a, store } = await perBox();
    const res = await upload(a, body, asBox(RIVER, K_RIVER, body));
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ ok: true, duplicate: false, final: 'complete', box: RIVER });
    expect(store.get(KEY)?.box).toBe(RIVER);
    expect((await upload(a, body, asBox(RIVER, K_RIVER, body))).json()).toMatchObject({ duplicate: true, box: RIVER });
    // the other box, in its own slot, with its own secret
    const other = await upload(a, body, { ...asBox(DALLAS, K_DALLAS, body, { key: { half: 1 } }), 'x-mapi-half': '1' });
    expect(other.json()).toMatchObject({ ok: true, box: DALLAS });
  });

  it('the wrong box key, a tampered payload and an unknown box id are refused alike (401), and nothing is stored', async () => {
    const { app: a, store } = await perBox();
    const good = asBox(RIVER, K_RIVER, body);
    const tampered = Buffer.from(body);
    tampered[tampered.length - 1] ^= 1;
    const cases: [string, Buffer, Record<string, string>][] = [
      ['another box\'s secret', body, asBox(RIVER, K_DALLAS, body)],
      ['a real signature offered as another box', body, { ...good, 'x-mapi-server': DALLAS }],
      ['an unknown box id', body, asBox('riverside-9', K_RIVER, body)],
      ['an unknown box id with a known box\'s signature', body, { ...good, 'x-mapi-server': 'riverside-9' }],
      ['a box id that is no box id', body, { ...good, 'x-mapi-server': 'Riverside 1' }],
      ['a tampered payload', tampered, good],
      ['no signature', body, { 'x-mapi-server': RIVER }],
      ['the older v1 string signed with the box\'s secret', body, { 'x-mapi-server': RIVER, 'x-mapi-signature': `sha256=${shadowSignature(K_RIVER, KEY, 'complete', sha(body))}` }],
      ['replayed into another slot', body, { ...good, 'x-mapi-half': '1' }],
      ['final flipped', body, { ...good, 'x-mapi-final': 'partial' }],
    ];
    for (const [what, bytes, h] of cases) {
      const res = await upload(a, bytes, h);
      expect(res.statusCode, what).toBe(401);
      expect(res.json(), what).toEqual(REFUSED);
    }
    // a tampered body under its old sha256: the signature holds, the body check refuses
    expect((await upload(a, tampered, { ...good, 'x-mapi-sha256': sha(body) })).statusCode).toBe(400);
    expect(store.size).toBe(0);
  });

  it('an upload that names no box is refused, and says why; the token still comes first', async () => {
    const { app: a } = await perBox();
    const res = await upload(a, body, { 'x-mapi-signature': `sha256=${shadowSignature(K_RIVER, KEY, 'complete', sha(body))}` });
    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({ error: 'x-mapi-server is required: this site checks one secret per server box' });
    expect((await upload(a, body, { ...asBox(RIVER, K_RIVER, body), 'x-mapi-shadow-token': 'nope' })).statusCode).toBe(404);
    expect((await upload(a, body, { ...asBox(RIVER, K_RIVER, body), 'x-mapi-half': '3' })).statusCode).toBe(400);
  });

  it('the box that first wrote a slot owns it', async () => {
    const { app: a, store } = await perBox();
    const part = body.subarray(0, body.length - 40);
    const first = await upload(a, Buffer.from(part), { ...asBox(RIVER, K_RIVER, Buffer.from(part), { final: 'partial' }), 'x-mapi-final': 'partial' });
    expect(first.json()).toMatchObject({ ok: true, final: 'partial', box: RIVER });
    // Dallas, validly signed as Dallas, may not extend or repeat Riverside's slot
    const grab = await upload(a, body, asBox(DALLAS, K_DALLAS, body));
    expect(grab.statusCode).toBe(409);
    expect(grab.json()).toEqual({ error: 'this slot belongs to another server box' });
    const again = await upload(a, Buffer.from(part), { ...asBox(DALLAS, K_DALLAS, Buffer.from(part), { final: 'partial' }), 'x-mapi-final': 'partial' });
    expect(again.statusCode).toBe(409);
    expect(store.get(KEY)?.final).toBe('partial');
    // Riverside finishes it
    expect((await upload(a, body, asBox(RIVER, K_RIVER, body))).json()).toMatchObject({ superseded: true, final: 'complete', box: RIVER });
  });

  it('expectedBox: a match booked on one box is not accepted from another', async () => {
    const { app: a, store } = await make({ boxKeys: new BoxKeyring({ boxSecrets: BOXES }), expectedBox: (k) => (k.matchId === 4242 ? RIVER : null) });
    const res = await upload(a, body, asBox(DALLAS, K_DALLAS, body));
    expect(res.statusCode).toBe(403);
    expect(store.size).toBe(0);
    expect((await upload(a, body, asBox(RIVER, K_RIVER, body))).statusCode).toBe(200);
  });

  it('single secret (a test harness): the older v1 signing is unchanged, with or without a box header', async () => {
    for (const o of [{ hmacSecret: K_SINGLE }, { boxKeys: new BoxKeyring({ singleSecret: K_SINGLE }) }]) {
      const { app: a, store } = await make(o);
      const v1 = { 'x-mapi-signature': `sha256=${shadowSignature(K_SINGLE, KEY, 'complete', sha(body))}` };
      const res = await upload(a, body, v1);
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ ok: true, box: null });
      expect(store.get(KEY)?.box ?? null).toBeNull();
      expect((await upload(a, body, { ...v1, 'x-mapi-server': RIVER })).json()).toMatchObject({ duplicate: true });
      expect((await upload(a, body, {})).statusCode).toBe(401);
      // a v2 signature is not a v1 signature
      expect((await upload(a, body, asBox(RIVER, K_SINGLE, body))).statusCode).toBe(401);
      await a.close(); app = null;
    }
  });

  it('a fleet moving over (a box map and the single secret): boxed uploads per box only, unboxed ones the older way', async () => {
    const { app: a, store } = await make({ boxKeys: new BoxKeyring({ boxSecrets: BOXES, singleSecret: K_SINGLE }) });
    // a box signing its v2 string with the single secret is refused: a named box has one secret
    expect((await upload(a, body, asBox(RIVER, K_SINGLE, body))).statusCode).toBe(401);
    // an uploader not yet updated: no box, v1, the single secret
    const old = await upload(a, body, { 'x-mapi-signature': `sha256=${shadowSignature(K_SINGLE, KEY, 'complete', sha(body))}` });
    expect(old.json()).toMatchObject({ ok: true, box: null });
    // v1 with a box's own secret is not the single secret
    expect((await upload(a, body, { 'x-mapi-signature': `sha256=${shadowSignature(K_RIVER, KEY, 'complete', sha(body))}`, 'x-mapi-half': '1' })).statusCode).toBe(401);
    const boxed = await upload(a, body, { ...asBox(RIVER, K_RIVER, body, { key: { half: 1 } }), 'x-mapi-half': '1' });
    expect(boxed.json()).toMatchObject({ ok: true, box: RIVER });
    expect(store.size).toBe(2);
  });

  it('no secret at all: token only, as before', async () => {
    const { app: a } = await make({ boxKeys: new BoxKeyring() });
    expect((await upload(a, body)).json()).toMatchObject({ ok: true, box: null });
  });
});

describe('the store keeps the box', () => {
  let dir = '';
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'mapi-box-store-')); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it('writes and reads it, and lists it', async () => {
    const store = new SqliteShadowStore(join(dir, 's.db'));
    const { app: a } = await make({ boxKeys: new BoxKeyring({ boxSecrets: BOXES }), store });
    const body = buildRecord({ header: { matchId: '4242' } });
    expect((await upload(a, body, asBox(RIVER, K_RIVER, body))).statusCode).toBe(200);
    expect(store.get(KEY)?.box).toBe(RIVER);
    expect(store.list().map((s) => [slotId(s.key), s.box])).toEqual([['4242:1:0:2', RIVER]]);
    store.close();
  });

  it('a store file from before the column gets it, and its rows read as no box', () => {
    const path = join(dir, 'old.db');
    const raw = new Database(path);
    raw.exec(`CREATE TABLE ${SHADOW_STORE_TABLE} (match_id INTEGER NOT NULL, attempt INTEGER NOT NULL, map_ordinal INTEGER NOT NULL,
      half INTEGER NOT NULL, sha256 TEXT NOT NULL, size INTEGER NOT NULL, final TEXT NOT NULL, received_at TEXT NOT NULL,
      verdict TEXT NOT NULL, report_json TEXT NOT NULL, bytes BLOB NOT NULL, PRIMARY KEY (match_id, attempt, map_ordinal, half))`);
    raw.prepare(`INSERT INTO ${SHADOW_STORE_TABLE} VALUES (4242, 1, 0, 2, 'aa', 3, 'partial', '2026-12-01T00:00:00.000Z', 'match', '{"verdict":"match"}', x'010203')`).run();
    raw.close();
    const store = new SqliteShadowStore(path, { maxAgeDays: 0, maxBytes: 0 });
    expect(store.get(KEY)).toMatchObject({ sha256: 'aa', final: 'partial', box: null });
    expect(store.list()[0].box).toBeNull();
    store.close();
    // opening it again does not add the column twice
    new SqliteShadowStore(path, { maxAgeDays: 0, maxBytes: 0 }).close();
  });
});

describe('the wiring in src/server.ts', () => {
  const ENV = ['MAPI_SHADOW_INGEST', 'MAPI_SHADOW_TOKEN', 'MAPI_SHADOW_DB', 'MAPI_SHADOW_HMAC_SECRET', 'MAPI_BOX_HMAC_SECRETS', 'MAPI_BOX_HMAC_SECRETS_FILE'] as const;
  let dir = '';
  let saved: Record<string, string | undefined> = {};
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'mapi-box-server-'));
    saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
    for (const k of ENV) delete process.env[k];
  });
  afterEach(async () => {
    await app?.close(); app = null;
    for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    rmSync(dir, { recursive: true, force: true });
  });

  function seeded(): DB {
    const db = openDb(':memory:');
    db.prepare("INSERT INTO seasons (name) VALUES ('t')").run();
    db.prepare(`INSERT INTO matches (id, season_id, state, campaign, winner, team_a_score, team_b_score, origin)
                VALUES (4242, 1, 'completed', 'no_mercy', 'a', 900, 700, 'queue')`).run();
    db.prepare('INSERT INTO match_maps (match_id, ordinal, map, team_a_score, team_b_score) VALUES (4242, 0, ?, 900, 700)').run(MAP);
    db.prepare("INSERT INTO match_rounds (match_id, ordinal, half, surv_team, score) VALUES (4242, 0, 1, 'a', 900), (4242, 0, 2, 'b', 700)").run();
    return db;
  }
  async function server(env: Partial<Record<(typeof ENV)[number], string>>) {
    Object.assign(process.env, { MAPI_SHADOW_INGEST: '1', MAPI_SHADOW_TOKEN: TOKEN, MAPI_SHADOW_DB: join(dir, 'shadow.db'), ...env });
    app = await buildServer({ config: loadConfig({}), db: seeded(), orchestrator: stubOrchestrator(), serverCleaner: async () => {}, serverExec: async () => {} });
    await app.ready();
    return app;
  }
  const body = buildRecord({ header: { matchId: '4242' } });

  it('MAPI_BOX_HMAC_SECRETS: each box signs as itself', async () => {
    const a = await server({ MAPI_BOX_HMAC_SECRETS: JSON.stringify(BOXES) });
    expect((await upload(a, body)).statusCode).toBe(401);
    expect((await upload(a, body, asBox(RIVER, K_DALLAS, body))).statusCode).toBe(401);
    expect((await upload(a, body, asBox('riverside-9', K_RIVER, body))).statusCode).toBe(401);
    expect((await upload(a, body, asBox(RIVER, K_RIVER, body))).json()).toMatchObject({ ok: true, box: RIVER });
  });

  it('MAPI_BOX_HMAC_SECRETS_FILE: the same map from a file', async () => {
    const file = join(dir, 'boxes.json');
    writeFileSync(file, JSON.stringify(BOXES));
    const a = await server({ MAPI_BOX_HMAC_SECRETS_FILE: file });
    expect((await upload(a, body, asBox(DALLAS, K_DALLAS, body))).json()).toMatchObject({ ok: true, box: DALLAS });
  });

  it('a box map that cannot be read keeps the route off: it never falls back to token only', async () => {
    const a = await server({ MAPI_BOX_HMAC_SECRETS: '{"riverside-1": 7}' });
    expect((await upload(a, body)).statusCode).toBe(404);
    expect((await upload(a, body, asBox(RIVER, K_RIVER, body))).statusCode).toBe(404);
  });

  it('MAPI_SHADOW_HMAC_SECRET alone still works the older way', async () => {
    const a = await server({ MAPI_SHADOW_HMAC_SECRET: K_SINGLE });
    expect((await upload(a, body, { 'x-mapi-signature': `sha256=${shadowSignature(K_SINGLE, KEY, 'complete', sha(body))}` })).json()).toMatchObject({ ok: true, box: null });
  });
});
