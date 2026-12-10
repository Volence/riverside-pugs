import type { DB } from './db.js';
import { getSetting } from './settings.js';
import { publishAdminEvent } from './adminFeed.js';
import { queueModeOfMatch, type QueueMode } from './queueMode.js';

export type PenaltyKind = 'ready_fail' | 'no_show';

const DEFAULT_LADDER = [5, 15, 60, 1440];
/** Never connecting to a match costs seven other people a whole evening's
 *  slot, where a missed ready check costs them a minute, so it has its own,
 *  much steeper ladder (owner, 2026-09-29). */
const DEFAULT_NOSHOW_LADDER = [60, 180, 1440];

function enabled(db: DB): boolean {
  return getSetting(db, 'penalties_enabled') !== '0';
}

function windowDays(db: DB): number {
  const n = Number(getSetting(db, 'penalty_window_days'));
  return Number.isFinite(n) && n > 0 ? n : 7;
}

/** One kind's ladder for one queue. Unranked has its own settings
 *  (unranked_ + the ranked key, seeded from the ranked value), with the same
 *  defaults when a row cannot be read. */
function ladder(db: DB, kind: PenaltyKind, queue: QueueMode = 'ranked'): number[] {
  const [base, fallback] = kind === 'no_show'
    ? ['noshow_penalty_minutes', DEFAULT_NOSHOW_LADDER]
    : ['penalty_minutes', DEFAULT_LADDER];
  const key = queue === 'unranked' ? `unranked_${base}` : base;
  try {
    const v = JSON.parse(getSetting(db, key) ?? '');
    if (Array.isArray(v) && v.length && v.every((x) => Number.isInteger(x) && x > 0)) return v;
  } catch { /* fall through to the default */ }
  return fallback;
}

/** Note an offense, on the one record both queues share. No-op when
 *  penalties are switched off. `queue` is the queue it came from; left out,
 *  it is the match's (a no-show), and ranked when there is no match to ask. */
export function recordPenalty(
  db: DB, steamid: string, kind: PenaltyKind, matchId: number | null, now = new Date(), queue?: QueueMode,
): void {
  if (!enabled(db)) return;
  const q = queue ?? queueModeOfMatch(db, matchId) ?? 'ranked';
  db.prepare('INSERT INTO penalties (player_id, kind, match_id, created_at, queue) VALUES (?, ?, ?, ?, ?)')
    .run(steamid, kind, matchId, now.toISOString(), q);
  publishAdminEvent({ kind: 'penalty', steamid, penalty: kind, matchId, ...(q === 'unranked' ? { queue: q } : {}) });
}

/** Uncleared no-shows since `since`, whether penalties are on or not: the
 *  draft desk shows them as PUG reliability (drafts plan D1 Ruling 8). */
export function noShowsSince(db: DB, steamid: string, since: Date): number {
  return (db.prepare(
    "SELECT COUNT(*) AS n FROM penalties WHERE player_id = ? AND kind = 'no_show' AND cleared_at IS NULL AND created_at >= ?",
  ).get(steamid, since.toISOString()) as { n: number }).n;
}

export interface ActiveTimeout {
  until: Date;
  /** Offenses of `kind` in the window, the count that picked the rung. */
  offenses: number;
  /** Which ladder the timeout came from. */
  kind: PenaltyKind;
  /** The queue of the offense whose end is being served. */
  queue: QueueMode;
}

/**
 * One kind's timeout, or null when it is not running at `now`.
 *
 * Both queues' offenses of the kind count together, oldest first. Each one
 * ends at its own time plus its own queue's ladder at its place in that
 * count, and the timeout is the latest of those ends: the newest offense's
 * queue picks the ladder and the shared count the rung, and a later offense
 * on a shorter ladder never cuts short an end already running (spec
 * 2026-12-08, Penalties). For one queue on a ladder that never goes down,
 * the latest end is the newest offense's, as it always was.
 */
