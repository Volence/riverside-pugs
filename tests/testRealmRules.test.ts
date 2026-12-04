import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import websocket from '@fastify/websocket';
import { openDb, type DB } from '../src/db.js';
import { loadConfig } from '../src/config.js';
import { buildServer } from '../src/server.js';
import {
  addServer, allServersHaveDlc4, claimIdle, claimableServers, enabledServerIds, getServer, listServers,
  moveServer, serversMissingDlc4, setEnabled,
} from '../src/serverPool.js';
import { NOT_HELD_SQL } from '../src/serverHolds.js';
import { SelfStartedMatches } from '../src/selfStarted.js';
import { subscribeAdminEvents, type AdminEvent } from '../src/adminFeed.js';
import { setTestRealm, listTestRealm, noteDropped, _resetTestRealmDrops, testRealmByName } from '../src/testRealm.js';
import { capacityProblem } from '../src/bookings/rules.js';
import { pickLeaseServer } from '../src/practiceLeases.js';
import { setSetting } from '../src/settings.js';
import { replayRoutes } from '../src/routes/replays.js';
import { demoLiveRoutes } from '../src/routes/demoLive.js';
import { DemoFeed } from '../src/demoLive.js';
import { pingTable } from '../src/serverPick.js';
import { ServerReleaser, reconcileServers } from '../src/serverRelease.js';
import { authedCookie, stubOrchestrator } from './helpers.js';

const TOKEN = 'c'.repeat(32);

let db: DB;
let events: AdminEvent[];
let unsub: () => void;
beforeEach(() => {
  db = openDb(':memory:');
  _resetTestRealmDrops();
  events = [];
  unsub = subscribeAdminEvents((e) => { events.push(e); });
});
afterEach(() => unsub());

const server = (name: string, port = 27015) =>
  addServer(db, { name, host: '10.0.0.1', port, rconPort: port, rconPassword: 'x' });
/** What a hand edit of the database could do: the flag on, and enabled = 1. */
const forceEnabled = (id: number) => db.prepare('UPDATE servers SET enabled = 1 WHERE id = ?').run(id);

describe('test realm: the flag itself', () => {
  it('the column exists and defaults to 0', () => {
    const id = server('a');
    expect(getServer(db, id)!.test_realm).toBe(0);
  });

  it('marking takes the box out of the pool; unmarking leaves it out', () => {
    const id = server('a');
    expect(setTestRealm(db, id, true)).toEqual({ ok: true, changed: true });
    expect(getServer(db, id)).toMatchObject({ test_realm: 1, enabled: 0 });
    expect(setTestRealm(db, id, true)).toEqual({ ok: true, changed: false });
    setEnabled(db, id, true);
    expect(getServer(db, id)!.enabled).toBe(0);
    expect(setTestRealm(db, id, false)).toEqual({ ok: true, changed: true });
    expect(getServer(db, id)).toMatchObject({ test_realm: 0, enabled: 0 });
  });

  it('refuses to turn ON while a match is configuring or live on the box, or something holds it', () => {
    const id = server('a');
    for (const state of ['configuring', 'live']) {
      db.prepare("INSERT INTO matches (season_id, state, campaign, server_id, token) VALUES (1, ?, 'no_mercy', ?, ?)")
        .run(state, id, `${state[0]}`.repeat(32));
      const r = setTestRealm(db, id, true);
      expect(r).toMatchObject({ ok: false, status: 409 });
      expect(getServer(db, id)!.test_realm).toBe(0);
      db.prepare('DELETE FROM matches').run();
    }
    db.prepare("INSERT INTO side_games (server_id, token, password) VALUES (?, 'tok', 'pw')").run(id);
    expect(setTestRealm(db, id, true)).toMatchObject({ ok: false, status: 409 });
    db.prepare("UPDATE side_games SET ended_at = datetime('now')").run();
    // A finished match is no obstacle.
    db.prepare("INSERT INTO matches (season_id, state, campaign, server_id, token) VALUES (1, 'completed', 'no_mercy', ?, ?)").run(id, TOKEN);
    expect(setTestRealm(db, id, true)).toEqual({ ok: true, changed: true });
  });

  it('names a box from its ops-report name or deploy slug, test realms only', () => {
    const id = server('Riverside #8');
    expect(testRealmByName(db, 'Riverside #8')).toBeNull();
    setTestRealm(db, id, true);
    expect(testRealmByName(db, ' riverside #8 ')).toBe(id);
    expect(testRealmByName(db, getServer(db, id)!.deploy_slug!)).toBe(id);
    expect(testRealmByName(db, 'Riverside #7')).toBeNull();
  });
});

