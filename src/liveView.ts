import { publishAdminEvent } from './adminFeed.js';
import { spectateFor, type SpectateInfo } from './spectate.js';
import { sameName } from './identity.js';
import type { DB } from './db.js';
import { statDef } from './statKeys.js';
import type { LogEvent, Phase } from './logParse.js';
import type { ServerReleaser } from './serverRelease.js';
import { archiveAborted } from './matchArchive.js';
import { noteMatchAborted } from './matchAborts.js';
import { liveWinLine, type WinLine } from './winProb.js';
import type { FormParams } from './winForm.js';
import { DEFAULT_DELAY_MS } from './replayTail.js';
import { upsertAltRound } from './altRoundStore.js';

/** How long without a HEARTBEAT before a match is shown as stale. The plugin
 *  emits one every 30s, so this tolerates three consecutive losses on a lossy
 *  transport before the page starts hedging. */
export const STALE_AFTER_MS = 120_000;

export interface LivePlayer {
  steamid: string;
  name: string;
  /** Their linked Discord display name, when it differs from `name`: Steam
   *  and Discord names drift apart, and a viewer watching voice channels
   *  needs both to tell who is who. Null when unlinked or the same name. */
  discordName: string | null;
  /** Cosmetic counters from the UDP feed. Empty until the first LIVESTAT
   *  arrives, and missing keys mean "not measured", never zero. */
  stats: Record<string, number>;
}
export interface LiveMap {
  ordinal: number;
  map: string;
  teamAScore: number;
  teamBScore: number;
  /** This map's own per-player stats, keyed by steamid. Derived from the
   *  difference between consecutive end-of-map snapshots. */
  stats: Record<string, Record<string, number>>;
}
export interface LiveDemo { ordinal: number; map: string; bytes: number }

export interface LiveEvent {
  seq: number;
  kind: string;
  /** Which map of the match it happened on, zero-based. */
  mapOrdinal: number;
  /** Which half of that map, 1 or 2. -1 when the event carried no round
   *  timing, which is what a pre-round-capture match looks like. */
  half: number;
  /** Milliseconds since that round went live, or -1 for no timing. Pairs of
   *  events are only comparable within one map and half. */
  tMs: number;
  actor: { steamid: string; name: string };
  target: { steamid: string; name: string } | null;
  value: number;
}
/** A reported phase plus when it began, as epoch milliseconds so a page can
 *  run a pause countdown against its own clock. */
export interface LivePhase extends Phase { sinceMs: number }
export interface MatchPause {
  team: 'a' | 'b' | null;
  leave: boolean;
  mapOrdinal: number;
  half: number | null;
  startedAt: string;
  endedAt: string | null;
  /** Whole seconds, or null while the pause is still open. */
  seconds: number | null;
  /** Who typed !pause, from pug-match 0.3.5 on. Null for every older pause,
   *  a disconnect pause and an admin's: never inferred from the team. */
  calledBy: string | null;
}
export interface MatchReadyup {
  mapOrdinal: number;
  half: number | null;
  startedAt: string;
  endedAt: string | null;
  /** Whole seconds from the ready-up beginning to going live, null while open. */
  seconds: number | null;
  /** Who was still not ready in the last report that named anyone. */
  lastUnready: string[];
  lastUnreadyNames: string[];
  /** Seconds each player spent not ready. */
  players: { steamid: string; name: string; seconds: number }[];
}
export interface SlowToReady {
  steamid: string;
  name: string;
  readyups: number;
  timesLast: number;
  totalSeconds: number;
  avgSeconds: number;
}
export interface LiveMatch {
  id: number;
  /** The match kind: 'unranked' is labelled Unranked on the live page. */
  kind: string;
  campaign: string;
  currentMap: string | null;
  teamA: LivePlayer[];
  teamB: LivePlayer[];
  maps: LiveMap[];
  teamAScore: number;
  teamBScore: number;
  lastSeen: string | null;
  stale: boolean;
  /** Demos completed so far this match. Metadata only; downloading still
   *  requires a session (see routes/stats.ts). */
  demos: LiveDemo[];
  /** Most recent first, capped. A summed total cannot tell you whether that
   *  was one big deadly pounce or six small ones; this can. */
  events: LiveEvent[];
  /** How to watch on SourceTV, or null when that server has none. */
  spectate: SpectateInfo | null;
  /** What the game is doing, or null until the plugin has reported one. */
  phase: LivePhase | null;
  /** Win chance after every half so far, priced against the maps still to
   *  play (src/winProb.ts); null when the plan or the rounds cannot carry one. */
  winLine: WinLine | null;
  /** The first half of the map in progress, so a scoreboard can show it
   *  before MAP_RESULT folds it into teamAScore/teamBScore. Null until that
   *  half has ended reliably and is as old as the live viewer's delay. */
  halfTime: { ordinal: number; survTeam: 'a' | 'b'; score: number } | null;
  /** Played under health-run scoring (matches.scoring_rule 'hr2'), so the
   *  page says so with a link to /scoring. */
  healthRun: boolean;
}

/** The odds are decoration on the live page: a fault in them must never take
 *  the page down with it. The page is public, so points during a half come
 *  only from state as old as the live viewer's delay. */
function safeWinLine(db: DB, matchId: number, campaign: string, form?: FormParams, live = false): WinLine | null {
  try {
    return liveWinLine(db, matchId, campaign, undefined, { form, live, delayMs: DEFAULT_DELAY_MS });
  } catch (err) {
    console.warn(`[live] win line for match ${matchId} failed:`, err);
    return null;
  }
}

/**
 * Live spectator state, fed from the lossy UDP feed.
 *
 * This is the cosmetic half of the two-channel design: every value here comes
 * from `logaddress` datagrams that may be dropped, duplicated or reordered, and
 * none of it is ever read back when computing a result. The authoritative
 * record is written once at completion from the rcon dump, into different
 * tables. A wrong live score self-corrects on the next datagram and is
 * overwritten wholesale at completion, so the worst case here is a page that
 * is briefly out of date, never a rating computed from bad data.
 */

/** Resolve a token to a match that is actually live. Returns null otherwise,
 *  which is what makes every recorder below safe to call on a stray datagram. */
function liveMatchIdOf(db: DB, token: string): number | null {
  const row = db
    .prepare("SELECT id FROM matches WHERE token = ? AND state = 'live'")
    .get(token) as { id: number } | undefined;
  return row?.id ?? null;
}