function ladderTimeout(db: DB, steamid: string, kind: PenaltyKind, now: Date): ActiveTimeout | null {
  const since = new Date(now.getTime() - windowDays(db) * 24 * 60 * 60 * 1000).toISOString();
  const rows = db.prepare(
    `SELECT created_at, queue FROM penalties
     WHERE player_id = ? AND kind = ? AND cleared_at IS NULL AND created_at >= ? AND created_at <= ?
     ORDER BY created_at, id`,
  ).all(steamid, kind, since, now.toISOString()) as { created_at: string; queue: QueueMode }[];
  if (rows.length === 0) return null;
  const steps = { ranked: ladder(db, kind, 'ranked'), unranked: ladder(db, kind, 'unranked') };
  let until = -Infinity;
  let queue: QueueMode = 'ranked';
  for (const [i, r] of rows.entries()) {
    const ls = steps[r.queue];
    const end = Date.parse(r.created_at) + ls[Math.min(i + 1, ls.length) - 1] * 60_000;
    // A tie goes to the newer offense, whose queue picked the ladder.
    if (end >= until) { until = end; queue = r.queue; }
  }
  return until > now.getTime() ? { until: new Date(until), offenses: rows.length, kind, queue } : null;
}

/**
 * The queue timeout a player is serving right now, or null.
 *
 * Two ladders, each counted over its own kind only: missed ready checks climb
 * penalty_minutes and no-shows climb noshow_penalty_minutes, so a player's
 * first no-show costs the no-show rung one however many ready checks they
 * missed, and the other way about. The window is shared. Each ladder is timed
 * from its own offenses (ladderTimeout), so an old one cannot keep someone
 * out, and the player serves whichever of the two ends later. Both queues
 * share the record: a timeout from either blocks both (owner, 2026-12-08),
 * and an Unranked offense climbs the unranked_ copy of its ladder.
 */
export function activeTimeout(db: DB, steamid: string, now = new Date()): ActiveTimeout | null {
  if (!enabled(db)) return null;
  const a = ladderTimeout(db, steamid, 'ready_fail', now);
  const b = ladderTimeout(db, steamid, 'no_show', now);
  if (!a || !b) return a ?? b;
  return b.until > a.until ? b : a;
}

/** What a timeout is for, in words, for the surfaces that tell the player. */
export function timeoutCause(kind: PenaltyKind): string {
  return kind === 'no_show' ? 'not connecting to a match' : 'missed ready checks';
}

export function clearPenalties(db: DB, steamid: string, by: string, now = new Date()): number {
  return db.prepare('UPDATE penalties SET cleared_by = ?, cleared_at = ? WHERE player_id = ? AND cleared_at IS NULL')
    .run(by, now.toISOString(), steamid).changes;
}

/** Clear one offense, for the per-row button on the player file: the right
 *  answer to "that no-show was our server's fault" without also wiping the
 *  ready checks they really did miss. The player's id is part of the match so
 *  a stale page cannot clear somebody else's row. */
export function clearPenalty(db: DB, steamid: string, id: number, by: string, now = new Date()): boolean {
  return db.prepare('UPDATE penalties SET cleared_by = ?, cleared_at = ? WHERE id = ? AND player_id = ? AND cleared_at IS NULL')
    .run(by, now.toISOString(), id, steamid).changes > 0;
}

/**
 * Lift the queue timeout a player is serving: clear the open offenses, in the
 * window, of every ladder running right now, and nothing else. A ladder that
 * has already run out, and rows older than the window, do not keep anyone
 * out of the queue, so they stay on the record. The per-row Clear is for
 * taking back one offense; this is for "let them queue". Kinds are reported
 * ready checks first, the order the ladders are checked in.
 */
export function liftTimeout(db: DB, steamid: string, by: string, now = new Date()): { cleared: number; kinds: PenaltyKind[] } {
  if (!enabled(db)) return { cleared: 0, kinds: [] };
  const since = new Date(now.getTime() - windowDays(db) * 24 * 60 * 60 * 1000).toISOString();
  const clear = db.prepare(
    `UPDATE penalties SET cleared_by = ?, cleared_at = ?
     WHERE player_id = ? AND kind = ? AND cleared_at IS NULL AND created_at >= ? AND created_at <= ?`,
  );
  let cleared = 0;
  const kinds: PenaltyKind[] = [];
  for (const kind of ['ready_fail', 'no_show'] as const) {
    if (!ladderTimeout(db, steamid, kind, now)) continue;
    cleared += clear.run(by, now.toISOString(), steamid, kind, since, now.toISOString()).changes;
    kinds.push(kind);
  }
  return { cleared, kinds };
}

