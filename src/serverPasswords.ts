import type { DB } from './db.js';
import { cvarValue } from './serverSetup.js';
import { redactSecrets } from './redact.js';
import { HOLD_LABEL, type HoldKind } from './serverHolds.js';

/**
 * Each server's standing join password: the sv_password a box sits on when
 * no match, booking, lease or side game has set its own (owner, 2026-12-04).
 *
 * Where it comes from today (docs/server-passwords.md): the box's
 * cfg/secrets.cfg, which riverside/server.cfg execs, which each box's
 * local.cfg execs, which server.cfg execs on EVERY map change. So a value set
 * over rcon lasts until the next map load or restart, and then secrets.cfg
 * puts its own back. The site stores its value here, sets it over rcon when
 * that is safe (save, read-back, and after every release, see
 * src/serverCleaner.ts), and the one-time box change in that doc is what
 * would make it hold across map loads.
 *
 * Admin only, everywhere: never in a moderator's or a player's response, a
 * log line, an audit row's detail or the admin feed.
 */

/** srcds-safe: nothing the console tokenizer splits or a quote can escape
 *  (no space, quote, semicolon, slash, colon or brace), short enough to type. */
export const IDLE_PASSWORD_RE = /^[A-Za-z0-9._-]{3,32}$/;

/** The body of a save: a valid password, or '' / null to stop managing it. */
export function parseIdlePassword(raw: unknown): { ok: true; value: string | null } | { ok: false; error: string } {
  if (raw === null || raw === '') return { ok: true, value: null };
  if (typeof raw !== 'string') return { ok: false, error: 'password must be text' };
  const v = raw.trim();
  if (v === '') return { ok: true, value: null };
  if (!IDLE_PASSWORD_RE.test(v)) {
    return { ok: false, error: '3 to 32 characters: letters, digits, dot, dash or underscore' };
  }
  return { ok: true, value: v };
}

/** The standing join password the site holds for this server, or null when
 *  it holds none. The one reader: later code (a Playtest entry showing a test
 *  realm's connect line to cleared players) calls this, and must keep it to
 *  whoever is allowed that line. Admin only today. */
export function idlePasswordFor(db: DB, serverId: number): string | null {
  const row = db.prepare('SELECT idle_password FROM servers WHERE id = ?').get(serverId) as { idle_password: string | null } | undefined;
  return row?.idle_password ?? null;
}

export function setIdlePassword(db: DB, serverId: number, value: string | null): void {
  db.prepare('UPDATE servers SET idle_password = ? WHERE id = ?').run(value, serverId);
}

/** Every server's stored password by id, for the admin Live board. Retired
 *  servers are left out unless they are a test realm, like the board. */
export function idlePasswords(db: DB): { id: number; idlePassword: string | null }[] {
  return db.prepare(
    'SELECT id, idle_password AS idlePassword FROM servers WHERE retired = 0 OR test_realm = 1 ORDER BY id',
  ).all() as { id: number; idlePassword: string | null }[];
}

/** Why the box must not be touched right now, or null when it may. Setting
 *  sv_password under a match, booking, lease or side game would replace the
 *  password that use handed out; on a box that is not idle the value is
 *  simply kept for the next release. */
export function idlePasswordBlocker(db: DB, serverId: number): string | null {
  const s = db.prepare('SELECT status FROM servers WHERE id = ?').get(serverId) as { status: string } | undefined;
  if (!s) return 'no such server';
  const m = db.prepare(
    "SELECT id, state FROM matches WHERE server_id = ? AND state IN ('configuring', 'live') ORDER BY id DESC LIMIT 1",
  ).get(serverId) as { id: number; state: string } | undefined;
  if (m) return `match #${m.id} is ${m.state} on it`;
  const h = db.prepare('SELECT kind FROM open_server_holds WHERE server_id = ? LIMIT 1').get(serverId) as { kind: string } | undefined;
  if (h) return `a ${HOLD_LABEL[h.kind as HoldKind] ?? h.kind} holds it`;
  if (s.status !== 'idle') return `it is ${s.status}`;
  return null;
}

export interface PasswordRcon { exec(cmd: string): Promise<string> }

/** Set sv_password on a connection the caller owns, then read it back.
 *  sv_rcon_log is off around the set: srcds logs every rcon command to the
 *  very log stream the site reads, so the value would cross it in the clear
 *  (the same care as pushLogSecret in src/logAuth.ts). True when the box now
 *  reports exactly this value. */
export async function applyIdlePassword(rcon: PasswordRcon, value: string): Promise<boolean> {
  if (!IDLE_PASSWORD_RE.test(value)) throw new Error('refusing an invalid password');
  await rcon.exec('sv_rcon_log 0');
  try {
    await rcon.exec(`sv_password "${value}"`);
  } finally {
    await rcon.exec('sv_rcon_log 1');
  }
  return cvarValue(await rcon.exec('sv_password'), 'sv_password') === value;
}

/** What the box's sv_password is right now, or null when unreadable. */
export async function readIdlePassword(rcon: PasswordRcon): Promise<string | null> {
  return cvarValue(await rcon.exec('sv_password'), 'sv_password');
}

/** An rcon failure's message with the password taken out: a timeout names
 *  the command it gave up on, and that command holds the value. */
export function hidePassword(err: unknown, value: string | null): string {
  return redactSecrets(err instanceof Error ? err.message : String(err), [value]);
}
