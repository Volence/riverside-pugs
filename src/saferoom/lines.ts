/**
 * Saferoom Nights console lines (design: "Game server control" in
 * docs/superpowers/specs/2026-12-07-saferoom-nights-design.md). Pure: the
 * runner sends these over rcon.
 *
 * A Saferoom box is a booked box with an uncommitted allowlist: the booking
 * password turns on pug-match's placement module and `sm_pug_book_mode
 * saferoom` rewords it for newcomers, while no `sm_booking_allow_*` line is
 * ever sent, so l4d_booking kicks nobody. Never add one here.
 */
import type { ServerRow } from '../serverPool.js';
import { quoted } from '../serverSetup.js';
import { BOOK_CHUNK, logAddressLines, quietLines } from '../bookings/runner.js';
import type { GameRow, NightRow, Side, roster } from './store.js';

/** A night password is lowercase letters and digits (store.ts newNightPassword). */
function checkPassword(password: string): string {
  if (!/^[a-z0-9]+$/.test(password)) throw new Error('saferoom password has unexpected characters');
  return password;
}

/** The lines that make a held box a Saferoom game: the password and notice
 *  kept out of the log (quietLines), then l4d_booking's scrim cvars emptied,
 *  then Saferoom mode, auto-track at 8 humans and pause limits off (0 = off).
 *  The notice is fixed text plus the game number (an integer), plain ASCII (no
 *  consoleText needed); it is only the ready panel's line.
 *
 *  l4d_booking speaks to players only with a title (TellState: "[Booking]
 *  Scrim: ..." and the captains' commands on every join), a clock
 *  (next_at / close_at countdowns, "Captains: !nextmap ...") or a committed
 *  allowlist plus captains (the "[Booking] ... !allow / !sub" grace lines).
 *  Saferoom copy never mentions booking or captains, so all of those stay
 *  empty here, even if an earlier booking on the box left them set. */
export function setupLines(night: NightRow, game: GameRow): string[] {
  const pw = checkPassword(night.password);
  return [
    ...quietLines([
      `l4d_booking_password ${quoted(pw)}`,
      `sm_cvar sv_password ${quoted(pw)}`,
      `l4d_booking_notice ${quoted(`Saferoom Night - Game ${Math.trunc(game.number)}`)}`,
    ]),
    'l4d_booking_title ""',
    'l4d_booking_captains ""',
    'l4d_booking_campaign ""',
    'l4d_booking_ends 0',
    'l4d_booking_next_at 0',
    'l4d_booking_next_name ""',
    'l4d_booking_close_at 0',
    'sm_pug_book_mode saferoom',
    'sm_pug_auto_track 1',
    'sm_pug_auto_min_players 8',
    'sm_pug_pause_limit 0',
    'sm_pug_pause_seconds 0',
    // No abandon timer: a newcomer who drops is not ended out (src/abandon.ts skips Saferoom games too).
    'sm_pug_leave_budget 0',
  ];
}

/** Placement for pug-match: sides a and b staged and committed whole, the
 *  commit naming the side that survives first. No watcher (`s`) lines: the
 *  unassigned are simply not on the list, which the module holds in spec, so
 *  an empty roster still sends begin + commit. Ids kept out of the log. */
export function placementLines(r: ReturnType<typeof roster>, firstSide: Side): string[] {
  if (firstSide !== 'a' && firstSide !== 'b') throw new Error('saferoom first side must be a or b');
  const lines = ['sm_pug_book_begin'];
  for (const [code, list] of [['a', r.a], ['b', r.b]] as const) {
    const ids = list.filter((id) => /^\d{17}$/.test(id));
    for (let i = 0; i < ids.length; i += BOOK_CHUNK) lines.push(`sm_pug_book_add ${code} ${ids.slice(i, i + BOOK_CHUNK).join(' ')}`);
  }
  lines.push(`sm_pug_book_commit ${firstSide}`);
  return quietLines(lines);
}

/** Logging to the site, as a booked box gets it (gameLines' log part). */
export function logLines(server: ServerRow, logAddress: string | undefined, withSecret = true): string[] {
  return logAddressLines(server, logAddress, withSecret);
}

/** The console line shown in the panel, for staff to paste in Discord. Password
 *  FIRST: Source needs it set before the connect attempt (see ConnectPanel.tsx);
 *  a steam:// link leaves L4D1 at a pre-filled password prompt instead. */
export function connectLine(server: ServerRow, password: string): string {
  return `password ${checkPassword(password)}; connect ${server.host}:${server.port}`;
}
