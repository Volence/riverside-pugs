import { serverPasswordFor } from './matchToken.js';
import { plannedScoringRule, scoringRuleForNewQueuePug } from './healthRunMode.js';
import { claimNextPick, lobbyPickView, lobbyRule, releaseLobbyPick, releaseOrphanLobbyPicks, transferLobbyPick, type LobbyPickView } from './healthRunPicks.js';
import type { DB } from './db.js';
import { Queue, QUEUE_SIZE } from './queue.js';
import { Lobby, realScheduler, type Scheduler, type LobbySnapshot, type LobbyPhase, type PersistedLobby } from './lobby.js';
import { balanceTeams, type RatedPlayer } from './balance.js';
import { averageSiDamage, chooseTeams, isHoldout, logBalance, statBalanceConfig, statLines, type StatBalanceDecision, type StatLine } from './statBalance.js';
import { balanceMu } from './newcomerPrior.js';
import { duoBonusMu } from './duoBonus.js';
import { getRatings, peekRatings, getPlayer, currentSeasonId } from './players.js';
import { getSetting, getJsonSetting } from './settings.js';
import { getServer } from './serverPool.js';
import { campaignRegistry, downloadMarks } from './campaignRegistry.js';
import { ballotMode, createBallot, finishBallot, hasBallot, rollMirror } from './ballot.js';
import { spectateFor, type SpectateInfo } from './spectate.js';
import { activeTimeout, recordPenalty, timeoutCause, type PenaltyKind } from './penalties.js';
import { QUEUE_BLOCK_MESSAGE, rankedJoinBlock, unrankedJoinBlock, type QueueBlock } from './queueGate.js';
import { activeRankedBlock } from './rankedBlocks.js';
import { matchKindOf, queueModeOfKind, queueModeOfMatch, rankedGuardAt, unrankedQueueEnabled, type JoinSource, type QueueMode } from './queueMode.js';
import { READY_BLOCK_MESSAGE, type ReadyBlock } from './readyGate.js';
import type { Orchestrator } from './orchestrator.js';
import { inGoodStanding } from './standing.js';
import { abortNoticeFor, type AbortNotice } from './matchAborts.js';
import { recordQueueStint } from './queueActivity.js';
import { DUO_REQUEUE_NOT_BOTH, requeueOptIns, wantsRequeue, type RequeueResult } from './matchRequeue.js';
import { seasonOneLive } from './seasonThemes.js';
import {
  duoQueueLive, partnerOf, pairsAmong, createDuoInvite, acceptDuoInvite, declineDuoInvite,
  cancelDuoInvite, duoBlockError, endDuo as endDuoRow, getDuoInvite, openDuoInvites, recordDuoPopSkips, recordDuoHoldBump, type DuoResult,
} from './duos.js';

export interface MatchmakerDeps {
  broadcast: (event: string) => void;
  orchestrator: Orchestrator;
  scheduler?: Scheduler;
  rng?: () => number;
  /** Optional out-of-band notification hook (Discord). Must never throw. */
  notify?: (msg: string) => void;
  /** The Discord requirement (linked + in the server). See queueGate.ts. */
  queueGate?: (steamid: string) => QueueBlock | null;
  /** The voice requirement for pressing Ready. See readyGate.ts. */
  readyGate?: (steamid: string) => ReadyBlock | null;
  /** The clock for the held-pop limit (duo_hold_max_minutes). Epoch ms. */
  now?: () => number;
}

/** How often a held pop is looked at again while it waits, so a change to
 *  duo_hold_max_minutes applies within this long even if nobody joins. */
export const HOLD_RECHECK_MS = 60 * 1000;

/** Parse discord_queue_thresholds defensively. A malformed or non-array
 *  setting (admin typo, hand-edited sqlite row) must never break join(). */
