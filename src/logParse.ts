import { GG_EVENTS, type GgEvent, type GgLine } from './ggVotes.js';
import type { LiveHudLine, TankDone, WitchDone } from './cast/liveHud.js';
import { steamId64Of } from './steamId.js';
import { MAX_HOLDS, MAX_TICKRATE, MIN_TICKRATE, burstMaxTicks, decodeIntervals, rateOf, ticksAtMost } from './inputStats.js';
import { eventExtrasOf, parseDataFeedLine, type DataFeedEvent } from './dataFeedParse.js';
import { HR2, hrConfigToken, parseHrConfig, type AltRaw } from './altScore.js';

const TOKEN_RE = /^[0-9a-f]{32}$/;

/** What a server says its halves were scored by (pug-match 0.3.53 MATCH_END /
 *  dump END scoring=): stock, health-run, or both across the match's maps. */
export type ScoringSeen = 'std' | 'hr2' | 'mixed';
export const scoringSeenOf = (v: string | undefined): ScoringSeen | null =>
  v === 'std' || v === 'hr2' || v === 'mixed' ? v : null;

export const PHASE_STATES = ['live', 'paused', 'readyup', 'roundover', 'loading'] as const;
export type PhaseState = typeof PHASE_STATES[number];
/** Client settings reported on an L4DV line; anything else is refused.
 *  cpu_level comes from l4d_cvarwatch. The net settings come from pug-match's
 *  rates gate (pug-rates.inc) when a player's go out of bounds during live
 *  play; `lerp` is the lerp the engine uses, in milliseconds. */
export const WATCHED_CVARS = ['cpu_level', 'lerp', 'cl_cmdrate', 'cl_updaterate', 'rate'] as const;
export type WatchedCvar = typeof WATCHED_CVARS[number];
/** What l4d_cvarwatch did about it. `held`: the ready gate took their ready
 *  back. `fixed`: a held player changed the setting. `live`: seen out of
 *  bounds with the gate not in play, which is a live round. A 0.1.0 plugin
 *  sends no act; it only ever reported, so it reads as `live`. */
export const CVAR_ACTS = ['held', 'fixed', 'live'] as const;
export type CvarAct = typeof CVAR_ACTS[number];
/** Reasons an in-game /mod call (src/modCalls.ts) can give. `admin` is a
 *  tournament box's `!admin`. `tech` is a tournament box's `!flag` on the
 *  other team's technical pause (plan T5). Anything else on a PUGCALL line is
 *  refused. */
export const MOD_CALL_REASONS = ['cheating', 'toxicity', 'griefing', 'afk', 'english', 'broke', 'other', 'admin', 'tech'] as const;
export type ModCallReason = (typeof MOD_CALL_REASONS)[number];
/** Events emitted by the queue side games plugin (pug-sidegame.sp). */
export const SIDE_EVENTS = ['join', 'part', 'ready', 'vote', 'mapstart', 'mapend'] as const;
export type SideLogEvent = typeof SIDE_EVENTS[number];
/** A captain's in-game booking commands (plugin/l4d_booking.sp); `allow`
 *  (plan 4b2) carries `<steamid64> <name...>` in its arg, `addcampaign`
 *  (l4d_booking 1.3.0) a campaign name or nothing, and `extend` is its
 *  older alias with no campaign. */
export const BOOKING_CMDS = ['nextmap', 'stay', 'end', 'extend', 'addcampaign', 'allow', 'sub'] as const;
export type BookingCmd = typeof BOOKING_CMDS[number];

/** The SI an l4d_inputstats 0.4.0 sikill line can name. The tank is not
 *  counted (spec: human SI, not the tank). Anything else refuses the line. */
export const SI_KILL_CLASSES = ['smoker', 'boomer', 'hunter'] as const;
export type SiKillClass = typeof SI_KILL_CLASSES[number];
const SIDE_PLAYER_EVENTS: readonly SideLogEvent[] = ['join', 'part', 'ready', 'vote'];

export interface Phase {
  state: PhaseState;
  /** Who is charged for a pause, or null: a disconnect pause, an admin, or
   *  any state that is not a pause. */
  team: 'a' | 'b' | null;
  /** Seconds a pause may last before the plugin unpauses, 0 for no ceiling. */
  limit: number;
  /** A pause the plugin called itself while waiting for a dropped player. */
  leave: boolean;
  /** Rostered players who have not readied, during a ready-up. Empty
   *  otherwise, and empty once everyone has and the countdown is running. */
  unready: string[];
  /** Who typed !pause, when the plugin knows (pug-match 0.3.5 on). Absent,
   *  never guessed, for older plugins, disconnect pauses and admins. */
  by?: string;
  /** The staff freeze of a tournament box holds this pause (pug-match 0.3.25, plan T3c). */
  admin?: boolean;
}

/** Where a round sits in its map's SourceTV demo (pug-match 0.3.12 on).
 *  `tick` is the demo tick at which the half went live, the moment every t_ms
 *  of that round counts from, and `hz` is the server tickrate, so a moment
 *  t_ms into the round is demo tick `tick + round(t_ms * hz / 1000)`. */
export interface DemoSync { tick: number; hz: number; shifts?: DemoShift[] }

/** A pause inside a round (pug-match 0.3.15 on, `demoshift=t:ticks,...` on
 *  ROUND_END). t_ms is game time, which stands still while the server is
 *  paused, but the SourceTV demo keeps recording, so from round time `tMs`
 *  (the frozen moment the pause began) the demo is `ticks` further along
 *  than `tick + round(t_ms * hz / 1000)` says. */
export interface DemoShift { tMs: number; ticks: number }

/** More than any real round: 3 pauses a team per campaign plus disconnects. */
const MAX_DEMO_SHIFTS = 32;

/** The reason fields l4d_lilac_report 0.2.0+ adds onto an L4DL line for
 *  aimbot, aimlock and bhop, straight off Little Anti-Cheat's own forwards.
 *  Every field is individually optional because the three cheats each fill a
 *  different subset: aimbot has lflags/ldelta/ltd, aimlock has the
 *  ltarget_* trio plus lself_team, bhop has lbhops/ljump, and
 *  maxd/totd/taps/taps1 are shared by aimbot and aimlock. -1 is LilAC's own
 *  "unknown/stale" value, a valid parsed value on every field that carries
 *  it, never a guess.
 *
 *  lself_team is the flagged CLIENT's own team (round 1 fix, 2026-09-24):
 *  ltarget_team alone can only ever hedge the L4D through-walls caveat ("the
 *  target is a survivor, so this COULD be legitimate IF the flagged player
 *  was infected"), because it says nothing about the flagged player's own
 *  side. With lself_team the site can tell a real infected-sees-through-walls
 *  lock (lself_team 3, target a survivor) apart from a survivor locking onto
 *  another survivor (lself_team 2, no caveat makes sense at all). */
export interface LilacReason {
  lflags?: number; ldelta?: number; ltd?: number; maxd?: number; totd?: number;
  taps?: number; taps1?: number; lbhops?: number; ljump?: number;
  ltarget_team?: number; ltarget_class?: number; ltarget_ghost?: number; lself_team?: number;
}

/** Why the staff freeze changed on a tournament box (plan T3c Ruling 9): a
 *  player's !admin, staff (the desk or !lift), the plugin's match reset, or
 *  an admin's !forceunpause while frozen. */
export type AdminPauseCause = 'call' | 'staff' | 'reset' | 'forced';

/** What a TECH line reports (plan T5): a technical pause began, ended, ran
 *  out of technical time, or was flagged by the other team. */
export type TechEventKind = 'start' | 'end' | 'over' | 'flag';

/** One half under a shadow scoring rule (src/altScore.ts), as l4dscores sends
 *  it in ALT_ROUND and in the match dump. walk/tank/door are the plugin's
 *  rounded points under `rule` (after multipliers under hr1; hr2 has none,
 *  and its tank includes the damage points); walkMult/doorMult are always the
 *  hr1 multipliers; raw is the unweighted, unmultiplied team sums. tankPct
 *  and tankBy are null when no tank window closed. */
export interface AltRoundFields {
  map: string;
  half: 1 | 2;
  surv: 'a' | 'b';
  rule: string;
  walk: number;
  tank: number;
  door: number;
  walkMult: number;
  doorMult: number;
  raw: AltRaw;
  tankPct: number | null;
  tankBy: 'surv' | 'other' | 'gone' | null;
  tanks: number;
  survivorsIn: number;
  /** The health curve (pug-match 0.3.47 with an l4dscores that has
   *  Score_GetAltCurve): team health % (0..100) at 0, 5, .., 100% of the map
   *  covered, -1 for a point the half never reached; always 21 entries. Null
   *  when the line has no `curve=` (older plugins) or it is malformed. Optional
   *  so hand-built records from before it still type-check; the parser always
   *  sets it. */
  curve?: number[] | null;
  /** The covered figure (0..100) where the half's first tank window opened and
   *  where the paying (or last) one closed, from `tankat=<open>,<close>`; -1
   *  for none (a close of -1 with an open: the half ended with the tank up).
   *  Null when the line has no `tankat=` or it is malformed. */
  tankOpen?: number | null;
  tankClose?: number | null;
  /** Rule hr2 (pug-match 0.3.52 with an l4dscores that has Score_GetAltHalf2):
   *  the map length the walking pool came from (`len=`, 0 when the game gave no
   *  valid length), the walking pool (`wp=`), how much of the tanks' health was
   *  removed, 0..1 (`td=`), and the tank damage points (`tdp=`, 0..100). Each is
   *  null when absent or malformed, alone; optional for the same reason as the
   *  curve, and the parser always sets them. */
  mapLen?: number | null;
  walkPool?: number | null;
  tankDmg?: number | null;
  tankDmgPts?: number | null;
  /** Hold finales (pug-match 0.3.54 with an l4dscores that has
   *  Score_GetAltHold): the horde ground in units inside `len=` (`hold=`, 0 off
   *  a hold finale), so the map's own length is mapLen - holdUnits. Null when
   *  malformed, negative, or not below len= (holdBad is then true); both
   *  absent (undefined) when the line has no hold=. */
  holdUnits?: number | null;
  holdBad?: boolean;
  /** The hr2 rule numbers the half was scored with (pug-match 0.3.54 with an
   *  l4dscores that has Score_GetHrConfig), normalized by hrConfigToken; null
   *  when absent or malformed. cfgBad is true when a `cfg=` was sent but
   *  failed validation (11 finite numbers, each inside its bound), so the half
   *  is read with the defaults and the admin page flags it. Both absent
   *  (undefined) when the line has no cfg=. */
  cfg?: string | null;
  cfgBad?: boolean;
}

