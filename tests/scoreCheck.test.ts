import { describe, it, expect, beforeEach } from 'vitest';
import { openDb, type DB } from '../src/db.js';
import { upsertPlayer } from '../src/players.js';
import {
  checkScores, majorityOf, runScoreCheck, type ScoreCheckInput, type ScRound, type Team,
} from '../src/scoreCheck.js';
import { recordMapResult, recordRoundEnd } from '../src/liveView.js';
import { recordDataFeed } from '../src/dataFeeds.js';
import { completeMatch } from '../src/matchResult.js';
import { healthRunScored, stockScored } from '../src/matchKinds.js';
import { subscribeAdminEvents, type AdminEvent } from '../src/adminFeed.js';
import type { Dump } from '../src/dumpParse.js';

const A = ['76561198000000001', '76561198000000002', '76561198000000003', '76561198000000004'];
const B = ['76561198000000005', '76561198000000006', '76561198000000007', '76561198000000008'];
const roster = new Map<string, Team>([...A.map((s) => [s, 'a'] as const), ...B.map((s) => [s, 'b'] as const)]);
const M1 = 'l4d_vs_airport01_greenhouse';
const M2 = 'l4d_vs_airport02_offices';

const round = (ordinal: number, half: number, survTeam: Team, score: number, extra: Partial<ScRound> = {}): ScRound =>
  ({ ordinal, half, survTeam, score, reliable: true, ended: true, ...extra });
const sides = (ordinal: number, h1: string[], h2: string[]) =>
  [{ ordinal, half: 1, steamids: h1 }, { ordinal, half: 2, steamids: h2 }];

/** Two clean maps: A survives first on map 1 (100), B (150); map 2 B first
 *  (160), then A (120). */
function clean(over: Partial<ScoreCheckInput> = {}): ScoreCheckInput {
  return {
    matchId: 1234,
    roster,
    rounds: [round(0, 1, 'a', 100), round(0, 2, 'b', 150), round(1, 1, 'b', 160), round(1, 2, 'a', 120)],
    flows: [...sides(0, A, B), ...sides(1, B, A)],
    infected: [...sides(0, B, A), ...sides(1, A, B)],
    mapResults: [{ ordinal: 0, map: M1, a: 100, b: 150 }, { ordinal: 1, map: M2, a: 120, b: 160 }],
    dump: { maps: [{ map: M1, a: 100, b: 150 }, { map: M2, a: 120, b: 160 }], totalA: 220, totalB: 310 },
    final: true,
    label: (o) => `Dead Air ${o + 1}`,
    ...over,
  };
}

const kinds = (inp: ScoreCheckInput) => checkScores(inp).map((f) => `${f.kind}@${f.ordinal}`);

describe('majorityOf', () => {
  it('needs a strict majority of at least two rostered players', () => {
    expect(majorityOf(A.slice(0, 3).concat(B[0]), roster)).toMatchObject({ ok: true, team: 'a', of: 3, n: 4 });
    expect(majorityOf([A[0], B[0]], roster)).toMatchObject({ ok: false });
    expect(majorityOf([A[0]], roster)).toMatchObject({ ok: false });
    expect(majorityOf(['76561190000000000', A[0]], roster)).toMatchObject({ ok: false }); // unrostered ignored
    expect(majorityOf([A[0], A[0], B[0]], roster)).toMatchObject({ ok: false }); // duplicates count once
  });
});

