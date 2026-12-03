import { beforeEach, describe, expect, it } from 'vitest';
import { openDb } from '../src/db.js';
import { buildAltReport, buildAltReportHr2 } from '../src/altScoringReport.js';
import { halfParts, halfPartsHr2, walkPoolHr2, type AltRaw } from '../src/altScore.js';

type DB = ReturnType<typeof openDb>;

interface Alt { ordinal: number; half: number; surv: 'a' | 'b'; walk: number; tank: number; door: number; ws?: number; walkMult?: number; rule?: string }

function match(db: DB, id: number, opts: { state?: string; kind?: string; voided?: boolean; winner?: string | null; a?: number; b?: number; campaign?: string } = {}): void {
  db.prepare(`INSERT INTO matches (id, season_id, state, campaign, team_a_score, team_b_score, winner, ended_at, kind, voided_at)
    VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, ?)`).run(id, opts.state ?? 'completed', opts.campaign ?? 'c_test', opts.a ?? 0, opts.b ?? 0,
    opts.winner === undefined ? 'a' : opts.winner, '2026-11-17 20:00:00', opts.kind ?? 'pug', opts.voided ? '2026-11-17 21:00:00' : null);
}

/** Four maps of two halves, team a survivor first each map, each half scoring `score`. */
function realRounds(db: DB, id: number, score = 400): void {
  for (let o = 0; o < 4; o++) {
    db.prepare("INSERT INTO match_rounds (match_id, ordinal, half, surv_team, score) VALUES (?, ?, 1, 'a', ?), (?, ?, 2, 'b', ?)").run(id, o, score, id, o, score);
  }
}

function maps(db: DB, id: number, table: 'match_maps' | 'match_live_maps', names: string[]): void {
  names.forEach((m, o) => {
    if (table === 'match_maps') db.prepare('INSERT INTO match_maps (match_id, ordinal, map) VALUES (?, ?, ?)').run(id, o, m);
    else db.prepare('INSERT INTO match_live_maps (match_id, map, ordinal, team_a_score, team_b_score) VALUES (?, ?, ?, 0, 0)').run(id, m, o);
  });
}

function alt(db: DB, id: number, r: Alt): void {
  db.prepare(`INSERT INTO match_round_alt (match_id, ordinal, half, rule, surv_team, walk, tank, door, walk_mult, door_mult,
      ws, wt, wr, ts, tt, tr, ds, dt, dr, tank_pct, tank_by, tanks, survivors_in, source)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, 0, 0, 0, 0, 0, 0, 0, 0, 55, 'surv', 1, 4, 'dump')`)
    .run(id, r.ordinal, r.half, r.rule ?? 'hr1', r.surv, r.walk, r.tank, r.door, r.walkMult ?? 1, r.ws ?? 255);
}

/** A real round for every alt half of the match, so it is complete. */
function realForAlt(db: DB, id: number): void {
  db.prepare(`INSERT INTO match_rounds (match_id, ordinal, half, surv_team, score)
    SELECT match_id, ordinal, half, surv_team, 0 FROM match_round_alt WHERE match_id = ?`).run(id);
}

/** Eight alt halves; team b scores `bWalk` walking per half, team a 100. */
function fullAlt(db: DB, id: number, bWalk: number, count = 8): void {
  for (let i = 0; i < count; i++) {
    const ordinal = Math.floor(i / 2);
    const half = (i % 2) + 1;
    const surv = half === 1 ? 'a' : 'b';
    alt(db, id, { ordinal, half, surv, walk: surv === 'a' ? 100 : bWalk, tank: 50, door: 30 });
  }
}

