import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import { openDb, type DB } from '../src/db.js';
import { loadConfig } from '../src/config.js';
import { buildServer } from '../src/server.js';
import { addServer } from '../src/serverPool.js';
import { setSetting } from '../src/settings.js';
import { invalidateCampaignCache } from '../src/campaignRegistry.js';
import { adminSaferoomRoutes, type SaferoomControl } from '../src/routes/adminSaferoom.js';
import { SaferoomRunner } from '../src/saferoom/runner.js';
import { openNight, openGames, startNight as storeStartNight } from '../src/saferoom/store.js';
import { authedCookie, stubOrchestrator } from './helpers.js';

const ADMIN = '76561199000000001';
const MOD = '76561199000000002';
const PLAYER = '76561199000000003';
const GUEST = '76561199000000004';

let db: DB;
let app: FastifyInstance;
let runner: SaferoomRunner;
let control: SaferoomControl;
function makeSpies() {
  return {
    endGame: vi.fn<SaferoomControl['endGame']>(async () => {}),
    closeNight: vi.fn<SaferoomControl['closeNight']>(async () => {}),
    loadCampaign: vi.fn<SaferoomControl['loadCampaign']>(async () => ({ ok: true })),
    setSide: vi.fn<SaferoomControl['setSide']>(async () => {}),
  };
}
let spies: ReturnType<typeof makeSpies>;
const cookies: Record<string, Record<string, string>> = {};

beforeEach(async () => {
  db = openDb(':memory:');
  invalidateCampaignCache();
  // A real runner for start/add/view (no tick runs: rcon is never reached
  // because the boxes below are disabled until a test enables one), with the
  // slow or box-facing actions spied.
  runner = new SaferoomRunner({
    db, rcon: async () => { throw new Error('no box in this test'); },
    release: async () => true, restart: async () => true,
  });
  spies = makeSpies();
  control = {
    view: () => runner.view(),
    startNight: (by, games) => runner.startNight(by, games),
    addGame: (nightId, serverId) => runner.addGame(nightId, serverId),
    endGame: spies.endGame, closeNight: spies.closeNight, loadCampaign: spies.loadCampaign, setSide: spies.setSide,
  };
  app = Fastify();
  await app.register(cookie, { secret: 'x'.repeat(32) });
  await app.register(adminSaferoomRoutes, { db, runner: control });
  for (const s of [ADMIN, MOD, PLAYER]) cookies[s] = authedCookie(app, db, s);
  db.prepare('UPDATE players SET is_admin = 1 WHERE steamid = ?').run(ADMIN);
  db.prepare('UPDATE players SET is_mod = 1 WHERE steamid = ?').run(MOD);
});
afterEach(async () => {
  await runner.idle();
  await app.close();
});

const get = (as?: string) => app.inject({ method: 'GET', url: '/api/admin/saferoom', cookies: as ? cookies[as] : undefined });
const post = (url: string, as: string, payload: object = {}) =>
  app.inject({ method: 'POST', url: `/api/admin/saferoom${url}`, cookies: cookies[as], payload });
const audit = (action: string) => db.prepare('SELECT admin_id, target, detail FROM admin_actions WHERE action = ?').all(action) as
  { admin_id: string; target: string; detail: string }[];

