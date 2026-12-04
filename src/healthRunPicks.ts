/**
 * Health-run scoring picks before a match row exists (setting 'selected').
 * The per-match pick (src/healthRunMode.ts setHrPick) only has the seconds
 * between the lobby completing and the orchestrator sending the mode, so
 * staff pick earlier:
 *
 * - Lobby pick: on a pop in its ready check or campaign vote. Copied onto the
 *   match (hr_pick, hr_pick_by, hr_pick_at) when the lobby completes, so the
 *   orchestrator's decision, the lock and everything after it are unchanged.
 *   A lobby that ends without a match drops it.
 * - Next-PUG pick: a one-shot toggle, set with or without a lobby open. The
 *   next queue-PUG lobby to FORM takes it as its lobby pick (source 'next').
 *   If that lobby ends without a match the one-shot comes back, so it lands on
 *   the next match actually played: the same holds for the match it became,
 *   aborted before its scoring mode was sent (restoreNextFromAbortedMatch).
 *   Unpicking such a lobby on its card is a staff decision and does not bring
 *   it back. The one-shot only exists while the setting is 'selected': it is
 *   cleared when the setting leaves selected (clearNextOnModeChange), and
 *   never given back outside it.
 *
 * Concurrency: the matchmaker runs in one Node process and every function
 * here is synchronous on one SQLite connection (each in a transaction), so
 * two lobbies can never both take the one-shot. maybeStartLobby forms lobbies
 * one after another; the first to form takes it.
 */
import type { DB } from './db.js';
import { getSetting, setSetting } from './settings.js';
import { logAdmin } from './admin/audit.js';
import {
  healthRunRealMode, PICK_ALL_REASON, PICK_OFF_REASON, type HealthRunRealMode, type ScoringRule,
} from './healthRunMode.js';

export const NEXT_PICK_SETTING = 'health_run_next_pick';

/** The actor on audit rows the site writes by itself (consume, restore). */
const SYSTEM = 'system';

export interface NextPick { by: string; at: string }

export interface LobbyPick { lobbyId: string; by: string; at: string; source: 'staff' | 'next'; nextAt: string | null }

export const LOBBY_GONE_REASON = 'That pop is no longer running (it became a match, failed its ready check or was cancelled).';

export type PickResult =
  | { ok: true; picked: boolean; changed: boolean }
  | { ok: false; status: number; error: string };

/** A new pick needs the setting at 'selected'; the reason when it is not. */
function pickRefusal(mode: HealthRunRealMode): string | null {
  return mode === 'off' ? PICK_OFF_REASON : mode === 'all_pugs' ? PICK_ALL_REASON : null;
}

/** The one-shot, or null. A row that does not parse reads as none. */
export function nextPick(db: DB): NextPick | null {
  const raw = getSetting(db, NEXT_PICK_SETTING);
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as Partial<NextPick>;
    return typeof v.by === 'string' && typeof v.at === 'string' ? { by: v.by, at: v.at } : null;
  } catch {
    return null;
  }
}

function writeNext(db: DB, v: NextPick | null): void {
  if (v) setSetting(db, NEXT_PICK_SETTING, JSON.stringify(v));
  else db.prepare('DELETE FROM settings WHERE key = ?').run(NEXT_PICK_SETTING);
}

/** Staff set or clear the one-shot. Setting needs 'selected'; clearing is
 *  always allowed. Audited by the caller when it changed. */
export function setNextPick(db: DB, on: boolean, actor: string, now: Date = new Date()): PickResult {
  const has = nextPick(db) !== null;
  if (on) {
    const why = pickRefusal(healthRunRealMode(db));
    if (why) return { ok: false, status: 409, error: why };
  }
  if (has === on) return { ok: true, picked: on, changed: false };
  writeNext(db, on ? { by: actor, at: now.toISOString() } : null);
  return { ok: true, picked: on, changed: true };
}

export function lobbyPick(db: DB, lobbyId: string): LobbyPick | null {
  const r = db.prepare('SELECT lobby_id, picked_by, picked_at, source, next_at FROM hr_lobby_picks WHERE lobby_id = ?').get(lobbyId) as
    { lobby_id: string; picked_by: string; picked_at: string; source: 'staff' | 'next'; next_at: string | null } | undefined;
  return r ? { lobbyId: r.lobby_id, by: r.picked_by, at: r.picked_at, source: r.source, nextAt: r.next_at } : null;
}