describe('buildAltReport', () => {
  let db: DB;
  beforeEach(() => {
    db = openDb(':memory:');
    db.prepare("INSERT INTO seasons (name) VALUES ('t')").run();
  });

  it('an empty database gives zeros and empty arrays', () => {
    expect(buildAltReport(db)).toEqual({
      summary: { matchesWithData: 0, complete: 0, differentWinner: 0, share: { walk: 0, tank: 0, door: 0 }, mismatchedHalves: 0 },
      maps: [],
      matches: [],
    });
  });

  describe('seeded with four matches', () => {
    beforeEach(() => {
      // (a) completed PUG, real winner a, alt winner b.
      match(db, 1, { winner: 'a', a: 1700, b: 1500 });
      realRounds(db, 1);
      maps(db, 1, 'match_maps', ['m1', 'm2', 'm3', 'm4']);
      fullAlt(db, 1, 300);
      // (b) completed PUG, one alt half missing.
      match(db, 2, { winner: 'b' });
      realRounds(db, 2);
      fullAlt(db, 2, 300, 7);
      // (c) voided PUG with every row.
      match(db, 3, { winner: 'a', voided: true });
      realRounds(db, 3);
      fullAlt(db, 3, 300);
      // (d) completed PUG with no alt rows.
      match(db, 4, { winner: 'a' });
      realRounds(db, 4);
    });

    it('counts and compares only counted matches', () => {
      const r = buildAltReport(db);
      expect(r.summary).toMatchObject({ matchesWithData: 3, complete: 1, differentWinner: 1 });
      expect(r.matches.map((m) => m.id)).toEqual([3, 2, 1]);
      const byId = new Map(r.matches.map((m) => [m.id, m]));
      expect(byId.get(1)).toMatchObject({
        campaign: 'c_test', endedAt: '2026-11-17 20:00:00', realA: 1700, realB: 1500, realWinner: 'a',
        altA: 4 * 180, altB: 4 * 380, altWinner: 'b', complete: true, differs: true, counted: true,
      });
      expect(byId.get(2)).toMatchObject({ complete: false, differs: null, counted: false });
      expect(byId.get(3)).toMatchObject({ complete: true, counted: false });
      expect(byId.has(4)).toBe(false);
    });

    it('shares are over counted matches and sum to 1', () => {
      const { share } = buildAltReport(db).summary;
      expect(share.walk + share.tank + share.door).toBeCloseTo(1, 9);
      // Match 1 only: walk 4x100 + 4x300, tank 8x50, door 8x30.
      const total = 1600 + 400 + 240;
      expect(share.walk).toBeCloseTo(1600 / total, 9);
      expect(share.tank).toBeCloseTo(400 / total, 9);
      expect(share.door).toBeCloseTo(240 / total, 9);
    });

    it('lists each half with its real score, map and stored parts', () => {
      const m1 = buildAltReport(db).matches.find((m) => m.id === 1)!;
      expect(m1.halves).toHaveLength(8);
      expect(m1.halves[0]).toEqual({
        ordinal: 0, half: 1, map: 'm1', survTeam: 'a', real: 400, walk: 100, tank: 50, door: 30, total: 180,
        tankPct: 55, tankBy: 'surv', survivorsIn: 4,
        // The fixture's stored parts are not its raw components' (ws 255 is 350 walking).
        mismatch: true,
        // A row with no health curve (an older plugin): all three null.
        curve: null, tankOpen: null, tankClose: null,
      });
      expect(m1.halves[7]).toMatchObject({ ordinal: 3, half: 2, map: 'm4', survTeam: 'b', total: 380 });
      // Match 2 has no map rows: the name is empty, not an error.
      expect(buildAltReport(db).matches.find((m) => m.id === 2)!.halves[0].map).toBe('');
    });

    it('honours the match limit, newest first', () => {
      const r = buildAltReport(db, { limit: 1 });
      expect(r.matches.map((m) => m.id)).toEqual([3]);
      expect(r.summary.matchesWithData).toBe(3);
    });
  });

  it('carries the health curve of each half and tank window, and null for a row without them', () => {
    match(db, 1);
    maps(db, 1, 'match_maps', ['m1']);
    alt(db, 1, { ordinal: 0, half: 1, surv: 'a', walk: 100, tank: 50, door: 30 });
    alt(db, 1, { ordinal: 0, half: 2, surv: 'b', walk: 100, tank: 50, door: 30 });
    alt(db, 1, { ordinal: 0, half: 1, surv: 'a', walk: 1, tank: 0, door: 0, rule: 'other' });
    // Half 1: a make with a tank fight from 37 to 54. Half 2 stays as an older plugin stored it.
    const curve = '100,100,100,100,88,88,88,88,23,23,23,22,23,20,20,20,20,19,19,19,19';
    db.prepare("UPDATE match_round_alt SET curve = ?, tank_open = 37, tank_close = 54 WHERE match_id = 1 AND half = 1 AND rule = 'hr1'").run(curve);
    const [h1, h2] = buildAltReport(db).matches[0].halves;
    expect(h1).toMatchObject({ half: 1, curve: curve.split(',').map(Number), tankOpen: 37, tankClose: 54 });
    expect(h1.curve).toHaveLength(21);
    expect(h2).toMatchObject({ half: 2, curve: null, tankOpen: null, tankClose: null });
    // A stored curve that is not 21 values in -1..100 (edited by hand) reaches the page as null, the row still listed.
    db.prepare("UPDATE match_round_alt SET curve = '100,101' WHERE match_id = 1 AND half = 2").run();
    expect(buildAltReport(db).matches[0].halves[1]).toMatchObject({ half: 2, curve: null, total: 180 });
  });

  it('flags a half whose stored parts differ from its raw components by more than 1', () => {
    match(db, 1);
    // ws 255 alone is 350 walking at multiplier 1; tank and door are 0 from zero raw.
    alt(db, 1, { ordinal: 0, half: 1, surv: 'a', walk: 355, tank: 0, door: 0, ws: 255 });
    alt(db, 1, { ordinal: 0, half: 2, surv: 'b', walk: 351, tank: 0, door: 0, ws: 255 });
    alt(db, 1, { ordinal: 1, half: 1, surv: 'a', walk: 350, tank: 0, door: 0, ws: 255 });
    // Under a 1.2 multiplier the same raw is 420.
    alt(db, 1, { ordinal: 1, half: 2, surv: 'b', walk: 420, tank: 0, door: 0, ws: 255, walkMult: 1.2 });
    const r = buildAltReport(db);
    expect(r.matches[0].halves.map((h) => h.mismatch)).toEqual([true, false, false, false]);
    expect(r.summary.mismatchedHalves).toBe(1);
  });

  it('counts mismatched halves over every match, not only the listed ones', () => {
    match(db, 1, { kind: 'scrim' });
    alt(db, 1, { ordinal: 0, half: 1, surv: 'a', walk: 300, tank: 0, door: 0, ws: 255 });
    match(db, 2);
    alt(db, 2, { ordinal: 0, half: 1, surv: 'a', walk: 350, tank: 0, door: 0, ws: 255 });
    const r = buildAltReport(db, { limit: 1 });
    expect(r.matches.map((m) => m.id)).toEqual([2]);
    expect(r.summary.mismatchedHalves).toBe(1);
  });

  it('a half without a real round has a null real score', () => {
    match(db, 1, { state: 'live', winner: null });
    alt(db, 1, { ordinal: 0, half: 1, surv: 'a', walk: 100, tank: 0, door: 0 });
    const m = buildAltReport(db).matches[0];
    expect(m.halves[0].real).toBeNull();
    expect(m).toMatchObject({ complete: false, differs: null, counted: false, realWinner: null });
  });

  it('a live match takes its map names from match_live_maps', () => {
    match(db, 1, { state: 'live', winner: null });
    maps(db, 1, 'match_live_maps', ['live1']);
    alt(db, 1, { ordinal: 0, half: 1, surv: 'a', walk: 100, tank: 0, door: 0 });
    expect(buildAltReport(db).matches[0].halves[0].map).toBe('live1');
  });

  it('only hr1 rows are reported', () => {
    match(db, 1);
    alt(db, 1, { ordinal: 0, half: 1, surv: 'a', walk: 100, tank: 0, door: 0, rule: 'other' });
    expect(buildAltReport(db).summary.matchesWithData).toBe(0);
  });

  it('scrims and unfinished matches are not counted', () => {
    match(db, 1, { kind: 'scrim' });
    realRounds(db, 1);
    fullAlt(db, 1, 300);
    match(db, 2, { state: 'aborted' });
    realRounds(db, 2);
    fullAlt(db, 2, 300);
    const r = buildAltReport(db);
    expect(r.summary).toMatchObject({ matchesWithData: 2, complete: 0, differentWinner: 0, share: { walk: 0, tank: 0, door: 0 } });
    expect(r.matches.every((m) => m.complete && !m.counted)).toBe(true);
  });

  it('per-map walking uses the raw components at multiplier 1', () => {
    match(db, 1);
    maps(db, 1, 'match_maps', ['m1']);
    // Stored walk is after a 1.2 multiplier; ws 255 alone is 350 at multiplier 1.
    alt(db, 1, { ordinal: 0, half: 1, surv: 'a', walk: 420, tank: 0, door: 0, ws: 255, walkMult: 1.2 });
    alt(db, 1, { ordinal: 0, half: 2, surv: 'b', walk: 210, tank: 0, door: 0, ws: 127.5, walkMult: 1.2 });
    realForAlt(db, 1);
    expect(buildAltReport(db).maps).toEqual([{ map: 'm1', halves: 2, avgWalkRaw: 262.5, suggestedWalkMult: null }]);
  });

  it('suggests a walk multiplier once a map has 100 halves', () => {
    match(db, 1);
    match(db, 2);
    match(db, 3);
    // Matches 1 and 2 play one map 50 times each (100 halves), match 3 one half of a third map.
    for (let o = 0; o < 50; o++) {
      db.prepare("INSERT INTO match_maps (match_id, ordinal, map) VALUES (1, ?, 'easy'), (2, ?, 'hard')").run(o, o);
      for (const half of [1, 2]) {
        alt(db, 1, { ordinal: o, half, surv: half === 1 ? 'a' : 'b', walk: 350, tank: 0, door: 0, ws: 255 });
        alt(db, 2, { ordinal: o, half, surv: half === 1 ? 'a' : 'b', walk: 175, tank: 0, door: 0, ws: 127.5 });
      }
    }
    db.prepare("INSERT INTO match_maps (match_id, ordinal, map) VALUES (3, 0, 'rare')").run();
    alt(db, 3, { ordinal: 0, half: 1, surv: 'a', walk: 350, tank: 0, door: 0, ws: 255 });
    for (const id of [1, 2, 3]) realForAlt(db, id);
    const byMap = new Map(buildAltReport(db).maps.map((m) => [m.map, m]));
    // Overall mean over 201 halves: (101 x 350 + 100 x 175) / 201.
    const overall = (101 * 350 + 100 * 175) / 201;
    expect(overall / 350).toBeCloseTo(0.751, 3);
    expect(byMap.get('easy')).toEqual({ map: 'easy', halves: 100, avgWalkRaw: 350, suggestedWalkMult: 0.75 });
    expect(byMap.get('hard')).toEqual({ map: 'hard', halves: 100, avgWalkRaw: 175, suggestedWalkMult: 1.5 });
    expect(byMap.get('rare')).toEqual({ map: 'rare', halves: 1, avgWalkRaw: 350, suggestedWalkMult: null });
  });

  it('suggests nothing for a map whose average walking is 0', () => {
    match(db, 1);
    for (let o = 0; o < 50; o++) {
      db.prepare("INSERT INTO match_maps (match_id, ordinal, map) VALUES (1, ?, 'flat')").run(o);
      for (const half of [1, 2]) alt(db, 1, { ordinal: o, half, surv: half === 1 ? 'a' : 'b', walk: 0, tank: 0, door: 0, ws: 0 });
    }
    realForAlt(db, 1);
    expect(buildAltReport(db).maps).toEqual([{ map: 'flat', halves: 100, avgWalkRaw: 0, suggestedWalkMult: null }]);
  });

  it('per-map walking counts only counted matches', () => {
    // Counted: one half on m1 at 350.
    match(db, 1);
    maps(db, 1, 'match_maps', ['m1']);
    alt(db, 1, { ordinal: 0, half: 1, surv: 'a', walk: 350, tank: 0, door: 0, ws: 255 });
    realForAlt(db, 1);
    // Voided, scrim, aborted, live and incomplete matches on m1 at 175 must not count.
    match(db, 2, { voided: true });
    match(db, 3, { kind: 'scrim' });
    match(db, 4, { state: 'aborted' });
    match(db, 5, { state: 'live', winner: null });
    match(db, 6);
    for (const id of [2, 3, 4, 5, 6]) {
      maps(db, id, id === 5 ? 'match_live_maps' : 'match_maps', ['m1']);
      alt(db, id, { ordinal: 0, half: 1, surv: 'a', walk: 175, tank: 0, door: 0, ws: 127.5 });
      alt(db, id, { ordinal: 0, half: 2, surv: 'b', walk: 175, tank: 0, door: 0, ws: 127.5 });
      if (id !== 6) realForAlt(db, id);
    }
    db.prepare("INSERT INTO match_rounds (match_id, ordinal, half, surv_team, score) VALUES (6, 0, 1, 'a', 0)").run();
    const r = buildAltReport(db);
    expect(r.matches.filter((m) => m.counted).map((m) => m.id)).toEqual([1]);
    expect(r.maps).toEqual([{ map: 'm1', halves: 1, avgWalkRaw: 350, suggestedWalkMult: null }]);
  });
});

