// Admin report for health-run scoring in shadow mode: each match's alt score
// beside its real one, and per-map walking (to tune walk multipliers under
// hr1, by map length under hr2). Read only; nothing here writes a table.
import type { DB } from './db.js';
import { ALT_RULE, compareMatch, halfParts, halfPartsHr2, HR1, HR2_RULE, walkPoolHr2, type AltRaw } from './altScore.js';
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
  realHalves: number;
}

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

/** Every row of one rule with its map name and real half score, and every
 *  match that has one, newest first. */
function loadRule(db: DB, rule: string): { rows: AltRow[]; matchRows: MatchRow[]; byMatch: Map<number, AltRow[]> } {
  // A completed match keeps its maps in match_maps; a live one in
  // match_live_maps (deleted at archive). Both are keyed by the round ordinal.
  // The match_live_maps lookup assumes one map row per ordinal.
  const rows = db.prepare(
    `SELECT a.match_id AS matchId, a.ordinal, a.half, a.surv_team AS survTeam, a.walk, a.tank, a.door,
            a.walk_mult AS walkMult, a.door_mult AS doorMult,
            a.ws, a.wt, a.wr, a.ts, a.tt, a.tr, a.ds, a.dt, a.dr,
            a.tank_pct AS tankPct, a.tank_by AS tankBy, a.survivors_in AS survivorsIn,
            a.curve, a.tank_open AS tankOpen, a.tank_close AS tankClose,
            a.map_len AS mapLen, a.walk_pool AS walkPool, a.tank_dmg AS tankDmg, a.tank_dmg_pts AS tankDmgPts,
            COALESCE(
              (SELECT mm.map FROM match_maps mm WHERE mm.match_id = a.match_id AND mm.ordinal = a.ordinal),
              (SELECT ml.map FROM match_live_maps ml WHERE ml.match_id = a.match_id AND ml.ordinal = a.ordinal LIMIT 1),
              '') AS map,
            r.score AS real
     FROM match_round_alt a
     LEFT JOIN match_rounds r ON r.match_id = a.match_id AND r.ordinal = a.ordinal AND r.half = a.half
     WHERE a.rule = ?
     ORDER BY a.match_id, a.ordinal, a.half`,
  ).all(rule) as AltRow[];

  // Newest first is by match id, because ids grow over time.
  const matchRows = db.prepare(
    `SELECT m.id, m.state, m.kind, m.voided_at AS voidedAt, m.campaign, m.ended_at AS endedAt,
            m.team_a_score AS realA, m.team_b_score AS realB, m.winner AS realWinner,
            (SELECT COUNT(*) FROM match_rounds r WHERE r.match_id = m.id) AS realHalves
     FROM matches m
     WHERE m.id IN (SELECT match_id FROM match_round_alt WHERE rule = ?)
     ORDER BY m.id DESC`,
  ).all(rule) as MatchRow[];

  const byMatch = new Map<number, AltRow[]>();
  for (const r of rows) {
    const list = byMatch.get(r.matchId);
    if (list) list.push(r);
    else byMatch.set(r.matchId, [r]);
  }
  return { rows, matchRows, byMatch };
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
  /** The stored hr2 parts; tank includes the damage points. */
  walk: number;
  tank: number;
  door: number;
  total: number;
  /** The tank split: points for damage (0..100) and for team health (tank
   *  minus the damage points); both null when the line did not carry `tdp=`. */
  tankDmgPts: number | null;
  tankHealthPts: number | null;
  /** Share of the tanks' health removed, 0..1; null when not sent. */
  damageShare: number | null;
  /** Map length (0: the game gave none) and walking pool as sent; null when not sent. */
  mapLen: number | null;
  walkPool: number | null;
  /** The same half under hr1, recomputed from the row's raw components and hr1 multipliers. */
  hr1Total: number;
  tankPct: number | null;
  tankBy: string | null;
  survivorsIn: number;
  /** A stored part differs by more than 1 from halfPartsHr2, the stored
   *  walking pool does not match the map length, or the map's two halves
   *  carry different lengths. A part whose input was not sent is not checked. */
  mismatch: boolean;
  curve: number[] | null;
  tankOpen: number | null;
  tankClose: number | null;
}

