import type { DB } from './db.js';
import { testRealmAtSource } from './serverPool.js';
import { HOLD_LABEL, type HoldKind } from './serverHolds.js';

/**
 * Test realms: game servers for private in-house playtests of unreleased
 * content (owner, 2026-12-04; docs/test-realm.md).
 *
 * A server with servers.test_realm = 1 is "super hidden": nothing played on
 * it is tracked, rated, recorded or shown to anyone but an admin. That is
 * enforced at the doors rather than in every table's writer:
 *
 *   - the UDP log listener drops every datagram from the box before it is
 *     parsed (LogListener.setDropGate, wired in src/server.ts), so no match is
 *     adopted, no flag, name, chat line, connection hash, mod call or ping is
 *     recorded, and nothing reaches the admin feed;
 *   - adoption (src/selfStarted.ts) refuses the box again, in case a line got
 *     past the listener some other way;
 *   - the live replay and demo pushes refuse a match on the box;
 *   - the box ops report (src/opsReport.ts) is dropped when it names the box;
 *   - NOT_HELD_SQL (src/serverHolds.ts) keeps every claim path off it, and
 *     setTestRealm keeps it disabled, so every `enabled = 1` reader skips it;
 *   - listServers leaves it out, so the fleet tools and staff lists do too,
 *     exactly as for a retired box. Only listTestRealm below lists it, for
 *     the admin-only Test realm group.
 *
 * What it cannot do is reach the box itself: the Steam server browser,
 * SourceTV and the box's own local files are the box's business.
 */

/** Dropped lines per test realm server, since this process started. A count
 *  and a time only: the content of a dropped line is never kept. */
const drops = new Map<number, { count: number; lastAt: number }>();

export function noteDropped(serverId: number, nowMs: number = Date.now()): void {
  const d = drops.get(serverId);
  if (d) { d.count += 1; d.lastAt = nowMs; } else drops.set(serverId, { count: 1, lastAt: nowMs });
}

export function droppedFor(serverId: number): { count: number; lastAt: number | null } {
  const d = drops.get(serverId);
  return d ? { count: d.count, lastAt: d.lastAt } : { count: 0, lastAt: null };
}

/** For tests only. */
export function _resetTestRealmDrops(): void { drops.clear(); }

/** Statements prepared once per database: the gate runs on every datagram. */
const anyStmt = new WeakMap<DB, { get(): unknown }>();

/** Whether any server is a test realm at all: the listener's fast path, so a
 *  site with none pays one read of a tiny table per line. */
export function anyTestRealm(db: DB): boolean {
  let st = anyStmt.get(db);
  if (!st) { st = db.prepare('SELECT 1 FROM servers WHERE test_realm = 1 LIMIT 1'); anyStmt.set(db, st); }
  return st.get() !== undefined;
}

/** The listener's gate: the test realm server this datagram comes from, or
 *  null to let it through. See testRealmAtSource for a shared address. */
export function testRealmForDatagram(db: DB, source: string, feedHost: string, port: number): number | null {
  if (!anyTestRealm(db)) return null;
  return testRealmAtSource(db, source, feedHost, port);
}

export function isTestRealm(db: DB, serverId: number | null | undefined): boolean {
  if (serverId === null || serverId === undefined) return false;
  const row = db.prepare('SELECT test_realm FROM servers WHERE id = ?').get(serverId) as { test_realm: number } | undefined;
  return row?.test_realm === 1;
}

/** The test realm a box ops report names (its LOGWATCH_SERVERS name is the
 *  servers.name the admin feed shows; the deploy slug is accepted too), or
 *  null. Case and surrounding space are ignored. */
export function testRealmByName(db: DB, name: string): number | null {
  const n = name.trim().toLowerCase();
  if (!n) return null;
  const row = db.prepare(
    `SELECT id FROM servers WHERE test_realm = 1
       AND (lower(trim(name)) = ? OR lower(COALESCE(deploy_slug, '')) = ?) ORDER BY id LIMIT 1`,
  ).get(n, n) as { id: number } | undefined;
  return row?.id ?? null;
}

