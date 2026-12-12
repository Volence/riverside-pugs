import type { Stage5Summary } from './mapiStage5Shadow.js';
import { statDef } from './statKeys.js';

/**
 * Parity of the Stage 5 stat stream with the legacy stat lines.
 *
 * Before `l4d2_skill_detect`'s detectors and the pug-match counters behind
 * them are retired, the record must be shown to say what they say. This
 * compares the two, per player and per stat key:
 *
 *   legacy side   the lines pug-match writes today:
 *                   SKILL      steamid=<id> key=n ...   (the completion dump; match totals)
 *                   STAT       steamid=<id> sidmg= sikill= ck= ff= rev= ...   (the dump; match totals)
 *                   LIVESTAT   steamid=<id> key=n ...   (the UDP feed; match totals so far, several lines a player)
 *                   ROUND_STAT half=N steamid=<id> key=n ...   (the UDP feed; one half's own counts, the five core counters included, nonzero only)
 *                 raw, or inside a log line (`... PUG <token> LIVESTAT ... lseq=1.2 mac=ab12cd34`).
 *   record side   projectStage5() of the record(s) of the same span: the
 *                 skill keys counted from the 18 skill frames, the core
 *                 counters from the record.player_round_stats rows.
 *
 * The span must be the same on both sides, and choosing it is the caller's
 * job: SKILL, STAT and LIVESTAT are totals of the whole match (compare them
 * with every record of the match, or subtract a `baseline` taken where the
 * records begin); a ROUND_STAT block is one half (compare it with that
 * half's record).
 *
 * Scope. pug-match counts a stat only while the match is live (AddStat is
 * gated by StatsActive(): live, round not ended, not ready-up). The record
 * writes a skill frame whenever the event happens. So the record side is
 * counted in a scope: 'live' (frames while record.match_phase_change says
 * live; the default when every record carries phase frames), 'round'
 * (frames inside a stat round; the default otherwise) or 'all'. When a key
 * differs in the chosen scope but another scope equals the legacy number,
 * the item says so.
 *
 * Keys fall into four classes (PARITY_KEYS):
 *   exact     must be equal. A difference is a mismatch.
 *   bounded   counted by a known, different rule on the legacy side, which
 *             can only make the legacy number the larger one. Equal is a
 *             match; legacy larger is a known difference (listed, with the
 *             rule; it does not break parity, and it is not proof either);
 *             record larger is a mismatch.
 *   loose     counted by a different rule in both directions: any difference
 *             is listed as a known difference.
 *   absent    the stream has no such number, or credits another player with
 *             it: not comparable, listed with the legacy total.
 *
 * Verdict: 'mismatch' if any exact or bounded key is wrong; 'incomplete' if
 * no mismatch was found but a record is not whole (partial, or cut by
 * record.overflow), so a match proves nothing; 'empty' if nothing at all
 * was compared; else 'parity'. This module only reads: it writes nothing
 * and is used by no score.
 */

export type ParityClass = 'exact' | 'bounded' | 'loose' | 'absent';
export type ParitySource = 'skill_frames' | 'round_rows';

export interface ParityKey { key: string; cls: ParityClass; source: ParitySource | null; note?: string }

const skill = (key: string): ParityKey => ({ key, cls: 'exact', source: 'skill_frames' });

export const PARITY_KEYS: readonly ParityKey[] = [
  ...['skeets', 'team_skeets', 'skeets_hurt', 'skeet_assists', 'skeets_shotgun', 'skeets_sniper', 'skeets_melee', 'deadstops', 'boomer_pops',
    'crowns', 'draw_crowns', 'tongue_cuts', 'self_clears', 'rock_skeets', 'clears', 'insta_clears', 'dps_landed', 'pounce_damage_high',
    'biles_landed', 'survivors_biled', 'tank_rocks_landed', 'times_skeeted', 'times_deadstopped', 'tongue_clears'].map(skill),
  { key: 'sikill', cls: 'exact', source: 'round_rows' },
  { key: 'ck', cls: 'exact', source: 'round_rows' },
  { key: 'rev', cls: 'exact', source: 'round_rows' },
  { key: 'tank_damage', cls: 'exact', source: 'round_rows' },
  { key: 'sidmg', cls: 'bounded', source: 'round_rows', note: 'legacy adds the overkill of the killing hit; the row counts applied health damage only' },
  { key: 'ff', cls: 'bounded', source: 'round_rows', note: 'legacy counts damage a survivor deals to themselves; the row counts damage to teammates only' },
  { key: 'damage_as_si', cls: 'bounded', source: 'round_rows', note: 'legacy includes damage to incapacitated survivors (dmg_to_incapped); the row counts applied health damage' },
  { key: 'boom_successes', cls: 'loose', source: 'round_rows', note: 'legacy counts once per boomer life, a proxy bile included; the row counts each vomit that covered a survivor' },
  { key: 'boomed_vomit', cls: 'absent', source: null, note: 'the row credits the survivor who was covered (boomed_by_vomit), legacy the boomer: only the sum over all players is comparable' },
  { key: 'boomed_proxy', cls: 'absent', source: null, note: 'the row credits the survivor who was covered (boomed_by_proxy), legacy the boomer: only the sum over all players is comparable' },
  ...['tank_punches', 'boomer_spawns', 'dmg_as_hunter', 'dmg_as_smoker', 'dmg_as_boomer', 'dmg_as_tank', 'dmg_to_incapped', 'quad_caps', 'times_quadded']
    .map((key): ParityKey => ({ key, cls: 'absent', source: null, note: 'the Stage 5 stat stream has no such number' })),
];

