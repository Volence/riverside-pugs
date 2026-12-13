import { HANDLE_NONE, playerIdentities, type MapiPlayerIdentity, type MapiRecord } from './mapiRecord.js';
import {
  CLASS_KIND, PIN_END_REASON, PIN_KIND, SKILL_WEAPON, STATS_CAUSE, checkStage5Schema, stage5EnumName, stage5FrameOf,
  usercmdFlagNames, type Stage5AnyFrame, type Stage5Fields, type Stage5Frame, type Stage5Name, type Stage5SchemaCheck,
} from './mapiStage5.js';

/**
 * Shadow projection of the Stage 5 stat stream (src/mapiStage5.ts) of one
 * match record: what the 23 frames say about the map, in the shape the rest
 * of PUG thinks in. Skill counts per player in the legacy stat keys
 * (src/statKeys.ts), the stat rounds with their player rows and totals, the
 * pin intervals, and one telemetry summary per player from the usercmd
 * windows.
 *
 * SHADOW DATA. The signed PUG feed and the sm_pug_dump stay the authority
 * (docs/mapi-shadow-ingest.md). This module is pure: no database, no network,
 * no writes, and nothing it returns feeds a score, a rating or a result.
 *
 * The rules it follows are the writer's (l4d-source
 * src/game/server/mapi/stage5_round_rules.h and stage5_usercmd_rules.h, API 1.1):
 *
 * Stat rounds. The stat book is open from the record's start and from every
 * round start; it closes at the round's end and at the record's stop, with
 * one record.player_round_stats per counted player and then one
 * record.round_stats (cause round_end or record_stop). Between a close and
 * the next round start nothing is counted, though skill and pin frames are
 * still written. A live round also writes its running totals about every 30
 * seconds (cause checkpoint). So within a round a later row of the same
 * player REPLACES an earlier one; rows are never added to each other.
 *
 * Departed players. When a player leaves and another takes their client slot,
 * the leaver's row is written once with cause player_left, at the moment the new
 * player is first counted, and its counts stay in the round's totals. The
 * new player has another entity handle, so rows are kept per handle: the
 * player_left row and the new player's row sit side by side and are each
 * counted once. A person who reconnects into the round has two handles and
 * therefore two rows; per person they are summed.
 *
 * Pins. Every record.pin_start has exactly one record.pin_end with the same
 * kind and victim, whose start_tick is the pin_start's tick. A hold whose
 * victim or pinner hands the body to another player ends with reason other
 * and begins again for the new player on the same tick: one hold, two
 * intervals, counted once in the round's pin count.
 *
 * The live boundary (the writer since the canary hotfix, stage5_round_rules.h
 * promises 4 and 5). A round counts only once it is live: the rows take
 * nothing before that, while every frame is still written when its fact
 * happens. A pounce or tongue hold keeps its whole interval in its two
 * frames; the round counts it as one pin when it is open at the live moment
 * or begins after it, and counts its ticks from max(its start, the live
 * tick) to its end. The writer before the hotfix (canary matches 1479 and
 * 1480) counted a round from its start. Which of the two rules a record
 * follows is read from its build id, else from its rows (Stage5StatScope).
 *
 * Usercmd windows. One frame per human per 128 ticks in which they sent a
 * packet; a window cut short (the record's stop, another player in the slot,
 * a silence, a command number reset) is written too and is shorter.
 */

/** The legacy stat keys a Stage 5 skill frame feeds (src/statKeys.ts and plugin/pug-stats.inc), plus four the stream
 *  counts and the plugins never did (`special_shoves`, `boomer_pop_stops`, `bhop_streaks`, `car_alarms`). */
export type Stage5Counters = Record<string, number>;

export interface Stage5Player {
  /** The decimal SteamID64 of a human; `bot:0x<handle>` for a bot; `handle:0x<handle>` when the record names nobody for the handle. */
  key: string;
  steamId64: string | null;
  bot: boolean;
  name: string;
}

export interface Stage5SkillEvent {
  frame: Stage5AnyFrame;
  tick: number;
  /** Index into Stage5Summary.rounds. */
  round: number;
  /** The frame lies in an open stat round (false: between a round's end and the next round's start). */
  inRound: boolean;
  /** The match phase was live (a survivor had left the start area); null when the record has no phase frames. */
  live: boolean | null;
  /** What it adds to whom, in legacy keys. */
  credits: { player: Stage5Player; key: string; n: number }[];
}

export type Stage5RowFields = Stage5Fields<'record.player_round_stats'>;
export type Stage5TotalFields = Stage5Fields<'record.round_stats'>;

export interface Stage5PlayerRow {
  player: Stage5Player;
  handle: number;
  slot: number;
  team: number;
  cause: number;
  causeName: string;
  /** Cause player_left: another player has the slot now; this row is final for the round. */
  departed: boolean;
  tick: number;
  /** Position of the frame in the file. */
  index: number;
  fields: Stage5RowFields;
}

export type Stage5RoundClose =
  /** Closed by a record.round_stats with cause round_end. */
  | 'round_end'
  /** Closed by a record.round_stats with cause record_stop. */
  | 'record_stop'
  /** The stat round ended and nothing had been counted in it, so the writer wrote no totals. */
  | 'quiet'
  /** Not closed in the file: a partial file, a live feed, or frames dropped at the size limit. */
  | 'open';

/** How a round's rows are held against its frames. */
export type Stage5StatRule =
  /** The writer since the canary hotfix: a round counts from the moment it went live. */
  | 'live'
  /** The writer before it (canary matches 1479 and 1480): a round counts from its start. */
  | 'round';

export interface Stage5StatScope {
  rule: Stage5StatRule;
  /**
   * What decided the rule: the header's build id (STAGE5_ROUND_RULE_BUILDS), the caller's option, the rows (a round
   * of the record fits only that rule), or nothing: the rows fit both rules, or neither, and the rule is `live`.
   */
  by: 'build' | 'option' | 'rows' | 'default';
}

export interface Stage5Options {
  /**
   * The rule the rows are checked with. `auto` (the default) takes `round` for a build known to be from before the
   * hotfix, else `live`, and falls back to `round` when a round's rows fit that rule exactly and not the live one
   * (a capture of an older writer whose build is not listed). `live` and `round` check with that rule only.
   */
  statRule?: 'auto' | Stage5StatRule;
}

export interface Stage5Round {
  index: number;
  /** From the record.round_start the stat round began with (0-based half, as the record counts); null for the stretch
   *  from the record's start to the first round start, and for a stretch between two rounds. */
  half: number | null;
  round: number | null;
  startTick: number | null;
  /** False: the stretch between a round's end and the next round's start, where nothing is counted. */
  counted: boolean;
  closed: Stage5RoundClose;
  /** The tick of the closing record.round_stats; null while open or quiet. */
  closeTick: number | null;
  /** The rows in force: the latest row of each entity handle, the player_left rows among them. */
  rows: Stage5PlayerRow[];
  /** The latest record.round_stats of the round (the closing one once closed, else the last checkpoint). */
  totals: Stage5TotalFields | null;
  totalsCause: string | null;
  /** The rows in force summed per person (a person who reconnected has two rows). */
  byPlayer: Map<string, { player: Stage5Player; rows: number; fields: Stage5RowFields }>;
  /** Skill counts of the round from the skill frames, per person, in legacy keys. */
  skill: Map<string, Stage5Counters>;
  /** Pounce and tongue holds begun in the round, a hand over counted once: the raw timeline, whatever the phase. */
  pinsBegun: number;
  /** The holds the round counts under the record's rule (what record.round_stats pins is held against): under
   *  `round` it is pinsBegun, under `live` the holds open at the live moment or begun after it. */
  pinsCounted: number;
  /** The tick the round went live on, from the record.match_phase_change frames; null when it did not, when the
   *  phase read live as the round opened, and when the record has no phase frames. */
  liveTick: number | null;
  /** How the round's rows, totals and frames disagree with each other; empty when they agree. */
  problems: string[];
}

export interface Stage5PinInterval {
  kind: number;
  kindName: string;
  attacker: Stage5Player | null;
  victim: Stage5Player | null;
  attackerHandle: number;
  victimHandle: number;
  attackerClass: number;
  startTick: number;
  /** Null while the hold is open (no record.pin_end in the file yet). */
  endTick: number | null;
  lengthTicks: number | null;
  chokeTicks: number | null;
  reason: number | null;
  reasonName: string | null;
  /** Who ended it; null when nobody, and while open. */
  by: Stage5Player | null;
  /** This interval continues a hold another player's body began (the hand over's second pin_start). */
  continued: boolean;
  /** Index into Stage5Summary.rounds of the round the pin_start lies in. */
  round: number;
  startIndex: number;
  endIndex: number | null;
}

