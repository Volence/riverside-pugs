// Admin report for health-run scoring in shadow mode: each match's alt score
// beside its real one, and per-map walking (to tune walk multipliers under
// hr1, by map length under hr2). Read only; nothing here writes a table.
import { completedPug } from './matchKinds.js';
import type { DB } from './db.js';
import {
  ALT_RULE, compareMatch, recalcHr2FromHr1, halfParts, halfPartsHr2, halfMaximaHr2, HR1, HR2, HR2_RULE,
  HR_CONFIG_DEFAULT, hrConfigOf, hrConfigToken, parseHrConfig, walkPoolHr2, type AltRaw, type HrConfig,
} from './altScore.js';
import { altMapLength } from './altMapLengths.js';
import { parseAltCurve } from './logParse.js';

export interface AltReportHalf {
  ordinal: number;
  half: number;
  map: string;
  survTeam: 'a' | 'b';
  real: number | null;
  walk: number;
  tank: number;
  door: number;
  total: number;
  tankPct: number | null;
  tankBy: string | null;
  survivorsIn: number;
  /** A stored walk, tank or door differs by more than 1 from the same part
   *  recomputed from the half's raw components and multipliers. */
  mismatch: boolean;
  /** Team health % at 0, 5, .., 100% of the map covered (21 entries, -1 for a
   *  point not reached); null for a half recorded without the health curve. */
  curve: number[] | null;
  /** The covered figure (0..100) where the half's first tank window opened and
   *  where the paying (or last) one closed; -1 none, null not recorded. */
  tankOpen: number | null;
  tankClose: number | null;
}

export interface AltReportMatch {
  id: number;
  endedAt: string | null;
  campaign: string;
  realA: number;
  realB: number;
  realWinner: string | null;
  altA: number;
  altB: number;
  altWinner: string;
  complete: boolean;
  differs: boolean | null;
  counted: boolean;
  halves: AltReportHalf[];
}

export interface AltReport {
  /** Shares are 0..1, over complete counted matches. */
  summary: {
    matchesWithData: number; complete: number; differentWinner: number; share: { walk: number; tank: number; door: number };
    /** Halves with data, over every match, whose stored parts do not match their own breakdown. */
    mismatchedHalves: number;
  };
  maps: { map: string; halves: number; avgWalkRaw: number; suggestedWalkMult: number | null }[];
  matches: AltReportMatch[];
}

/** A map needs this many halves before its walk multiplier is suggested. */
const SUGGEST_MIN_HALVES = 100;

interface AltRow extends AltRaw {
  matchId: number;
  rule: string;
  /** The match's ended_at, for a map whose length changed over time. */
  endedAt: string | null;
  ordinal: number;
  half: number;
  survTeam: 'a' | 'b';
  walk: number;
  tank: number;
  door: number;
  walkMult: number;
  doorMult: number;
  tankPct: number | null;
  tankBy: string | null;
  tanks: number;
  survivorsIn: number;
  map: string;
  real: number | null;
  curve: string | null;
  tankOpen: number | null;
  tankClose: number | null;
  /** hr2's fields; NULL on hr1 rows. */
  mapLen: number | null;
  walkPool: number | null;
  tankDmg: number | null;
  tankDmgPts: number | null;
  /** pug-match 0.3.54: the horde ground inside mapLen (hold=), the normalized
   *  rule numbers (cfg=) and 1 when a cfg= failed validation; NULL before. */
  holdUnits: number | null;
  cfg: string | null;
  cfgBad: number | null;
  holdBad: number | null;
  /** The half's stock score from ROUND_PARTS stock= (pug-match 0.3.53), sent
   *  only for a half the server scored under health-run scoring; else null. */
  stock: number | null;
}

interface MatchRow {
  id: number;
  state: string;
  kind: string;
  voidedAt: string | null;
  campaign: string;
  endedAt: string | null;
  realA: number;
  realB: number;
  realWinner: 'a' | 'b' | 'draw' | null;
  forfeitTeam: 'a' | 'b' | null;
  realHalves: number;
  /** matches.scoring_rule / scoring_seen (health-run scoring real mode). */
  scoringRule: string;
  scoringSeen: string | null;
}

/** Played under health-run scoring end to end: the real score IS the hr2
 *  total, and the stock score is the other one (healthRunScored). */
const playedHealthRun = (m: Pick<MatchRow, 'scoringRule' | 'scoringSeen'>) =>
  m.scoringRule === 'hr2' && (m.scoringSeen === null || m.scoringSeen === 'hr2');

/**
 * Every match with hr1 rows, newest first (`limit` matches, default 100).
 * Summary and maps cover every match with data, not only the listed ones;
 * the counted fields and maps use counted matches only.
 * Totals shown are the stored walk/tank/door the server reported; the raw
 * components are used for the per-map walking at multiplier 1 and to check
 * the stored parts against their own breakdown (`mismatch`).
 */