function touch(db: DB, matchId: number, map?: string | null): void {
  db.prepare(
    `INSERT INTO match_live (match_id, current_map, last_seen)
     VALUES (?, ?, datetime('now'))
     ON CONFLICT (match_id) DO UPDATE SET
       last_seen = datetime('now'),
       -- Only advance the map when this event carries one, so a HEARTBEAT
       -- cannot blank out the map a MATCH_START established.
       current_map = COALESCE(excluded.current_map, match_live.current_map)`,
  ).run(matchId, map ?? null);
}

export function recordMatchStart(db: DB, token: string, map: string): void {
  const id = liveMatchIdOf(db, token);
  if (id === null) return;
  touch(db, id, map);
}

export function recordHeartbeat(db: DB, token: string): void {
  const id = liveMatchIdOf(db, token);
  if (id === null) return;
  touch(db, id);
}

/**
 * Store the cosmetic per-player counters for the live page.
 *
 * Self-visibility stats are stripped HERE, at the write, rather than trusted
 * not to arrive. The plugin currently sends only public keys, but the live
 * payload is served to anonymous viewers with no per-viewer redaction step, so
 * a private key that ever reached this table would be published to everyone.
 * Filtering at the boundary means the scratch table simply cannot hold one.
 * Keys absent from the registry (hp, ck, sidmg, sikill, ff, rev) are the
 * always-public core and pass through.
 */
export function recordLiveStat(
  db: DB, token: string, steamid: string, stats: Record<string, number>,
): void {
  const id = liveMatchIdOf(db, token);
  if (id === null) return;
  const safe: Record<string, number> = {};
  for (const [k, v] of Object.entries(stats)) {
    if (statDef(k)?.visibility === 'self') continue;
    safe[k] = v;
  }
  // Merge, never replace: the end-of-map skill set arrives as several LIVESTAT
  // lines per player (EmitSkillLive splits it to fit the plugin's buffer), and
  // the ten-second line carries a subset. A key that stops arriving keeps its
  // last value, which is what a counter should do.
  const prev = db
    .prepare('SELECT stats_json FROM match_live_players WHERE match_id = ? AND player_id = ?')
    .get(id, steamid) as { stats_json: string } | undefined;
  let merged: Record<string, number> = safe;
  if (prev) {
    try { merged = { ...(JSON.parse(prev.stats_json) as Record<string, number>), ...safe }; } catch { merged = safe; }
  }
  db.prepare(
    `INSERT INTO match_live_players (match_id, player_id, stats_json) VALUES (?, ?, ?)
     ON CONFLICT (match_id, player_id) DO UPDATE SET stats_json = excluded.stats_json`,
  ).run(id, steamid, JSON.stringify(merged));
  touch(db, id);
}

function sqliteToMs(s: string): number {
  return Date.parse(`${s.replace(' ', 'T')}Z`);
}

function sameIds(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  const sa = [...a].sort(), sb = [...b].sort();
  return sa.every((x, i) => x === sb[i]);
}

