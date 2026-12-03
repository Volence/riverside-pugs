import type { DB } from './db.js';
import { publishAdminEvent, type AdminEvent } from './adminFeed.js';
import type { LogEvent } from './logParse.js';
import { campaignDisplayName } from './campaignRegistry.js';

/**
 * Score cross-check: an alert, never a result.
 *
 * Three things on the game server keep a score (the engine, l4dscores and
 * pug-match), and the site stores what pug-match sends without checking it.
 * In match 1193 the engine and l4dscores put the scores on the wrong teams
 * from map 2 on and nobody was told. This is the backup the owner asked for:
 * from data the site already holds, it works out who played survivors in each
 * half BY PLAYERS, and checks that against the side and score each round was
 * filed under, the map result and the final dump. A disagreement goes to the
 * admin feed as a 'problem'. Nothing stored is ever changed and completion is
 * never blocked.
 *
 * Witnesses, per half:
 *  - ROUND_FLOW (match_round_feeds.end_flows): the rostered players standing
 *    on the survivor team at round end. Mapped through match_players.team.
 *  - SILIFE (match_si_lives): every rostered player who had an infected life
 *    that half, i.e. the OTHER team. Second witness only.
 *  A half belongs to a team when a strict majority of at least MIN_PLAYERS
 *  listed rostered players are on it. Fewer, or a tie, is "could not check".
 *
 * Note that ROUND_FLOW is sent from the same round_end frame in which
 * pug-match observes the survivor side (ObserveSurvivorPugTeam), so the flows
 * and the plugin's own observation look at the same players. What this adds is
 * the SITE's roster as the mapping, the stored side, and the arithmetic from
 * rounds to map to total, all of which are independent of the engine.
 *
 * ROUND_END's score= is the survivor team's running total for the map
 * (pug-match g_iHalfScoreA/B), which is the half score in the normal case but
 * half 1 + half 2 when both halves were credited to the same team. So a team's
 * map score from the rounds is the score on the LATER of its halves.
 */

export type Team = 'a' | 'b';

export interface ScRound {
  ordinal: number;
  half: number;
  survTeam: Team;
  score: number;
  /** false: the plugin said "side known, score unknown" (score=-1). */
  reliable: boolean;
  /** ROUND_END arrived (ended_at set). A row from ROUND_START alone is not. */
  ended: boolean;
}

export interface ScHalfPlayers {
  ordinal: number;
  half: number;
  steamids: string[];
}

export interface ScMap {
  ordinal: number;
  map: string;
  a: number;
  b: number;
}

/** ROUND_PARTS (pug-match 0.3.51): what the engine scored a half from. */
export interface ScParts {
  ordinal: number;
  half: number;
  map: string;
  /** The raw half score read, not ROUND_END's running total. */
  score: number;
  comp: number;
  dist: number;
  hb: number;
  mult: number;
  /** VersusModifier as float32 bits; null when the plugin did not know it. */
  mapBits: number | null;
  rule: string;
  /** rule=hr2 (pug-match 0.3.53): the half's stock score, null when not sent. */
  stock?: number | null;
}

/** A half's stored hr2 total (match_round_alt rule hr2: walk + tank + door). */
export interface ScHealthRunHalf {
  ordinal: number;
  half: number;
  total: number;
}

export interface ScoreCheckInput {
  matchId: number;
  /** match_players: steamid -> team. */
  roster: Map<string, Team>;
  rounds: ScRound[];
  /** ROUND_FLOW: rostered survivors at round end, per half. */
  flows: ScHalfPlayers[];
  /** SILIFE: rostered players with an infected life, per half. */
  infected: ScHalfPlayers[];
  /** MAP_RESULT lines (match_live_maps). Empty for a completed match in
   *  history, whose scratch is gone. */
  mapResults: ScMap[];
  /** The completion dump. Present only at completion. */
  dump?: {
    maps: { map: string; a: number; b: number }[]; totalA: number; totalB: number;
    /** A !gg (or other) forfeit ended the match: its last map may stop in
     *  either half, and the dump files whatever had been credited by then. */
    forfeit?: boolean;
  } | null;
  /** True at completion: missing data is reported as "could not check". Mid
   *  match it is silent, because a late or dropped datagram may still land. */
  final: boolean;
  /** ROUND_PARTS rows. Absent or empty from an older plugin: no finding. */
  parts?: ScParts[];
  /** The hr2 totals from ALT_ROUND, for rule=hr2 ROUND_PARTS. */
  healthRun?: ScHealthRunHalf[];
  /** A short human name for a map, e.g. "Dead Air 2". */
  label?: (ordinal: number, map: string) => string;
}