export interface Stage5UsercmdSummary {
  player: Stage5Player;
  windows: number;
  /** Windows shorter than the regular 128 ticks: cut at the record's stop or when the stream broke. */
  partialWindows: number;
  ticks: number;
  packets: number;
  cmds: number;
  cmdsOverBudget: number;
  maxBurst: number;
  longestStallTicks: number;
  dropped: number;
  fakeLoss: number;
  missedCmdnums: number;
  tickcountOffMin: number;
  tickcountOffMax: number;
  tickcountRepeats: number;
  angleDeltaMax: number;
  angleSnaps: number;
  pitchOutOfRange: number;
  attackPresses: number;
  jumpPresses: number;
  /** Windows that carry a net sample (the player was still in the slot when the window was written). */
  netSamples: number;
  pingMsAvg: number | null;
  pingMsMax: number | null;
  lossAvg: number | null;
  lossMax: number | null;
  chokeAvg: number | null;
  chokeMax: number | null;
  /** The interpolation time of the last net sample. */
  lerpMs: number | null;
  jitterMsAvg: number | null;
  jitterMsMax: number | null;
  /** Every flag bit any window set. */
  flags: number;
  /** Windows per flag name (record.usercmd_window_flag). */
  flagWindows: Record<string, number>;
  firstTick: number;
  lastTick: number;
}

export interface Stage5Cutoff {
  /** The tick of the first record.overflow: frames after it were refused at the size limit. */
  tick: number;
  limit: number;
  droppedFrames: number;
  droppedBytes: number;
  /** The closing record.overflow (final 1) with the totals was read. */
  final: boolean;
}

export interface Stage5Summary {
  /** The schema lists the Stage 5 rows (false: a record from before API 1.1). */
  present: boolean;
  schema: Stage5SchemaCheck;
  status: MapiRecord['completeness']['status'];
  /** record.end of a complete file. */
  end: { reason: number; reasonName: string } | null;
  /** record.overflow: the record was cut at its size limit. Everything before the cut is intact; rounds and holds
   *  open at the cut have no end in the file. */
  cutoff: Stage5Cutoff | null;
  /** The file is whole and nothing was dropped: every round is closed and every hold has its end. */
  whole: boolean;
  tickInterval: number | null;
  frames: number;
  /** Stage 5 frames per row name. */
  frameCounts: Partial<Record<Stage5Name, number>>;
  players: Map<string, Stage5Player>;
  skillEvents: Stage5SkillEvent[];
  rounds: Stage5Round[];
  pins: Stage5PinInterval[];
  /** A pin_end with no pin_start, a start_tick or length that does not fit its pin_start, a second open hold of a
   *  kind on one victim, and (whole file only) a pin_start with no pin_end. */
  pinFaults: string[];
  usercmd: Map<string, Stage5UsercmdSummary>;
  /** How the record's writer booked fake_loss, what decided it, and the windows that carry more of it than they dropped. */
  usercmdFakeLoss: Stage5FakeLossScope;
  /** Whether the record carries record.match_phase_change frames (the live scope needs them). */
  phaseKnown: boolean;
  /** The rule the rounds' rows were checked with, and what decided it. */
  scope: Stage5StatScope;
  /** Skill counts of the whole file from the skill frames, per person, in three scopes. */
  skill: {
    /** Every skill frame. */
    all: Map<string, Stage5Counters>;
    /** Frames in an open stat round: the scope record.player_round_stats counts in. */
    round: Map<string, Stage5Counters>;
    /** Frames in an open stat round while the match phase was live. */
    live: Map<string, Stage5Counters>;
  };
  /** The rows of every counted round summed per person, as legacy keys (core counters and the skill counters the row carries). */
  rowTotals: Map<string, Stage5Counters>;
  /** Frames not taken, a schema in conflict, rows that do not add up. */
  problems: string[];
}

/** Regular length of a usercmd window in server ticks. */
export const STAGE5_USERCMD_WINDOW_TICKS = 128;
/** match.phase_kind numbers (api/match.toml). */
const PHASE_LIVE = 4;
const PHASE_PAUSED = 5;
/** The phase frame is written by a poll that runs once a tick, before the game's own step of that tick: a change
 *  shows in the file at most this many ticks after it happened (canary match 1480: round start at tick 64272, its
 *  phase frame at 64273). */
const PHASE_POLL_LAG_TICKS = 2;
/** The facts of the two ticks before a live frame that are tried as the live moment (liveMoments); a real round has a handful. */
const LIVE_WINDOW_MAX = 64;

/**
 * The commits of the server builds whose rows count a round from its start, not from its live tick: the image of
 * the first 8 player canary (matches 1479 and 1480, Riverside #5, 2026-12-13). The hotfix after it changed no
 * schema row and no API version, so the build id is the one thing in a header that tells the two writers apart.
 */
export const STAGE5_ROUND_RULE_BUILDS: readonly string[] = ['73d5728b3a38c807155a5cf2390d3c90613f5017'];

/** `round` for a record.header build id that names one of STAGE5_ROUND_RULE_BUILDS, else null (not known). */
export function stage5BuildRule(buildId: string | null | undefined): Stage5StatRule | null {
  const commit = /\b[0-9a-f]{40}\b/.exec(buildId ?? '');
  return commit && STAGE5_ROUND_RULE_BUILDS.includes(commit[0]) ? 'round' : null;
}

/**
 * How a writer booked record.usercmd_window fake_loss. The row says it is a part of dropped ("of those, the part
 * the sequence check found to be made up"): `part_of_dropped`, the rule of every build but the listed ones. The
 * first two canary images booked the sequence check's whole disparity instead (`sequence_disparity`): a client that
 * sends packets with no new command runs its sequence number ahead with nothing dropped, so a window could say
 * fake_loss 11 beside dropped 0 (final review of 13 December 2026, finding 2: six such windows, 36 units).
 */
export type Stage5FakeLossRule = 'part_of_dropped' | 'sequence_disparity';

export interface Stage5FakeLossScope {
  rule: Stage5FakeLossRule;
  /** `build`: the header's build id is one of STAGE5_RAW_FAKE_LOSS_BUILDS. `default`: any other header. */
  by: 'build' | 'default';
  /** Windows with fake_loss above dropped. Under `part_of_dropped` each is also a problem; under
   *  `sequence_disparity` they are the writer's known fault, and the sums of fakeLoss include them. */
  overDropped: number;
}

/**
 * The commits of the server builds that booked the whole sequence disparity as fake_loss: the image of the first 8
 * player canary (every build of STAGE5_ROUND_RULE_BUILDS) and the hotfix image after it (Riverside #5 on 13 December
 * 2026). Like the round rule, the fix changed no schema row and no API version, so the build id is the one thing in
 * a header that tells the writers apart. A header that names another commit, or none, is read as a fixed writer:
 * the check is on unless a record is known to be old.
 */
export const STAGE5_RAW_FAKE_LOSS_BUILDS: readonly string[] = [
  ...STAGE5_ROUND_RULE_BUILDS,
  '80bf72f86637c539c4e807c936de042bb88e1eee',
];

/** The fake_loss rule of a record.header build id. */
export function stage5FakeLossRule(buildId: string | null | undefined): Pick<Stage5FakeLossScope, 'rule' | 'by'> {
  const commit = /\b[0-9a-f]{40}\b/.exec(buildId ?? '');
  return commit && STAGE5_RAW_FAKE_LOSS_BUILDS.includes(commit[0]) ? { rule: 'sequence_disparity', by: 'build' } : { rule: 'part_of_dropped', by: 'default' };
}

const hex = (h: number) => `0x${(h >>> 0).toString(16).padStart(8, '0')}`;

// ---------------------------------------------------------------------------
// Who a handle is
// ---------------------------------------------------------------------------

class Identities {
  private byHandle = new Map<number, MapiPlayerIdentity[]>();
  readonly seen = new Map<string, Stage5Player>();

  constructor(ids: MapiPlayerIdentity[]) {
    for (const id of ids) {
      let l = this.byHandle.get(id.player);
      if (!l) this.byHandle.set(id.player, (l = []));
      l.push(id);
    }
  }

  /**
   * The player a handle named for a frame at file position `index`: the
   * latest record.player_identity of the handle before it. A human whose id
   * was not known yet in that frame (steamid 0, not a bot: before they were
   * authorized, or the frame of the disconnect) takes the id from the
   * nearest earlier frame of the same handle that has one, else the nearest
   * later one. Null for the none handle.
   */
  resolve(handle: number, index: number): Stage5Player | null {
    if (handle === HANDLE_NONE) return null;
    const l = this.byHandle.get(handle);
    let p: Stage5Player;
    if (!l || l.length === 0) {
      p = { key: `handle:${hex(handle)}`, steamId64: null, bot: false, name: '' };
    } else {
      let at = -1;
      for (let i = 0; i < l.length && l[i].index < index; i++) at = i;
      if (at < 0) at = 0; // named only later in the file: still the same entity
      let pick = l[at];
      if (!pick.bot && pick.steamId64 === '0') {
        let found: MapiPlayerIdentity | undefined;
        for (let i = at - 1; i >= 0 && !found; i--) if (l[i].steamId64 !== '0') found = l[i];
        for (let i = at + 1; i < l.length && !found; i++) if (l[i].steamId64 !== '0') found = l[i];
        if (found) pick = found;
      }
      if (pick.steamId64 !== '0') p = { key: pick.steamId64, steamId64: pick.steamId64, bot: false, name: pick.name };
      else if (pick.bot) p = { key: `bot:${hex(handle)}`, steamId64: null, bot: true, name: pick.name };
      else p = { key: `handle:${hex(handle)}`, steamId64: null, bot: false, name: pick.name };
    }
    const known = this.seen.get(p.key);
    if (known) return known;
    this.seen.set(p.key, p);
    return p;
  }
}