describe('checkScores', () => {
  it('a clean match finds nothing', () => {
    expect(checkScores(clean())).toEqual([]);
  });

  it('flags both halves credited to the same team, once, and the running total is not double counted', () => {
    // Half 2 was credited to A as well: ROUND_END score= is A's running total
    // for the map (100 + 150), and MAP_RESULT says a=250 b=0, which IS what
    // the rounds give once the running total is read as such.
    const inp = clean({
      rounds: [round(0, 1, 'a', 100), round(0, 2, 'a', 250), round(1, 1, 'b', 160), round(1, 2, 'a', 120)],
      mapResults: [{ ordinal: 0, map: M1, a: 250, b: 0 }, { ordinal: 1, map: M2, a: 120, b: 160 }],
      dump: { maps: [{ map: M1, a: 250, b: 0 }, { map: M2, a: 120, b: 160 }], totalA: 370, totalB: 160 },
    });
    const f = checkScores(inp);
    expect(f.map((x) => `${x.kind}@${x.ordinal}`)).toEqual(['same_team@0']);
    expect(f[0].text).toBe(
      'Match 1234, Dead Air 1: scores may be on the wrong teams. Round data says team A played survivors in both halves (100 in half 1, 150 more in half 2), which cannot happen in versus. By players, survivors were team A in half 1 and team B in half 2. The recorded map score is A 250 to B 0.',
    );
  });

  it('flags a half whose recorded survivor team disagrees with the players on it', () => {
    // Map 2 is filed the wrong way round in both halves: each half is a mismatch.
    const inp = clean({
      rounds: [round(0, 1, 'a', 100), round(0, 2, 'b', 150), round(1, 1, 'a', 160), round(1, 2, 'b', 120)],
      mapResults: [{ ordinal: 0, map: M1, a: 100, b: 150 }, { ordinal: 1, map: M2, a: 160, b: 120 }],
      dump: { maps: [{ map: M1, a: 100, b: 150 }, { map: M2, a: 160, b: 120 }], totalA: 260, totalB: 270 },
    });
    const f = checkScores(inp);
    expect(f.map((x) => `${x.kind}@${x.ordinal}`)).toEqual(['roster_side@1', 'roster_side@1']);
    expect(f[0].text).toBe(
      'Match 1234, Dead Air 2: scores may be on the wrong teams. Round data says team A played survivors in half 1 and scored 160, but 4 of 4 players on survivors that half were team B. The recorded map score is A 160 to B 120.',
    );
  });

  it('a roster tie or too few listed players is "could not check", not a mismatch', () => {
    const tie = clean({ flows: [...sides(0, [A[0], A[1], B[0], B[1]], B), ...sides(1, B, A)], infected: [] });
    expect(kinds(tie)).toEqual(['unchecked@-1']);
    expect(checkScores(tie)[0].text).toBe(
      'Match 1234: the score cross-check could not check everything. Dead Air 1: half 1: players split 2 to 2. This is missing data, not a known wrong score.',
    );
    const few = clean({ flows: [...sides(0, [B[0]], B), ...sides(1, B, A)], infected: [] });
    expect(kinds(few)).toEqual(['unchecked@-1']);
    // The SILIFE witness settles what ROUND_FLOW could not.
    expect(kinds(clean({ flows: [...sides(0, [A[0], B[0]], B), ...sides(1, B, A)] }))).toEqual([]);
  });

  it('a team split by a substitution still has its majority', () => {
    // A[3] left and a sub rostered on B stands in for A's half: 3 of 4 is A.
    const inp = clean({ flows: [...sides(0, [A[0], A[1], A[2], B[3]], B), ...sides(1, B, A)] });
    expect(checkScores(inp)).toEqual([]);
  });

  it('witnesses that contradict each other are not used', () => {
    // ROUND_FLOW says A survived half 1, SILIFE says A were infected.
    const inp = clean({ infected: [...sides(0, A, A), ...sides(1, A, B)] });
    expect(kinds(inp)).toEqual(['unchecked@-1']);
  });

  it('a missing half-2 ROUND_END is reported once, at completion only', () => {
    const rounds = [round(0, 1, 'a', 100), round(1, 1, 'b', 160), round(1, 2, 'a', 120)];
    expect(kinds(clean({ rounds }))).toEqual(['unchecked@-1']);
    expect(checkScores(clean({ rounds }))[0].text).toContain('Dead Air 1: no round end for half 2');
    // Mid match the datagram may still arrive: silence.
    expect(checkScores(clean({ rounds, final: false, dump: null }))).toEqual([]);
    // A row from ROUND_START alone is not an ended half.
    expect(kinds(clean({ rounds: [...rounds, round(0, 2, 'b', 0, { ended: false })] }))).toEqual(['unchecked@-1']);
  });

  it('an unread score (score=-1) is "could not check"', () => {
    const rounds = [round(0, 1, 'a', 100), round(0, 2, 'b', 0, { reliable: false }), round(1, 1, 'b', 160), round(1, 2, 'a', 120)];
    const f = checkScores(clean({ rounds }));
    expect(f.map((x) => x.kind)).toEqual(['unchecked']);
    expect(f[0].text).toContain('the score of half 2 was never read');
  });

  it('flags a MAP_RESULT that the rounds do not add up to', () => {
    const inp = clean({
      mapResults: [{ ordinal: 0, map: M1, a: 150, b: 100 }, { ordinal: 1, map: M2, a: 120, b: 160 }],
      final: false, dump: null,
    });
    const f = checkScores(inp);
    expect(f.map((x) => `${x.kind}@${x.ordinal}`)).toEqual(['rounds_vs_map@0']);
    expect(f[0].text).toBe(
      "Match 1234, Dead Air 1: the map score does not add up. The server's map result says A 150 to B 100, but its round results give A 100 to B 150 (team A 100 in half 1, team B 150 in half 2).",
    );
  });

  it('flags a dump MAP line that disagrees with MAP_RESULT, and a total that does not add up', () => {
    const inp = clean({
      dump: { maps: [{ map: M1, a: 100, b: 150 }, { map: M2, a: 120, b: 170 }], totalA: 220, totalB: 310 },
    });
    const f = checkScores(inp);
    expect(f.map((x) => `${x.kind}@${x.ordinal}`)).toEqual(['map_vs_dump@1', 'dump_total@-1']);
    expect(f[0].text).toBe(
      'Match 1234, Dead Air 2: the map score changed between the end of the map and the end of the match. The server said A 120 to B 160 when the map ended, but its final result says A 120 to B 170. The final result was recorded.',
    );
    expect(f[1].text).toBe(
      "Match 1234: the total does not add up. The server's final result gives A 220 to B 310, but its maps add up to A 220 to B 320. The total was recorded.",
    );
  });

  it('with no MAP_RESULT (history, or a dropped line) the rounds are checked against the dump', () => {
    const inp = clean({ mapResults: [], dump: { maps: [{ map: M1, a: 100, b: 150 }, { map: M2, a: 160, b: 120 }], totalA: 260, totalB: 270 } });
    expect(kinds(inp)).toEqual(['rounds_vs_map@1']);
    expect(checkScores(inp)[0].text).toContain("The server's final result says A 160 to B 120");
  });

  it('a map still being played, or a mid-match check with no dump, is not judged', () => {
    const inp = clean({
      rounds: [...clean().rounds, round(2, 1, 'a', 40)],
      mapResults: clean().mapResults.slice(0, 1), final: false, dump: null,
    });
    expect(checkScores(inp)).toEqual([]);
  });

  it('a forfeit during half 2 leaves the last map with half 1 alone, which is expected', () => {
    const rounds = [...clean().rounds.slice(0, 2), round(1, 1, 'b', 160)];
    const dump = { maps: [{ map: M1, a: 100, b: 150 }, { map: M2, a: 0, b: 160 }], totalA: 100, totalB: 310, forfeit: true };
    expect(checkScores(clean({ rounds, dump, mapResults: [] }))).toEqual([]);
    expect(kinds(clean({ rounds, mapResults: [], dump: { ...dump, maps: [dump.maps[0], { map: M2, a: 160, b: 0 }], totalA: 260, totalB: 150 } })))
      .toEqual(['rounds_vs_map@1']);
    // Without a forfeit the same gap is missing data.
    expect(kinds(clean({ rounds, dump: { ...dump, forfeit: false }, mapResults: [] }))).toEqual(['unchecked@-1']);
  });

  it('ROUND_FLOW rows are matched by ordinal and half, whatever order they arrive in', () => {
    // ROUND_FLOW takes its ordinal from roundOrdinal at arrival (map count,
    // stepping back to the map whose half 2 is open), so rows are looked up
    // by key, never by position.
    const inp = clean({ flows: [...clean().flows].reverse(), infected: [...clean().infected].reverse() });
    expect(checkScores(inp)).toEqual([]);
  });

  it('two sources naming different maps for one ordinal are not compared', () => {
    const inp = clean({ dump: { maps: [{ map: M2, a: 1, b: 2 }, { map: M1, a: 3, b: 4 }], totalA: 4, totalB: 6 } });
    expect(kinds(inp)).toEqual(['unchecked@-1']);
  });

  it('a match with no round data at all says nothing', () => {
    expect(checkScores(clean({ rounds: [], flows: [], infected: [] }))).toEqual([]);
  });
});