describe('test realm: nothing claims it, whatever enabled says', () => {
  it('claimIdle, claimableServers and the ping chooser never see it', () => {
    const realm = server('realm', 27016);
    setTestRealm(db, realm, true);
    forceEnabled(realm);
    expect(claimableServers(db)).toEqual([]);
    let offered: number[] = [];
    expect(claimIdle(db, Date.now(), (free) => { offered = free.map((s) => s.id); return free[0]; })).toBeNull();
    expect(offered).toEqual([]);
    const normal = server('normal', 27017);
    expect(claimIdle(db, Date.now(), (free) => { offered = free.map((s) => s.id); return free[0]; })?.id).toBe(normal);
    expect(offered).toEqual([normal]);
  });

  it('every idle-box statement (NOT_HELD_SQL) leaves it out: bookings, scrims, side games, balance writes', () => {
    const realm = server('realm');
    setTestRealm(db, realm, true);
    forceEnabled(realm);
    expect(db.prepare(`SELECT id FROM servers WHERE status = 'idle' AND enabled = 1 AND ${NOT_HELD_SQL}`).all()).toEqual([]);
  });

  it('a practice lease never picks it', () => {
    setSetting(db, 'practice_reserve_idle', '0');
    const realm = server('realm');
    setTestRealm(db, realm, true);
    forceEnabled(realm);
    expect(pickLeaseServer(db)).toEqual({ ok: false, reason: 'no_server' });
    const normal = server('normal', 27017);
    expect(pickLeaseServer(db)).toMatchObject({ ok: true, server: { id: normal } });
  });

  it('booking capacity does not count it', () => {
    setSetting(db, 'pug_reserve_servers', '0');
    const realm = server('realm');
    setTestRealm(db, realm, true);
    forceEnabled(realm);
    const now = Date.now();
    expect(capacityProblem(db, { region: 'na', startMs: now + 3_600_000, endMs: now + 7_200_000, nowMs: now })).not.toBeNull();
    server('normal', 27017);
    expect(capacityProblem(db, { region: 'na', startMs: now + 3_600_000, endMs: now + 7_200_000, nowMs: now })).toBeNull();
  });

  it('does not hold campaigns or dlc4 out of the pool, and leaves the fleet lists and the pick order', () => {
    const realm = server('realm');
    const normal = server('normal', 27017);
    db.prepare('UPDATE servers SET has_dlc4 = 1 WHERE id = ?').run(normal);
    setTestRealm(db, realm, true);
    forceEnabled(realm);
    expect(enabledServerIds(db)).toEqual([normal]);
    expect(allServersHaveDlc4(db)).toBe(true);
    expect(serversMissingDlc4(db)).toEqual([]);
    expect(listServers(db).map((s) => s.id)).toEqual([normal]);
    expect(moveServer(db, realm, 1)).toBe(false);
  });

  it('a site restart never reconciles it (no rcon into a playtest)', () => {
    const realm = server('realm');
    const normal = server('normal', 27017);
    setTestRealm(db, realm, true);
    db.prepare("UPDATE servers SET status = 'live'").run();
    const cleaned: number[] = [];
    expect(reconcileServers(db, new ServerReleaser(db, async (s) => { cleaned.push(s.id); }))).toEqual([normal]);
    expect(getServer(db, realm)!.status).toBe('live');
  });

  it('the staff ping table does not name it', () => {
    const realm = server('Secret box');
    setTestRealm(db, realm, true);
    db.prepare("INSERT INTO players (steamid, name, status) VALUES ('76561198000000001', 'p', 'active')").run();
    const m = Number(db.prepare("INSERT INTO matches (season_id, state, campaign, server_id, token) VALUES (1, 'completed', 'no_mercy', ?, ?)").run(realm, TOKEN).lastInsertRowid);
    db.prepare(`INSERT INTO player_pings (match_id, ordinal, half, steamid, server_id, host, ms, loss, samples, at)
      VALUES (?, 0, 1, '76561198000000001', ?, '10.0.0.1', 40, 0, 5, ?)`).run(m, realm, new Date().toISOString());
    expect(JSON.stringify(pingTable(db))).not.toContain('Secret box');
  });
});