// ---------------------------------------------------------------------------
// Skill frames to legacy keys
// ---------------------------------------------------------------------------

const WEAPON_KEY: Readonly<Record<number, string>> = {
  [SKILL_WEAPON.shotgun]: 'skeets_shotgun', [SKILL_WEAPON.sniper]: 'skeets_sniper', [SKILL_WEAPON.melee]: 'skeets_melee',
};

/**
 * The actualDamage l4d2_skill_detect hands to OnHunterHighPounce for a
 * landed pounce, which pug-match adds to pounce_damage_high whatever the
 * height was: the distance formula ((distance - min) / (max - min)) *
 * maxBonus + 1, held to [0, maxBonus + 1] and floored. The frame's
 * calc_damage is that formula before the floor (stage5_skill_rules.h
 * PounceJudge), so the legacy number is its floor.
 *
 * It is NOT the frame's `damage`. The game deals at least 1 damage for any
 * landed pounce, while the formula gives 0 for a lunge shorter than the
 * minimum range (300): a point blank pounce has damage 1, calc_damage 0 and
 * adds nothing to the legacy key. From the range's minimum up the two agree
 * (canary match 1480: damage 23, calc_damage 23.63, legacy 23).
 */
export function stage5LegacyPounceDamage(calcDamage: number): number {
  return Number.isFinite(calcDamage) && calcDamage > 0 ? Math.floor(calcDamage) : 0;
}

/** sm_skill_instaclear_time's default, which pug-match reads (plugin/pug-stats.inc InstaClearTime). */
export const STAGE5_INSTA_CLEAR_SECONDS = 0.75;

/** What a skill frame's legacy credit depends on beside the frame itself. */
export interface Stage5CreditContext {
  /** Seconds a server tick lasts (the record header's); null or absent when not known. */
  tickInterval?: number | null;
  /** The record.pin_end the frame was written right after (a record.skill_special_clear follows the end of its hold). */
  pinEnd?: Stage5Fields<'record.pin_end'> | null;
  /** The record.boomer_explode before the frame (a record.skill_boomer_pop is written right after its boomer's). */
  boomerExplode?: Stage5BoomerExplode | null;
}

/** The fields of record.boomer_explode (api/record_wave3.toml, 0x1709) a pop is read beside. `splashed` is the
 *  game's own count: some living survivor wore bile when the boomer died, whoever covered him. */
export interface Stage5BoomerExplode { tick: number; boomer: number; splashed: number }

/** The key of a pop the legacy detector cannot have counted (stage5PopBesideBile). Not a legacy key. */
export const STAGE5_POPS_BESIDE_BILE = 'boomer_pops_beside_bile';

/**
 * A pop the legacy detector refuses. l4d2_skill_detect gives no pop while boomer_exploded says splashedbile, and
 * that flag is the game's count of every survivor who wears bile at that moment, another boomer's bile included.
 * The stream asks what this boomer's own bile did (the writer since the final review fixes of 13 December 2026),
 * so it can write a pop beside splashed 1: a clean kill while somebody else's bile was still about. Read from the
 * record itself: the pop's own record.boomer_explode (same tick, same boomer) says splashed. An older writer never
 * wrote such a pair, and a record without the event row counts every pop as before.
 */
export function stage5PopBesideBile(f: Stage5Fields<'record.skill_boomer_pop'>, explode?: Stage5BoomerExplode | null): boolean {
  return !!explode && explode.tick === f.tick && explode.boomer === f.boomer && explode.splashed !== 0;
}

/**
 * pug-match's insta_clears (OnSpecialClear): `timeA > 0 && timeA < 0.75`,
 * where timeA is the time since the pounce landed or since the CHOKE began
 * (-1 when the smoker never choked). That is since_pin_ticks. The frame's
 * `instant` is another rule and is not used: for a tongue the writer
 * measures it from the grab (skill detect's own chat report), so a tongue
 * cleared before the choke has instant 1 and is no insta clear to
 * pug-match, and a choke cleared at once after a long drag is one with
 * instant 0. With no tick interval the flag is the fallback, for a pin
 * that had begun.
 *
 * The time is a binary32 number, as in the game (ticks times the float tick
 * interval, kept in a float): the product is rounded to binary32 before the
 * strict compare. In double precision 75 ticks of the 100 Hz interval
 * (0.009999999776482582, the float nearest to 0.01) are 0.7499999832361937,
 * under the line, while the float product is 0.75 exactly, which is not an
 * insta clear. 74 ticks are one at 100 Hz, 75 and 76 are not; 95 are one
 * at 128 Hz, 96 and 97 are not.
 */
export function stage5LegacyInstaClear(f: Stage5Fields<'record.skill_special_clear'>, tickInterval?: number | null): boolean {
  if (f.since_pin_ticks <= 0) return false;
  if (typeof tickInterval === 'number' && tickInterval > 0) return stage5TicksToSeconds(f.since_pin_ticks, tickInterval) < STAGE5_INSTA_CLEAR_SECONDS;
  return f.instant === 1;
}

/** Ticks as seconds the way the game holds them: the interval is a binary32 number and so is the product. */
export function stage5TicksToSeconds(ticks: number, tickInterval: number): number {
  return Math.fround(ticks * Math.fround(tickInterval));
}

/**
 * pug-match's own tongue_clears (Event_PlayerDeath): the KILLER of a smoker
 * is credited when the smoker held a teammate with the tongue and the choke
 * had not begun. A tongue broken by a shove or by damage that left the
 * smoker alive is a clear (skill detect) and no tongue clear. On the record
 * side that is a record.skill_special_clear of a smoker with
 * since_pin_ticks -1 whose record.pin_end, written right before it, has
 * reason cleared_by_kill. Without that pin_end nothing is credited.
 */
export function stage5LegacyTongueClear(f: Stage5Fields<'record.skill_special_clear'>, pinEnd?: Stage5Fields<'record.pin_end'> | null): boolean {
  return f.pinner_class === CLASS_KIND.smoker && f.since_pin_ticks < 0 && !!pinEnd && pinEnd.kind === PIN_KIND.tongue &&
    pinEnd.reason === PIN_END_REASON.cleared_by_kill && pinEnd.tick === f.tick && pinEnd.victim === f.victim && pinEnd.attacker === f.pinner;
}

/**
 * What one skill frame adds, as (handle, legacy key, amount): the counting
 * plugin/pug-stats.inc does from the l4d2_skill_detect forwards, frame for
 * forward. `ctx` carries what two of the keys need beside the frame
 * (insta_clears the tick interval, tongue_clears the pin_end before it).
 */
export function stage5SkillCredits(f: Stage5AnyFrame, ctx: Stage5CreditContext = {}): { handle: number; key: string; n: number }[] {
  const out: { handle: number; key: string; n: number }[] = [];
  const add = (handle: number, key: string, n = 1) => { if (n !== 0) out.push({ handle, key, n }); };
  switch (f.name) {
    case 'record.skill_skeet':
    case 'record.skill_skeet_hurt': {
      // CountSkeet: skeets or team_skeets, the weapon column, the victim's times_skeeted; a hurt skeet also skeets_hurt.
      add(f.v.shooter, f.v.team ? 'team_skeets' : 'skeets');
      const w = WEAPON_KEY[f.v.weapon];
      if (w) add(f.v.shooter, w);
      add(f.v.hunter, 'times_skeeted');
      if (f.name === 'record.skill_skeet_hurt') add(f.v.shooter, 'skeets_hurt');
      break;
    }
    case 'record.skill_skeet_assist': add(f.v.helper, 'skeet_assists'); break;
    case 'record.skill_deadstop': add(f.v.survivor, 'deadstops'); add(f.v.hunter, 'times_deadstopped'); break;
    case 'record.skill_special_shoved': add(f.v.survivor, 'special_shoves'); break;
    case 'record.skill_boomer_pop':
      add(f.v.survivor, 'boomer_pops');
      if (stage5PopBesideBile(f.v, ctx.boomerExplode)) add(f.v.survivor, STAGE5_POPS_BESIDE_BILE);
      break;
    case 'record.skill_boomer_pop_stop': add(f.v.survivor, 'boomer_pop_stops'); break;
    case 'record.skill_witch_crown': add(f.v.survivor, 'crowns'); break;
    case 'record.skill_witch_draw_crown': add(f.v.survivor, 'draw_crowns'); break;
    case 'record.skill_tongue_cut': add(f.v.survivor, 'tongue_cuts'); break;
    case 'record.skill_smoker_self_clear': add(f.v.survivor, 'self_clears'); break;
    case 'record.skill_special_clear':
      add(f.v.clearer, 'clears');
      if (stage5LegacyInstaClear(f.v, ctx.tickInterval)) add(f.v.clearer, 'insta_clears');
      if (stage5LegacyTongueClear(f.v, ctx.pinEnd)) add(f.v.clearer, 'tongue_clears');
      break;
    case 'record.skill_hunter_high_pounce':
      // OnHunterHighPounce: dps_landed only for a high one; pounce_damage_high adds the forward's actualDamage of
      // EVERY landed pounce, which is the distance formula floored (stage5LegacyPounceDamage), not the game's damage.
      if (f.v.high) add(f.v.hunter, 'dps_landed');
      add(f.v.hunter, 'pounce_damage_high', stage5LegacyPounceDamage(f.v.calc_damage));
      break;
    case 'record.skill_rock_skeeted': add(f.v.attacker, 'rock_skeets'); break;
    case 'record.skill_rock_eaten': add(f.v.tank, 'tank_rocks_landed'); break;
    case 'record.skill_vomit_landed':
      if (f.v.survivors > 0) { add(f.v.boomer, 'biles_landed'); add(f.v.boomer, 'survivors_biled', f.v.survivors); }
      break;
    case 'record.skill_bhop_streak': add(f.v.survivor, 'bhop_streaks'); break;
    case 'record.skill_car_alarm': add(f.v.survivor, 'car_alarms'); break;
    default: break;
  }
  return out.filter((c) => c.handle !== HANDLE_NONE);
}