export interface AltReportMatchHr2 {
  id: number;
  endedAt: string | null;
  campaign: string;
  realA: number;
  realB: number;
  realWinner: string | null;
  /** hr2 totals (the stored parts) and winner. */
  altA: number;
  altB: number;
  altWinner: string;
  /** hr1 totals recomputed from the same rows, and winner. */
  hr1A: number;
  hr1B: number;
  hr1Winner: string;
  complete: boolean;
  /** hr2's winner against the real one; null when incomplete or undecided. */
  differs: boolean | null;
  /** hr1's winner against hr2's; null when incomplete. */
  rulesDiffer: boolean | null;
  counted: boolean;
  halves: AltReportHalfHr2[];
}

export interface AltMapRowHr2 {
  map: string;
  halves: number;
  /** The length most halves of the map were sent with; null when none was sent. */
  mapLen: number | null;
  /** The walking pool for that length; null with no length. */
  walkPool: number | null;
  avgWalk: number;
  avgTotal: number;
  /** Share of halves (0..1) with at least one survivor in the saferoom. */
  makeRate: number;
}

export interface AltReportHr2 {
  rule: 'hr2';
  /** Counts and shares are over complete counted matches, except
   *  matchesWithData and mismatchedHalves (every match). */
  summary: {
    matchesWithData: number;
    complete: number;
    differentWinner: number;
    rulesDiffer: number;
    share: { walk: number; tank: number; door: number };
    mismatchedHalves: number;
  };
  maps: AltMapRowHr2[];
  matches: AltReportMatchHr2[];
}

/** The plugin prints the walking pool to 2 decimals and the length to 1; a
 *  stored pool further than this from the length's is a real disagreement. */
const WALK_POOL_SLACK = 0.02;

/**
 * The same report over rule hr2 rows. Totals shown are the stored parts; the
 * raw components are used for the hr1 comparison and the mismatch check.
 * Summary and maps cover every match with data; the counted fields and maps
 * use counted matches only. No walk multiplier is suggested: hr2 has none.
 */
export function buildAltReportHr2(db: DB, opts: { limit?: number } = {}): AltReportHr2 {
  const limit = opts.limit ?? 100;
  const { rows, matchRows, byMatch } = loadRule(db, HR2_RULE);
  const lenSplit = splitLengths(rows);
  const mismatch = (h: AltRow) => isMismatchHr2(h, lenSplit);

  let complete = 0;
  let differentWinner = 0;
  let rulesDiffer = 0;
  const parts = { walk: 0, tank: 0, door: 0 };
  const countedHalves: AltRow[] = [];
  const matches: AltReportMatchHr2[] = [];
  for (const m of matchRows) {
    const halves = byMatch.get(m.id) ?? [];
    let altA = 0;
    let altB = 0;
    let hr1A = 0;
    let hr1B = 0;
    const hr1Totals = halves.map((h) => halfParts(rawOf(h), h.walkMult, h.doorMult, HR1).total);
    halves.forEach((h, i) => {
      const total = h.walk + h.tank + h.door;
      if (h.survTeam === 'a') { altA += total; hr1A += hr1Totals[i]; } else { altB += total; hr1B += hr1Totals[i]; }
    });
    const winnerOf = (a: number, b: number) => (a > b ? 'a' : b > a ? 'b' : 'draw');
    const altWinner = winnerOf(altA, altB);
    const hr1Winner = winnerOf(hr1A, hr1B);
    const isComplete = compareMatch(
      halves.map((h) => ({
        ordinal: h.ordinal, half: h.half, survTeam: h.survTeam, raw: rawOf(h), walkMult: h.walkMult, doorMult: h.doorMult,
        mapLen: h.mapLen, damageShare: h.tankDmg,
      })),
      m.realHalves, m.realWinner, HR1, HR2_RULE,
    ).complete;
    const differs = isComplete && m.realWinner !== null ? altWinner !== m.realWinner : null;
    const rulesDifferHere = isComplete ? altWinner !== hr1Winner : null;
    const counted = m.state === 'completed' && m.voidedAt === null && m.kind === 'pug' && isComplete;
    if (counted) {
      complete++;
      if (differs) differentWinner++;
      if (rulesDifferHere) rulesDiffer++;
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
        altA, altB, altWinner, hr1A, hr1B, hr1Winner, complete: isComplete, differs, rulesDiffer: rulesDifferHere, counted,
        halves: halves.map((h, i) => ({
          ordinal: h.ordinal, half: h.half, map: h.map, survTeam: h.survTeam, real: h.real,
          walk: h.walk, tank: h.tank, door: h.door, total: h.walk + h.tank + h.door,
          tankDmgPts: h.tankDmgPts, tankHealthPts: h.tankDmgPts === null ? null : h.tank - h.tankDmgPts,
          damageShare: h.tankDmg, mapLen: h.mapLen, walkPool: h.walkPool, hr1Total: hr1Totals[i],
          tankPct: h.tankPct, tankBy: h.tankBy, survivorsIn: h.survivorsIn, mismatch: mismatch(h),
          curve: h.curve === null ? null : parseAltCurve(h.curve), tankOpen: h.tankOpen, tankClose: h.tankClose,
        })),
      });
    }
  }
  const sum = parts.walk + parts.tank + parts.door;
  const share = sum > 0 ? { walk: parts.walk / sum, tank: parts.tank / sum, door: parts.door / sum } : { walk: 0, tank: 0, door: 0 };

  return {
    rule: 'hr2',
    summary: {
      matchesWithData: matchRows.length, complete, differentWinner, rulesDiffer, share,
      mismatchedHalves: rows.filter(mismatch).length,
    },
    maps: mapTableHr2(countedHalves),
    matches,
  };
}