describe('test realm: adoption refuses it even if a burst gets through', () => {
  function adopter(serverId: number) {
    const registered: string[] = [];
    const s = new SelfStartedMatches({
      db, listener: { register: (t) => registered.push(t) }, setMatchId: async () => {},
      resolveServerId: () => serverId, adminSteamIds: [],
    });
    return { s, registered };
  }
  const burst = (s: SelfStartedMatches) => {
    s.handle({ kind: 'match_create', token: TOKEN, map: 'l4d_vs_hospital01_apartment', players: 2 });
    s.handle({ kind: 'match_roster', token: TOKEN, steamid: '76561199000000001', team: 'a', name: 'A', joinedMap: 0 });
    s.handle({ kind: 'match_roster', token: TOKEN, steamid: '76561199000000002', team: 'b', name: 'B', joinedMap: 0 });
    s.handle({ kind: 'match_create_end', token: TOKEN, players: 2 });
  };

  it('a test realm: no match, no player, no status change, no registered token, nothing on the admin feed', () => {
    const realm = server('realm');
    setTestRealm(db, realm, true);
    const { s, registered } = adopter(realm);
    burst(s);
    expect(db.prepare('SELECT COUNT(*) AS n FROM matches').get()).toEqual({ n: 0 });
    expect(db.prepare('SELECT COUNT(*) AS n FROM players').get()).toEqual({ n: 0 });
    expect(getServer(db, realm)!.status).toBe('idle');
    expect(registered).toEqual([]);
    expect(events).toEqual([]);
  });

  it('a normal server: adopted as before', () => {
    const normal = server('normal');
    const { s, registered } = adopter(normal);
    burst(s);
    expect(db.prepare('SELECT COUNT(*) AS n FROM matches').get()).toEqual({ n: 1 });
    expect(registered).toEqual([TOKEN]);
  });
});