// --- Call sites --------------------------------------------------------------

const TOKEN = '0123456789abcdef0123456789abcdef';
let db: DB;

function seedLive(): number {
  for (const id of [...A, ...B]) upsertPlayer(db, { steamid: id, name: `p${id.slice(-1)}`, avatar: null }, []);
  const id = Number(db.prepare("INSERT INTO matches (season_id, state, campaign, token) VALUES (1, 'live', 'dead_air', ?)")
    .run(TOKEN).lastInsertRowid);
  const ins = db.prepare('INSERT INTO match_players (match_id, player_id, team) VALUES (?, ?, ?)');
  for (const p of A) ins.run(id, p, 'a');
  for (const p of B) ins.run(id, p, 'b');
  return id;
}

function playHalf(map: string, half: 1 | 2, filedAs: Team, score: number, onSurv: string[]): void {
  recordDataFeed(db, { kind: 'round_flow', token: TOKEN, half, prog: 50, flows: onSurv.map((steamid) => ({ steamid, flow: 50 })) });
  recordRoundEnd(db, TOKEN, { kind: 'round_end', token: TOKEN, map, half, surv: filedAs, score, alive: 4 });
}

function collect(): { events: AdminEvent[]; stop: () => void } {
  const events: AdminEvent[] = [];
  const stop = subscribeAdminEvents((e) => { if (e.kind === 'problem') events.push(e); });
  return { events, stop };
}