const KEY = new Map(PARITY_KEYS.map((k) => [k.key, k]));
/** Counted by the record only: no legacy key of that meaning. */
export const PARITY_RECORD_ONLY_KEYS: readonly string[] = ['special_shoves', 'boomer_pop_stops', 'bhop_streaks', 'car_alarms'];
/** Keys of a LIVESTAT line that are a state, not a count (and the line's own fields). */
const NOT_A_COUNT = new Set(['hp', 'team', 'joined_map', 'half', 'steamid', 'lseq', 'mac']);

export type LegacyCounters = Map<string, Record<string, number>>;

export interface LegacyRoundBlock {
  /** The half the lines name (1 or 2 within a map). */
  half: number;
  players: LegacyCounters;
  /** True once ROUND_STATS_END closed the block; `skillDetect` is its sd flag. */
  closed: boolean;
  skillDetect: boolean | null;
  /** The player count ROUND_STATS_END states, or null. */
  statedPlayers: number | null;
}

export interface LegacyStats {
  /** Match totals: the latest value of each key from SKILL, STAT and LIVESTAT lines. */
  totals: LegacyCounters;
  /** The ROUND_STAT blocks in the order they appear. */
  rounds: LegacyRoundBlock[];
  lines: { skill: number; stat: number; livestat: number; roundStat: number; roundStatsEnd: number; ignored: number; malformed: number };
}

const VERB = /(?:^|\s)(SKILL|STAT|LIVESTAT|ROUND_STAT|ROUND_STATS_END)\s+(\S.*)$/;

/**
 * Reads legacy stat lines out of any text: a dump, a log, or both pasted
 * together. Lines of another kind are skipped (counted in `ignored`); a
 * stat line without a 17 digit steamid, or with a value that is not a
 * whole number of at most 9 digits, is skipped whole (`malformed`). The
 * lines' HMAC is not checked here: this reads what a person collected.
 */
export function parseLegacyStatLines(text: string | readonly string[]): LegacyStats {
  const out: LegacyStats = { totals: new Map(), rounds: [], lines: { skill: 0, stat: 0, livestat: 0, roundStat: 0, roundStatsEnd: 0, ignored: 0, malformed: 0 } };
  const lines = typeof text === 'string' ? text.split(/\r?\n/) : text;
  let open: LegacyRoundBlock | null = null;
  for (const raw of lines) {
    const m = VERB.exec(raw.trimEnd());
    if (!m) { if (raw.trim() !== '') out.lines.ignored++; continue; }
    const verb = m[1];
    const kv: Record<string, string> = {};
    let bad = false;
    for (const part of m[2].trim().split(/\s+/)) {
      const eq = part.indexOf('=');
      if (eq <= 0) { bad = true; break; }
      kv[part.slice(0, eq)] = part.slice(eq + 1);
    }
    if (bad) { out.lines.malformed++; continue; }
    if (verb === 'ROUND_STATS_END') {
      const half = Number(kv.half);
      if (half !== 1 && half !== 2) { out.lines.malformed++; continue; }
      out.lines.roundStatsEnd++;
      const block: LegacyRoundBlock = open && open.half === half ? open : { half, players: new Map(), closed: false, skillDetect: null, statedPlayers: null };
      if (block !== open) out.rounds.push(block);
      block.closed = true;
      block.skillDetect = kv.sd === '1' ? true : kv.sd === '0' ? false : null;
      block.statedPlayers = /^\d{1,3}$/.test(kv.players ?? '') ? Number(kv.players) : null;
      open = null;
      continue;
    }
    if (!/^\d{17}$/.test(kv.steamid ?? '')) { out.lines.malformed++; continue; }
    const stats: Record<string, number> = {};
    for (const [k, v] of Object.entries(kv)) {
      if (NOT_A_COUNT.has(k)) continue;
      if (!/^\d{1,9}$/.test(v)) { bad = true; break; }
      stats[k] = Number(v);
    }
    if (bad) { out.lines.malformed++; continue; }
    if (verb === 'ROUND_STAT') {
      const half = Number(kv.half);
      if (half !== 1 && half !== 2) { out.lines.malformed++; continue; }
      out.lines.roundStat++;
      if (!open || open.half !== half) {
        open = { half, players: new Map(), closed: false, skillDetect: null, statedPlayers: null };
        out.rounds.push(open);
      }
      open.players.set(kv.steamid, { ...open.players.get(kv.steamid), ...stats });
      continue;
    }
    if (verb === 'SKILL') out.lines.skill++; else if (verb === 'STAT') out.lines.stat++; else out.lines.livestat++;
    // Totals: a later line of a player replaces the keys it carries and keeps the others.
    out.totals.set(kv.steamid, { ...out.totals.get(kv.steamid), ...stats });
  }
  return out;
}