export type LogEvent =
  | { kind: 'match_start'; token: string; map: string }
  | { kind: 'map_result'; token: string; map: string; a: number; b: number }
  // pug-match 0.3.50 (src/scoreCheck.ts). Pairs are [a, b] in pug-team
  // order, except `engine` when engineMap is 'slot': the engine's logical
  // teams 1 and 2, which the plugin could not match to pug teams. `pug`
  // includes any carried game-1 score (`carry`). `first` is the pug team
  // l4dscores sends out first on the next map.
  | {
    kind: 'score_check'; token: string; map: string;
    pug: [number, number]; l4dscores: [number, number];
    engine: [number, number] | null; engineMap: 'pug' | 'slot';
    carry: [number, number]; first: 'a' | 'b' | null;
  }
  // l4dscores sent a different pug team out first than pug-match's totals
  // say (SeedNewMapSides). `pug` null: totals tied and no previous order.
  | { kind: 'score_seed'; token: string; map: string; l4dscores: 'a' | 'b'; pug: 'a' | 'b' | null; totals: [number, number] }
  // pug-match 0.3.51: the parts the engine built this half's round score
  // from, read in the same frame as the score (src/scoreCheck.ts). `score`
  // is the raw half score, not ROUND_END's running total. `mapBits` is the
  // VersusModifier's float32 bit pattern, null when the plugin did not know
  // it. `rule` names the formula; only 'std' is checked.
  | {
    kind: 'round_parts'; token: string; map: string; half: 1 | 2; score: number;
    comp: number; dist: number; hb: number; mult: number;
    mapMult: number | null; mapBits: number | null; rule: string;
    /** pug-match 0.3.53, rule=hr2: the stock score of the half, for comparison.
     *  Absent on rule=std and when the plugin could not get it. */
    stock?: number;
  }
  // pug-match 0.3.53, health-run real mode: something about a half's score the
  // site should tell staff. kind=board_lost: l4dscores' board lost its hold on
  // the engine score, so pug-match credited the hr2 total (hr2) over the
  // engine's (engine). kind=hr2_missing: a health-run map with no hr2 half
  // held; the engine score stood. Any other kind is kept as is.
  | { kind: 'score_note'; token: string; note: string; map: string; half: 1 | 2; engine: number | null; hr2: number | null }
  // `phase` rides on the heartbeat so a lost PHASE datagram self-corrects
  // within thirty seconds. Absent (not null) from an older plugin, so the
  // event is byte-for-byte what it was before phases existed.
  | { kind: 'heartbeat'; token: string; phase?: Phase }
  // What the game is doing right now, from the plugin's one-second tracker.
  // Emitted on every transition. Cosmetic: nothing here is read back when a
  // result is computed, but the pause records built from it are what an admin
  // sees when a team complains about the other side's pausing.
  | { kind: 'phase'; token: string; phase: Phase }
  // held, holdLeft and auto are pug-match 0.3.4 and later, sent when an admin
  // changes a dropped player's clock (sm_pug_leave) or the hold ceiling
  // releases it. Present only when the line carried them, so a 0.3.3 line
  // parses to exactly the object it always did.
  | { kind: 'leave'; token: string; steamid: string; remaining: number; held?: boolean; holdLeft?: number; auto?: boolean }
  | { kind: 'return'; token: string; steamid: string; remaining: number }
  | { kind: 'abandon'; token: string; steamid: string }
  | { kind: 'problem'; token: string; code: string }
  // One step of an in-game !gg forfeit vote (pug-match 0.3.22, pug-gg.inc).
  | ({ kind: 'gg' } & GgLine)
  // A captain's !sub on a tournament box (pug-match 0.3.25, plan T3c): the
  // plugin resolved the names and judged the moment; the site decides.
  // emergency (pug-match 0.3.26, plan T5): a mid-chapter sub for a
  // disconnected player. Present only when the line said emergency=1.
  | { kind: 'sub_request'; token: string; by: string; out: string; in: string; map: number; emergency?: boolean }
  // The staff freeze of a tournament box changed (plan T3c). by is null for
  // the site's own command.
  // cause 'forced' (pug-match 0.3.25): an admin's !forceunpause lifted the freeze.
  | { kind: 'admin_pause'; token: string; on: boolean; by: string | null; cause: AdminPauseCause }
  /** A technical pause on a tournament box (pug-match 0.3.26, plan T5): its
   *  start, end, overrun into tactical pauses, or the other team's flag. team
   *  is the box's pug team; the series engine orients it. used and budget are
   *  technical seconds, or the team's reconnect seconds for cause disconnect.
   *  tactical matters on `over` only: N >= 0 means the pause ran on as a
   *  tactical pause with N tactical pauses left; -1 means the team had none
   *  left and the game unpaused; null (the key absent) means it ran on as a
   *  tactical pause with tactical pauses unlimited (sm_pug_pause_limit 0).
   *  Other events never carry the key and read null. text is the reason
   *  (start) or the flag's note, and may be empty. */
  | { kind: 'tech'; token: string; event: TechEventKind; id: number; team: 'a' | 'b'; cause: 'call' | 'disconnect'; by: string | null; used: number; budget: number; tactical: number | null; text: string }
  | { kind: 'player'; token: string; steamid: string; event: 'connect' | 'disconnect' }
  | { kind: 'match_end'; token: string; a: number; b: number; winner: 'a' | 'b' | 'draw'; scoring?: ScoringSeen | null }
  // Emitted by !load_4v4p for a match started in-game rather than by us. The
  // three arrive as a burst: one MATCH_CREATE, one MATCH_ROSTER per player,
  // then MATCH_CREATE_END. UDP is lossy and unordered, so the consumer must
  // treat players as a set it accumulates and MATCH_CREATE_END as the signal
  // that it should have `players` of them, not as a guarantee that it does.
  | { kind: 'match_create'; token: string; map: string; players: number }
  // joinedMap: the map ordinal the player was rostered on; 0 for the starting
  // eight, later for a sub or late joiner rostered at a go-live (plugin
  // RosterLateJoiners). Absent on older plugins, read as 0.
  | { kind: 'match_roster'; token: string; steamid: string; team: 'a' | 'b'; name: string; joinedMap: number }
  | { kind: 'match_create_end'; token: string; players: number }
  // Per-player counters for the spectator view, emitted every 10s while live.
  // Cosmetic: the identical counters are pulled authoritatively over rcon at
  // the end, so these are never read back when a result is computed.
  | { kind: 'live_stat'; token: string; steamid: string; stats: Record<string, number> }
  // Caster studio extras every 2 s while a half is live (pug-match 0.3.20):
  // progress, items, damage this half, boss %. Undelayed, so it is kept in
  // memory for the caster feed only (src/cast/liveHud.ts).
  | { kind: 'live_hud'; token: string; line: LiveHudLine }
  // A tank died: each survivor's damage to it, its controller, how long it
  // lived and what it dealt (pug-match 0.3.20). Caster studio only, memory.
  | { kind: 'tank_done'; token: string; recap: TankDone }
  | { kind: 'witch_done'; token: string; recap: WitchDone }
  // One half of one map. Emitted at OnRoundIsLive and again at round_end.
  // The END value of `surv` is authoritative: the plugin's orientation
  // mapping is unreliable early in a round, which is exactly why that
  // reconciliation logic exists at all.
  //
  // round_start's `surv` is NULL when the plugin could not yet tell which pug
  // team holds survivor. The plugin used to guess "a" in that case on the
  // reasoning that ROUND_END would correct it, but ROUND_END is one UDP
  // datagram with no retransmit: losing it left a fabricated side recorded as
  // reliable. An absent field is the honest signal, and the round is stored
  // unreliable until ROUND_END supplies the real one.
  | { kind: 'round_start'; token: string; map: string; half: number; surv: 'a' | 'b' | null; demo?: DemoSync }
  // `map` rides along so recordRoundEnd can resolve the round to the map it
  // actually belongs to rather than to whatever had finished by arrival time.
  // `alive` is how many survivors were still standing when the round ended,
  // which is what survival rate is computed from. Null means the reading was
  // absent or malformed, NOT that nobody survived: zero is a real, and the
  // most interesting, value. Optional for the same reason `map` is, an older
  // plugin does not send it.
  | { kind: 'round_end'; token: string; map: string | null; half: number; surv: 'a' | 'b'; score: number; alive: number | null; demo?: DemoSync }
  // Shadow scoring only: stored in match_round_alt, never read by a result.
  | ({ kind: 'alt_round'; token: string } & AltRoundFields)
  /** `sent`: items on the line, a key sent twice counted twice (items keeps
   *  one), so a duplicate watch entry does not look like a lost item. */
  | { kind: 'balance_part'; token: string; half: 1 | 2; part: number; items: Record<string, string>; sent: number }
  /** `watch`: which list the plugin read (pug-match 0.3.14+), the site's
   *  file or its compiled fallback; absent from older plugins. */
  | { kind: 'balance_end'; token: string; half: 1 | 2; parts: number; items: number; watch?: 'file' | 'builtin' }
  | { kind: 'round_stat'; token: string; half: 1 | 2; steamid: string; stats: Record<string, number> }
  /** One rostered player's average ping (ms) and loss (percent) over a round,
   *  from `samples` reads 10 s apart. See src/serverPick.ts. */
  | { kind: 'ping'; token: string; half: 1 | 2; steamid: string; ms: number; loss: number; samples: number }
  | { kind: 'round_stats_end'; token: string; half: 1 | 2; players: number; skillDetect: boolean }
  | { kind: 'round_mark'; token: string; half: 1 | 2; mark: 'panic' | 'finale_start' | 'finale_radio'; tMs: number }
  // One discrete thing that happened, for the live feed. Generic on purpose:
  // the plugin decides the `kind` and the page renders per kind, so a new
  // event type needs no backend change. `seq` is per-match monotonic and makes
  // a duplicated datagram an upsert over itself rather than a double count.
  | {
      kind: 'live_event'; token: string; seq: number; event: string;
      actor: string; target: string | null; value: number;
      // -1 when the plugin predates round timing. Distinct from 0, which is
      // a real event in the first millisecond of a round.
      half: number; tMs: number;
      // Data feeds (docs/data-feeds-2026-10-10.md): the survivor's flow %,
      // the team's, and what caused an incap/death/tank_death. Absent from
      // an older plugin; null when the plugin sent -1 (unknown).
      flow?: number | null; prog?: number | null; cause?: string;
    }
  // In-game chat. Its own line type rather than an EVENT because EVENT's
  // fields are kind/actor/target/an integer value, and a message is free text.
  //
  // `seq` is the SAME counter EVENT uses, not a second one. One monotonic
  // sequence across both streams is what lets a viewer interleave a message
  // and a death in the order they really happened, and it reuses the dedupe
  // key that already exists.
  //
  // Unlike an event, chat is NOT gated on stats being active: the gate exists
  // to stop counters moving between rounds and during ready-up, which are
  // exactly the moments chat is most worth having. `tMs` is -1 then, the same
  // sentinel RoundMs() already returns.
  | {
      kind: 'chat'; token: string; seq: number; half: number; tMs: number;
      steamid: string; team: 'a' | 'b' | null; message: string;
    }
  // The two lines below carry NO token, so neither has a `token` field and
  // neither can pass the listener's token gate. LogListener admits them only
  // from a game server's own address. Both can only ever produce a hint.
  //
  // From l4d_consistency.smx: a human who connected, never entered the game
  // and left by their own hand on a map that forced files. That is what a
  // file-consistency rejection looks like from the server, and also what a
  // cancelled loading screen looks like. `secs` is -1 when the plugin could
  // not read the connection time.
  | { kind: 'signon_drop'; steamid: string; secs: number; forced: number; name: string }
  // `reason` is the extra fields l4d_lilac_report 0.2.0+ adds for aimbot,
  // aimlock and bhop, straight off Little Anti-Cheat's own forwards. Absent
  // for every other cheat and for an older plugin, which sends none of them.
  | { kind: 'lilac_flag'; steamid: string; cheat: number; banned: boolean; reason?: LilacReason }
  // A client setting that matters for fairness, only when the value is out of
  // bounds: cpu_level from l4d_cvarwatch.smx once per connection (0 thins
  // smoke, fire and the boomer cloud enough to see through), and the net
  // settings from pug-match's rates gate once per player per live spell.
  | { kind: 'cvar_flag'; steamid: string; cvar: WatchedCvar; value: number; act: CvarAct }
  // A crash spray (a malformed VTF, the L4D2-Community-Update #115 exploit)
  // caught by spray_exploit_fixer, reported by l4d_spray_report.smx. Blocked
  // already: this is the record of the attempt. `crc` is the spray's file
  // name, `off` the header byte that failed (-2 for a size mismatch) and `val`
  // the byte found there (-2 again for a size mismatch).
  | { kind: 'spray_exploit'; steamid: string; crc: string; off: number; val: number }
  | {
      kind: 'input_burst'; steamid: string; burstKind: 'fire' | 'pounce' | 'bhop'; weapon: string;
      groundTicks: number; airPresses: number; serverTick: number; clientTick: number; intervals: number[];
      // Wire 1 (plugin 0.1.0) timed intervals by server tick; wire 2 times them
      // by usercmd and adds the server ticks the burst spanned as a cross-check.
      wire: 1 | 2; serverSpan: number | null;
      // How long each press was held, one per PRESS; null from plugin 0.1.0.
      holds: number[] | null;
      // The server's tick rate (plugin 0.5.0 `rate=`). Absent is 100.
      tickrate?: number;
    }
  // The plugin's budget for one kind of burst ran out for this player this
  // round: everything of that kind after it, until the round ends, is missing.
  | { kind: 'input_cap'; steamid: string; burstKind: 'fire' | 'pounce' | 'bhop'; serverTick: number }
  // l4d_inputstats 0.3.0: a live player's usercmds stopped for `gap` ticks and
  // then `cmds` of them ran in one tick. `missed` cmdnums never arrived (loss);
  // `lunging` is 1 for a hunter hung mid-pounce, 0 not, -1 not a hunter.
  | {
      kind: 'input_stall'; steamid: string; serverTick: number; gap: number; missed: number; cmds: number;
      team: number; cls: number; lunging: number;
      // As on a burst: plugin 0.5.0's `rate=`, absent is 100.
      tickrate?: number;
    }
  // l4d_inputstats 0.4.0: a human survivor killed a human SI, for the aim
  // rules (src/aimRules.ts). `pre` is the largest view change, in degrees
  // (great-circle, pitch and yaw), between the kill and any view in the 300
  // ms before it; `back` the closest the view came, in the 1000 ms after, to
  // where it was 300 ms before. back -1: unknown (the killer left, died or
  // changed team first), never a return.
  | {
      kind: 'si_kill'; steamid: string; weapon: string; headshot: boolean; dist: number;
      pre: number; back: number; victimClass: SiKillClass;
    }
  // The engine's own `"name<uid><STEAM_1:Y:Z><>" entered the game` line.
  | { kind: 'entered'; steamid: string }
  // The look (time of day, weather, moon, event, power) l4d_nightmode is
  // running on the map, from that plugin's own "[nightmode] look" line, sent
  // when a round goes live. Token-less and unsigned like "entered the game":
  // l4d_nightmode is not pug-match and cannot sign, so the sender's address
  // is the only gate (src/logListener.ts) and src/logAuth.ts never holds it
  // to a signature. `layers` is null when the plugin left the map stock.
  | { kind: 'look'; title: string; preset: string; layers: LookLayers | null }
  // Where a client connected from, emitted for EVERY human that joins the box
  // whether or not a match is being tracked and whether or not they are on a
  // roster: an account nobody expected is exactly the one worth correlating.
  // Token-less, so LogListener admits it on the sender's address alone. The
  // address is used to compute a hash and is never stored; see
  // src/playerNetworks.ts. `country` is absent when the GeoIP extension is
  // not loaded, which is normal and not an error.
  | { kind: 'player_net'; steamid: string; ip: string; country: string | null }
  // SourceTV spectators, from l4d_tvwatch.smx: no token and no steamid, since
  // SourceTV clients never authenticate one. `slot` identifies which spectator
  // a join and its later leave belong to. `name` is last on every variant that
  // has one, the same protection MATCH_ROSTER's name= has, and on `leave`
  // `reason` (the engine's own disconnect text) sits between `reason=` and the
  // first ` name=` for the same reason. `start`/`stop` carry nothing
  // player-controlled at all.
  | { kind: 'sourcetv'; event: 'join'; slot: number; ip: string; country: string | null; name: string }
  | { kind: 'sourcetv'; event: 'leave'; slot: number; reason: string; name: string }
  | { kind: 'sourcetv'; event: 'start' | 'stop' }
  // Every chat line and every name, from every human on the box, in a match
  // or not, for the conduct alerts (src/conductFlags.ts). The rostered-only
  // CHAT line above still feeds the match chat log; these feed nothing else.
  // `team` is the game's team number: 1 spectator, 2 survivors, 3 infected.
  // `scope` is whether the player typed to everyone or to their team
  // (pug-match 0.3.16 on); null from an older plugin.
  | { kind: 'say'; steamid: string; team: number | null; message: string; scope: 'all' | 'team' | null }
  | { kind: 'name'; steamid: string; event: 'connect' | 'change'; name: string }
  // A player's private message to staff (/staff, src/serverChat.ts). Same
  // text-last rule as PUGSAY.
  | { kind: 'staff_in'; steamid: string; team: number | null; message: string }
  // pug-match's answer to sm_pug_staffsay: how many players the send with
  // this id reached. 0 is a whisper to a player who is not on the server.
  | { kind: 'staff_sent'; sendId: number; delivered: number }
  // An in-game /mod call (src/modCalls.ts). `target` is a SteamID64 or one of
  // the targetless words the plugin sends when the caller did not aim at a
  // player. `matchId`/`ordinal`/`half`/`tMs` are the round moment, present
  // only inside a match or a round the way PHASE fields are. `map` is the
  // server's current map as the plugin saw it, so a call outside a match
  // still says where it came from; null from an older plugin.
  | { kind: 'call'; steamid: string; target: string; callerTeam: number | null; reason: ModCallReason;
      matchId: number | null; ordinal: number | null; half: number | null; tMs: number | null;
      via: 'game' | 'tv'; map: string | null; text: string }
  // Queue side games (plugin/pug-sidegame.sp). Token-less as far as the
  // listener is concerned: src/sideGames.ts compares the token to the game
  // it is running and drops anything else.
  | { kind: 'side'; event: SideLogEvent; token: string; steamid: string | null; map: string | null; campaign: string | null }
  // A captain's in-game command (plugin/l4d_booking.sp 1.1.0, plan 4b). No
  // token: the plugin only emits this while a booking's password is on the
  // box, and the site re-checks the sender against the booking's own
  // confirmed sides (src/bookings/runner.ts onCommand) before acting, so the
  // plugin's own captain list is only a courtesy. `arg` is free text, at most
  // 64 characters, trimmed; empty when the plugin sent `arg=` with nothing
  // after it.
  | { kind: 'booking_cmd'; steamid: string; cmd: BookingCmd; arg: string }
  // !rq in game: queue again when this match ends (src/matchRequeue.ts). No
  // token, so address-gated like PUGCALL; the site re-checks that the player
  // is rostered on that match and that the match is on the sending box.
  | { kind: 'requeue'; steamid: string; matchId: number; on: boolean }
  // The funnel, survivor downs, round-end flow and SI lives (src/dataFeedParse.ts).
  | DataFeedEvent;