/**
 * One player row as legacy keys: the five core counters of the STAT and
 * LIVESTAT lines and the keys pug-match counts with its own hooks. The
 * skill keys are not taken from a row: a row's skeets, team_skeets and
 * skeeted count full skeets only (the l4dcompstats meaning), while the
 * legacy keys of those names also count a hurt skeet; they come from the
 * skill frames (stage5SkillCredits).
 */
export function stage5RowCounters(r: Stage5RowFields): Stage5Counters {
  return {
    sidmg: r.special_damage, sikill: r.special_kills, ck: r.common_kills, ff: r.ff_damage, rev: r.revives_given,
    tank_damage: r.tank_damage, damage_as_si: r.damage_as_infected, boom_successes: r.boom_successes,
  };
}

/** The row fields the skill frames also give: the stream's own cross-check (stage5RowCredits). */
export const STAGE5_ROW_SKILL_FIELDS = [
  'skeets', 'team_skeets', 'skeeted', 'skeet_assists', 'deadstops', 'deadstopped', 'boomer_pops', 'clears',
  'pounces_landed', 'pounces_eaten', 'dps_landed', 'dps_eaten', 'rocks_landed', 'boom_successes',
] as const satisfies readonly (keyof Stage5RowFields)[];

/**
 * What one skill frame adds to the record.player_round_stats rows, as
 * (handle, row field, 1): the writer bumps the row beside the frame
 * (mapi_stage5_stats.cpp). A hurt skeet counts in no row.
 */
export function stage5RowCredits(f: Stage5AnyFrame): { handle: number; field: (typeof STAGE5_ROW_SKILL_FIELDS)[number] }[] {
  const out: { handle: number; field: (typeof STAGE5_ROW_SKILL_FIELDS)[number] }[] = [];
  const add = (handle: number, field: (typeof STAGE5_ROW_SKILL_FIELDS)[number]) => { if (handle !== HANDLE_NONE) out.push({ handle, field }); };
  switch (f.name) {
    case 'record.skill_skeet': add(f.v.shooter, f.v.team ? 'team_skeets' : 'skeets'); add(f.v.hunter, 'skeeted'); break;
    case 'record.skill_skeet_assist': add(f.v.helper, 'skeet_assists'); break;
    case 'record.skill_deadstop': add(f.v.survivor, 'deadstops'); add(f.v.hunter, 'deadstopped'); break;
    case 'record.skill_boomer_pop': add(f.v.survivor, 'boomer_pops'); break;
    case 'record.skill_special_clear': add(f.v.clearer, 'clears'); break;
    case 'record.skill_hunter_high_pounce':
      add(f.v.hunter, 'pounces_landed'); add(f.v.survivor, 'pounces_eaten');
      if (f.v.high) { add(f.v.hunter, 'dps_landed'); add(f.v.survivor, 'dps_eaten'); }
      break;
    case 'record.skill_rock_eaten': add(f.v.tank, 'rocks_landed'); break;
    case 'record.skill_vomit_landed': add(f.v.boomer, 'boom_successes'); break;
    default: break;
  }
  return out;
}

const bump = (m: Map<string, Stage5Counters>, who: string, key: string, n: number) => {
  let c = m.get(who);
  if (!c) m.set(who, (c = {}));
  c[key] = (c[key] ?? 0) + n;
};

function addFields<T extends Record<string, number>>(into: T, from: T, skip: ReadonlySet<string>): void {
  for (const k of Object.keys(from) as (keyof T & string)[]) {
    if (!skip.has(k)) (into as Record<string, number>)[k] = (into[k] ?? 0) + from[k];
  }
}

/** Row fields that are not counters. */
const ROW_META = new Set(['tick', 'seq', 'player', 'slot', 'team', 'cause']);
/** record.round_stats sum fields and their saturation (the writer's sums stop at the field's largest value). */
const TOTAL_FIELDS: readonly (readonly [keyof Stage5TotalFields & keyof Stage5RowFields, number])[] = [
  ['special_kills', 0xffff], ['common_kills', 0xffff], ['special_damage', 0xffffffff], ['tank_damage', 0xffffffff],
  ['witch_damage', 0xffffffff], ['ff_damage', 0xffffffff], ['damage_as_infected', 0xffffffff], ['incaps', 0xffff],
  ['deaths', 0xffff],
];

// ---------------------------------------------------------------------------
// The projection
// ---------------------------------------------------------------------------

/** A record.round_start: where a round begins, with the frame's position in the file. */
interface RoundStartMark { tick: number; half: number; round: number; index: number }
/** A record.match_phase_change by its position in the file. */
interface PhaseMark { index: number; tick: number; from: number; to: number }
/** One pounce or tongue interval as the round's count sees it. `prev`: the interval it continues (a hand over). */
interface PinPiece { pin: Stage5PinInterval; prev: PinPiece | null }
/** What one skill frame adds to the rows, by its position in the file. */
interface RowFact { index: number; tick: number; credits: { who: string; field: string }[] }

interface OpenRound extends Stage5Round {
  /** handle -> its latest row. */
  byHandle: Map<number, Stage5PlayerRow>;
  /** A record.round_start seen while this round still had frames: the next round begins there. */
  nextStart: RoundStartMark | null;
  /** Rows of the block being read (the rows right before a record.round_stats). */
  block: number;
  blockCause: number;
  hasFrames: boolean;
  /** File position of the record.round_start the round began with; -1 for the stretch from the record's start. */
  openIndex: number;
  /** File position of the closing record.round_stats; null while open or quiet. */
  closeIndex: number | null;
  /** The pounce and tongue intervals begun in the round and those ended in it, in file order. */
  pinStarts: PinPiece[];
  pinEnds: PinPiece[];
  /** The round's skill frames that a row repeats. */
  rowFacts: RowFact[];
}

function newRound(index: number, counted: boolean, start: RoundStartMark | null): OpenRound {
  return {
    index, half: start?.half ?? null, round: start?.round ?? null, startTick: start?.tick ?? null, counted,
    closed: 'open', closeTick: null, rows: [], totals: null, totalsCause: null, byPlayer: new Map(), skill: new Map(),
    pinsBegun: 0, pinsCounted: 0, liveTick: null, problems: [], byHandle: new Map(), nextStart: null, block: 0,
    blockCause: 0, hasFrames: false, openIndex: start?.index ?? -1, closeIndex: null, pinStarts: [], pinEnds: [],
    rowFacts: [],
  };
}

const zeroRow = (): Stage5RowFields => ({} as Stage5RowFields);

/**
 * Projects the Stage 5 frames of a decoded record. Works on a partial file
 * and on the growing prefix of a live feed as well as on a closed file: what
 * is still open is reported open, never guessed closed.
 */