/** `after` minus `baseline`, key by key (never below 0: a total does not shrink; a shrink is reported by the caller's own check). */
export function legacyDelta(after: LegacyCounters, baseline: LegacyCounters): { delta: LegacyCounters; shrunk: string[] } {
  const delta: LegacyCounters = new Map();
  const shrunk: string[] = [];
  for (const [id, a] of after) {
    const b = baseline.get(id) ?? {};
    const d: Record<string, number> = {};
    for (const [k, n] of Object.entries(a)) {
      const v = n - (b[k] ?? 0);
      if (v < 0) shrunk.push(`${id} ${k}: ${n} after, ${b[k]} in the baseline`);
      d[k] = Math.max(0, v);
    }
    delta.set(id, d);
  }
  for (const [id, b] of baseline) {
    for (const [k, n] of Object.entries(b)) if (n > 0 && after.get(id)?.[k] === undefined) shrunk.push(`${id} ${k}: absent after, ${n} in the baseline`);
  }
  return { delta, shrunk };
}

export type ParityScope = 'live' | 'round' | 'all';

export interface ParityItem {
  steamid: string;
  name: string | null;
  key: string;
  legacy: number;
  record: number;
  source: ParitySource;
  note?: string;
}

export interface ParityTotal { key: string; legacy: number; record: number | null; note: string }

export interface Stage5ParityReport {
  verdict: 'parity' | 'mismatch' | 'incomplete' | 'empty';
  scope: ParityScope;
  records: number;
  /** (player, key) pairs with a number on either side, over the exact, bounded and loose keys. */
  compared: number;
  matched: ParityItem[];
  mismatched: ParityItem[];
  knownDifferences: ParityItem[];
  /** Legacy keys the stream has no comparable number for, with what can be said. */
  notComparable: ParityTotal[];
  /** What only the record counts, summed over the players. */
  recordOnly: { key: string; record: number }[];
  /** matched / (matched + mismatched) in percent; null when nothing exact was compared. */
  parityPercent: number | null;
  players: { steamid: string; name: string | null; inLegacy: boolean; inRecord: boolean }[];
  /** Record credit that has no SteamID to compare under (bots, a handle the record names nobody for). */
  unattributed: { player: string; key: string; record: number }[];
  warnings: string[];
  /** The projection's own findings (rows against totals, pins, frames against rows). */
  recordProblems: string[];
}

export interface ParityInput {
  /** projectStage5() of every record of the span, in play order. */
  records: readonly Stage5Summary[];
  /** The legacy counters of the same span: steamid to key to count. */
  legacy: LegacyCounters;
  /** Default: 'live' when every record has phase frames, else 'round'. */
  scope?: ParityScope;
  /** False for a legacy source written with skill detect off (dump skilldetect=0, ROUND_STATS_END sd=0): the keys that need l4d2_skill_detect (src/statKeys.ts needsSkillDetect) are absent, not zero, and are not compared. Default true. */
  skillDetect?: boolean;
}

const isSteamId = (s: string) => /^\d{17}$/.test(s);