export function safeThresholds(raw: string | undefined): number[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export interface NamedPlayer {
  steamid: string;
  name: string;
  avatar: string | null;
}

export const DUO_OFF = 'duo queue is not on right now';
export const UNRANKED_OFF = 'the unranked queue is off right now';

/** Why a player in both queues was taken out of Unranked, and why their
 *  Unranked join is refused while ranked is at or above the guard
 *  (unranked_ranked_guard). */
export function unrankedGuardMessage(rankedCount: number): string {
  return `the ranked queue is at ${rankedCount}/8 and about to pop; you stay in ranked only until it pops or you leave it`;
}

/** Why a player may not join Unranked, by its own rules (unrankedBlock):
 *  the switch is off, the Unranked gate bars them, or the ranked guard
 *  holds them in ranked. The kind is what logic reads; the message is copy. */
export interface UnrankedBlock {
  kind: 'off' | 'barred' | 'guard';
  message: string;
}

/** A saved lobby: the lobby's own state, plus the players its pop took out
 *  of the other queue, when there were any. */
type SavedLobby = PersistedLobby & { alsoQueued?: string[] };

/**
 * What changed() writes to matchmaker_state. The top level is ranked only,
 * in the format the previous build reads, so a rollback restores the ranked
 * queue and its lobbies and ignores everything Unranked (a ranked lobby's
 * extra alsoQueued is ignored by its restore). Unranked lives under its own
 * key, which an older save does not have.
 */
interface SavedState {
  queue: string[];
  queueJoinedAt?: Record<string, number>;
  queueRequeued?: string[];
  lobbies: SavedLobby[];
  sideOptIn?: string[];
  holdSince?: number | null;
  unranked?: {
    queue: string[];
    queueJoinedAt: Record<string, number>;
    queueRequeued: string[];
    holdSince: number | null;
    sources: Record<string, JoinSource>;
    lobbies: SavedLobby[];
  };
}

type SavedUnranked = NonNullable<SavedState['unranked']>;

const isStringList = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string');
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** A saved lobby Lobby.restore can take without throwing: an open phase and
 *  every field the right shape. */
function isSavedLobby(v: unknown): v is SavedLobby {
  if (!isRecord(v)) return false;
  return typeof v.id === 'string' && isStringList(v.players) && isStringList(v.ready) && isStringList(v.mapPool)
    && (v.phase === 'ready_check' || v.phase === 'map_vote')
    && typeof v.deadline === 'number' && Number.isFinite(v.deadline)
    && Array.isArray(v.votes) && v.votes.every((e) => isStringList(e) && e.length === 2)
    && (v.alsoQueued === undefined || isStringList(v.alsoQueued));
}

/**
 * The saved Unranked state as restore() may trust it. Only this build writes
 * the key, but a bad row must never cost the ranked restore around it: any
 * part that is not the shape changed() writes is dropped (a lobby that is not
 * whole, a queue entry that is not an id), so garbage restores as an empty
 * Unranked queue. The top level (ranked) is read as before.
 */
function savedUnranked(raw: unknown): SavedUnranked {
  const u = isRecord(raw) ? raw : {};
  const queueJoinedAt: Record<string, number> = {};
  if (isRecord(u.queueJoinedAt)) {
    for (const [id, t] of Object.entries(u.queueJoinedAt)) if (typeof t === 'number' && Number.isFinite(t)) queueJoinedAt[id] = t;
  }
  const sources: Record<string, JoinSource> = {};
  if (isRecord(u.sources)) {
    for (const [id, src] of Object.entries(u.sources)) if (src === 'site' || src === 'discord') sources[id] = src;
  }
  return {
    queue: Array.isArray(u.queue) ? u.queue.filter((x): x is string => typeof x === 'string') : [],
    queueJoinedAt,
    queueRequeued: Array.isArray(u.queueRequeued) ? u.queueRequeued.filter((x): x is string => typeof x === 'string') : [],
    holdSince: typeof u.holdSince === 'number' && Number.isFinite(u.holdSince) ? u.holdSince : null,
    sources,
    lobbies: Array.isArray(u.lobbies) ? u.lobbies.filter(isSavedLobby) : [],
  };
}

export interface DuoView {
  partner: NamedPlayer | null;
  incoming: { id: number; from: NamedPlayer }[];
  outgoing: { id: number; to: NamedPlayer } | null;
}

export interface StateSnapshot {
  /** The ranked queue. */
  queue: { count: number; joined: boolean; players: NamedPlayer[]; sideOptIn: boolean; duos: [string, string][] };
  /** The Unranked queue; null while its switch (unranked_queue_enabled) is
   *  off. `guardAt` is the ranked queue size at which Unranked gives way
   *  (unranked_ranked_guard). */
  unrankedQueue: { count: number; joined: boolean; players: NamedPlayer[]; duos: [string, string][]; guardAt: number } | null;
  lobby:
    | (Omit<LobbySnapshot, 'players'> & {
      /** Which queue this pop came from. */
      mode: QueueMode;
      /** Each player's own ready block, so the roster can show who is
       *  still missing from voice. Null once they may press Ready. */
      players: (NamedPlayer & { readyBlock: ReadyBlock | null })[];
      myVote: string | null;
      /** This pop will be scored with health-run scoring if it becomes a
       *  match now (src/healthRunPicks.ts lobbyRule): told before they ready. */
      healthRun: boolean;
      /** Slot ballots only: options needing a download this viewer has
       *  probably not got (never finished a match that used it). A mark,
       *  never a restriction. */
      downloads?: string[];
    })
    | null;
  match: {
    id: number;
    state: string;
    campaign: string;
    teamA: NamedPlayer[];
    teamB: NamedPlayer[];
    /** Only for a viewer on this roster, and only once the match is live. */
    connect: { host: string; port: number; password: string } | null;
    /** How to watch this match on SourceTV, or null. */
    spectate: SpectateInfo | null;
    /** True while the match is configuring and no server has been claimed
     *  yet, so it is queued behind another match. Never true once the match
     *  is live. */
    waitingForServer: boolean;
    /** Whether the viewer has asked to queue again when this match ends
     *  (src/matchRequeue.ts); null where that is not on offer (not live yet,
     *  or not a queue PUG). */
    requeue: boolean | null;
    /** Scored with health-run scoring (src/healthRunMode.ts
     *  plannedScoringRule), so the page tells the players before they play. */
    healthRun: boolean;
    /** An Unranked match (kind 'unranked'): no rating, no ranked figures. */
    unranked: boolean;
  } | null;
  /** A queue timeout the viewer is serving, as an ISO time. */
  timeout: { until: string; offenses: number; kind: PenaltyKind } | null;
  /** What the viewer still has to do on Discord before they may queue. */
  queueBlock: QueueBlock | null;
  /** A staff block from the ranked queue in force now, else null. Reason is
   *  staff-only and omitted here. Unranked and Saferoom Nights stay open. */
  rankedBlock: { expiresAt: string | null } | null;
  /** What the viewer still has to do before they may press Ready. */
  readyBlock: ReadyBlock | null;
  /**
   * The ready check the viewer was just in, if it failed and they have not
   * dismissed it yet.
   *
   * The failure used to be edited onto the lobby card in #queue-here, which
   * is how the people in it found out. That card is now deleted and the
   * detail goes to the admin channel instead, so without this the eight
   * people it happened to would see the pop simply vanish.
   */
  lobbyNotice: {
    notReady: NamedPlayer[];
    youWereReady: boolean;
    /** Set instead when nobody failed to ready: this player was taken out of
     *  the lobby (banned mid ready check) and the pop was cancelled for it. */
    removed?: NamedPlayer;
    /** Set instead when staff cancelled the pop outright (cancelLobby). */
    cancelled?: true;
    /** Set when the viewer's duo partner did not come back to the queue with them, so neither did they. */
    duoMissed?: NamedPlayer;
    /** Set when the viewer asked to queue again after a match and their duo
     *  partner did not, so neither was requeued (requeueOne). */
    duoNoRequeue?: NamedPlayer;
    /** Set when the notice is about the Unranked queue or an Unranked pop;
     *  absent for ranked, so a ranked notice reads exactly as before. */
    mode?: 'unranked';
    /** Set when the ranked guard took the viewer out of Unranked: ranked
     *  reached `rankedCount` while they were in both (mode is 'unranked'). */
    unrankedGuard?: { rankedCount: number };
    /** Set when the Unranked switch was turned off and took the viewer out
     *  of the Unranked queue, or kept a failed Unranked pop from putting
     *  them back in it. Added to a notice they already held. */
    unrankedClosed?: true;
  } | null;
  /**
   * The match the viewer was on, if it was aborted and they have not
   * dismissed the notice. Persisted (src/matchAborts.ts), unlike lobbyNotice:
   * an aborted match can have cost them a timeout, and a reload must not be
   * the way they lose the only explanation.
   */
  abortNotice: AbortNotice | null;
  /** The viewer's duo and open invites; null while the duo queue is off (before Season 1, or switched off). */
  duo: DuoView | null;
}

/** Lifecycle events the broadcast cannot carry, because it sends only an
 *  event name. The bot needs them to tie a lobby's message to the match it
 *  became, and penalties need who failed a ready check. Every method optional. */
export interface MatchmakerListener {
  /** `mode` is always given by the Matchmaker: the queue the lobby came from.
   *  A caller that leaves it out (an older test double) means ranked. */
  lobbyStarted?(lobbyId: string, players: string[], mode?: QueueMode): void;
  lobbyCompleted?(lobbyId: string, matchId: number, mode?: QueueMode): void;
  lobbyFailed?(lobbyId: string, ready: string[], notReady: string[], mode?: QueueMode): void;
  /** Anything changed (queue, lobbies, opt-ins). Fired after the state is saved. */
  stateChanged?(): void;
  /** The ranked guard took these players (in both queues) out of Unranked,
   *  ranked being at `rankedCount`. `source` is where each joined Unranked
   *  from, so a Discord joiner can be told there. Once per guard pass. */
  unrankedGuarded?(removed: { steamid: string; source: JoinSource }[], rankedCount: number): void;
}

/** Distinguishes this process's lobby ids from a previous run's, so a stored
 *  Discord message for lob_1 before a restart is never mistaken for lob_1 after. */
const BOOT = Date.now().toString(36);
let instanceSeq = 0;

type Notice = {
  notReady: string[]; youWereReady: boolean; removed?: string; cancelled?: true; duoMissed?: string; duoNoRequeue?: string;
  mode?: 'unranked'; unrankedGuard?: { rankedCount: number };
  /** The Unranked switch is off and took the player out of the Unranked
   *  queue, or kept a failed Unranked pop from putting them back in it. */
  unrankedClosed?: true;
};

export class Matchmaker {
  /** One queue per mode. Only ranked records queue stints (queue activity is
   *  a ranked figure); Unranked's Queue has no onStintEnd. */
  private queues: Record<QueueMode, Queue>;
  private lobbyMap = new Map<string, Lobby>();
  /** The queue each open lobby popped from. */
  private lobbyMode = new Map<string, QueueMode>();
  private playerLobby = new Map<string, string>();
  private lobbySeq = 0;
  private readonly idPrefix = `lob_${BOOT}${(instanceSeq++).toString(36)}_`;
  private listeners: MatchmakerListener[] = [];
  private failures = new Map<string, { ready: string[]; notReady: string[] }>();
  /** Per-player "your ready check failed", keyed by steamid. In memory and
   *  deliberately not persisted: it is about something that happened seconds
   *  ago, and a notice that outlived a restart would be noise. */
  private notices = new Map<string, Notice>();
  /** Ranked-queued players who asked for side games (2v2/3v3 while waiting).
   *  Kept through a pop so a failed ready check resumes the game; see
   *  sideGames.ts. Side games are ranked only: nothing about the Unranked
   *  queue sets or clears this. */
  private sideOptIn = new Set<string>();
  /** Per queue, when it became held (a duo that does not fit behind 7 solos,
   *  so 9+ queued and nothing popping), epoch ms; null while it is not held.
   *  Ranked's is saved with the queue, so a restart keeps the clock running. */
  private holdSince: Record<QueueMode, number | null> = { ranked: null, unranked: null };
  private holdTimer: Record<QueueMode, number | null> = { ranked: null, unranked: null };
  /** Per open lobby, the players its pop took out of the other queue, so a
   *  pop that fails or is cancelled puts them back there too. */
  private alsoQueued = new Map<string, Set<string>>();
  /** Where each player joined Unranked from (site or Discord), for telling a
   *  Discord joiner why the ranked guard took them out. Kept while they are
   *  in the Unranked queue, an Unranked pop, or a ranked pop that took them
   *  out of Unranked, so a put-back keeps it; pruned on every change. A
   *  player with no entry (a duo partner pulled in) counts as 'site'. */
  private sources = new Map<string, JoinSource>();

  constructor(private db: DB, private deps: MatchmakerDeps) {
    // Built here rather than as a field initializer so `db` is certainly
    // assigned before the hook can use it.
    this.queues = {
      ranked: new Queue({ onStintEnd: (stint) => recordQueueStint(db, stint) }),
      unranked: new Queue(),
    };
  }

  /** The queue a lobby popped from. A lobby this process does not know
   *  (restored from an older build) is ranked. */
  private modeOf(lobbyId: string): QueueMode {
    return this.lobbyMode.get(lobbyId) ?? 'ranked';
  }

  /** The notice's mode field: set for Unranked only. */
  private noticeMode(mode: QueueMode): { mode?: 'unranked' } {
    return mode === 'unranked' ? { mode: 'unranked' } : {};
  }

  /**
   * Save the queue and open lobbies, then tell every surface.
   *
   * Both live only in memory, so a deploy used to drop the queue and cancel a
   * ready check in progress. Written on every change (a handful of rows' worth
   * of JSON, a few times a minute at most), and read back by restore() at boot.
   */
  private changed(): void {
    this.pruneSources();
    try {
      // The top level is ranked only, in the format the previous build
      // reads (see SavedState); Unranked goes under its own key.
      const ranked = this.queues.ranked;
      const unranked = this.queues.unranked;
      const state: SavedState = {
        queue: ranked.list(),
        queueJoinedAt: ranked.joinTimes(),
        queueRequeued: ranked.requeuedIds(),
        lobbies: this.savedLobbies('ranked'),
        sideOptIn: [...this.sideOptIn],
        holdSince: this.holdSince.ranked,
        unranked: {
          queue: unranked.list(),
          queueJoinedAt: unranked.joinTimes(),
          queueRequeued: unranked.requeuedIds(),
          holdSince: this.holdSince.unranked,
          sources: Object.fromEntries(this.sources),
          lobbies: this.savedLobbies('unranked'),
        },
      };
      this.db.prepare(
        `INSERT INTO matchmaker_state (id, json, updated_at) VALUES (1, ?, datetime('now'))
         ON CONFLICT(id) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at`,
      ).run(JSON.stringify(state));
    } catch (err) {
      console.error('[matchmaker] could not save queue state:', err);
    }
    this.deps.broadcast('refresh');
    this.emit('stateChanged');
  }

  /** One queue's open lobbies (ready check or campaign vote) as saved, each
   *  with the players its pop took out of the other queue, if any. */
  private savedLobbies(mode: QueueMode): SavedLobby[] {
    return [...this.lobbyMap.values()]
      .filter((l) => this.modeOf(l.id) === mode)
      .map((l) => l.persist())
      .filter((l) => l.phase === 'ready_check' || l.phase === 'map_vote')
      .map((l) => {
        const also = this.alsoQueued.get(l.id);
        return also && also.size > 0 ? { ...l, alsoQueued: [...also] } : l;
      });
  }

  /** Bring back the queues and lobbies saved by the previous process. Call
   *  once at boot, before any surface starts reading state. A save from the
   *  previous build has no Unranked key and restores as ranked only. */
  restore(): void {
    const row = this.db.prepare('SELECT json FROM matchmaker_state WHERE id = 1').get() as { json: string } | undefined;
    if (!row) return;
    let state: SavedState;
    try {
      state = JSON.parse(row.json);
    } catch {
      return;
    }
    const u = savedUnranked(state.unranked);
    // Every lobby of both queues first, so neither queue takes back a lobby member.
    const saved: [QueueMode, SavedLobby[]][] = [['ranked', state.lobbies ?? []], ['unranked', u.lobbies]];
    for (const [mode, lobbies] of saved) {
      for (const p of lobbies) {
        // Nobody is in two pops: an Unranked lobby that names a player (or
        // reuses an id) a lobby already restored has is dropped.
        if (mode === 'unranked' && (this.lobbyMap.has(p.id) || p.players.some((pl) => this.playerLobby.has(pl)))) continue;
        const lobby = Lobby.restore(p, this.lobbyOpts(), this.lobbyEvents(p.id), this.deps.scheduler ?? realScheduler);
        this.lobbyMap.set(p.id, lobby);
        this.lobbyMode.set(p.id, mode);
        for (const player of p.players) this.playerLobby.set(player, p.id);
        if (p.alsoQueued?.length) this.alsoQueued.set(p.id, new Set(p.alsoQueued));
      }
    }
    // Health-run lobby picks for lobbies that did not come back are released
    // (a one-shot "next PUG" pick returns to the toggle).
    try {
      releaseOrphanLobbyPicks(this.db, this.lobbyMap.keys());
    } catch (err) {
      console.error('[matchmaker] could not release orphaned health-run lobby picks:', err);
    }
    for (const id of state.queue ?? []) {
      if (!this.playerLobby.has(id)) this.queues.ranked.join(id, state.queueJoinedAt?.[id], state.queueRequeued?.includes(id) ?? false);
    }
    for (const id of u.queue) {
      if (!this.playerLobby.has(id)) this.queues.unranked.join(id, u.queueJoinedAt[id], u.queueRequeued.includes(id));
    }
    // Anyone no longer in Unranked in any way is pruned at the next change.
    for (const [id, source] of Object.entries(u.sources)) this.sources.set(id, source);
    for (const id of state.sideOptIn ?? []) {
      if (this.queues.ranked.has(id) || this.playerLobby.has(id)) this.sideOptIn.add(id);
    }
    // A held queue restores held, its clock where it was (downtime counts),
    // and the re-check timer picks it up from here.
    this.holdSince.ranked = typeof state.holdSince === 'number' ? state.holdSince : null;
    this.holdSince.unranked = u.holdSince;
    this.trackHold('ranked');
    this.trackHold('unranked');
    const queued = (state.queue?.length ?? 0) + u.queue.length;
    const lobbies = (state.lobbies?.length ?? 0) + u.lobbies.length;
    if (queued || lobbies) {
      console.log(`[matchmaker] restored ${queued} queued and ${lobbies} lobbies (unranked: ${u.queue.length} queued, ${u.lobbies.length} lobbies)`);
    }
    this.changed();
  }

  private lobbyOpts() {
    return {
      readySeconds: Number(getSetting(this.db, 'ready_seconds') ?? 120),
      voteSeconds: Number(getSetting(this.db, 'vote_seconds') ?? 30),
      // A practice map is never a vote option, even if the saved pool still
      // names it: the practice-only switch prunes the pool, this is the backstop.
      mapPool: getJsonSetting<string[]>(this.db, 'map_pool')
        .filter((slug) => campaignRegistry(this.db).get(slug)?.practiceOnly !== true),
      rng: this.deps.rng,
    };
  }

  private lobbyEvents(id: string) {
    return {
      onEvent: () => this.changed(),
      onComplete: (result: { players: string[]; campaign: string }) => this.onLobbyComplete(id, result),
      onFail: (ready: string[], notReady: string[]) => this.onLobbyFail(id, ready, notReady),
    };
  }

  on(listener: MatchmakerListener): void {
    this.listeners.push(listener);
  }

  private emit<K extends keyof MatchmakerListener>(
    event: K, ...args: Parameters<NonNullable<MatchmakerListener[K]>>
  ): void {
    for (const l of this.listeners) {
      try {
        (l[event] as ((...a: unknown[]) => void) | undefined)?.(...args);
      } catch (err) {
        console.error(`[matchmaker] listener ${event} failed:`, err);
      }
    }
  }

  /** Every open lobby, or one queue's, for surfaces that render them (the bot). */
  lobbies(mode?: QueueMode): { id: string; mode: QueueMode; snapshot: LobbySnapshot }[] {
    return [...this.lobbyMap.values()]
      .map((l) => ({ id: l.id, mode: this.modeOf(l.id), snapshot: l.snapshot() }))
      .filter((l) => mode === undefined || l.mode === mode);
  }

  /** Whether this player is waiting in that queue (not in a pop). */
  isQueued(steamid: string, mode: QueueMode): boolean {
    return this.queues[mode].has(steamid);
  }

  /** The pops in progress, named, for the admin Live desk's Cancel pop. */
  adminLobbies(): { id: string; mode: QueueMode; phase: LobbyPhase; deadline: number; players: (NamedPlayer & { ready: boolean })[]; healthRun: LobbyPickView & { byName: string | null } }[] {
    return [...this.lobbyMap.values()]
      .map((l) => l.snapshot())
      .filter((s) => s.phase === 'ready_check' || s.phase === 'map_vote')
      .map((s) => {
        const hr = lobbyPickView(this.db, s.id);
        return {
          id: s.id, mode: this.modeOf(s.id), phase: s.phase, deadline: s.deadline,
          players: s.players.map((p) => ({ ...this.named(p), ready: s.ready.includes(p) })),
          healthRun: { ...hr, byName: hr.by ? this.named(hr.by).name : null },
        };
      });
  }

  /** Whether a lobby is open (ready check or campaign vote), for the
   *  health-run lobby pick. */
  isOpenLobby(lobbyId: string): boolean {
    const phase = this.lobbyMap.get(lobbyId)?.snapshot().phase;
    return phase === 'ready_check' || phase === 'map_vote';
  }

  /** Who readied and who did not, for a lobby that failed in this process. */
  lastFailure(lobbyId: string): { ready: string[]; notReady: string[] } | null {
    return this.failures.get(lobbyId) ?? null;
  }

  /** The viewer has read their failed-ready-check notice. */
  dismissNotice(steamid: string): void {
    this.notices.delete(steamid);
  }

  /** Join a queue. `source` is where the join came from (the site or the
   *  Discord button); kept for Unranked, for the ranked guard's message. */
  join(steamid: string, mode: QueueMode = 'ranked', source: JoinSource = 'site'): { ok: boolean; error?: string } {
    const own = this.joinBlock(steamid, mode);
    if (own) return { ok: false, error: own };
    // A duo queues together or not at all.
    const partner = this.partner(steamid);
    if (partner) {
      const theirs = this.partnerBlock(partner, mode);
      if (theirs) return { ok: false, error: theirs };
    }
    const queue = this.queues[mode];
    // Queueing again is moving on: the notice is about the pop they just
    // lost, and holding it over the next one would be wrong.
    this.notices.delete(steamid);
    queue.join(steamid);
    if (mode === 'unranked') this.sources.set(steamid, source);
    if (partner) {
      // placePair queues the partner straight behind the joiner (or moves an
      // already queued partner there), so the pair sits together at the back.
      this.notices.delete(partner);
      queue.placePair(steamid, partner);
    }
    if (mode === 'ranked') {
      const thresholds = safeThresholds(getSetting(this.db, 'discord_queue_thresholds'));
      if (thresholds.includes(queue.count())) {
        this.deps.notify?.(`🧟 ${queue.count()}/${QUEUE_SIZE} in queue`);
      }
    }
    this.settle();
    this.changed();
    return { ok: true };
  }

  leave(steamid: string, mode: QueueMode = 'ranked'): void {
    const partner = this.partner(steamid);
    for (const id of partner ? [steamid, partner] : [steamid]) {
      this.queues[mode].leave(id);
      // Side games are ranked: leaving Unranked keeps the opt-in.
      if (mode === 'ranked') this.sideOptIn.delete(id);
    }
    // A held pop (a duo behind 7 solos) can become poppable when someone
    // ahead leaves: 6 solos + the duo is a full 8.
    this.settle();
    this.changed();
  }

  /** Staff take a player out of a queue. A duo still goes as a pair (one
   *  left behind would queue half a duo), and the partner is told why. */
  staffRemoveFromQueue(steamid: string, mode: QueueMode = 'ranked'): void {
    const partner = this.partner(steamid);
    if (partner && this.queues[mode].has(partner)) this.addToNotice(partner, mode, { duoMissed: steamid });
    this.leave(steamid, mode);
  }

  /**
   * Take a player out of matchmaking altogether: the queue, and any ready
   * check or campaign vote they are in. For a ban. leave() only ever knew
   * about the queue, so someone banned during a ready check stayed in it,
   * could still ready up, and was handed a place on the match.
   *
   * There is no "decline" in a lobby to borrow; the one way a lobby ends
   * without a match is a failed ready check, so this follows that path
   * (onLobbyFail): dissolve, put the others back at the FRONT of the queue in
   * their old order, and pop again at once if the queue behind them can fill
   * the gap. Two differences: nobody is penalised, because nobody here failed
   * to ready, and no failure is recorded, so the Discord card closes as
   * cancelled rather than naming people who did nothing wrong.
   */
  remove(steamid: string): void {
    // A removed player's duo ends, idle or not; the partner carries on as a solo.
    const endedDuo = this.partner(steamid) !== null && endDuoRow(this.db, steamid, 'system').ok;
    const lobbyId = this.playerLobby.get(steamid);
    if (!lobbyId && !this.queues.ranked.has(steamid) && !this.queues.unranked.has(steamid)) {
      // Idle, but the partner's page still shows the duo.
      if (endedDuo) this.changed();
      return;
    }
    this.sideOptIn.delete(steamid);
    // Out of both queues.
    this.queues.ranked.leave(steamid);
    this.queues.unranked.leave(steamid);
    if (lobbyId) {
      // Back into the queue the pop came from.
      const mode = this.modeOf(lobbyId);
      const others = this.dissolveLobby(lobbyId).filter((p) => p !== steamid);
      for (const p of others) this.notices.set(p, { notReady: [], youWereReady: true, removed: steamid, ...this.noticeMode(mode) });
      this.emit('lobbyFailed', lobbyId, [...others], [], mode);
      this.putBack(lobbyId, mode, others);
    }
    // Also for a queued player: their leaving can free a held pop.
    this.settle();
    this.changed();
  }

  /**
   * Staff cancel a pop at whatever phase it is in, ready check or campaign
   * vote. Before this the only way to stop one was to wait for it to become a
   * match and abort that: a player who had to be banned slipped into a full
   * lobby, and staff sat through the ready check and the vote before they
   * could do anything (owner, 2026-09-29).
   *
   * The same path remove() takes, for the whole lobby: dissolve it, put the
   * players back at the FRONT of the queue in their old order, and pop again
   * if the queue can fill one. `exclude` are players NOT to requeue (the one
   * being removed). Nobody is penalised and no failure is recorded, so the
   * Discord card closes as cancelled. With no id the only open lobby is
   * meant; with two open and no id this refuses rather than guess.
   */
  cancelLobby(lobbyId?: string, exclude: string[] = []):
    { ok: true; lobbyId: string; mode: QueueMode; requeued: string[]; excluded: string[] } | { ok: false; error: string } {
    const open = [...this.lobbyMap.values()].filter((l) => {
      const phase = l.snapshot().phase;
      return phase === 'ready_check' || phase === 'map_vote';
    });
    const lobby = lobbyId ? open.find((l) => l.id === lobbyId) : open.length === 1 ? open[0] : undefined;
    if (!lobby) {
      return { ok: false, error: lobbyId || open.length === 0 ? 'no such pop is running' : 'more than one pop is running; name one' };
    }
    // Back into the queue the pop came from.
    const mode = this.modeOf(lobby.id);
    const players = this.dissolveLobby(lobby.id);
    const skip = new Set(exclude);
    const back = players.filter((p) => !skip.has(p));
    const excluded = players.filter((p) => skip.has(p));
    this.dropSideOptIn(excluded);
    for (const p of back) this.notices.set(p, { notReady: [], youWereReady: true, cancelled: true, ...this.noticeMode(mode) });
    this.emit('lobbyFailed', lobby.id, [...back], [], mode);
    const kept = this.putBack(lobby.id, mode, back);
    this.settle();
    this.changed();
    return { ok: true, lobbyId: lobby.id, mode, requeued: kept, excluded };
  }

  /**
   * Put the blameless players of an aborted match back at the FRONT of the
   * queue the match came from (`mode`, by its kind; the caller reads it),
   * the way a failed ready check puts back the ones who readied
   * (src/matchAborts.ts). Only those who may queue there right now: in good
   * standing (no ban), and every rule join() checks (joinBlock: no queue
   * timeout, the Discord requirement met, not in a pop or on another open
   * match; for Unranked also its switch, its gate and the ranked guard), and
   * not already queued there. The ready-time voice rule is not a queue rule
   * and is left to the ready check, as for anyone. Returns who went back.
   */
  requeueAfterAbort(steamids: string[], mode: QueueMode = 'ranked'): string[] {
    const back = steamids.filter((id) =>
      !this.queues[mode].has(id) && inGoodStanding(this.db, id) && this.joinBlock(id, mode) === null);
    const kept = this.keepPairs(back, mode);
    if (kept.length === 0) return [];
    this.queues[mode].requeueFront(kept);
    this.settle();
    this.changed();
    return kept;
  }

  /**
   * Queue again everyone who asked for it on this just-completed match (!rq
   * or the site toggle, src/matchRequeue.ts). An ordinary join, at the back
   * of the queue the match came from (an Unranked match back into Unranked),
   * through every rule join() checks; what each one came to goes into their
   * end-of-match note.
   */
  requeueAfterMatch(matchId: number): Map<string, RequeueResult> {
    const out = new Map<string, RequeueResult>();
    for (const id of requeueOptIns(this.db, matchId)) out.set(id, this.requeueOne(id, matchId));
    return out;
  }

  /** One player's requeue, for the match end and for a !rq that arrives
   *  just after it. Already queued (or in a pop) counts as done.
   *
   *  A duo goes back only when both asked on this match (owner 2026-11-02):
   *  one partner's !rq does not queue the other. A partner who cannot queue
   *  at all (a timeout) is still the reason given, as for any join; a banned
   *  partner's duo has already ended, so the one who asked goes back solo. */
  requeueOne(steamid: string, matchId: number): RequeueResult {
    // Back into the queue the match came from; a match no queue made has none.
    const mode = queueModeOfMatch(this.db, matchId);
    if (mode === null) return { ok: false, error: 'not a queue match' };
    if (this.queues[mode].has(steamid) || this.playerLobby.has(steamid)) return { ok: true };
    const partner = this.partner(steamid);
    if (partner && !wantsRequeue(this.db, matchId, partner)) {
      const theirs = this.partnerBlock(partner, mode);
      if (theirs) return { ok: false, error: theirs };
      this.addToNotice(steamid, mode, { duoNoRequeue: partner });
      this.changed();
      return { ok: false, error: DUO_REQUEUE_NOT_BOTH };
    }
    const r = this.join(steamid, mode);
    return r.ok ? { ok: true } : { ok: false, error: r.error ?? 'could not join the queue' };
  }

  inviteDuo(fromId: string, toId: string, source: 'site' | 'discord'): { ok: true; inviteId: number } | { ok: false; error: string } {
    if (!duoQueueLive(this.db)) return { ok: false, error: DUO_OFF };
    const r = createDuoInvite(this.db, fromId, toId, source);
    if (r.ok) this.changed();
    return r;
  }

  /** Accept a duo invite. If either is queued the pair is seated at the
   *  later spot, so the other must be able to queue right now. */
  acceptDuo(inviteId: number, steamid: string): DuoResult {
    if (!duoQueueLive(this.db)) return { ok: false, error: DUO_OFF };
    const inv = getDuoInvite(this.db, inviteId);
    if (!inv || inv.toId !== steamid) return { ok: false, error: 'that invite is no longer open' };
    const pair = [inv.fromId, inv.toId];
    // Banned or held: no duo, whether or not either is queued.
    for (const id of pair) {
      if (!inGoodStanding(this.db, id)) return { ok: false, error: `${this.named(id).name} cannot duo right now` };
    }
    // Before the ready check and queue reasons, so a blocked player is told that.
    const blocked = duoBlockError(this.db, steamid, inv.fromId);
    if (blocked) return { ok: false, error: blocked };
    for (const id of pair) {
      if (this.playerLobby.has(id) || this.hasOpenMatch(id)) {
        return { ok: false, error: `${this.named(id).name} is in a ready check or a match; try again after it` };
      }
    }
    // Every queue either of them is in, ranked first: the pair sits together
    // in each, so the other must be able to join it right now.
    const queuedIn = (['ranked', 'unranked'] as const).filter((m) => pair.some((id) => this.queues[m].has(id)));
    for (const mode of queuedIn) {
      for (const id of pair) {
        if (this.queues[mode].has(id)) continue;
        const b = this.joinBlock(id, mode);
        if (b) return { ok: false, error: `${this.named(id).name} cannot queue: ${b}` };
      }
    }
    const r = acceptDuoInvite(this.db, inviteId, steamid);
    if (!r.ok) return r;
    for (const mode of queuedIn) this.queues[mode].placePair(inv.fromId, inv.toId);
    if (queuedIn.length > 0) this.settle();
    this.changed();
    return { ok: true };
  }

  declineDuo(inviteId: number, steamid: string): DuoResult {
    const r = declineDuoInvite(this.db, inviteId, steamid);
    if (r.ok) this.changed();
    return r;
  }

  cancelDuo(inviteId: number, steamid: string): DuoResult {
    const r = cancelDuoInvite(this.db, inviteId, steamid);
    if (r.ok) this.changed();
    return r;
  }

  /** End the viewer's duo. Both stay where they are, as solos. `by` is
   *  whoever ended it: the viewer, or staff blocking them from duo. */
  endDuo(steamid: string, by = steamid): DuoResult {
    const r = endDuoRow(this.db, steamid, by);
    if (!r.ok) return r;
    // A held duo that splits into two solos can fill the pop it was holding.
    this.settle();
    this.changed();
    return r;
  }

  /** Staff just blocked this player from duo (blockFromDuo, which voided
   *  their invites): end any duo they are in and let the pages know. */
  duoBlocked(steamid: string, by: string): void {
    if (!this.endDuo(steamid, by).ok) this.changed();
  }

  /** Staff just blocked this player from the ranked queue (blockFromRanked):
   *  take them out of the ranked queue or any ranked pop they are in, leaving
   *  the Unranked queue and any Unranked pop untouched, and refresh live pages. */
  rankedBlocked(steamid: string): void {
    const lobbyId = this.playerLobby.get(steamid);
    if (lobbyId && this.modeOf(lobbyId) === 'ranked') {
      this.sideOptIn.delete(steamid);
      this.queues.ranked.leave(steamid);
      const others = this.dissolveLobby(lobbyId).filter((p) => p !== steamid);
      for (const p of others) this.notices.set(p, { notReady: [], youWereReady: true, removed: steamid });
      this.emit('lobbyFailed', lobbyId, [...others], [], 'ranked');
      this.putBack(lobbyId, 'ranked', others);
      this.settle();
      this.changed();
      return;
    }
    if (this.queues.ranked.has(steamid)) {
      this.staffRemoveFromQueue(steamid, 'ranked');
      return;
    }
    this.changed();
  }

  /** Staff just lifted a ranked block: refresh live pages so Join re-enables. */
  rankedUnblocked(): void {
    this.changed();
  }

  ready(steamid: string): { ok: boolean; error?: string } {
    const lobby = this.lobbyFor(steamid);
    if (!lobby) return { ok: false, error: 'no ready check active' };
    const block = this.readyBlock(steamid);
    if (block) return { ok: false, error: READY_BLOCK_MESSAGE[block] };
    return lobby.markReady(steamid) ? { ok: true } : { ok: false, error: 'no ready check active' };
  }

  /** Take back a player's Ready, for someone who left voice during the ready
   *  check. True when it changed anything. */
  unready(steamid: string): boolean {
    return this.lobbyFor(steamid)?.unmarkReady(steamid) ?? false;
  }

  /** What stands between this player and pressing Ready, or null. */
  readyBlock(steamid: string): ReadyBlock | null {
    return this.deps.readyGate?.(steamid) ?? null;
  }

  vote(steamid: string, campaign: string): boolean {
    return this.lobbyFor(steamid)?.castVote(steamid, campaign) ?? false;
  }

  /** Side games are for the ranked queue only. */
  setSideOptIn(steamid: string, on: boolean): { ok: boolean; error?: string } {
    if (!this.queues.ranked.has(steamid)) return { ok: false, error: 'join the queue first' };
    if (on) this.sideOptIn.add(steamid); else this.sideOptIn.delete(steamid);
    this.changed();
    return { ok: true };
  }

  isSideOptedIn(steamid: string): boolean {
    return this.sideOptIn.has(steamid);
  }

  /** Queued players who opted in, in queue order. Lobby members are not
   *  queued, so this is empty for them while a pop is running. */
  sideCandidates(): string[] {
    return this.queues.ranked.list().filter((id) => this.sideOptIn.has(id));
  }

  /** Place in the ranked queue (side games). */
  queuePosition(steamid: string): number {
    return this.queues.ranked.list().indexOf(steamid);
  }

  lobbyOf(steamid: string): LobbySnapshot | null {
    return this.lobbyFor(steamid)?.snapshot() ?? null;
  }

  /** All players currently in any lobby (dev tooling). */
  lobbyMembers(): string[] {
    return [...this.playerLobby.keys()];
  }

  /** Everyone waiting for a match right now: in the queue, or in a lobby that
   *  has not gone live yet. Read by the streams page to decide whether a live
   *  stream belongs in the top tier. Both collections live only in memory, so
   *  this is the only way out of the matchmaker. */
  engagedIds(): string[] {
    return [...new Set([...this.queues.ranked.list(), ...this.queues.unranked.list(), ...this.lobbyMembers()])];
  }

  private lobbyFor(steamid: string): Lobby | undefined {
    const id = this.playerLobby.get(steamid);
    return id ? this.lobbyMap.get(id) : undefined;
  }

  private hasOpenMatch(steamid: string): boolean {
    return this.db
      .prepare(
        `SELECT 1 FROM matches m JOIN match_players mp ON mp.match_id = m.id
         WHERE mp.player_id = ? AND m.state IN ('configuring','live') LIMIT 1`,
      )
      .get(steamid) !== undefined;
  }

  /** The viewer's duo partner while duos are on, else null: with the switch
   *  off every duo queues as two solos. */
  private partner(steamid: string): string | null {
    return duoQueueLive(this.db) ? partnerOf(this.db, steamid) : null;
  }

  private queuedPairs(mode: QueueMode): [string, string][] {
    return pairsAmong(this.queues[mode].list(), (id) => this.partner(id));
  }

  /** Why this player may not join this queue right now, or null. join()'s
   *  own rules, shared so a duo can check both members before queueing
   *  either. Ranked checks rankedJoinBlock, Unranked checks its switch and
   *  its own gate (unrankedJoinBlock), then the rules every queue shares. */
  private joinBlock(steamid: string, mode: QueueMode): string | null {
    if (mode === 'ranked') {
      const barred = rankedJoinBlock(this.db, steamid, new Date(this.now()));
      if (barred) return barred;
    }
    if (mode === 'unranked') {
      const own = this.unrankedBlock(steamid);
      if (own) return own.message;
    }
    return this.sharedJoinBlock(steamid);
  }

  /** The join rules every queue shares: not in a pop or an open match, the
   *  Discord requirement, no queue timeout. */
  private sharedJoinBlock(steamid: string): string | null {
    if (this.playerLobby.has(steamid)) return 'already in a lobby';
    if (this.hasOpenMatch(steamid)) return 'already in an active match';
    const block = this.deps.queueGate?.(steamid) ?? null;
    if (block) return QUEUE_BLOCK_MESSAGE[block];
    const timeout = activeTimeout(this.db, steamid);
    if (timeout) return `timed out for ${timeoutCause(timeout.kind)} until ${timeout.until.toISOString()}`;
    return null;
  }

  /** The rules only Unranked has: its switch, its own gate
   *  (unrankedJoinBlock), and the ranked guard (a ranked-queued player may
   *  not join Unranked while ranked is at or above unranked_ranked_guard).
   *  Every way into Unranked passes these, the put-backs included. */
  private unrankedBlock(steamid: string): UnrankedBlock | null {
    if (!unrankedQueueEnabled(this.db)) return { kind: 'off', message: UNRANKED_OFF };
    const barred = unrankedJoinBlock(this.db, steamid);
    if (barred) return { kind: 'barred', message: barred };
    const rankedCount = this.guardCount();
    if (this.queues.ranked.has(steamid) && rankedCount >= rankedGuardAt(this.db)) {
      return { kind: 'guard', message: unrankedGuardMessage(rankedCount) };
    }
    return null;
  }

  /** The ranked queue size the guard reads and names. A held ranked queue
   *  (a duo that does not fit behind 7 solos) can hold more than 8, which is
   *  said as 8/8: the guard is about a full queue. Every guard setting is at
   *  most 8, so the clamp never changes whether the guard holds. */
  private guardCount(): number {
    return Math.min(this.queues.ranked.count(), QUEUE_SIZE);
  }

  /** Why this player's duo partner may not queue right now, as join() words
   *  it, or null. The joiner's own standing is the caller's check
   *  (requireActive); the partner's is ours, or a banned or held partner
   *  would ride along. */
  private partnerBlock(partner: string, mode: QueueMode): string | null {
    const theirs = inGoodStanding(this.db, partner) ? this.joinBlock(partner, mode) : 'not an active player';
    return theirs ? `your duo partner ${this.named(partner).name} cannot queue: ${theirs}` : null;
  }

  /** Drop anyone whose duo partner is neither going back with them nor
   *  already queued in `mode`: a duo never queues half. Each one dropped is
   *  told why. */
  private keepPairs(ids: string[], mode: QueueMode): string[] {
    const coming = new Set(ids);
    return ids.filter((id) => {
      const p = this.partner(id);
      if (!p || coming.has(p) || this.queues[mode].has(p)) return true;
      this.addToNotice(id, mode, { duoMissed: p });
      // Out of the queue, so out of side games, as for anyone who leaves.
      this.dropSideOptIn([id]);
      return false;
    });
  }

  /** Add a duo line to the notice a player already holds about this queue,
   *  or start a fresh one: a notice about the other queue is replaced, never
   *  merged, so its mode (or guard line) never leaks onto this one. For a
   *  ranked-only player this is the merge it replaced. */
  private addToNotice(id: string, mode: QueueMode, add: Pick<Notice, 'duoMissed' | 'duoNoRequeue'>): void {
    const n = this.notices.get(id);
    const base: Notice = n && (n.mode ?? 'ranked') === mode ? n : { notReady: [], youWereReady: true };
    this.notices.set(id, { ...base, ...add, ...this.noticeMode(mode) });
  }

  /**
   * Put the blameless players of a pop that did not become a match back:
   * at the FRONT of the queue it popped from, in their old order, and at the
   * back of the other queue for those the pop took out of it (spec "Failed
   * pop"). Into Unranked only through its own join rules (unrankedBlock:
   * the switch, unrankedJoinBlock, the guard); into the other queue only
   * through every join rule. A duo goes back whole or not at all, in each
   * queue. Returns who went back to the front.
   *
   * The ranked guard for a put-back into the other queue is not decided
   * here but by the settle() every caller runs next, after ranked has
   * popped: the put-back can refill ranked past 8, and what counts is where
   * the player ends up. One the new ranked pop takes is in it (and that pop
   * remembers them for Unranked), told nothing about the guard; one still
   * waiting in ranked at the guard leaves Unranked through applyRankedGuard,
   * with its notice and event, the count as it stands after the pop.
   */
  private putBack(lobbyId: string, mode: QueueMode, ids: string[]): string[] {
    const also = this.alsoQueued.get(lobbyId) ?? new Set<string>();
    this.alsoQueued.delete(lobbyId);
    const now = new Date(this.now());
    const allowed = mode === 'unranked'
      ? ids.filter((id) => this.unrankedBlock(id) === null)
      : ids.filter((id) => rankedJoinBlock(this.db, id, now) === null);
    // Not back in a queue that is off: their notice says so, not "back at the front".
    if (mode === 'unranked' && !unrankedQueueEnabled(this.db)) this.tellClosed(ids);
    const kept = this.keepPairs(allowed, mode);
    this.queues[mode].requeueFront(kept);
    if (also.size === 0) return kept;
    const other: QueueMode = mode === 'ranked' ? 'unranked' : 'ranked';
    // Taken out of Unranked by a ranked pop while the switch went off: told
    // the queue closed, as the purge tells those still waiting in it.
    if (other === 'unranked' && !unrankedQueueEnabled(this.db)) this.tellClosed(ids.filter((id) => also.has(id)));
    const back = ids.filter((id) => {
      if (!also.has(id)) return false;
      if (other === 'ranked' && rankedJoinBlock(this.db, id, now) !== null) return false;
      if (other === 'unranked') {
        // The guard is left to settle() (above); the switch and the gate refuse here.
        const own = this.unrankedBlock(id);
        if (own && own.kind !== 'guard') return false;
      }
      return this.sharedJoinBlock(id) === null;
    });
    const coming = new Set(back);
    const whole = back.filter((id) => {
      const p = this.partner(id);
      return !p || coming.has(p) || this.queues[other].has(p);
    });
    // At the back in their pop order, each duo seated together.
    const going = new Set(whole);
    for (const id of whole) {
      if (this.queues[other].has(id)) continue;
      this.queues[other].join(id);
      const p = this.partner(id);
      if (p && going.has(p)) this.queues[other].join(p);
    }
    // Taken out of ranked by an Unranked pop and not back in it: out of side games.
    if (other === 'ranked') this.dropSideOptIn([...also]);
    return kept;
  }

  /**
   * The ranked guard (spec "Ranked close to popping"): once the ranked queue
   * is at unranked_ranked_guard (default 6 of 8), everyone in both queues
   * leaves Unranked and stays in ranked, so an Unranked pop never pulls
   * players from a ranked queue about to pop. Each gets a notice, and the
   * listeners one event naming them all. Nobody is put back when ranked falls
   * under the guard again (owner, 12-08); they may join Unranked again.
   */
  private applyRankedGuard(): void {
    const rankedCount = this.guardCount();
    if (rankedCount < rankedGuardAt(this.db)) return;
    const removed = this.queues.unranked.list().filter((id) => this.queues.ranked.has(id));
    for (const id of removed) this.queues.unranked.leave(id);
    this.tellGuarded(removed, rankedCount);
  }

  /** The guard's notice for each player it took out of (or kept out of)
   *  Unranked, and one unrankedGuarded event naming them with where they
   *  joined Unranked from. Nothing when there is nobody. The guard line is
   *  added to a notice the player already holds rather than replacing it:
   *  a ready player whose ranked pop just failed and who is then guarded
   *  out of Unranked is told both (the site renders both). */
  private tellGuarded(ids: string[], rankedCount: number): void {
    if (ids.length === 0) return;
    for (const id of ids) {
      const base: Notice = this.notices.get(id) ?? { notReady: [], youWereReady: true };
      this.notices.set(id, { ...base, unrankedGuard: { rankedCount }, ...this.noticeMode('unranked') });
    }
    this.emit('unrankedGuarded', ids.map((steamid) => ({ steamid, source: this.sources.get(steamid) ?? 'site' })), rankedCount);
  }

  /** Forget the join source of anyone no longer in Unranked in any way: not
   *  queued there, not in an Unranked pop, not held by a ranked pop that took
   *  them out of it. */
  private pruneSources(): void {
    if (this.sources.size === 0) return;
    const keep = new Set(this.queues.unranked.list());
    for (const l of this.lobbyMap.values()) {
      if (this.modeOf(l.id) === 'unranked') for (const p of l.players) keep.add(p);
    }
    for (const ids of this.alsoQueued.values()) for (const p of ids) keep.add(p);
    for (const id of [...this.sources.keys()]) if (!keep.has(id)) this.sources.delete(id);
  }

  /** Forget the side-game opt-in of anyone here who is no longer in the
   *  ranked queue or a ranked pop. Side games are ranked only, so an Unranked
   *  event never takes away a ranked player's opt-in. For ranked-only players
   *  every caller has just taken them out of both, so this is the plain
   *  delete it replaced. */
  private dropSideOptIn(ids: string[]): void {
    for (const id of ids) {
      const lobby = this.playerLobby.get(id);
      const inRanked = this.queues.ranked.has(id) || (lobby !== undefined && this.modeOf(lobby) === 'ranked');
      if (!inRanked) this.sideOptIn.delete(id);
    }
  }

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  /** duo_hold_max_minutes, 0 (never force a held pop) when unset or bad. */
  private holdMaxMs(): number {
    const m = Number(getSetting(this.db, 'duo_hold_max_minutes') ?? 0);
    return Number.isFinite(m) && m > 0 ? m * 60 * 1000 : 0;
  }

  /** Whether a held pop has waited past duo_hold_max_minutes and may be
   *  forced through. Off (0) by default: never bump a solo. */
  private holdExpired(mode: QueueMode): boolean {
    const max = this.holdMaxMs();
    const since = this.holdSince[mode];
    return max > 0 && since !== null && this.queues[mode].count() > QUEUE_SIZE
      && this.now() - since >= max;
  }

  /** Start or stop the hold clock to match the queue, and keep one re-check
   *  timer armed while it is held, since nothing else may happen to re-run
   *  the pop check. */
  private trackHold(mode: QueueMode): void {
    // maybeStartLobby only stops with 8+ queued when nothing could pop.
    const held = this.queues[mode].count() >= QUEUE_SIZE;
    const sched = this.deps.scheduler ?? realScheduler;
    const timer = this.holdTimer[mode];
    if (timer !== null) {
      sched.clear(timer);
      this.holdTimer[mode] = null;
    }
    if (!held) {
      this.holdSince[mode] = null;
      return;
    }
    const since = (this.holdSince[mode] ??= this.now());
    const max = this.holdMaxMs();
    const due = max > 0 ? Math.max(0, since + max - this.now()) : HOLD_RECHECK_MS;
    this.holdTimer[mode] = sched.set(() => {
      this.holdTimer[mode] = null;
      // Through settle(), like every other path, so a forced pop still meets
      // the switch-off purge and the ranked guard.
      const shape = () => `${this.lobbyMap.size}/${this.queues.ranked.count()}/${this.queues.unranked.count()}`;
      const before = shape();
      this.settle();
      if (shape() !== before) this.changed();
    }, Math.min(due, HOLD_RECHECK_MS));
  }

  /**
   * Bring both queues to rest after any change: pop whatever can pop, ranked
   * first (ranked wins every conflict: a player its pop takes is no longer
   * there for Unranked), then the ranked guard. While the Unranked switch is
   * off its queue is emptied here instead, on the next change after the
   * switch flips (nothing runs this on the settings change itself), each
   * player told so; the guard says nothing about a queue that is off. A pop
   * already running finishes. Every path that used to call maybeStartLobby()
   * calls this, the held-pop re-check timer included.
   */
  private settle(): void {
    this.maybeStartLobby('ranked');
    if (unrankedQueueEnabled(this.db)) {
      this.applyRankedGuard();
      this.maybeStartLobby('unranked');
    } else {
      const closed = this.queues.unranked.list();
      for (const id of closed) this.queues.unranked.leave(id);
      this.tellClosed(closed);
    }
  }

  /** The closed notice for each player the Unranked switch took out of its
   *  queue, or kept a failed Unranked pop from putting back. Added to a
   *  notice the player already holds, which keeps its own queue (a ranked
   *  ready check failure stays ranked); a fresh one is about Unranked. */
  private tellClosed(ids: string[]): void {
    for (const id of ids) {
      const base: Notice = this.notices.get(id) ?? { notReady: [], youWereReady: true, ...this.noticeMode('unranked') };
      this.notices.set(id, { ...base, unrankedClosed: true });
    }
  }

  private maybeStartLobby(mode: QueueMode): void {
    const queue = this.queues[mode];
    // Duo review data (skips and forced pops) is ranked only.
    const ranked = mode === 'ranked';
    while (queue.count() >= QUEUE_SIZE) {
      const partnerOf = (id: string) => this.partner(id);
      let players = queue.takeBatch(QUEUE_SIZE, partnerOf);
      // Enough people, but only a duo is left for the last slot: wait for
      // one more player rather than bump someone who queued first, unless
      // staff set a limit on that wait (duo_hold_max_minutes) and it is up.
      if (players.length === 0) {
        if (!this.holdExpired(mode)) break;
        const heldMs = this.now() - this.holdSince[mode]!;
        const forced = queue.takeBatchBumping(QUEUE_SIZE, partnerOf);
        if (forced.taken.length === 0) break;
        players = forced.taken;
        this.holdSince[mode] = null;
        if (ranked) {
          try {
            recordDuoHoldBump(this.db, forced.bumped, heldMs);
          } catch (err) {
            console.error('[matchmaker] could not record a forced duo pop:', err);
          }
        }
      }
      // Review data only: never let it stop a pop.
      if (ranked) {
        try {
          recordDuoPopSkips(this.db, queue.lastSkippedDuos);
        } catch (err) {
          console.error('[matchmaker] could not record duo pop skips:', err);
        }
      }
      const id = `${this.idPrefix}${++this.lobbySeq}`;
      // Nobody is in two pops: whoever this pop takes leaves the other queue,
      // remembered so a failed pop puts them back there.
      const other = this.queues[ranked ? 'unranked' : 'ranked'];
      const also = new Set(players.filter((p) => other.has(p)));
      for (const p of also) other.leave(p);
      if (also.size > 0) this.alsoQueued.set(id, also);
      const opts = this.lobbyOpts();
      // The slot ballot (src/ballot.ts) narrows the options for this
      // lobby; persist() keeps them across a restart. A failed draw falls
      // back to the whole pool rather than stop a pop.
      if (ballotMode(this.db) === 'slots') {
        try {
          opts.mapPool = createBallot(this.db, id, opts.mapPool, players, this.deps.rng ?? Math.random);
        } catch (err) {
          console.error(`[matchmaker] could not draw a ballot for ${id}, offering the whole pool:`, err);
        }
      }
      const lobby = new Lobby(id, players, opts, this.lobbyEvents(id), this.deps.scheduler ?? realScheduler);
      this.lobbyMap.set(id, lobby);
      this.lobbyMode.set(id, mode);
      // The one-shot "next PUG is health-run" pick, if set: the first ranked
      // lobby to form takes it (src/healthRunPicks.ts). Never stops a pop.
      if (ranked) {
        try {
          claimNextPick(this.db, id);
        } catch (err) {
          console.error(`[matchmaker] could not apply the next-PUG health-run pick to ${id}:`, err);
        }
      }
      this.deps.notify?.(ranked ? '🔔 Queue popped, ready check started!' : '🔔 Unranked queue popped, ready check started!');
      for (const p of players) this.playerLobby.set(p, id);
      this.emit('lobbyStarted', id, [...players], mode);
    }
    this.trackHold(mode);
  }

  /** End a lobby. Every path but completion (failed ready check, cancel,
   *  a player removed) also releases its health-run pick: dropped, or back
   *  to the one-shot it came from. Completion moves it onto the match. */
  private dissolveLobby(id: string, completing = false): string[] {
    const lobby = this.lobbyMap.get(id);
    if (!lobby) return [];
    if (!completing) {
      try {
        releaseLobbyPick(this.db, id);
      } catch (err) {
        console.error(`[matchmaker] could not release the health-run pick of ${id}:`, err);
      }
    }
    lobby.destroy();
    this.lobbyMap.delete(id);
    this.lobbyMode.delete(id);
    for (const p of lobby.players) this.playerLobby.delete(p);
    return lobby.players;
  }

  private onLobbyFail(id: string, ready: string[], notReady: string[] = []): void {
    // Back into the queue the pop came from.
    const mode = this.modeOf(id);
    try {
      // Bounded: only the most recent failures matter, to the message that
      // renders them within seconds.
      this.failures.set(id, { ready: [...ready], notReady: [...notReady] });
      if (this.failures.size > 20) this.failures.delete(this.failures.keys().next().value!);
      for (const p of notReady) recordPenalty(this.db, p, 'ready_fail', null, new Date(), mode);
      // Everyone who was in it, on both sides of the reason.
      for (const p of [...ready, ...notReady]) {
        this.notices.set(p, { notReady: [...notReady], youWereReady: ready.includes(p), ...this.noticeMode(mode) });
      }
      this.emit('lobbyFailed', id, [...ready], [...notReady], mode);
      this.dissolveLobby(id);
      this.dropSideOptIn(notReady);
      this.putBack(id, mode, ready);
      this.settle();
    } catch (err) {
      console.error(`lobby ${id} fail handler error:`, err);
    } finally {
      this.changed();
    }
  }

  private onLobbyComplete(id: string, result: { players: string[]; campaign: string }): void {
    // An Unranked pop becomes an Unranked match (kind 'unranked'): balanced
    // the same way, but it never feeds a ranked figure (no stat-balance
    // holdout or log, no ballot bumps).
    const mode = this.modeOf(id);
    const ranked = mode === 'ranked';
    try {
      // Read before dissolving: the tally the ballot record keeps.
      const votes = this.lobbyMap.get(id)?.snapshot().votes ?? {};
      this.dissolveLobby(id, true);
      // A match now: nobody goes back to the queue they left for it.
      this.alsoQueued.delete(id);
      // A slot ballot's winner plays its mirror mirror_roll_pct of the time
      // (src/ballot.ts rollMirror); the ballot still records what was voted.
      let campaign = result.campaign;
      try {
        if (hasBallot(this.db, id)) campaign = rollMirror(this.db, result.campaign, this.deps.rng ?? Math.random);
      } catch (err) {
        console.error(`[matchmaker] mirror roll failed for ${id}, playing the vote winner:`, err);
      }
      for (const p of result.players) this.sideOptIn.delete(p);
      // Ranked writes each player's rating row (getRatings); Unranked reads
      // the same ratings and writes none, since a row counts toward the
      // season's rated players that the ranked duo bonus reads.
      const peek = ranked ? null : peekRatings(this.db, result.players);
      const ratings = peek ? peek.ratings : getRatings(this.db, result.players);
      // A first-time player is balanced as weaker than their starting rating
      // when newcomer_balance_offset is set (see newcomerPrior.ts); the stored
      // rating is never changed.
      const mus = balanceMu(this.db, ratings);
      // Duos share a team and count as stronger than their ratings by a
      // bonus that grows with how high they are rated (src/duoBonus.ts).
      const groups = pairsAmong(result.players, (p) => this.partner(p));
      const bonus = new Map<string, { partner: string; mu: number }>();
      for (const [x, y] of groups) {
        const b = peek ? duoBonusMu(this.db, x, y, peek) : duoBonusMu(this.db, x, y);
        bonus.set(x, { partner: y, mu: b });
        bonus.set(y, { partner: x, mu: b });
      }
      const rated: RatedPlayer[] = result.players.map((steamid) => {
        const r = ratings.get(steamid)!;
        return { steamid, mu: (mus.get(steamid) ?? r.mu) + (bonus.get(steamid)?.mu ?? 0), sigma: r.sigma };
      });
      // Stat-aware tie-break (src/statBalance.ts). The rating-best split is
      // computed first, exactly as before; with balance_stats_enabled off it
      // is what plays. Any failure in the stat side falls back to it, so a
      // bad stat query can never stop a pop. The teams are picked once the
      // match row exists, because the holdout is decided by match id.
      let statIn: { cfg: ReturnType<typeof statBalanceConfig>; avg: number; lines: Map<string, StatLine> } | null = null;
      try {
        const cfg = statBalanceConfig(this.db);
        const avg = averageSiDamage(this.db);
        statIn = { cfg, avg, lines: statLines(this.db, result.players, avg) };
      } catch (err) {
        console.error('[matchmaker] stat balance inputs failed, using the rating split:', err);
      }
      let decision: StatBalanceDecision | null = null;
      const season = currentSeasonId(this.db);
      const lobbyIdForPick = id;
      const matchId = this.db.transaction(() => {
        // A first scoring rule from the setting ('hr2' only for all_pugs).
        // The orchestrator decides it for real when it sends the mode to the
        // box (src/healthRunMode.ts lockScoringRule: the setting then and the
        // staff pick), so this is what the row says until that moment.
        const insertMatch = this.db.prepare(
          "INSERT INTO matches (season_id, state, campaign, origin, scoring_rule, kind) VALUES (?, 'configuring', ?, 'queue', ?, ?)",
        );
        const id = Number(insertMatch.run(season, campaign, scoringRuleForNewQueuePug(this.db), matchKindOf(mode)).lastInsertRowid);
        // A health-run pick made on the lobby (or taken from the one-shot)
        // becomes the match's pick, which the orchestrator reads at the push.
        // Never at the cost of the match: a failure here is logged and the
        // match is simply not picked.
        try {
          transferLobbyPick(this.db, lobbyIdForPick, id);
        } catch (err) {
          console.error(`[matchmaker] could not move the health-run pick of ${lobbyIdForPick} onto match ${id}; it is played unpicked:`, err);
        }
        let teamA: string[];
        let teamB: string[];
        try {
          if (!statIn) throw new Error('no stat inputs');
          decision = chooseTeams(rated, new Map([...statIn.lines].map(([p, l]) => [p, l.s])), statIn.cfg,
            { groups, holdout: ranked && isHoldout(id, statIn.cfg) });
          ({ teamA, teamB } = decision.chosen);
        } catch (err) {
          if (statIn) console.error('[matchmaker] stat balance failed, using the rating split:', err);
          ({ teamA, teamB } = balanceTeams(rated, { groups }));
        }
        const insertMp = this.db.prepare(
          'INSERT INTO match_players (match_id, player_id, team, duo_partner, duo_bonus) VALUES (?, ?, ?, ?, ?)',
        );
        const ins = (p: string, team: 'a' | 'b') =>
          insertMp.run(id, p, team, bonus.get(p)?.partner ?? null, bonus.get(p)?.mu ?? null);
        for (const p of teamA) ins(p, 'a');
        for (const p of teamB) ins(p, 'b');
        return id;
      })();
      // Balance analytics are ranked only: an Unranked match is never logged.
      const statLog = ranked && statIn && decision ? { ...statIn, decision: decision as StatBalanceDecision } : null;

      // Review data and the next ballot's bumps (ranked only); never blocks the match.
      try {
        finishBallot(this.db, id, votes, result.campaign, matchId, { bumps: ranked });
      } catch (err) {
        console.error(`[matchmaker] could not record the ballot for match ${matchId}:`, err);
      }

      if (statLog) {
        // Every queue match is logged, on or off; a failed write never
        // blocks the match that was just made.
        try {
          const { cfg, avg, lines, decision } = statLog;
          logBalance(this.db, matchId, cfg, avg, decision, rated.map((p) => {
            const r = ratings.get(p.steamid)!;
            const l = lines.get(p.steamid)!;
            return {
              steamid: p.steamid, mu: r.mu, sigma: r.sigma, balanceMu: p.mu,
              games: l.games, rawPerGame: l.rawPerGame, shrunkPerGame: l.shrunkPerGame, s: l.s,
            };
          }));
        } catch (err) {
          console.error(`[matchmaker] could not log balance for match ${matchId}:`, err);
        }
      }

      this.emit('lobbyCompleted', id, matchId, mode);
      // 'refresh' again once setup settles, live or not: the connect block in
      // /api/state appears when the match goes live, and browsers no longer
      // refetch on the spectator feed's 'live' (web/src/hooks/useLiveState.ts).
      this.deps.orchestrator.setupMatch(matchId).catch((err) => {
        console.error(`orchestrator failed for match ${matchId}:`, err);
      }).finally(() => this.deps.broadcast('refresh'));
    } catch (err) {
      console.error(`lobby ${id} complete handler error:`, err);
    } finally {
      this.changed();
    }
  }

  stateFor(steamid: string): StateSnapshot {
    const named = this.named.bind(this);

    const lobby = this.lobbyFor(steamid);
    const snap = lobby?.snapshot();

    // The JOIN on match_players below is what puts the viewer on the roster:
    // no separate roster check is needed (or wanted) anywhere in this method.
    const matchRow = this.db
      .prepare(
        `SELECT m.* FROM matches m
         JOIN match_players mp ON mp.match_id = m.id
         WHERE mp.player_id = ? AND m.state IN ('configuring','live')
         ORDER BY m.id DESC LIMIT 1`,
      )
      .get(steamid) as
      | { id: number; state: string; campaign: string; server_id: number | null; token: string | null; kind: string; booking_id: number | null }
      | undefined;

    let match: StateSnapshot['match'] = null;
    if (matchRow) {
      const mps = this.db
        .prepare('SELECT player_id, team FROM match_players WHERE match_id = ?')
        .all(matchRow.id) as { player_id: string; team: 'a' | 'b' }[];

      // Derived, never stored twice: this is the same expression setupMatch
      // uses to set sv_password, so the two cannot drift.
      let connect: { host: string; port: number; password: string } | null = null;
      if (matchRow.state === 'live' && matchRow.server_id !== null && matchRow.token) {
        const server = getServer(this.db, matchRow.server_id);
        if (server) {
          connect = {
            host: server.host,
            port: server.port,
            password: serverPasswordFor(matchRow.token),
          };
        }
      }

      match = {
        id: matchRow.id,
        state: matchRow.state,
        campaign: matchRow.campaign,
        teamA: mps.filter((r) => r.team === 'a').map((r) => named(r.player_id)),
        teamB: mps.filter((r) => r.team === 'b').map((r) => named(r.player_id)),
        connect,
        spectate: spectateFor(this.db, matchRow.server_id),
        waitingForServer: matchRow.state === 'configuring' && matchRow.server_id === null,
        requeue: matchRow.state === 'live' && queueModeOfKind(matchRow.kind) !== null && matchRow.booking_id === null && seasonOneLive(this.db)
          ? wantsRequeue(this.db, matchRow.id, steamid) : null,
        healthRun: plannedScoringRule(this.db, matchRow.id) === 'hr2',
        unranked: matchRow.kind === 'unranked',
      };
    }

    const ranked = this.queues.ranked;
    const unranked = this.queues.unranked;
    return {
      queue: {
        count: ranked.count(),
        joined: ranked.has(steamid),
        players: ranked.list().map(named),
        sideOptIn: this.sideOptIn.has(steamid),
        duos: this.queuedPairs('ranked'),
      },
      unrankedQueue: unrankedQueueEnabled(this.db)
        ? {
          count: unranked.count(),
          joined: unranked.has(steamid),
          players: unranked.list().map(named),
          duos: this.queuedPairs('unranked'),
          guardAt: rankedGuardAt(this.db),
        }
        : null,
      lobby: snap && lobby
        ? {
          ...snap,
          mode: this.modeOf(lobby.id),
          players: snap.players.map((p) => ({ ...named(p), readyBlock: this.readyBlock(p) })),
          myVote: lobby.myVote(steamid),
          healthRun: lobbyRule(this.db, lobby.id) === 'hr2',
          // Only on a slot ballot, so the 'all' vote's snapshot is unchanged.
          ...(hasBallot(this.db, lobby.id) ? { downloads: downloadMarks(this.db, steamid, snap.options) } : {}),
        }
        : null,
      match,
      timeout: (() => {
        const t = activeTimeout(this.db, steamid);
        return t ? { until: t.until.toISOString(), offenses: t.offenses, kind: t.kind } : null;
      })(),
      queueBlock: this.deps.queueGate?.(steamid) ?? null,
      rankedBlock: (() => {
        const b = activeRankedBlock(this.db, steamid, new Date(this.now()));
        return b ? { expiresAt: b.expiresAt } : null;
      })(),
      readyBlock: this.readyBlock(steamid),
      lobbyNotice: (() => {
        const n = this.notices.get(steamid);
        if (!n) return null;
        return {
          notReady: n.notReady.map(named), youWereReady: n.youWereReady,
          ...(n.removed ? { removed: named(n.removed) } : {}),
          ...(n.cancelled ? { cancelled: true as const } : {}),
          ...(n.duoMissed ? { duoMissed: named(n.duoMissed) } : {}),
          ...(n.duoNoRequeue ? { duoNoRequeue: named(n.duoNoRequeue) } : {}),
          ...(n.mode ? { mode: n.mode } : {}),
          ...(n.unrankedGuard ? { unrankedGuard: { ...n.unrankedGuard } } : {}),
          ...(n.unrankedClosed ? { unrankedClosed: true as const } : {}),
        };
      })(),
      abortNotice: abortNoticeFor(this.db, steamid),
      duo: (() => {
        if (!duoQueueLive(this.db)) return null;
        const p = partnerOf(this.db, steamid);
        const inv = openDuoInvites(this.db, steamid);
        return {
          partner: p ? named(p) : null,
          incoming: inv.incoming.map((i) => ({ id: i.id, from: named(i.fromId) })),
          outgoing: inv.outgoing ? { id: inv.outgoing.id, to: named(inv.outgoing.toId) } : null,
        };
      })(),
    };
  }

  /**
   * The queue as anyone may see it, signed in or not.
   *
   * Deliberately not stateFor with the auth removed: that snapshot is entirely
   * viewer-relative (are YOU queued, YOUR lobby, YOUR vote) and would be
   * meaningless anonymously. Carries no connect block and no match id.
   */
  publicQueue(mode: QueueMode = 'ranked'): { count: number; players: NamedPlayer[]; phase: LobbyPhase | null; duos: [string, string][] } {
    const queue = this.queues[mode];
    // The phase of this queue's pop only.
    const anyLobby = [...this.lobbyMap.values()].find((l) => this.modeOf(l.id) === mode);
    return {
      count: queue.count(),
      players: queue.list().map((id) => this.named(id)),
      phase: anyLobby?.snapshot().phase ?? null,
      duos: this.queuedPairs(mode),
    };
  }

  private named(id: string): NamedPlayer {
    const p = getPlayer(this.db, id);
    return { steamid: id, name: p?.name ?? id, avatar: p?.avatar ?? null };
  }
}
