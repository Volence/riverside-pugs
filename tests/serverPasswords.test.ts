import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { openDb, type DB } from '../src/db.js';
import { loadConfig } from '../src/config.js';
import { buildServer } from '../src/server.js';
import { addServer, getServer, type ServerRow } from '../src/serverPool.js';
import { subscribeAdminEvents, type AdminEvent } from '../src/adminFeed.js';
import { setTestRealm } from '../src/testRealm.js';
import { idlePasswordFor, parseIdlePassword, setIdlePassword, type PasswordRcon } from '../src/serverPasswords.js';
import { makeServerCleaner, type CleanerRcon } from '../src/serverCleaner.js';
import { authedCookie, stubOrchestrator } from './helpers.js';

const PW = 'riverGate-7';
const ADMIN = '76561199000000020';
const MOD = '76561199000000021';
const USER = '76561199000000022';

/** A fake box: remembers sv_password, logs every command. */
function fakeBox(initial = 'fromSecrets') {
  const box = { value: initial, log: [] as string[], fail: null as Error | null, calls: 0 };
  const rcon: PasswordRcon = {
    exec: async (cmd) => {
      box.log.push(cmd);
      if (box.fail) throw box.fail;
      const set = /^sv_password "(.*)"$/.exec(cmd);
      if (set) { box.value = set[1]; return ''; }
      if (cmd === 'sv_password') return `"sv_password" = "${box.value}" ( def. "" )`;
      return '';
    },
  };
  const passwordRcon = async <T>(_s: ServerRow, fn: (r: PasswordRcon) => Promise<T>): Promise<T> => { box.calls += 1; return fn(rcon); };
  return { box, passwordRcon };
}

let db: DB;
let app: FastifyInstance;
let box: ReturnType<typeof fakeBox>['box'];
let id: number;
let realm: number;
let events: AdminEvent[];
let unsub: () => void;
const cookies: Record<string, Record<string, string>> = {};

beforeEach(async () => {
  db = openDb(':memory:');
  const fake = fakeBox();
  box = fake.box;
  app = await buildServer({
    config: loadConfig({}), db, orchestrator: stubOrchestrator(),
    serverCleaner: async () => {}, serverExec: async () => {}, passwordRcon: fake.passwordRcon,
  });
  cookies.admin = authedCookie(app, db, ADMIN);
  cookies.mod = authedCookie(app, db, MOD);
  cookies.user = authedCookie(app, db, USER);
  db.prepare('UPDATE players SET is_admin = 1 WHERE steamid = ?').run(ADMIN);
  db.prepare('UPDATE players SET is_mod = 1 WHERE steamid = ?').run(MOD);
  id = addServer(db, { name: 'Dallas', host: '10.0.0.1', port: 27015, rconPort: 27015, rconPassword: 'x' });
  realm = addServer(db, { name: 'Riverside #8', host: '10.0.0.2', port: 27016, rconPort: 27016, rconPassword: 'x' });
  setTestRealm(db, realm, true);
  events = [];
  unsub = subscribeAdminEvents((e) => { events.push(e); });
});
afterEach(async () => { unsub(); await app.close(); vi.restoreAllMocks(); });

const get = (url: string, who?: string) => app.inject({ method: 'GET', url, cookies: who ? cookies[who] : {} });
const post = (url: string, payload: object, who?: string) => app.inject({ method: 'POST', url, payload, cookies: who ? cookies[who] : {} });
const save = (sid: number, password: unknown, who = 'admin') => post(`/api/admin/servers/${sid}/idle-password`, { password }, who);

describe('standing join password: validation', () => {
  it('takes srcds-safe values of 3 to 32 characters, and empty to clear', () => {
    expect(parseIdlePassword('dung3d')).toEqual({ ok: true, value: 'dung3d' });
    expect(parseIdlePassword(' a.b-c_d ')).toEqual({ ok: true, value: 'a.b-c_d' });
    expect(parseIdlePassword('')).toEqual({ ok: true, value: null });
    expect(parseIdlePassword(null)).toEqual({ ok: true, value: null });
    for (const bad of ['ab', 'x'.repeat(33), 'two words', 'quo"te', 'semi;colon', 'sla/sh', 'co:lon', 'br{ace}', 'new\nline', 42]) {
      expect(parseIdlePassword(bad).ok, String(bad)).toBe(false);
    }
  });
});