export function buildAltReport(db: DB, opts: { limit?: number } = {}): AltReport {
  const limit = opts.limit ?? 100;
  const { rows, matchRows, byMatch } = loadRule(db, ALT_RULE);

  let complete = 0;
  let differentWinner = 0;
  const parts = { walk: 0, tank: 0, door: 0 };
  const countedHalves: AltRow[] = [];
  const matches: AltReportMatch[] = [];
  for (const m of matchRows) {
    const halves = byMatch.get(m.id) ?? [];
    let altA = 0;
    let altB = 0;
    for (const h of halves) {
      const total = h.walk + h.tank + h.door;
      if (h.survTeam === 'a') altA += total;
      else altB += total;
    }
    const altWinner = altA > altB ? 'a' : altB > altA ? 'b' : 'draw';
    // compareMatch decides completeness; the winner comes from the stored totals.
    const isComplete = compareMatch(
      halves.map((h) => ({ ordinal: h.ordinal, half: h.half, survTeam: h.survTeam, raw: rawOf(h), walkMult: h.walkMult, doorMult: h.doorMult })),
      m.realHalves, m.realWinner, HR1,
    ).complete;
    const differs = isComplete && m.realWinner !== null ? altWinner !== m.realWinner : null;
    const counted = m.state === 'completed' && m.voidedAt === null && m.kind === 'pug' && isComplete;
    if (counted) {
      complete++;
      if (differs) differentWinner++;
      for (const h of halves) {
        parts.walk += h.walk;
        parts.tank += h.tank;
        parts.door += h.door;
      }
      countedHalves.push(...halves);
    }
    if (matches.length < limit) {
      matches.push({
        id: m.id, endedAt: m.endedAt, campaign: m.campaign, realA: m.realA, realB: m.realB, realWinner: m.realWinner,
        altA, altB, altWinner, complete: isComplete, differs, counted,
        halves: halves.map((h) => ({
          ordinal: h.ordinal, half: h.half, map: h.map, survTeam: h.survTeam, real: h.real,
          walk: h.walk, tank: h.tank, door: h.door, total: h.walk + h.tank + h.door,
          tankPct: h.tankPct, tankBy: h.tankBy, survivorsIn: h.survivorsIn, mismatch: isMismatch(h),
          // Read back through the parser that admitted it, so a hand-edited row cannot reach the page malformed.
          curve: h.curve === null ? null : parseAltCurve(h.curve), tankOpen: h.tankOpen, tankClose: h.tankClose,
        })),
      });
    }
  }
  const sum = parts.walk + parts.tank + parts.door;
  const share = sum > 0 ? { walk: parts.walk / sum, tank: parts.tank / sum, door: parts.door / sum } : { walk: 0, tank: 0, door: 0 };

  return {
    summary: { matchesWithData: matchRows.length, complete, differentWinner, share, mismatchedHalves: rows.filter(isMismatch).length },
    maps: mapWalking(countedHalves),
    matches,
  };
}

// A completed match keeps its maps in match_maps; a live one in
// match_live_maps (deleted at archive). Both are keyed by the round ordinal.
// The match_live_maps lookup assumes one map row per ordinal.
const ALT_ROW_SELECT = `SELECT a.match_id AS matchId, a.ordinal, a.half, a.rule, a.surv_team AS survTeam, a.walk, a.tank, a.door,
            a.walk_mult AS walkMult, a.door_mult AS doorMult,
            a.ws, a.wt, a.wr, a.ts, a.tt, a.tr, a.ds, a.dt, a.dr,
            a.tank_pct AS tankPct, a.tank_by AS tankBy, a.tanks, a.survivors_in AS survivorsIn,
            a.curve, a.tank_open AS tankOpen, a.tank_close AS tankClose,
            a.map_len AS mapLen, a.walk_pool AS walkPool, a.tank_dmg AS tankDmg, a.tank_dmg_pts AS tankDmgPts,
            a.hold_units AS holdUnits, a.cfg, a.cfg_bad AS cfgBad, a.hold_bad AS holdBad,
            COALESCE(
              (SELECT mm.map FROM match_maps mm WHERE mm.match_id = a.match_id AND mm.ordinal = a.ordinal),
              (SELECT ml.map FROM match_live_maps ml WHERE ml.match_id = a.match_id AND ml.ordinal = a.ordinal LIMIT 1),
              '') AS map,
            r.score AS real,
            (SELECT f.parts_stock FROM match_round_feeds f WHERE f.match_id = a.match_id AND f.ordinal = a.ordinal AND f.half = a.half) AS stock,
            (SELECT me.ended_at FROM matches me WHERE me.id = a.match_id) AS endedAt
     FROM match_round_alt a
     LEFT JOIN match_rounds r ON r.match_id = a.match_id AND r.ordinal = a.ordinal AND r.half = a.half`;

const MATCH_ROW_SELECT = `SELECT m.id, m.state, m.kind, m.voided_at AS voidedAt, m.campaign, m.ended_at AS endedAt,
            m.team_a_score AS realA, m.team_b_score AS realB, m.winner AS realWinner, m.forfeit_team AS forfeitTeam,
            (SELECT COUNT(*) FROM match_rounds r WHERE r.match_id = m.id) AS realHalves,
            m.scoring_rule AS scoringRule, m.scoring_seen AS scoringSeen
     FROM matches m`;

/** Every row of one rule, for the admin report (a whole-table read). */
function rowsOfRule(db: DB, rule: string): AltRow[] {
  return db.prepare(`${ALT_ROW_SELECT} WHERE a.rule = ? ORDER BY a.match_id, a.ordinal, a.half`).all(rule) as AltRow[];
}

/** Every row of one rule and every match that has one, newest first. */
function loadRule(db: DB, rule: string): { rows: AltRow[]; matchRows: MatchRow[]; byMatch: Map<number, AltRow[]> } {
  const rows = rowsOfRule(db, rule);
  return { rows, matchRows: matchRowsFor(db, [rule]), byMatch: groupByMatch(rows) };
}

function groupByMatch<R extends { matchId: number }>(rows: R[]): Map<number, R[]> {
  const byMatch = new Map<number, R[]>();
  for (const r of rows) {
    const list = byMatch.get(r.matchId);
    if (list) list.push(r);
    else byMatch.set(r.matchId, [r]);
  }
  return byMatch;
}

/** Every match with a row under any of `rules`, newest first, with its real result. */
function matchRowsFor(db: DB, rules: string[]): MatchRow[] {
  // Newest first is by match id, because ids grow over time.
  return db.prepare(
    `${MATCH_ROW_SELECT}
     WHERE m.id IN (SELECT match_id FROM match_round_alt WHERE rule IN (${rules.map(() => '?').join(', ')}))
     ORDER BY m.id DESC`,
  ).all(...rules) as MatchRow[];
}

/** The public paths read by match id only, so every lookup below is a
 *  primary key search and costs the same however many matches exist. */
const placeholders = (n: number) => Array(n).fill('?').join(', ');

function matchRowsByIds(db: DB, ids: number[]): MatchRow[] {
  if (ids.length === 0) return [];
  return db.prepare(`${MATCH_ROW_SELECT} WHERE m.id IN (${placeholders(ids.length)}) ORDER BY m.id DESC`).all(...ids) as MatchRow[];
}