describe('test realm: the live pushes refuse a match on it', () => {
  let dir: string;
  let app: FastifyInstance;
  let feed: DemoFeed;
  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'testrealm-push-'));
    mkdirSync(join(dir, 'demos'));
    feed = new DemoFeed({ db, liveDir: join(dir, 'dlive'), demoDir: join(dir, 'demos'), freeBytes: () => 100e9 });
    app = Fastify();
    await app.register(cookie, { secret: 'x'.repeat(32) });
    await app.register(websocket);
    await app.register(replayRoutes, { db, replayDir: join(dir, 'replays'), liveDir: join(dir, 'rlive') });
    await app.register(demoLiveRoutes, { db, feed });
    await app.ready();
  });
  afterEach(async () => { feed.stop(); await app.close(); rmSync(dir, { recursive: true, force: true }); });

  const replayPush = () => app.inject({
    method: 'POST', url: '/api/replays/push',
    payload: { token: TOKEN, ordinal: 0, half: 1, offset: 0, started: 1_785_956_274, closed: false, data: Buffer.alloc(200).toString('base64') },
  });
  const demoPush = () => app.inject({
    method: 'POST', url: '/api/demos/push',
    headers: {
      'content-type': 'application/octet-stream', 'x-demo-token': TOKEN, 'x-demo-ordinal': '1',
      'x-demo-map': 'l4d_vs_hospital01_apartment', 'x-demo-offset': '0', 'x-demo-started': '1000',
    },
    payload: Buffer.alloc(10),
  });

  it('answers a live match on a test realm like an unknown token, and a normal one as before', async () => {
    const id = server('box');
    db.prepare("INSERT INTO matches (season_id, state, campaign, server_id, token) VALUES (1, 'live', 'no_mercy', ?, ?)").run(id, TOKEN);
    // Normal server: not a 404 (whatever the bytes make of it).
    expect((await replayPush()).statusCode).not.toBe(404);
    expect((await demoPush()).statusCode).not.toBe(404);
    // The same match, its box now a test realm (the flag set by hand; the
    // admin route would have refused it with the match live).
    db.prepare('UPDATE servers SET test_realm = 1 WHERE id = ?').run(id);
    const r = await replayPush();
    expect(r.statusCode).toBe(404);
    expect(r.json()).toEqual({ error: 'no live match for that token' });
    const d = await demoPush();
    expect(d.statusCode).toBe(404);
    expect(d.json()).toEqual({ error: 'no live match for that token' });
  });
});

