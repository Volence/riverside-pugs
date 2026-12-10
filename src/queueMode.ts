/**
 * The two queues (docs/superpowers/specs/2026-12-08-unranked-queue-design.md):
 * ranked makes PUGs (kind 'pug'), Unranked makes kind 'unranked' matches that
 * never touch rating or any ranked figure. Both are origin 'queue'.
 */
import type { DB } from './db.js';
import { getSetting, settingNumber } from './settings.js';

export type QueueMode = 'ranked' | 'unranked';
export const QUEUE_MODES: readonly QueueMode[] = ['ranked', 'unranked'];
/** Where a player joined a queue from. */
export type JoinSource = 'site' | 'discord';

export function isQueueMode(x: unknown): x is QueueMode {
  return x === 'ranked' || x === 'unranked';
}

/** The queue a join or leave is for: `{ mode }` in the body, ranked when
 *  absent (the body a ranked-only page has always sent: none). Null for
 *  anything else, which the route refuses with a 400 (BAD_MODE). */
export function bodyQueueMode(body: unknown): QueueMode | null {
  const mode = (body ?? {}) as { mode?: unknown };
  if (mode.mode === undefined) return 'ranked';
  return isQueueMode(mode.mode) ? mode.mode : null;
}

export const BAD_MODE = 'mode must be ranked or unranked';

/** The match kind a queue's pop creates. */
export function matchKindOf(mode: QueueMode): 'pug' | 'unranked' {
  return mode === 'ranked' ? 'pug' : 'unranked';
}

/** The queue a match kind comes from: null for a kind no queue makes. */
export function queueModeOfKind(kind: string | null | undefined): QueueMode | null {
  if (kind === 'pug') return 'ranked';
  if (kind === 'unranked') return 'unranked';
  return null;
}

/** The queue a match came from by its kind: null when there is no such match
 *  or its kind is not a queue kind. Origin is not checked: an in-game !load
 *  PUG still belongs with ranked. */
export function queueModeOfMatch(db: DB, matchId: number | null): QueueMode | null {
  if (matchId === null) return null;
  const row = db.prepare('SELECT kind FROM matches WHERE id = ?').get(matchId) as { kind: string } | undefined;
  return queueModeOfKind(row?.kind);
}

/** The staff switch for the whole Unranked queue. */
export function unrankedQueueEnabled(db: DB): boolean {
  return getSetting(db, 'unranked_queue_enabled') === '1';
}

/** Ranked queue size (of 8) at which everyone in both queues leaves Unranked. */
export function rankedGuardAt(db: DB): number {
  return settingNumber(db, 'unranked_ranked_guard', 6, { min: 1, max: 8, integer: true });
}
