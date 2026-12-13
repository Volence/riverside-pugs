import { STAGE5_POPS_BESIDE_BILE, stage5RoundSlice, type Stage5Summary } from './mapiStage5Shadow.js';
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
 * records begin); a ROUND_STAT block is one half. A record is one map and
 * holds BOTH halves, so a block is compared with the one stat round of its
 * half, not with the record: selectRoundStat() cuts the record side down
 * (stage5RoundSlice), or adds all blocks up against all counted rounds.
 *
 * Totals lines print every key they carry, a zero too, so a key that no
 * totals line carries was not stated by the source (the 10 second LIVESTAT
 * line has a subset of the keys). Such a key is not compared when the
 * caller passes `stated` (LegacyStats.totalsKeys). ROUND_STAT lines carry
 * nonzero keys only: there a missing key is a zero.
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
    'biles_landed', 'survivors_biled', 'tank_rocks_landed', 'times_skeeted', 'times_deadstopped'].map(skill),
  { key: 'tongue_clears', cls: 'bounded', source: 'skill_frames', note: 'legacy also credits whoever kills the smoker within 2 seconds after the tongue let go for another reason (pug-match PIN_RELEASE_GRACE); the record credits only a hold that the kill itself ended' },
  { key: 'sikill', cls: 'exact', source: 'round_rows' },
  { key: 'ck', cls: 'exact', source: 'round_rows' },
  { key: 'rev', cls: 'exact', source: 'round_rows' },
  { key: 'tank_damage', cls: 'bounded', source: 'round_rows', note: 'legacy adds the damage each hurt event reports, so the overkill of the hit that kills the tank and what lands on the dying tank count; the row counts applied health damage only' },
  { key: 'sidmg', cls: 'bounded', source: 'round_rows', note: 'legacy credits a kill with the health it last saw on the victim, which is the applied damage or more; the row counts applied health damage only' },
  { key: 'ff', cls: 'bounded', source: 'round_rows', note: 'legacy counts damage a survivor deals to themselves; the row counts damage to teammates only' },
  { key: 'damage_as_si', cls: 'bounded', source: 'round_rows', note: 'legacy adds the damage each hurt event reports, the row applied health damage. Both include damage to an incapacitated survivor (legacy dmg_to_incapped is a part of damage_as_si, not an addition); on the canary the two agree for hunter and tank damage and legacy is the larger for a tongue' },
  { key: 'boom_successes', cls: 'loose', source: 'round_rows', note: 'legacy counts once per boomer life, a proxy bile included; the row counts each vomit that covered a survivor' },
  { key: 'boomed_vomit', cls: 'absent', source: null, note: 'the row credits the survivor who was covered (boomed_by_vomit), legacy the boomer: only the sum over all players is comparable' },
  { key: 'boomed_proxy', cls: 'absent', source: null, note: 'the row credits the survivor who was covered (boomed_by_proxy), legacy the boomer: only the sum over all players is comparable' },
  ...['tank_punches', 'boomer_spawns', 'dmg_as_hunter', 'dmg_as_smoker', 'dmg_as_boomer', 'dmg_as_tank', 'dmg_to_incapped', 'quad_caps', 'times_quadded']
    .map((key): ParityKey => ({ key, cls: 'absent', source: null, note: 'the Stage 5 stat stream has no such number' })),
];

const KEY = new Map(PARITY_KEYS.map((k) => [k.key, k]));
/**
 * The per weapon keys of a ROUND_STAT line (plugin/pug-roundstats.inc):
 * w_<weapon>_sidmg, _tankdmg, _sikill and _cikill split the half's sidmg,
 * tank_damage, sikill and ck by the weapon that did it. The stream has no
 * per weapon number, so they are not comparable; they are listed as four
 * sums, each beside the legacy total of the key it splits.
 */