function parseIds(json: string | null): string[] {
  if (!json) return [];
  try {
    const v = JSON.parse(json) as unknown;
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

/** Charge the seconds since the last roster report to everyone it named,
 *  on the match's open ready-up. */
function chargeUnready(db: DB, matchId: number, unready: string[], sinceSql: string | null): void {
  if (unready.length === 0 || !sinceSql) return;
  const open = db
    .prepare('SELECT id FROM match_readyups WHERE match_id = ? AND ended_at IS NULL ORDER BY id DESC LIMIT 1')
    .get(matchId) as { id: number } | undefined;
  if (!open) return;
  const secs = Math.max(0, Math.round((Date.now() - sqliteToMs(sinceSql)) / 1000));
  const add = db.prepare(
    `INSERT INTO match_readyup_players (readyup_id, match_id, player_id, seconds) VALUES (?, ?, ?, ?)
     ON CONFLICT (readyup_id, player_id) DO UPDATE SET seconds = seconds + excluded.seconds`,
  );
  for (const id of unready) add.run(open.id, matchId, id, secs);
}

/**
 * Record what the game is doing, and keep the pause and ready-up ledgers.
 *
 * The state, the team and the leave flag together identify a phase. A repeat
 * of the current one (the heartbeat re-sends it every thirty seconds, and UDP
 * duplicates) is a confirmation: `phase_since` stays, so a pause countdown
 * does not restart, and no second ledger row is opened. A change stamps a new
 * `since`, and a change into or out of a pause or a ready-up opens or closes
 * the matching ledger row. Ledger rows are stamped with the map and half in
 * progress at write time, the same way events are, because nothing on the
 * wire carries them.
 *
 * Within a ready-up the not-ready roster changes as people ready. Each report
 * charges the seconds since the previous one to everyone the previous one
 * named, and the newest non-empty roster is remembered as who readied last:
 * the empty roster at the end is the go-live countdown, not a person.
 */
export function recordPhase(db: DB, token: string, phase: Phase): void {
  const id = liveMatchIdOf(db, token);
  if (id === null) return;
  const prev = db
    .prepare('SELECT phase, phase_team, phase_leave, phase_unready, phase_unready_at FROM match_live WHERE match_id = ?')
    .get(id) as {
      phase: string | null; phase_team: string | null; phase_leave: number;
      phase_unready: string | null; phase_unready_at: string | null;
    } | undefined;
  const prevUnready = parseIds(prev?.phase_unready ?? null);
  const unready = phase.state === 'readyup' ? phase.unready : [];
  const sameState = prev !== undefined && prev.phase === phase.state
    && (prev.phase_team ?? null) === phase.team && Boolean(prev.phase_leave) === phase.leave;

  if (sameState && sameIds(prevUnready, unready)) {
    // A repeat can name the caller the opening line did not carry (that line
    // was lost, and this is the heartbeat). Only ever fills a blank.
    if (phase.state === 'paused' && phase.by) {
      db.prepare(
        'UPDATE match_pauses SET called_by = ? WHERE match_id = ? AND ended_at IS NULL AND called_by IS NULL',
      ).run(phase.by, id);
    }
    touch(db, id);
    return;
  }

  if (sameState) {
    // Still readying up, a different roster: charge the old one and move on.
    chargeUnready(db, id, prevUnready, prev!.phase_unready_at);
    db.prepare(
      "UPDATE match_live SET last_seen = datetime('now'), phase_unready = ?, phase_unready_at = datetime('now') WHERE match_id = ?",
    ).run(JSON.stringify(unready), id);
    if (unready.length > 0) {
      db.prepare(
        'UPDATE match_readyups SET last_unready = ? WHERE match_id = ? AND ended_at IS NULL',
      ).run(JSON.stringify(unready), id);
    }
    return;
  }

  if (prev?.phase === 'readyup') {
    chargeUnready(db, id, prevUnready, prev.phase_unready_at);
    db.prepare(
      "UPDATE match_readyups SET ended_at = datetime('now') WHERE match_id = ? AND ended_at IS NULL",
    ).run(id);
  }
  // Still the same team's pause, only its leave flag changed: someone on
  // either team dropped mid-pause (or came back). That is one pause, not a
  // new one, so the open ledger row carries on instead of being closed and
  // reopened. Match 190 showed one pause as three rows this way.
  const continuesPause = prev?.phase === 'paused' && phase.state === 'paused'
    && (prev.phase_team ?? null) === phase.team;
  if (prev?.phase === 'paused' && !continuesPause) {
    db.prepare(
      "UPDATE match_pauses SET ended_at = datetime('now') WHERE match_id = ? AND ended_at IS NULL",
    ).run(id);
  }

  db.prepare(
    `INSERT INTO match_live (match_id, current_map, last_seen, phase, phase_since, phase_team, phase_limit, phase_leave, phase_unready, phase_unready_at)
     VALUES (?, NULL, datetime('now'), ?, datetime('now'), ?, ?, ?, ?, datetime('now'))
     ON CONFLICT (match_id) DO UPDATE SET
       last_seen = datetime('now'),
       phase = excluded.phase, phase_since = excluded.phase_since,
       phase_team = excluded.phase_team, phase_limit = excluded.phase_limit,
       phase_leave = excluded.phase_leave,
       phase_unready = excluded.phase_unready, phase_unready_at = excluded.phase_unready_at`,
  ).run(id, phase.state, phase.team, phase.limit, phase.leave ? 1 : 0, JSON.stringify(unready));

  if (phase.state === 'paused' || phase.state === 'readyup') {
    const ordinal = currentOrdinal(db, id);
    const round = db
      .prepare('SELECT MAX(half) AS half FROM match_rounds WHERE match_id = ? AND ordinal = ?')
      .get(id, ordinal) as { half: number | null };
    const continued = continuesPause && db.prepare(
      `UPDATE match_pauses SET leave_pause = MAX(leave_pause, ?), called_by = COALESCE(called_by, ?)
        WHERE match_id = ? AND ended_at IS NULL`,
    ).run(phase.leave ? 1 : 0, phase.by ?? null, id).changes > 0;
    if (phase.state === 'paused' && !continued) {
      db.prepare(
        `INSERT INTO match_pauses (match_id, map_ordinal, half, team, leave_pause, started_at, called_by)
         VALUES (?, ?, ?, ?, ?, datetime('now'), ?)`,
      ).run(id, ordinal, round.half, phase.team, phase.leave ? 1 : 0, phase.by ?? null);
    } else {
      db.prepare(
        `INSERT INTO match_readyups (match_id, map_ordinal, half, started_at, last_unready)
         VALUES (?, ?, ?, datetime('now'), ?)`,
      ).run(id, ordinal, round.half, JSON.stringify(unready));
    }
  }
}

/** Every ready-up of a match, oldest first. Survives clearLive on purpose. */
export function readyupsFor(db: DB, matchId: number): MatchReadyup[] {
  const rows = db
    .prepare(
      `SELECT id, map_ordinal, half, started_at, ended_at, last_unready
       FROM match_readyups WHERE match_id = ? ORDER BY id`,
    )
    .all(matchId) as {
      id: number; map_ordinal: number; half: number | null;
      started_at: string; ended_at: string | null; last_unready: string;
    }[];
  const playersOf = db.prepare(
    `SELECT rp.player_id AS steamid, COALESCE(p.name, rp.player_id) AS name, rp.seconds
     FROM match_readyup_players rp LEFT JOIN players p ON p.steamid = rp.player_id
     WHERE rp.readyup_id = ? ORDER BY rp.seconds DESC, rp.player_id`,
  );
  const nameOf = db.prepare('SELECT name FROM players WHERE steamid = ?');
  return rows.map((r) => {
    const lastUnready = parseIds(r.last_unready);
    return {
      mapOrdinal: r.map_ordinal,
      half: r.half,
      startedAt: r.started_at,
      endedAt: r.ended_at,
      seconds: r.ended_at === null
        ? null
        : Math.max(0, Math.round((sqliteToMs(r.ended_at) - sqliteToMs(r.started_at)) / 1000)),
      lastUnready,
      lastUnreadyNames: lastUnready.map((id) => (nameOf.get(id) as { name: string } | undefined)?.name ?? id),
      players: playersOf.all(r.id) as { steamid: string; name: string; seconds: number }[],
    };
  });
}

/**
 * Who is slow to ready, across every finished ready-up of every match that
 * still counts. Everybody, not a top few: the admin table re-sorts in the
 * browser by share of ready-ups they were last for, by average and by total,
 * and a cut made here by one of those orders would hide the top of the
 * others. The limit is a backstop against an unbounded payload, not a ranking.
 */
export function slowToReady(db: DB, limit = 1000): SlowToReady[] {
  return db
    .prepare(
      `SELECT rp.player_id AS steamid, COALESCE(p.name, rp.player_id) AS name,
              COUNT(DISTINCT rp.readyup_id) AS readyups,
              SUM(rp.seconds) AS totalSeconds,
              ROUND(AVG(rp.seconds)) AS avgSeconds,
              SUM(EXISTS (SELECT 1 FROM json_each(r.last_unready) WHERE value = rp.player_id)) AS timesLast
       FROM match_readyup_players rp
       JOIN match_readyups r ON r.id = rp.readyup_id
       JOIN matches m ON m.id = rp.match_id
       LEFT JOIN players p ON p.steamid = rp.player_id
       WHERE r.ended_at IS NOT NULL AND m.voided_at IS NULL
       GROUP BY rp.player_id
       ORDER BY timesLast DESC, totalSeconds DESC, rp.player_id
       LIMIT ?`,
    )
    .all(limit) as SlowToReady[];
}

export function phaseFor(db: DB, matchId: number): LivePhase | null {
  const row = db
    .prepare('SELECT phase, phase_since, phase_team, phase_limit, phase_leave, phase_unready FROM match_live WHERE match_id = ?')
    .get(matchId) as {
      phase: string | null; phase_since: string | null; phase_team: 'a' | 'b' | null;
      phase_limit: number; phase_leave: number; phase_unready: string | null;
    } | undefined;
  if (!row || !row.phase || !row.phase_since) return null;
  return {
    state: row.phase as Phase['state'],
    team: row.phase_team ?? null,
    limit: row.phase_limit,
    leave: Boolean(row.phase_leave),
    unready: parseIds(row.phase_unready),
    sinceMs: sqliteToMs(row.phase_since),
  };
}

/** The round the plugin says is being played. See roundInProgress. */
export interface RoundInProgress { ordinal: number; half: number; sinceMs: number }

/**
 * The round being played right now, or null between rounds.
 *
 * The newest round row, only while it has started and not ended, only while
 * the reported phase is live or paused, and only while the match itself is
 * still state 'live'. The phase check bounds a lost ROUND_END datagram to at
 * most thirty seconds, but only for as long as the server keeps reporting: a
 * match that dies mid-round (see noShow.ts and the lost-dump path in
 * server.ts, both of which leave match_live in place on purpose) stops
 * getting heartbeats yet keeps whatever phase it last reported forever, so
 * the match-state check is what actually closes the window once the match is
 * marked aborted. The live viewer compares this with the round whose bytes
 * it is reading, which is how the page knows it is behind.
 */
export function roundInProgress(db: DB, matchId: number): RoundInProgress | null {
  const phase = phaseFor(db, matchId);
  if (!phase || (phase.state !== 'live' && phase.state !== 'paused')) return null;
  const row = db
    .prepare(
      `SELECT r.ordinal, r.half, r.started_at, r.ended_at
         FROM match_rounds r
         JOIN matches m ON m.id = r.match_id
        WHERE r.match_id = ? AND m.state = 'live'
        ORDER BY r.ordinal DESC, r.half DESC LIMIT 1`,
    )
    .get(matchId) as { ordinal: number; half: number; started_at: string | null; ended_at: string | null } | undefined;
  if (!row || row.started_at === null || row.ended_at !== null) return null;
  // A restarted half gets no new row here: recordRoundStart inserts with ON
  // CONFLICT DO NOTHING, so the existing (match_id, ordinal, half) row is left
  // as whatever it already was. If that row was already ended, this reports
  // no round in progress until the next round genuinely starts, which is
  // failing safe rather than reporting a round that may already be stale.
  return { ordinal: row.ordinal, half: row.half, sinceMs: sqliteToMs(row.started_at) };
}

/** Every pause of a match, oldest first. Survives clearLive on purpose. */
export function pausesFor(db: DB, matchId: number): MatchPause[] {
  const rows = db
    .prepare(
      `SELECT map_ordinal, half, team, leave_pause, started_at, ended_at, called_by
       FROM match_pauses WHERE match_id = ? ORDER BY id`,
    )
    .all(matchId) as {
      map_ordinal: number; half: number | null; team: 'a' | 'b' | null;
      leave_pause: number; started_at: string; ended_at: string | null; called_by: string | null;
    }[];
  return rows.map((r) => ({
    team: r.team ?? null,
    calledBy: r.called_by,
    leave: Boolean(r.leave_pause),
    mapOrdinal: r.map_ordinal,
    half: r.half,
    startedAt: r.started_at,
    endedAt: r.ended_at,
    seconds: r.ended_at === null
      ? null
      : Math.max(0, Math.round((sqliteToMs(r.ended_at) - sqliteToMs(r.started_at)) / 1000)),
  }));
}

/** Cap on how many feed entries the payload carries. The table keeps
 *  everything for the life of the match; this is only about not shipping an
 *  unbounded list to a page that shows the recent ones. */
export const LIVE_EVENT_LIMIT = 40;

/** Takes the parsed LogEvent directly rather than a hand-built object.
 *
 *  Not cosmetic: the LogEvent's own `kind` is the parser's discriminator and
 *  is always the literal 'live_event', while the thing that happened is in
 *  `event`. Passing the whole object through to a {kind} parameter stored
 *  "live_event" as the event type for every entry, which is exactly what
 *  happened on 2026-09-11. Narrowing the parameter to the event type makes
 *  that mistake impossible to express. */
export function recordLiveEvent(
  db: DB, token: string,
  ev: Extract<LogEvent, { kind: 'live_event' }>,
): void {
  const id = liveMatchIdOf(db, token);
  if (id === null) return;
  // The map in progress is however many have already finished. Stamped at
  // write time because nothing on the wire carries it and it cannot be
  // reconstructed afterwards.
  const done = db
    .prepare('SELECT COUNT(*) AS n FROM match_live_maps WHERE match_id = ?')
    .get(id) as { n: number };
  db.prepare(
    `INSERT INTO match_live_events (match_id, seq, kind, actor, target, value, map_ordinal, half, t_ms, flow, prog, cause)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (match_id, seq) DO UPDATE SET
       kind = excluded.kind, actor = excluded.actor,
       target = excluded.target, value = excluded.value`,
    // map_ordinal, half and t_ms are deliberately NOT updated on conflict. A
    // duplicate datagram can arrive after the map it belongs to has ended,
    // and re-stamping would silently move an old event onto the current map
    // or overwrite its timing with whatever the duplicate happened to carry.
    // The first write is the one that saw the right map and timing.
    // flow, prog and cause (data feeds) are NULL from an older plugin.
  ).run(id, ev.seq, ev.event, ev.actor, ev.target, ev.value, done.n, ev.half, ev.tMs, ev.flow ?? null, ev.prog ?? null, ev.cause ?? null);
  touch(db, id);
}

/** Store one chat message. Mirrors recordLiveEvent, including the deliberate
 *  choice NOT to re-stamp map_ordinal, half or t_ms on conflict: a duplicate
 *  datagram can arrive after the map it belongs to has ended, and re-stamping
 *  would move an old message onto the current map. The first write is the one
 *  that saw the right map. */
export function recordChat(
  db: DB, token: string,
  ev: Extract<LogEvent, { kind: 'chat' }>,
): void {
  const id = liveMatchIdOf(db, token);
  if (id === null) return;
  const ordinal = currentOrdinal(db, id);
  db.prepare(
    `INSERT INTO match_chat (match_id, seq, map_ordinal, half, t_ms, steamid, team, message)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (match_id, seq) DO UPDATE SET
       steamid = excluded.steamid, team = excluded.team, message = excluded.message`,
  ).run(id, ev.seq, ordinal, ev.half, ev.tMs, ev.steamid, ev.team, ev.message);
  touch(db, id);
}

export interface RoundRow {
  ordinal: number;
  half: number;
  survTeam: 'a' | 'b';
  /** The survivor score for this half. The column is NOT NULL DEFAULT 0, so
   *  this is 0 both for "they scored nothing" and for "ROUND_END never
   *  arrived". `endedAt` is what tells those two apart. */
  score: number;
  /** When ROUND_END closed this half, or null if it never did. Exposed
   *  alongside score precisely so a consumer can refuse to render a score that
   *  is really just the column default: this codebase does not fabricate
   *  zeros, and the plugin's retries-exhausted path deliberately emits a
   *  score of 0 as well. */
  endedAt: string | null;
  reliable: boolean;
}

/** Which map this round belongs to: however many have already finished.
 *  Same derivation recordLiveEvent uses for map_ordinal, and for the same
 *  reason: nothing on the wire carries it. */
export function currentOrdinal(db: DB, matchId: number): number {
  const done = db
    .prepare('SELECT COUNT(*) AS n FROM match_live_maps WHERE match_id = ?')
    .get(matchId) as { n: number };
  return done.n;
}

/** ROUND_START with no side at all.
 *
 *  The plugin omits `surv` when its orientation mapping has not settled, which
 *  is honest but leaves a NOT NULL column to fill. 'a' is written as a
 *  PLACEHOLDER and the row is marked reliable = 0 in the same statement, so
 *  nothing downstream can mistake it for an observation. The reliable flag is
 *  reported to consumers, and it is the consumer's responsibility to refuse to
 *  display an unreliable round. ROUND_END promotes the row back to reliable = 1
 *  when it supplies the authoritative side.
 *
 *  Writing the row at all, rather than skipping it, is what preserves
 *  started_at: every event's t_ms is measured from the round going live, and
 *  without this row that origin is lost for good. */
const PLACEHOLDER_SIDE = 'a';

export function recordRoundStart(
  db: DB, token: string,
  ev: Extract<LogEvent, { kind: 'round_start' }>,
): void {
  const id = liveMatchIdOf(db, token);
  if (id === null) return;
  db.prepare(
    `INSERT INTO match_rounds (match_id, ordinal, half, surv_team, reliable, started_at, demo_tick, demo_hz)
     VALUES (?, ?, ?, ?, ?, datetime('now'), ?, ?)
     ON CONFLICT (match_id, ordinal, half) DO UPDATE SET
       demo_tick = COALESCE(excluded.demo_tick, match_rounds.demo_tick),
       demo_hz = COALESCE(excluded.demo_hz, match_rounds.demo_hz),
       -- A new go-live restarts t_ms, so pauses measured on the old clock
       -- no longer sit where they did. ROUND_END brings this half's own.
       demo_shifts = CASE WHEN excluded.demo_tick IS NULL THEN match_rounds.demo_shifts ELSE NULL END`,
    // Nothing else is updated: a duplicated ROUND_START must not reset the
    // started_at that t_ms values are already measured against. The demo
    // tick is the exception because a half that goes live again (an admin
    // restart) restarts t_ms and the replay with it, so the newest go-live
    // is the one the replay's clock counts from.
  ).run(id, currentOrdinal(db, id), ev.half, ev.surv ?? PLACEHOLDER_SIDE, ev.surv === null ? 0 : 1,
    ev.demo?.tick ?? null, ev.demo?.hz ?? null);
  // ev.map, not a bare touch: ROUND_START names the map and arrives at the top
  // of every round, which makes it the wire's own answer to "what is being
  // played right now".
  //
  // MATCH_START fires exactly once per match, so current_map used to freeze on
  // map 1 and /live claimed you were still on the opening map three maps later.
  // That was patched in server.ts by reading the name off the newest demo FILE
  // on disk, which is current only on a box the web app shares a filesystem
  // with: Chicago's demos arrive over FTP and the puller only takes a file once
  // it has stopped growing, so the label could only ever name a map that had
  // already FINISHED. Watched live on 2026-09-21, match 96 read
  // l4d_vs_airport01_greenhouse while the match was on airport03.
  //
  // No file, no readdir, no per-box difference, and right on all four servers
  // within a round of the map loading.
  touch(db, id, ev.map);
}

/** Which map a ROUND_END belongs to.
 *
 *  Prefer the map name the line carries: both this and recordMapResult derive
 *  an ordinal from COUNT(match_live_maps) at write time, and the plugin emits
 *  the half-2 ROUND_END immediately before FinalizeMap's MAP_RESULT. Those two
 *  datagrams reordering in flight would otherwise file the round under the
 *  NEXT map. Resolving by name is immune to that, and is the same lookup
 *  recordMapResult already does.
 *
 *  Falls back to the count when the name is absent (older plugin) or unknown
 *  (the map row has not been written yet, which is the normal case for a
 *  half-1 round). */
export function ordinalForRoundEnd(db: DB, matchId: number, map: string | null): number {
  if (map !== null) {
    const row = db
      .prepare('SELECT ordinal FROM match_live_maps WHERE match_id = ? AND map = ?')
      .get(matchId, map) as { ordinal: number } | undefined;
    if (row) return row.ordinal;
  }
  return currentOrdinal(db, matchId);
}

export function recordRoundEnd(
  db: DB, token: string,
  ev: Extract<LogEvent, { kind: 'round_end' }>,
): void {
  const id = liveMatchIdOf(db, token);
  if (id === null) return;
  const ordinal = ordinalForRoundEnd(db, id, ev.map);
  const existing = db.prepare(
    'SELECT surv_team, reliable FROM match_rounds WHERE match_id = ? AND ordinal = ? AND half = ?',
  ).get(id, ordinal, ev.half) as { surv_team: string; reliable: number } | undefined;
  // reliable = 0 on the existing row means ROUND_START never knew the side and
  // wrote a placeholder, so there is nothing to disagree with. Only a side
  // that was actually observed and then moved is worth logging.
  if (existing && existing.reliable === 1 && existing.surv_team !== ev.surv) {
    // Not an error. The orientation mapping is provisional early in a round,
    // which is why pug-match reconciles it at all. Logged so a systematic
    // disagreement is visible rather than silently absorbed.
    console.warn(
      `[rounds] match ${id} map ${ordinal} half ${ev.half}: side moved ${existing.surv_team} -> ${ev.surv}`,
    );
  }
  // A negative score is the plugin saying "side known, score unknown": every
  // read of the engine's round score failed. Stored unreliable with a zero
  // rather than as a zero that looks like a result (matches 16 and 17 on
  // 2026-09-13 showed 0 to 0 for a map that was played).
  const known = ev.score >= 0;
  db.prepare(
    `INSERT INTO match_rounds (match_id, ordinal, half, surv_team, score, reliable, ended_at, survivors_alive, demo_tick, demo_hz, demo_shifts)
     VALUES (?, ?, ?, ?, ?, ?, datetime('now'), ?, ?, ?, ?)
     ON CONFLICT (match_id, ordinal, half) DO UPDATE SET
       surv_team = excluded.surv_team,
       score = excluded.score,
       -- Promotes a round whose START had no side: this line carries the
       -- authoritative one, so the placeholder is now replaced by an
       -- observation and the row is trustworthy again. Unless the score
       -- itself is unknown, in which case the row stays unreliable.
       reliable = excluded.reliable,
       ended_at = excluded.ended_at,
       -- COALESCE, not a plain overwrite: a duplicate ROUND_END that carries
       -- no reading must not erase one already observed. Every other column
       -- here is authoritative on every line, but this one is the single
       -- field an older plugin can omit, so absence has to lose to presence
       -- rather than win by arriving second.
       survivors_alive = COALESCE(excluded.survivors_alive, match_rounds.survivors_alive),
       -- Repeated from ROUND_START so a lost start datagram does not lose the
       -- round's demo sync. Same COALESCE rule: an older plugin omits it.
       demo_tick = COALESCE(excluded.demo_tick, match_rounds.demo_tick),
       demo_hz = COALESCE(excluded.demo_hz, match_rounds.demo_hz),
       -- The plugin lists the half's pauses on the same line as the sync, so
       -- a line WITH a sync is authoritative about them (none is NULL), and
       -- a line without one (an older plugin) leaves them alone.
       demo_shifts = CASE WHEN excluded.demo_tick IS NULL THEN match_rounds.demo_shifts ELSE excluded.demo_shifts END`,
  ).run(id, ordinal, ev.half, ev.surv, known ? ev.score : 0, known ? 1 : 0, ev.alive,
    ev.demo?.tick ?? null, ev.demo?.hz ?? null,
    ev.demo?.shifts && ev.demo.shifts.length > 0 ? JSON.stringify(ev.demo.shifts) : null);
  touch(db, id);
}

export type AltRoundEvent = Extract<LogEvent, { kind: 'alt_round' }>;

/** ALT_ROUND over UDP (shadow scoring). Filed under the map the line names,
 *  as ROUND_END is; the completion dump writes the same rows authoritatively
 *  through upsertAltRound directly, since a completed match is no longer live. */
export function recordAltRound(db: DB, token: string, ev: AltRoundEvent): void {
  const id = liveMatchIdOf(db, token);
  if (id === null) return;
  const { kind: _kind, token: _token, ...fields } = ev;
  upsertAltRound(db, id, ordinalForRoundEnd(db, id, ev.map), fields, 'udp');
}

export function roundsFor(db: DB, matchId: number): RoundRow[] {
  return (db.prepare(
    `SELECT ordinal, half, surv_team, score, ended_at, reliable FROM match_rounds
     WHERE match_id = ? ORDER BY ordinal, half`,
  ).all(matchId) as {
    ordinal: number; half: number; surv_team: 'a' | 'b';
    score: number; ended_at: string | null; reliable: number;
  }[])
    .map((r) => ({
      ordinal: r.ordinal, half: r.half, survTeam: r.surv_team,
      score: r.score, endedAt: r.ended_at, reliable: r.reliable === 1,
    }));
}

/** The ended first half of the map after the `mapsDone` finished ones. Only
 *  a reliable row (a known side and score) and only once it is older than
 *  DEFAULT_DELAY_MS: /api/live is public, so it must not tell anyone a result
 *  the delayed live viewer has not shown yet. */
function halfTimeFor(db: DB, matchId: number, mapsDone: number, now: number): LiveMatch['halfTime'] {
  const row = db.prepare(
    `SELECT surv_team, score, ended_at FROM match_rounds
     WHERE match_id = ? AND ordinal = ? AND half = 1 AND reliable = 1 AND ended_at IS NOT NULL`,
  ).get(matchId, mapsDone) as { surv_team: 'a' | 'b'; score: number; ended_at: string } | undefined;
  if (!row || sqliteToMs(row.ended_at) > now - DEFAULT_DELAY_MS) return null;
  return { ordinal: mapsDone, survTeam: row.surv_team, score: row.score };
}

export function recordMapResult(db: DB, token: string, map: string, a: number, b: number): void {
  const id = liveMatchIdOf(db, token);
  if (id === null) return;
  db.transaction(() => {
    // Freeze the cumulative totals as they stand now. The plugin flushes the
    // core counters and the full skill set just before MAP_RESULT
    // (FinalizeMap, pug-match 0.3.39), so the snapshot is current. An older
    // plugin flushed only the skill set, and up to one LIVESTAT interval (10s)
    // of commons, SI damage and the rest landed in the next map's bucket. The
    // authoritative per-player totals still come from the dump either way.
    const existing = db
      .prepare('SELECT ordinal FROM match_live_maps WHERE match_id = ? AND map = ?')
      .get(id, map) as { ordinal: number } | undefined;
    const ordinal = existing?.ordinal
      ?? (db.prepare('SELECT COUNT(*) AS n FROM match_live_maps WHERE match_id = ?')
        .get(id) as { n: number }).n;
    db.prepare(
      `INSERT INTO match_live_maps (match_id, map, ordinal, team_a_score, team_b_score)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (match_id, map) DO UPDATE SET
         team_a_score = excluded.team_a_score, team_b_score = excluded.team_b_score`,
    ).run(id, map, ordinal, a, b);

    const snap = db.prepare(
      `INSERT INTO match_live_map_stats (match_id, ordinal, player_id, stats_json)
       VALUES (?, ?, ?, ?)
       ON CONFLICT (match_id, ordinal, player_id) DO UPDATE SET stats_json = excluded.stats_json`,
    );
    const cur = db
      .prepare('SELECT player_id, stats_json FROM match_live_players WHERE match_id = ?')
      .all(id) as { player_id: string; stats_json: string }[];
    for (const r of cur) snap.run(id, ordinal, r.player_id, r.stats_json);

    touch(db, id);
  })();
}

/** Per-map values from two consecutive end-of-map snapshots.
 *
 *  Counters are differenced and floored at zero: a counter should never run
 *  backwards, and a missing snapshot would otherwise put a nonsense negative
 *  on the page instead of a visible absence.
 *
 *  LEVELS are carried through as-is rather than differenced. Health is a level:
 *  "how much HP did you have when that map ended" is the meaningful number,
 *  and subtracting one map's ending health from the previous map's is noise.
 *  The value is as of the last LIVESTAT before the map ended, so it can be up
 *  to one 10s interval stale. */
const LEVEL_KEYS = new Set(['hp', 'hp_temp', 'hp_perm']);

function diffStats(
  cur: Record<string, number>, prev: Record<string, number>,
): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(cur)) {
    if (LEVEL_KEYS.has(k)) { out[k] = v; continue; }
    const d = v - (prev[k] ?? 0);
    out[k] = d > 0 ? d : 0;
  }
  return out;
}