interface Hr2 {
  ordinal: number; half: number; surv: 'a' | 'b';
  raw?: Partial<AltRaw>;
  /** undefined: the Garage length; null: not sent. */
  mapLen?: number | null; walkPool?: number | null; tankDmg?: number | null; tankDmgPts?: number | null;
  /** Stored parts; by default the rule's own for the raw, so no mismatch. */
  walk?: number; tank?: number; door?: number;
  wm?: number; dm?: number; survivorsIn?: number;
}

const GARAGE = 25983;
const ZERO: AltRaw = { ws: 0, wt: 0, wr: 0, ts: 0, tt: 0, tr: 0, ds: 0, dt: 0, dr: 0 };

function hr2(db: DB, id: number, r: Hr2): void {
  const raw = { ...ZERO, ...r.raw };
  const mapLen = r.mapLen === undefined ? GARAGE : r.mapLen;
  const tankDmg = r.tankDmg === undefined ? 0 : r.tankDmg;
  const p = halfPartsHr2(raw, mapLen, tankDmg);
  const walkPool = r.walkPool === undefined ? (mapLen === null ? null : Math.round(p.walkPool * 100) / 100) : r.walkPool;
  const tankDmgPts = r.tankDmgPts === undefined ? (tankDmg === null ? null : p.tankDmg) : r.tankDmgPts;
  db.prepare(`INSERT INTO match_round_alt (match_id, ordinal, half, rule, surv_team, walk, tank, door, walk_mult, door_mult,
      ws, wt, wr, ts, tt, tr, ds, dt, dr, tank_pct, tank_by, tanks, survivors_in, source, map_len, walk_pool, tank_dmg, tank_dmg_pts)
    VALUES (?, ?, ?, 'hr2', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, 0, ?, 'dump', ?, ?, ?, ?)`)
    .run(id, r.ordinal, r.half, r.surv, r.walk ?? p.walk, r.tank ?? p.tank, r.door ?? p.door, r.wm ?? 1, r.dm ?? 1,
      raw.ws, raw.wt, raw.wr, raw.ts, raw.tt, raw.tr, raw.ds, raw.dt, raw.dr, r.survivorsIn ?? 0, mapLen, walkPool, tankDmg, tankDmgPts);
}

