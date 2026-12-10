import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDb, type DB } from '../src/db.js';
import { buildServer } from '../src/server.js';
import { loadConfig } from '../src/config.js';
import { SHADOW_ROUTE, shadowSignature } from '../src/mapiShadowIngest.js';
import { SHADOW_STORE_TABLE } from '../src/mapiShadowStore.js';
import { stubOrchestrator } from './helpers.js';
import { buildRecord } from './helpers/mapiRecordBuild.js';

/**
 * The wiring in src/server.ts: the shadow ingest exists only when
 * MAPI_SHADOW_INGEST is exactly '1' AND MAPI_SHADOW_TOKEN is not empty. In
 * every other case the server is the server it was before: the path answers
 * what any unknown /api path answers, and no store file is made.
 */

const TOKEN = 'server-test-token';
const MAP = 'l4d_vs_hospital01_apartment';
const ENV = ['MAPI_SHADOW_INGEST', 'MAPI_SHADOW_TOKEN', 'MAPI_SHADOW_DB', 'MAPI_SHADOW_HMAC_SECRET', 'MAPI_SHADOW_MAX_AGE_DAYS', 'MAPI_SHADOW_MAX_BYTES'] as const;

let dir = '';
let storeFile = '';
let saved: Record<string, string | undefined> = {};
let app: FastifyInstance | null = null;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'mapi-shadow-server-'));
  storeFile = join(dir, 'mapi-shadow.db');
  saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
  for (const k of ENV) delete process.env[k];
});
afterEach(async () => {
  await app?.close(); app = null;
  for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  rmSync(dir, { recursive: true, force: true });
});

const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');

function seeded(): DB {
  const db = openDb(':memory:');
  db.prepare("INSERT INTO seasons (name) VALUES ('t')").run();
  db.prepare(`INSERT INTO matches (id, season_id, state, campaign, winner, team_a_score, team_b_score, origin)
              VALUES (4242, 1, 'completed', 'no_mercy', 'a', 900, 700, 'queue')`).run();
  db.prepare('INSERT INTO match_maps (match_id, ordinal, map, team_a_score, team_b_score) VALUES (4242, 0, ?, 900, 700)').run(MAP);
  db.prepare("INSERT INTO match_rounds (match_id, ordinal, half, surv_team, score) VALUES (4242, 0, 1, 'a', 900), (4242, 0, 2, 'b', 700)").run();
  return db;
}

