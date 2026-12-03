// Health-run scoring (test) on the public match page: GET /api/matches/:id
// carries `healthRun` for a completed, unvoided match with alt data, behind
// the match's own visibility, and nothing staff only.
import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { openDb, type DB } from '../src/db.js';
import { loadConfig } from '../src/config.js';
import { buildServer } from '../src/server.js';
import { authedCookie, stubOrchestrator } from './helpers.js';
import { seedPlayers, seedMatch } from './weeklyFixtures.js';
import { halfPartsHr2 } from '../src/altScore.js';
import { publicHealthRun } from '../src/altScoringReport.js';

let db: DB;
let app: FastifyInstance;
let ids: string[];
let outsider: string;
let mod: string;

const GARAGE = 'l4d_vs_airport03_garage';

beforeEach(async () => {
  db = openDb(':memory:');
  const all = seedPlayers(db, 10);
  ids = all.slice(0, 8);
  outsider = all[8];
  mod = all[9];
  db.prepare('UPDATE players SET is_mod = 1 WHERE steamid = ?').run(mod);
  app = await buildServer({ config: loadConfig({}), db, orchestrator: stubOrchestrator(), serverCleaner: async () => {}, serverExec: async () => {} });
});

function matchWith(o: Parameters<typeof seedMatch>[1] extends infer T ? Partial<T> : never = {}): number {
  const lines = ids.map((id, i) => ({ id, team: (i < 4 ? 'a' : 'b') as 'a' | 'b' }));
  return seedMatch(db, { endedAt: '2026-11-20 12:00:00', lines, ...o });
}

function mapsAndRounds(id: number, names: string[]): void {
  names.forEach((m, o) => {
    db.prepare('INSERT INTO match_maps (match_id, ordinal, map, team_a_score, team_b_score) VALUES (?, ?, ?, 0, 0)').run(id, o, m);
    db.prepare("INSERT INTO match_rounds (match_id, ordinal, half, surv_team, score) VALUES (?, ?, 1, 'a', 300), (?, ?, 2, 'b', 200)").run(id, o, id, o);
  });
}

/** A row under `rule` with ws/ts/ds raw and the given stored parts. */
function altRow(id: number, o: number, half: 1 | 2, rule: 'hr1' | 'hr2', raw: { ws?: number; ts?: number; ds?: number }, parts: { walk: number; tank: number; door: number },
  extra: { mapLen?: number; tankDmg?: number; tankDmgPts?: number; tanks?: number; survivorsIn?: number } = {}): void {
  db.prepare(`INSERT INTO match_round_alt (match_id, ordinal, half, rule, surv_team, walk, tank, door, walk_mult, door_mult,
      ws, wt, wr, ts, tt, tr, ds, dt, dr, tank_pct, tank_by, tanks, survivors_in, source, map_len, walk_pool, tank_dmg, tank_dmg_pts)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1.15, 1.75, ?, 0, 0, ?, 0, 0, ?, 0, 0, NULL, NULL, ?, ?, 'dump', ?, ?, ?, ?)`)
    .run(id, o, half, rule, half === 1 ? 'a' : 'b', parts.walk, parts.tank, parts.door, raw.ws ?? 0, raw.ts ?? 0, raw.ds ?? 0,
      extra.tanks ?? 0, extra.survivorsIn ?? 0, extra.mapLen ?? null, extra.mapLen ? 987.35 : null, extra.tankDmg ?? null, extra.tankDmgPts ?? null);
}

async function get(id: number, steamid?: string) {
  const cookies = steamid ? await authedCookie(app, db, steamid) : undefined;
  return app.inject({ method: 'GET', url: `/api/matches/${id}`, cookies });
}

// Garage's walking pool (38 x 25983 / 1000 = 987.35), the tank and the door at the default rule numbers.
const MAX = { walk: 987, tank: 300, door: 500, total: 1787 };