/** hr1 and hr2 rows of these matches. */
function altRowsByIds(db: DB, ids: number[]): AltRow[] {
  if (ids.length === 0) return [];
  return db.prepare(`${ALT_ROW_SELECT} WHERE a.match_id IN (${placeholders(ids.length)}) ORDER BY a.match_id, a.ordinal, a.half`)
    .all(...ids) as AltRow[];
}

function rawOf(h: AltRow): AltRaw {
  return { ws: h.ws, wt: h.wt, wr: h.wr, ts: h.ts, tt: h.tt, tr: h.tr, ds: h.ds, dt: h.dt, dr: h.dr };
}

/** The stored parts are the plugin's own arithmetic on the stored raw
 *  components; a difference of more than 1 (beyond rounding) is a bug there. */
function isMismatch(h: AltRow): boolean {
  const p = halfParts(rawOf(h), h.walkMult, h.doorMult, HR1);
  return Math.abs(h.walk - p.walk) > 1 || Math.abs(h.tank - p.tank) > 1 || Math.abs(h.door - p.door) > 1;
}

/** Mean walking per half at walk multiplier 1, per named map, and the
 *  multiplier that would bring the map to the overall mean (to 0.05), or
 *  null below SUGGEST_MIN_HALVES halves or with no walking at all.
 *  Fed only halves of counted matches, so the fit is from ranked play. */
function mapWalking(rows: AltRow[]): AltReport['maps'] {
  const perMap = new Map<string, { halves: number; walk: number }>();
  let allHalves = 0;
  let allWalk = 0;
  for (const h of rows) {
    if (!h.map) continue;
    const walk = halfParts(rawOf(h), 1, h.doorMult, HR1).walk;
    const m = perMap.get(h.map) ?? { halves: 0, walk: 0 };
    m.halves++;
    m.walk += walk;
    perMap.set(h.map, m);
    allHalves++;
    allWalk += walk;
  }
  const overall = allHalves > 0 ? allWalk / allHalves : 0;
  return [...perMap.entries()]
    .map(([map, m]) => {
      const avgWalkRaw = m.walk / m.halves;
      const suggestedWalkMult = m.halves >= SUGGEST_MIN_HALVES && avgWalkRaw > 0
        ? Number((Math.round(overall / avgWalkRaw / 0.05) * 0.05).toFixed(2))
        : null;
      return { map, halves: m.halves, avgWalkRaw, suggestedWalkMult };
    })
    .sort((x, y) => y.halves - x.halves || x.map.localeCompare(y.map));
}

// ---------- rule hr2 ----------

export interface AltReportHalfHr2 {
  ordinal: number;
  half: number;
  map: string;
  survTeam: 'a' | 'b';
  real: number | null;
  /** false: a stored hr2 row. true: recalculated from the hr1 row of the same
   *  half (recalcHr2FromHr1; the tank damage part comes from damage stats).
   *  null: an hr1 row on a map with no known length, which cannot be
   *  recalculated; its hr2 parts are null and the match is incomplete. */
  recalculated: boolean | null;
  /** The hr2 parts; tank includes the damage points. */
  walk: number | null;
  tank: number | null;
  door: number | null;
  total: number | null;
  /** The tank split: points for damage (0..100) and for team health (tank
   *  minus the damage points); both null when not known. */
  tankDmgPts: number | null;
  tankHealthPts: number | null;
  /** Share of the tanks' health removed, 0..1; null when not known. */
  damageShare: number | null;
  /** Map length (0: the game gave none) and walking pool; null when not known.
   *  A recalculated half takes the length from src/altMapLengths.ts. */
  mapLen: number | null;
  walkPool: number | null;
  /** The same half under hr1: recomputed from a stored hr2 row's raw
   *  components and hr1 multipliers, or the stored hr1 row's own total. */
  hr1Total: number;
  tankPct: number | null;
  tankBy: string | null;
  survivorsIn: number;
  /** Stored hr2 rows only: a stored part differs by more than 1 from
   *  halfPartsHr2, the stored walking pool does not match the map length, or
   *  the map's two halves carry different lengths. A part whose input was not
   *  sent is not checked. Always false for a recalculated half. */
  mismatch: boolean;
  /** Stored hr2 rows only: the length the server sent differs from the site
   *  table's (src/altMapLengthTable.ts) by more than 3%: the map changed
   *  (usually stripper blockers) and the table wants refreshing for
   *  recalculation. False for a map not in the table. */
  lengthDiffers: boolean;
  curve: number[] | null;
  tankOpen: number | null;
  tankClose: number | null;
  /** The half's stock score, sent only for a half scored under health-run
   *  scoring (ROUND_PARTS stock=); null otherwise. */
  stock: number | null;
  /** Hold finales (pug-match 0.3.54): the horde ground in units inside
   *  mapLen (so the map's own length is mapLen - holdUnits), 0 off a hold
   *  finale; null when not sent. */
  holdUnits: number | null;
  /** The rule numbers the half was scored with, as the normalized cfg=
   *  token; null when the server sent none (or a malformed one), and the
   *  half is then read with the built-in defaults. A recalculated half is
   *  always null (the defaults). */
  cfg: string | null;
  /** A cfg= was sent but failed validation. */
  cfgBad: boolean;
  /** The half sent a valid cfg= other than the site's rules (siteHrRules):
   *  a server set up differently, perhaps by mistake. */
  cfgOffSite: boolean;
  /** A hold= was sent but was not valid (negative, malformed, or not below
   *  len=), so the half is read as not a hold finale. */
  holdBad: boolean;
}