/** A match with no heartbeat for this long is presumed dead: the plugin was
 *  reloaded, srcds restarted, or the box fell over. Generous on purpose. The
 *  plugin heartbeats every 30s even through ready-up and map transitions, so
 *  ten minutes of total silence is not a slow map change, it is a match that
 *  no longer exists on the server side. */
export const ORPHAN_AFTER_MS = 600_000;

/**
 * Abort matches the game server has clearly forgotten.
 *
 * Without this a match sits 'live' forever: it shows on the live page as
 * permanently "no signal", and worse, its server row stays reserved so
 * claimIdle can never hand that server to another match. Both happened
 * repeatedly while iterating on the plugin, since every reload drops the
 * plugin's match state while the database still believes a match is running.
 *
 * Only touches matches that have actually gone quiet: one with no heartbeat
 * row at all is left alone, because it may have been adopted seconds ago and
 * not yet reported in.
 */
export function reapOrphanedMatches(
  db: DB,
  releaser: ServerReleaser,
  olderThanMs = ORPHAN_AFTER_MS,
): number[] {
  const cutoff = new Date(Date.now() - olderThanMs).toISOString().replace('T', ' ').slice(0, 19);
  const rows = db
    .prepare(
      `SELECT m.id, m.server_id, m.booking_id FROM matches m
       JOIN match_live l ON l.match_id = m.id
       WHERE m.state = 'live' AND l.last_seen < ?
         -- A booking in crash recovery (plan 5) owns its game's fate: restored, or aborted as server_lost by its give-up.
         AND NOT EXISTS (SELECT 1 FROM bookings b WHERE b.id = m.booking_id AND b.recovering_at IS NOT NULL AND b.ending_at IS NULL)`,
    )
    .all(cutoff) as { id: number; server_id: number | null; booking_id: number | null }[];

  for (const r of rows) {
    db.prepare("UPDATE matches SET state = 'aborted', abort_cause = 'server_lost', ended_at = datetime('now') WHERE id = ?")
      .run(r.id);
    // Through the releaser, not a raw status write: a reaped match is exactly
    // the one whose sv_password nobody is left to clear by hand. Not when the
    // box has since moved on to a newer match (configuring or live): the box
    // is that match's now, and releasing it would end a running PUG.
    const movedOn = r.server_id !== null && db.prepare(
      "SELECT 1 FROM matches WHERE server_id = ? AND id > ? AND state IN ('configuring', 'live') LIMIT 1",
    ).get(r.server_id, r.id) !== undefined;
    if (r.server_id !== null && !movedOn) releaser.release(r.server_id);
    // archiveAborted, not clearLive: a reaped match never gets a dump either,
    // so the live scratch is the only record it will ever have.
    archiveAborted(db, r.id);
    publishAdminEvent({ kind: 'problem', matchId: r.id, text: `Match #${r.id} aborted: the game server stopped reporting it.` });
    // Nobody on it did anything wrong: the whole roster goes back in front.
    // Not for a game inside a booking (scrim or tournament): its players are
    // still on the booking, which (or the series) decides what comes next,
    // and a PUG lobby popping on them mid-series would pull them off it.
    noteMatchAborted(db, { matchId: r.id, cause: 'server_lost', requeue: r.booking_id === null });
    console.warn(`[liveView] reaped orphaned match ${r.id}: no heartbeat for ${olderThanMs}ms`);
  }
  return rows.map((r) => r.id);
}


