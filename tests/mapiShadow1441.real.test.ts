import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openDb, type DB } from '../src/db.js';
import { buildServer } from '../src/server.js';
import { loadConfig } from '../src/config.js';
import { parseDump } from '../src/dumpParse.js';
import { SHADOW_ROUTE, shadowSignature, type ShadowSlotKey } from '../src/mapiShadowIngest.js';
import { SHADOW_STORE_TABLE } from '../src/mapiShadowStore.js';
import type { ShadowReport } from '../src/mapiShadowCompare.js';
import { stubOrchestrator } from './helpers.js';

/**
 * Real-record proof: Match 1441, the first live 8-human Mod API 0.8 canary
 * (Riverside #5, blood_harvest, 4 maps). The four closed .mapirec files and
 * the match console (with the real sm_pug_dump answer, the ROUND_END lines
 * and the BALANCE inventories) are read from the analysis folder at run time
 * and never copied into git. Without that folder the suite is skipped.
 *
 * The PUG database is built from the console exactly as PUG would have
 * persisted it (matches, match_maps, match_players from the dump; one
 * match_rounds row per ROUND_END; one balance_patches row per BALANCE block),
 * then every file is posted through the real server wiring (src/server.ts,
 * MAPI_SHADOW_INGEST=1 with a token and an HMAC secret) into a shadow store
 * in a temp directory.
 *
 * MAPI_1441_OUT=<path> also writes the reports as JSON.
 */

const DIR = process.env.MAPI_1441_DIR ?? '/home/volence/l4d/analysis/mod-api-2026-11-19/post3b/canary/match-1441';
const FILES = [
  'l4d_vs_farm01_hilltop-1796883591.mapirec',
  'l4d_vs_farm02_traintunnel-1796884434.mapirec',
  'l4d_vs_farm03_bridge-1796884812.mapirec',
  'l4d_vs_farm04_barn-1796885542.mapirec',
];
const MAPS = ['l4d_vs_farm01_hilltop', 'l4d_vs_farm02_traintunnel', 'l4d_vs_farm03_bridge', 'l4d_vs_farm04_barn'];
const MATCH = 1441;
const TOKEN = 'proof-1441-token';
const SECRET = 'proof-1441-hmac-secret';
const ENV = ['MAPI_SHADOW_INGEST', 'MAPI_SHADOW_TOKEN', 'MAPI_SHADOW_DB', 'MAPI_SHADOW_HMAC_SECRET', 'MAPI_SHADOW_MAX_AGE_DAYS', 'MAPI_SHADOW_MAX_BYTES'] as const;

const present = existsSync(join(DIR, 'match-console.txt')) && FILES.every((f) => existsSync(join(DIR, 'mapi_records', f)));

const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');

interface Round { map: string; half: 1 | 2; surv: 'a' | 'b'; score: number }