describe('GET /api/matches/:id healthRun', () => {
  it('is absent for a match with no alt data', async () => {
    const id = matchWith();
    mapsAndRounds(id, [GARAGE]);
    const res = await get(id);
    expect(res.statusCode).toBe(200);
    expect(res.json()).not.toHaveProperty('healthRun');
  });

  it('shows server-computed hr2 rows per map, with the tank split and totals, and nothing staff only', async () => {
    const id = matchWith({ winner: 'a', a: 300, b: 200 });
    mapsAndRounds(id, [GARAGE]);
    // Half 1: the server computed it (walk 494, tank 100 + 86, door 131). Half 2: a wipe, tank damage 75.
    altRow(id, 0, 1, 'hr2', { ws: 255, ts: 219.3, ds: 133.875 }, { walk: 494, tank: 186, door: 131 }, { mapLen: 25983, tankDmg: 1, tankDmgPts: 100, tanks: 1, survivorsIn: 3 });
    altRow(id, 0, 2, 'hr2', { ws: 127.5 }, { walk: 900, tank: 75, door: 0 }, { mapLen: 25983, tankDmg: 0.75, tankDmgPts: 75, tanks: 1 });
    const body = (await get(id)).json();
    // The stored parts are shown as stored (900 does not match its raw: the public view carries no mismatch flag).
    expect(body.healthRun).toEqual({
      scoring: 'std', recalculated: false, complete: true, totalA: 811, totalB: 975, otherWinner: true,
      maps: [{
        ordinal: 0, map: GARAGE, halves: [
          { half: 1, team: 'a', walk: 494, tank: 186, door: 131, total: 811, tankDamage: 100, tankHealth: 86, hadTank: true, survivorsIn: 3, recalculated: false, max: MAX },
          { half: 2, team: 'b', walk: 900, tank: 75, door: 0, total: 975, tankDamage: 75, tankHealth: 0, hadTank: true, survivorsIn: 0, recalculated: false, max: MAX },
        ],
      }],
    });
    const text = JSON.stringify(body.healthRun);
    for (const k of ['mismatch', 'ws', 'raw', 'hr1', 'rule', 'curve', 'mapLen', 'walkPool', 'damageShare']) expect(text).not.toContain(`"${k}`);
  });

  it('recalculates halves recorded under hr1, the tank damage from the survivors\' damage stats', async () => {
    const id = matchWith({ winner: 'a' });
    mapsAndRounds(id, [GARAGE]);
    altRow(id, 0, 1, 'hr1', { ws: 255, ts: 219.3 }, { walk: 704, tank: 129, door: 0 }, { tanks: 1 });
    altRow(id, 0, 2, 'hr1', { ws: 127.5 }, { walk: 352, tank: 0, door: 0 }, { tanks: 1 });
    for (const [i, v] of [3000, 3000].entries()) {
      db.prepare("INSERT INTO match_round_stats (match_id, ordinal, half, player_id, stat, value) VALUES (?, 0, 2, ?, 'tank_damage', ?)").run(id, ids[4 + i], v);
    }
    const hr = (await get(id)).json().healthRun;
    expect(hr).toMatchObject({ recalculated: true, complete: true, totalA: 494 + 186, totalB: 247 + 75, otherWinner: false });
    expect(hr.maps[0].halves).toEqual([
      { half: 1, team: 'a', walk: 494, tank: 186, door: 0, total: 680, tankDamage: 100, tankHealth: 86, hadTank: true, survivorsIn: 0, recalculated: true, max: MAX },
      { half: 2, team: 'b', walk: 247, tank: 75, door: 0, total: 322, tankDamage: 75, tankHealth: 0, hadTank: true, survivorsIn: 0, recalculated: true, max: MAX },
    ]);
    expect(halfPartsHr2({ ws: 127.5, wt: 0, wr: 0, ts: 0, tt: 0, tr: 0, ds: 0, dt: 0, dr: 0 }, 25983, 0.75).total).toBe(322);
  });

  it('a map with no known length is shown without numbers, and the match is not complete', async () => {
    const id = matchWith({ winner: 'b' });
    mapsAndRounds(id, [GARAGE, 'l4d_custom_nowhere']);
    altRow(id, 0, 1, 'hr1', { ws: 255 }, { walk: 1, tank: 0, door: 0 });
    altRow(id, 0, 2, 'hr1', { ws: 127.5 }, { walk: 1, tank: 0, door: 0 });
    altRow(id, 1, 1, 'hr1', { ws: 255 }, { walk: 1, tank: 0, door: 0 });
    const hr = (await get(id)).json().healthRun;
    expect(hr).toMatchObject({ recalculated: true, complete: false, totalA: 494, totalB: 247, otherWinner: false });
    expect(hr.maps[1]).toEqual({ ordinal: 1, map: 'l4d_custom_nowhere', halves: [
      { half: 1, team: 'a', walk: null, tank: null, door: null, total: null, tankDamage: null, tankHealth: null, hadTank: false, survivorsIn: 0, recalculated: true, max: null },
    ] });
  });

  it('is absent for a voided or aborted match', async () => {
    for (const o of [{ voided: true, state: 'aborted' }, { state: 'aborted', winner: null }]) {
      const id = matchWith(o as never);
      mapsAndRounds(id, [GARAGE]);
      altRow(id, 0, 1, 'hr2', { ws: 255 }, { walk: 494, tank: 0, door: 0 }, { mapLen: 25983, tankDmg: 0, tankDmgPts: 0 });
      const res = await get(id);
      expect(res.statusCode).toBe(200);
      expect(res.json()).not.toHaveProperty('healthRun');
    }
  });

  it('follows the match\'s visibility: a participants or staff match is a 404 to anyone it is hidden from', async () => {
    const priv = matchWith({ kind: 'scrim', visibility: 'participants' });
    const staff = matchWith({ kind: 'scrim', visibility: 'staff' });
    for (const id of [priv, staff]) {
      mapsAndRounds(id, [GARAGE]);
      altRow(id, 0, 1, 'hr2', { ws: 255 }, { walk: 494, tank: 0, door: 0 }, { mapLen: 25983, tankDmg: 0, tankDmgPts: 0 });
    }
    for (const id of [priv, staff]) {
      expect((await get(id)).statusCode).toBe(404);
      expect((await get(id, outsider)).statusCode).toBe(404);
      expect((await get(id, mod)).json().healthRun).toMatchObject({ totalA: 494 });
    }
    expect((await get(priv, ids[0])).json().healthRun).toMatchObject({ totalA: 494 });
    expect((await get(staff, ids[0])).statusCode).toBe(404);
  });
});