export type FindingKind =
  | 'same_team'      // both halves of a map filed under the same survivor team
  | 'roster_side'    // a half's survivor team disagrees with the players on it
  | 'rounds_vs_map'  // the rounds do not add up to the map result
  | 'map_vs_dump'    // MAP_RESULT disagrees with the dump's MAP line
  | 'dump_total'     // the dump's MAP lines do not add up to its END line
  | 'unchecked'      // one per match, at completion: what could not be checked
  | 'l4dscores'      // SCORE_CHECK: l4dscores' totals differ from pug-match's
  | 'seed_order'     // SCORE_SEED: l4dscores sent the other team out first
  | 'score_formula'  // ROUND_PARTS: the half's score is not what its parts give
  | 'parts_vs_round' // ROUND_PARTS score= differs from the half score ROUND_END implies
  | 'score_healthrun'// ROUND_PARTS rule=hr2: score= is not the half's ALT_ROUND walk + tank + door
  | 'score_note'     // SCORE_NOTE (pug-match 0.3.53): the plugin flagged a health-run half
  | 'scoring_seen';  // MATCH_END / END scoring= is not the rule the match was created with

export interface Finding {
  kind: FindingKind;
  /** Map ordinal, or -1 for a match-level finding. */
  ordinal: number;
  /** Set for per-half findings: alerts are deduplicated per half. */
  half?: number;
  text: string;
}

/** Fewest listed rostered players a majority may be taken from. One player
 *  alone says little: a sub, a spectator who slipped onto the team, or a
 *  player mid-move by the team lock. */
export const MIN_PLAYERS = 2;

type Majority =
  | { ok: true; team: Team; of: number; n: number }
  | { ok: false; why: string };

/** The roster team holding a strict majority of the listed players. */
export function majorityOf(steamids: string[], roster: Map<string, Team>): Majority {
  let a = 0, b = 0;
  for (const id of new Set(steamids)) {
    const t = roster.get(id);
    if (t === 'a') a++; else if (t === 'b') b++;
  }
  const n = a + b;
  if (n < MIN_PLAYERS) return { ok: false, why: n === 0 ? 'no rostered players listed' : `only ${n} rostered player listed` };
  if (a === b) return { ok: false, why: `players split ${a} to ${b}` };
  return a > b ? { ok: true, team: 'a', of: a, n } : { ok: true, team: 'b', of: b, n };
}

const other = (t: Team): Team => (t === 'a' ? 'b' : 'a');
const T = (t: Team): string => t.toUpperCase();

interface HalfSide {
  team: Team;
  evidence: string;
}

/** Who played survivors this half, by players. */
function sideByPlayers(
  input: ScoreCheckInput, ordinal: number, half: number,
): { ok: true; side: HalfSide } | { ok: false; why: string } {
  const flow = input.flows.find((f) => f.ordinal === ordinal && f.half === half);
  const inf = input.infected.find((f) => f.ordinal === ordinal && f.half === half);
  const fm = flow ? majorityOf(flow.steamids, input.roster) : null;
  const im = inf ? majorityOf(inf.steamids, input.roster) : null;
  if (fm?.ok && im?.ok && fm.team === im.team) {
    // Survivors and infected cannot be the same team: the witnesses conflict.
    return { ok: false, why: `round-end survivors and infected lives both point at team ${T(fm.team)}` };
  }
  if (fm?.ok) {
    return { ok: true, side: { team: fm.team, evidence: `${fm.of} of ${fm.n} players on survivors that half were team ${T(fm.team)}` } };
  }
  if (im?.ok) {
    return { ok: true, side: { team: other(im.team), evidence: `${im.of} of ${im.n} players with an infected life that half were team ${T(im.team)}` } };
  }
  if (!flow && !inf) return { ok: false, why: 'no player list (ROUND_FLOW) for the half' };
  return { ok: false, why: fm && !fm.ok ? fm.why : im && !im.ok ? im.why : 'no player list (ROUND_FLOW) for the half' };
}

function fmtMap(a: number, b: number): string {
  return `A ${a} to B ${b}`;
}

/** float32 from its bit pattern. */
export function floatFromBits(bits: number): number {
  const dv = new DataView(new ArrayBuffer(4));
  dv.setInt32(0, bits | 0);
  return dv.getFloat32(0);
}