/** Per-map per-player stats for any match, live or finished, as
 *  {ordinal: {steamid: stats}}. Shared by the live page and the match page so
 *  a map's numbers are computed one way only. */
export function mapStatsFor(db: DB, matchId: number): Map<number, Record<string, Record<string, number>>> {
  const rows = db
    .prepare(
      `SELECT ordinal, player_id, stats_json FROM match_live_map_stats
       WHERE match_id = ? ORDER BY ordinal`,
    )
    .all(matchId) as { ordinal: number; player_id: string; stats_json: string }[];

  const snaps = new Map<number, Map<string, Record<string, number>>>();
  for (const r of rows) {
    if (!snaps.has(r.ordinal)) snaps.set(r.ordinal, new Map());
    try {
      snaps.get(r.ordinal)!.set(r.player_id, JSON.parse(r.stats_json));
    } catch { /* a corrupt row must not break the page */ }
  }

  const out = new Map<number, Record<string, Record<string, number>>>();
  for (const [ordinal, cur] of snaps) {
    const prev = snaps.get(ordinal - 1) ?? new Map();
    const stats: Record<string, Record<string, number>> = {};
    for (const [pid, s2] of cur) stats[pid] = diffStats(s2, prev.get(pid) ?? {});
    out.set(ordinal, stats);
  }
  return out;
}