/** SQL for "this match is not on a test realm", for a match table aliased
 *  `m`. For the routes a game server reaches with a match token. */
export const MATCH_NOT_ON_TEST_REALM_SQL =
  'NOT EXISTS (SELECT 1 FROM servers tr WHERE tr.id = m.server_id AND tr.test_realm = 1)';

export type SetTestRealmResult =
  | { ok: true; changed: boolean }
  | { ok: false; status: number; error: string };

/**
 * Mark a server as a test realm, or unmark it.
 *
 * On: refused while the box has a configuring or live match, or something
 * holds it (a booking, a practice lease, a side game), since that use would
 * carry on with its data suddenly going nowhere. The box is also taken out of
 * the pool (enabled = 0), so every reader that asks for enabled servers skips
 * it without knowing about test realms.
 *
 * Off: the flag only. The box stays out of the pool, and a retired one stays
 * retired: putting it back in play is a separate, deliberate step.
 */
export function setTestRealm(db: DB, serverId: number, on: boolean): SetTestRealmResult {
  return db.transaction((): SetTestRealmResult => {
    const row = db.prepare('SELECT test_realm FROM servers WHERE id = ?').get(serverId) as { test_realm: number } | undefined;
    if (!row) return { ok: false, status: 404, error: 'no such server' };
    if ((row.test_realm === 1) === on) return { ok: true, changed: false };
    if (on) {
      const busy = db.prepare(
        "SELECT id, state FROM matches WHERE server_id = ? AND state IN ('configuring', 'live') ORDER BY id DESC LIMIT 1",
      ).get(serverId) as { id: number; state: string } | undefined;
      if (busy) {
        return { ok: false, status: 409, error: `match #${busy.id} is ${busy.state} on this server; let it finish or abort it first` };
      }
      const held = db.prepare('SELECT kind FROM open_server_holds WHERE server_id = ? LIMIT 1').get(serverId) as { kind: string } | undefined;
      if (held) {
        return { ok: false, status: 409, error: `this server is held by a ${HOLD_LABEL[held.kind as HoldKind] ?? held.kind}; end that first` };
      }
      db.prepare('UPDATE servers SET test_realm = 1, enabled = 0 WHERE id = ?').run(serverId);
    } else {
      db.prepare('UPDATE servers SET test_realm = 0 WHERE id = ?').run(serverId);
    }
    return { ok: true, changed: true };
  })();
}

export interface TestRealmView {
  id: number; name: string; host: string; port: number; status: string; retired: number;
  /** Dropped log lines since the site last started, and when the last one came. */
  ignored: { count: number; lastAt: string | null };
  /** Its standing join password (src/serverPasswords.ts), admin only like
   *  this whole view. */
  idlePassword: string | null;
}

export interface TestRealmCandidate { id: number; name: string; host: string; port: number; retired: number; enabled: number }

/** The admin Test realm group: every test realm (retired or not), and every
 *  other server as something that could be marked. Admin only: this is the
 *  one list that names a test realm. */
export function listTestRealm(db: DB): { servers: TestRealmView[]; candidates: TestRealmCandidate[] } {
  const servers = (db.prepare(
    'SELECT id, name, host, port, status, retired, idle_password AS idlePassword FROM servers WHERE test_realm = 1 ORDER BY id',
  ).all() as Omit<TestRealmView, 'ignored'>[]).map((s) => {
    const d = droppedFor(s.id);
    return { ...s, ignored: { count: d.count, lastAt: d.lastAt === null ? null : new Date(d.lastAt).toISOString() } };
  });
  const candidates = db.prepare(
    'SELECT id, name, host, port, retired, enabled FROM servers WHERE test_realm = 0 ORDER BY retired, id',
  ).all() as TestRealmCandidate[];
  return { servers, candidates };
}