const WEAPON_KEY = /^w_[a-z0-9_]+_(sidmg|tankdmg|sikill|cikill)$/;
const WEAPON_SPLITS: Readonly<Record<string, string>> = { sidmg: 'sidmg', tankdmg: 'tank_damage', sikill: 'sikill', cikill: 'ck' };
/** Counted by the record only: no legacy key of that meaning. */
export const PARITY_RECORD_ONLY_KEYS: readonly string[] = ['special_shoves', 'boomer_pop_stops', 'bhop_streaks', 'car_alarms', STAGE5_POPS_BESIDE_BILE];
/**
 * boomer_pops, legacy against record. l4d2_skill_detect gives a pop only while boomer_exploded says no survivor
 * wears bile (splashedbile, the game's count of everybody who is covered, another boomer's bile included) and no
 * player_now_it named this boomer. The record's writer since the final review fixes of 13 December 2026 asks what
 * this boomer's own vomit and blast did. So the two can differ by one per kill, in two ways:
 *   record + 1  a clean kill while another source's bile was still on a survivor. The record says so itself (the
 *               pop's own record.boomer_explode has splashed 1): such pops are left out of the compared number
 *               and listed as the record only key boomer_pops_beside_bile, so the key stays exact.
 *   legacy + 1  his vomit landed only on survivors who were covered already (no new player_now_it) and their bile
 *               had run out when he died. Rare, and nothing in the record marks it: it shows as a mismatch to be
 *               read by hand.
 * A record of an older writer has no pop beside splashed 1, so nothing is left out there.
 */
const POPS_NOTE = 'pop(s) beside another source\'s bile left out: l4d2_skill_detect refuses a pop while boomer_exploded says splashedbile, which counts every covered survivor (record only key boomer_pops_beside_bile)';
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
  /**
   * Every count key a SKILL, STAT or LIVESTAT line carried. Those lines
   * print each key they carry, a zero too, so a key in none of them was not
   * stated by this source; it is not a zero. (The 10 second LIVESTAT line
   * has a curated subset: no clears, insta_clears, pounce_damage_high or
   * tongue_clears. The full set comes once at the map's end and in the dump.)
   * A ROUND_STAT line is the other way round: nonzero keys only.
   */
  totalsKeys: Set<string>;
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
  const out: LegacyStats = { totals: new Map(), rounds: [], totalsKeys: new Set(), lines: { skill: 0, stat: 0, livestat: 0, roundStat: 0, roundStatsEnd: 0, ignored: 0, malformed: 0 } };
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
    for (const k of Object.keys(stats)) out.totalsKeys.add(k);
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

/** The ROUND_STAT blocks added up, key by key: the legacy counts of every half the blocks cover. */
export function legacyBlockSum(blocks: readonly LegacyRoundBlock[]): LegacyCounters {
  const out: LegacyCounters = new Map();
  for (const b of blocks) {
    for (const [id, c] of b.players) {
      const t = out.get(id) ?? {};
      for (const [k, n] of Object.entries(c)) t[k] = (t[k] ?? 0) + n;
      out.set(id, t);
    }
  }
  return out;
}

/** One counted stat round of one of the records given: `round` is its index in that record's `rounds`. */
export interface ParityRound { record: number; round: number; half: number | null; closed: Stage5Summary['rounds'][number]['closed'] }

/**
 * The counted stat rounds of the records, in play order. A record of a map
 * holds one a half (and one more for every restart); the stretch between
 * two rounds, where nothing is counted, is not one of them.
 */
export function stage5CountedRounds(records: readonly Stage5Summary[]): ParityRound[] {
  const out: ParityRound[] = [];
  records.forEach((r, i) => { for (const round of r.rounds) if (round.counted) out.push({ record: i, round: round.index, half: round.half, closed: round.closed }); });
  return out;
}

const roundName = (r: ParityRound, many: boolean) => `${many ? `record ${r.record + 1} ` : ''}round ${r.round} (${r.half === null ? 'before the first round start' : `half ${r.half + 1}`}, ${r.closed})`;

export interface RoundStatSelection {
  /** The records cut down to the rounds chosen (stage5RoundSlice); a record with no chosen round is left out. */
  records: Stage5Summary[];
  legacy: LegacyCounters;
  /** False when a block chosen says sd=0; null when no block says. */
  skillDetect: boolean | null;
  /** The rounds the record side is counted from. */
  rounds: ParityRound[];
  /** What was chosen and what could not be checked: goes to the report's warnings. */
  notes: string[];
}