/** The event feed for any match, newest first. */
export function eventsFor(db: DB, matchId: number, limit = LIVE_EVENT_LIMIT): {
  seq: number; kind: string; mapOrdinal: number; half: number; tMs: number;
  actor: string; target: string | null; value: number;
}[] {
  return (db
    .prepare(
      `SELECT seq, kind, actor, target, value, map_ordinal, half, t_ms FROM match_live_events
       WHERE match_id = ? ORDER BY seq DESC LIMIT ?`,
    )
    .all(matchId, limit) as {
      seq: number; kind: string; actor: string; target: string | null;
      value: number; map_ordinal: number; half: number; t_ms: number;
    }[]).map((e) => ({
      seq: e.seq, kind: e.kind, mapOrdinal: e.map_ordinal, half: e.half, tMs: e.t_ms,
      actor: e.actor, target: e.target, value: e.value,
    }));
}

/** Everything currently being played. Public payload, served to anonymous
 *  viewers: no steamid is secret (they are visible to anyone in the server
 *  anyway), and the per-player stats are public-visibility only, enforced at
 *  write time by recordLiveStat rather than filtered here.
 *
 *  The match token is deliberately not in this payload, and neither is
 *  anything it can be recovered from. It seeds the server password in
 *  orchestrator.ts, so publishing it here would hand anyone reading the live
 *  page a way into a private ranked match. The replay viewer addresses a live
 *  match by id throughout: /api/replays/live/match/:id answers with an
 *  (ordinal, half) pair rather than a filename, because a ranked filename is
 *  `pug_<token>_<ordinal>_<half>.rpl` and would carry the token as surely as
 *  a token field would, and /api/replays/match/:id/:ordinal/:half resolves
 *  that pair to a file server-side. The token bytes in the replay header are
 *  zeroed on the way out by routes/replays.ts, so the file contents do not
 *  leak it either.
 *
 *  Only `visibility = 'public'` matches are queried: this is the public live
 *  page, so a scrim never appears on it even by campaign and score alone. */