export function compareStage5Parity(input: ParityInput): Stage5ParityReport {
  const { records, legacy } = input;
  const warnings: string[] = [];
  const recordProblems: string[] = [];
  const allPhase = records.length > 0 && records.every((r) => r.phaseKnown);
  let scope = input.scope ?? (allPhase ? 'live' : 'round');
  if (scope === 'live' && !allPhase) {
    warnings.push('scope live was asked for but a record has no record.match_phase_change frame: using scope round');
    scope = 'round';
  }
  const skillDetect = input.skillDetect ?? true;

  // ---- the record side, summed over the records
  const names = new Map<string, string>();
  const sum = (into: Map<string, Record<string, number>>, from: Map<string, Record<string, number>>) => {
    for (const [who, c] of from) {
      const t = into.get(who) ?? {};
      for (const [k, n] of Object.entries(c)) t[k] = (t[k] ?? 0) + n;
      into.set(who, t);
    }
  };
  const byScope: Record<ParityScope, Map<string, Record<string, number>>> = { live: new Map(), round: new Map(), all: new Map() };
  const rows = new Map<string, Record<string, number>>();
  let boomedVomit = 0, boomedProxy = 0;
  let incomplete = false;
  records.forEach((r, i) => {
    const tag = records.length > 1 ? `record ${i + 1}: ` : '';
    if (!r.present) warnings.push(`${tag}the record has no Stage 5 rows (written before API 1.1)`);
    if (!r.whole) {
      incomplete = true;
      warnings.push(`${tag}${r.cutoff ? `the record was cut at its size limit (record.overflow, ${r.cutoff.droppedFrames} frames dropped)` : `the record is ${r.status}, not whole`}`);
    }
    for (const p of r.problems) recordProblems.push(`${tag}${p}`);
    for (const [key, p] of r.players) if (p.name) names.set(key, p.name);
    sum(byScope.all, r.skill.all);
    sum(byScope.round, r.skill.round);
    sum(byScope.live, r.skill.live);
    sum(rows, r.rowTotals as Map<string, Record<string, number>>);
    for (const round of r.rounds) {
      if (round.counted && round.closed === 'open' && r.whole) warnings.push(`${tag}round ${round.index} never closed: its rows are the last checkpoint`);
      for (const e of round.byPlayer.values()) { boomedVomit += e.fields.boomed_by_vomit; boomedProxy += e.fields.boomed_by_proxy; }
    }
  });
  const skills = byScope[scope];

  // ---- compare
  const matched: ParityItem[] = [];
  const mismatched: ParityItem[] = [];
  const knownDifferences: ParityItem[] = [];
  const unattributed: Stage5ParityReport['unattributed'] = [];
  const ids = new Set<string>([...legacy.keys()]);
  for (const m of [skills, rows]) for (const who of m.keys()) if (isSteamId(who)) ids.add(who);
  const recordIds = new Set<string>();
  for (const r of records) for (const who of r.players.keys()) recordIds.add(who);

  for (const id of [...ids].sort()) {
    const lg = legacy.get(id) ?? {};
    for (const def of PARITY_KEYS) {
      if (def.cls === 'absent' || !def.source) continue;
      if (!skillDetect && statDef(def.key)?.needsSkillDetect) continue;
      const l = lg[def.key] ?? 0;
      const rec = (def.source === 'skill_frames' ? skills.get(id)?.[def.key] : rows.get(id)?.[def.key]) ?? 0;
      if (l === 0 && rec === 0) continue;
      const item: ParityItem = { steamid: id, name: names.get(id) ?? null, key: def.key, legacy: l, record: rec, source: def.source };
      if (l === rec) { matched.push(item); continue; }
      const notes: string[] = [];
      if (!legacy.has(id)) notes.push('no legacy line names this player');
      else if (!recordIds.has(id)) notes.push('the record names no such player');
      if (def.source === 'skill_frames') {
        const other = (['live', 'round', 'all'] as const).filter((s) => s !== scope && (byScope[s].get(id)?.[def.key] ?? 0) === l && (s !== 'live' || allPhase));
        if (other.length > 0) notes.push(`the record's count in scope ${other.join(' and ')} is ${l}: a difference of when the count is open, not of the detector`);
      }
      if (def.cls === 'loose' || (def.cls === 'bounded' && l > rec)) {
        knownDifferences.push({ ...item, note: [def.note, ...notes].filter(Boolean).join('; ') });
      } else {
        if (def.cls === 'bounded') notes.unshift(`the record is larger, which the known rule cannot explain (${def.note})`);
        mismatched.push(notes.length > 0 ? { ...item, note: notes.join('; ') } : item);
      }
    }
  }
  for (const [who, c] of [...skills, ...rows]) {
    if (isSteamId(who)) continue;
    for (const [k, n] of Object.entries(c)) if (n !== 0 && KEY.has(k)) unattributed.push({ player: who, key: k, record: n });
  }

  // ---- what cannot be compared, and what only the record has
  const legacyTotal = (key: string) => { let n = 0; for (const c of legacy.values()) n += c[key] ?? 0; return n; };
  const notComparable: ParityTotal[] = [];
  for (const def of PARITY_KEYS) {
    if (def.cls !== 'absent') continue;
    const l = legacyTotal(def.key);
    const rec = def.key === 'boomed_vomit' ? boomedVomit : def.key === 'boomed_proxy' ? boomedProxy : null;
    if (l === 0 && !rec) continue;
    const sumNote = rec === null ? '' : rec === l ? ' (the sums agree)' : ' (the sums differ)';
    notComparable.push({ key: def.key, legacy: l, record: rec, note: `${def.note}${sumNote}` });
  }
  const unknown = new Set<string>();
  for (const c of legacy.values()) for (const k of Object.keys(c)) if (!KEY.has(k)) unknown.add(k);
  for (const k of [...unknown].sort()) notComparable.push({ key: k, legacy: legacyTotal(k), record: null, note: 'a legacy key this comparator does not know' });
  if (!skillDetect) warnings.push('the legacy source was written with skill detect off: the keys that need it are absent and were not compared');
  const recordOnly = PARITY_RECORD_ONLY_KEYS
    .map((key) => { let n = 0; for (const c of skills.values()) n += c[key] ?? 0; return { key, record: n }; })
    .filter((x) => x.record !== 0);

  const compared = matched.length + mismatched.length + knownDifferences.length;
  const exact = matched.length + mismatched.length;
  const verdict = mismatched.length > 0 ? 'mismatch' : incomplete ? 'incomplete' : compared === 0 ? 'empty' : 'parity';
  return {
    verdict, scope, records: records.length, compared, matched, mismatched, knownDifferences, notComparable, recordOnly,
    parityPercent: exact === 0 ? null : Math.round((matched.length / exact) * 10000) / 100,
    players: [...ids].sort().map((id) => ({ steamid: id, name: names.get(id) ?? null, inLegacy: legacy.has(id), inRecord: recordIds.has(id) })),
    unattributed, warnings, recordProblems,
  };
}