/** The rule a lobby will be played under if it became a match now, as its
 *  players are told: hr2 for all_pugs, or selected with a pick. */
export function lobbyRuleOf(mode: HealthRunRealMode, picked: boolean): ScoringRule {
  return mode === 'all_pugs' || (mode === 'selected' && picked) ? 'hr2' : 'std';
}

/** lobbyRuleOf for one lobby id. Never throws (a failure answers 'std'). */
export function lobbyRule(db: DB, lobbyId: string): ScoringRule {
  try {
    return lobbyRuleOf(healthRunRealMode(db), lobbyPick(db, lobbyId) !== null);
  } catch {
    return 'std';
  }
}

/** Staff pick or unpick an open pop. `open` is the matchmaker's answer to
 *  whether the lobby is in its ready check or vote. Audited by the caller. */
export function setLobbyPick(db: DB, lobbyId: string, open: boolean, picked: boolean, actor: string, now: Date = new Date()): PickResult {
  if (!open) return { ok: false, status: 404, error: LOBBY_GONE_REASON };
  const has = lobbyPick(db, lobbyId) !== null;
  if (picked) {
    const why = pickRefusal(healthRunRealMode(db));
    if (why) return { ok: false, status: 409, error: why };
  }
  if (has === picked) return { ok: true, picked, changed: false };
  if (picked) {
    db.prepare("INSERT INTO hr_lobby_picks (lobby_id, picked_by, picked_at, source) VALUES (?, ?, ?, 'staff')")
      .run(lobbyId, actor, now.toISOString());
  } else {
    db.prepare('DELETE FROM hr_lobby_picks WHERE lobby_id = ?').run(lobbyId);
  }
  return { ok: true, picked, changed: true };
}

/**
 * A queue-PUG lobby just formed: it takes the one-shot, if one is set and the
 * setting is 'selected' (otherwise the one-shot waits). Audited as
 * health_run_next_consume. Returns the pick it took, or null.
 */
export function claimNextPick(db: DB, lobbyId: string, now: Date = new Date()): LobbyPick | null {
  return db.transaction((): LobbyPick | null => {
    if (healthRunRealMode(db) !== 'selected') return null;
    const next = nextPick(db);
    if (!next || lobbyPick(db, lobbyId)) return null;
    writeNext(db, null);
    db.prepare("INSERT INTO hr_lobby_picks (lobby_id, picked_by, picked_at, source, next_at) VALUES (?, ?, ?, 'next', ?)")
      .run(lobbyId, next.by, now.toISOString(), next.at);
    logAdmin(db, SYSTEM, 'health_run_next_consume', lobbyId, { setBy: next.by, setAt: next.at });
    return lobbyPick(db, lobbyId);
  })();
}

/**
 * A lobby ended without a match (failed ready check, cancelled, a player
 * removed, a restart that did not bring it back): its pick is dropped, and a
 * pick that came from the one-shot goes back to it (unless a new one-shot was
 * set meanwhile), audited as health_run_next_restore. Returns what happened.
 */
export function releaseLobbyPick(db: DB, lobbyId: string): 'none' | 'dropped' | 'restored' {
  return db.transaction((): 'none' | 'dropped' | 'restored' => {
    const p = lobbyPick(db, lobbyId);
    if (!p) return 'none';
    db.prepare('DELETE FROM hr_lobby_picks WHERE lobby_id = ?').run(lobbyId);
    if (p.source !== 'next' || nextPick(db) !== null || healthRunRealMode(db) !== 'selected') return 'dropped';
    writeNext(db, { by: p.by, at: p.nextAt ?? p.at });
    logAdmin(db, SYSTEM, 'health_run_next_restore', lobbyId, { setBy: p.by });
    return 'restored';
  })();
}

/** The lobby became match `matchId`: its pick moves onto the match row, where
 *  the orchestrator reads it. Call inside the transaction that inserts the
 *  match. Returns whether there was one. */