/** `showDiscordNames` defaults to false: /api/live has no session at all, and
 *  the only safe default for an anonymous, unauthenticated payload is to
 *  leave a player's linked Discord name out of it. The route decides when to
 *  pass true, after checking the viewer is a signed-in player in good
 *  standing (see routes/guards.ts makeOptionalViewer / standing.ts
 *  inGoodStanding); this function never re-derives that itself. `form` is
 *  the same: the route decides whether the win line carries team form
 *  (src/winForm.ts formOption), and `live` whether it carries points during
 *  a half (src/winLive/liveState.ts winLiveOption). */
export function getLiveMatches(db: DB, showDiscordNames = false, form?: FormParams, live = false): LiveMatch[] {
  const matches = db
    .prepare(
      `SELECT m.id, m.kind, m.campaign, m.server_id AS serverId, l.current_map AS currentMap, l.last_seen AS lastSeen,
              m.scoring_rule AS scoringRule
       FROM matches m
       LEFT JOIN match_live l ON l.match_id = m.id
       WHERE m.state = 'live' AND m.visibility = 'public'
       ORDER BY m.id DESC`,
    )
    .all() as { id: number; kind: string; campaign: string; serverId: number | null; currentMap: string | null; lastSeen: string | null; scoringRule: string }[];
  if (matches.length === 0) return [];

  const playersOf = db.prepare(
    `SELECT mp.player_id AS steamid, p.name, p.discord_name AS discordName, mp.team
     FROM match_players mp JOIN players p ON p.steamid = mp.player_id
     WHERE mp.match_id = ? ORDER BY mp.player_id`,
  );
  const statsOf = db.prepare(
    'SELECT player_id, stats_json FROM match_live_players WHERE match_id = ?',
  );
  const eventsOf = db.prepare(
    `SELECT seq, kind, actor, target, value, map_ordinal, half, t_ms FROM match_live_events
     WHERE match_id = ? ORDER BY seq DESC LIMIT ?`,
  );
  const demosOf = db.prepare(
    'SELECT ordinal, map, bytes FROM match_demos WHERE match_id = ? ORDER BY ordinal',
  );
  const mapsOf = db.prepare(
    `SELECT ordinal, map, team_a_score AS teamAScore, team_b_score AS teamBScore
     FROM match_live_maps WHERE match_id = ? ORDER BY ordinal`,
  );

  const now = Date.now();
  return matches.map((m) => {
    const ps = playersOf.all(m.id) as { steamid: string; name: string; discordName: string | null; team: 'a' | 'b' }[];
    const rawMaps = mapsOf.all(m.id) as Omit<LiveMap, 'stats'>[];
    const byMap = mapStatsFor(db, m.id);
    const maps: LiveMap[] = rawMaps.map((mp) => ({ ...mp, stats: byMap.get(mp.ordinal) ?? {} }));
    const statRows = statsOf.all(m.id) as { player_id: string; stats_json: string }[];
    const statsBy = new Map<string, Record<string, number>>();
    for (const r of statRows) {
      try {
        statsBy.set(r.player_id, JSON.parse(r.stats_json));
      } catch {
        // A corrupt scratch row must not take down the whole live page.
      }
    }
    const nameOf = (id: string) => ps.find((p) => p.steamid === id)?.name ?? id;
    const named = (p: { steamid: string; name: string; discordName: string | null }): LivePlayer => ({
      steamid: p.steamid, name: p.name,
      discordName: showDiscordNames && p.discordName && !sameName(p.name, p.discordName) ? p.discordName : null,
      stats: statsBy.get(p.steamid) ?? {},
    });
    return {
      id: m.id,
      kind: m.kind,
      campaign: m.campaign,
      spectate: spectateFor(db, m.serverId),
      phase: phaseFor(db, m.id),
      currentMap: m.currentMap ?? null,
      teamA: ps.filter((p) => p.team === 'a').map(named),
      teamB: ps.filter((p) => p.team === 'b').map(named),
      maps,
      teamAScore: maps.reduce((t, x) => t + x.teamAScore, 0),
      teamBScore: maps.reduce((t, x) => t + x.teamBScore, 0),
      winLine: safeWinLine(db, m.id, m.campaign, form, live),
      halfTime: halfTimeFor(db, m.id, maps.length, now),
      healthRun: m.scoringRule === 'hr2',
      demos: demosOf.all(m.id) as LiveDemo[],
      events: (eventsOf.all(m.id, LIVE_EVENT_LIMIT) as {
        seq: number; kind: string; actor: string; target: string | null;
        value: number; map_ordinal: number; half: number; t_ms: number;
      }[]).map((e) => ({
        seq: e.seq,
        kind: e.kind,
        mapOrdinal: e.map_ordinal,
        half: e.half,
        tMs: e.t_ms,
        // Names resolved from the roster we already loaded, so the feed never
        // shows a bare steamid for someone in the match.
        actor: { steamid: e.actor, name: nameOf(e.actor) },
        target: e.target ? { steamid: e.target, name: nameOf(e.target) } : null,
        value: e.value,
      })),
      lastSeen: m.lastSeen,
      // No heartbeat yet is NOT stale: a match adopted seconds ago has simply
      // not had one. It goes stale only once a heartbeat has been seen and
      // then stopped.
      stale: m.lastSeen !== null && now - Date.parse(`${m.lastSeen.replace(' ', 'T')}Z`) > STALE_AFTER_MS,
    };
  });
}
