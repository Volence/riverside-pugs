import type { DB } from './db.js';
import { publishAdminEvent } from './adminFeed.js';
import { deploySlug } from './releaseStage.js';
import { NOT_HELD_SQL } from './serverHolds.js';
import { bookingLimits, bookingsDue } from './bookings/rules.js';

export interface ServerRow {
  id: number;
  name: string;
  host: string;
  port: number;
  rcon_port: number;
  rcon_password: string;
  status: 'idle' | 'reserved' | 'live' | 'offline';
  tv_port: number | null;
  tv_password: string | null;
  tv_enabled: number;
  /** 0 takes the box out of the matchmaker's pool without touching its status.
   *  Distinct from `status` on purpose: status is where the box is in the
   *  lifecycle of a match, `enabled` is whether an admin wants it used at all.
   *  Collapsing the two would mean expressing "do not use this" as a fake
   *  status that reconcileServers would then helpfully reset back to idle. */
  enabled: number;
  /** Whether this box carries the left4dead_dlc4 mappack. Set by the probe
   *  in setHasDlc4; present on the row because claimIdle does SELECT *. */
  has_dlc4: number;
  /** 1 to restart srcds after every match on this box. Off by default; see
   *  src/serverRestart.ts for why it is per server rather than global. */
  restart_after_match: number;
  /** Shared secret the box signs its log lines with, or null. Never sent to a
   *  browser. See src/logAuth.ts. */
  log_secret: string | null;
  /** off | log | enforce: what happens to a line that fails that check. */
  log_auth: 'off' | 'log' | 'enforce';
  /** The box's boxes/<slug>/ layer in the deploy repo; see src/db.ts. */
  deploy_slug: string | null;
  /** Which region the box counts toward for bookings (default 'na'). */
  region: string;
  /** Where the box sits in the claim order, lowest first (PICK_ORDER_SQL). */
  pick_order: number | null;
  /** 1 for a box that is gone for good: kept only so past matches still name
   *  it, never listed, ordered, enabled or claimed. See retireServer. */
  retired: number;
  /** 1 for a test realm: a box for private in-house playtests. Its log lines
   *  are dropped at the door, nothing claims it, and only admins see it.
   *  Kept disabled while set. See src/testRealm.ts and docs/test-realm.md. */
  test_realm: number;
  /** The standing join password the site holds for this box, or null. Admin
   *  only, never sent to any other browser. See src/serverPasswords.ts. */
  idle_password: string | null;
}

/** The order boxes are claimed in: the admin-set pick order, then id. A row
 *  with no pick order yet (inserted around addServer) sorts by its id. */
export const PICK_ORDER_SQL = 'COALESCE(pick_order, id), id';

export function addServer(
  db: DB,
  s: {
    name: string; host: string; port: number; rconPort: number; rconPassword: string;
    status?: ServerRow['status'];
  },
): number {
  const info = db
    .prepare(
      `INSERT INTO servers (name, host, port, rcon_port, rcon_password, status, deploy_slug, pick_order)
       VALUES (?, ?, ?, ?, ?, ?, ?, (SELECT COALESCE(MAX(COALESCE(pick_order, id)), 0) + 1 FROM servers))`,
    )
    .run(s.name, s.host, s.port, s.rconPort, s.rconPassword, s.status ?? 'idle', deploySlug(s.name));
  return Number(info.lastInsertRowid);
}

export function getServer(db: DB, id: number): ServerRow | undefined {
  return db.prepare('SELECT * FROM servers WHERE id = ?').get(id) as ServerRow | undefined;
}

/** Idle, enabled boxes that nothing holds (src/serverHolds.ts), in pick
 *  order: what the queue could take right now. claimIdle takes the first
 *  (or the best by ping, src/serverPick.ts); a practice lease picks from the
 *  other end. */
export function claimableServers(db: DB): ServerRow[] {
  return db.prepare(`SELECT * FROM servers WHERE status = 'idle' AND enabled = 1 AND ${NOT_HELD_SQL} ORDER BY ${PICK_ORDER_SQL}`)
    .all() as ServerRow[];
}

/** Atomically reserve one idle, enabled server; returns it, or null if none is
 *  available. A disabled box is invisible here however idle it looks, which is
 *  the whole point: an admin can pull a misbehaving server out of rotation
 *  mid-evening without stopping it, kicking anyone, or editing the database.
 *  A held box (booking, practice lease, side game) is invisible the same way;
 *  a PUG that finds nothing else takes one back through that holder's
 *  preemption (src/practiceLeases.ts, src/sideGames.ts), never by claiming it
 *  here. One idle box is also kept back for each confirmed booking without a
 *  box that starts within booking_protect_minutes (src/bookings/rules.ts), so
 *  a PUG started now is not still running when the booking needs the box. */