export interface AltReportMatchHr2 {
  id: number;
  endedAt: string | null;
  campaign: string;
  realA: number;
  realB: number;
  realWinner: string | null;
  /** hr2 totals (stored or recalculated parts) and winner. */
  altA: number;
  altB: number;
  altWinner: string;
  /** hr1 totals over the same halves, and winner. */
  hr1A: number;
  hr1B: number;
  hr1Winner: string;
  /** Some half is recalculated from hr1 data (or could not be). */
  recalculated: boolean;
  complete: boolean;
  /** hr2's winner against the real one; null when incomplete or undecided. */
  differs: boolean | null;
  /** hr1's winner against hr2's; null when incomplete. */
  rulesDiffer: boolean | null;
  counted: boolean;
  /** The rule the match was set up for, and what its server reported (null:
   *  nothing reported). 'hr2' with a matching report: the real score IS the
   *  hr2 total, and `other*` is the stock score. */
  scoringRule: string;
  scoringSeen: string | null;
  /** The scoring that did NOT decide the match: the hr2 totals for a stock
   *  match, the stock totals (ROUND_PARTS stock=) for a health-run one. Null
   *  when not every half has it. */
  otherA: number | null;
  otherB: number | null;
  otherWinner: string | null;
  /** scoringRule 'hr2' and the server agreed (or said nothing). */
  healthRun: boolean;
  /** A completed match whose server-computed halves do not all carry the
   *  same rule numbers (a half without cfg= counts as its own value). */
  cfgMixed: boolean;
  /** Some server-computed half carries rule numbers other than the site's
   *  rules (siteHrRules). */
  cfgOffSite: boolean;
  halves: AltReportHalfHr2[];
}

export interface AltMapRowHr2 {
  map: string;
  halves: number;
  /** How many of those halves are recalculated from hr1 rows. */
  recalculatedHalves: number;
  /** The servers' latest reported length for the map (latestReportedLengths),
   *  else the length most of its halves carry (stored, or from the table for a
   *  recalculated half); null when none is known. Always the map's own
   *  length: on a hold finale the horde ground is holdUnits. */
  mapLen: number | null;
  /** Hold finales: the horde ground of the newest half that sent one; null
   *  when none did (and 0 off a hold finale). */
  holdUnits: number | null;
  /** The walking pool for that length plus the horde ground, under the
   *  site's rules (siteHrRules); null with no length. */
  walkPool: number | null;
  avgWalk: number;
  avgTotal: number;
  /** Share of halves (0..1) with at least one survivor in the saferoom. */
  makeRate: number;
}

export interface AltSummaryCounts {
  matchesWithData: number;
  complete: number;
  differentWinner: number;
  rulesDiffer: number;
  share: { walk: number; tank: number; door: number };
}

export interface AltReportHr2 {
  rule: 'hr2';
  /** Matches whose every half is a stored hr2 row. Counts and shares are over
   *  complete counted matches, except matchesWithData and mismatchedHalves
   *  (every match). `recalculated` is the same counts over matches with any
   *  recalculated half, kept apart so the two are never mixed into one number. */
  summary: AltSummaryCounts & {
    mismatchedHalves: number;
    /** Server-computed halves whose sent length is more than 3% off the site table. */
    lengthDiffersHalves: number;
    /** pug-match 0.3.54 rule numbers: completed matches whose halves differ
     *  (cfgMixed), matches with a set other than the site's rules
     *  (cfgOffSite), halves whose cfg= failed validation, and halves whose
     *  hold= failed validation. */
    cfgMixedMatches: number;
    cfgOffSiteMatches: number;
    cfgBadHalves: number;
    holdBadHalves: number;
    recalculated: AltSummaryCounts;
    /** Matches played under health-run scoring (the real score is the hr2
     *  total). They are left out of the counts above, whose "different
     *  winner" compares hr2 with a stock real score; here differentWinner
     *  is the stock score picking another winner. A match whose server
     *  reported another rule than it was set up for is in neither. */
    healthRun: { matches: number; complete: number; differentWinner: number };
  };
  /** Counted halves, stored and recalculated, per map. */
  maps: AltMapRowHr2[];
  matches: AltReportMatchHr2[];
}

/** The plugin prints the walking pool to 2 decimals and the length to 1; a
 *  stored pool further than this from the length's is a real disagreement. */
const WALK_POOL_SLACK = 0.02;

type Hr2Half = AltReportHalfHr2 & { row: AltRow; rules: HrConfig };

/** The rule numbers a stored row was scored with: its cfg when valid, else
 *  the built-in defaults (an older server, or a malformed cfg=). */
export function rulesOfRow(r: { cfg: string | null }): HrConfig {
  return parseHrConfig(r.cfg) ?? HR2;
}

/** A row's map length without the horde ground (the map's own); null when
 *  the row has no valid length. */
export function ownLength(r: { mapLen: number | null; holdUnits: number | null }): number | null {
  if (r.mapLen === null || !(r.mapLen > 0)) return null;
  return r.mapLen - (r.holdUnits !== null && r.holdUnits > 0 ? r.holdUnits : 0);
}

/** Each match's halves under hr2 from its rows: a stored hr2 row where there
 *  is one (it always wins), else one recalculated from the hr1 row of the
 *  same half. `dmg` is the survivors' tank damage per `match:ordinal:half`;
 *  a half with no entry has no tank_damage rows at all. In play order. */
function hr2HalvesFrom(real: AltRow[], old: AltRow[], dmg: Map<string, number>, siteToken: string): Map<number, Hr2Half[]> {
  const key = (r: { matchId: number; ordinal: number; half: number }) => `${r.matchId}:${r.ordinal}:${r.half}`;
  const lenSplit = splitLengths(real);
  const out = new Map<number, Hr2Half[]>();
  const add = (h: Hr2Half) => {
    const list = out.get(h.row.matchId);
    if (list) list.push(h);
    else out.set(h.row.matchId, [h]);
  };
  const have = new Set<string>();
  for (const r of real) {
    have.add(key(r));
    const rules = rulesOfRow(r);
    const cfg = parseHrConfig(r.cfg) === null ? null : r.cfg;
    add({
      ...halfBase(r), row: r, rules, cfg, cfgBad: r.cfgBad === 1, cfgOffSite: cfg !== null && cfg !== siteToken,
      holdBad: r.holdBad === 1, holdUnits: r.holdUnits, recalculated: false,
      walk: r.walk, tank: r.tank, door: r.door, total: r.walk + r.tank + r.door,
      tankDmgPts: r.tankDmgPts, tankHealthPts: r.tankDmgPts === null ? null : r.tank - r.tankDmgPts,
      damageShare: r.tankDmg, mapLen: r.mapLen, walkPool: r.walkPool,
      hr1Total: halfParts(rawOf(r), r.walkMult, r.doorMult, HR1).total, mismatch: isMismatchHr2(r, lenSplit, rules),
      lengthDiffers: lengthDiffers(r),
    });
  }
  for (const r of old) {
    if (have.has(key(r))) continue;
    const mapLen = r.map ? altMapLength(r.map, r.endedAt) : null;
    // No tank_damage rows at all is a lost ROUND_STAT datagram (the stat is never filled from the dump),
    // so null: unknown, never 0.
    const e = recalcHr2FromHr1(rawOf(r), mapLen, r.tank, r.tanks, dmg.get(key(r)) ?? null);
    add({
      ...halfBase(r), row: r, rules: HR2, cfg: null, cfgBad: false, cfgOffSite: false, holdBad: false, holdUnits: null,
      recalculated: e === null ? null : true,
      walk: e?.walk ?? null, tank: e?.tank ?? null, door: e?.door ?? null, total: e?.total ?? null,
      tankDmgPts: e?.tankDmg ?? null, tankHealthPts: e?.tankHealth ?? null, damageShare: e?.damageShare ?? null,
      mapLen, walkPool: e?.walkPool ?? null, hr1Total: r.walk + r.tank + r.door, mismatch: false, lengthDiffers: false,
    });
  }
  for (const list of out.values()) list.sort((x, y) => x.ordinal - y.ordinal || x.half - y.half);
  return out;
}

