import type { DB } from '../db.js';
import { getSetting } from '../settings.js';
import type { QueueMode } from '../queueMode.js';

/**
 * The "queue is almost full" ping (a player's idea, owner-approved 2026-10-23).
 *
 * One alert message at a time. It is posted when the main PUG queue reaches
 * the threshold, kept up to date by editing it while the queue moves (an edit
 * never pings, so 6/8 -> 7/8 costs nobody a notification), and closed by an
 * edit saying why once it is no longer worth jumping in for: the queue popped,
 * or it fell well back. A closed alert is a record, not an invitation.
 *
 * Everything lives in discord_messages (kind 'alert', ref = the post time in
 * ms), so a web restart neither forgets the cooldown nor loses the open
 * message it still has to close:
 *   - state 'open': the alert still standing, at most one;
 *   - 'popped' / 'emptied' / 'dropped' / 'off': closed, and why;
 *   - 'failed': Discord refused the post. Kept so the cooldown still counts
 *     from it, or an outage would retry on every pass all evening;
 *   - 'done': rows from the first version of the alert, which never closed.
 *
 * Each queue has its own alert (the Unranked queue, 2026-12-08): ranked rows
 * are kind 'alert', Unranked rows 'alert_unranked' (alertKind), so the open
 * alert and the cooldown clock of one queue never touch the other's. Side
 * games, drafts, scrims and events never pass through Matchmaker's queues, so
 * nothing here can fire for them.
 */

/** The discord_messages kind a queue's alerts are stored under. */
export function alertKind(mode: QueueMode): 'alert' | 'alert_unranked' {
  return mode === 'unranked' ? 'alert_unranked' : 'alert';
}

export interface QueueAlertConfig {
  roleId: string;
  /** Queued players at which the alert goes out. */
  threshold: number;
  cooldownMs: number;
  /** Where it is posted: for ranked the alert channel setting, else the queue
   *  channel; for Unranked always its own queue channel. */
  channelId: string;
}

/** How far under the threshold the queue must fall before the open alert is
 *  closed as "dropped". One or two leaving is ordinary churn while a queue
 *  fills, and closing then would only invite a second ping on the way back
 *  up; three under (3/8 at the default 6) is a queue that is not about to pop. */
export const ALERT_DROP_MARGIN = 2;

/** A Discord snowflake: what every channel, role and user id setting must be. */
export const DISCORD_ID = /^\d{17,20}$/;

/** The alert role, or null when queue alerts are off: no role id, or one
 *  that is not a Discord id (it would post a broken ping, and a toggle for it
 *  could only fail). The one reading of the setting that the alert, the
 *  queue card's button and /alerts all share. */
export function queueAlertRoleId(db: DB, mode: QueueMode = 'ranked'): string | null {
  const key = mode === 'unranked' ? 'discord_unranked_role_id' : 'discord_pug_role_id';
  const roleId = (getSetting(db, key) ?? '').trim();
  return DISCORD_ID.test(roleId) ? roleId : null;
}

/** The alert's settings, or null when it is off (see queueAlertRoleId).
 *  queueChannelId is that queue's own channel. The Unranked alert always posts
 *  there (the spec: everything Unranked stays in its channel), so the ranked
 *  alert channel setting never moves it. */
export function queueAlertConfig(db: DB, queueChannelId: string, mode: QueueMode = 'ranked'): QueueAlertConfig | null {
  const roleId = queueAlertRoleId(db, mode);
  if (!roleId) return null;
  const unranked = mode === 'unranked';
  const threshold = Number(getSetting(db, unranked ? 'unranked_alert_threshold' : 'queue_alert_threshold') ?? 6);
  const minutes = Number(getSetting(db, unranked ? 'unranked_alert_cooldown_minutes' : 'queue_alert_cooldown_minutes') ?? 45);
  const channel = unranked ? '' : (getSetting(db, 'discord_queue_alert_channel_id') ?? '').trim();
  return {
    roleId,
    threshold: Number.isInteger(threshold) && threshold >= 1 ? threshold : 6,
    cooldownMs: (Number.isFinite(minutes) && minutes >= 0 ? minutes : 45) * 60_000,
    channelId: DISCORD_ID.test(channel) ? channel : queueChannelId,
  };
}