export function projectStage5(rec: MapiRecord, opts: Stage5Options = {}): Stage5Summary {
  const schema = checkStage5Schema(rec.schema);
  const ids = new Identities(playerIdentities(rec));
  const problems: string[] = [];
  if (!schema.ok) problems.push(...schema.notes.map((n) => `schema: ${n}`));

  const rounds: OpenRound[] = [newRound(0, true, null)];
  let cur = rounds[0];
  const skillEvents: Stage5SkillEvent[] = [];
  const pins: Stage5PinInterval[] = [];
  const openPins = new Map<string, Stage5PinInterval>();
  const pinFaults: string[] = [];
  /** The latest pin_end with reason other, for hand over detection. */
  let lastOtherEnd: Stage5PinInterval | null = null;
  /** The pounce and tongue intervals as the rounds count them, by their interval. */
  const pieces = new Map<Stage5PinInterval, PinPiece>();
  /** Every record.match_phase_change of the file, in file order: where each round went live. */
  const phaseLog: PhaseMark[] = [];
  const usercmd = new Map<string, Stage5UsercmdSummary & { pingSum: number; lossSum: number; chokeSum: number; jitterSum: number }>();
  const skillAll = new Map<string, Stage5Counters>();
  const skillRound = new Map<string, Stage5Counters>();
  const skillLive = new Map<string, Stage5Counters>();
  const frameCounts: Partial<Record<Stage5Name, number>> = {};
  let cutoff: Stage5Cutoff | null = null;
  let livePhase = false;
  let phaseKnown = false;
  let frames = 0;
  const tickInterval = rec.header?.tickInterval ?? null;
  /** The latest record.pin_end: a record.skill_special_clear is written right after the end of its hold. */
  let lastPinEnd: Stage5Fields<'record.pin_end'> | null = null;
  /** The latest record.boomer_explode: a record.skill_boomer_pop is written right after its boomer's. */
  let lastBoomerExplode: Stage5BoomerExplode | null = null;
  const fakeLoss: Stage5FakeLossScope = { ...stage5FakeLossRule(rec.header?.buildId), overDropped: 0 };

  const finish = (r: OpenRound, how: Stage5RoundClose) => { r.closed = how; };
  const roll = (counted: boolean, start: OpenRound['nextStart']) => {
    cur = newRound(rounds.length, counted, start);
    rounds.push(cur);
  };
  /** A frame of the stream is about to be put in the current round: move on first when a round start says so. */
  const place = (tick: number) => {
    if (cur.nextStart && tick > cur.nextStart.tick) {
      // The old stretch got no totals: nothing had been counted in it (or it was the stretch between two rounds).
      const start = cur.nextStart;
      if (cur.closed === 'open') finish(cur, 'quiet');
      roll(true, start);
    }
    cur.hasFrames = true;
  };

  for (const f of rec.frames) {
    if (!f.decoded || !f.value) {
      const t = stage5FrameOf(f, schema);
      if (typeof t === 'string') problems.push(t);
      continue;
    }
    // ---- the record's own lifecycle frames
    if (f.name === 'record.round_start') {
      const tick = Number(f.value.tick) || 0;
      const start: RoundStartMark = { tick, half: typeof f.value.half === 'number' ? f.value.half : 0, round: typeof f.value.round === 'number' ? f.value.round : 0, index: f.index };
      if (cur.nextStart && cur.closed === 'open') {
        // A second round start before the first one's round wrote anything: the first was an empty round.
        finish(cur, 'quiet');
        roll(true, cur.nextStart);
      }
      if (!cur.hasFrames && cur.startTick === null && cur.closed === 'open') {
        cur.half = start.half; cur.round = start.round; cur.startTick = start.tick; cur.counted = true; cur.openIndex = start.index;
      } else {
        // The writer closes the round before (a restart with no end, the stretch from the record's start) AFTER this
        // frame, on the same tick: its closing rows still belong to the old round.
        cur.nextStart = start;
      }
      continue;
    }
    if (f.name === 'record.match_phase_change') {
      phaseKnown = true;
      const to = typeof f.value.to === 'number' ? f.value.to : -1;
      phaseLog.push({ index: f.index, tick: Number(f.value.tick) || 0, from: typeof f.value.from === 'number' ? f.value.from : -1, to });
      if (to === PHASE_LIVE) livePhase = true;
      else if (to !== PHASE_PAUSED) livePhase = false; // a pause keeps what the phase was
      continue;
    }
    if (f.name === 'record.overflow') {
      const n = (k: string) => (typeof f.value![k] === 'number' ? (f.value![k] as number) : 0);
      if (!cutoff) cutoff = { tick: n('tick'), limit: n('limit'), droppedFrames: n('dropped_frames'), droppedBytes: n('dropped_bytes'), final: n('final') === 1 };
      else { cutoff.droppedFrames = n('dropped_frames'); cutoff.droppedBytes = n('dropped_bytes'); cutoff.final = cutoff.final || n('final') === 1; }
      continue;
    }

    if (f.name === 'record.boomer_explode') {
      const n = (k: string) => (typeof f.value![k] === 'number' ? (f.value![k] as number) : 0);
      lastBoomerExplode = { tick: n('tick'), boomer: n('boomer'), splashed: n('splashed') };
      continue;
    }

    const s5 = stage5FrameOf(f, schema);
    if (s5 === null) continue;
    if (typeof s5 === 'string') { problems.push(s5); continue; }
    frames++;
    frameCounts[s5.name] = (frameCounts[s5.name] ?? 0) + 1;
    const tick = s5.v.tick;

    switch (s5.name) {
      case 'record.player_round_stats': {
        place(tick);
        const player = ids.resolve(s5.v.player, s5.index) ?? { key: `handle:${hex(s5.v.player)}`, steamId64: null, bot: false, name: '' };
        const row: Stage5PlayerRow = {
          player, handle: s5.v.player, slot: s5.v.slot, team: s5.v.team, cause: s5.v.cause,
          causeName: stage5EnumName('record.stats_cause', s5.v.cause), departed: s5.v.cause === STATS_CAUSE.player_left,
          tick, index: s5.index, fields: s5.v,
        };
        const before = cur.byHandle.get(row.handle);
        if (before?.departed) cur.problems.push(`a row of handle ${hex(row.handle)} follows its player_left row (frame ${before.index}, then ${row.index})`);
        cur.byHandle.set(row.handle, row); // a later row of the same player replaces the earlier one
        if (row.departed) { cur.block = 0; } else if (cur.block > 0 && cur.blockCause === row.cause) { cur.block++; } else { cur.block = 1; cur.blockCause = row.cause; }
        break;
      }
      case 'record.round_stats': {
        place(tick);
        const closing = s5.v.cause === STATS_CAUSE.round_end || s5.v.cause === STATS_CAUSE.record_stop;
        cur.totals = s5.v;
        cur.totalsCause = stage5EnumName('record.stats_cause', s5.v.cause);
        checkTotals(cur, s5);
        cur.block = 0;
        if (closing) {
          cur.closeTick = tick;
          cur.closeIndex = s5.index;
          finish(cur, s5.v.cause === STATS_CAUSE.round_end ? 'round_end' : 'record_stop');
          // What follows a close is the stretch between two rounds, unless the next round start was already read.
          const start = cur.nextStart;
          roll(start !== null, start);
        }
        break;
      }
      case 'record.pin_start': {
        place(tick);
        const key = `${s5.v.kind}:${s5.v.victim}`;
        const stale = openPins.get(key);
        if (stale) pinFaults.push(`pin_start at tick ${tick} (frame ${s5.index}): a ${stale.kindName} hold on victim ${hex(s5.v.victim)} is still open since tick ${stale.startTick}`);
        // A hand over: the same kind ended with reason other on this very tick, and one of its two ends is unchanged.
        const continued = lastOtherEnd !== null && lastOtherEnd.kind === s5.v.kind && lastOtherEnd.endTick === tick &&
          (lastOtherEnd.victimHandle === s5.v.victim) !== (lastOtherEnd.attackerHandle === s5.v.attacker);
        const p: Stage5PinInterval = {
          kind: s5.v.kind, kindName: stage5EnumName('record.pin_kind', s5.v.kind),
          attacker: ids.resolve(s5.v.attacker, s5.index), victim: ids.resolve(s5.v.victim, s5.index),
          attackerHandle: s5.v.attacker, victimHandle: s5.v.victim, attackerClass: s5.v.attacker_class,
          startTick: tick, endTick: null, lengthTicks: null, chokeTicks: null, reason: null, reasonName: null, by: null,
          continued, round: cur.index, startIndex: s5.index, endIndex: null,
        };
        pins.push(p);
        openPins.set(key, p);
        if (p.kind === PIN_KIND.pounce || p.kind === PIN_KIND.tongue) {
          const piece: PinPiece = { pin: p, prev: continued && lastOtherEnd ? pieces.get(lastOtherEnd) ?? null : null };
          pieces.set(p, piece);
          if (cur.counted) { cur.pinStarts.push(piece); if (!continued) cur.pinsBegun++; }
        }
        lastOtherEnd = null;
        break;
      }
      case 'record.pin_end': {
        place(tick);
        lastPinEnd = s5.v;
        const key = `${s5.v.kind}:${s5.v.victim}`;
        const p = openPins.get(key);
        if (!p) {
          pinFaults.push(`pin_end at tick ${tick} (frame ${s5.index}): no open ${stage5EnumName('record.pin_kind', s5.v.kind)} hold on victim ${hex(s5.v.victim)}`);
          break;
        }
        openPins.delete(key);
        p.endTick = tick; p.lengthTicks = s5.v.length_ticks; p.chokeTicks = s5.v.choke_ticks; p.reason = s5.v.reason;
        p.reasonName = stage5EnumName('record.pin_end_reason', s5.v.reason); p.by = ids.resolve(s5.v.by, s5.index); p.endIndex = s5.index;
        if (s5.v.start_tick !== p.startTick) pinFaults.push(`pin_end at tick ${tick} (frame ${s5.index}): start_tick ${s5.v.start_tick}, its pin_start is at tick ${p.startTick}`);
        if (s5.v.length_ticks !== tick - s5.v.start_tick) pinFaults.push(`pin_end at tick ${tick} (frame ${s5.index}): length_ticks ${s5.v.length_ticks}, tick minus start_tick is ${tick - s5.v.start_tick}`);
        if (s5.v.attacker !== p.attackerHandle) pinFaults.push(`pin_end at tick ${tick} (frame ${s5.index}): attacker ${hex(s5.v.attacker)}, its pin_start names ${hex(p.attackerHandle)}`);
        lastOtherEnd = s5.v.reason === PIN_END_REASON.other ? p : null;
        const piece = pieces.get(p);
        if (cur.counted && piece) cur.pinEnds.push(piece);
        break;
      }
      case 'record.usercmd_window': {
        // Telemetry of the connection, not of a round: it is not placed in one.
        if (s5.v.fake_loss > s5.v.dropped) {
          // fake_loss is a part of dropped. A listed old build booked the whole sequence disparity: counted, not a
          // problem of the file. From any other writer the window disagrees with itself.
          fakeLoss.overDropped++;
          if (fakeLoss.rule === 'part_of_dropped') problems.push(`record.usercmd_window at tick ${tick} (frame ${s5.index}): fake_loss ${s5.v.fake_loss} is above dropped ${s5.v.dropped} (fake loss is a part of the dropped packets)`);
        }
        const player = ids.resolve(s5.v.player, s5.index);
        if (player) usercmdAdd(usercmd, player, s5);
        break;
      }
      default: {
        place(tick);
        const live = phaseKnown ? livePhase : null;
        const credits = stage5SkillCredits(s5, { tickInterval, pinEnd: lastPinEnd, boomerExplode: lastBoomerExplode }).flatMap((c) => {
          const player = ids.resolve(c.handle, s5.index);
          return player ? [{ player, key: c.key, n: c.n }] : [];
        });
        skillEvents.push({ frame: s5, tick, round: cur.index, inRound: cur.counted, live, credits });
        for (const c of credits) {
          bump(skillAll, c.player.key, c.key, c.n);
          if (cur.counted) { bump(skillRound, c.player.key, c.key, c.n); bump(cur.skill, c.player.key, c.key, c.n); }
          if (cur.counted && live === true) bump(skillLive, c.player.key, c.key, c.n);
        }
        if (cur.counted) {
          const rowCredits = stage5RowCredits(s5).flatMap((c) => {
            const player = ids.resolve(c.handle, s5.index);
            return player ? [{ who: player.key, field: c.field }] : [];
          });
          if (rowCredits.length > 0) cur.rowFacts.push({ index: s5.index, tick, credits: rowCredits });
        }
        break;
      }
    }
  }

  const status = rec.completeness.status;
  const whole = status === 'complete' && cutoff === null;
  // A round start with nothing after it: the round it opens is in the file, empty so far.
  if (cur.nextStart) {
    const start = cur.nextStart;
    if (cur.closed === 'open') finish(cur, 'quiet');
    roll(true, start);
  }
  // The file's last stretch. In a whole file it was closed by the writer or held nothing counted.
  if (cur.closed === 'open' && whole) finish(cur, 'quiet');
  for (const p of openPins.values()) {
    if (whole) pinFaults.push(`pin_start at tick ${p.startTick} (frame ${p.startIndex}): the file is whole and has no pin_end for it`);
  }

  const rowTotals = new Map<string, Stage5Counters>();
  const judged: RoundVerdict[] = [];
  for (const r of rounds) {
    // An empty stretch (two round frames with nothing between, the tail after the last close) is not a round.
    if (!r.hasFrames && r.startTick === null) continue;
    r.rows = [...r.byHandle.values()].sort((a, b) => a.index - b.index);
    for (const row of r.rows) {
      let e = r.byPlayer.get(row.player.key);
      if (!e) r.byPlayer.set(row.player.key, (e = { player: row.player, rows: 0, fields: zeroRow() }));
      e.rows++;
      addFields(e.fields, row.fields, ROW_META);
    }
    if (r.counted) {
      for (const [who, e] of r.byPlayer) {
        const c = stage5RowCounters(e.fields);
        for (const k of Object.keys(c)) bump(rowTotals, who, k, c[k]);
      }
    }
    judged.push(judgeRound(r, phaseLog, r.openIndex < 0 ? rec.header?.startTick ?? null : r.startTick));
  }
  // The record's rule: what the caller or the build id says, else what the rows say. One writer wrote the whole
  // record, so a round that fits only the live rule settles it for every round.
  const asked = opts.statRule === 'live' || opts.statRule === 'round' ? opts.statRule : null;
  const built = asked ? null : stage5BuildRule(rec.header?.buildId);
  const scope: Stage5StatScope = asked ? { rule: asked, by: 'option' }
    : built ? { rule: built, by: 'build' }
    : judged.some((j) => j.checked && j.liveProblems.length === 0 && j.roundProblems.length > 0) ? { rule: 'live', by: 'rows' }
    : judged.some((j) => j.checked && j.liveProblems.length > 0 && j.roundProblems.length === 0) ? { rule: 'round', by: 'rows' }
    : { rule: 'live', by: 'default' };
  const kept: Stage5Round[] = [];
  for (const j of judged) {
    const r = j.round;
    r.liveTick = j.live && Number.isFinite(j.live.tick) ? j.live.tick : null;
    r.pinsCounted = scope.rule === 'live' ? j.livePins : r.pinsBegun;
    if (j.checked) r.problems.push(...(scope.rule === 'live' ? j.liveProblems : j.roundProblems));
    // Named by the index the round has in the summary (kept.length), not by its place among the dropped stretches.
    for (const p of r.problems) problems.push(roundProblemText(kept.length, r.half, p));
    const { byHandle: _b, nextStart: _n, block: _k, blockCause: _c, hasFrames: _h, openIndex: _o, closeIndex: _x, pinStarts: _p, pinEnds: _q, rowFacts: _s, ...pub } = r;
    kept.push({ ...pub, index: kept.length });
  }
  // Rounds were renumbered after dropping the empty stretches: carry it to what points at them.
  const renum = new Map<number, number>();
  { let k = 0; for (const r of rounds) if (r.hasFrames || r.startTick !== null) renum.set(r.index, k++); }
  for (const e of skillEvents) e.round = renum.get(e.round) ?? 0;
  for (const p of pins) p.round = renum.get(p.round) ?? 0;

  const usercmdOut = new Map<string, Stage5UsercmdSummary>();
  for (const [k, u] of usercmd) {
    const { pingSum, lossSum, chokeSum, jitterSum, ...s } = u;
    if (s.netSamples > 0) { s.pingMsAvg = pingSum / s.netSamples; s.lossAvg = lossSum / s.netSamples; s.chokeAvg = chokeSum / s.netSamples; }
    if (s.windows > 0) s.jitterMsAvg = jitterSum / s.windows;
    usercmdOut.set(k, s);
  }

  const last = rec.frames.length ? rec.frames[rec.frames.length - 1] : null;
  return {
    present: schema.present,
    schema,
    status,
    end: status === 'complete' && last ? { reason: rec.completeness.endReason, reasonName: rec.completeness.endReasonName } : null,
    cutoff,
    whole,
    tickInterval: rec.header?.tickInterval ?? null,
    frames,
    frameCounts,
    players: ids.seen,
    skillEvents,
    rounds: kept,
    pins,
    pinFaults,
    usercmd: usercmdOut,
    usercmdFakeLoss: fakeLoss,
    phaseKnown,
    scope,
    skill: { all: skillAll, round: skillRound, live: skillLive },
    rowTotals,
    problems: [...problems, ...pinFaults.map((p) => `pins: ${p}`)],
  };
}