describe('standing join password: who may see and change it', () => {
  it('GET: logged out 401, user 403, moderator 403, admin 200', async () => {
    setIdlePassword(db, id, PW);
    expect((await get('/api/admin/server-passwords')).statusCode).toBe(401);
    expect((await get('/api/admin/server-passwords', 'user')).statusCode).toBe(403);
    const mod = await get('/api/admin/server-passwords', 'mod');
    expect(mod.statusCode).toBe(403);
    expect(mod.payload).not.toContain(PW);
    const ok = await get('/api/admin/server-passwords', 'admin');
    expect(ok.statusCode).toBe(200);
    expect(ok.json().servers).toEqual([{ id, idlePassword: PW }, { id: realm, idlePassword: null }]);
  });

  it('POST: logged out 401, moderator 403 (nothing saved), bad value 400, unknown server 404', async () => {
    expect((await save(id, PW, '')).statusCode).toBe(401);
    expect((await save(id, PW, 'mod')).statusCode).toBe(403);
    expect((await save(id, PW, 'user')).statusCode).toBe(403);
    expect(idlePasswordFor(db, id)).toBeNull();
    const bad = await save(id, 'has space');
    expect(bad.statusCode).toBe(400);
    expect((await save(999, PW)).statusCode).toBe(404);
    expect((await post(`/api/admin/servers/${id}/idle-password/read`, {}, 'mod')).statusCode).toBe(403);
  });
});

describe('standing join password: saving and setting it on the box', () => {
  it('on an idle box: saved, set over rcon with rcon logging off around it, and read back', async () => {
    const res = await save(id, PW);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ ok: true, applied: true });
    expect(res.json().note).toMatch(/^Saved and set on the box/);
    expect(idlePasswordFor(db, id)).toBe(PW);
    expect(box.log).toEqual(['sv_rcon_log 0', `sv_password "${PW}"`, 'sv_rcon_log 1', 'sv_password']);
    // The reply never carries the value.
    expect(res.payload).not.toContain(PW);
  });

  it('with a live or pending match on it: saved, the box left alone, and the reply says when it will be set', async () => {
    for (const state of ['live', 'configuring']) {
      db.prepare('DELETE FROM matches').run();
      const m = Number(db.prepare("INSERT INTO matches (season_id, state, campaign, server_id, token) VALUES (1, ?, 'no_mercy', ?, ?)")
        .run(state, id, 'd'.repeat(32)).lastInsertRowid);
      box.calls = 0;
      const res = await save(id, PW);
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ ok: true, applied: false });
      expect(res.json().note).toBe(`Saved. Not set on the box now (match #${m} is ${state} on it); it is set when the server is next released.`);
      expect(box.calls).toBe(0);
      expect(idlePasswordFor(db, id)).toBe(PW);
    }
    // And Read from box refuses: under a match sv_password is the match's own.
    const read = await post(`/api/admin/servers/${id}/idle-password/read`, {}, 'admin');
    expect(read.statusCode).toBe(409);
  });

  it('with a hold on it (a side game): saved only', async () => {
    db.prepare("INSERT INTO side_games (server_id, token, password) VALUES (?, 'tok', 'pw')").run(id);
    box.calls = 0;
    const res = await save(id, PW);
    expect(res.json()).toMatchObject({ applied: false });
    expect(res.json().note).toContain('a side game holds it');
    expect(box.calls).toBe(0);
  });

  it('with a hold on it (a Saferoom game): saved only, named as such', async () => {
    const night = Number(db.prepare("INSERT INTO saferoom_nights (started_by, password) VALUES (?, 'pw')").run(ADMIN).lastInsertRowid);
    db.prepare('INSERT INTO saferoom_games (night_id, number, server_id) VALUES (?, 1, ?)').run(night, id);
    box.calls = 0;
    const res = await save(id, PW);
    expect(res.json()).toMatchObject({ applied: false });
    expect(res.json().note).toContain('a Saferoom game holds it');
    expect(box.calls).toBe(0);
  });

  it('an unreachable box: saved, and neither the reply nor the server log carries the value', async () => {
    box.fail = new Error(`rcon timeout waiting on: sv_password "${PW}"`);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await save(id, PW);
    expect(res.json()).toMatchObject({ ok: true, applied: false });
    expect(res.payload).not.toContain(PW);
    const logged = errors.mock.calls.map((c) => c.map(String).join(' ')).join('\n');
    expect(logged).toContain('could not set the password on Dallas');
    expect(logged).not.toContain(PW);
  });

  it('empty clears it without touching the box', async () => {
    setIdlePassword(db, id, PW);
    box.calls = 0;
    const res = await save(id, '');
    expect(res.json()).toMatchObject({ ok: true, applied: false });
    expect(idlePasswordFor(db, id)).toBeNull();
    expect(box.calls).toBe(0);
  });

  it('Read from box stores what an idle box has', async () => {
    const res = await post(`/api/admin/servers/${id}/idle-password/read`, {}, 'admin');
    expect(res.statusCode).toBe(200);
    expect(res.payload).not.toContain('fromSecrets');
    expect(idlePasswordFor(db, id)).toBe('fromSecrets');
  });

  it('is audited without the value and never posted to the admin feed (so never to Discord)', async () => {
    await save(id, PW);
    await post(`/api/admin/servers/${id}/idle-password/read`, {}, 'admin');
    const rows = db.prepare("SELECT action, target, detail FROM admin_actions WHERE action = 'server_idle_password'").all() as { detail: string }[];
    expect(rows).toHaveLength(2);
    for (const r of rows) expect(r.detail).not.toContain(PW);
    expect(JSON.stringify(rows)).not.toContain('fromSecrets');
    expect(JSON.stringify(events)).not.toContain(PW);
    expect(events.filter((e) => e.kind === 'admin_action')).toEqual([]);
  });
});

