import type { ServerRow } from './serverPool.js';

/**
 * Box setup helpers shared by everything that borrows a pool server outside a
 * match: practice leases (src/practiceLeases.ts) and bookings
 * (src/bookings/runner.ts). Moved here unchanged from practiceLeases.ts.
 */

/** Runs these commands on one short connection and returns each reply. */
export type BoxRcon = (server: ServerRow, commands: string[]) => Promise<string[]>;

/**
 * A freshly restarted box answers rcon BEFORE its own startup has finished:
 * server.cfg runs server_startup.cfg, which ends by loading the boot mode,
 * and that lands after the first rcon answer. A cfg exec'd in that gap was
 * overwritten by the boot mode (lease 3 on the local rig, 2026-09-28). So
 * setup polls `l4d_game_type_name` until it reports the boot mode
 * (isBootGameType), this many times this far apart, then waits
 * STARTUP_GRACE_MS more.
 */
export const STARTUP_POLLS = 10;
export const STARTUP_POLL_MS = 2_000;
export const STARTUP_GRACE_MS = 4_000;

/** `l4d_game_type_name` once a pool box's own startup has run: the deploy
 *  repo's cfg/server_startup.cfg boots rotoblin_hardcore_4v4. Boxes on
 *  Rotoblin's stock startup (NFO Chicago) boot its Pub mode instead. Until
 *  2026-10-09 the wait looked only for "Pub", which the pool boxes never say,
 *  so every lease and booking setup sat out all STARTUP_POLLS. */
export const BOOT_GAME_TYPE = 'Roto-AZ Riverside / 4v4 VS';
/** The boot name before the 2026-11-07 rename (Harry asked that our fork be
 *  named apart from his Rotoblin-AZMod); a box keeps it until it restarts
 *  onto the new cfgs. */
const OLD_BOOT_GAME_TYPE = 'Roto-AZ / 4v4 VS';
export function isBootGameType(type: string): boolean {
  return type === BOOT_GAME_TYPE || type === OLD_BOOT_GAME_TYPE || type.includes('Pub');
}

/** Written into `l4d_game_type_name` in the same burst as `exec <cfg>`. Every
 *  mode cfg we run sets its own name when it loads, so reading anything else
 *  back proves the exec ran, whichever mode it was (the boot mode included). */
export const SETUP_PENDING_TYPE = 'setup-pending';

/** A cvar's value from its console echo (`"name" = "value" ( def. ... )`),
 *  or null when the reply does not carry one (unknown cvar, dropped reply). */
export function cvarValue(reply: string | undefined, name: string): string | null {
  const m = new RegExp(`"${name}"\\s*=\\s*"([^"]*)"`).exec(reply ?? '');
  return m ? m[1] : null;
}

/** Quoted for the console: a URL carries `//`, which starts a comment
 *  unquoted. Quotes and line breaks are refused rather than escaped, since
 *  the Source console has no escape for either. */
export function quoted(v: string): string {
  if (/["\r\n;]/.test(v)) throw new Error(`refusing to send ${JSON.stringify(v)} to a game server console`);
  return `"${v}"`;
}

/** Free text (a team name, a player's name) made safe for a console line,
 *  quoted or not: printable ASCII only, no quote or semicolon (either would
 *  end the argument or start a second command), every `//` broken up (the
 *  console reads the rest of an unquoted line after it as a comment: a
 *  player named "(S)VI // Square4 Bass" cut a `say` short on 2026-10-11),
 *  at most `max` characters. */
export function consoleText(v: string, max: number): string {
  return v.replace(/["\r\n;]/g, '').replace(/[^\x20-\x7e]/g, '?').replace(/\/(?=\/)/g, '/ ').slice(0, max);
}

/** Poll until the box's own startup config has run (see STARTUP_POLLS), or
 *  the polls run out, then give it STARTUP_GRACE_MS more. Never throws: a
 *  box that never reports its boot mode may run a different startup cfg, and
 *  the verify step after this is what decides. */
export async function waitForStartup(rcon: BoxRcon, server: ServerRow, sleep: (ms: number) => Promise<void>): Promise<void> {
  for (let i = 0; i < STARTUP_POLLS; i++) {
    try {
      const [reply] = await rcon(server, ['l4d_game_type_name']);
      if (isBootGameType(cvarValue(reply, 'l4d_game_type_name') ?? '')) break;
    } catch {
      // Still coming up; poll again.
    }
    await sleep(STARTUP_POLL_MS);
  }
  await sleep(STARTUP_GRACE_MS);
}

/** How many times execVerified runs a cfg before giving up, and how long it
 *  waits after each exec before reading the game type back. */
export const EXEC_TRIES = 3;
export const EXEC_SETTLE_MS = 15_000;

/** Exec a mode cfg and see it take, up to `tries` times; throws with what was
 *  seen when it never does. The pending marker goes first: the mode cfg
 *  overwrites `l4d_game_type_name` with its own name, so seeing anything else
 *  after the exec proves it ran. (The old check, "not Pub", passed on any pool
 *  box, which boots in 4v4 VS.) Shared by bookings and Saferoom games; `cfg`
 *  is a game_configs.cfg name, checked here before it reaches the console. */
export async function execVerified(
  rcon: BoxRcon, server: ServerRow, cfg: string, sleep: (ms: number) => Promise<void>,
  tries = EXEC_TRIES, settleMs = EXEC_SETTLE_MS,
): Promise<void> {
  if (!/^[a-z0-9_]+$/.test(cfg)) throw new Error(`refusing to exec ${JSON.stringify(cfg)}`);
  let seen = '';
  for (let i = 1; i <= tries; i++) {
    try {
      await rcon(server, [`sm_cvar l4d_game_type_name "${SETUP_PENDING_TYPE}"`, `exec ${cfg}`]);
      await sleep(settleMs);
      const [reply] = await rcon(server, ['l4d_game_type_name']);
      const type = cvarValue(reply, 'l4d_game_type_name') ?? '';
      if (type !== '' && type !== SETUP_PENDING_TYPE) return;
      seen = `game type "${type}"`;
    } catch (err) {
      seen = `no answer (${err instanceof Error ? err.message : String(err)})`;
    }
  }
  throw new Error(`${cfg}.cfg did not take after ${tries} tries; last seen ${seen}`);
}