/** The PUG database for match 1441, from the console. Returns the db and what went in. */
function pugFromConsole(text: string) {
  const lines = text.split(/\r?\n/);
  // the dump: the DUMP block up to its END line
  const start = lines.findIndex((l) => l.startsWith(`DUMP match=${MATCH} `));
  const end = lines.findIndex((l, i) => i > start && l.startsWith('END '));
  const dump = parseDump(lines.slice(start, end + 1).join('\n'));
  if (!dump) throw new Error('match 1441: the console holds no readable dump');

  const rounds: Round[] = [];
  for (const l of lines) {
    const m = /PUG \w+ ROUND_END map=(\S+) half=([12]) surv=([ab]) score=(\d+)/.exec(l);
    if (m) rounds.push({ map: m[1], half: Number(m[2]) as 1 | 2, surv: m[3] as 'a' | 'b', score: Number(m[4]) });
  }
  // BALANCE blocks in order: parts until BALANCE_END; one block per half played
  const blocks: { half: number; inv: Record<string, string> }[] = [];
  let cur: { half: number; inv: Record<string, string> } | null = null;
  for (const l of lines) {
    const part = /PUG \w+ BALANCE half=([12]) part=(\d+) (.*)$/.exec(l);
    if (part) {
      if (part[2] === '0') { cur = { half: Number(part[1]), inv: {} }; blocks.push(cur); }
      for (const tok of part[3].split(/\s+/)) {
        const eq = tok.indexOf('=');
        if (eq <= 0) continue;
        const k = tok.slice(0, eq);
        if (k === 'lseq' || k === 'mac') continue;
        cur!.inv[k] = tok.slice(eq + 1);
      }
    }
  }

  const db = openDb(':memory:');
  db.prepare("INSERT INTO seasons (name) VALUES ('proof')").run();
  db.prepare(`INSERT INTO matches (id, season_id, state, campaign, winner, team_a_score, team_b_score, origin)
              VALUES (?, 1, 'completed', 'blood_harvest', ?, ?, ?, 'queue')`).run(MATCH, dump.winner, dump.totalA, dump.totalB);
  dump.maps.forEach((m, i) => db.prepare('INSERT INTO match_maps (match_id, ordinal, map, team_a_score, team_b_score) VALUES (?, ?, ?, ?, ?)').run(MATCH, i, m.map, m.a, m.b));
  dump.players.forEach((p, i) => {
    db.prepare("INSERT INTO players (steamid, name, status) VALUES (?, ?, 'active')").run(p.steamid, `player${i + 1}`);
    db.prepare(`INSERT INTO match_players (match_id, player_id, team, si_damage, si_kills, common_kills, ff_dealt, revives, joined_map)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(MATCH, p.steamid, p.team, p.sidmg, p.sikill, p.ck, p.ff, p.rev, p.joinedMap);
  });
  rounds.forEach((r, i) => {
    const ordinal = MAPS.indexOf(r.map);
    const block = blocks[i];
    let patch: number | null = null;
    if (block && block.half === r.half) {
      patch = i + 1;
      db.prepare(`INSERT INTO balance_patches (id, fingerprint, name, source, inputs_json, first_seen_at) VALUES (?, ?, ?, 'detected', ?, '2026-12-10 06:00:00')`)
        .run(patch, `proof-${patch}`, `1441 ${r.map} h${r.half}`, JSON.stringify(block.inv));
    }
    db.prepare('INSERT INTO match_rounds (match_id, ordinal, half, surv_team, score, sighted_patch_id) VALUES (?, ?, ?, ?, ?, ?)').run(MATCH, ordinal, r.half, r.surv, r.score, patch);
  });
  return { db, dump, rounds, blocks };
}

describe.skipIf(!present)('Match 1441 real records through the shadow ingest (HMAC on)', () => {
  let dir = '';
  let storeFile = '';
  let saved: Record<string, string | undefined> = {};
  let app: FastifyInstance;
  let db: DB;
  let seeded: ReturnType<typeof pugFromConsole>;
  const bytes = FILES.map((f) => (present ? readFileSync(join(DIR, 'mapi_records', f)) : Buffer.alloc(0)));
  const reports: Record<string, ShadowReport> = {};

  const post = (body: Buffer, key: ShadowSlotKey, o: { final?: 'complete' | 'partial'; sig?: string | null; shaHeader?: string } = {}) => {
    const final = o.final ?? 'complete';
    const headers: Record<string, string> = {
      'content-type': 'application/octet-stream', 'x-mapi-shadow-token': TOKEN,
      'x-mapi-match': String(key.matchId), 'x-mapi-attempt': String(key.attempt), 'x-mapi-map': String(key.mapOrdinal), 'x-mapi-half': String(key.half),
      'x-mapi-final': final, 'x-mapi-sha256': o.shaHeader ?? sha(body),
    };
    const sig = o.sig === undefined ? `sha256=${shadowSignature(SECRET, key, final, o.shaHeader ?? sha(body))}` : o.sig;
    if (sig !== null) headers['x-mapi-signature'] = sig;
    return app.inject({ method: 'POST', url: SHADOW_ROUTE, payload: body, headers });
  };
  const slot = (mapOrdinal: number, half: 1 | 2): ShadowSlotKey => ({ matchId: MATCH, attempt: 1, mapOrdinal, half });

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'mapi-shadow-1441-'));
    storeFile = join(dir, 'mapi-shadow.db');
    saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
    for (const k of ENV) delete process.env[k];
    Object.assign(process.env, { MAPI_SHADOW_INGEST: '1', MAPI_SHADOW_TOKEN: TOKEN, MAPI_SHADOW_DB: storeFile, MAPI_SHADOW_HMAC_SECRET: SECRET });
    seeded = pugFromConsole(readFileSync(join(DIR, 'match-console.txt'), 'latin1'));
    db = seeded.db;
    app = await buildServer({ config: loadConfig({}), db, orchestrator: stubOrchestrator(), serverCleaner: async () => {}, serverExec: async () => {} });
    await app.ready();
  });
  afterAll(async () => {
    await app?.close();
    for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    if (process.env.MAPI_1441_OUT) writeFileSync(process.env.MAPI_1441_OUT, `${JSON.stringify(reports, null, 2)}\n`);
    rmSync(dir, { recursive: true, force: true });
  });

  it('the PUG side is the real match: 4 maps, 8 players, 8 rounds, 8 BALANCE blocks', () => {
    expect(seeded.dump.maps.map((m) => m.map)).toEqual(MAPS);
    expect(seeded.dump.players).toHaveLength(8);
    expect(seeded.dump).toMatchObject({ matchId: MATCH, winner: 'b', totalA: 1811, totalB: 1925 });
    expect(seeded.rounds).toHaveLength(8);
    expect(seeded.blocks.map((b) => b.half)).toEqual([1, 2, 1, 2, 1, 2, 1, 2]);
  });

  it('all four files store as complete in both half slots, and PUG is not written', async () => {
    const changes = (db.prepare('SELECT total_changes() AS n').get() as { n: number }).n;
    for (let i = 0; i < 4; i++) {
      for (const half of [1, 2] as const) {
        const res = await post(bytes[i], slot(i, half));
        expect(res.statusCode, `${FILES[i]} h${half}: ${res.body}`).toBe(200);
        expect(res.json()).toMatchObject({ ok: true, duplicate: false, superseded: false, final: 'complete' });
      }
    }
    expect((db.prepare('SELECT total_changes() AS n').get() as { n: number }).n).toBe(changes);
    const raw = new Database(storeFile, { readonly: true });
    const rows = raw.prepare(`SELECT map_ordinal, half, final, verdict, report_json FROM ${SHADOW_STORE_TABLE} ORDER BY map_ordinal, half`).all() as { map_ordinal: number; half: number; final: string; verdict: string; report_json: string }[];
    raw.close();
    expect(rows).toHaveLength(8);
    for (const r of rows) {
      expect(r.final).toBe('complete');
      reports[`${MAPS[r.map_ordinal]} h${r.half}`] = JSON.parse(r.report_json) as ShadowReport;
    }
  });

  it('every report: complete map_end file, identity, map and half agree with PUG', () => {
    for (const [name, rep] of Object.entries(reports)) {
      expect(rep.record, name).toMatchObject({ status: 'complete', endReason: 'map_end', truncated: false, undecoded: 0, matchId: '1441' });
      const matched = rep.matched.map((i) => `${i.area}:${i.key}`);
      expect(matched, name).toEqual(expect.arrayContaining(['identity:match_id', 'identity:attempt', 'identity:map_ordinal', 'map:map', 'map:map (dump)', 'half:round_start']));
      expect(rep.mismatched.filter((i) => i.area === 'identity' || i.area === 'map' || i.area === 'half'), name).toEqual([]);
    }
  });

  it('map 1 (match id named mid ready-up): header empty, identity read from record.match_identity at tick 14535', () => {
    for (const half of ['h1', 'h2']) {
      const rep = reports[`l4d_vs_farm01_hilltop ${half}`];
      expect(rep.record.identitySource).toBe('match_identity');
      expect(rep.matched.find((i) => i.key === 'match_id')).toMatchObject({ record: '1441', pug: '1441', note: 'record.match_identity at tick 14535' });
      expect(rep.matched.find((i) => i.key === 'map_ordinal')).toMatchObject({ record: '1', pug: '1' });
      expect(rep.missingInRecord.filter((i) => i.area === 'identity')).toEqual([]);
    }
    for (const m of MAPS.slice(1)) expect(reports[`${m} h2`].record.identitySource).toBe('header');
  });

  it('negative: duplicate, truncated-claimed-complete, bad HMAC, wrong slot', async () => {
    const dup = await post(bytes[0], slot(0, 2));
    expect(dup.statusCode).toBe(200);
    expect(dup.json()).toMatchObject({ duplicate: true, final: 'complete' });

    const cut = bytes[1].subarray(0, bytes[1].length - 7);
    const trunc = await post(Buffer.from(cut), { ...slot(1, 1), attempt: 2 });
    expect(trunc.statusCode).toBe(422);
    expect(trunc.json()).toMatchObject({ status: 'partial' });
    // the same cut, honestly called partial, stores as partial and the whole file then supersedes it
    const part = await post(Buffer.from(cut), { ...slot(1, 1), attempt: 2 }, { final: 'partial' });
    expect(part.json()).toMatchObject({ ok: true, final: 'partial', verdict: 'incomplete' });
    const whole = await post(bytes[1], { ...slot(1, 1), attempt: 2 });
    expect(whole.json()).toMatchObject({ ok: true, superseded: true, final: 'complete' });

    expect((await post(bytes[2], { ...slot(2, 1), attempt: 3 }, { sig: null })).statusCode).toBe(401);
    expect((await post(bytes[2], { ...slot(2, 1), attempt: 3 }, { sig: `sha256=${'0'.repeat(64)}` })).statusCode).toBe(401);
    expect((await post(bytes[2], { ...slot(2, 1), attempt: 3 }, { sig: 'sha256=abc' })).statusCode).toBe(401);
    // a signature made for another slot does not carry over
    const other = `sha256=${shadowSignature(SECRET, slot(2, 1), 'complete', sha(bytes[2]))}`;
    expect((await post(bytes[2], { ...slot(2, 1), attempt: 3 }, { sig: other })).statusCode).toBe(401);
    // map 3's file posted as map 2: PUG's booking says traintunnel
    const wrongMap = await post(bytes[2], { ...slot(1, 1), attempt: 4 });
    expect(wrongMap.statusCode).toBe(409);
    // a match PUG does not know
    expect((await post(bytes[3], { ...slot(3, 1), matchId: 1442 })).statusCode).toBe(404);
  });
});