export function transferLobbyPick(db: DB, lobbyId: string, matchId: number): boolean {
  const p = lobbyPick(db, lobbyId);
  if (!p) return false;
  db.prepare('UPDATE matches SET hr_pick = 1, hr_pick_by = ?, hr_pick_at = ?, hr_pick_source = ?, hr_next_at = ? WHERE id = ?')
    .run(p.by, p.at, p.source, p.source === 'next' ? p.nextAt : null, matchId);
  db.prepare('DELETE FROM hr_lobby_picks WHERE lobby_id = ?').run(lobbyId);
  return true;
}

/**
 * A match was aborted. If its pick came from the one-shot and its scoring
 * mode was never sent (so no game was played under it), the one-shot comes
 * back, with the same rules as a lobby: not over a newer one-shot, and only
 * while the setting is 'selected'. Audited as health_run_next_restore. Marks
 * the match so it can never give it back twice. Returns whether it did.
 */
export function restoreNextFromAbortedMatch(db: DB, matchId: number): boolean {
  return db.transaction((): boolean => {
    const m = db.prepare(
      "SELECT hr_pick_by, hr_pick_at, hr_next_at FROM matches WHERE id = ? AND state = 'aborted' AND hr_pick = 1 AND hr_pick_source = 'next' AND score_mode_sent_at IS NULL",
    ).get(matchId) as { hr_pick_by: string; hr_pick_at: string; hr_next_at: string | null } | undefined;
    if (!m) return false;
    db.prepare("UPDATE matches SET hr_pick_source = 'next_restored' WHERE id = ?").run(matchId);
    if (nextPick(db) !== null || healthRunRealMode(db) !== 'selected') return false;
    writeNext(db, { by: m.hr_pick_by, at: m.hr_next_at ?? m.hr_pick_at });
    logAdmin(db, SYSTEM, 'health_run_next_restore', matchId, { setBy: m.hr_pick_by, matchId });
    return true;
  })();
}

/** The setting changed from `from` to `to`. Leaving 'selected' clears the
 *  one-shot, so it cannot fire days later when someone turns Selected back
 *  on. Audited as health_run_next {on: false, reason} with the actor who
 *  changed the setting. Returns whether it cleared one. */
export function clearNextOnModeChange(db: DB, from: HealthRunRealMode, to: HealthRunRealMode, actor: string): boolean {
  if (from !== 'selected' || to === 'selected' || nextPick(db) === null) return false;
  writeNext(db, null);
  logAdmin(db, actor, 'health_run_next', 'next', { on: false, reason: `the setting changed from selected to ${to}` });
  return true;
}

/** At boot: picks for lobbies the restart did not bring back are released. */
export function releaseOrphanLobbyPicks(db: DB, liveLobbyIds: Iterable<string>): void {
  const live = new Set(liveLobbyIds);
  const rows = db.prepare('SELECT lobby_id FROM hr_lobby_picks').all() as { lobby_id: string }[];
  for (const r of rows) if (!live.has(r.lobby_id)) releaseLobbyPick(db, r.lobby_id);
}

/** What the Live board shows for one lobby's pick control. */
export interface LobbyPickView {
  picked: boolean;
  source: 'staff' | 'next' | null;
  by: string | null;
  at: string | null;
  rule: ScoringRule;
  canChange: boolean;
  why: string | null;
}

export function lobbyPickView(db: DB, lobbyId: string): LobbyPickView {
  const mode = healthRunRealMode(db);
  const p = lobbyPick(db, lobbyId);
  const why = p ? null : pickRefusal(mode);
  return { picked: !!p, source: p?.source ?? null, by: p?.by ?? null, at: p?.at ?? null, rule: lobbyRuleOf(mode, !!p), canChange: why === null, why };
}

/** The one-shot as the Live board shows it. */
export interface NextPickView {
  /** Set, and the setting is 'selected', so the next pop takes it. Never
   *  true outside 'selected' (a leftover row reads as not set). */
  on: boolean; by: string | null; at: string | null; canChange: boolean; why: string | null;
}

export function nextPickView(db: DB): NextPickView {
  const mode = healthRunRealMode(db);
  const n = mode === 'selected' ? nextPick(db) : null;
  const why = n ? null : pickRefusal(mode);
  return { on: !!n, by: n?.by ?? null, at: n?.at ?? null, canChange: why === null, why };
}
