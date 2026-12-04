// GET /api/scoring/recent: the public /scoring page's recent matches under
// health-run scoring (test).
import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { openDb, type DB } from '../src/db.js';
import { loadConfig } from '../src/config.js';
import { buildServer } from '../src/server.js';
import { authedCookie, stubOrchestrator } from './helpers.js';
import { seedPlayers, seedMatch } from './weeklyFixtures.js';
import { scoringRecent, stockLengths } from '../src/routes/scoringRecent.js';
import * as report from '../src/altScoringReport.js';
import { HR_CONFIG_DEFAULT } from '../src/altScore.js';

let db: DB;
let app: FastifyInstance;
let ids: string[];
let mod: string;

beforeEach(async () => {
  db = openDb(':memory:');
  const all = seedPlayers(db, 9);
  ids = all.slice(0, 8);
  mod = all[8];
  db.prepare('UPDATE players SET is_mod = 1 WHERE steamid = ?').run(mod);
  app = await buildServer({ config: loadConfig({}), db, orchestrator: stubOrchestrator(), serverCleaner: async () => {}, serverExec: async () => {} });
});

/** A one-map match with both halves under hr2 (complete unless `halves` is 1). */
function scored(o: Record<string, unknown> = {}, halves = 2, walkA = 494): number {
  const lines = ids.map((id, i) => ({ id, team: (i < 4 ? 'a' : 'b') as 'a' | 'b' }));
  const id = seedMatch(db, { endedAt: '2026-11-20 12:00:00', lines, a: 500, b: 400, winner: 'a', ...o } as never);
  db.prepare("INSERT INTO match_maps (match_id, ordinal, map, team_a_score, team_b_score) VALUES (?, 0, 'l4d_vs_airport03_garage', 500, 400)").run(id);
  db.prepare("INSERT INTO match_rounds (match_id, ordinal, half, surv_team, score) VALUES (?, 0, 1, 'a', 500), (?, 0, 2, 'b', 400)").run(id, id);
  const ins = db.prepare(`INSERT INTO match_round_alt (match_id, ordinal, half, rule, surv_team, walk, tank, door, walk_mult, door_mult,
      ws, wt, wr, ts, tt, tr, ds, dt, dr, tank_pct, tank_by, tanks, survivors_in, source, map_len, walk_pool, tank_dmg, tank_dmg_pts)
    VALUES (?, 0, ?, 'hr2', ?, ?, 0, 0, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, NULL, NULL, 0, 0, 'dump', 25983, 987.35, 0, 0)`);
  ins.run(id, 1, 'a', walkA);
  if (halves === 2) ins.run(id, 2, 'b', 247);
  return id;
}

const get = async (steamid?: string) => {
  const cookies = steamid ? await authedCookie(app, db, steamid) : undefined;
  const res = await app.inject({ method: 'GET', url: '/api/scoring/recent', cookies });
  expect(res.statusCode).toBe(200);
  return res.json() as { matches: Record<string, unknown>[]; lengths: Record<string, number> };
};