describe('buildAltReportHr2', () => {
  let db: DB;
  const realRoundsOne = (id: number) =>
    db.prepare("INSERT INTO match_rounds (match_id, ordinal, half, surv_team, score) VALUES (?, 0, 1, 'a', 1), (?, 0, 2, 'b', 1)").run(id, id);
  beforeEach(() => {
    db = openDb(':memory:');
    db.prepare("INSERT INTO seasons (name) VALUES ('t')").run();
  });

  it('an empty database gives zeros and empty arrays', () => {
    expect(buildAltReportHr2(db)).toEqual({
      rule: 'hr2',
      summary: {
        matchesWithData: 0, complete: 0, differentWinner: 0, rulesDiffer: 0, share: { walk: 0, tank: 0, door: 0 }, mismatchedHalves: 0,
        lengthDiffersHalves: 0, cfgMixedMatches: 0, cfgOffSiteMatches: 0, cfgBadHalves: 0, holdBadHalves: 0,
        recalculated: { matchesWithData: 0, complete: 0, differentWinner: 0, rulesDiffer: 0, share: { walk: 0, tank: 0, door: 0 } },
        healthRun: { matches: 0, complete: 0, differentWinner: 0 },
      },
      maps: [],
      matches: [],
    });
  });

  it('the per-map table shows the servers\' latest reported length over the most common one', () => {
    for (const id of [1, 2, 3]) {
      match(db, id);
      maps(db, id, 'match_maps', ['l4d_vs_airport03_garage']);
      realRoundsOne(id);
    }
    hr2(db, 1, { ordinal: 0, half: 1, surv: 'a', raw: { ws: 255 } });
    hr2(db, 1, { ordinal: 0, half: 2, surv: 'b', raw: { ws: 255 } });
    hr2(db, 2, { ordinal: 0, half: 1, surv: 'a', raw: { ws: 255 } });
    hr2(db, 2, { ordinal: 0, half: 2, surv: 'b', raw: { ws: 255 } });
    // The newest match, after a stripper change.
    hr2(db, 3, { ordinal: 0, half: 1, surv: 'a', raw: { ws: 255 }, mapLen: 27500 });
    hr2(db, 3, { ordinal: 0, half: 2, surv: 'b', raw: { ws: 255 }, mapLen: 27500 });
    const row = buildAltReportHr2(db).maps.find((m) => m.map === 'l4d_vs_airport03_garage')!;
    expect(row).toMatchObject({ halves: 6, mapLen: 27500, walkPool: 1045 });
  });

  it('totals use the integers the plugin sent; the wire precision is not a mismatch, a real 2-point gap is', () => {
    match(db, 1);
    maps(db, 1, 'match_maps', ['l4d_vs_airport03_garage']);
    realRoundsOne(1);
    // Tank at 2043/8000 health removed short of the full 8000: the plugin's share 0.744625 scored 74, the wire says td=0.745.
    hr2(db, 1, { ordinal: 0, half: 1, surv: 'a', raw: { ws: 255 }, tankDmg: 0.745, tankDmgPts: 74, tank: 74 });
    // Damage points 2 off what td gives: a real mismatch.
    hr2(db, 1, { ordinal: 0, half: 2, surv: 'b', raw: { ws: 255 }, tankDmg: 0.745, tankDmgPts: 73, tank: 73 });
    const [h1, h2] = buildAltReportHr2(db).matches[0].halves;
    expect(h1).toMatchObject({ tankDmgPts: 74, tank: 74, total: 494 + 74, mismatch: false });
    expect(h2).toMatchObject({ tankDmgPts: 73, mismatch: true });
    expect(buildAltReportHr2(db).matches[0]).toMatchObject({ altA: 494 + 74, altB: 494 + 73 });
  });

  it('flags a server-sent length more than 3% off the site table, apart from the score mismatch', () => {
    match(db, 1);
    maps(db, 1, 'match_maps', ['l4d_vs_airport03_garage', 'l4d_custom_nowhere']);
    // 4% longer than the table's 25983: flagged.
    hr2(db, 1, { ordinal: 0, half: 1, surv: 'a', raw: { ws: 255 }, mapLen: 27022 });
    // 2% off (boot-to-boot noise is about 1%): not flagged. The halves' lengths still differ exactly, a mismatch.
    hr2(db, 1, { ordinal: 0, half: 2, surv: 'b', raw: { ws: 255 }, mapLen: 26503 });
    // A map not in the table is never flagged.
    hr2(db, 1, { ordinal: 1, half: 1, surv: 'b', raw: { ws: 255 }, mapLen: 99999 });
    const r = buildAltReportHr2(db);
    expect(r.matches[0].halves.map((h) => [h.lengthDiffers, h.mismatch])).toEqual([[true, true], [false, true], [false, false]]);
    expect(r.summary.lengthDiffersHalves).toBe(1);
  });

  it('the hr1 report reads only hr1 rows; hr2 reads hr2 rows and recalculates hr1-only matches', () => {
    match(db, 1);
    alt(db, 1, { ordinal: 0, half: 1, surv: 'a', walk: 350, tank: 0, door: 0, ws: 255 });
    match(db, 2);
    hr2(db, 2, { ordinal: 0, half: 1, surv: 'a', raw: { ws: 255 } });
    const r = buildAltReportHr2(db);
    expect(r.matches.map((m) => [m.id, m.recalculated])).toEqual([[2, false], [1, true]]);
    expect(buildAltReport(db).matches.map((m) => m.id)).toEqual([1]);
  });

  it('lists each half with the tank split, length, walking pool and the hr1 total of the same row', () => {
    match(db, 1);
    maps(db, 1, 'match_maps', ['l4d_vs_airport03_garage']);
    // A paid tank at 43% team health: 100 + 86. Walk half the map at full health: 494. Three in at 35%.
    const raw = { ws: 255, ts: 219.3, ds: 3 * 0.35 * 127.5 };
    hr2(db, 1, { ordinal: 0, half: 1, surv: 'a', raw, tankDmg: 1, wm: 1.75, dm: 1.75, survivorsIn: 3 });
    db.prepare("INSERT INTO match_rounds (match_id, ordinal, half, surv_team, score) VALUES (1, 0, 1, 'a', 512)").run();
    const h = buildAltReportHr2(db).matches[0].halves[0];
    expect(h).toEqual({
      ordinal: 0, half: 1, map: 'l4d_vs_airport03_garage', survTeam: 'a', real: 512, recalculated: false,
      walk: 494, tank: 186, door: 131, total: 811,
      tankDmgPts: 100, tankHealthPts: 86, damageShare: 1, mapLen: GARAGE, walkPool: 987.35,
      hr1Total: halfParts({ ...ZERO, ...raw }, 1.75, 1.75).total,
      tankPct: null, tankBy: null, survivorsIn: 3, mismatch: false, lengthDiffers: false,
      curve: null, tankOpen: null, tankClose: null, stock: null, holdUnits: null, cfg: null, cfgBad: false, cfgOffSite: false, holdBad: false,
    });
    // The multipliers reach the hr1 total only.
    expect(h.hr1Total).toBe(613 + 129 + 230);
  });

  it('a half sent without the four fields is listed with nulls and not flagged', () => {
    match(db, 1);
    // Stored parts the rule cannot check without a length or a share.
    hr2(db, 1, { ordinal: 0, half: 1, surv: 'a', raw: { ws: 255 }, mapLen: null, walkPool: null, tankDmg: null, tankDmgPts: null, walk: 300, tank: 77 });
    const h = buildAltReportHr2(db).matches[0].halves[0];
    expect(h).toMatchObject({ walk: 300, tank: 77, mapLen: null, walkPool: null, damageShare: null, tankDmgPts: null, tankHealthPts: null, mismatch: false });
  });

  it('flags each mismatch condition, and only those', () => {
    const cases: [string, Omit<Hr2, 'ordinal' | 'half' | 'surv'>, boolean][] = [
      ['clean', { raw: { ws: 255, ts: 100, ds: 200 }, tankDmg: 0.5 }, false],
      ['walk off by 1 is rounding', { raw: { ws: 255 }, walk: 495 }, false],
      ['walk off by 2', { raw: { ws: 255 }, walk: 496 }, true],
      ['tank off by 2', { raw: { ts: 100 }, tankDmg: 0.5, tank: 91 }, true],
      ['tank damage points off by 2', { raw: { ts: 100 }, tankDmg: 0.5, tankDmgPts: 52 }, true],
      ['tank health off with no share sent', { raw: { ts: 100 }, tankDmg: null, tankDmgPts: 50, tank: 50 }, true],
      ['tank health right with no share sent', { raw: { ts: 100 }, tankDmg: null, tankDmgPts: 50, tank: 89 }, false],
      ['door off by 2', { raw: { ds: 200 }, door: 198 }, true],
      // The versus multiplier must not reach the door: 1.75 or 0.80, the same stored door is right.
      ['door multiplier ignored (1.75)', { raw: { ds: 200 }, dm: 1.75 }, false],
      ['door with the multiplier applied', { raw: { ds: 200 }, dm: 1.75, door: Math.round(1.75 * halfPartsHr2({ ...ZERO, ds: 200 }, GARAGE, 0).door) }, true],
      ['walking pool not the length\'s', { raw: { ws: 255 }, walkPool: 990 }, true],
      ['walking pool printed to 2 places', { raw: { ws: 255 }, walkPool: 987.36 }, false],
      ['no length: the 700 fallback', { raw: { ws: 255 }, mapLen: 0, walkPool: 700, walk: 350 }, false],
    ];
    cases.forEach(([, r], i) => {
      match(db, i + 1);
      hr2(db, i + 1, { ordinal: 0, half: 1, surv: 'a', ...r });
    });
    const byId = new Map(buildAltReportHr2(db).matches.map((m) => [m.id, m.halves[0].mismatch]));
    cases.forEach(([name, , want], i) => expect(byId.get(i + 1), name).toBe(want));
    expect(buildAltReportHr2(db).summary.mismatchedHalves).toBe(cases.filter(([, , w]) => w).length);
  });

  it('flags both halves of a map sent with different lengths, and not a half with none', () => {
    match(db, 1);
    hr2(db, 1, { ordinal: 0, half: 1, surv: 'a', raw: { ws: 255 }, mapLen: 25983 });
    hr2(db, 1, { ordinal: 0, half: 2, surv: 'b', raw: { ws: 255 }, mapLen: 25000 });
    hr2(db, 1, { ordinal: 1, half: 1, surv: 'a', raw: { ws: 255 }, mapLen: 25983 });
    hr2(db, 1, { ordinal: 1, half: 2, surv: 'b', raw: { ws: 255 }, mapLen: null, walkPool: null, walk: 1 });
    expect(buildAltReportHr2(db).matches[0].halves.map((h) => h.mismatch)).toEqual([true, true, false, false]);
  });

  describe('a match the two rules call differently', () => {
    beforeEach(() => {
      // Greenhouse (short, door 1.75 under hr1 in this fixture): team a walks it all, team b makes the saferoom.
      // hr1 pays walking 700 on every map, so b's door x 1.75 loses to a's walk; hr2 pays a's walk by length (394).
      match(db, 1, { winner: 'b', a: 300, b: 500 });
      maps(db, 1, 'match_maps', ['l4d_vs_airport01_greenhouse']);
      hr2(db, 1, { ordinal: 0, half: 1, surv: 'a', raw: { ws: 510 }, mapLen: 10362, dm: 1.75 });
      hr2(db, 1, { ordinal: 0, half: 2, surv: 'b', raw: { ws: 255, ds: 510 }, mapLen: 10362, dm: 1.75, survivorsIn: 4 });
      realForAlt(db, 1);
    });

    it('carries both totals and winners per match, and counts the disagreement', () => {
      const r = buildAltReportHr2(db);
      const m = r.matches[0];
      // hr2: a 394; b 197 + 500. hr1: a 700; b 350 + 875.
      expect(m).toMatchObject({
        realA: 300, realB: 500, realWinner: 'b',
        altA: 394, altB: 697, altWinner: 'b', hr1A: 700, hr1B: 350 + 875, hr1Winner: 'b',
        complete: true, differs: false, rulesDiffer: false, counted: true,
      });
      expect(r.summary).toMatchObject({ matchesWithData: 1, complete: 1, differentWinner: 0, rulesDiffer: 0 });
    });

    it('rulesDiffer when hr1 and hr2 pick different winners', () => {
      // Without the door multiplier b's saferoom is worth 500 under hr1 too, then a's 700 walk wins hr1.
      db.prepare("UPDATE match_round_alt SET door_mult = 1, ds = 255 WHERE match_id = 1 AND half = 2").run();
      db.prepare("UPDATE match_round_alt SET door = 250 WHERE match_id = 1 AND half = 2").run();
      const m = buildAltReportHr2(db).matches[0];
      // hr2: a 394, b 197 + 250 = 447 (b). hr1: a 700, b 350 + 250 = 600 (a).
      expect(m).toMatchObject({ altWinner: 'b', hr1Winner: 'a', rulesDiffer: true, differs: false });
      expect(buildAltReportHr2(db).summary).toMatchObject({ complete: 1, differentWinner: 0, rulesDiffer: 1 });
    });

    it('differentWinner is hr2 against the real score', () => {
      db.prepare("UPDATE matches SET winner = 'a' WHERE id = 1").run();
      expect(buildAltReportHr2(db).summary).toMatchObject({ differentWinner: 1, rulesDiffer: 0 });
    });

    it('an incomplete match has both comparisons null and is not counted', () => {
      db.prepare("INSERT INTO match_rounds (match_id, ordinal, half, surv_team, score) VALUES (1, 1, 1, 'a', 0)").run();
      const r = buildAltReportHr2(db);
      expect(r.matches[0]).toMatchObject({ complete: false, differs: null, rulesDiffer: null, counted: false });
      expect(r.summary).toMatchObject({ matchesWithData: 1, complete: 0, rulesDiffer: 0 });
      expect(r.maps).toEqual([]);
    });
  });

  it('shares are the stored hr2 parts over counted matches', () => {
    match(db, 1);
    hr2(db, 1, { ordinal: 0, half: 1, surv: 'a', raw: { ws: 255, ts: 255, ds: 255 }, tankDmg: 1 });
    realForAlt(db, 1);
    match(db, 2, { kind: 'scrim' });
    hr2(db, 2, { ordinal: 0, half: 1, surv: 'a', raw: { ws: 510 } });
    realForAlt(db, 2);
    // Match 1 only: walk 494, tank 100 + 100, door 250.
    const { share } = buildAltReportHr2(db).summary;
    expect(share.walk).toBeCloseTo(494 / 944, 9);
    expect(share.tank).toBeCloseTo(200 / 944, 9);
    expect(share.door).toBeCloseTo(250 / 944, 9);
  });

  it('the per-map table: halves, length, pool, average walk and total, make rate, counted matches only', () => {
    match(db, 1);
    maps(db, 1, 'match_maps', ['l4d_vs_airport03_garage', 'l4d_vs_airport01_greenhouse']);
    hr2(db, 1, { ordinal: 0, half: 1, surv: 'a', raw: { ws: 255, ds: 255 }, survivorsIn: 2 });
    hr2(db, 1, { ordinal: 0, half: 2, surv: 'b', raw: { ws: 127.5 } });
    hr2(db, 1, { ordinal: 1, half: 1, surv: 'a', raw: { ws: 510 }, mapLen: 10362, survivorsIn: 4 });
    hr2(db, 1, { ordinal: 1, half: 2, surv: 'b', raw: { ws: 510 }, mapLen: null, walkPool: null, survivorsIn: 1 });
    realForAlt(db, 1);
    // A voided match on Garage does not count.
    match(db, 2, { voided: true });
    maps(db, 2, 'match_maps', ['l4d_vs_airport03_garage']);
    hr2(db, 2, { ordinal: 0, half: 1, surv: 'a', raw: { ws: 510 }, mapLen: 1000 });
    realForAlt(db, 2);
    const rows = buildAltReportHr2(db).maps;
    expect(rows).toEqual([
      // The half sent without a length was paid from the 700 fallback; the map's length is the one sent.
      { map: 'l4d_vs_airport01_greenhouse', halves: 2, recalculatedHalves: 0, mapLen: 10362, holdUnits: null, walkPool: walkPoolHr2(10362), avgWalk: (394 + 700) / 2, avgTotal: (394 + 700) / 2, makeRate: 1 },
      { map: 'l4d_vs_airport03_garage', halves: 2, recalculatedHalves: 0, mapLen: GARAGE, holdUnits: null, walkPool: walkPoolHr2(GARAGE), avgWalk: (494 + 247) / 2, avgTotal: (494 + 250 + 247) / 2, makeRate: 0.5 },
    ]);
    expect(rows[0]).not.toHaveProperty('suggestedWalkMult');
  });

  it('a map with no length sent has a null length and pool', () => {
    match(db, 1);
    maps(db, 1, 'match_maps', ['m1']);
    hr2(db, 1, { ordinal: 0, half: 1, surv: 'a', raw: { ws: 255 }, mapLen: null, walkPool: null, walk: 350 });
    realForAlt(db, 1);
    expect(buildAltReportHr2(db).maps).toEqual([{ map: 'm1', halves: 1, recalculatedHalves: 0, mapLen: null, holdUnits: null, walkPool: null, avgWalk: 350, avgTotal: 350, makeRate: 0 }]);
  });

  it('honours the match limit, newest first, with the summary over every match', () => {
    for (const id of [1, 2, 3]) {
      match(db, id);
      hr2(db, id, { ordinal: 0, half: 1, surv: 'a', raw: { ws: 255 } });
    }
    const r = buildAltReportHr2(db, { limit: 2 });
    expect(r.matches.map((m) => m.id)).toEqual([3, 2]);
    expect(r.summary.matchesWithData).toBe(3);
  });
});