const roundProblemText = (index: number, half: number | null, p: string) => `round ${index}${half === null ? '' : ` (half ${half + 1})`}: ${p}`;

/**
 * The summary of some of a record's rounds only: what a comparison with one
 * half's legacy block needs when the record holds several rounds (a map's
 * record has both halves; a restarted round adds more). `rounds` are indexes
 * into `p.rounds`.
 *
 * Kept from the whole record: the players, the usercmd telemetry (it belongs
 * to the connection, not to a round), the frame counts, the schema, the
 * completeness, and the problems that name no round (schema, decoding,
 * pins). Restricted to the chosen rounds: the rounds themselves, the skill
 * events and the three skill scopes counted from them, the pins that began
 * in them, the row totals, and the rounds' own problems. The rounds keep the
 * index they have in the whole record.
 */
export function stage5RoundSlice(p: Stage5Summary, rounds: readonly number[]): Stage5Summary {
  const want = new Set(rounds);
  const chosen = p.rounds.filter((r) => want.has(r.index));
  const skillEvents = p.skillEvents.filter((e) => want.has(e.round));
  const skill = { all: new Map<string, Stage5Counters>(), round: new Map<string, Stage5Counters>(), live: new Map<string, Stage5Counters>() };
  for (const e of skillEvents) {
    for (const c of e.credits) {
      bump(skill.all, c.player.key, c.key, c.n);
      if (e.inRound) bump(skill.round, c.player.key, c.key, c.n);
      if (e.inRound && e.live === true) bump(skill.live, c.player.key, c.key, c.n);
    }
  }
  const rowTotals = new Map<string, Stage5Counters>();
  for (const r of chosen) {
    if (!r.counted) continue;
    for (const [who, e] of r.byPlayer) {
      const c = stage5RowCounters(e.fields);
      for (const k of Object.keys(c)) bump(rowTotals, who, k, c[k]);
    }
  }
  const ofAnyRound = new Set<string>();
  for (const r of p.rounds) for (const x of r.problems) ofAnyRound.add(roundProblemText(r.index, r.half, x));
  const problems = p.problems.filter((x) => !ofAnyRound.has(x));
  for (const r of chosen) for (const x of r.problems) problems.push(roundProblemText(r.index, r.half, x));
  return { ...p, rounds: chosen, skillEvents, pins: p.pins.filter((x) => want.has(x.round)), skill, rowTotals, problems };
}