describe('GET /api/scoring/recent', () => {
  it('is empty with no test scoring', async () => {
    expect(await get()).toEqual({ matches: [], lengths: {}, mode: 'off', rules: HR_CONFIG_DEFAULT });
  });

  it('has no complete match with only one half scored, but the half still reports its length', async () => {
    scored({}, 0);
    expect(await get()).toEqual({ matches: [], lengths: { l4d_vs_airport03_garage: 25983 }, mode: 'off', rules: HR_CONFIG_DEFAULT });
  });

  it('lists the newest ten complete public PUGs, newest first, with real and test totals', async () => {
    // Team a's walk 100 + i against team b's 247: the test scoring has b ahead on every one, except the
    // newest, raised to 600.
    const made = Array.from({ length: 12 }, (_, i) => scored({}, 2, 100 + i));
    db.prepare('UPDATE match_round_alt SET walk = 600 WHERE match_id = ? AND half = 1').run(made[11]);
    const { matches } = await get();
    expect(matches.map((m) => m.id)).toEqual(made.slice(2).reverse());
    expect(matches[0]).toEqual({
      id: made[11], endedAt: '2026-11-20 12:00:00', campaign: 'no_mercy', realA: 500, realB: 400, testA: 600, testB: 247, otherAhead: false,
      scoring: 'std', otherA: 600, otherB: 247,
    });
    expect(matches[1]).toMatchObject({ id: made[10], testA: 110, testB: 247, otherAhead: true });
    expect(scoringRecent(db).length).toBe(10);
  });

  it('leaves out voided, aborted, scrim, hidden and incomplete matches, for every viewer', async () => {
    const good = scored();
    scored({ voided: true, state: 'aborted' });
    scored({ state: 'aborted', winner: null });
    scored({ kind: 'scrim' });
    scored({ visibility: 'participants' });
    scored({ visibility: 'staff' });
    scored({}, 1);
    expect((await get()).matches.map((m) => m.id)).toEqual([good]);
    // Signed in, even as staff or a player of the hidden ones: still only public matches.
    expect((await get(mod)).matches.map((m) => m.id)).toEqual([good]);
  });

  it('leaves out forfeits, and does not flag a tie or a real draw as the other team ahead', async () => {
    const tie = scored({}, 2, 247);
    const draw = scored({ winner: 'draw' });
    const forfeit = scored({ winner: 'a' });
    db.prepare("UPDATE matches SET forfeit_team = 'b' WHERE id = ?").run(forfeit);
    expect((await get()).matches.map((m) => [m.id, m.testA, m.testB, m.otherAhead])).toEqual([
      [draw, 494, 247, false],
      [tie, 247, 247, false],
    ]);
  });

  it('keeps a list 60 s, but an empty one only 10 s', async () => {
    const t = vi.spyOn(Date, 'now');
    try {
      t.mockReturnValue(1_000_000);
      expect((await get()).matches).toEqual([]);
      const id = scored();
      t.mockReturnValue(1_009_000);
      expect((await get()).matches).toEqual([]);
      t.mockReturnValue(1_010_001);
      expect((await get()).matches.map((m) => m.id)).toEqual([id]);
      scored();
      t.mockReturnValue(1_069_000);
      expect((await get()).matches).toHaveLength(1);
      t.mockReturnValue(1_070_002);
      expect((await get()).matches).toHaveLength(2);
    } finally {
      t.mockRestore();
    }
  });

  it('includes matches recalculated from hr1 rows, and skips one on a map with no known length', async () => {
    const lines = ids.map((id, i) => ({ id, team: (i < 4 ? 'a' : 'b') as 'a' | 'b' }));
    const mk = (map: string) => {
      const id = seedMatch(db, { endedAt: '2026-11-19 12:00:00', lines });
      db.prepare('INSERT INTO match_maps (match_id, ordinal, map, team_a_score, team_b_score) VALUES (?, 0, ?, 0, 0)').run(id, map);
      db.prepare("INSERT INTO match_rounds (match_id, ordinal, half, surv_team, score) VALUES (?, 0, 1, 'a', 0)").run(id);
      db.prepare(`INSERT INTO match_round_alt (match_id, ordinal, half, rule, surv_team, walk, tank, door, walk_mult, door_mult,
          ws, wt, wr, ts, tt, tr, ds, dt, dr, tank_pct, tank_by, tanks, survivors_in, source)
        VALUES (?, 0, 1, 'hr1', 'a', 350, 0, 0, 1, 1, 255, 0, 0, 0, 0, 0, 0, 0, 0, NULL, NULL, 0, 0, 'dump')`).run(id);
      return id;
    };
    const known = mk('l4d_vs_airport03_garage');
    mk('l4d_custom_nowhere');
    expect((await get()).matches).toEqual([expect.objectContaining({ id: known, testA: 494, testB: 0, otherAhead: false })]);
  });
});