/** The (match, ordinal) keys whose halves were sent with different map
 *  lengths. Both halves of a map must use one length; a half that did not
 *  send one is not compared. */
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

/** The stored hr2 parts against halfPartsHr2 on the same raw, length and
 *  damage share. Walking is checked only with a length and the tank only with
 *  a share, since without them the rule cannot be recomputed. */
function isMismatchHr2(h: AltRow, lenSplit: Set<string>): boolean {
  if (lenSplit.has(`${h.matchId}:${h.ordinal}`)) return true;
  const p = halfPartsHr2(rawOf(h), h.mapLen, h.tankDmg);
  const off = (a: number, b: number) => Math.abs(a - b) > 1;
  if (off(h.door, p.door)) return true;
  if (h.mapLen !== null && off(h.walk, p.walk)) return true;
  if (h.mapLen !== null && h.walkPool !== null && Math.abs(h.walkPool - p.walkPool) > WALK_POOL_SLACK) return true;
  if (h.tankDmg !== null) {
    if (off(h.tank, p.tank)) return true;
    if (h.tankDmgPts !== null && off(h.tankDmgPts, p.tankDmg)) return true;
  } else if (h.tankDmgPts !== null && off(h.tank - h.tankDmgPts, p.tankHealth)) return true;
  return false;
}

/** Per named map over counted halves: its length and walking pool, the
 *  average walk and half total as stored, and how often a survivor made it in. */
function mapTableHr2(rows: AltRow[]): AltMapRowHr2[] {
  const perMap = new Map<string, { halves: number; walk: number; total: number; made: number; lens: Map<number, number> }>();
  for (const h of rows) {
    if (!h.map) continue;
    const m = perMap.get(h.map) ?? { halves: 0, walk: 0, total: 0, made: 0, lens: new Map<number, number>() };
    m.halves++;
    m.walk += h.walk;
    m.total += h.walk + h.tank + h.door;
    if (h.survivorsIn > 0) m.made++;
    if (h.mapLen !== null) m.lens.set(h.mapLen, (m.lens.get(h.mapLen) ?? 0) + 1);
    perMap.set(h.map, m);
  }
  return [...perMap.entries()]
    .map(([map, m]) => {
      // The length most halves were sent with (the larger on a tie), so one
      // odd reading cannot move the row.
      let mapLen: number | null = null;
      let best = 0;
      for (const [len, n] of m.lens) {
        if (n > best || (n === best && mapLen !== null && len > mapLen)) { mapLen = len; best = n; }
      }
      return {
        map, halves: m.halves, mapLen, walkPool: mapLen === null ? null : walkPoolHr2(mapLen),
        avgWalk: m.walk / m.halves, avgTotal: m.total / m.halves, makeRate: m.made / m.halves,
      };
    })
    .sort((x, y) => y.halves - x.halves || x.map.localeCompare(y.map));
}
