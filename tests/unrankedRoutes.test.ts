import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { openDb, type DB } from '../src/db.js';
import { loadConfig } from '../src/config.js';
import { buildServer } from '../src/server.js';
import { setSetting } from '../src/settings.js';
import { UNRANKED_OFF } from '../src/matchmaker.js';
import { authedCookie, stubOrchestrator } from './helpers.js';

/** The site's side of the Unranked queue (Task 8): join and leave by mode,
 *  the public queue's Unranked block, and staff removal from one queue. */

const A = '76561198000000501';
const STAFF = '76561198000000509';

let db: DB;
let app: FastifyInstance;

beforeEach(async () => {
  db = openDb(':memory:');
  app = await buildServer({ config: loadConfig({}), db, orchestrator: stubOrchestrator(), serverExec: async () => {} });
  setSetting(db, 'unranked_queue_enabled', '1');
});
afterEach(async () => { await app.close(); });

const post = (url: string, cookies: Record<string, string>, payload?: object) =>
  app.inject({ method: 'POST', url, cookies, payload });
const state = async (cookies: Record<string, string>) =>
  (await app.inject({ method: 'GET', url: '/api/state', cookies })).json();

describe('unranked queue routes', () => {
  it('joins and leaves unranked by mode', async () => {
    const ca = authedCookie(app, db, A);
    expect((await post('/api/queue/join', ca, { mode: 'unranked' })).statusCode).toBe(200);
    let s = await state(ca);
    expect(s.unrankedQueue.joined).toBe(true);
    expect(s.queue.joined).toBe(false);

    expect((await post('/api/queue/leave', ca, { mode: 'unranked' })).statusCode).toBe(200);
    s = await state(ca);
    expect(s.unrankedQueue.joined).toBe(false);
    expect(s.queue.joined).toBe(false);
  });

  it('refuses a bad mode with 400', async () => {
    const ca = authedCookie(app, db, A);
    for (const url of ['/api/queue/join', '/api/queue/leave']) {
      const res = await post(url, ca, { mode: 'casual' });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toEqual({ error: 'mode must be ranked or unranked' });
    }
    const s = await state(ca);
    expect(s.queue.joined).toBe(false);
    expect(s.unrankedQueue.joined).toBe(false);
  });

  it('refuses an unranked join while the switch is off with 409 and UNRANKED_OFF', async () => {
    setSetting(db, 'unranked_queue_enabled', '0');
    const ca = authedCookie(app, db, A);
    const res = await post('/api/queue/join', ca, { mode: 'unranked' });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe(UNRANKED_OFF);
  });

  it('GET /api/queue has unranked null while off and the public block while on', async () => {
    const ca = authedCookie(app, db, A);
    expect((await post('/api/queue/join', ca, { mode: 'unranked' })).statusCode).toBe(200);
    const on = (await app.inject({ method: 'GET', url: '/api/queue' })).json();
    expect(on.unranked).toEqual({
      count: 1, players: [{ steamid: A, name: `p${A.slice(-3)}`, avatar: null }], phase: null, duos: [],
    });
    // The ranked block is the ranked queue only.
    expect(on.count).toBe(0);

    setSetting(db, 'unranked_queue_enabled', '0');
    const off = (await app.inject({ method: 'GET', url: '/api/queue' })).json();
    expect(off.unranked).toBeNull();
  });

  it('staff remove takes a player out of unranked only', async () => {
    const ca = authedCookie(app, db, A);
    const cs = authedCookie(app, db, STAFF);
    db.prepare('UPDATE players SET is_mod = 1 WHERE steamid = ?').run(STAFF);
    expect((await post('/api/queue/join', ca)).statusCode).toBe(200);
    expect((await post('/api/queue/join', ca, { mode: 'unranked' })).statusCode).toBe(200);

    expect((await post('/api/admin/queue/remove', cs, { steamid: A, mode: 'unranked' })).statusCode).toBe(200);
    const s = await state(ca);
    expect(s.unrankedQueue.joined).toBe(false);
    expect(s.queue.joined).toBe(true);

    const bad = await post('/api/admin/queue/remove', cs, { steamid: A, mode: 'nope' });
    expect(bad.statusCode).toBe(400);
    expect((await state(ca)).queue.joined).toBe(true);
  });

  it('the admin overview sends no unranked queue while the switch is off', async () => {
    const cs = authedCookie(app, db, STAFF);
    db.prepare('UPDATE players SET is_mod = 1 WHERE steamid = ?').run(STAFF);
    expect((await app.inject({ method: 'GET', url: '/api/admin/overview', cookies: cs })).json().unrankedQueue).toEqual([]);
    setSetting(db, 'unranked_queue_enabled', '0');
    expect((await app.inject({ method: 'GET', url: '/api/admin/overview', cookies: cs })).json().unrankedQueue).toBeNull();
  });

  it('the admin overview lists the unranked queue and each pop\'s mode', async () => {
    const ca = authedCookie(app, db, A);
    const cs = authedCookie(app, db, STAFF);
    db.prepare('UPDATE players SET is_mod = 1 WHERE steamid = ?').run(STAFF);
    expect((await post('/api/queue/join', ca, { mode: 'unranked' })).statusCode).toBe(200);
    const o = (await app.inject({ method: 'GET', url: '/api/admin/overview', cookies: cs })).json();
    expect(o.unrankedQueue.map((p: { steamid: string }) => p.steamid)).toEqual([A]);
    expect(o.queue).toEqual([]);
  });
});