/** Every match's hr2 halves, for the admin report (whole-table reads). */
function hr2HalvesAll(db: DB): { halves: Map<number, Hr2Half[]>; matchRows: MatchRow[] } {
  const halves = hr2HalvesFrom(rowsOfRule(db, HR2_RULE), rowsOfRule(db, ALT_RULE), tankDamageAll(db), hrConfigToken(siteHrRules(db)));
  return { halves, matchRows: matchRowsFor(db, [HR2_RULE, ALT_RULE]) };
}

/** The same for a few matches, by id: primary key searches only. */
function hr2HalvesByIds(db: DB, ids: number[]): Map<number, Hr2Half[]> {
  const rows = altRowsByIds(db, ids);
  return hr2HalvesFrom(rows.filter((r) => r.rule === HR2_RULE), rows.filter((r) => r.rule === ALT_RULE), tankDamageByIds(db, ids),
    hrConfigToken(siteHrRules(db)));
}

function halfBase(r: AltRow) {
  return {
    ordinal: r.ordinal, half: r.half, map: r.map, survTeam: r.survTeam, real: r.real,
    tankPct: r.tankPct, tankBy: r.tankBy, survivorsIn: r.survivorsIn, stock: r.stock,
    // Read back through the parser that admitted it, so a hand-edited row cannot reach the page malformed.
    curve: r.curve === null ? null : parseAltCurve(r.curve), tankOpen: r.tankOpen, tankClose: r.tankClose,
  };
}

type DamageRow = { matchId: number; ordinal: number; half: number; dmg: number };
const damageMap = (rows: DamageRow[]) => new Map(rows.map((r) => [`${r.matchId}:${r.ordinal}:${r.half}`, r.dmg]));

/** The survivors' tank damage per half (`match:ordinal:half`), summed over
 *  players, for every match that has hr1 rows to recalculate. */
function tankDamageAll(db: DB): Map<string, number> {
  return damageMap(db.prepare(
    `SELECT match_id AS matchId, ordinal, half, SUM(value) AS dmg FROM match_round_stats
     WHERE stat = 'tank_damage' AND match_id IN (SELECT match_id FROM match_round_alt WHERE rule = ?)
     GROUP BY match_id, ordinal, half`,
  ).all(ALT_RULE) as DamageRow[]);
}

function tankDamageByIds(db: DB, ids: number[]): Map<string, number> {
  if (ids.length === 0) return new Map();
  return damageMap(db.prepare(
    `SELECT match_id AS matchId, ordinal, half, SUM(value) AS dmg FROM match_round_stats
     WHERE match_id IN (${placeholders(ids.length)}) AND stat = 'tank_damage'
     GROUP BY match_id, ordinal, half`,
  ).all(...ids) as DamageRow[]);
}

/** One match's hr2 totals, hr1 totals, completeness and comparisons. A half
 *  that could not be recalculated adds nothing and leaves the match incomplete. */
function scoreMatchHr2(m: MatchRow, halves: Hr2Half[]) {
  let altA = 0;
  let altB = 0;
  let hr1A = 0;
  let hr1B = 0;
  let scored = 0;
  for (const h of halves) {
    if (h.total !== null) scored++;
    if (h.survTeam === 'a') { altA += h.total ?? 0; hr1A += h.hr1Total; } else { altB += h.total ?? 0; hr1B += h.hr1Total; }
  }
  const winnerOf = (a: number, b: number) => (a > b ? 'a' : b > a ? 'b' : 'draw');
  const altWinner = winnerOf(altA, altB);
  const hr1Winner = winnerOf(hr1A, hr1B);
  const complete = scored === halves.length && halves.length === m.realHalves && m.realHalves > 0;
  const rulesDiffer = complete ? altWinner !== hr1Winner : null;
  const recalculated = halves.some((h) => h.recalculated !== false);
  const counted = m.state === 'completed' && m.voidedAt === null && m.kind === 'pug' && complete;
  // The other scoring: hr2 for a stock match; for a match played under
  // health-run scoring, the stock score each half reported (all or nothing).
  const healthRun = playedHealthRun(m);
  let otherA: number | null = altA;
  let otherB: number | null = altB;
  let otherWinner: string | null = altWinner;
  if (healthRun) {
    const whole = halves.length === m.realHalves && m.realHalves > 0 && halves.every((h) => h.stock !== null);
    otherA = whole ? halves.filter((h) => h.survTeam === 'a').reduce((n, h) => n + h.stock!, 0) : null;
    otherB = whole ? halves.filter((h) => h.survTeam === 'b').reduce((n, h) => n + h.stock!, 0) : null;
    otherWinner = otherA === null || otherB === null ? null : winnerOf(otherA, otherB);
  }
  // Would the other scoring have picked another winner.
  const differs = healthRun
    ? (otherWinner !== null && m.realWinner !== null ? otherWinner !== m.realWinner : null)
    : (complete && m.realWinner !== null ? altWinner !== m.realWinner : null);
  // The rule numbers (pug-match 0.3.54), over the server-computed halves only:
  // a recalculated half is always the defaults and says nothing about a server.
  const stored = halves.filter((h) => h.recalculated === false);
  const cfgMixed = m.state === 'completed' && new Set(stored.map((h) => h.cfg ?? '')).size > 1;
  const cfgOffSite = stored.some((h) => h.cfgOffSite);
  return {
    altA, altB, altWinner, hr1A, hr1B, hr1Winner, complete, differs, rulesDiffer, recalculated, counted,
    healthRun, scoringRule: m.scoringRule, scoringSeen: m.scoringSeen, otherA, otherB, otherWinner,
    cfgMixed, cfgOffSite,
  };
}