describe('standing join password: in no other response', () => {
  it('not in the staff overview, the live board, chat lists, public pages or the audit log reply', async () => {
    setIdlePassword(db, id, PW);
    setIdlePassword(db, realm, `${PW}x`);
    const urls = ['/api/admin/overview', '/api/admin/live', '/api/mod/chat/servers', '/api/live', '/api/state',
      '/api/practice/status', '/api/admin/audit', '/api/maps'];
    for (const url of urls) {
      for (const who of [undefined, 'user', 'mod', 'admin']) {
        const res = await get(url, who);
        expect(res.payload, `${url} as ${who ?? 'anonymous'}`).not.toContain(PW);
      }
    }
    // The admin-only Test realm group carries the test realm's own, for its row.
    const tr = await get('/api/admin/test-realm', 'admin');
    expect(tr.json().servers[0].idlePassword).toBe(`${PW}x`);
    expect((await get('/api/admin/test-realm', 'mod')).statusCode).toBe(403);
  });
});

describe('standing join password: set again at every release', () => {
  function scripted(script: Array<{ log: string[]; exec?: (cmd: string) => Promise<string> }>) {
    let n = 0;
    return (): CleanerRcon => {
      const me = script[n++];
      return {
        connect: async () => { me.log.push('connect'); },
        exec: me.exec ?? (async (cmd) => { me.log.push(`exec ${cmd}`); return ''; }),
        send: async (cmd) => { me.log.push(`send ${cmd}`); },
        waitClosed: async () => true,
        close: () => { me.log.push('close'); },
      };
    };
  }

  it('after exec secrets.cfg, the site\'s value is set and read back on the fresh connection', async () => {
    const first = { log: [] as string[] };
    let value = 'fromSecrets';
    const second = {
      log: [] as string[],
      exec: async (cmd: string) => {
        second.log.push(cmd);
        const m = /^sv_password "(.*)"$/.exec(cmd);
        if (m) value = m[1];
        return cmd === 'sv_password' ? `"sv_password" = "${value}"` : '';
      },
    };
    const clean = makeServerCleaner({ rcon: scripted([first, second]), resetMap: () => 'm', dropWaitMs: 1 });
    await clean({ ...getServer(db, id)!, idle_password: PW }, null, { teardown: false } as never);
    expect(first.log).toContain('send exec secrets.cfg');
    expect(second.log).toEqual(['connect', 'sv_rcon_log 0', `sv_password "${PW}"`, 'sv_rcon_log 1', 'sv_password', 'sv_password', 'close']);
    expect(value).toBe(PW);
  });

  it('with no value saved, the release is exactly as before', async () => {
    const first = { log: [] as string[] };
    const second = { log: [] as string[], exec: async (cmd: string) => { second.log.push(cmd); return '"sv_password" = "x"'; } };
    const clean = makeServerCleaner({ rcon: scripted([first, second]), resetMap: () => 'm', dropWaitMs: 1 });
    await clean(getServer(db, id)!, null, { teardown: false } as never);
    expect(second.log).toEqual(['connect', 'sv_password', 'close']);
  });
});