/** Clear the no-shows one match handed out, for an abort whose no-shows were
 *  not the players' doing. Returns who had one cleared. */
export function clearMatchNoShows(db: DB, matchId: number, by: string, now = new Date()): string[] {
  const rows = db.prepare(
    "SELECT id, player_id FROM penalties WHERE match_id = ? AND kind = 'no_show' AND cleared_at IS NULL",
  ).all(matchId) as { id: number; player_id: string }[];
  const clear = db.prepare('UPDATE penalties SET cleared_by = ?, cleared_at = ? WHERE id = ?');
  for (const r of rows) clear.run(by, now.toISOString(), r.id);
  return rows.map((r) => r.player_id);
}

/**
 * The queue timeout one recorded offense handed out when it was recorded:
 * its rung on its own queue's ladder for its kind, counted the way
 * ladderTimeout counts (both queues), over the window up to and including
 * it. Null for no such row. Cleared rows still answer, with `cleared` set, so
 * a record can say what was taken back.
 */
export function offenseTimeout(db: DB, penaltyId: number):
  { minutes: number; offense: number; windowDays: number; cleared: boolean } | null {
  const row = db.prepare('SELECT player_id, kind, created_at, cleared_at, queue FROM penalties WHERE id = ?').get(penaltyId) as
    { player_id: string; kind: PenaltyKind; created_at: string; cleared_at: string | null; queue: QueueMode } | undefined;
  if (!row) return null;
  const since = new Date(Date.parse(row.created_at) - windowDays(db) * 24 * 60 * 60 * 1000).toISOString();
  // Offenses cleared since are left out, as ladderTimeout leaves them out:
  // what this one costs now, which is what staff act on.
  const n = (db.prepare(
    `SELECT COUNT(*) AS n FROM penalties WHERE player_id = ? AND kind = ? AND created_at >= ? AND created_at <= ?
       AND (cleared_at IS NULL OR id = ?)`,
  ).get(row.player_id, row.kind, since, row.created_at, penaltyId) as { n: number }).n;
  const steps = ladder(db, row.kind, row.queue);
  return { minutes: steps[Math.min(n, steps.length) - 1], offense: n, windowDays: windowDays(db), cleared: row.cleared_at !== null };
}

export interface PenaltyRow {
  id: number;
  kind: PenaltyKind;
  matchId: number | null;
  createdAt: string;
  clearedBy: string | null;
  clearedAt: string | null;
  /** The queue the offense came from. */
  queue: QueueMode;
}

export function penaltyHistory(db: DB, steamid: string, limit = 50): PenaltyRow[] {
  return (db.prepare('SELECT * FROM penalties WHERE player_id = ? ORDER BY id DESC LIMIT ?').all(steamid, limit) as {
    id: number; kind: PenaltyKind; match_id: number | null; created_at: string; cleared_by: string | null; cleared_at: string | null;
    queue: QueueMode;
  }[]).map((r) => ({
    id: r.id, kind: r.kind, matchId: r.match_id, createdAt: r.created_at, clearedBy: r.cleared_by, clearedAt: r.cleared_at,
    queue: r.queue,
  }));
}

/** Offenses in the window, cleared or not excluded, for the admin player list. */
export function recentOffenses(db: DB, steamid: string, now = new Date()): number {
  const since = new Date(now.getTime() - windowDays(db) * 24 * 60 * 60 * 1000).toISOString();
  return (db.prepare('SELECT COUNT(*) AS n FROM penalties WHERE player_id = ? AND cleared_at IS NULL AND created_at >= ?')
    .get(steamid, since) as { n: number }).n;
}