/**
 * The same report over rule hr2: stored hr2 rows, and for halves recorded
 * under hr1 one recalculated from the recorded data (flagged `recalculated`). Totals shown are the stored
 * (or recalculated) parts; the raw components are used for the hr1 comparison
 * and the mismatch check. Summary and maps cover every match with data; the
 * counted fields and maps use counted matches only. No walk multiplier is
 * suggested: hr2 has none.
 */
export function buildAltReportHr2(db: DB, opts: { limit?: number } = {}): AltReportHr2 {
  const limit = opts.limit ?? 100;
  const { halves: byMatch, matchRows } = hr2HalvesAll(db);
  const zero = (): AltSummaryCounts & { parts: { walk: number; tank: number; door: number } } => ({
    matchesWithData: 0, complete: 0, differentWinner: 0, rulesDiffer: 0, share: { walk: 0, tank: 0, door: 0 },
    parts: { walk: 0, tank: 0, door: 0 },
  });
  const realSum = zero();
  const recalcSum = zero();
  let mismatchedHalves = 0;
  let lengthDiffersHalves = 0;
  let cfgMixedMatches = 0;
  let cfgOffSiteMatches = 0;
  let cfgBadHalves = 0;
  let holdBadHalves = 0;
  const healthRun = { matches: 0, complete: 0, differentWinner: 0 };
  const countedHalves: Hr2Half[] = [];
  const matches: AltReportMatchHr2[] = [];
  for (const m of matchRows) {
    const halves = byMatch.get(m.id) ?? [];
    const s = scoreMatchHr2(m, halves);
    const sum = s.recalculated ? recalcSum : realSum;
    // The counts compare hr2 with a stock real score: only stock matches.
    const stockScale = m.scoringRule === 'std' && (m.scoringSeen === null || m.scoringSeen === 'std');
    if (stockScale) sum.matchesWithData++;
    if (s.healthRun) {
      healthRun.matches++;
      if (s.counted && s.otherWinner !== null) {
        healthRun.complete++;
        if (s.differs) healthRun.differentWinner++;
      }
    }
    mismatchedHalves += halves.filter((h) => h.mismatch).length;
    lengthDiffersHalves += halves.filter((h) => h.lengthDiffers).length;
    if (s.cfgMixed) cfgMixedMatches++;
    if (s.cfgOffSite) cfgOffSiteMatches++;
    cfgBadHalves += halves.filter((h) => h.cfgBad).length;
    holdBadHalves += halves.filter((h) => h.holdBad).length;
    if (s.counted) {
      if (stockScale) {
        sum.complete++;
        if (s.differs) sum.differentWinner++;
        if (s.rulesDiffer) sum.rulesDiffer++;
      }
      for (const h of halves) {
        sum.parts.walk += h.walk ?? 0;
        sum.parts.tank += h.tank ?? 0;
        sum.parts.door += h.door ?? 0;
      }
      countedHalves.push(...halves);
    }
    if (matches.length < limit) {
      matches.push({
        id: m.id, endedAt: m.endedAt, campaign: m.campaign, realA: m.realA, realB: m.realB, realWinner: m.realWinner,
        ...s, halves: halves.map(({ row: _row, rules: _rules, ...h }) => h),
      });
    }
  }
  const finish = ({ parts, ...c }: ReturnType<typeof zero>): AltSummaryCounts => {
    const total = parts.walk + parts.tank + parts.door;
    return { ...c, share: total > 0 ? { walk: parts.walk / total, tank: parts.tank / total, door: parts.door / total } : c.share };
  };
  return {
    rule: 'hr2',
    summary: {
      ...finish(realSum), mismatchedHalves, lengthDiffersHalves, cfgMixedMatches, cfgOffSiteMatches, cfgBadHalves, holdBadHalves,
      recalculated: finish(recalcSum), healthRun,
    },
    maps: mapTableHr2(countedHalves, latestReportedLengths(db), siteHrRules(db)),
    matches,
  };
}

/** The (match, ordinal) keys whose stored hr2 halves were sent with
 *  different map lengths. Both halves of a map must use one length; a half
 *  that did not send one is not compared. */
function splitLengths(rows: AltRow[]): Set<string> {
  const lens = new Map<string, number>();
  const split = new Set<string>();
  for (const h of rows) {
    if (h.mapLen === null) continue;
    const key = `${h.matchId}:${h.ordinal}`;
    const seen = lens.get(key);
    if (seen === undefined) lens.set(key, h.mapLen);
    else if (seen !== h.mapLen) split.add(key);
  }
  return split;
}

/** At most this many hr2 rows are read looking for each map's latest length. */
const LATEST_LENGTH_ROWS = 5000;

/**
 * The most recent length the servers reported (an hr2 row with map_len > 0 of
 * a completed, unvoided match) for each map, newest match first. With `maps`,
 * only those, stopping once all are found. Bounded: walks the (rule, match_id)
 * index backwards over at most LATEST_LENGTH_ROWS rows, joining matches and
 * match_maps by primary key. Stripper blockers change a map's real length
 * from time to time, so this follows the servers where the checked-in table
 * (src/altMapLengthTable.ts) cannot. The map's own length: on a hold finale
 * the horde ground (hold_units, pug-match 0.3.54) is taken off len=.
 */