describe('score check at the call sites', () => {
  beforeEach(() => { db = openDb(':memory:'); });

  it('after MAP_RESULT: alerts once for halves on the wrong team, and not again at completion', () => {
    const id = seedLive();
    const { events, stop } = collect();
    try {
      // Map 1 clean. Map 2: half 2 filed under B again, while A's players
      // were the survivors.
      playHalf(M1, 1, 'a', 100, A);
      playHalf(M1, 2, 'b', 150, B);
      recordMapResult(db, TOKEN, M1, 100, 150);
      expect(runScoreCheck(db, id, { final: false })).toEqual([]);
      playHalf(M2, 1, 'b', 160, B);
      playHalf(M2, 2, 'b', 280, A);
      recordMapResult(db, TOKEN, M2, 0, 280);
      const raised = runScoreCheck(db, id, { final: false });
      expect(raised.map((f) => f.kind)).toEqual(['same_team']);
      // A duplicate MAP_RESULT raises nothing new.
      recordMapResult(db, TOKEN, M2, 0, 280);
      expect(runScoreCheck(db, id, { final: false })).toEqual([]);
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ kind: 'problem', matchId: id, link: { label: 'Match page', path: `/match/${id}` } });
      expect((events[0] as { text: string }).text).toBe(
        `Match ${id}, Dead Air 2 (${M2}): scores may be on the wrong teams. Round data says team B played survivors in both halves (160 in half 1, 120 more in half 2), which cannot happen in versus. By players, survivors were team B in half 1 and team A in half 2. The recorded map score is A 0 to B 280.`,
      );

      // completeMatch runs the check again before clearLive: nothing repeats,
      // and the result is stored untouched.
      const dump: Dump = {
        matchId: id,
        maps: [{ map: M1, a: 100, b: 150 }, { map: M2, a: 0, b: 280 }],
        players: [...A, ...B].map((steamid, i) => ({ steamid, team: i < 4 ? 'a' : 'b', sidmg: 0, sikill: 0, ck: 0, ff: 0, rev: 0 })),
        skillDetect: false, skills: [], winner: 'b', totalA: 100, totalB: 430,
      };
      expect(completeMatch(db, id, dump)).toBe(true);
      expect(events).toHaveLength(1);
      expect(db.prepare('SELECT team_a_score a, team_b_score b FROM matches WHERE id = ?').get(id)).toEqual({ a: 100, b: 430 });
    } finally { stop(); }
  });

  it('completeMatch stores the dump END scoring= and alerts when it is not the rule; none sent leaves it null', () => {
    const run = (scoring: Dump['scoring'], rule: string, before: string | null = null, origin: string | null = null) => {
      db = openDb(':memory:');
      const id = seedLive();
      db.prepare('UPDATE matches SET scoring_rule = ?, scoring_seen = ?, origin = COALESCE(?, origin) WHERE id = ?').run(rule, before, origin, id);
      playHalf(M1, 1, 'a', 100, A);
      playHalf(M1, 2, 'b', 150, B);
      recordMapResult(db, TOKEN, M1, 100, 150);
      const dump: Dump = {
        matchId: id, maps: [{ map: M1, a: 100, b: 150 }],
        players: [...A, ...B].map((steamid, i) => ({ steamid, team: i < 4 ? 'a' : 'b', sidmg: 0, sikill: 0, ck: 0, ff: 0, rev: 0 })),
        skillDetect: false, skills: [], winner: 'b', totalA: 100, totalB: 150, scoring,
      };
      const { events, stop } = collect();
      try {
        expect(completeMatch(db, id, dump)).toBe(true);
        const on = (sql: string) => db.prepare(`SELECT COUNT(*) AS n FROM matches m WHERE m.id = ? AND ${sql}`).get(id) as { n: number };
        return {
          seen: (db.prepare('SELECT scoring_seen FROM matches WHERE id = ?').get(id) as { scoring_seen: string | null }).scoring_seen, events,
          scales: [on(stockScored('m')).n, on(healthRunScored('m')).n],
        };
      } finally { stop(); }
    };
    expect(run(undefined, 'std')).toEqual({ seen: null, events: [], scales: [1, 0] });
    expect(run('std', 'std')).toEqual({ seen: 'std', events: [], scales: [1, 0] });
    // Completion overwrites: a dump without the field leaves NULL whatever was there.
    expect(run(undefined, 'std', 'hr2').seen).toBeNull();
    // A self-started match is stored as stock; a box still at l4d_score_mode 1
    // reports hr2: alerted once and on neither scale.
    const self = run('hr2', 'std', null, 'in_game');
    expect(self.seen).toBe('hr2');
    expect(self.scales).toEqual([0, 0]);
    expect(self.events.filter((e) => (e as { text: string }).text.includes('set up for the stock scoring, but the server reports it was scored with health-run scoring'))).toHaveLength(1);
    const bad = run('mixed', 'hr2');
    expect(bad.seen).toBe('mixed');
    expect(bad.events.map((e) => (e as { text: string }).text).filter((t) => t.includes('some maps with health-run scoring'))).toHaveLength(1);
  });

  it('completeMatch: a dump disagreeing with MAP_RESULT is raised, and missing data is one notice', () => {
    const id = seedLive();
    const { events, stop } = collect();
    try {
      playHalf(M1, 1, 'a', 100, A);
      playHalf(M1, 2, 'b', 150, B);
      recordMapResult(db, TOKEN, M1, 100, 150);
      playHalf(M2, 1, 'b', 160, B);
      // Map 2's half-2 ROUND_END was lost; its MAP_RESULT arrived.
      recordMapResult(db, TOKEN, M2, 120, 160);
      runScoreCheck(db, id, { final: false });
      expect(events).toHaveLength(0);
      const dump: Dump = {
        matchId: id,
        maps: [{ map: M1, a: 100, b: 175 }, { map: M2, a: 120, b: 160 }],
        players: [...A, ...B].map((steamid, i) => ({ steamid, team: i < 4 ? 'a' : 'b', sidmg: 0, sikill: 0, ck: 0, ff: 0, rev: 0 })),
        skillDetect: false, skills: [], winner: 'b', totalA: 220, totalB: 335,
      };
      expect(completeMatch(db, id, dump)).toBe(true);
      const texts = events.map((e) => (e as { text: string }).text);
      expect(texts.filter((t) => t.includes('changed between the end of the map'))).toHaveLength(1);
      expect(texts.filter((t) => t.includes('could not check everything'))).toEqual([
        `Match ${id}: the score cross-check could not check everything. Dead Air 2 (${M2}): no round end for half 2. This is missing data, not a known wrong score.`,
      ]);
      expect(db.prepare('SELECT team_b_score b FROM match_maps WHERE match_id = ? AND ordinal = 0').get(id)).toEqual({ b: 175 });
    } finally { stop(); }
  });
});