describe('publicHealthRun review fixes', () => {
  function oneMap(o: Record<string, unknown> = {}): number {
    const id = matchWith(o as never);
    mapsAndRounds(id, [GARAGE]);
    return id;
  }

  it('a tie in the test totals is not the other team ahead, nor is a real draw', async () => {
    const tie = oneMap({ winner: 'a' });
    altRow(tie, 0, 1, 'hr2', { ws: 255 }, { walk: 494, tank: 0, door: 0 }, { mapLen: 25983, tankDmg: 0, tankDmgPts: 0 });
    altRow(tie, 0, 2, 'hr2', { ws: 255 }, { walk: 494, tank: 0, door: 0 }, { mapLen: 25983, tankDmg: 0, tankDmgPts: 0 });
    expect((await get(tie)).json().healthRun).toMatchObject({ totalA: 494, totalB: 494, otherWinner: false });
    const draw = oneMap({ winner: 'draw' });
    altRow(draw, 0, 1, 'hr2', { ws: 255 }, { walk: 494, tank: 0, door: 0 }, { mapLen: 25983, tankDmg: 0, tankDmgPts: 0 });
    altRow(draw, 0, 2, 'hr2', { ws: 127.5 }, { walk: 247, tank: 0, door: 0 }, { mapLen: 25983, tankDmg: 0, tankDmgPts: 0 });
    expect((await get(draw)).json().healthRun).toMatchObject({ complete: true, otherWinner: false });
  });

  it('a forfeited match shows its totals but never the other team ahead', async () => {
    const id = oneMap({ winner: 'a' });
    db.prepare("UPDATE matches SET forfeit_team = 'b' WHERE id = ?").run(id);
    altRow(id, 0, 1, 'hr2', { ws: 127.5 }, { walk: 247, tank: 0, door: 0 }, { mapLen: 25983, tankDmg: 0, tankDmgPts: 0 });
    altRow(id, 0, 2, 'hr2', { ws: 255 }, { walk: 494, tank: 0, door: 0 }, { mapLen: 25983, tankDmg: 0, tankDmgPts: 0 });
    expect((await get(id)).json().healthRun).toMatchObject({ complete: true, totalA: 247, totalB: 494, otherWinner: false });
  });

  it('shows the damage points the plugin sent, not ones recomputed from the 3-decimal share', async () => {
    const id = oneMap();
    // 2043/8000 short: the plugin's share 0.744625 scored 74; td=0.745 would recompute 75.
    altRow(id, 0, 1, 'hr2', { ws: 255 }, { walk: 494, tank: 74, door: 0 }, { mapLen: 25983, tankDmg: 0.745, tankDmgPts: 74, tanks: 1 });
    altRow(id, 0, 2, 'hr2', { ws: 255 }, { walk: 494, tank: 0, door: 0 }, { mapLen: 25983, tankDmg: 0, tankDmgPts: 0 });
    const hr = (await get(id)).json().healthRun;
    expect(hr.maps[0].halves[0]).toMatchObject({ tank: 74, tankDamage: 74, tankHealth: 0, total: 568 });
    expect(hr).toMatchObject({ totalA: 568, totalB: 494 });
  });

  it('clamps the tank health part at 0 and says whether a tank came', async () => {
    const id = oneMap();
    // A stored tdp above the stored tank (a server bug): health would be -20.
    altRow(id, 0, 1, 'hr2', {}, { walk: 0, tank: 80, door: 0 }, { mapLen: 25983, tankDmg: 1, tankDmgPts: 100, tanks: 1 });
    altRow(id, 0, 2, 'hr2', {}, { walk: 0, tank: 0, door: 0 }, { mapLen: 25983, tankDmg: 0, tankDmgPts: 0, tanks: 0 });
    const [paid, none] = (await get(id)).json().healthRun.maps[0].halves;
    expect(paid).toMatchObject({ tank: 80, tankDamage: 100, tankHealth: 0, hadTank: true });
    expect(none).toMatchObject({ tank: 0, tankDamage: 0, tankHealth: 0, hadTank: false });
  });

  it('a recalculated half with an unpaid tank and no tank_damage rows at all is unavailable, not 0', async () => {
    const id = oneMap();
    altRow(id, 0, 1, 'hr1', { ws: 255 }, { walk: 1, tank: 0, door: 0 }, { tanks: 1 });
    altRow(id, 0, 2, 'hr1', { ws: 255 }, { walk: 1, tank: 0, door: 0 }, { tanks: 1 });
    // Half 2 has a tank_damage row (0 damage done): used as it is.
    db.prepare("INSERT INTO match_round_stats (match_id, ordinal, half, player_id, stat, value) VALUES (?, 0, 2, ?, 'tank_damage', 0)").run(id, ids[4]);
    const hr = (await get(id)).json().healthRun;
    expect(hr).toMatchObject({ complete: false, totalA: 0, totalB: 494 });
    expect(hr.maps[0].halves[0]).toMatchObject({ walk: null, tank: null, total: null });
    expect(hr.maps[0].halves[1]).toMatchObject({ walk: 494, tank: 0, tankDamage: 0 });
  });

  it('reads one match by key: other matches\' rows change nothing, and no statement scans a whole table', async () => {
    const id = oneMap({ winner: 'b' });
    altRow(id, 0, 1, 'hr1', { ws: 255 }, { walk: 1, tank: 0, door: 0 }, { tanks: 1 });
    altRow(id, 0, 2, 'hr2', { ws: 127.5 }, { walk: 247, tank: 0, door: 0 }, { mapLen: 25983, tankDmg: 0, tankDmgPts: 0 });
    db.prepare("INSERT INTO match_round_stats (match_id, ordinal, half, player_id, stat, value) VALUES (?, 0, 1, ?, 'tank_damage', 4000)").run(id, ids[0]);
    const before = publicHealthRun(db, id);
    expect(before).toMatchObject({ totalA: 494 + 50, totalB: 247 });
    // Another match with rows at the same ordinal and half, under both rules, with tank damage of its own.
    const other = oneMap();
    altRow(other, 0, 1, 'hr2', { ws: 510 }, { walk: 987, tank: 300, door: 500 }, { mapLen: 25983, tankDmg: 1, tankDmgPts: 100, tanks: 1 });
    altRow(other, 0, 2, 'hr1', { ws: 510 }, { walk: 700, tank: 0, door: 0 }, { tanks: 1 });
    db.prepare("INSERT INTO match_round_stats (match_id, ordinal, half, player_id, stat, value) VALUES (?, 0, 1, ?, 'tank_damage', 8000)").run(other, ids[0]);
    expect(publicHealthRun(db, id)).toEqual(before);

    const seen: string[] = [];
    const prepare = db.prepare.bind(db);
    const spy = vi.spyOn(db, 'prepare').mockImplementation(((sql: string) => { seen.push(sql); return prepare(sql); }) as typeof db.prepare);
    publicHealthRun(db, id);
    spy.mockRestore();
    expect(seen.length).toBeGreaterThan(0);
    for (const sql of seen) {
      const n = (sql.match(/\?/g) ?? []).length;
      const plan = (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...Array(n).fill(id)) as { detail: string }[]).map((p) => p.detail);
      expect(plan.filter((d) => /^SCAN|LIST SUBQUERY/.test(d)), sql).toEqual([]);
    }
  });
});

describe('GET /api/matches/:id healthRun, a match played under health-run scoring', () => {
  it('scoring hr2, the old scoring per half where sent, and never an other winner', async () => {
    const id = matchWith({ winner: 'a' });
    db.prepare("UPDATE matches SET scoring_rule = 'hr2', scoring_seen = 'hr2' WHERE id = ?").run(id);
    mapsAndRounds(id, [GARAGE]);
    altRow(id, 0, 1, 'hr2', { ws: 255 }, { walk: 494, tank: 0, door: 0 }, { mapLen: 25983 });
    altRow(id, 0, 2, 'hr2', { ws: 127.5 }, { walk: 900, tank: 0, door: 0 }, { mapLen: 25983 });
    db.prepare('INSERT INTO match_round_feeds (match_id, ordinal, half, parts_stock) VALUES (?, 0, 1, 560)').run(id);
    const hr = (await get(id)).json().healthRun;
    expect(hr).toMatchObject({ scoring: 'hr2', totalA: 494, totalB: 900, otherWinner: false });
    expect(hr.maps[0].halves[0].stock).toBe(560);
    expect(hr.maps[0].halves[1]).not.toHaveProperty('stock');
  });
});