/** Why an alert was closed. 'off': queue alerts were switched off (the role
 *  id cleared) while it stood, which says nothing about the queue. */
export type AlertClose = 'popped' | 'emptied' | 'dropped' | 'off';
export const ALERT_CLOSES: readonly AlertClose[] = ['popped', 'emptied', 'dropped', 'off'];
/** How long a closed alert stays up before the bot deletes it. */
export const ALERT_LINGER_MINUTES = 10;

/** A queue's closed alerts whose linger has run out, oldest first. */
export function expiredClosedAlerts(db: DB, nowMs: number, mode: QueueMode = 'ranked'): StoredAlert[] {
  const cutoff = new Date(nowMs - ALERT_LINGER_MINUTES * 60_000).toISOString().replace('T', ' ').slice(0, 19);
  return db.prepare(
    `SELECT ref, channel_id, message_id FROM discord_messages
     WHERE kind = ? AND state IN (${ALERT_CLOSES.map(() => '?').join(', ')}) AND message_id != '' AND updated_at <= ?
     ORDER BY updated_at`,
  ).all(alertKind(mode), ...ALERT_CLOSES, cutoff) as StoredAlert[];
}

export type AlertDecision =
  | { kind: 'none' }
  | { kind: 'post' }
  /** Edit the open alert to the current count. */
  | { kind: 'update' }
  | { kind: 'close'; why: AlertClose };

export interface AlertInput {
  /** Players in the main queue, counted as the queue card counts them: each
   *  person once, so a duo is two. */
  count: number;
  /** A ready check or campaign vote is running. The alert is left exactly
   *  as it is: the pop may yet fail and put people back in the queue. */
  popping: boolean;
  /** A pop became a match since the last look. Only this closes an alert as
   *  "match started": a failed ready check is not a match. */
  popped: boolean;
  threshold: number;
  cooldownMs: number;
  now: number;
  /** When the last alert was posted (or failed to be), or null for never. */
  lastAt: number | null;
  /** The open alert, and the count it last showed (null: not known, as after
   *  a restart). */
  open: { count: number | null } | null;
}

/** What to do with the alert on this pass. Pure, so every rule is tested
 *  without a transport. */
export function decideAlert(v: AlertInput): AlertDecision {
  if (v.open) {
    if (v.popped) return { kind: 'close', why: 'popped' };
    // Mid ready check the queue reads near empty, and closing or editing on
    // that would be wrong the moment the check fails and everyone who readied
    // is put back. Once it ends either way, the rules below pick it up again.
    if (v.popping) return { kind: 'none' };
    if (v.count === 0) return { kind: 'close', why: 'emptied' };
    if (v.count < v.threshold - ALERT_DROP_MARGIN) return { kind: 'close', why: 'dropped' };
    return v.count === v.open.count ? { kind: 'none' } : { kind: 'update' };
  }
  // Never while a pop is in progress: the people in it are already pinged by
  // the ready check, and anyone else would be joining a queue that just
  // emptied into it.
  if (v.popping) return { kind: 'none' };
  if (v.count < v.threshold) return { kind: 'none' };
  if (v.lastAt !== null && v.now - v.lastAt < v.cooldownMs) return { kind: 'none' };
  return { kind: 'post' };
}

export interface StoredAlert { ref: string; channel_id: string; message_id: string }

/** A queue's alert still standing, if any. Newest first, should more than one
 *  ever be open: the older ones are closed by the caller as it finds them. */
export function openAlerts(db: DB, mode: QueueMode = 'ranked'): StoredAlert[] {
  return db.prepare(
    `SELECT ref, channel_id, message_id FROM discord_messages
     WHERE kind = ? AND state = 'open' ORDER BY CAST(ref AS INTEGER) DESC`,
  ).all(alertKind(mode)) as StoredAlert[];
}

/** When a queue's newest alert was posted or attempted, in epoch ms, or null.
 *  The ref is that time: alerts have been keyed by it since the first version. */
export function lastAlertAt(db: DB, mode: QueueMode = 'ranked'): number | null {
  const row = db.prepare(
    'SELECT MAX(CAST(ref AS INTEGER)) AS at FROM discord_messages WHERE kind = ?',
  ).get(alertKind(mode)) as { at: number | null } | undefined;
  return row?.at ?? null;
}