export function claimIdle(
  db: DB,
  nowMs: number = Date.now(),
  choose: (free: ServerRow[]) => ServerRow = (free) => free[0],
): ServerRow | null {
  return db.transaction(() => {
    const free = claimableServers(db);
    if (free.length <= bookingsDue(db, nowMs, bookingLimits(db).protectMinutes)) return null;
    const row = choose(free);
    db.prepare("UPDATE servers SET status = 'reserved' WHERE id = ?").run(row.id);
    return { ...row, status: 'reserved' as const };
  })();
}

function setStatus(db: DB, id: number, status: ServerRow['status']): void {
  db.prepare('UPDATE servers SET status = ? WHERE id = ?').run(status, id);
}

export const release = (db: DB, id: number) => setStatus(db, id, 'idle');
export const markLive = (db: DB, id: number) => setStatus(db, id, 'live');
export const markOffline = (db: DB, id: number) => setStatus(db, id, 'offline');

/** Every server row a datagram from `source` could belong to, by address
 *  alone.
 *
 *  A remote box sends from its own public IP, which is its servers.host. The
 *  box the backend shares sends to logPublicAddress; a loopback target is
 *  sourced from 127.0.0.1, so that and the feed host both mean the servers whose
 *  host IS the feed host. With a single server row, anything admitted belongs to
 *  it (the original one-box behaviour). */
function serversAtAddress(db: DB, source: string, feedHost: string): { id: number; name: string; port: number; test_realm: number }[] {
  const rows = db.prepare('SELECT id, name, host, port, test_realm FROM servers ORDER BY id')
    .all() as { id: number; name: string; host: string; port: number; test_realm: number }[];
  const exact = rows.filter((r) => r.host === source);
  if (exact.length > 0) return exact;
  if (source === '127.0.0.1' || (feedHost && source === feedHost)) {
    const atFeed = rows.filter((r) => r.host === feedHost);
    if (atFeed.length > 0) return atFeed;
    return rows.length === 1 ? rows : [];
  }
  return [];
}

/** The ids behind serversAtAddress, for src/logAuth.ts: when a line cannot
 *  be pinned on one server, these are the ones it could be from. */
export function serverIdsAtAddress(db: DB, source: string, feedHost: string): number[] {
  return serversAtAddress(db, source, feedHost).map((r) => r.id);
}

/** Whether a datagram from this address may be looked at at all. Separate
 *  from resolveServerBySource on purpose: that one answers null for an address
 *  two servers share when the port settles nothing, and the listener's
 *  admission gate must not start refusing a real game server over it. */
export function isKnownServerAddress(db: DB, source: string, feedHost: string): boolean {
  return serversAtAddress(db, source, feedHost).length > 0;
}

/** The test realm server a datagram from this address and port belongs to,
 *  or null to let it through (src/testRealm.ts, the listener's first gate).
 *
 *  An exact host and port match decides, as in resolveServerBySource. When
 *  the port settles nothing and a test realm shares the address, the answer
 *  is that test realm: it fails closed, because a line that cannot be shown
 *  to come from somewhere else must be assumed to come from the box whose
 *  data must never be taken in. srcds sends from its game port, so on a
 *  shared host this only bites a NAT that rewrites ports, and that already
 *  costs the other server its attribution today. */
export function testRealmAtSource(db: DB, source: string, feedHost: string, port: number): number | null {
  const at = serversAtAddress(db, source, feedHost);
  const realm = at.find((r) => r.test_realm === 1);
  if (!realm) return null;
  const exact = at.find((r) => r.port === port);
  if (exact) return exact.test_realm === 1 ? exact.id : null;
  return realm.id;
}

/** When each shared address was last reported as unattributable, epoch ms. */
const ambiguityReported = new Map<string, number>();
const AMBIGUITY_REPORT_EVERY_MS = 30 * 60_000;

/** For tests only. */
export function _resetAmbiguityReports(): void { ambiguityReported.clear(); }

/**
 * Which game server a log datagram came from, by sender address and port.
 *
 * The address is enough while every server has a host of its own. Two srcds
 * on one machine (Riverside #3 and #4) share one, and picking the first row
 * credited everything #4 sent to #3: evidence on the wrong match, and a match
 * started in game on #4 handed back to #3, which answered PUGERR bad token
 * (match 73, 2026-09-20).
 *
 * srcds sends log datagrams from its game socket (the engine writes them with
 * NET_OutOfBandPrintf on NS_SERVER), so the sender's port is the game port,
 * servers.port. That is engine knowledge and not something this repository
 * has a capture of, so it is used the careful way round: an exact host and
 * port match wins; failing that, the host alone decides when only one server
 * is on it, which is every box but Riverside and is what happened before; and
 * when two servers share the host and the port settles nothing, the answer is
 * NEITHER, reported to the admin feed with the port that was seen, rather
 * than quietly the first. A NAT that rewrites source ports would look like
 * that, and the report is how anyone would find out.
 *
 * A line that carries a valid MAC names its server outright and never gets
 * here; see src/logAuth.ts.
 */