describe('test realm: admin routes and what non-admins see', () => {
  const ADMIN = '76561199000000010';
  const MOD = '76561199000000011';
  const USER = '76561199000000012';
  let app: FastifyInstance;
  let realm: number;
  let normal: number;
  const cookies: Record<string, Record<string, string>> = {};
  beforeEach(async () => {
    app = await buildServer({
      config: loadConfig({}), db, orchestrator: stubOrchestrator(),
      serverCleaner: async () => {}, serverExec: async () => {},
    });
    cookies.admin = authedCookie(app, db, ADMIN);
    cookies.mod = authedCookie(app, db, MOD);
    cookies.user = authedCookie(app, db, USER);
    db.prepare('UPDATE players SET is_admin = 1 WHERE steamid = ?').run(ADMIN);
    db.prepare('UPDATE players SET is_mod = 1 WHERE steamid = ?').run(MOD);
    normal = server('Riverside #7', 27015);
    realm = server('Riverside #8', 27016);
    db.prepare('UPDATE servers SET retired = 1, enabled = 0 WHERE id = ?').run(realm);
  });
  afterEach(async () => { await app.close(); });

  const get = (url: string, who?: string) => app.inject({ method: 'GET', url, cookies: who ? cookies[who] : {} });
  const post = (url: string, payload: object, who?: string) => app.inject({ method: 'POST', url, payload, cookies: who ? cookies[who] : {} });

  it('GET /api/admin/test-realm: logged out 401, user 403, moderator 403, admin 200', async () => {
    expect((await get('/api/admin/test-realm')).statusCode).toBe(401);
    expect((await get('/api/admin/test-realm', 'user')).statusCode).toBe(403);
    expect((await get('/api/admin/test-realm', 'mod')).statusCode).toBe(403);
    const ok = await get('/api/admin/test-realm', 'admin');
    expect(ok.statusCode).toBe(200);
    // A retired box is a candidate, so #8 can be marked from here.
    expect(ok.json().candidates.map((c: { id: number }) => c.id)).toEqual([normal, realm]);
  });

  it('POST toggle: logged out 401, moderator 403 (flag unchanged), admin 200, audited quietly', async () => {
    expect((await post(`/api/admin/servers/${realm}/test-realm`, { on: true })).statusCode).toBe(401);
    expect((await post(`/api/admin/servers/${realm}/test-realm`, { on: true }, 'mod')).statusCode).toBe(403);
    expect(getServer(db, realm)!.test_realm).toBe(0);
    expect((await post(`/api/admin/servers/${realm}/test-realm`, { on: 'yes' }, 'admin')).statusCode).toBe(400);
    expect((await post('/api/admin/servers/999/test-realm', { on: true }, 'admin')).statusCode).toBe(404);
    const res = await post(`/api/admin/servers/${realm}/test-realm`, { on: true }, 'admin');
    expect(res.statusCode).toBe(200);
    expect(getServer(db, realm)!.test_realm).toBe(1);
    const audit = db.prepare("SELECT admin_id, target, detail FROM admin_actions WHERE action = 'server_test_realm'").all();
    expect(audit).toEqual([{ admin_id: ADMIN, target: String(realm), detail: '{"on":true}' }]);
    // Quiet: the admin feed (and so Discord) heard nothing.
    expect(events.filter((e) => e.kind === 'admin_action')).toEqual([]);
    const board = (await get('/api/admin/test-realm', 'admin')).json();
    expect(board.servers.map((s: { id: number }) => s.id)).toEqual([realm]);
    expect(board.servers[0].ignored).toEqual({ count: 0, lastAt: null });
    noteDropped(realm, Date.parse('2026-12-04T12:00:00Z'));
    noteDropped(realm, Date.parse('2026-12-04T12:00:05Z'));
    const again = (await get('/api/admin/test-realm', 'admin')).json();
    expect(again.servers[0].ignored).toEqual({ count: 2, lastAt: '2026-12-04T12:00:05.000Z' });
  });

  it('refuses to turn the flag on during a live or pending match', async () => {
    db.prepare("INSERT INTO matches (season_id, state, campaign, server_id, token) VALUES (1, 'live', 'no_mercy', ?, ?)").run(normal, TOKEN);
    const res = await post(`/api/admin/servers/${normal}/test-realm`, { on: true }, 'admin');
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toMatch(/match #\d+ is live/);
    expect(getServer(db, normal)!.test_realm).toBe(0);
    db.prepare("UPDATE matches SET state = 'configuring'").run();
    expect((await post(`/api/admin/servers/${normal}/test-realm`, { on: true }, 'admin')).statusCode).toBe(409);
  });

  it('a test realm cannot be put back in the pool', async () => {
    setTestRealm(db, normal, true);
    const res = await post(`/api/admin/servers/${normal}/enabled`, { enabled: true }, 'admin');
    expect(res.statusCode).toBe(409);
    expect(getServer(db, normal)!.enabled).toBe(0);
  });

  it('is in no staff list: the Live board servers, staff chat; and its chat drawer is a 404', async () => {
    db.prepare('UPDATE servers SET retired = 0 WHERE id = ?').run(realm);
    setTestRealm(db, realm, true);
    forceEnabled(realm);
    for (const who of ['admin', 'mod']) {
      const ov = (await get('/api/admin/overview', who)).json();
      expect(ov.servers.map((s: { id: number }) => s.id)).toEqual([normal]);
      const chat = (await get('/api/mod/chat/servers', who)).json();
      expect(JSON.stringify(chat)).not.toContain('Riverside #8');
      expect((await get(`/api/mod/chat/${realm}`, who)).statusCode).toBe(404);
      expect((await get(`/api/mod/chat/${realm}/players`, who)).statusCode).toBe(404);
      expect((await post(`/api/mod/chat/${realm}`, { to: 'all', message: 'hi' }, who)).statusCode).toBe(404);
    }
  });

  it('no public or player endpoint names it', async () => {
    db.prepare('UPDATE servers SET retired = 0 WHERE id = ?').run(realm);
    setTestRealm(db, realm, true);
    for (const url of ['/api/live', '/api/state', '/api/practice/status', '/api/maps', '/api/campaigns/custom']) {
      for (const who of [undefined, 'user', 'mod']) {
        const res = await get(url, who);
        expect(res.payload, `${url} as ${who ?? 'anonymous'}`).not.toContain('Riverside #8');
      }
    }
    expect(listTestRealm(db).servers.map((s) => s.id)).toEqual([realm]);
  });
});