export function latestReportedLengths(db: DB, maps: readonly string[] | null = null): Map<string, number> {
  const want = maps === null ? null : new Set(maps.map((m) => m.toLowerCase()));
  const out = new Map<string, number>();
  const rows = db.prepare(
    `SELECT LOWER(mm.map) AS map, a.map_len - COALESCE(a.hold_units, 0) AS mapLen
     FROM match_round_alt a
     JOIN matches m ON m.id = a.match_id
     JOIN match_maps mm ON mm.match_id = a.match_id AND mm.ordinal = a.ordinal
     WHERE a.rule = ? AND a.map_len - COALESCE(a.hold_units, 0) > 0 AND ${completedPug('m')} AND m.voided_at IS NULL
     ORDER BY a.match_id DESC
     LIMIT ?`,
  ).iterate(HR2_RULE, LATEST_LENGTH_ROWS) as IterableIterator<{ map: string; mapLen: number }>;
  for (const r of rows) {
    if (out.has(r.map) || (want !== null && !want.has(r.map))) continue;
    out.set(r.map, r.mapLen);
    if (want !== null && out.size === want.size) break;
  }
  return out;
}

/** More than 3% apart: the map's length has changed (usually a stripper
 *  change). Not 1%: the same nav's max flow varies about 1% from server boot
 *  to boot (farm02 2026-11-29: 19240.8 vs 19407.5, 20428.5 vs 20553.5). */
const LENGTH_SLACK = 0.03;

function lengthDiffers(h: AltRow): boolean {
  // The map's own length (len - hold): the table holds nav flow only.
  const own = h.mapLen === null ? null : h.mapLen - (h.holdUnits !== null && h.holdUnits > 0 ? h.holdUnits : 0);
  if (own === null || !h.map) return false;
  const table = altMapLength(h.map, h.endedAt);
  return table !== null && Math.abs(own - table) > table * LENGTH_SLACK;
}

/**
 * The admin cross-check only: the stored hr2 parts against halfPartsHr2 on the
 * same raw components, length and damage share. Every display and total uses
 * the integers the plugin sent (walk, tank, door, tdp), never this
 * recomputation. The wire rounds its inputs (td to 3 decimals, wp to 2, len to
 * 1, the components to their print precision), so a part recomputed from them
 * can land 1 point off the plugin's own (tank at 2043/8000: share 0.744625
 * scores 74, td=0.745 recomputes 75). Each part is therefore checked on its
 * own with a tolerance of 1: walk, the damage part, the health part, door.
 * Walking is checked only with a length and the damage part only with a share,
 * since without them the rule cannot be recomputed. `rules` is the half's own
 * set (its cfg=, the defaults without one); the length is the effective one
 * (len=, which on a hold finale includes the horde ground).
 */
function isMismatchHr2(h: AltRow, lenSplit: Set<string>, rules: HrConfig): boolean {
  if (lenSplit.has(`${h.matchId}:${h.ordinal}`)) return true;
  const p = halfPartsHr2(rawOf(h), h.mapLen, h.tankDmg, rules);
  const off = (a: number, b: number) => Math.abs(a - b) > 1;
  if (off(h.door, p.door)) return true;
  if (h.mapLen !== null && off(h.walk, p.walk)) return true;
  if (h.mapLen !== null && h.walkPool !== null && Math.abs(h.walkPool - p.walkPool) > WALK_POOL_SLACK) return true;
  if (h.tankDmgPts !== null) {
    // The sent split: the damage points against the share, the rest against the health snapshot.
    if (h.tankDmg !== null && off(h.tankDmgPts, p.tankDmg)) return true;
    if (off(h.tank - h.tankDmgPts, p.tankHealth)) return true;
  } else if (h.tankDmg !== null && off(h.tank, p.tank)) return true;
  return false;
}

/** Per named map over counted halves: its length and walking pool, the
 *  average walk and half total, and how often a survivor made it in. */
function mapTableHr2(rows: Hr2Half[], latest: Map<string, number>, rules: HrConfig): AltMapRowHr2[] {
  const perMap = new Map<string, {
    halves: number; est: number; walk: number; total: number; made: number; lens: Map<number, number>;
    hold: number | null; holdAt: number;
  }>();
  for (const h of rows) {
    if (!h.map || h.total === null) continue;
    const m = perMap.get(h.map) ?? { halves: 0, est: 0, walk: 0, total: 0, made: 0, lens: new Map<number, number>(), hold: null, holdAt: -1 };
    m.halves++;
    if (h.recalculated) m.est++;
    m.walk += h.walk ?? 0;
    m.total += h.total;
    if (h.survivorsIn > 0) m.made++;
    const own = h.mapLen === null ? null : h.mapLen - (h.holdUnits !== null && h.holdUnits > 0 ? h.holdUnits : 0);
    if (own !== null) m.lens.set(own, (m.lens.get(own) ?? 0) + 1);
    // The newest half that sent its horde ground decides the map's.
    if (h.holdUnits !== null && h.row.matchId >= m.holdAt) { m.hold = h.holdUnits; m.holdAt = h.row.matchId; }
    perMap.set(h.map, m);
  }
  return [...perMap.entries()]
    .map(([map, m]) => {
      // The servers' latest reported length when there is one (it follows
      // stripper changes), else the length most halves carry (the larger on a
      // tie), so one odd reading cannot move the row.
      let mapLen: number | null = latest.get(map.toLowerCase()) ?? null;
      let best = 0;
      if (mapLen === null) {
        for (const [len, n] of m.lens) {
          if (n > best || (n === best && mapLen !== null && len > mapLen)) { mapLen = len; best = n; }
        }
      }
      return {
        map, halves: m.halves, recalculatedHalves: m.est, mapLen, holdUnits: m.hold,
        walkPool: mapLen === null ? null : walkPoolHr2(mapLen + (m.hold ?? 0), rules),
        avgWalk: m.walk / m.halves, avgTotal: m.total / m.halves, makeRate: m.made / m.halves,
      };
    })
    .sort((x, y) => y.halves - x.halves || x.map.localeCompare(y.map));
}

// ---------- public match view ----------