/** record.round_stats against the rows in force when it was written: the block's size and the nine sums. */
function checkTotals(r: OpenRound, f: Stage5Frame<'record.round_stats'>): void {
  const t = f.v;
  const cause = stage5EnumName('record.stats_cause', t.cause);
  if (!r.counted) r.problems.push(`record.round_stats (${cause}, tick ${t.tick}) lies between two rounds, where nothing is counted`);
  const block = r.blockCause === t.cause ? r.block : 0;
  if (t.players !== block) r.problems.push(`record.round_stats (${cause}, tick ${t.tick}) says ${t.players} player rows came before it, the file has ${block}`);
  for (const [field, max] of TOTAL_FIELDS) {
    let sum = 0;
    for (const row of r.byHandle.values()) sum += row.fields[field];
    const want = Math.min(sum, max);
    if (t[field] !== want) r.problems.push(`record.round_stats (${cause}, tick ${t.tick}) ${field} is ${t[field]}, the rows in force sum to ${want}`);
  }
}

/**
 * The moment a round's count begins. Every frame at file position `cut` or later is the live round's, and a hold
 * that is open there counts its ticks from `tick`. NEVER_LIVE: the round did not go live, nothing of it is counted.
 */
interface LiveMoment { cut: number; tick: number }
const NEVER_LIVE: LiveMoment = { cut: Infinity, tick: Infinity };

/**
 * Where a round went live, from the phase frames between its record.round_start and its close. Null: the phase
 * is not known (no phase frame in the file) or it read live as the round opened; the whole round is then counted,
 * as the writer counts from the first fact that finds the phase live.
 *
 * The first moment in the list is the frame's own: the first record.match_phase_change of the round into live, cut
 * at its position in the file, so a frame before it on the same tick is before live and one after it is live.
 * A frame that LEAVES live with no frame into live before it (a pause in the tick the round went live) marks the
 * same moment. A round that opens while the phase still reads live is a restart: the frame that leaves live
 * follows within the poll's lag and is not a mark.
 *
 * The other moments are the writer's second way to the same boundary. The game sets the leave flag after the
 * phase poll of its tick, so the poll writes the frame one tick later; a counted fact in between (a hit, a pin, a
 * skill event) finds the round live first and the live tick is that fact's (RoundCounts, stage5_round_rules.h).
 * The reader cannot see such a fact when it wrote no frame, so each position of the last two ticks before the
 * frame is a candidate, on the frame's tick or the one before. A round fits when one moment fits all of it.
 */
function liveMoments(r: OpenRound, phases: readonly PhaseMark[], openTick: number | null): LiveMoment[] | null {
  if (phases.length === 0) return null;
  const end = r.closeIndex ?? Infinity;
  let at = 0;
  while (at < phases.length && phases[at].index < r.openIndex) at++;
  const inRound = phases.slice(at).filter((p) => p.index < end);
  let from = 0;
  const atOpen = at > 0 ? phases[at - 1].to : phases[at].from;
  if (atOpen === PHASE_LIVE) {
    const first = inRound[0];
    const restart = first !== undefined && first.from === PHASE_LIVE && first.to !== PHASE_LIVE && first.to !== PHASE_PAUSED &&
      openTick !== null && first.tick <= openTick + PHASE_POLL_LAG_TICKS;
    if (!restart) return null;
    from = 1;
  }
  const mark = inRound.slice(from).find((p) => p.to === PHASE_LIVE || p.from === PHASE_LIVE);
  if (!mark) return [NEVER_LIVE];
  const out: LiveMoment[] = [{ cut: mark.index, tick: mark.tick }];
  const facts: { index: number; tick: number }[] = [];
  for (const p of r.pinStarts) facts.push({ index: p.pin.startIndex, tick: p.pin.startTick });
  for (const p of r.pinEnds) if (p.pin.endIndex !== null && p.pin.endTick !== null) facts.push({ index: p.pin.endIndex, tick: p.pin.endTick });
  for (const f of r.rowFacts) facts.push({ index: f.index, tick: f.tick });
  const near = facts.filter((f) => f.index < mark.index && f.tick >= mark.tick - 1).sort((a, b) => a.index - b.index).slice(-LIVE_WINDOW_MAX);
  for (let k = near.length; k >= 0; k--) {
    // The moment right before near[k] (k = near.length: at the phase frame): after every fact before it, on a tick
    // no later than the fact it comes before.
    const cut = k < near.length ? near[k].index : mark.index;
    const notAfter = k < near.length ? near[k].tick : mark.tick;
    const notBefore = k > 0 ? near[k - 1].tick : mark.tick - 1;
    for (const tick of [mark.tick, mark.tick - 1]) {
      if (tick < 0 || tick < notBefore || tick > notAfter || (cut === mark.index && tick === mark.tick)) continue;
      out.push({ cut, tick });
    }
  }
  return out;
}

/** What the rows of a closed round must say, from its frames. */
interface RoundExpect {
  pins: number;
  /** Pounce and tongue ticks per handle, as victim and as pinner. */
  pinned: Map<number, number>;
  pinning: Map<number, number>;
  /** What the round's skill frames add to the rows, per person, in row field names. */
  frameRows: Map<string, Stage5Counters>;
}

/**
 * The round's expected numbers under one rule. `live` null is the whole round rule: every hold begun in the round
 * is a pin with all its ticks and every skill frame counts. With a live moment it is the writer's promise 5: a
 * hold counts when it is open at the moment or begins after it, a hand over's second interval counts with its
 * first (one hold, one pin), a counted interval gives max(start, live tick) to its end to both ends' rows, and a
 * skill frame counts from the moment on.
 */
function roundExpect(r: OpenRound, live: LiveMoment | null): RoundExpect {
  // open at the moment: its pin_end is at the cut or after it (a frame at the cut is the live round's first)
  const counted = (p: PinPiece): boolean => live === null || (p.prev !== null && counted(p.prev)) ||
    p.pin.startIndex >= live.cut || (p.pin.endIndex ?? Number.MAX_SAFE_INTEGER) >= live.cut;
  const e: RoundExpect = { pins: 0, pinned: new Map(), pinning: new Map(), frameRows: new Map() };
  for (const p of r.pinStarts) if (counted(p) && !(p.prev !== null && counted(p.prev))) e.pins++;
  for (const p of r.pinEnds) {
    const length = p.pin.lengthTicks ?? 0;
    if (!counted(p)) continue;
    const ticks = live === null ? length : Math.max(0, p.pin.startTick + length - Math.max(p.pin.startTick, live.tick));
    e.pinned.set(p.pin.victimHandle, (e.pinned.get(p.pin.victimHandle) ?? 0) + ticks);
    if (p.pin.attackerHandle !== HANDLE_NONE) e.pinning.set(p.pin.attackerHandle, (e.pinning.get(p.pin.attackerHandle) ?? 0) + ticks);
  }
  for (const f of r.rowFacts) {
    if (live !== null && f.index < live.cut) continue;
    for (const c of f.credits) bump(e.frameRows, c.who, c.field, 1);
  }
  return e;
}

/** A closed round's rows against its frames: the pin count, the pin ticks, and the skill counters a row repeats. */
function roundProblems(r: OpenRound, e: RoundExpect, live: LiveMoment | null): string[] {
  const out: string[] = [];
  const totals = r.totals!;
  const never = live !== null && !Number.isFinite(live.tick);
  const since = live === null ? '' : never ? ' (the round never went live)' : ` (live from tick ${live.tick})`;
  if (totals.pins !== Math.min(e.pins, 0xffff)) {
    out.push(live === null
      ? `record.round_stats pins is ${totals.pins}, the round has ${r.pinsBegun} pounce and tongue holds begun in it`
      : `record.round_stats pins is ${totals.pins}, the live round counts ${e.pins} of the ${r.pinsBegun} pounce and tongue holds begun in the round${since}`);
  }
  for (const row of r.byHandle.values()) {
    // A row written as player_left closed before the round did: holds that ended later are not in it.
    if (row.departed) continue;
    const pinned = e.pinned.get(row.handle) ?? 0;
    const pinning = e.pinning.get(row.handle) ?? 0;
    if (row.fields.pinned_ticks !== pinned) {
      out.push(live === null
        ? `${hex(row.handle)} pinned_ticks is ${row.fields.pinned_ticks}, the pounce and tongue intervals on that player ended in the round sum to ${pinned}`
        : `${hex(row.handle)} pinned_ticks is ${row.fields.pinned_ticks}, the live part of the pounce and tongue intervals on that player ended in the round sums to ${pinned}${since}`);
    }
    if (row.fields.pin_ticks !== pinning) {
      out.push(live === null
        ? `${hex(row.handle)} pin_ticks is ${row.fields.pin_ticks}, the intervals that player held that ended in the round sum to ${pinning}`
        : `${hex(row.handle)} pin_ticks is ${row.fields.pin_ticks}, the live part of the intervals that player held that ended in the round sums to ${pinning}${since}`);
    }
  }
  const frames = live === null ? "the round's skill frames" : `the round's skill frames${since}`;
  for (const [who, p] of r.byPlayer) {
    const fromFrames = e.frameRows.get(who) ?? {};
    for (const k of STAGE5_ROW_SKILL_FIELDS) {
      const a = p.fields[k] ?? 0, b = fromFrames[k] ?? 0;
      if (a !== b) out.push(`${who} ${k}: the row says ${a}, ${frames} ${b}`);
    }
  }
  for (const [who, c] of e.frameRows) {
    if (r.byPlayer.has(who)) continue;
    for (const k of STAGE5_ROW_SKILL_FIELDS) if ((c[k] ?? 0) !== 0) out.push(`${who} ${k}: ${frames} say ${c[k]}, the round has no row for that player`);
  }
  return out;
}