/**
 * The two sides of a ROUND_STAT comparison: one legacy block against the one
 * record round of the same half, or all the blocks added up against all the
 * counted rounds.
 *
 * A ROUND_STAT block is one half's own counts. A record is one map, so it
 * holds BOTH halves (canary match 1480: one record, rounds of half 1 and of
 * half 2). Comparing a block with a whole record sets one half against two
 * and reports the other half's players as mismatched from 0; the record side
 * must be cut to the round of the block's half.
 *
 *   block n        the n-th block of the legacy text (1 is the first). Its
 *                  round is the counted round with the block's half. When
 *                  several rounds have that half (several maps' records, or
 *                  a restarted round), the j-th block of the half pairs with
 *                  the j-th such round if there are as many of the one as of
 *                  the other; otherwise `recordRound` must say which.
 *   'all'          every block added up, against every counted round.
 *   recordRound    with a block number: the k-th counted round of the
 *                  records in play order (1 is the first), whatever its half.
 *
 * Returns `{ error }` when the choice cannot be made; nothing is guessed.
 */
export function selectRoundStat(
  records: readonly Stage5Summary[], blocks: readonly LegacyRoundBlock[], block: number | 'all', recordRound?: number,
): RoundStatSelection | { error: string } {
  const counted = stage5CountedRounds(records);
  const many = records.length > 1;
  const listing = counted.length === 0 ? 'the record side has no counted round' : `counted rounds: ${counted.map((r, i) => `${i + 1} = ${roundName(r, many)}`).join('; ')}`;
  const cut = (rounds: ParityRound[]): Stage5Summary[] =>
    records.flatMap((r, i) => {
      const idx = rounds.filter((x) => x.record === i).map((x) => x.round);
      return idx.length > 0 ? [stage5RoundSlice(r, idx)] : [];
    });
  const notes: string[] = [];

  if (block === 'all') {
    if (blocks.length === 0) return { error: 'the legacy text has no ROUND_STAT block' };
    if (recordRound !== undefined) return { error: 'a record round goes with one block, not with all of them' };
    if (counted.length === 0) return { error: listing };
    const lh = blocks.map((b) => b.half).join(','), rh = counted.map((r) => (r.half === null ? '?' : r.half + 1)).join(',');
    if (lh !== rh) notes.push(`the ${blocks.length} ROUND_STAT block(s) name halves ${lh}, the ${counted.length} counted round(s) of the record side are halves ${rh}: the two sides may not cover the same span`);
    blocks.forEach((b, i) => { if (!b.closed) notes.push(`ROUND_STAT block ${i + 1} has no ROUND_STATS_END: it may be cut short`); });
    notes.push(`compared: all ${blocks.length} ROUND_STAT block(s) added up, with ${counted.length} counted round(s)`);
    const sd = blocks.some((b) => b.skillDetect === false) ? false : blocks.some((b) => b.skillDetect === true) ? true : null;
    return { records: cut(counted), legacy: legacyBlockSum(blocks), skillDetect: sd, rounds: counted, notes };
  }

  const b = blocks[block - 1];
  if (!Number.isInteger(block) || block < 1 || !b) return { error: `the legacy text has ${blocks.length} ROUND_STAT block(s), no block ${block}` };
  let pick: ParityRound | undefined;
  if (recordRound !== undefined) {
    pick = counted[recordRound - 1];
    if (!Number.isInteger(recordRound) || recordRound < 1 || !pick) return { error: `no counted round ${recordRound}; ${listing}` };
    if (pick.half !== b.half - 1) notes.push(`ROUND_STAT block ${block} names half ${b.half}, the chosen ${roundName(pick, many)} does not: compared as asked`);
  } else {
    const same = counted.filter((r) => r.half === b.half - 1);
    if (same.length === 1) pick = same[0];
    else if (same.length === 0) return { error: `ROUND_STAT block ${block} is half ${b.half}, and no counted round of the record side is that half; ${listing}` };
    else {
      const ofHalf = blocks.filter((x) => x.half === b.half);
      if (ofHalf.length !== same.length) {
        return { error: `ROUND_STAT block ${block} is half ${b.half}; ${same.length} counted rounds are that half and the legacy text has ${ofHalf.length} block(s) of it, so the pairing is not clear: name the round (record round); ${listing}` };
      }
      pick = same[ofHalf.indexOf(b)];
      const j = ofHalf.indexOf(b) + 1;
      notes.push(`${same.length} counted rounds are half ${b.half}: block ${block} is number ${j} among the blocks of that half and was paired with number ${j} among those rounds`);
    }
  }
  if (!b.closed) notes.push(`ROUND_STAT block ${block} has no ROUND_STATS_END: it may be cut short`);
  notes.push(`compared: ROUND_STAT block ${block} (half ${b.half}) with ${roundName(pick, many)}`);
  return { records: cut([pick]), legacy: b.players, skillDetect: b.skillDetect, rounds: [pick], notes };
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

/** `legacy` is null when the legacy source does not state the key at all (ParityInput.stated). */
export interface ParityTotal { key: string; legacy: number | null; record: number | null; note: string }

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
  /**
   * The keys the legacy source states, for a source that prints a zero
   * (SKILL, STAT and LIVESTAT totals: LegacyStats.totalsKeys). A key outside
   * the set is not compared: the source did not say 0, it said nothing.
   * Leave it out for ROUND_STAT counters, which carry nonzero keys only.
   */
  stated?: ReadonlySet<string>;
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
      if (input.stated && !input.stated.has(def.key)) continue;
      const l = lg[def.key] ?? 0;
      // boomer_pops: without the pops the legacy detector refuses (POPS_NOTE)
      const beside = (m: Map<string, Record<string, number>>) => (def.key === 'boomer_pops' ? m.get(id)?.[STAGE5_POPS_BESIDE_BILE] ?? 0 : 0);
      const skillOf = (m: Map<string, Record<string, number>>) => (m.get(id)?.[def.key] ?? 0) - beside(m);
      const rec = def.source === 'skill_frames' ? skillOf(skills) : rows.get(id)?.[def.key] ?? 0;
      if (l === 0 && rec === 0) continue;
      const item: ParityItem = { steamid: id, name: names.get(id) ?? null, key: def.key, legacy: l, record: rec, source: def.source };
      const left = def.source === 'skill_frames' ? beside(skills) : 0;
      if (l === rec) { matched.push(left > 0 ? { ...item, note: `${left} ${POPS_NOTE}` } : item); continue; }
      const notes: string[] = [];
      if (left > 0) notes.push(`${left} ${POPS_NOTE}`);
      if (!legacy.has(id)) notes.push('no legacy line names this player');
      else if (!recordIds.has(id)) notes.push('the record names no such player');
      if (def.source === 'skill_frames') {
        const other = (['live', 'round', 'all'] as const).filter((s) => s !== scope && skillOf(byScope[s]) === l && (s !== 'live' || allPhase));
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
  if (input.stated) {
    // Keys the legacy lines never carried: said by the record only, so not a mismatch from 0.
    for (const def of PARITY_KEYS) {
      if (def.cls === 'absent' || !def.source || input.stated.has(def.key)) continue;
      if (!skillDetect && statDef(def.key)?.needsSkillDetect) continue;
      let n = 0;
      for (const [who, c] of def.source === 'skill_frames' ? skills : rows) if (isSteamId(who)) n += c[def.key] ?? 0;
      if (n !== 0) notComparable.push({ key: def.key, legacy: null, record: n, note: 'no legacy line given carries this key (the 10 second LIVESTAT line has a subset of the keys; the full set comes at the map end and in the dump): not stated, so not compared' });
    }
  }
  const unknown = new Set<string>();
  const weapon: Record<string, number> = {};
  for (const c of legacy.values()) {
    for (const [k, n] of Object.entries(c)) {
      const w = WEAPON_KEY.exec(k);
      if (w) weapon[w[1]] = (weapon[w[1]] ?? 0) + n;
      else if (!KEY.has(k)) unknown.add(k);
    }
  }
  for (const suffix of Object.keys(WEAPON_SPLITS)) {
    if (weapon[suffix] === undefined) continue;
    const of = WEAPON_SPLITS[suffix], whole = legacyTotal(of);
    notComparable.push({
      key: `w_*_${suffix}`, legacy: weapon[suffix], record: null,
      note: `the per weapon split of legacy ${of} (ROUND_STAT only); the Stage 5 stat stream has no per weapon number. Legacy ${of} is ${whole} in all: ${weapon[suffix] === whole ? 'the split adds up to it' : 'the split does not add up to it'}`,
    });
  }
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
    for (const n of r.notComparable) out.push(`  ${n.key}: ${n.legacy === null ? 'legacy not stated' : `legacy total ${n.legacy}`}${n.record === null ? '' : `, record total ${n.record}`}  [${n.note}]`);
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