/** The report as plain text, one finding a line (what scripts/mapi-stage5-parity.ts prints). */
export function formatStage5Parity(r: Stage5ParityReport): string {
  const out: string[] = [];
  const who = (i: ParityItem) => (i.name ? `${i.steamid} (${i.name})` : i.steamid);
  out.push(`verdict: ${r.verdict}`);
  out.push(`scope: ${r.scope}   records: ${r.records}   players: ${r.players.length}   compared: ${r.compared}`);
  out.push(`matched: ${r.matched.length}   mismatched: ${r.mismatched.length}   known differences: ${r.knownDifferences.length}   parity: ${r.parityPercent === null ? 'n/a' : `${r.parityPercent}%`}`);
  const list = (title: string, items: ParityItem[]) => {
    if (items.length === 0) return;
    out.push('', `${title}:`);
    for (const i of items) out.push(`  ${who(i)} ${i.key}: legacy ${i.legacy}, record ${i.record} (${i.source})${i.note ? `  [${i.note}]` : ''}`);
  };
  list('MISMATCHED', r.mismatched);
  list('known differences (a different counting rule, not a fault)', r.knownDifferences);
  if (r.notComparable.length > 0) {
    out.push('', 'not comparable:');
    for (const n of r.notComparable) out.push(`  ${n.key}: legacy total ${n.legacy}${n.record === null ? '' : `, record total ${n.record}`}  [${n.note}]`);
  }
  if (r.recordOnly.length > 0) out.push('', `record only: ${r.recordOnly.map((x) => `${x.key}=${x.record}`).join(' ')}`);
  if (r.unattributed.length > 0) out.push('', `record credit with no SteamID: ${r.unattributed.map((x) => `${x.player} ${x.key}=${x.record}`).join(', ')}`);
  const absent = r.players.filter((p) => !p.inLegacy || !p.inRecord);
  if (absent.length > 0) {
    out.push('', 'players on one side only:');
    for (const p of absent) out.push(`  ${p.steamid}${p.name ? ` (${p.name})` : ''}: ${p.inLegacy ? 'legacy only' : 'record only'}`);
  }
  if (r.warnings.length > 0) { out.push('', 'warnings:'); for (const w of r.warnings) out.push(`  ${w}`); }
  if (r.recordProblems.length > 0) { out.push('', 'record problems (the stream against itself):'); for (const p of r.recordProblems) out.push(`  ${p}`); }
  return `${out.join('\n')}\n`;
}