/** One round under both rules. The record's rule picks which of the two lists is the round's (projectStage5). */
interface RoundVerdict {
  round: OpenRound;
  /** The round is counted, closed by its totals, and so held against its frames. */
  checked: boolean;
  /** The live moment the rows fit, else the phase frame's own; null when the phase is not known. */
  live: LiveMoment | null;
  livePins: number;
  /** The round's problems under the live rule (empty when one live moment fits) and under the whole round rule. */
  liveProblems: string[];
  roundProblems: string[];
}

function judgeRound(r: OpenRound, phases: readonly PhaseMark[], openTick: number | null): RoundVerdict {
  const moments = r.counted ? liveMoments(r, phases, openTick) : null;
  const checked = r.counted && (r.closed === 'round_end' || r.closed === 'record_stop') && r.totals !== null;
  const whole = roundExpect(r, null);
  if (moments === null) {
    // The phase is not known for this round: the live rule has no boundary to hold it to and reads as the whole round.
    const same = checked ? roundProblems(r, whole, null) : [];
    return { round: r, checked, live: null, livePins: whole.pins, liveProblems: same, roundProblems: same };
  }
  const nominal = roundExpect(r, moments[0]);
  if (!checked) return { round: r, checked, live: moments[0], livePins: nominal.pins, liveProblems: [], roundProblems: [] };
  const wholeProblems = roundProblems(r, whole, null);
  const nominalProblems = roundProblems(r, nominal, moments[0]);
  if (nominalProblems.length === 0) return { round: r, checked, live: moments[0], livePins: nominal.pins, liveProblems: [], roundProblems: wholeProblems };
  for (const m of moments.slice(1)) {
    const e = roundExpect(r, m);
    if (roundProblems(r, e, m).length === 0) return { round: r, checked, live: m, livePins: e.pins, liveProblems: [], roundProblems: wholeProblems };
  }
  return { round: r, checked, live: moments[0], livePins: nominal.pins, liveProblems: nominalProblems, roundProblems: wholeProblems };
}

function usercmdAdd(m: Map<string, Stage5UsercmdSummary & { pingSum: number; lossSum: number; chokeSum: number; jitterSum: number }>, player: Stage5Player, f: Stage5Frame<'record.usercmd_window'>): void {
  const v = f.v;
  let u = m.get(player.key);
  if (!u) {
    u = {
      player, windows: 0, partialWindows: 0, ticks: 0, packets: 0, cmds: 0, cmdsOverBudget: 0, maxBurst: 0, longestStallTicks: 0,
      dropped: 0, fakeLoss: 0, missedCmdnums: 0, tickcountOffMin: v.tickcount_off_min, tickcountOffMax: v.tickcount_off_max,
      tickcountRepeats: 0, angleDeltaMax: 0, angleSnaps: 0, pitchOutOfRange: 0, attackPresses: 0, jumpPresses: 0, netSamples: 0,
      pingMsAvg: null, pingMsMax: null, lossAvg: null, lossMax: null, chokeAvg: null, chokeMax: null, lerpMs: null,
      jitterMsAvg: null, jitterMsMax: null, flags: 0, flagWindows: {}, firstTick: v.tick, lastTick: v.tick,
      pingSum: 0, lossSum: 0, chokeSum: 0, jitterSum: 0,
    };
    m.set(player.key, u);
  }
  u.windows++;
  if (v.window_ticks < STAGE5_USERCMD_WINDOW_TICKS) u.partialWindows++;
  u.ticks += v.window_ticks; u.packets += v.packets; u.cmds += v.cmds; u.cmdsOverBudget += v.cmds_over_budget;
  u.maxBurst = Math.max(u.maxBurst, v.max_burst); u.longestStallTicks = Math.max(u.longestStallTicks, v.longest_stall_ticks);
  u.dropped += v.dropped; u.fakeLoss += v.fake_loss; u.missedCmdnums += v.missed_cmdnums;
  u.tickcountOffMin = Math.min(u.tickcountOffMin, v.tickcount_off_min); u.tickcountOffMax = Math.max(u.tickcountOffMax, v.tickcount_off_max);
  u.tickcountRepeats += v.tickcount_repeats; u.angleDeltaMax = Math.max(u.angleDeltaMax, v.angle_delta_max);
  u.angleSnaps += v.angle_snaps; u.pitchOutOfRange += v.pitch_out_of_range; u.attackPresses += v.attack_presses; u.jumpPresses += v.jump_presses;
  // Ping, loss, choke and lerp are all 0 when the player was gone from the slot at the window's writing: no sample.
  if (v.ping_ms !== 0 || v.lerp_ms !== 0 || v.loss !== 0 || v.choke !== 0) {
    u.netSamples++;
    u.pingSum += v.ping_ms; u.lossSum += v.loss; u.chokeSum += v.choke;
    u.pingMsMax = Math.max(u.pingMsMax ?? 0, v.ping_ms); u.lossMax = Math.max(u.lossMax ?? 0, v.loss); u.chokeMax = Math.max(u.chokeMax ?? 0, v.choke);
    u.lerpMs = v.lerp_ms;
  }
  u.jitterSum += v.jitter_ms; u.jitterMsMax = Math.max(u.jitterMsMax ?? 0, v.jitter_ms);
  u.flags = (u.flags | v.flags) >>> 0;
  for (const name of usercmdFlagNames(v.flags)) u.flagWindows[name] = (u.flagWindows[name] ?? 0) + 1;
  u.firstTick = Math.min(u.firstTick, v.tick); u.lastTick = Math.max(u.lastTick, v.tick);
}

/**
 * The projection in the form the shadow store keeps with an upload's report
 * (JSON: plain objects, no Map). It is what a soak reads back: how many
 * frames of each row, the rounds and how they closed, the counts per person,
 * the pin intervals in sum, the usercmd sums, and the stream's own findings.
 */
export interface Stage5ReportSection {
  whole: boolean;
  cutoff: Stage5Cutoff | null;
  frames: number;
  frameCounts: Record<string, number>;
  phaseKnown: boolean;
  players: Record<string, { name: string; bot: boolean }>;
  rounds: {
    index: number; half: number | null; startTick: number | null; closeTick: number | null; counted: boolean;
    closed: Stage5RoundClose; totalsCause: string | null; rows: number; departedRows: number; pinsBegun: number;
    pinsCounted: number; liveTick: number | null; totals: Stage5TotalFields | null;
  }[];
  scope: Stage5StatScope;
  skill: Record<'all' | 'round' | 'live', Record<string, Stage5Counters>>;
  rowTotals: Record<string, Stage5Counters>;
  pins: { intervals: number; open: number; byKind: Record<string, { count: number; ticks: number }>; faults: string[] };
  usercmd: Record<string, Stage5UsercmdSummary>;
  usercmdFakeLoss: Stage5FakeLossScope;
  problems: string[];
}

export function stage5ReportSection(p: Stage5Summary): Stage5ReportSection {
  const obj = <T>(m: Map<string, T>): Record<string, T> => Object.fromEntries([...m].sort(([a], [b]) => a.localeCompare(b)));
  const byKind: Record<string, { count: number; ticks: number }> = {};
  let open = 0;
  for (const pin of p.pins) {
    const k = (byKind[pin.kindName] ??= { count: 0, ticks: 0 });
    k.count++;
    if (pin.lengthTicks === null) open++; else k.ticks += pin.lengthTicks;
  }
  return {
    whole: p.whole,
    cutoff: p.cutoff,
    frames: p.frames,
    frameCounts: { ...p.frameCounts },
    phaseKnown: p.phaseKnown,
    players: Object.fromEntries([...p.players].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, { name: v.name, bot: v.bot }])),
    rounds: p.rounds.map((r) => ({
      index: r.index, half: r.half, startTick: r.startTick, closeTick: r.closeTick, counted: r.counted, closed: r.closed,
      totalsCause: r.totalsCause, rows: r.rows.length, departedRows: r.rows.filter((x) => x.departed).length, pinsBegun: r.pinsBegun,
      pinsCounted: r.pinsCounted, liveTick: r.liveTick, totals: r.totals ? { ...r.totals } : null,
    })),
    scope: { ...p.scope },
    skill: { all: obj(p.skill.all), round: obj(p.skill.round), live: obj(p.skill.live) },
    rowTotals: obj(p.rowTotals),
    pins: { intervals: p.pins.length, open, byKind, faults: [...p.pinFaults] },
    usercmd: obj(p.usercmd),
    usercmdFakeLoss: { ...p.usercmdFakeLoss },
    problems: [...p.problems],
  };
}