describe('GET /api/scoring/recent lengths', () => {
  const setLen = (id: number, len: number) => db.prepare('UPDATE match_round_alt SET map_len = ? WHERE match_id = ?').run(len, id);

  it('gives each stock map the latest length a server reported, from completed unvoided matches only', () => {
    const old = scored();
    setLen(old, 25000);
    const newer = scored();
    setLen(newer, 26100);
    // Newer still, but voided, live, or with no length: ignored.
    const voided = scored();
    setLen(voided, 1);
    db.prepare("UPDATE matches SET voided_at = '2026-11-21 00:00:00' WHERE id = ?").run(voided);
    const live = scored();
    setLen(live, 2);
    db.prepare("UPDATE matches SET state = 'live' WHERE id = ?").run(live);
    setLen(scored(), 0);
    // A custom map is not a stock map.
    const custom = scored();
    db.prepare("UPDATE match_maps SET map = 'l4d_custom_nowhere' WHERE match_id = ?").run(custom);
    // hr1 rows carry no length.
    expect(stockLengths(db)).toEqual({ l4d_vs_airport03_garage: 26100 });
  });

  it('rides on the cached response; a failure leaves the lengths empty and the list intact', async () => {
    const id = scored();
    const spy = vi.spyOn(report, 'latestReportedLengths').mockImplementation(() => { throw new Error('boom'); });
    try {
      const body = await get();
      expect(body.lengths).toEqual({});
      expect(body.matches.map((m) => m.id)).toEqual([id]);
    } finally {
      spy.mockRestore();
    }
  });

  it('walks the hr2 rows by index, newest first, without scanning the table', () => {
    const seen: string[] = [];
    const prepare = db.prepare.bind(db);
    const spy = vi.spyOn(db, 'prepare').mockImplementation(((sql: string) => { seen.push(sql); return prepare(sql); }) as typeof db.prepare);
    stockLengths(db);
    spy.mockRestore();
    expect(seen).toHaveLength(1);
    const n = (seen[0].match(/\?/g) ?? []).length;
    const plan = (db.prepare(`EXPLAIN QUERY PLAN ${seen[0]}`).all(...Array(n).fill(1)) as { detail: string }[]).map((p) => p.detail);
    expect(plan[0]).toBe('SEARCH a USING INDEX idx_match_round_alt_rule (rule=?)');
    expect(plan.filter((d) => /^SCAN|TEMP B-TREE/.test(d))).toEqual([]);
  });
});

describe('health-run scoring real mode on /api/scoring/recent', () => {
  it('a match played under it: scoring hr2, the other scoring from each half\'s stock score; the mode is read fresh', async () => {
    const id = scored();
    db.prepare("UPDATE matches SET scoring_rule = 'hr2', scoring_seen = 'hr2', team_a_score = 494, team_b_score = 247 WHERE id = ?").run(id);
    db.prepare('UPDATE match_rounds SET score = CASE half WHEN 1 THEN 494 ELSE 247 END WHERE match_id = ?').run(id);
    const feed = db.prepare('INSERT INTO match_round_feeds (match_id, ordinal, half, parts_stock) VALUES (?, 0, ?, ?)');
    feed.run(id, 1, 300);
    feed.run(id, 2, 450);
    const body = await get() as unknown as { matches: Record<string, unknown>[]; mode: string };
    expect(body.mode).toBe('off');
    expect(body.matches[0]).toEqual({
      id, endedAt: '2026-11-20 12:00:00', campaign: 'no_mercy', realA: 494, realB: 247, testA: 494, testB: 247,
      scoring: 'hr2', otherA: 300, otherB: 450, otherAhead: true,
    });
    // The list is cached; the setting is not.
    db.prepare("INSERT INTO settings (key, value) VALUES ('health_run_real_mode', 'all_pugs')").run();
    expect(((await get()) as unknown as { mode: string }).mode).toBe('all_pugs');
    db.prepare("UPDATE settings SET value = 'selected' WHERE key = 'health_run_real_mode'").run();
    expect(((await get()) as unknown as { mode: string }).mode).toBe('selected');
  });

  it('a missing stock half leaves the other scoring unknown', () => {
    const id = scored();
    db.prepare("UPDATE matches SET scoring_rule = 'hr2' WHERE id = ?").run(id);
    db.prepare('INSERT INTO match_round_feeds (match_id, ordinal, half, parts_stock) VALUES (?, 0, 1, 300)').run(id);
    expect(scoringRecent(db)[0]).toMatchObject({ scoring: 'hr2', otherA: null, otherB: null, otherAhead: false });
  });
});