describe('Saferoom admin routes', () => {
  it('are staff only', async () => {
    expect((await get()).statusCode).toBe(401);
    expect((await get(PLAYER)).statusCode).toBe(403);
    expect((await post('/start', PLAYER, { games: 1 })).statusCode).toBe(403);
    expect((await post('/close', PLAYER)).statusCode).toBe(403);
    expect((await post('/side', PLAYER, { steamid: GUEST, side: 'a' })).statusCode).toBe(403);
    expect((await get(MOD)).statusCode).toBe(200);
    expect(openNight(db)).toBeNull();
  });

  it('GET with no night: view null, enabled boxes with free, the pool campaigns mirrors last', async () => {
    const aId = addServer(db, { name: 'Riverside #5', host: '10.0.0.5', port: 27015, rconPort: 27015, rconPassword: 'x' });
    const bId = addServer(db, { name: 'Riverside #6', host: '10.0.0.6', port: 27015, rconPort: 27015, rconPassword: 'x' });
    const offId = addServer(db, { name: 'Off box', host: '10.0.0.7', port: 27015, rconPort: 27015, rconPassword: 'x' });
    db.prepare('UPDATE servers SET enabled = 1').run();
    db.prepare('UPDATE servers SET enabled = 0 WHERE id = ?').run(offId);
    db.prepare("UPDATE servers SET status = 'reserved' WHERE id = ?").run(bId);
    setSetting(db, 'map_pool', JSON.stringify(['no_mercy_mirror', 'dead_air', 'no_such_campaign', 'no_mercy']));
    const res = await get(ADMIN);
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.view).toBeNull();
    expect(body.boxes).toEqual([
      { id: aId, name: 'Riverside #5', free: true },
      { id: bId, name: 'Riverside #6', free: false },
    ]);
    const slugs = (body.campaigns as { slug: string; name: string }[]).map((c) => c.slug);
    expect(slugs).toEqual(['dead_air', 'no_mercy', 'no_mercy_mirror']);
    expect(slugs).not.toContain('no_such_campaign');
    expect(body.campaigns[0].name).toBeTruthy();
    expect(body.maxGames).toBe(4);
    setSetting(db, 'saferoom_max_games', '6');
    expect((await get(ADMIN)).json().maxGames).toBe(6);
  });

  it('a box a Saferoom game holds is not free', async () => {
    const aId = addServer(db, { name: 'Riverside #5', host: '10.0.0.5', port: 27015, rconPort: 27015, rconPassword: 'x' });
    db.prepare('UPDATE servers SET enabled = 1').run();
    const night = storeStartNight(db, ADMIN, 1);
    db.prepare('UPDATE saferoom_games SET server_id = ? WHERE night_id = ?').run(aId, night.id);
    expect((await get(ADMIN)).json().boxes).toEqual([{ id: aId, name: 'Riverside #5', free: false }]);
  });

  it('start opens a night with that many games, then GET shows them; a second start is 409 night_open', async () => {
    const res = await post('/start', MOD, { games: 2 });
    expect(res.statusCode).toBe(200);
    const view = (await get(MOD)).json().view;
    expect(view.games.map((g: { number: number; state: string }) => g.number)).toEqual([1, 2]);
    expect(view.password).toMatch(/^[a-z0-9]{8}$/);
    expect(audit('saferoom_start')).toEqual([{ admin_id: MOD, target: String(view.nightId), detail: '{"games":2}' }]);
    const again = await post('/start', ADMIN, { games: 1 });
    expect(again.statusCode).toBe(409);
    expect(again.json().error).toBe('night_open');
  });

  it('start refuses a bad game count', async () => {
    for (const games of [0, 7, 1.5, '2', undefined]) {
      expect((await post('/start', ADMIN, { games })).statusCode, String(games)).toBe(400);
    }
    expect(openNight(db)).toBeNull();
  });

  it('add game: 404 without a night, 409 max_games at the cap, 400 for an unknown box', async () => {
    expect((await post('/games', ADMIN)).statusCode).toBe(404);
    setSetting(db, 'saferoom_max_games', '2');
    await post('/start', ADMIN, { games: 1 });
    const added = await post('/games', ADMIN, {});
    expect(added.statusCode).toBe(200);
    expect(openGames(db, openNight(db)!.id)).toHaveLength(2);
    expect(audit('saferoom_add_game')).toHaveLength(1);
    const full = await post('/games', ADMIN, {});
    expect(full.statusCode).toBe(409);
    expect(full.json().error).toBe('max_games');
    setSetting(db, 'saferoom_max_games', '3');
    expect((await post('/games', ADMIN, { serverId: 9999 })).statusCode).toBe(400);
    expect((await post('/games', ADMIN, { serverId: 'x' })).statusCode).toBe(400);
  });

  it('end game hands it to the runner as a staff end; an unknown game is 404', async () => {
    await post('/start', ADMIN, { games: 1 });
    const g = openGames(db, openNight(db)!.id)[0]!;
    expect((await post(`/games/${g.id + 50}/end`, ADMIN)).statusCode).toBe(404);
    const res = await post(`/games/${g.id}/end`, ADMIN);
    expect(res.statusCode).toBe(200);
    expect(spies.endGame).toHaveBeenCalledWith(g.id, 'staff');
    expect(audit('saferoom_end_game')).toHaveLength(1);
  });

  it('load campaign passes the slug through and maps the refusals', async () => {
    await post('/start', ADMIN, { games: 1 });
    const g = openGames(db, openNight(db)!.id)[0]!;
    expect((await post(`/games/${g.id}/campaign`, ADMIN, {})).statusCode).toBe(400);
    expect((await post(`/games/${g.id}/campaign`, ADMIN, { slug: 'dead_air' })).statusCode).toBe(200);
    expect(spies.loadCampaign).toHaveBeenCalledWith(g.id, 'dead_air');
    spies.loadCampaign.mockResolvedValueOnce({ ok: false, error: 'live' });
    const live = await post(`/games/${g.id}/campaign`, ADMIN, { slug: 'dead_air' });
    expect(live.statusCode).toBe(409);
    expect(live.json().error).toBe('live');
    spies.loadCampaign.mockResolvedValueOnce({ ok: false, error: 'unknown_campaign' });
    expect((await post(`/games/${g.id}/campaign`, ADMIN, { slug: 'nope' })).statusCode).toBe(400);
    expect(audit('saferoom_load_campaign')).toHaveLength(3);
  });

  it('side change calls the runner; bad input is 400, no night 404, unknown person 400', async () => {
    expect((await post('/side', ADMIN, { steamid: GUEST, side: 'a' })).statusCode).toBe(404);
    await post('/start', ADMIN, { games: 1 });
    const g = openGames(db, openNight(db)!.id)[0]!;
    const res = await post('/side', MOD, { steamid: GUEST, side: 'b', gameId: g.id });
    expect(res.statusCode).toBe(200);
    expect(spies.setSide).toHaveBeenCalledWith(GUEST, 'b', g.id);
    await post('/side', MOD, { steamid: GUEST, side: null });
    expect(spies.setSide).toHaveBeenLastCalledWith(GUEST, null, undefined);
    expect(audit('saferoom_side')).toHaveLength(2);
    expect((await post('/side', MOD, { steamid: 'nope', side: 'a' })).statusCode).toBe(400);
    expect((await post('/side', MOD, { steamid: GUEST, side: 'c' })).statusCode).toBe(400);
    expect((await post('/side', MOD, { steamid: GUEST, side: 'a', gameId: -1 })).statusCode).toBe(400);
    spies.setSide.mockRejectedValueOnce(new Error('unknown_person'));
    expect((await post('/side', MOD, { steamid: GUEST, side: 'a' })).statusCode).toBe(400);
  });

  it('close hands the night to the runner as a staff close; no night is 404', async () => {
    expect((await post('/close', ADMIN)).statusCode).toBe(404);
    await post('/start', ADMIN, { games: 1 });
    const res = await post('/close', ADMIN);
    expect(res.statusCode).toBe(200);
    expect(spies.closeNight).toHaveBeenCalledWith('staff');
    expect(audit('saferoom_close')).toHaveLength(1);
  });
});

describe('Saferoom wiring in buildServer', () => {
  it('serves the panel and opens a night through the real runner', async () => {
    const d = openDb(':memory:');
    const srv = await buildServer({ config: loadConfig({}), db: d, orchestrator: stubOrchestrator(), serverCleaner: async () => {}, serverExec: async () => {} });
    try {
      const c = authedCookie(srv, d, ADMIN);
      d.prepare('UPDATE players SET is_admin = 1 WHERE steamid = ?').run(ADMIN);
      const first = await srv.inject({ method: 'GET', url: '/api/admin/saferoom', cookies: c });
      expect(first.statusCode).toBe(200);
      expect(first.json().view).toBeNull();
      expect((await srv.inject({ method: 'POST', url: '/api/admin/saferoom/start', cookies: c, payload: { games: 1 } })).statusCode).toBe(200);
      expect((await srv.inject({ method: 'GET', url: '/api/admin/saferoom', cookies: c })).json().view.games).toHaveLength(1);
    } finally {
      await srv.close();
    }
  });
});