export function resolveServerBySource(db: DB, source: string, feedHost: string, port?: number): number | null {
  const at = serversAtAddress(db, source, feedHost);
  if (at.length === 0) return null;
  if (port !== undefined) {
    const exact = at.find((r) => r.port === port);
    if (exact) return exact.id;
  }
  if (at.length === 1) return at[0].id;

  const now = Date.now();
  if (now - (ambiguityReported.get(source) ?? 0) >= AMBIGUITY_REPORT_EVERY_MS) {
    ambiguityReported.set(source, now);
    const names = at.map((r) => `${r.name} (port ${r.port})`).join(' and ');
    publishAdminEvent({
      kind: 'problem',
      text: `Log lines from ${source}${port === undefined ? '' : `:${port}`} could belong to ${names}, and the port they came from matches neither, so they were credited to NEITHER. Evidence and in-game match starts from that address are being lost until a server's game port matches, or the servers are given a log secret (a signed line names its own server).`,
    });
  }
  return null;
}

/** Take a server in or out of the matchmaker's pool.
 *
 *  Deliberately does NOT touch `status`. Disabling a box that is mid-match
 *  lets that match finish and simply stops the next one being placed there;
 *  the release at the end still runs and still marks it idle, where it sits
 *  unclaimed until someone enables it again.
 */
export function setRestartAfterMatch(db: DB, id: number, on: boolean): void {
  db.prepare('UPDATE servers SET restart_after_match = ? WHERE id = ?').run(on ? 1 : 0, id);
}

/** A retired box stays disabled, and so does a test realm: enabling either
 *  is a no-op. */
export function setEnabled(db: DB, id: number, enabled: boolean): void {
  db.prepare('UPDATE servers SET enabled = ? WHERE id = ? AND retired = 0 AND test_realm = 0').run(enabled ? 1 : 0, id);
}

/** Take a box out of service for good. Its row stays (matches, pings and
 *  installs reference it, and foreign keys are on), but it leaves every list
 *  below and the pick order, and setEnabled can no longer turn it back on. */
export function retireServer(db: DB, id: number): void {
  db.prepare('UPDATE servers SET retired = 1, enabled = 0, pick_order = NULL WHERE id = ?').run(id);
}

/** Every server still in service, for the admin panel and the fleet tools.
 *  Ordered by id so the list is stable. Retired boxes are left out, and so
 *  are test realms, which have an admin-only list of their own
 *  (src/testRealm.ts); getServer still finds both. */
export function listServers(db: DB): ServerRow[] {
  return db.prepare('SELECT * FROM servers WHERE retired = 0 AND test_realm = 0 ORDER BY id').all() as ServerRow[];
}

/** Move a server one place earlier (-1) or later (+1) in the claim order,
 *  swapping it with its neighbour. Every row is renumbered 1..n on the way,
 *  so ties and gaps (a NULL row, a deleted server) never survive a move.
 *  Disabled boxes keep their place: putting one back puts it where it was.
 *  False when there is no such server or it is already at that end. */
export function moveServer(db: DB, id: number, dir: -1 | 1): boolean {
  return db.transaction(() => {
    const ids = (db.prepare(`SELECT id FROM servers WHERE retired = 0 AND test_realm = 0 ORDER BY ${PICK_ORDER_SQL}`).all() as { id: number }[])
      .map((r) => r.id);
    const at = ids.indexOf(id);
    const to = at + dir;
    if (at < 0 || to < 0 || to >= ids.length) return false;
    [ids[at], ids[to]] = [ids[to], ids[at]];
    const set = db.prepare('UPDATE servers SET pick_order = ? WHERE id = ?');
    ids.forEach((sid, i) => set.run(i + 1, sid));
    return true;
  })();
}

/** Records the result of probing a server for the dlc4 mappack (Task 4). */
export function setHasDlc4(db: DB, serverId: number, has: boolean): void {
  db.prepare('UPDATE servers SET has_dlc4 = ? WHERE id = ?').run(has ? 1 : 0, serverId);
}

/** Enabled servers without the mappack, by name, for telling an admin exactly
 *  which box is holding the dlc4 campaigns out of the pool. */
export function serversMissingDlc4(db: DB): string[] {
  return (db
    .prepare('SELECT name FROM servers WHERE enabled = 1 AND test_realm = 0 AND has_dlc4 = 0 ORDER BY id')
    .all() as { name: string }[]).map((s) => s.name);
}

/** True when every enabled server carries the dlc4 mappack. */
export function allServersHaveDlc4(db: DB): boolean {
  const row = db
    .prepare('SELECT COUNT(*) AS n FROM servers WHERE enabled = 1 AND test_realm = 0 AND has_dlc4 = 0')
    .get() as { n: number };
  return row.n === 0;
}

/** The servers a custom campaign must be on before it can be pooled: every
 *  server actually in play, matching campaignInstall's own install targets.
 *  Never a test realm: a playtest box is not in play and must not hold a
 *  campaign out of the pool. */
export function enabledServerIds(db: DB): number[] {
  return (db.prepare('SELECT id FROM servers WHERE enabled = 1 AND test_realm = 0').all() as { id: number }[])
    .map((s) => s.id);
}