describe('buildAltReportHr2, halves recorded under hr1', () => {
  let db: DB;
  beforeEach(() => {
    db = openDb(':memory:');
    db.prepare("INSERT INTO seasons (name) VALUES ('t')").run();
  });

  /** An hr1 row with explicit raw and stored parts. */
  function hr1Row(id: number, o: number, half: number, surv: 'a' | 'b', raw: Partial<AltRaw>, stored: { walk: number; tank: number; door: number }, tanks = 0, survivorsIn = 0): void {
    const r = { ...ZERO, ...raw };
    db.prepare(`INSERT INTO match_round_alt (match_id, ordinal, half, rule, surv_team, walk, tank, door, walk_mult, door_mult,
        ws, wt, wr, ts, tt, tr, ds, dt, dr, tank_pct, tank_by, tanks, survivors_in, source)
      VALUES (?, ?, ?, 'hr1', ?, ?, ?, ?, 1.15, 1.75, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, 'dump')`)
      .run(id, o, half, surv, stored.walk, stored.tank, stored.door, r.ws, r.wt, r.wr, r.ts, r.tt, r.tr, r.ds, r.dt, r.dr, tanks, survivorsIn);
  }

  function tankDamage(id: number, o: number, half: number, perPlayer: number[]): void {
    perPlayer.forEach((v, i) => db.prepare(`INSERT INTO match_round_stats (match_id, ordinal, half, player_id, stat, value)
      VALUES (?, ?, ?, ?, 'tank_damage', ?)`).run(id, o, half, `7656119800000000${i}`, v));
    // Another stat on the same half is not counted.
    db.prepare(`INSERT INTO match_round_stats (match_id, ordinal, half, player_id, stat, value) VALUES (?, ?, ?, 'x', 'sidmg', 9999)`).run(id, o, half);
  }

  it('recalculates walk and door exactly, the tank from the snapshot or the damage stats', () => {
    match(db, 1, { winner: 'b' });
    maps(db, 1, 'match_maps', ['l4d_vs_airport03_garage']);
    // Half 1: hr1 paid the tank (tank 129 > 0): damage 100, health exact.
    hr1Row(1, 0, 1, 'a', { ws: 255, ts: 219.3 }, { walk: 704, tank: 129, door: 0 }, 1);
    // Half 2: a wipe with the tank up; the survivors did 6000 of 8000.
    hr1Row(1, 0, 2, 'b', { ws: 127.5 }, { walk: 352, tank: 0, door: 0 }, 1);
    tankDamage(1, 0, 2, [2500, 2000, 1500]);
    realForAlt(db, 1);
    const m = buildAltReportHr2(db).matches[0];
    expect(m).toMatchObject({ recalculated: true, complete: true, altA: 494 + 186, altB: 247 + 75, hr1A: 833, hr1B: 352 });
    expect(m.halves[0]).toMatchObject({
      recalculated: true, walk: 494, tank: 186, tankDmgPts: 100, tankHealthPts: 86, damageShare: 1, door: 0, total: 680,
      mapLen: 25983, walkPool: walkPoolHr2(25983), hr1Total: 833, mismatch: false,
    });
    expect(m.halves[1]).toMatchObject({ recalculated: true, walk: 247, tank: 75, tankDmgPts: 75, tankHealthPts: 0, damageShare: 0.75 });
  });

  it('recalculates traintunnel at its old length for a match that ended before the 2026-11-29 nav change', () => {
    match(db, 1);
    match(db, 2);
    db.prepare("UPDATE matches SET ended_at = '2026-12-01 20:00:00' WHERE id = 2").run();
    for (const id of [1, 2]) {
      maps(db, id, 'match_maps', ['l4d_vs_farm02_traintunnel']);
      hr1Row(id, 0, 1, 'a', { ws: 255 }, { walk: 1, tank: 0, door: 0 });
    }
    const len = (id: number) => buildAltReportHr2(db).matches.find((m) => m.id === id)!.halves[0];
    // Match 1 ended 2026-11-17: 19240 (pool 731, half of it here); match 2: 20568 (pool 782).
    expect(len(1)).toMatchObject({ mapLen: 19240, walkPool: 731.12, walk: 366 });
    expect(len(2)).toMatchObject({ mapLen: 20568, walkPool: 781.584, walk: 391 });
  });

  it('a half with an unpaid tank and no tank_damage rows is unavailable; one with rows is used as is', () => {
    match(db, 1);
    maps(db, 1, 'match_maps', ['l4d_vs_airport03_garage']);
    hr1Row(1, 0, 1, 'a', { ws: 255 }, { walk: 1, tank: 0, door: 0 }, 1);
    hr1Row(1, 0, 2, 'b', { ws: 255 }, { walk: 1, tank: 0, door: 0 }, 1);
    tankDamage(1, 0, 2, [800]);
    // tank_damage rows for the same ordinal and half in another match do not count for this one.
    match(db, 2);
    tankDamage(2, 0, 1, [5000]);
    realForAlt(db, 1);
    const m = buildAltReportHr2(db).matches.find((x) => x.id === 1)!;
    expect(m).toMatchObject({ complete: false, counted: false });
    expect(m.halves[0]).toMatchObject({ recalculated: null, walk: null, tank: null, total: null });
    expect(m.halves[1]).toMatchObject({ recalculated: true, walk: 494, tankDmgPts: 10 });
  });

  it('a mirror takes its original map\'s length', () => {
    match(db, 1);
    maps(db, 1, 'match_maps', ['l4d_vs_mairport03_garage']);
    hr1Row(1, 0, 1, 'a', { ws: 255 }, { walk: 1, tank: 0, door: 0 });
    expect(buildAltReportHr2(db).matches[0].halves[0]).toMatchObject({ recalculated: true, mapLen: 25983, walk: 494 });
  });

  it('a map with no known length is unavailable, and its match incomplete and not counted', () => {
    match(db, 1);
    maps(db, 1, 'match_maps', ['l4d_vs_airport03_garage', 'l4d_custom_nowhere']);
    hr1Row(1, 0, 1, 'a', { ws: 255 }, { walk: 1, tank: 0, door: 0 });
    hr1Row(1, 1, 1, 'a', { ws: 255 }, { walk: 2, tank: 0, door: 3 });
    realForAlt(db, 1);
    const r = buildAltReportHr2(db);
    expect(r.matches[0]).toMatchObject({ recalculated: true, complete: false, differs: null, rulesDiffer: null, counted: false, altA: 494 });
    expect(r.matches[0].halves[1]).toMatchObject({
      recalculated: null, walk: null, tank: null, door: null, total: null, mapLen: null, walkPool: null, hr1Total: 5,
    });
    expect(r.summary.recalculated).toMatchObject({ matchesWithData: 1, complete: 0 });
    expect(r.maps).toEqual([]);
  });

  it('a server-computed hr2 row wins over a recalculation of the same half', () => {
    match(db, 1);
    maps(db, 1, 'match_maps', ['l4d_vs_airport03_garage']);
    hr1Row(1, 0, 1, 'a', { ws: 255 }, { walk: 1, tank: 0, door: 0 });
    hr2(db, 1, { ordinal: 0, half: 1, surv: 'a', raw: { ws: 255 }, walk: 500 });
    hr1Row(1, 0, 2, 'b', { ws: 255 }, { walk: 1, tank: 0, door: 0 });
    const m = buildAltReportHr2(db).matches[0];
    expect(m.halves.map((h) => [h.half, h.recalculated, h.walk])).toEqual([[1, false, 500], [2, true, 494]]);
    // A match with any recalculated half counts as recalculated.
    expect(m.recalculated).toBe(true);
  });

  it('counts server-computed and recalculated matches apart', () => {
    // Match 1: server-computed, hr2 winner a, real winner b.
    match(db, 1, { winner: 'b' });
    hr2(db, 1, { ordinal: 0, half: 1, surv: 'a', raw: { ws: 255 } });
    realForAlt(db, 1);
    // Match 2: recalculated, hr2 winner a, real winner a.
    match(db, 2, { winner: 'a' });
    maps(db, 2, 'match_maps', ['l4d_vs_airport03_garage']);
    hr1Row(2, 0, 1, 'a', { ws: 255 }, { walk: 350, tank: 0, door: 0 });
    realForAlt(db, 2);
    const { summary, maps: mapRows } = buildAltReportHr2(db);
    expect(summary).toMatchObject({ matchesWithData: 1, complete: 1, differentWinner: 1 });
    expect(summary.recalculated).toMatchObject({ matchesWithData: 1, complete: 1, differentWinner: 0, share: { walk: 1, tank: 0, door: 0 } });
    expect(mapRows).toEqual([expect.objectContaining({ map: 'l4d_vs_airport03_garage', halves: 1, recalculatedHalves: 1, mapLen: 25983 })]);
  });
});