/** Parse `key=val key=val` pairs from the remainder of a PUG line. */
/** The phase fields shared by PHASE and HEARTBEAT. Plugin team numbers are
 *  1 and 2 for pug a and b; anything else is nobody. An unknown state is
 *  null rather than stored: the page renders a fixed set of words. */
function phaseOf(state: string | undefined, rest: Record<string, string>): Phase | null {
  if (!state || !(PHASE_STATES as readonly string[]).includes(state)) return null;
  const team = rest.team === '1' ? 'a' : rest.team === '2' ? 'b' : null;
  const limit = intOf(rest.limit) ?? 0;
  const unready = (rest.unready ?? '').split(',').filter((id) => /^\d{17}$/.test(id));
  const phase: Phase = { state: state as PhaseState, team, limit: limit < 0 ? 0 : limit, leave: rest.leave === '1', unready };
  if (state === 'paused' && /^\d{17}$/.test(rest.by ?? '')) phase.by = rest.by;
  if (state === 'paused' && rest.admin === '1') phase.admin = true;
  return phase;
}

function kv(parts: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const p of parts) {
    const eq = p.indexOf('=');
    if (eq > 0) out[p.slice(0, eq)] = p.slice(eq + 1);
  }
  return out;
}

function intOf(s: string | undefined): number | null {
  if (s === undefined || !/^-?\d+$/.test(s)) return null;
  return Number(s);
}

/** Both keys or neither: a tick without the rate cannot be converted, and
 *  the pair is optional on the round lines, so a bad reading drops the sync,
 *  never the round. */
function demoSyncOf(rest: Record<string, string>): { demo?: DemoSync } {
  const tick = intOf(rest.demotick);
  const hz = intOf(rest.hz);
  if (tick === null || hz === null || tick < 0 || hz <= 0 || hz > 1000) return {};
  const shifts = demoShiftsOf(rest.demoshift);
  return { demo: shifts ? { tick, hz, shifts } : { tick, hz } };
}

/** match_rounds.demo_shifts back into shifts: [] for NULL or anything that
 *  is not the stored shape, so a damaged column loses the pauses and never
 *  the sync. */
export function storedDemoShifts(json: string | null): DemoShift[] {
  if (json === null) return [];
  let v: unknown;
  try { v = JSON.parse(json); } catch { return []; }
  if (!Array.isArray(v) || v.length > MAX_DEMO_SHIFTS) return [];
  const out: DemoShift[] = [];
  for (const e of v) {
    const tMs = (e as { tMs?: unknown })?.tMs;
    const ticks = (e as { ticks?: unknown })?.ticks;
    if (!Number.isInteger(tMs) || !Number.isInteger(ticks) || (tMs as number) < 0 || (ticks as number) <= 0) return [];
    out.push({ tMs: tMs as number, ticks: ticks as number });
  }
  return out;
}

/** `t:ticks,t:ticks` in round order, or null for absent or anything
 *  malformed: a bad list loses the pauses, never the sync itself. */
function demoShiftsOf(s: string | undefined): DemoShift[] | null {
  if (s === undefined) return null;
  const parts = s.split(',');
  if (parts.length > MAX_DEMO_SHIFTS) return null;
  const out: DemoShift[] = [];
  for (const part of parts) {
    const m = /^(\d+):(\d+)$/.exec(part);
    if (!m) return null;
    const tMs = Number(m[1]);
    const ticks = Number(m[2]);
    if (ticks <= 0 || ticks > 10_000_000 || tMs > 100_000_000) return null;
    if (out.length > 0 && tMs < out[out.length - 1].tMs) return null;
    out.push({ tMs, ticks });
  }
  return out;
}

function intRange(s: string | undefined, min: number, max: number): number | null {
  const v = intOf(s);
  return v === null || v < min || v > max ? null : v;
}

