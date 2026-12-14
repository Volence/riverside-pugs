import type { DB } from './db.js';

/** A staff block from the ranked queue (the same lengths as a ban).
 *  expiresAt null is permanent (until staff lifts it). A blocked player can
 *  still join Saferoom Nights and the Unranked queue. */
export interface RankedBlock {
  id: number;
  playerId: string;
  reason: string;
  createdBy: string;
  createdByName: string | null;
  createdAt: string;
  expiresAt: string | null;
}

export function activeRankedBlock(db: DB, steamid: string, now = new Date()): RankedBlock | null {
  const r = db.prepare(
    `SELECT b.*, p.name AS created_by_name FROM ranked_blocks b LEFT JOIN players p ON p.steamid = b.created_by
     WHERE b.player_id = ? AND b.lifted_at IS NULL AND (b.expires_at IS NULL OR b.expires_at > ?)
     ORDER BY b.id DESC LIMIT 1`,
  ).get(steamid, now.toISOString()) as {
    id: number; player_id: string; reason: string; created_by: string; created_by_name: string | null;
    created_at: string; expires_at: string | null;
  } | undefined;
  return r ? {
    id: r.id, playerId: r.player_id, reason: r.reason, createdBy: r.created_by, createdByName: r.created_by_name,
    createdAt: r.created_at, expiresAt: r.expires_at,
  } : null;
}

/** Lowercase reason fragment matching Matchmaker's join error phrasing, so it
 *  reads cleanly on its own ("Could not join: ...") and inside partnerBlock
 *  ("your duo partner X cannot queue: ..."). Reason is staff-only and never
 *  included here. */
export function rankedBlockMessage(b: RankedBlock): string {
  const when = b.expiresAt
    ? ` until ${b.expiresAt.slice(0, 16).replace('T', ' ')} UTC`
    : '';
  return `restricted from the ranked queue${when} (Saferoom Nights and unranked games are still open)`;
}

/** Block a player from the ranked queue. Taking them out of an active ranked
 *  queue or pop is the matchmaker's job (Matchmaker.rankedBlocked), so the
 *  live pages hear of it. */
export function blockFromRanked(
  db: DB, steamid: string, by: string, reason: string, minutes: number | null, now = new Date(),
): number {
  const at = now.toISOString();
  const expires = minutes ? new Date(now.getTime() + minutes * 60 * 1000).toISOString() : null;
  return Number(db.prepare(
    'INSERT INTO ranked_blocks (player_id, reason, created_by, created_at, expires_at) VALUES (?, ?, ?, ?, ?)',
  ).run(steamid, reason, by, at, expires).lastInsertRowid);
}

/** Lift every open ranked block on a player. False when there was none. */
export function liftRankedBlock(db: DB, steamid: string, by: string, now = new Date()): boolean {
  const at = now.toISOString();
  return db.prepare(
    'UPDATE ranked_blocks SET lifted_at = ?, lifted_by = ? WHERE player_id = ? AND lifted_at IS NULL AND (expires_at IS NULL OR expires_at > ?)',
  ).run(at, by, steamid, at).changes > 0;
}