async function server(db: DB, env: Partial<Record<(typeof ENV)[number], string>>) {
  await app?.close();
  for (const k of ENV) delete process.env[k];
  Object.assign(process.env, env);
  app = await buildServer({ config: loadConfig({}), db, orchestrator: stubOrchestrator(), serverCleaner: async () => {}, serverExec: async () => {} });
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

/** Rows per table plus SQLite's count of every row this connection changed. */
function liveState(db: DB) {
  const rows = (t: string) => db.prepare(`SELECT * FROM ${t} ORDER BY 1, 2, 3`).all();
  return {
    matches: rows('matches'), match_maps: rows('match_maps'), match_rounds: rows('match_rounds'),
    player_ratings: rows('player_ratings'), rating_history: rows('rating_history'), match_players: rows('match_players'),
  };
}
const tableNames = (db: DB) => (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as { name: string }[]).map((t) => t.name);

describe('server wiring of the shadow ingest: off by default', () => {
  it('with the flag unset, or anything but exactly 1, or no token, the path answers as an unknown /api path does and no store file is made', async () => {
    const db = seeded();
    const body = buildRecord({ header: { matchId: '4242' } });
    const off: Partial<Record<(typeof ENV)[number], string>>[] = [
      {},
      { MAPI_SHADOW_TOKEN: TOKEN },
      { MAPI_SHADOW_INGEST: '1' },
      { MAPI_SHADOW_INGEST: '1', MAPI_SHADOW_TOKEN: '' },
      { MAPI_SHADOW_INGEST: '1', MAPI_SHADOW_TOKEN: '   ' },
      { MAPI_SHADOW_INGEST: '0', MAPI_SHADOW_TOKEN: TOKEN },
      { MAPI_SHADOW_INGEST: 'true', MAPI_SHADOW_TOKEN: TOKEN },
      { MAPI_SHADOW_INGEST: ' 1', MAPI_SHADOW_TOKEN: TOKEN },
      { MAPI_SHADOW_INGEST: '11', MAPI_SHADOW_TOKEN: TOKEN },
    ];
    for (const env of off) {
      const a = await server(db, { ...env, MAPI_SHADOW_DB: storeFile });
      const got = await upload(a, body);
      // the same request to a path that has never existed: status, type and body must be identical
      const never = await a.inject({ method: 'POST', url: '/api/mapi/no-such-route', payload: body, headers: got.raw.req.headers as Record<string, string> });
      expect(got.statusCode, JSON.stringify(env)).toBe(404);
      expect(got.statusCode, JSON.stringify(env)).toBe(never.statusCode);
      expect(got.headers['content-type'], JSON.stringify(env)).toBe(never.headers['content-type']);
      expect(got.body.replace(SHADOW_ROUTE, '/api/mapi/no-such-route'), JSON.stringify(env)).toBe(never.body);
      expect(existsSync(storeFile), JSON.stringify(env)).toBe(false);
      expect(a.printRoutes({ commonPrefix: false }), JSON.stringify(env)).not.toContain('shadow-record');
    }
    expect(tableNames(db)).not.toContain(SHADOW_STORE_TABLE);
  });
});

describe('server wiring of the shadow ingest: on', () => {
  it('stores in its own file, answers the contract, and writes nothing to the PUG database', async () => {
    const db = seeded();
    const tablesBefore = tableNames(db);
    const a = await server(db, { MAPI_SHADOW_INGEST: '1', MAPI_SHADOW_TOKEN: TOKEN, MAPI_SHADOW_DB: storeFile });
    expect(existsSync(storeFile)).toBe(true);
    // taken after the server is up (its own start-up work is done), so every change after this is the ingest's
    const before = liveState(db);
    const changesBefore = (db.prepare('SELECT total_changes() AS n').get() as { n: number }).n;

    const body = buildRecord({ header: { matchId: '4242' } });
    const first = await upload(a, body);
    expect(first.statusCode).toBe(200);
    expect(first.json()).toMatchObject({ ok: true, slot: '4242:1:0:2', duplicate: false, superseded: false, final: 'complete', verdict: 'agree' });
    expect((await upload(a, body)).json()).toMatchObject({ duplicate: true });
    expect((await upload(a, buildRecord({ header: { matchId: '4242', buildId: 'other' } }))).statusCode).toBe(409);
    expect((await upload(a, buildRecord({ header: { map: 'l4d_vs_farm01_hilltop' } }), { 'x-mapi-half': '1' })).statusCode).toBe(409);
    expect((await upload(a, body, { 'x-mapi-match': '9' })).statusCode).toBe(404); // PUG does not know match 9
    expect((await upload(a, body, { 'x-mapi-map': '5' })).statusCode).toBe(404); // nor a map 5 of this match
    expect((await upload(a, Buffer.from(body.subarray(0, body.length - 3)), { 'x-mapi-half': '1' })).statusCode).toBe(422);
    expect((await upload(a, body, { 'x-mapi-shadow-token': 'wrong' })).statusCode).toBe(404);
    const half1 = await upload(a, Buffer.from(body.subarray(0, body.length - 20)), { 'x-mapi-half': '1', 'x-mapi-final': 'partial' });
    expect(half1.json()).toMatchObject({ final: 'partial', verdict: 'incomplete' });
    expect((await upload(a, body, { 'x-mapi-half': '1' })).json()).toMatchObject({ superseded: true, final: 'complete' });

    // PUG: not one row changed anywhere, no table added, the live tables exactly as they were
    expect((db.prepare('SELECT total_changes() AS n').get() as { n: number }).n).toBe(changesBefore);
    expect(liveState(db)).toEqual(before);
    expect(tableNames(db)).toEqual(tablesBefore);
    expect(tableNames(db)).not.toContain(SHADOW_STORE_TABLE);

    // the shadow file: the two slots, and only its own table
    await a.close(); app = null;
    const raw = new Database(storeFile, { readonly: true });
    const slots = raw.prepare(`SELECT match_id, attempt, map_ordinal, half, final, verdict, sha256, size FROM ${SHADOW_STORE_TABLE} ORDER BY half`).all();
    const tables = (raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as { name: string }[]).map((t) => t.name);
    raw.close();
    expect(tables).toEqual([SHADOW_STORE_TABLE]);
    expect(slots).toEqual([
      { match_id: 4242, attempt: 1, map_ordinal: 0, half: 1, final: 'complete', verdict: 'agree', sha256: sha(body), size: body.length },
      { match_id: 4242, attempt: 1, map_ordinal: 0, half: 2, final: 'complete', verdict: 'agree', sha256: sha(body), size: body.length },
    ]);
  });

  it('is durable across a server restart, and switching the flag off again removes the route and keeps the file', async () => {
    const db = seeded();
    const body = buildRecord({ header: { matchId: '4242' } });
    const on = { MAPI_SHADOW_INGEST: '1', MAPI_SHADOW_TOKEN: TOKEN, MAPI_SHADOW_DB: storeFile };
    let a = await server(db, on);
    expect((await upload(a, body)).json()).toMatchObject({ ok: true, duplicate: false });
    a = await server(db, on); // a restart
    expect((await upload(a, body)).json()).toMatchObject({ ok: true, duplicate: true, final: 'complete' });
    expect((await upload(a, buildRecord({ header: { matchId: '4242', buildId: 'other' } }))).statusCode).toBe(409);
    a = await server(db, { MAPI_SHADOW_DB: storeFile }); // flag off
    expect((await upload(a, body)).statusCode).toBe(404);
    expect(existsSync(storeFile)).toBe(true);
  });
});

describe('server wiring: signing and retention from the environment', () => {
  const SECRET = 'server-hmac-secret';
  const signed = (body: Buffer, half: 1 | 2 = 2) => ({ 'x-mapi-signature': `sha256=${shadowSignature(SECRET, { matchId: 4242, attempt: 1, mapOrdinal: 0, half }, 'complete', sha(body))}` });

  it('MAPI_SHADOW_HMAC_SECRET set: an unsigned or badly signed upload is a 401, a signed one stores', async () => {
    const db = seeded();
    const a = await server(db, { MAPI_SHADOW_INGEST: '1', MAPI_SHADOW_TOKEN: TOKEN, MAPI_SHADOW_DB: storeFile, MAPI_SHADOW_HMAC_SECRET: SECRET });
    const body = buildRecord({ header: { matchId: '4242' } });
    expect((await upload(a, body)).statusCode).toBe(401);
    expect((await upload(a, body, signed(body, 1))).statusCode).toBe(401); // signed for half 1, sent as half 2
    const ok = await upload(a, body, signed(body));
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ ok: true, slot: '4242:1:0:2' });
  });

  it('MAPI_SHADOW_HMAC_SECRET unset or blank: token only, as before', async () => {
    const db = seeded();
    for (const extra of [{}, { MAPI_SHADOW_HMAC_SECRET: '  ' }]) {
      const a = await server(db, { MAPI_SHADOW_INGEST: '1', MAPI_SHADOW_TOKEN: TOKEN, MAPI_SHADOW_DB: storeFile, ...extra });
      const body = buildRecord({ header: { matchId: '4242' } });
      expect((await upload(a, body)).statusCode, JSON.stringify(extra)).toBe(200);
    }
  });

  it('MAPI_SHADOW_MAX_BYTES caps the store: the older half goes when the newer one is written', async () => {
    const db = seeded();
    const body = buildRecord({ header: { matchId: '4242' } });
    const a = await server(db, { MAPI_SHADOW_INGEST: '1', MAPI_SHADOW_TOKEN: TOKEN, MAPI_SHADOW_DB: storeFile, MAPI_SHADOW_MAX_BYTES: String(body.length), MAPI_SHADOW_MAX_AGE_DAYS: '0' });
    expect((await upload(a, body, { 'x-mapi-half': '1' })).statusCode).toBe(200);
    await new Promise((r) => setTimeout(r, 5)); // a later received_at
    expect((await upload(a, body)).statusCode).toBe(200);
    await a.close(); app = null;
    const raw = new Database(storeFile, { readonly: true });
    const halves = (raw.prepare(`SELECT half FROM ${SHADOW_STORE_TABLE}`).all() as { half: number }[]).map((r) => r.half);
    raw.close();
    expect(halves).toEqual([2]);
  });

  it('junk retention values do not stop the server: the defaults apply', async () => {
    const db = seeded();
    const a = await server(db, { MAPI_SHADOW_INGEST: '1', MAPI_SHADOW_TOKEN: TOKEN, MAPI_SHADOW_DB: storeFile, MAPI_SHADOW_MAX_BYTES: 'lots', MAPI_SHADOW_MAX_AGE_DAYS: '-1' });
    expect((await upload(a, buildRecord({ header: { matchId: '4242' } }))).statusCode).toBe(200);
  });
});