function floatOf(s: string | undefined): number | null {
  if (s === undefined || !/^-?\d+(\.\d+)?$/.test(s)) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

/** LilAC's degree measurements (ldelta/ltd/maxd/totd): -1 for "unknown/stale",
 *  else a plausible reading. Anything else is refused rather than guessed at. */
function measureOf(s: string | undefined): number | null {
  const v = floatOf(s);
  if (v === null) return null;
  return v === -1 || (v >= 0 && v <= 100000) ? v : null;
}

/** A view-angle distance l4d_inputstats measured: 0 to 180 degrees, since a
 *  great-circle angle cannot be more. */
function degreesOf(s: string | undefined): number | null {
  const v = floatOf(s);
  return v !== null && v >= 0 && v <= 180 ? v : null;
}

/** Field order the plugin itself formats them in: aimbot's, then aimlock's
 *  (maxd/totd/taps/taps1 are the two shared ones), then bhop's, then
 *  aimlock's target trio. A reason only ever has one cheat's subset, so this
 *  single fixed order reproduces any of the three shapes unchanged.
 *  `lself_team` is appended LAST (round 1 fix, 2026-09-24) rather than beside
 *  the target trio it logically belongs with, so a detail string stored by
 *  the previous plugin version (with no lself_team) stays byte-identical to
 *  what this order would have produced for it, and the reverse-parser in
 *  admin/timeline/lilac.ts (which reads key=value pairs, not positions)
 *  needs no change either way. */
const REASON_FIELD_ORDER: (keyof LilacReason)[] = [
  'lflags', 'ldelta', 'ltd', 'maxd', 'totd', 'taps', 'taps1',
  'lbhops', 'ljump', 'ltarget_team', 'ltarget_class', 'ltarget_ghost', 'lself_team',
];

/** The canonical string integrity_flags.detail stores for a lilac_flag with a
 *  reason: every field that was on the line, `key=value`, space separated, in
 *  the order above. Built from the parsed numbers, not the original text, so
 *  `12.30` and `12.3` store identically. */
export function lilacReasonDetail(r: LilacReason): string {
  return REASON_FIELD_ORDER.filter((k) => r[k] !== undefined).map((k) => `${k}=${r[k]}`).join(' ');
}

/** "<n>,<n>", both non-negative integers. */
function pairOf(s: string | undefined): [number, number] | null {
  const m = /^(\d{1,7}),(\d{1,7})$/.exec(s ?? '');
  return m ? [Number(m[1]), Number(m[2])] : null;
}

function teamOf(s: string | undefined): 'a' | 'b' | null {
  return s === 'a' || s === 'b' ? s : null;
}

function halfOf(s: string | undefined): number | null {
  const n = intOf(s);
  return n === 1 || n === 2 ? n : null;
}

const ALT_RAW_KEYS = ['ws', 'wt', 'wr', 'ts', 'tt', 'tr', 'ds', 'dt', 'dr'] as const;

/** Points on the health curve: 0, 5, .., 100% of the map. */
export const ALT_CURVE_POINTS = 21;

/** One curve value or tank position: an integer -1..100. */
function curveValue(s: string): number | null {
  if (!/^-?\d{1,3}$/.test(s)) return null;
  const v = Number(s);
  return v >= -1 && v <= 100 ? v : null;
}

/** `curve=` as sent: exactly 21 comma separated integers, each -1..100.
 *  Anything else is null, so a bad curve is dropped on its own and the rest
 *  of the line still counts. */
export function parseAltCurve(s: string | undefined): number[] | null {
  if (s === undefined) return null;
  const parts = s.split(',');
  if (parts.length !== ALT_CURVE_POINTS) return null;
  const out: number[] = [];
  for (const p of parts) {
    const v = curveValue(p);
    if (v === null) return null;
    out.push(v);
  }
  return out;
}

/** `tankat=<open>,<close>`, each -1..100. A close with no open (a window
 *  cannot close before one opened) is malformed. Null pair when absent or bad. */
export function parseAltTankAt(s: string | undefined): { open: number; close: number } | null {
  if (s === undefined) return null;
  const parts = s.split(',');
  if (parts.length !== 2) return null;
  const open = curveValue(parts[0]);
  const close = curveValue(parts[1]);
  if (open === null || close === null) return null;
  if (open === -1 && close !== -1) return null;
  return { open, close };
}

/** A float in lo..hi, or null when absent, malformed or out of range. */
function altRange(s: string | undefined, lo: number, hi: number): number | null {
  const v = floatOf(s);
  return v !== null && v >= lo && v <= hi ? v : null;
}

/** The fields of one ALT_ROUND, from the UDP line or the match dump (both
 *  carry the same `key=val` set). Null unless every field is present and well
 *  formed: this is a shadow record, so a doubtful line is dropped whole rather
 *  than stored in part. `wm`/`dm` are multipliers x100; `tankpct=-1
 *  tankby=none` is the only way to say no tank window closed. The exception is
 *  the optional fields added later (`curve=`, `tankat=`, the health curve, and
 *  hr2's `len=`, `wp=`, `td=`, `tdp=`): each is null when absent or malformed
 *  and never decides whether the line counts. Any rule name of the right shape
 *  is stored (hr1 and hr2 today); the report reads only the rules it knows. */
export function parseAltFields(kv: Record<string, string>): AltRoundFields | null {
  const half = halfOf(kv.half);
  const surv = teamOf(kv.surv);
  if (!kv.map || half === null || surv === null) return null;
  if (!/^[a-z0-9_]{1,16}$/.test(kv.rule ?? '')) return null;
  const nonNeg = (s: string | undefined): number | null => {
    const v = intOf(s);
    return v !== null && v >= 0 ? v : null;
  };
  const walk = nonNeg(kv.walk);
  const tank = nonNeg(kv.tank);
  const door = nonNeg(kv.door);
  const wm = nonNeg(kv.wm);
  const dm = nonNeg(kv.dm);
  const tanks = nonNeg(kv.tanks);
  const survivorsIn = nonNeg(kv.in);
  if (walk === null || tank === null || door === null || wm === null || dm === null || tanks === null || survivorsIn === null) return null;
  const raw = {} as AltRaw;
  for (const k of ALT_RAW_KEYS) {
    const v = floatOf(kv[k]);
    if (v === null || v < 0) return null;
    raw[k] = v;
  }
  const pct = intOf(kv.tankpct);
  let tankPct: number | null;
  let tankBy: AltRoundFields['tankBy'];
  if (kv.tankby === 'none') {
    if (pct !== -1) return null;
    tankPct = null;
    tankBy = null;
  } else if (kv.tankby === 'surv' || kv.tankby === 'other' || kv.tankby === 'gone') {
    if (pct === null || pct < 0 || pct > 100) return null;
    tankPct = pct;
    tankBy = kv.tankby;
  } else return null;
  // Optional, newer fields: a bad one is dropped alone, never the line.
  const tankAt = parseAltTankAt(kv.tankat);
  const tdp = intOf(kv.tdp);
  const mapLen = altRange(kv.len, 0, Infinity);
  // hold= is horde ground INSIDE len=, so the map's own length (len - hold)
  // must stay above 0: 0 is fine (not a hold finale), anything at or above
  // len=, negative or malformed is read as absent and flagged (holdBad).
  const holdRaw = altRange(kv.hold, 0, Infinity);
  const holdUnits = holdRaw !== null && (holdRaw === 0 || (mapLen !== null && holdRaw < mapLen)) ? holdRaw : null;
  const cfgParsed = parseHrConfig(kv.cfg);
  const rules = cfgParsed ?? HR2;
  return {
    map: kv.map, half: half as 1 | 2, surv, rule: kv.rule!, walk, tank, door,
    walkMult: wm / 100, doorMult: dm / 100, raw, tankPct, tankBy, tanks, survivorsIn,
    curve: parseAltCurve(kv.curve), tankOpen: tankAt?.open ?? null, tankClose: tankAt?.close ?? null,
    // The plugin caps the walking pool at the walk cap (the fallback with no
    // length) and the tank damage points at the damage part: 1100 and 100 by
    // default, the half's own settings when it sent cfg= (0.3.54).
    mapLen, walkPool: altRange(kv.wp, 0, Math.max(rules.walkCap, rules.walkFallback)), tankDmg: altRange(kv.td, 0, 1),
    tankDmgPts: tdp !== null && tdp >= 0 && tdp <= Math.round(rules.tankDmgPool) ? tdp : null,
    // 0.3.54's fields are set only when the line carries them, so a record
    // from an older server is exactly what it was before.
    ...(kv.hold !== undefined ? { holdUnits, holdBad: holdUnits === null } : {}),
    ...(kv.cfg !== undefined ? { cfg: cfgParsed === null ? null : hrConfigToken(cfgParsed), cfgBad: cfgParsed === null } : {}),
  };
}

/** The plugin encodes exactly '%' and ' ' in balance keys and values. */
export function pctDecode(s: string): string {
  return s.replace(/%20/g, ' ').replace(/%25/g, '%');
}

const BAL_ITEM_RE = /^[cxpfdw]:/;
const STAT_KEY_RE = /^[a-z0-9_]{1,40}$/;
const ROUND_MARKS = new Set(['panic', 'finale_start', 'finale_radio']);

/** The engine's `L MM/DD/YYYY - HH:MM:SS: ` stamp, which opens every log line. */
const LOG_STAMP_RE = /L \d{2}\/\d{2}\/\d{4} - \d{2}:\d{2}:\d{2}: /;

/** What the server logged: the first line of the datagram, from just after
 *  the engine's stamp. The FIRST stamp is the engine's own, since the only
 *  thing ahead of it is the five byte datagram header, so a stamp typed into
 *  chat or a name is just more body. A datagram with no stamp at all is taken
 *  whole. */
function lineBody(text: string): string {
  const stamp = LOG_STAMP_RE.exec(text);
  return (stamp ? text.slice(stamp.index + stamp[0].length) : text).split('\n', 1)[0].trimEnd();
}

/** What pug-logauth.inc appends to a line once the backend has pushed the
 *  server a secret: a boot stamp and a per-server counter, then the first four
 *  bytes of HMAC-SHA1 over everything on the line before " mac=". `lseq`, not
 *  `seq`, because EVENT and CHAT already have a per-match `seq=`. */
const AUTH_TRAILER_RE = / lseq=(\d{1,10})\.(\d{1,10}) mac=([0-9a-f]{8})$/;

export interface LogAuthTrailer {
  /** The exact bytes the MAC covers: the line from just after the engine's
   *  stamp up to, not including, " mac=". */
  signed: Buffer;
  boot: number;
  seq: number;
  mac: string;
}

/**
 * The signature trailer of a datagram, or null when the line has none.
 *
 * Read from the BYTES, through latin1, which maps every byte to one character
 * and back. The grammar below decodes as UTF-8, and a name or a chat message
 * that is not valid UTF-8 comes out of that with replacement characters, which
 * re-encode to different bytes than the plugin signed.
 *
 * Checking the MAC is src/logAuth.ts's business; this only finds it.
 */
export function readLogAuthTrailer(buf: Buffer): LogAuthTrailer | null {
  const line = lineBody(buf.toString('latin1'));
  const m = AUTH_TRAILER_RE.exec(line);
  if (!m) return null;
  const signed = Buffer.from(line.slice(0, line.length - ' mac='.length - m[3].length), 'latin1');
  return { signed, boot: Number(m[1]), seq: Number(m[2]), mac: m[3] };
}

/** Anchored at BOTH ends, and the name is greedy, so the fields read are the
 *  last `<uid><steamid><team>` on the line: the engine's own. A name that
 *  contains a whole fake suffix only ends up inside the name group. A `say`
 *  line cannot match either, because it ends with a closing quote. */
/** A ground/air press counter above this did not come from a real round; the
 *  plugin caps bursts long before here. Keeps an absurd value out of the data. */
const MAX_TICK_COUNTER = 100000;

/** LilAC's CHEAT_MAX. A number at or above it is not something it can report. */
const LILAC_CHEAT_MAX = 11;

const ENTERED_RE = /^".*<\d+><(STEAM_\d:[01]:\d{1,10})><[^<>"]*>" entered the game$/;