/** CTerrorGameRules::RecomputeTeamScores (l4d-source, terrorgamerules/
 *  RecomputeTeamScores.cpp), exactly:
 *
 *    score = completion + health bonus, times the survival multiplier when
 *    it is not 0; then ceilf(RoundToFloat((long double)score * mapMult)).
 *
 *  The product of an int below 2^16 and a float (24-bit mantissa) is exact in
 *  the engine's 80-bit x87 register and exact in a JS double (53 bits), so
 *  both sides round the SAME exact value once to float32, nearest-even
 *  (fstps there, Math.fround here), and ceil it. An SSE build would do one
 *  correctly rounded float multiply, which is the same value. So no
 *  tolerance is needed, provided mapMult is the engine's float bit for bit,
 *  which is why the plugin sends its bits. The rounding matters: at 1.35, 20
 *  points are 27 (the float 1.35000002 times 20 rounds back to 27.0), where a
 *  double ceil would say 28.
 *
 *  Finales need nothing special: the engine has already forced completion to
 *  100 (or blended finale progress in) before it stores m_iVersusCompletion,
 *  and that stored value is what the plugin sends. */
export function versusRoundScore(comp: number, hb: number, mult: number, mapMult: number): number {
  let score = comp + hb;
  if (mult !== 0) score *= mult;
  return Math.ceil(Math.fround(score * mapMult));
}