export interface PublicHealthRunHalf {
  half: number;
  team: 'a' | 'b';
  /** Null for a half that could not be worked out (a map with no known length). */
  walk: number | null;
  tank: number | null;
  door: number | null;
  total: number | null;
  /** The tank split where known: points for damage and for team health
   *  (never below 0). */
  tankDamage: number | null;
  tankHealth: number | null;
  /** A tank spawned in this half. */
  hadTank: boolean;
  survivorsIn: number;
  /** Worked out afterwards from the old data (tank damage from damage stats). */
  recalculated: boolean;
  /** A match played under health-run scoring: what the old (stock) scoring
   *  would have given this half, when the server sent it. Absent otherwise. */
  stock?: number;
  /** The most each part could pay in this half under the rule numbers it was
   *  scored with (its cfg=, else the defaults), for "of N": walk is the
   *  half's walking pool rounded. Null when the walking pool is not known
   *  (a half that could not be worked out). */
  max: { walk: number; tank: number; door: number; total: number } | null;
  /** Hold finales: how much of the walking pool the holdout adds, under the
   *  half's own rules and the cap: round(pool(len) - pool(len - hold)), 250
   *  per horde section by default when the cap is not reached. Absent off a
   *  hold finale (or when the cap leaves it nothing). */
  holdout?: number;
}

export interface PublicHealthRun {
  /** 'hr2': the match was played under health-run scoring, so these numbers
   *  ARE its score (and otherWinner is always false). 'std': the old panel,
   *  a test beside the real score. */
  scoring: 'std' | 'hr2';
  /** Some half is recalculated from the recorded match data. */
  recalculated: boolean;
  /** Every half the real score has is here and worked out. */
  complete: boolean;
  totalA: number;
  totalB: number;
  /** Complete, not forfeited, the real result has a winner, and the test
   *  totals strictly favour the other team (a tie is not). */
  otherWinner: boolean;
  maps: { ordinal: number; map: string; halves: PublicHealthRunHalf[] }[];
}

/**
 * Health-run scoring for one finished match's public page: per map, each
 * half's parts and the match totals. Null when the match has no alt data, or
 * is voided or not completed. Carries nothing staff only (no mismatch flags,
 * no raw components); the caller has already applied the match's visibility.
 */
export function publicHealthRun(db: DB, matchId: number): PublicHealthRun | null {
  return publicHealthRuns(db, [matchId]).get(matchId) ?? null;
}

/** publicHealthRun for several matches with one keyed read of each table.
 *  A match is only in the result when it has something to show. */
export function publicHealthRuns(db: DB, ids: number[]): Map<number, PublicHealthRun> {
  // State first, so a voided, aborted or live match costs no row reads.
  const eligible = matchRowsByIds(db, ids).filter((m) => m.state === 'completed' && m.voidedAt === null);
  const byMatch = hr2HalvesByIds(db, eligible.map((m) => m.id));
  const out = new Map<number, PublicHealthRun>();
  for (const m of eligible) {
    const halves = byMatch.get(m.id) ?? [];
    if (halves.length > 0) out.set(m.id, publicOf(m, halves));
  }
  return out;
}

/** A half's "of N" maxima under its own rule numbers: the stored walking pool
 *  when the server sent one, else the pool for its (effective) length. */
function maximaOf(h: Hr2Half): PublicHealthRunHalf['max'] {
  if (h.total === null) return null;
  const m = halfMaximaHr2(h.mapLen, h.rules);
  if (h.walkPool !== null) {
    const walk = Math.round(h.walkPool);
    return { ...m, walk, total: walk + m.tank + m.door };
  }
  return m;
}

/** The walking points the holdout adds to a half's pool, under its own rules
 *  and the cap: pool(effective length) - pool(own length). { holdout } when
 *  above 0, else nothing. */
function holdoutOf(h: Hr2Half): { holdout?: number } {
  if (h.holdUnits === null || !(h.holdUnits > 0) || h.mapLen === null || !(h.mapLen > h.holdUnits)) return {};
  const holdout = Math.round(walkPoolHr2(h.mapLen, h.rules) - walkPoolHr2(h.mapLen - h.holdUnits, h.rules));
  return holdout > 0 ? { holdout } : {};
}

/** The site's own hr2 rule numbers: what the public pages explain and what
 *  the admin report checks the servers' cfg= against. For now the built-in
 *  defaults; the one place to change when it becomes an admin setting pushed
 *  to the servers. Never taken from a server's line: one misconfigured box
 *  must not rewrite the public page. */
export function siteHrRules(_db: DB): HrConfig {
  return hrConfigOf(HR_CONFIG_DEFAULT);
}

function publicOf(m: MatchRow, halves: Hr2Half[]): PublicHealthRun {
  const s = scoreMatchHr2(m, halves);
  const maps: PublicHealthRun['maps'] = [];
  for (const h of halves) {
    const half: PublicHealthRunHalf = {
      half: h.half, team: h.survTeam, walk: h.walk, tank: h.tank, door: h.door, total: h.total,
      // A stored tdp above the stored tank (a server bug the admin page flags) must not show as negative here.
      tankDamage: h.tankDmgPts, tankHealth: h.tankHealthPts === null ? null : Math.max(0, h.tankHealthPts),
      hadTank: h.row.tanks > 0, survivorsIn: h.survivorsIn, recalculated: h.recalculated !== false,
      ...(s.healthRun && h.stock !== null ? { stock: h.stock } : {}),
      max: maximaOf(h),
      ...holdoutOf(h),
    };
    const last = maps[maps.length - 1];
    if (last && last.ordinal === h.ordinal) last.halves.push(half);
    else maps.push({ ordinal: h.ordinal, map: h.map, halves: [half] });
  }
  // A forfeit's score is not a played result, and a tie favours nobody.
  // Under health-run scoring these totals are the score itself: no other winner.
  const otherWinner = !s.healthRun && s.complete && m.forfeitTeam === null && (m.realWinner === 'a' || m.realWinner === 'b')
    && s.altWinner !== 'draw' && s.altWinner !== m.realWinner;
  return { scoring: s.healthRun ? 'hr2' : 'std', recalculated: s.recalculated, complete: s.complete, totalA: s.altA, totalB: s.altB, otherWinner, maps };
}