export interface LookLayers { time: string; weather: string; moon: string; event: string; power: string }
// l4d_nightmode 0.8: `[nightmode] look "Midnight" preset "midnight" time=midnight
// weather=clear moon=pale event=none power=on`, or `look "default" preset "default"`
// with no layers for a map it left stock. The title is the plugin's own display
// string (it can hold an apostrophe: "Hallow's Eve"); nothing on the line is
// player text.
const LOOK_RE = /^\[nightmode\] look "([^"]{1,64})" preset "([^"]{1,64})"(?: time=([a-z0-9_-]{1,32}) weather=([a-z0-9_-]{1,32}) moon=([a-z0-9_-]{1,32}) event=([a-z0-9_-]{1,32}) power=([a-z0-9_-]{1,32}))?$/;

/**
 * The token-less lines: `L4DC SIGNON_DROP ...` from l4d_consistency.smx and the
 * engine's "entered the game". Returns undefined when the line is neither, so
 * the caller carries on to the PUG grammar; null when it is one of ours but
 * malformed.
 *
 * The marker is NOT searched for anywhere in the datagram. These lines are
 * protected only by the sender's address, and the game server's address also
 * sends every chat line
 * (`"name<2><STEAM_1:0:5><Survivor>" say "L4DC SIGNON_DROP steamid=..."`). So
 * the marker must be the first thing in lineBody(), which no player controlled
 * text can be: every engine line about a player opens with a quote.
 */
function parseSourcePinned(body: string): LogEvent | null | undefined {

  if (body.startsWith('L4DC ')) {
    // Name is last and takes the rest of the line. Every other field is read
    // from the slice BEFORE the first ` name=`, the CHAT treatment, so a name
    // like "x steamid=76561198000000009" cannot overwrite the real steamid.
    const at = body.indexOf(' name=');
    if (at < 0) return null;
    const head = body.slice(0, at).split(/\s+/);
    if (head[1] !== 'SIGNON_DROP') return null;
    const rest = kv(head.slice(2));
    const steamid = steamId64Of(rest.steamid ?? '');
    const secs = intOf(rest.secs);
    const forced = intOf(rest.forced);
    const name = body.slice(at + ' name='.length).trim().slice(0, 64);
    if (!steamid || secs === null || secs < -1 || forced === null || forced < 1 || !name) return null;
    return { kind: 'signon_drop', steamid, secs, forced, name };
  }

  // Flags from l4d_lilac_report.smx, which bridges Little Anti-Cheat's own
  // forwards onto this stream. Same anchoring as every other token-less line,
  // and again nothing free-text on it: the only identity is a steamid.
  if (body.startsWith('L4DL ')) {
    const f = kv(body.split(/\s+/).slice(1));
    const steamid = steamId64Of(f.id ?? '');
    const cheat = intOf(f.cheat);
    const banned = f.banned;
    if (!steamid) return null;
    if (cheat === null || cheat < 0 || cheat >= LILAC_CHEAT_MAX) return null;
    if (banned !== '0' && banned !== '1') return null;

    // Every extra field is optional: 0.2.0+ sends a subset depending on
    // `cheat` (aimbot/aimlock/bhop), an older plugin sends none at all, and a
    // field that IS present but out of range rejects the whole line, same as
    // every other rule here. Ranges are LilAC/l4d_lilac_report's own: -1 is
    // its "unknown/stale" sentinel, never a guess.
    const reason: LilacReason = {};
    let hasReason = false;
    let bad = false;
    const setInt = (key: keyof LilacReason, min: number, max: number): void => {
      const raw = f[key];
      if (raw === undefined) return;
      const v = intRange(raw, min, max);
      if (v === null) { bad = true; return; }
      reason[key] = v;
      hasReason = true;
    };
    const setMeasure = (key: 'ldelta' | 'ltd' | 'maxd' | 'totd'): void => {
      const raw = f[key];
      if (raw === undefined) return;
      const v = measureOf(raw);
      if (v === null) { bad = true; return; }
      reason[key] = v;
      hasReason = true;
    };
    setInt('lflags', -1, 15);
    setMeasure('ldelta');
    setMeasure('ltd');
    setMeasure('maxd');
    setMeasure('totd');
    setInt('taps', 0, 1000);
    setInt('taps1', 0, 1000);
    // -1 is LilAC's "unknown" sentinel here too: the plugin sends
    // `lbhops=-1 ljump=-1` for every bhop flag until a server carries the
    // fork's reason forward, so rejecting -1 dropped the bhop flag itself,
    // not just its reason.
    setInt('lbhops', -1, 1000);
    setInt('ljump', -1, 100000);
    setInt('ltarget_team', -1, 3);
    setInt('ltarget_class', -1, 8);
    setInt('ltarget_ghost', -1, 1);
    setInt('lself_team', -1, 3);
    if (bad) return null;

    return {
      kind: 'lilac_flag', steamid, cheat, banned: banned === '1',
      ...(hasReason ? { reason } : {}),
    };
  }

  // Crash sprays from l4d_spray_report.smx. Anchored like L4DL, and nothing
  // free-text on it: a steamid, a hex file name and two small numbers.
  if (body.startsWith('L4DS ')) {
    const f = kv(body.split(/\s+/).slice(1));
    const steamid = steamId64Of(f.id ?? '');
    const crc = (f.crc ?? '').toLowerCase();
    const off = intRange(f.off, -2, 63);
    const val = intRange(f.val, -2, 255);
    if (!steamid || !/^[0-9a-f]{8}$/.test(crc) || off === null || val === null) return null;
    return { kind: 'spray_exploit', steamid, crc, off, val };
  }

  // Client settings from l4d_cvarwatch.smx. Anchored like L4DL, and the value
  // is the client's own string, so only a plain number gets through.
  if (body.startsWith('L4DV ')) {
    const f = kv(body.split(/\s+/).slice(1));
    const steamid = steamId64Of(f.id ?? '');
    if (!steamid || !(WATCHED_CVARS as readonly string[]).includes(f.cvar ?? '')) return null;
    if (!/^-?\d{1,7}(\.\d{1,6})?$/.test(f.value ?? '')) return null;
    const act = f.act ?? 'live';
    if (!(CVAR_ACTS as readonly string[]).includes(act)) return null;
    return { kind: 'cvar_flag', steamid, cvar: f.cvar as WatchedCvar, value: Number(f.value), act: act as CvarAct };
  }

  // Input bursts from l4d_inputstats.smx. Same anchoring as SIGNON_DROP and for
  // the same reason, but with nothing free-text on the line at all: the only
  // identity field is a steamid, so there is no name for a crafted one to
  // impersonate. Anything the plugin could not have produced is refused rather
  // than repaired, so a forged or corrupt line stays out of the statistics.
  if (body.startsWith('L4DM ')) {
    const f = kv(body.split(/\s+/).slice(1));
    const steamid = steamId64Of(f.id ?? '');
    // Plugin 0.5.0 says the server's tick rate on burst and stall lines, and
    // every tick count on the line is at that rate. Absent is 100, which is
    // what every earlier plugin ran at. Outside the rates a server can run,
    // the line is refused: the counts would mean nothing we can read.
    const tickrate = f.rate === undefined ? undefined : intRange(f.rate, MIN_TICKRATE, MAX_TICKRATE);
    if (tickrate === null) return null;
    const rated = tickrate === undefined ? {} : { tickrate };
    // A stall (plugin 0.3.0). Every field is a small integer the plugin made;
    // anything else refuses the line.
    if (f.k === 'stall') {
      const n = (k: string, lo: number, hi: number): number | null => {
        const v = intOf(f[k]);
        return v !== null && v >= lo && v <= hi ? v : null;
      };
      // The plugin's one second ceiling on a stall, at the line's rate.
      const tick = n('st', 0, MAX_TICK_COUNTER), gap = n('gap', 1, ticksAtMost(100, rateOf(tickrate)));
      const missed = n('miss', 0, 10_000);
      const cmds = n('cmds', 0, 10_000), team = n('team', 0, 3), cls = n('cls', 0, 8);
      const lunging = f.lunge === '-1' ? -1 : n('lunge', 0, 1);
      if (!steamid || f.v !== '2') return null;
      if (tick === null || gap === null || missed === null || cmds === null || team === null || cls === null || lunging === null) return null;
      return { kind: 'input_stall', steamid, serverTick: tick, gap, missed, cmds, team, cls, lunging, ...rated };
    }
    // An SI kill (plugin 0.4.0). Its own wire version, 3: the stall and
    // burst branches still require 2, and this is a new shape. Every field is
    // a number, a known class or a normalised weapon name; anything else
    // refuses the line.
    if (f.k === 'sikill') {
      const weapon = f.w ?? '';
      const dist = intRange(f.dist, 0, 100_000);
      const pre = degreesOf(f.pre);
      const back = floatOf(f.back) === -1 ? -1 : degreesOf(f.back);
      const cls = f.cls ?? '';
      if (!steamid || f.v !== '3') return null;
      if (!/^[a-z0-9_]{1,32}$/.test(weapon)) return null;
      if (f.hs !== '0' && f.hs !== '1') return null;
      if (dist === null || pre === null || back === null) return null;
      if (!(SI_KILL_CLASSES as readonly string[]).includes(cls)) return null;
      return {
        kind: 'si_kill', steamid, weapon, headshot: f.hs === '1', dist, pre, back, victimClass: cls as SiKillClass,
      };
    }
    // The budget marker: no burst on it, only which kind stopped being sent.
    if (f.k === 'cap') {
      const tick = intOf(f.st);
      if (!steamid || tick === null || tick < 0) return null;
      if (f.c !== 'fire' && f.c !== 'pounce' && f.c !== 'bhop') return null;
      if (f.v !== undefined && f.v !== '2') return null;
      return { kind: 'input_cap', steamid, burstKind: f.c, serverTick: tick };
    }
    const burstKind = f.k;
    const weapon = (f.w ?? '').slice(0, 32);
    const n = intOf(f.n);
    const groundTicks = intOf(f.g);
    const airPresses = intOf(f.a);
    const serverTick = intOf(f.st);
    const clientTick = intOf(f.ct);
    // A burst closes after 300 ms of silence, so the largest interval or hold
    // the plugin can send depends on the rate: 30 at 100 tick, 38 at 128.
    const maxTicks = burstMaxTicks(rateOf(tickrate));
    const intervals = decodeIntervals(f.d ?? '', undefined, maxTicks);
    if (!steamid || !intervals) return null;
    if (burstKind !== 'fire' && burstKind !== 'pounce' && burstKind !== 'bhop') return null;
    if (n === null || n !== intervals.length) return null;
    if (groundTicks === null || groundTicks < 0 || groundTicks > MAX_TICK_COUNTER) return null;
    if (airPresses === null || airPresses < 0 || airPresses > MAX_TICK_COUNTER) return null;
    if (serverTick === null || serverTick < 0 || clientTick === null || clientTick < 0) return null;
    if (!/^[a-z0-9_]*$/.test(weapon)) return null;
    // Every key below is optional, because plugin 0.1.0 sends none of them and
    // stays live until 0.2.0 is staged. Present, each is held to the same
    // standard as the rest: a value the plugin could not have produced refuses
    // the whole line. A version this parser does not know may have changed
    // what a field MEANS, so it is refused rather than guessed at.
    const wire = f.v === undefined ? 1 : intOf(f.v);
    if (wire !== 1 && wire !== 2) return null;
    const serverSpan = f.sp === undefined ? null : intOf(f.sp);
    if (f.sp !== undefined && (serverSpan === null || serverSpan < 0 || serverSpan > MAX_TICK_COUNTER)) return null;
    // One hold per press, so one more than the gaps between them. A bhop line
    // is a single jump whose one interval is a placeholder: one hold.
    const holds = f.h === undefined ? null : decodeIntervals(f.h, MAX_HOLDS, maxTicks);
    if (f.h !== undefined && (!holds || holds.length !== (burstKind === 'bhop' ? 1 : n + 1))) return null;
    return {
      kind: 'input_burst', steamid, burstKind, weapon, groundTicks, airPresses, serverTick, clientTick, intervals,
      wire, serverSpan, holds, ...rated,
    };
  }

  // Chat and names for the conduct alerts. The text is LAST and every other
  // field is read from the slice BEFORE it, the CHAT treatment, so a message
  // or a name with "steamid=..." typed into it cannot move the line onto
  // another account. That is the whole reason these come from the plugin
  // rather than from the engine's own say and "changed name" lines, whose
  // player-controlled name comes FIRST and can be built to look like someone
  // else's <uid><steamid><team>.
  if (body.startsWith('PUGSAY ') || body.startsWith('PUGNAME ') || body.startsWith('PUGSTAFF ')) {
    const say = body.startsWith('PUGSAY ');
    const staff = body.startsWith('PUGSTAFF ');
    const marker = say || staff ? ' msg=' : ' name=';
    const at = body.indexOf(marker);
    if (at < 0) return null;
    const head = kv(body.slice(0, at).split(/\s+/).slice(1));
    const text = body.slice(at + marker.length);
    const steamid = steamId64Of(head.steamid ?? '');
    if (!steamid || !text.trim()) return null;
    const teamNo = intOf(head.team);
    const team = teamNo !== null && teamNo >= 0 && teamNo <= 3 ? teamNo : null;
    if (staff) return { kind: 'staff_in', steamid, team, message: text };
    if (say) {
      const scope = head.scope === 'all' || head.scope === 'team' ? head.scope : null;
      return { kind: 'say', steamid, team, scope, message: text };
    }
    if (head.event !== 'connect' && head.event !== 'change') return null;
    return { kind: 'name', steamid, event: head.event, name: text.slice(0, 128) };
  }

  // Token-less like PUGNET: the marker opens the line, nothing a player types
  // can reach it, and neither field is player text.
  if (body.startsWith('PUGSTAFFSENT ')) {
    const f = kv(body.slice('PUGSTAFFSENT '.length).split(/\s+/));
    const sendId = intOf(f.id);
    const delivered = intOf(f.delivered);
    if (sendId === null || sendId < 1 || delivered === null || delivered < 0) return null;
    return { kind: 'staff_sent', sendId, delivered };
  }

  // Queue side games (plugin/pug-sidegame.sp). Token-less as far as the
  // listener is concerned: src/sideGames.ts compares the token to the game
  // it is running and drops anything else.
  if (body.startsWith('PUGSIDE ')) {
    const head = kv(body.split(/\s+/).slice(1));
    const event = head.event as SideLogEvent;
    if (!(SIDE_EVENTS as readonly string[]).includes(event)) return null;
    const token = head.token ?? '';
    if (!/^[0-9a-f]{8,64}$/.test(token)) return null;
    let steamid: string | null = null;
    if ((SIDE_PLAYER_EVENTS as readonly string[]).includes(event)) {
      steamid = steamId64Of(head.steamid ?? '');
      if (!steamid) return null;
    }
    const map = head.map !== undefined && /^[A-Za-z0-9_.-]{1,64}$/.test(head.map) ? head.map : null;
    const campaign = head.campaign !== undefined && /^[a-z0-9_]{1,64}$/.test(head.campaign) ? head.campaign : null;
    return { kind: 'side', event, token, steamid, map, campaign };
  }

  // An in-game /mod call (src/modCalls.ts). Same treatment as PUGSAY: the
  // details text is LAST and every other field is read from the slice before
  // the first " text=", so nothing a player types can move the call onto
  // another account, another target or another match. Empty text is allowed:
  // most calls are just a reason and a name.
  if (body.startsWith('PUGCALL ')) {
    const at = body.indexOf(' text=');
    if (at < 0) return null;
    const head = kv(body.slice(0, at).split(/\s+/).slice(1));
    const text = body.slice(at + ' text='.length);
    const steamid = steamId64Of(head.steamid ?? '');
    if (!steamid) return null;
    const rawTarget = head.target ?? '';
    const target = rawTarget === 'team' || rawTarget === 'general' || rawTarget === 'none' ? rawTarget : steamId64Of(rawTarget);
    if (!target) return null;
    const reason = head.reason ?? '';
    if (!(MOD_CALL_REASONS as readonly string[]).includes(reason)) return null;
    const via = head.via;
    if (via !== 'game' && via !== 'tv') return null;
    const team = intOf(head.tteam);
    const match = intOf(head.match);
    const ord = intOf(head.ord);
    const half = intOf(head.half);
    const tms = intOf(head.tms);
    // Optional: a plugin older than the field sends none. A value that is not
    // a plain map name is dropped rather than refusing the whole call.
    const map = head.map !== undefined && /^[A-Za-z0-9_.-]{1,64}$/.test(head.map) ? head.map : null;
    return {
      kind: 'call', steamid, target, reason: reason as ModCallReason, via, map, text,
      callerTeam: team !== null && team >= 0 && team <= 3 ? team : null,
      matchId: match !== null && match > 0 ? match : null,
      ordinal: ord !== null && ord >= 0 ? ord : null,
      half: half === 1 || half === 2 ? half : null,
      tMs: tms !== null && tms >= 0 ? tms : null,
    };
  }

  // !rq / !rq off (pug-match 0.3.38). Nothing player-typed on the line.
  if (body.startsWith('PUGRQ ')) {
    const f = kv(body.slice('PUGRQ '.length).split(/\s+/));
    const steamid = steamId64Of(f.steamid ?? '');
    const matchId = intOf(f.match);
    if (!steamid || matchId === null || matchId < 1 || (f.on !== '0' && f.on !== '1')) return null;
    return { kind: 'requeue', steamid, matchId, on: f.on === '1' };
  }

  // A captain's in-game command (plugin/l4d_booking.sp 1.1.0). Same treatment
  // as PUGCALL and PUGTV's reason=: `arg` is free text and LAST on the line,
  // so `cmd` and `steamid` are read from the slice BEFORE the first ` arg=`
  // only, and nothing a captain types into arg can forge either one. The
  // plugin always sends `arg=`, possibly with nothing after it; a line
  // missing the marker entirely still parses, with arg empty, since in that
  // case there is no free text on the line at all to protect against.
  if (body.startsWith('PUGBOOK ')) {
    const at = body.indexOf(' arg=');
    const head = kv((at < 0 ? body : body.slice(0, at)).split(/\s+/).slice(1));
    const arg = at < 0 ? '' : body.slice(at + ' arg='.length).trim().slice(0, 64);
    const steamid = steamId64Of(head.steamid ?? '');
    const cmd = head.cmd;
    if (!steamid || !BOOKING_CMDS.includes(cmd as BookingCmd)) return null;
    return { kind: 'booking_cmd', steamid, cmd: cmd as BookingCmd, arg };
  }

  // Where a client connected from. Same protection as SIGNON_DROP and for the
  // same reason: no token, so the marker must be the first thing after the
  // engine's stamp, which no player-controlled text can be.
  if (body.startsWith('PUGNET ')) {
    const rest = kv(body.slice('PUGNET '.length).split(/\s+/));
    const steamid = steamId64Of(rest.steamid ?? '');
    const ip = rest.ip ?? '';
    // Shape-checked here rather than downstream: this value decides whether a
    // sighting counts and what its hash is.
    if (!steamid || !/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) return null;
    const cc = (rest.cc ?? '').toUpperCase();
    return { kind: 'player_net', steamid, ip, country: /^[A-Z]{2}$/.test(cc) ? cc : null };
  }

  // SourceTV spectators. Same protection as PUGNET and for the same reason:
  // no token, so the marker must be the first thing after the engine's stamp.
  if (body.startsWith('PUGTV ')) {
    const rest = body.slice('PUGTV '.length);
    const nameAt = rest.indexOf(' name=');
    // start/stop have no name= at all: nothing player-controlled on the line.
    if (nameAt < 0) {
      const head = kv(rest.split(/\s+/));
      return head.event === 'start' || head.event === 'stop' ? { kind: 'sourcetv', event: head.event } : null;
    }
    const head = rest.slice(0, nameAt);
    const name = rest.slice(nameAt + ' name='.length).trim().slice(0, 128);
    if (!name) return null;
    const reasonAt = head.indexOf('reason=');
    if (reasonAt >= 0) {
      // `reason` is free text (the engine's own disconnect string), so, exactly
      // like MATCH_ROSTER's name=, `event` and `slot` are read from the slice
      // BEFORE reason= only: kv() is last-wins, and a reason containing a
      // "slot=" token must not be able to overwrite the real slot.
      const fields = kv(head.slice(0, reasonAt).split(/\s+/));
      const slot = intOf(fields.slot);
      if (fields.event !== 'leave' || slot === null || slot < 0 || slot > 255) return null;
      const reason = head.slice(reasonAt + 'reason='.length).trim().slice(0, 128);
      return { kind: 'sourcetv', event: 'leave', slot, reason, name };
    }
    // join: nothing before name= is free text (ip, cc and slot are the
    // plugin's own values), so kv() over the whole head is safe here.
    const fields = kv(head.split(/\s+/));
    const slot = intOf(fields.slot);
    const ip = fields.ip ?? '';
    if (fields.event !== 'join' || slot === null || slot < 0 || slot > 255) return null;
    if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) return null;
    const cc = (fields.cc ?? '').toUpperCase();
    return { kind: 'sourcetv', event: 'join', slot, ip, country: /^[A-Z]{2}$/.test(cc) ? cc : null, name };
  }

  const look = LOOK_RE.exec(body);
  if (look) {
    const [, title, preset, time, weather, moon, event, power] = look;
    const layers = time !== undefined ? { time, weather, moon, event, power } : null;
    return { kind: 'look', title, preset, layers };
  }

  const entered = ENTERED_RE.exec(body);
  if (entered) {
    const steamid = steamId64Of(entered[1]);
    return steamid ? { kind: 'entered', steamid } : null;
  }
  return undefined;
}

/**
 * Decode a raw srcds log UDP datagram into a typed PUG event, or null if it is
 * not one of ours or is malformed. Never throws. Tolerant of the engine framing
 * being present or absent.
 *
 * The `PUG ` marker must open the line, exactly as the token-less markers
 * must. It used to be searched for anywhere in the datagram, on the reasoning
 * that the token protects these lines. It does not: a match started in game
 * brings its own token, so `say "PUG <any 32 hex> MATCH_CREATE ..."` from a
 * player on the box was a complete, correctly addressed match line.
 */
export function parseLogDatagram(buf: Buffer): LogEvent | null {
  // The signature trailer is taken off before anything reads the line, in
  // every mode: name= and msg= run to the end of the line and would swallow
  // it, and kv() is last-wins, so nothing after them may reach the grammar.
  const line = lineBody(buf.toString('utf8')).replace(AUTH_TRAILER_RE, '');
  const pinned = parseSourcePinned(line);
  if (pinned !== undefined) return pinned;
  if (!line.startsWith('PUG ')) return null;
  const parts = line.split(/\s+/);
  if (parts.length < 3) return null;
  const token = parts[1];
  if (!TOKEN_RE.test(token)) return null;
  const verb = parts[2];
  const rest = kv(parts.slice(3));

  switch (verb) {
    case 'MATCH_START': {
      if (!rest.map) return null;
      return { kind: 'match_start', token, map: rest.map };
    }
    case 'MAP_RESULT': {
      const a = intOf(rest.a), b = intOf(rest.b);
      if (!rest.map || a === null || b === null) return null;
      return { kind: 'map_result', token, map: rest.map, a, b };
    }
    case 'SCORE_CHECK': {
      const pug = pairOf(rest.pug), l4dscores = pairOf(rest.l4dscores);
      if (!rest.map || !pug || !l4dscores) return null;
      // Everything else is garnish: a bad reading costs that key, never the
      // line, since the line exists for the pug/l4dscores comparison.
      return {
        kind: 'score_check', token, map: rest.map, pug, l4dscores,
        engine: pairOf(rest.engine), engineMap: rest.engine_map === 'pug' ? 'pug' : 'slot',
        carry: pairOf(rest.carry) ?? [0, 0], first: teamOf(rest.first),
      };
    }
    case 'ROUND_PARTS': {
      const half = halfOf(rest.half);
      const nums = [rest.score, rest.comp, rest.dist, rest.hb, rest.mult].map((v) => intOf(v));
      if (!rest.map || half === null || nums.some((n) => n === null || n < 0) || !/^[a-z0-9_]{1,16}$/.test(rest.rule ?? '')) return null;
      const [score, comp, dist, hb, mult] = nums as number[];
      const bits = intOf(rest.mapbits);
      const mm = /^\d{1,3}\.\d{1,6}$/.test(rest.mapmult ?? '') ? Number(rest.mapmult) : null;
      // An unreadable stock= costs the field, never the line.
      const stock = rest.stock === undefined ? null : intOf(rest.stock);
      return {
        kind: 'round_parts', token, map: rest.map, half: half as 1 | 2, score, comp, dist, hb, mult,
        mapMult: mm, mapBits: bits, rule: rest.rule,
        ...(stock !== null && stock >= 0 ? { stock } : {}),
      };
    }
    case 'SCORE_NOTE': {
      const half = halfOf(rest.half);
      if (!rest.map || half === null || !/^[a-z0-9_]{1,24}$/.test(rest.kind ?? '')) return null;
      const n = (v: string | undefined) => { const x = v === undefined ? null : intOf(v); return x !== null && x >= 0 ? x : null; };
      return { kind: 'score_note', token, note: rest.kind!, map: rest.map, half: half as 1 | 2, engine: n(rest.engine), hr2: n(rest.hr2) };
    }
    case 'SCORE_SEED': {
      const l4dscores = teamOf(rest.l4dscores), totals = pairOf(rest.totals);
      if (!rest.map || !l4dscores || !totals) return null;
      return { kind: 'score_seed', token, map: rest.map, l4dscores, pug: teamOf(rest.pug), totals };
    }
    case 'HEARTBEAT': {
      if (rest.phase === undefined) return { kind: 'heartbeat', token };
      const phase = phaseOf(rest.phase, rest);
      // A heartbeat is a liveness signal first: a phase word this parser
      // does not know costs the phase, never the heartbeat.
      return phase ? { kind: 'heartbeat', token, phase } : { kind: 'heartbeat', token };
    }
    case 'PHASE': {
      const phase = phaseOf(rest.state, rest);
      return phase ? { kind: 'phase', token, phase } : null;
    }
    case 'LEAVE':
    case 'RETURN': {
      const remaining = intOf(rest.remaining);
      if (!/^\d{17}$/.test(rest.steamid ?? '') || remaining === null) return null;
      if (verb === 'RETURN') return { kind: 'return', token, steamid: rest.steamid, remaining };
      const ev: Extract<LogEvent, { kind: 'leave' }> = { kind: 'leave', token, steamid: rest.steamid, remaining };
      // A LEAVE starts the clock that ends a match, so an optional key this
      // parser cannot read costs the key and never the line.
      if (rest.held === '0' || rest.held === '1') ev.held = rest.held === '1';
      const holdLeft = intOf(rest.hold_left);
      if (holdLeft !== null && holdLeft >= 0) ev.holdLeft = holdLeft;
      if (rest.auto === '1') ev.auto = true;
      return ev;
    }
    case 'ABANDON':
      if (!/^\d{17}$/.test(rest.steamid ?? '')) return null;
      return { kind: 'abandon', token, steamid: rest.steamid };
    case 'SUB': {
      const by = steamId64Of(rest.by ?? '');
      const out = steamId64Of(rest.out ?? '');
      const inId = steamId64Of(rest.in ?? '');
      const map = intOf(rest.map);
      if (!by || !out || !inId || map === null || map < 0) return null;
      return { kind: 'sub_request', token, by, out, in: inId, map, ...(rest.emergency === '1' ? { emergency: true } : {}) };
    }
    case 'ADMINPAUSE': {
      if (rest.state !== 'on' && rest.state !== 'off') return null;
      const by = rest.by === 'site' || rest.by === undefined ? null : steamId64Of(rest.by);
      if (rest.by !== undefined && rest.by !== 'site' && !by) return null;
      const cause = rest.cause === 'call' || rest.cause === 'reset' || rest.cause === 'forced' ? rest.cause : 'staff';
      return { kind: 'admin_pause', token, on: rest.state === 'on', by, cause };
    }
    case 'TECH': {
      // text= runs to the end of the line (the reason or a note), so the keys
      // are read from what comes before it, as PUGCALL's are.
      const at = line.indexOf(' text=');
      const head = kv((at < 0 ? line : line.slice(0, at)).split(/\s+/).slice(3));
      const text = at < 0 ? '' : line.slice(at + ' text='.length).trim().slice(0, 300);
      const event = head.event;
      if (event !== 'start' && event !== 'end' && event !== 'over' && event !== 'flag') return null;
      if (head.team !== 'a' && head.team !== 'b') return null;
      if (head.cause !== 'call' && head.cause !== 'disconnect') return null;
      const id = intOf(head.id), used = intOf(head.used), budget = intOf(head.budget);
      if (id === null || id <= 0 || used === null || used < 0 || budget === null || budget < 0) return null;
      const by = head.by === undefined || head.by === 'none' ? null : steamId64Of(head.by);
      if (head.by !== undefined && head.by !== 'none' && !by) return null;
      const tactical = head.tactical === undefined ? null : intOf(head.tactical);
      return {
        kind: 'tech', token, event, id, team: head.team, cause: head.cause, by, used, budget,
        tactical: tactical !== null && tactical >= -1 ? tactical : null, text,
      };
    }
    case 'PROBLEM':
      // A short machine code, never free text: kv() splits on whitespace and
      // the backend owns the wording (matchTeardown.ts problemText).
      if (!/^[a-z_]{1,40}$/.test(rest.code ?? '')) return null;
      return { kind: 'problem', token, code: rest.code };
    case 'GG': {
      if (!(GG_EVENTS as readonly string[]).includes(rest.event ?? '')) return null;
      if (rest.team !== 'a' && rest.team !== 'b') return null;
      const steamid = rest.steamid === undefined ? null : rest.steamid;
      if (steamid !== null && !/^\d{17}$/.test(steamid)) return null;
      const reason = rest.reason === undefined ? null : rest.reason;
      if (reason !== null && !/^[a-z_]{1,20}$/.test(reason)) return null;
      const num = (v: string | undefined) => { const n = intOf(v); return n === null || n < 0 ? null : n; };
      return {
        kind: 'gg', token, event: rest.event as GgEvent, team: rest.team, steamid, reason,
        gap: num(rest.gap), best: num(rest.best), yes: num(rest.yes) ?? 0, need: num(rest.need) ?? 0,
      };
    }
    case 'PLAYER': {
      if (!/^\d{17}$/.test(rest.steamid ?? '')) return null;
      if (rest.event !== 'connect' && rest.event !== 'disconnect') return null;
      return { kind: 'player', token, steamid: rest.steamid, event: rest.event };
    }
    case 'MATCH_CREATE': {
      const players = intOf(rest.players);
      if (!rest.map || players === null || players < 1) return null;
      return { kind: 'match_create', token, map: rest.map, players };
    }
    case 'MATCH_ROSTER': {
      // The name is taken from the raw line rather than from kv(), because
      // in-game names contain spaces and may contain '=' too. The plugin emits
      // name= last on the line for exactly this reason, so everything after the
      // first `name=` is the name.
      const at = line.indexOf(' name=');
      if (at < 0) return null;
      const name = line.slice(at + ' name='.length).trim();
      if (!name) return null;
      // SHADOWS the outer `rest` on purpose, exactly as CHAT does below and
      // for the same reason: the outer one tokenized the name too, and kv() is
      // last-wins, so a player called "x steamid=<someone> team=b" was
      // rostered as someone else on the other team. This one stops at name=,
      // and the contaminated one cannot be reached by name from here on.
      const rest = kv(line.slice(0, at).split(/\s+/).slice(3));
      if (!/^\d{17}$/.test(rest.steamid ?? '')) return null;
      if (rest.team !== 'a' && rest.team !== 'b') return null;
      const joinedMap = Math.max(0, intOf(rest.joined_map) ?? 0);
      return { kind: 'match_roster', token, steamid: rest.steamid, team: rest.team, name, joinedMap };
    }
    case 'MATCH_CREATE_END': {
      const players = intOf(rest.players);
      if (players === null || players < 1) return null;
      return { kind: 'match_create_end', token, players };
    }
    case 'LIVESTAT': {
      if (!/^\d{17}$/.test(rest.steamid ?? '')) return null;
      const stats: Record<string, number> = {};
      for (const [k, v] of Object.entries(rest)) {
        if (k === 'steamid') continue;
        const n = intOf(v);
        // Skip rather than reject: the plugin omits skill_detect keys entirely
        // when it is not loaded, and a future key we do not know about must not
        // invalidate the whole line.
        if (n !== null) stats[k] = n;
      }
      if (Object.keys(stats).length === 0) return null;
      return { kind: 'live_stat', token, steamid: rest.steamid, stats };
    }
    case 'LIVEHUD': {
      const prog = intOf(rest.prog);
      const tank = intOf(rest.tank);
      const witch = intOf(rest.witch);
      if (prog === null || tank === null || witch === null) return null;
      const players: LiveHudLine['players'] = [];
      for (const part of (rest.p ?? '').split(',')) {
        const m = /^(\d{17}):(-?\d{1,3}):(\d{1,2}):(\d{1,6})$/.exec(part);
        if (m && Number(m[3]) <= 15) players.push({ steamid: m[1]!, flow: Number(m[2]), items: Number(m[3]), dmg: Number(m[4]) });
      }
      // Optional (pug-match 0.3.43): !health from l4dscores.
      // sc=<round>:<distance>:<bonus>:<alive>:<mult x100>:<hb %>:<pills %>:<wiped>:<made>:<gap>
      let scores: LiveHudLine['scores'] = null;
      const sc = /^([12]):(\d{1,3}):(\d{1,4}):(\d):(\d{1,4}):(\d{1,3}):(\d{1,3}):(\d{1,6}):(\d{1,6}):(-?\d{1,6})$/.exec(rest.sc ?? '');
      if (sc) {
        const n = sc.slice(1).map(Number);
        scores = {
          round: n[0] as 1 | 2, distance: n[1]!, bonus: n[2]!, alive: n[3]!, mult: n[4]! / 100, hbPct: n[5]!, pillsPct: n[6]!,
          wiped: n[7]!, made: n[8]!, gap: n[0] === 2 ? n[9]! : null,
        };
      }
      // pug-match 0.3.53, a health-run map: sc=hr2:<walk>,<tank>,<door>,<banked>,<ifFinish>,<toBeat>.
      const hr = /^hr2:(\d{1,5}),(\d{1,5}),(\d{1,5}),(\d{1,5}),(\d{1,5}),(-?\d{1,6})$/.exec(rest.sc ?? '');
      if (hr) {
        const n = hr.slice(1).map(Number);
        const healthRun = { walk: n[0]!, tank: n[1]!, door: n[2]!, banked: n[3]!, ifFinish: n[4]!, toBeat: n[5]! };
        return { kind: 'live_hud', token, line: { prog, tank, witch, players: players.slice(0, 12), scores: null, healthRun } };
      }
      return { kind: 'live_hud', token, line: { prog, tank, witch, players: players.slice(0, 12), scores } };
    }
    case 'TANKDONE': {
      const alive = intOf(rest.alive);
      const dealt = intOf(rest.dealt);
      if (alive === null || alive < 0 || dealt === null || dealt < 0) return null;
      const controller = /^\d{17}$/.test(rest.controller ?? '') ? rest.controller! : null;
      const players: TankDone['players'] = [];
      for (const part of (rest.p ?? '').split(',')) {
        const m = /^(\d{17}):(\d{1,6})$/.exec(part);
        if (m) players.push({ steamid: m[1]!, dmg: Number(m[2]) });
      }
      // Optional (pug-match 0.3.20 sends both): tanks > 1 means overlapping
      // tanks reported as one combined recap; passes counts tank passes.
      const tanks = Math.max(1, intOf(rest.tanks) ?? 1);
      const passes = Math.max(0, intOf(rest.passes) ?? 0);
      // Optional (0.3.21): how the window closed; anything else is a death.
      const end = rest.end === 'wipe' || rest.end === 'safe' ? rest.end : 'dead';
      return { kind: 'tank_done', token, recap: { aliveS: alive, controller, dealt, tanks, passes, end, players: players.slice(0, 12) } };
    }
    case 'WITCHDONE': {
      const alive = intOf(rest.alive);
      const incaps = intOf(rest.incaps);
      if (alive === null || alive < -1 || incaps === null || incaps < 0) return null;
      const id = (v: string | undefined): string | null => (/^\d{17}$/.test(v ?? '') ? v! : null);
      const players: WitchDone['players'] = [];
      for (const part of (rest.p ?? '').split(',')) {
        const m = /^(\d{17}):(\d{1,6})$/.exec(part);
        if (m) players.push({ steamid: m[1]!, dmg: Number(m[2]) });
      }
      return {
        kind: 'witch_done', token,
        recap: { aliveS: alive < 0 ? null : alive, startled: id(rest.startled), killer: id(rest.killer), crown: rest.crown === '1', incaps, players: players.slice(0, 12) },
      };
    }
    case 'ROUND_START': {
      const half = halfOf(rest.half);
      // An ABSENT surv= is accepted: the plugin omits it rather than guessing
      // when the orientation mapping has not settled. A PRESENT but malformed
      // one is still rejected, because that is a corrupt line, not an
      // admission of not knowing.
      if (rest.surv !== undefined && teamOf(rest.surv) === null) return null;
      const surv = teamOf(rest.surv);
      if (!rest.map || half === null) return null;
      return { kind: 'round_start', token, map: rest.map, half, surv, ...demoSyncOf(rest) };
    }
    case 'ROUND_END': {
      const half = halfOf(rest.half);
      const surv = teamOf(rest.surv);
      const score = intOf(rest.score);
      if (half === null || surv === null || score === null) return null;
      // Optional: a staged older plugin does not send it, and the ordinal
      // falls back to the map count in that case.
      //
      // alive is optional on the same grounds, but is deliberately NOT
      // allowed to fail the line: the side and score are what the match
      // record is built from, and losing a whole round to a corrupt survival
      // reading would be a bad trade. intOf returns null for both absent and
      // malformed, and null here reads downstream as "not measured".
      // A negative survivor count is not a thing the plugin can legitimately
      // report (CountAliveSurvivors counts upward from zero), so treat one as
      // a corrupt reading rather than storing nonsense that would later be
      // averaged into a survival rate.
      const aliveRaw = intOf(rest.alive);
      const alive = aliveRaw !== null && aliveRaw >= 0 ? aliveRaw : null;
      return { kind: 'round_end', token, map: rest.map ?? null, half, surv, score, alive, ...demoSyncOf(rest) };
    }
    case 'ALT_ROUND': {
      const fields = parseAltFields(rest);
      return fields === null ? null : { kind: 'alt_round', token, ...fields };
    }
    case 'EVENT': {
      const seq = intOf(rest.seq);
      const value = intOf(rest.value);
      if (seq === null || seq < 1 || value === null) return null;
      if (!rest.kind || !/^[a-z_]{1,24}$/.test(rest.kind)) return null;
      if (!/^\d{17}$/.test(rest.actor ?? '')) return null;
      // target is "0" when the event has no second party.
      const target = /^\d{17}$/.test(rest.target ?? '') ? rest.target : null;
      // Optional so a staged older plugin still produces usable events.
      const half = halfOf(rest.half) ?? -1;
      const tMs = intOf(rest.t) ?? -1;
      return { kind: 'live_event', token, seq, event: rest.kind, actor: rest.actor, target, value, half, tMs, ...eventExtrasOf(rest) };
    }
    case 'CHAT': {
      // The message is taken from the raw line rather than from kv(), because
      // chat contains spaces and very often contains '='. The plugin emits
      // msg= last on the line for exactly this reason, so everything after the
      // first ' msg=' is the message. Same treatment as MATCH_ROSTER's name=,
      // and for the same reason: tokenizing would let a message forge any
      // field that followed it.
      const at = line.indexOf(' msg=');
      if (at < 0) return null;
      const message = line.slice(at + ' msg='.length);
      if (!message) return null;
      // Deliberately SHADOWS the outer `rest`, which was built by
      // kv()-tokenizing the WHOLE remainder of the line, including everything
      // inside the message. A message like "gg steamid=76561198000000009
      // team=a" would otherwise overwrite the real steamid and team with ones
      // forged inside the chat text. Naming this `rest` rather than something
      // like `head` makes the contaminated outer binding unreachable by name
      // for the rest of this block, so a later edit cannot accidentally read
      // a field off it: the compiler always resolves `rest` here to the safe,
      // pre-`msg=` one.
      const rest = kv(line.slice(0, at).split(/\s+/).slice(3));
      const seq = intOf(rest.seq);
      if (seq === null || seq < 1) return null;
      if (!/^\d{17}$/.test(rest.steamid ?? '')) return null;
      // half and t are optional so a staged older plugin still parses.
      const half = halfOf(rest.half) ?? -1;
      const tMs = intOf(rest.t) ?? -1;
      return {
        kind: 'chat', token, seq, half, tMs,
        steamid: rest.steamid, team: teamOf(rest.team), message,
      };
    }
    case 'MATCH_END': {
      const a = intOf(rest.a), b = intOf(rest.b);
      if (a === null || b === null) return null;
      if (rest.winner !== 'a' && rest.winner !== 'b' && rest.winner !== 'draw') return null;
      // pug-match 0.3.53: scoring=std|hr2|mixed. Absent from an older plugin;
      // anything else costs the field, never the result.
      const scoring = scoringSeenOf(rest.scoring);
      return { kind: 'match_end', token, a, b, winner: rest.winner, ...(scoring ? { scoring } : {}) };
    }
    case 'BALANCE': {
      const half = halfOf(rest.half);
      const part = intOf(rest.part);
      if (half === null || part === null || part < 0) return null;
      const items: Record<string, string> = {};
      for (const [k, v] of Object.entries(rest)) {
        if (BAL_ITEM_RE.test(k)) items[pctDecode(k)] = pctDecode(v);
      }
      const sent = parts.slice(3).filter((p) => p.indexOf('=') > 0 && BAL_ITEM_RE.test(p)).length;
      return { kind: 'balance_part', token, half: half as 1 | 2, part, items, sent };
    }
    case 'BALANCE_END': {
      const half = halfOf(rest.half);
      const parts = intOf(rest.parts);
      const items = intOf(rest.items);
      if (half === null || parts === null || items === null || parts < 0 || items < 0) return null;
      // An unknown watch= word costs the field, never the line: the
      // inventory is still good.
      const watch = rest.watch === 'file' || rest.watch === 'builtin' ? rest.watch : undefined;
      return { kind: 'balance_end', token, half: half as 1 | 2, parts, items, ...(watch ? { watch } : {}) };
    }
    case 'ROUND_STAT': {
      const half = halfOf(rest.half);
      if (half === null || !/^\d{17}$/.test(rest.steamid ?? '')) return null;
      const stats: Record<string, number> = {};
      for (const [k, v] of Object.entries(rest)) {
        if (k === 'half' || k === 'steamid' || !STAT_KEY_RE.test(k)) continue;
        const n = intOf(v);
        if (n !== null) stats[k] = n;
      }
      return { kind: 'round_stat', token, half: half as 1 | 2, steamid: rest.steamid, stats };
    }
    case 'PING': {
      const half = halfOf(rest.half);
      const ms = intOf(rest.ms);
      const loss = intOf(rest.loss);
      const samples = intOf(rest.n);
      if (half === null || !/^\d{17}$/.test(rest.steamid ?? '')) return null;
      if (ms === null || loss === null || samples === null || ms < 0 || ms > 2000 || loss < 0 || loss > 100 || samples < 1) return null;
      return { kind: 'ping', token, half: half as 1 | 2, steamid: rest.steamid, ms, loss, samples };
    }
    case 'ROUND_STATS_END': {
      const half = halfOf(rest.half);
      const players = intOf(rest.players);
      if (half === null || players === null || (rest.sd !== '0' && rest.sd !== '1')) return null;
      return { kind: 'round_stats_end', token, half: half as 1 | 2, players, skillDetect: rest.sd === '1' };
    }
    case 'ROUND_MARK': {
      const half = halfOf(rest.half);
      const tMs = intOf(rest.t);
      if (half === null || tMs === null || tMs < 0 || !ROUND_MARKS.has(rest.kind ?? '')) return null;
      return { kind: 'round_mark', token, half: half as 1 | 2, mark: rest.kind as 'panic' | 'finale_start' | 'finale_radio', tMs };
    }
    default: {
      // CONN, MAPLOAD, DOWN, ROUND_FLOW, SILIFE, SILIFE_END.
      const feed = parseDataFeedLine(token, verb, line);
      return feed === undefined ? null : feed;
    }
  }
}