/** Run the check. Pure: rows in, findings out. */
export function checkScores(input: ScoreCheckInput): Finding[] {
  const out: Finding[] = [];
  const unchecked: string[] = [];
  const id = input.matchId;
  const dumpMaps = input.dump?.maps ?? [];

  // Finished maps: a MAP_RESULT or a dump MAP line names them. A map with
  // rounds and neither is still being played (or is the unscored finale).
  const finished = new Map<number, string>();
  for (const m of input.mapResults) finished.set(m.ordinal, m.map);
  dumpMaps.forEach((m, i) => { if (!finished.has(i)) finished.set(i, m.map); });

  for (const ordinal of [...finished.keys()].sort((x, y) => x - y)) {
    const map = finished.get(ordinal)!;
    const label = input.label ? input.label(ordinal, map) : `map ${ordinal + 1} (${map})`;
    const head = `Match ${id}, ${label}`;
    const result = input.mapResults.find((m) => m.ordinal === ordinal) ?? null;
    const dumpMap = input.final ? dumpMaps[ordinal] ?? null : null;
    const noUse: string[] = [];
    // A forfeit stops the last map wherever it was: a half that never ended
    // there is expected, not missing.
    const cutShort = input.final && !!input.dump?.forfeit && ordinal === dumpMaps.length - 1;

    if (result && dumpMap && result.map !== dumpMap.map) {
      // The two sources disagree about which map this ordinal is: comparing
      // them would only produce noise.
      if (input.final) unchecked.push(`${label}: the map result names ${result.map} but the final result names ${dumpMap.map}`);
      continue;
    }

    // 3b. MAP_RESULT against the dump.
    if (result && dumpMap && (result.a !== dumpMap.a || result.b !== dumpMap.b)) {
      out.push({
        kind: 'map_vs_dump', ordinal,
        text: `${head}: the map score changed between the end of the map and the end of the match. The server said ${fmtMap(result.a, result.b)} when the map ended, but its final result says ${fmtMap(dumpMap.a, dumpMap.b)}. The final result was recorded.`,
      });
    }

    // 1 and 2: sides.
    const halves = [1, 2].map((h) => {
      const r = input.rounds.find((x) => x.ordinal === ordinal && x.half === h && x.ended) ?? null;
      return { h, r, players: sideByPlayers(input, ordinal, h) };
    });
    const [h1, h2] = halves;
    if (h1.r && h2.r && h1.r.survTeam === h2.r.survTeam) {
      const t = h1.r.survTeam;
      const p = (x: typeof h1): string => x.players.ok ? `team ${T(x.players.side.team)}` : 'unknown';
      const s2own = h2.r.reliable && h1.r.reliable ? h2.r.score - h1.r.score : null;
      const scores = h1.r.reliable && h2.r.reliable
        ? ` (${h1.r.score} in half 1, ${s2own} more in half 2)`
        : '';
      out.push({
        kind: 'same_team', ordinal,
        text: `${head}: scores may be on the wrong teams. Round data says team ${T(t)} played survivors in both halves${scores}, which cannot happen in versus. By players, survivors were ${p(h1)} in half 1 and ${p(h2)} in half 2.`
          + (result ? ` The recorded map score is ${fmtMap(result.a, result.b)}.` : dumpMap ? ` The recorded map score is ${fmtMap(dumpMap.a, dumpMap.b)}.` : ''),
      });
    }
    for (const x of halves) {
      if (!x.r) { if (!cutShort) noUse.push(`no round end for half ${x.h}`); continue; }
      if (!x.players.ok) { noUse.push(`half ${x.h}: ${x.players.why}`); continue; }
      if (x.players.side.team !== x.r.survTeam) {
        if (out.some((f) => f.kind === 'same_team' && f.ordinal === ordinal)) continue;
        const scored = x.r.reliable ? ` and scored ${x.r.score}` : '';
        out.push({
          kind: 'roster_side', ordinal,
          text: `${head}: scores may be on the wrong teams. Round data says team ${T(x.r.survTeam)} played survivors in half ${x.h}${scored}, but ${x.players.side.evidence}.`
            + (result ? ` The recorded map score is ${fmtMap(result.a, result.b)}.` : dumpMap ? ` The recorded map score is ${fmtMap(dumpMap.a, dumpMap.b)}.` : ''),
        });
      }
    }

    // 3a. The rounds against the map score (MAP_RESULT, else the dump's line).
    const target = result ?? dumpMap;
    if (target) {
      if (cutShort && h1.r && !h2.r && h1.r.reliable) {
        // Forfeited during half 2: the map holds half 1 alone.
        const r = h1.r;
        const want = { a: r.survTeam === 'a' ? r.score : 0, b: r.survTeam === 'b' ? r.score : 0 };
        if (want.a !== target.a || want.b !== target.b) {
          out.push({
            kind: 'rounds_vs_map', ordinal,
            text: `${head}: the map score does not add up. The match was forfeited during half 2 and the server's final result says ${fmtMap(target.a, target.b)} for this map, but its half 1 result gives ${fmtMap(want.a, want.b)} (team ${T(r.survTeam)} ${r.score}).`,
          });
        }
      } else if (!h1.r || !h2.r) {
        // reported above as no round end
      } else if (!h1.r.reliable || !h2.r.reliable) {
        noUse.push(`the score of half ${!h1.r.reliable ? 1 : 2} was never read`);
      } else {
        // The later half wins: its score= is the team's running total.
        const fromRounds = { a: 0, b: 0 };
        for (const x of [h1.r, h2.r]) fromRounds[x.survTeam] = x.score;
        if (fromRounds.a !== target.a || fromRounds.b !== target.b) {
          const src = result ? 'map result' : 'final result';
          const hs = h1.r.survTeam === h2.r.survTeam
            ? `team ${T(h1.r.survTeam)} ${h1.r.score} in half 1 and ${h2.r.score} in all after half 2`
            : `team ${T(h1.r.survTeam)} ${h1.r.score} in half 1, team ${T(h2.r.survTeam)} ${h2.r.score} in half 2`;
          out.push({
            kind: 'rounds_vs_map', ordinal,
            text: `${head}: the map score does not add up. The server's ${src} says ${fmtMap(target.a, target.b)}, but its round results give ${fmtMap(fromRounds.a, fromRounds.b)} (${hs}).`,
          });
        }
      }
    }
    // The raw half score ROUND_PARTS read against the half score ROUND_END
    // implies (its score= is the team's running total for the map). Only
    // where both exist: a missing ROUND_PARTS is never reported.
    for (const x of halves) {
      const p = (input.parts ?? []).find((q) => q.ordinal === ordinal && q.half === x.h);
      if (!p || !x.r || !x.r.reliable) continue;
      let own = x.r.score;
      if (x.h === 2 && h1.r && h1.r.survTeam === x.r.survTeam) {
        if (!h1.r.reliable) continue;
        own = x.r.score - h1.r.score;
      }
      if (own !== p.score) {
        out.push({
          kind: 'parts_vs_round', ordinal, half: x.h,
          text: `${head}, half ${x.h}: two readings of the round score disagree. The round end line credits team ${T(x.r.survTeam)} with ${own} for this half, but the raw round score read for the half was ${p.score}. The map score uses the round end line; check the demo.`,
        });
      }
    }
    if (input.final && noUse.length > 0) unchecked.push(`${label}: ${noUse.join('; ')}`);
  }

  // The formula: every half that sent its parts under today's rule. Self
  // contained, so it does not wait for the map to finish.
  for (const p of input.parts ?? []) {
    if (p.rule !== 'std' || p.mapBits === null) continue;
    const mapMult = floatFromBits(p.mapBits);
    const want = versusRoundScore(p.comp, p.hb, p.mult, mapMult);
    if (want === p.score) continue;
    const label = input.label ? input.label(p.ordinal, p.map) : `map ${p.ordinal + 1} (${p.map})`;
    const r = input.rounds.find((x) => x.ordinal === p.ordinal && x.half === p.half && x.ended);
    const who = r ? ` for team ${T(r.survTeam)}` : '';
    const mult = p.mult === 0 ? 'no survivor multiplier (nobody made it)' : `survivor multiplier ${p.mult}`;
    out.push({
      kind: 'score_formula', ordinal: p.ordinal, half: p.half,
      text: `Match ${id}, ${label}, half ${p.half}: the round score does not match its parts. The server recorded ${p.score}${who}, but completion ${p.comp}%, health bonus ${p.hb}, ${mult} and map multiplier ${(Math.round(mapMult * 100) / 100).toFixed(2)} give ${want}. Something changed the score after the round ended; check the demo.`,
    });
  }

  // Health-run real mode: a rule=hr2 half's score= must be its hr2 total
  // (ALT_ROUND walk + tank + door). Waits for the ALT_ROUND, which pug-match
  // sends just after ROUND_PARTS; at completion a half still without one is
  // left to the dump's ALT lines, stored before the final check runs.
  for (const p of input.parts ?? []) {
    if (p.rule !== 'hr2') continue;
    const hr = (input.healthRun ?? []).find((x) => x.ordinal === p.ordinal && x.half === p.half);
    if (!hr || hr.total === p.score) continue;
    const label = input.label ? input.label(p.ordinal, p.map) : `map ${p.ordinal + 1} (${p.map})`;
    out.push({
      kind: 'score_healthrun', ordinal: p.ordinal, half: p.half,
      text: `Match ${id}, ${label}, half ${p.half}: the health-run score does not match its parts. The server recorded ${p.score}, but the half's walking, tank and saferoom points add up to ${hr.total}. Check the demo and the l4dscores log.`,
    });
  }

  // 3c. The dump's maps against its total.
  if (input.final && input.dump && dumpMaps.length > 0) {
    const sa = dumpMaps.reduce((s, m) => s + m.a, 0);
    const sb = dumpMaps.reduce((s, m) => s + m.b, 0);
    if (sa !== input.dump.totalA || sb !== input.dump.totalB) {
      out.push({
        kind: 'dump_total', ordinal: -1,
        text: `Match ${id}: the total does not add up. The server's final result gives ${fmtMap(input.dump.totalA, input.dump.totalB)}, but its maps add up to ${fmtMap(sa, sb)}. The total was recorded.`,
      });
    }
  }

  // A match with no round rows at all captured nothing to check against (a
  // dev simulation, or a plugin from before round capture): say nothing.
  if (input.final && unchecked.length > 0 && input.rounds.length > 0) {
    out.push({
      kind: 'unchecked', ordinal: -1,
      text: `Match ${id}: the score cross-check could not check everything. ${unchecked.join('. ')}. This is missing data, not a known wrong score.`,
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Database glue

function playersPerHalf(rows: { ordinal: number; half: number; steamid: string }[]): ScHalfPlayers[] {
  const by = new Map<string, ScHalfPlayers>();
  for (const r of rows) {
    const k = `${r.ordinal}:${r.half}`;
    let e = by.get(k);
    if (!e) { e = { ordinal: r.ordinal, half: r.half, steamids: [] }; by.set(k, e); }
    e.steamids.push(r.steamid);
  }
  return [...by.values()];
}

/** Everything the check reads for one match, from the tables as they stand. */
export function loadScoreCheckInput(
  db: DB, matchId: number,
  opts: { final: boolean; dump?: ScoreCheckInput['dump'] },
): ScoreCheckInput {
  const roster = new Map<string, Team>();
  for (const r of db.prepare('SELECT player_id, team FROM match_players WHERE match_id = ?')
    .all(matchId) as { player_id: string; team: Team }[]) roster.set(r.player_id, r.team);
  const rounds = (db.prepare(
    'SELECT ordinal, half, surv_team, score, reliable, ended_at FROM match_rounds WHERE match_id = ?',
  ).all(matchId) as { ordinal: number; half: number; surv_team: Team; score: number; reliable: number; ended_at: string | null }[])
    .map((r) => ({ ordinal: r.ordinal, half: r.half, survTeam: r.surv_team, score: r.score, reliable: r.reliable === 1, ended: r.ended_at !== null }));
  const flows: ScHalfPlayers[] = [];
  for (const r of db.prepare(
    'SELECT ordinal, half, end_flows FROM match_round_feeds WHERE match_id = ? AND end_flows IS NOT NULL',
  ).all(matchId) as { ordinal: number; half: number; end_flows: string }[]) {
    try {
      flows.push({ ordinal: r.ordinal, half: r.half, steamids: Object.keys(JSON.parse(r.end_flows) as object) });
    } catch { /* a malformed row is simply no witness */ }
  }
  const infected = playersPerHalf(db.prepare(
    'SELECT DISTINCT ordinal, half, steamid FROM match_si_lives WHERE match_id = ?',
  ).all(matchId) as { ordinal: number; half: number; steamid: string }[]);
  const parts = (db.prepare(
    `SELECT ordinal, half, parts_map AS map, parts_score AS score, parts_comp AS comp, parts_dist AS dist,
            parts_hb AS hb, parts_mult AS mult, parts_mapbits AS mapBits, parts_rule AS rule, parts_stock AS stock
     FROM match_round_feeds WHERE match_id = ? AND parts_score IS NOT NULL`,
  ).all(matchId) as ScParts[]);
  const healthRun = db.prepare(
    "SELECT ordinal, half, walk + tank + door AS total FROM match_round_alt WHERE match_id = ? AND rule = 'hr2'",
  ).all(matchId) as ScHealthRunHalf[];
  const mapResults = (db.prepare(
    'SELECT ordinal, map, team_a_score AS a, team_b_score AS b FROM match_live_maps WHERE match_id = ?',
  ).all(matchId) as ScMap[]);
  const campaign = (db.prepare('SELECT campaign FROM matches WHERE id = ?').get(matchId) as { campaign: string } | undefined)?.campaign;
  let name: string | null = null;
  try { name = campaign ? campaignDisplayName(db, campaign) : null; } catch { name = null; }
  return {
    matchId, roster, rounds, flows, infected, mapResults, parts, healthRun,
    dump: opts.dump ?? null, final: opts.final,
    label: (ordinal, map) => (name ? `${name} ${ordinal + 1}` : `map ${ordinal + 1}`) + ` (${map})`,
  };
}

/** Publish each finding not already raised for this match, map and kind.
 *  Returns the findings that were published. */
export function raiseScoreFindings(
  db: DB, matchId: number, findings: Finding[],
  publish: (e: AdminEvent) => void = publishAdminEvent,
): Finding[] {
  const ins = db.prepare('INSERT OR IGNORE INTO match_score_alerts (match_id, ordinal, kind) VALUES (?, ?, ?)');
  const raised: Finding[] = [];
  for (const f of findings) {
    const key = f.half !== undefined ? `${f.kind}:h${f.half}` : f.kind;
    if (ins.run(matchId, f.ordinal, key).changes === 0) continue;
    raised.push(f);
    publish({ kind: 'problem', matchId, text: f.text, link: { label: 'Match page', path: `/match/${matchId}` } });
  }
  return raised;
}

/** Load, check, raise. Guarded: an alert may never cost a match anything, so a
 *  fault is logged and swallowed. */
export function runScoreCheck(
  db: DB, matchId: number,
  opts: { final: boolean; dump?: ScoreCheckInput['dump'] },
  publish: typeof publishAdminEvent = publishAdminEvent,
): Finding[] {
  try {
    const findings = checkScores(loadScoreCheckInput(db, matchId, opts));
    for (const f of findings) console.warn(`[scoreCheck] ${f.kind}: ${f.text}`);
    return raiseScoreFindings(db, matchId, findings, publish);
  } catch (err) {
    console.error(`[scoreCheck] match ${matchId}: check failed (non-fatal):`, err);
    return [];
  }
}

// ---------------------------------------------------------------------------
// SCORE_CHECK / SCORE_SEED (pug-match 0.3.50)

type ScoreCheckEvent = Extract<LogEvent, { kind: 'score_check' }>;
type ScoreSeedEvent = Extract<LogEvent, { kind: 'score_seed' }>;

const pair = (p: [number, number]): string => fmtMap(p[0], p[1]);
const ADVICE = "The site records pug-match's numbers; check the demo and whether someone used !setscores.";

/** The match a line belongs to. Completed too: the last map's line can land
 *  after completion has begun, and it is still that match's line. */
function matchForToken(db: DB, token: string): number | null {
  const r = db.prepare("SELECT id FROM matches WHERE token = ? AND state IN ('live', 'completed') ORDER BY id DESC LIMIT 1")
    .get(token) as { id: number } | undefined;
  return r?.id ?? null;
}

/** The map's ordinal: by name among the MAP_RESULT rows, else the next one.
 *  Same rule as ordinalForRoundEnd (src/liveView.ts), inlined to keep this
 *  module free of liveView's imports. */
function ordinalOf(db: DB, matchId: number, map: string): number {
  const row = db.prepare('SELECT ordinal FROM match_live_maps WHERE match_id = ? AND map = ?').get(matchId, map) as { ordinal: number } | undefined;
  if (row) return row.ordinal;
  const done = db.prepare('SELECT ordinal FROM match_maps WHERE match_id = ? AND map = ?').get(matchId, map) as { ordinal: number } | undefined;
  if (done) return done.ordinal;
  return (db.prepare('SELECT COUNT(*) AS n FROM match_live_maps WHERE match_id = ?').get(matchId) as { n: number }).n;
}

/** Pure: the alert a SCORE_CHECK line calls for, or null.
 *
 *  Alerts only when l4dscores' pair differs from pug-match's totals. The
 *  engine's campaign pair is known to differ legitimately after sm_setscores
 *  or a tally seed until the l4dscores fix ships (and its team mapping is the
 *  very thing that went wrong in match 1193), so engine-versus-pug alone never
 *  alerts: it is only reported inside an alert l4dscores already caused. */
export function scoreCheckLineFinding(ev: ScoreCheckEvent, matchId: number, label: string): Finding | null {
  if (ev.l4dscores[0] === ev.pug[0] && ev.l4dscores[1] === ev.pug[1]) return null;
  const carry = ev.carry[0] > 0 || ev.carry[1] > 0 ? ` (including ${pair(ev.carry)} carried from game 1)` : '';
  const first = ev.first ? ` (it will send team ${T(ev.first)})` : '';
  const engine = !ev.engine ? " The engine's campaign score could not be read."
    : ev.engineMap === 'pug' ? ` The engine's campaign score says ${pair(ev.engine)}.`
      : ` The engine's campaign scores, not matched to teams, are ${ev.engine[0]} and ${ev.engine[1]}.`;
  return {
    kind: 'l4dscores', ordinal: -1,
    text: `Match ${matchId}, ${label}: the game server's score keepers disagree. After this map pug-match has ${pair(ev.pug)} in total${carry}, but l4dscores has ${pair(ev.l4dscores)}, and l4dscores decides who survives first on the next map${first}.${engine} ${ADVICE}`,
  };
}

/** Pure: the alert a SCORE_SEED line calls for (always one). */
export function scoreSeedFinding(ev: ScoreSeedEvent, matchId: number, label: string): Finding {
  const pugSays = ev.pug ? `say team ${T(ev.pug)} should have gone first` : 'are tied and it did not know the previous order';
  return {
    kind: 'seed_order', ordinal: -1,
    text: `Match ${matchId}, ${label}: l4dscores sent team ${T(ev.l4dscores)} out as survivors first, but pug-match's totals (${pair(ev.totals)}) ${pugSays}. The game followed l4dscores. ${ADVICE}`,
  };
}

/** Store-and-alert for the two lines. Logged either way, so the engine pair
 *  is on record for every map; raised once per match, map and kind. Never
 *  throws. */
export function recordScoreCheckLine(
  db: DB, ev: ScoreCheckEvent | ScoreSeedEvent,
  publish: (e: AdminEvent) => void = publishAdminEvent,
): Finding[] {
  try {
    const matchId = matchForToken(db, ev.token);
    if (matchId === null) return [];
    const ordinal = ordinalOf(db, matchId, ev.map);
    const label = loadScoreCheckInput(db, matchId, { final: false }).label!(ordinal, ev.map);
    if (ev.kind === 'score_check') {
      console.log(`[scoreCheck] match ${matchId} ${ev.map}: pug=${ev.pug} l4dscores=${ev.l4dscores} engine=${ev.engine ?? '?'} (${ev.engineMap}) carry=${ev.carry} first=${ev.first ?? '?'}`);
    } else {
      console.warn(`[scoreCheck] match ${matchId} ${ev.map}: l4dscores sent ${ev.l4dscores} first, pug-match says ${ev.pug ?? 'tie'} (totals ${ev.totals})`);
    }
    const f = ev.kind === 'score_check' ? scoreCheckLineFinding(ev, matchId, label) : scoreSeedFinding(ev, matchId, label);
    return f ? raiseScoreFindings(db, matchId, [{ ...f, ordinal }], publish) : [];
  } catch (err) {
    console.error('[scoreCheck] SCORE line failed (non-fatal):', err);
    return [];
  }
}

// ---------------------------------------------------------------------------
// ROUND_PARTS (pug-match 0.3.51)

type RoundPartsEvent = Extract<LogEvent, { kind: 'round_parts' }>;

/** Store a half's score parts on its match_round_feeds row, then run the
 *  check (the formula needs nothing else, so it can alert at once). Filed
 *  under the map the line names, as ROUND_END is. Never throws. */
export function recordRoundParts(
  db: DB, ev: RoundPartsEvent,
  publish: (e: AdminEvent) => void = publishAdminEvent,
): Finding[] {
  try {
    const r = db.prepare("SELECT id FROM matches WHERE token = ? AND state = 'live'").get(ev.token) as { id: number } | undefined;
    if (!r) return [];
    const ordinal = ordinalOf(db, r.id, ev.map);
    db.prepare(
      `INSERT INTO match_round_feeds (match_id, ordinal, half, parts_map, parts_score, parts_comp, parts_dist, parts_hb, parts_mult, parts_mapmult, parts_mapbits, parts_rule, parts_stock)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (match_id, ordinal, half) DO UPDATE SET
         parts_map = excluded.parts_map, parts_score = excluded.parts_score, parts_comp = excluded.parts_comp,
         parts_dist = excluded.parts_dist, parts_hb = excluded.parts_hb, parts_mult = excluded.parts_mult,
         parts_mapmult = excluded.parts_mapmult, parts_mapbits = excluded.parts_mapbits, parts_rule = excluded.parts_rule,
         parts_stock = excluded.parts_stock`,
    ).run(r.id, ordinal, ev.half, ev.map, ev.score, ev.comp, ev.dist, ev.hb, ev.mult, ev.mapMult, ev.mapBits, ev.rule, ev.stock ?? null);
    return runScoreCheck(db, r.id, { final: false }, publish);
  } catch (err) {
    console.error('[scoreCheck] ROUND_PARTS failed (non-fatal):', err);
    return [];
  }
}

// ---------------------------------------------------------------------------
// Health-run real mode (pug-match 0.3.53)

type ScoreNoteEvent = Extract<LogEvent, { kind: 'score_note' }>;

/** Pure: the staff alert for a SCORE_NOTE line. */
export function scoreNoteFinding(ev: ScoreNoteEvent, matchId: number, label: string): Finding {
  const what = ev.note === 'board_lost'
    ? `l4dscores lost its hold on the engine score: the engine had ${ev.engine ?? '?'}, the health-run total was ${ev.hr2 ?? '?'}, and pug-match recorded the health-run total.`
    : ev.note === 'hr2_missing'
      ? `the map ran under health-run scoring but l4dscores held no health-run half, so pug-match recorded the engine's ${ev.engine ?? '?'}.`
      : `pug-match flagged the half's score (${ev.note}).`;
  return {
    kind: 'score_note', ordinal: -1, half: ev.half,
    text: `Match ${matchId}, ${label}, half ${ev.half}: ${what} Check the demo and the l4dscores log.`,
  };
}

/** Raise a SCORE_NOTE once per match, map and half. Never throws. */
export function recordScoreNote(
  db: DB, ev: ScoreNoteEvent,
  publish: (e: AdminEvent) => void = publishAdminEvent,
): Finding[] {
  // A half that never went live scores 0 and l4dscores holds no half for it:
  // a zero engine score with no hr2 half is no fault, so no alert.
  if (ev.note === 'hr2_missing' && ev.engine === 0) return [];
  try {
    const matchId = matchForToken(db, ev.token);
    if (matchId === null) return [];
    const ordinal = ordinalOf(db, matchId, ev.map);
    const label = loadScoreCheckInput(db, matchId, { final: false }).label!(ordinal, ev.map);
    console.warn(`[scoreCheck] match ${matchId} ${ev.map} half ${ev.half}: SCORE_NOTE ${ev.note} engine=${ev.engine ?? '?'} hr2=${ev.hr2 ?? '?'}`);
    return raiseScoreFindings(db, matchId, [{ ...scoreNoteFinding(ev, matchId, label), ordinal }], publish);
  } catch (err) {
    console.error('[scoreCheck] SCORE_NOTE failed (non-fatal):', err);
    return [];
  }
}

/** Pure: the alert when what the server reports it scored by is not what the
 *  match was created for, or is a mix. Null when they agree. */
export function scoringSeenFinding(matchId: number, rule: string, seen: string): Finding | null {
  if (seen === rule) return null;
  const name = (r: string) => (r === 'hr2' ? 'health-run scoring' : r === 'std' ? 'the stock scoring' : r);
  const text = seen === 'mixed'
    ? `Match ${matchId}: the server scored some maps with health-run scoring and some with the stock scoring, but the match was set up for ${name(rule)}. Its scores are left out of score averages and records on both scales.`
    : `Match ${matchId}: the match was set up for ${name(rule)}, but the server reports it was scored with ${name(seen)}. Its scores are left out of score averages and records on both scales. Check l4d_score_mode and the l4dscores version on that server.`;
  return { kind: 'scoring_seen', ordinal: -1, text };
}

/** Store the server's report of the rule it scored by, from the verified
 *  dump's END scoring= only (the UDP MATCH_END may be forged), overwriting:
 *  a dump without the field stores NULL. Alert once when it is not the match's
 *  rule. Never throws: a report, never part of the result. */
export function recordScoringSeen(
  db: DB, matchId: number, seen: string | null | undefined,
  publish: (e: AdminEvent) => void = publishAdminEvent,
): Finding[] {
  try {
    db.prepare('UPDATE matches SET scoring_seen = ? WHERE id = ?').run(seen ?? null, matchId);
    if (!seen) return [];
    const row = db.prepare('SELECT scoring_rule FROM matches WHERE id = ?').get(matchId) as { scoring_rule: string } | undefined;
    if (!row) return [];
    const f = scoringSeenFinding(matchId, row.scoring_rule, seen);
    return f ? raiseScoreFindings(db, matchId, [f], publish) : [];
  } catch (err) {
    console.error(`[scoreCheck] match ${matchId}: storing scoring_seen failed (non-fatal):`, err);
    return [];
  }
}