describe('buildAltReportHr2 with health-run scoring as the real score', () => {
  let db: DB;
  beforeEach(() => {
    db = openDb(':memory:');
    db.prepare("INSERT INTO seasons (name) VALUES ('t')").run();
  });
  const oneMap = (id: number, rule: string, seen: string | null, a: number, b: number, winner: string) => {
    match(db, id, { a, b, winner });
    db.prepare('UPDATE matches SET scoring_rule = ?, scoring_seen = ? WHERE id = ?').run(rule, seen, id);
    maps(db, id, 'match_maps', ['l4d_vs_airport03_garage']);
    db.prepare("INSERT INTO match_rounds (match_id, ordinal, half, surv_team, score) VALUES (?, 0, 1, 'a', ?), (?, 0, 2, 'b', ?)").run(id, a, id, b);
    hr2(db, id, { ordinal: 0, half: 1, surv: 'a', walk: a, tank: 0, door: 0 });
    hr2(db, id, { ordinal: 0, half: 2, surv: 'b', walk: b, tank: 0, door: 0 });
  };

  it('the other scoring of a health-run match is its stock score; it stays out of the stock counts', () => {
    oneMap(1, 'hr2', 'hr2', 900, 800, 'a');
    const feed = db.prepare('INSERT INTO match_round_feeds (match_id, ordinal, half, parts_stock) VALUES (1, 0, ?, ?)');
    feed.run(1, 300);
    feed.run(2, 450);
    oneMap(2, 'std', null, 500, 400, 'a');
    oneMap(3, 'std', 'hr2', 500, 400, 'a'); // the server disagreed: on neither scale
    const r = buildAltReportHr2(db);
    const m1 = r.matches.find((m) => m.id === 1)!;
    expect(m1).toMatchObject({ scoringRule: 'hr2', scoringSeen: 'hr2', healthRun: true, otherA: 300, otherB: 450, otherWinner: 'b', differs: true });
    expect(m1.halves.map((h) => h.stock)).toEqual([300, 450]);
    expect(r.matches.find((m) => m.id === 2)!).toMatchObject({ healthRun: false, otherA: 500, otherB: 400, otherWinner: 'a', differs: false });
    expect(r.matches.find((m) => m.id === 3)!).toMatchObject({ healthRun: false, scoringSeen: 'hr2' });
    expect(r.summary.matchesWithData).toBe(1);
    expect(r.summary.complete).toBe(1);
    expect(r.summary.healthRun).toEqual({ matches: 1, complete: 1, differentWinner: 1 });
  });
});
