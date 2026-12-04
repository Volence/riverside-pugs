import { beforeEach, describe, expect, it } from 'vitest';
import { openDb } from '../src/db.js';
import { buildServer } from '../src/server.js';
import { loadConfig } from '../src/config.js';
import { authedCookie, stubOrchestrator } from './helpers.js';

const ADMIN = '76561198000000009';
const USER = '76561198000000010';
const MOD = '76561198000000011';
const URL = '/api/admin/balance/alt-scoring';

describe('GET /api/admin/balance/alt-scoring', () => {
  let db: ReturnType<typeof openDb>;
  beforeEach(() => {
    db = openDb(':memory:');
    db.prepare("INSERT INTO seasons (name) VALUES ('t')").run();
    db.prepare("INSERT INTO matches (id, season_id, state, campaign, winner) VALUES (1, 1, 'completed', 'c_test', 'a')").run();
    db.prepare("INSERT INTO match_rounds (match_id, ordinal, half, surv_team, score) VALUES (1, 0, 1, 'a', 400)").run();
    db.prepare(`INSERT INTO match_round_alt (match_id, ordinal, half, rule, surv_team, walk, tank, door, walk_mult, door_mult,
        ws, wt, wr, ts, tt, tr, ds, dt, dr, tank_pct, tank_by, tanks, survivors_in, source)
      VALUES (1, 0, 1, 'hr1', 'a', 300, 50, 30, 1, 1, 200, 0, 0, 0, 0, 0, 0, 0, 0, NULL, NULL, 0, 4, 'dump')`).run();
  });

  const server = () => buildServer({ config: loadConfig({}), db, orchestrator: stubOrchestrator(), serverCleaner: async () => {}, serverExec: async () => {} });

  it('refuses without a session', async () => {
    const a = await server();
    expect((await a.inject({ method: 'GET', url: URL })).statusCode).toBe(401);
  });

  it('refuses a non-admin', async () => {
    const a = await server();
    const cookies = await authedCookie(a, db, USER);
    expect((await a.inject({ method: 'GET', url: URL, cookies })).statusCode).toBe(403);
  });

  it('returns the hr1 report to an admin, exactly as before hr2', async () => {
    const a = await server();
    const cookies = await authedCookie(a, db, ADMIN);
    db.prepare('UPDATE players SET is_admin = 1 WHERE steamid = ?').run(ADMIN);
    const res = await a.inject({ method: 'GET', url: `${URL}?rule=hr1`, cookies });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.summary).toEqual({ matchesWithData: 1, complete: 1, differentWinner: 0, share: { walk: 300 / 380, tank: 50 / 380, door: 30 / 380 },
      // The fixture's stored parts are not its raw components' own.
      mismatchedHalves: 1 });
    expect(body.maps).toEqual([]);
    expect(body.matches).toHaveLength(1);
    expect(body.matches[0]).toMatchObject({ id: 1, campaign: 'c_test', altA: 380, altB: 0, altWinner: 'a', complete: true, differs: false, counted: true });
    expect(body.matches[0].halves[0]).toMatchObject({ ordinal: 0, half: 1, map: '', real: 400, total: 380, mismatch: true,
      // Recorded without the health curve.
      curve: null, tankOpen: null, tankClose: null });
  });

  it('returns the health curve and tank window of a half', async () => {
    const curve = [100, 95, 95, 90, 90, 90, 90, 61, 61, 61, 61, 60, 58, 58, 58, 58, 55, 55, 55, -1, -1];
    db.prepare("UPDATE match_round_alt SET curve = ?, tank_open = 30, tank_close = 35 WHERE match_id = 1").run(curve.join(','));
    const a = await server();
    const cookies = await authedCookie(a, db, ADMIN);
    db.prepare('UPDATE players SET is_admin = 1 WHERE steamid = ?').run(ADMIN);
    const res = await a.inject({ method: 'GET', url: `${URL}?rule=hr1`, cookies });
    expect(res.statusCode).toBe(200);
    expect(res.json().matches[0].halves[0]).toMatchObject({ curve, tankOpen: 30, tankClose: 35, total: 380 });
  });

  it('defaults to hr2, where a server-computed row wins over recalculating the hr1 row', async () => {
    const a = await server();
    const cookies = await authedCookie(a, db, ADMIN);
    db.prepare('UPDATE players SET is_admin = 1 WHERE steamid = ?').run(ADMIN);
    const empty = await a.inject({ method: 'GET', url: URL, cookies });
    expect(empty.statusCode).toBe(200);
    // The fixture's only match has an hr1 row on a map with no known length: listed, recalculated, unavailable.
    expect(empty.json()).toMatchObject({
      rule: 'hr2',
      summary: { matchesWithData: 0, complete: 0, recalculated: { matchesWithData: 1, complete: 0 } },
      maps: [],
    });
    expect(empty.json().matches[0].halves[0]).toMatchObject({ recalculated: null, total: null });
    db.prepare(`INSERT INTO match_round_alt (match_id, ordinal, half, rule, surv_team, walk, tank, door, walk_mult, door_mult,
        ws, wt, wr, ts, tt, tr, ds, dt, dr, tank_pct, tank_by, tanks, survivors_in, source, map_len, walk_pool, tank_dmg, tank_dmg_pts)
      VALUES (1, 0, 1, 'hr2', 'a', 494, 0, 0, 1, 1, 255, 0, 0, 0, 0, 0, 0, 0, 0, NULL, NULL, 0, 0, 'dump', 25983, 987.35, 0, 0)`).run();
    for (const url of [URL, `${URL}?rule=hr2`]) {
      const res = await a.inject({ method: 'GET', url, cookies });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ rule: 'hr2', summary: { matchesWithData: 1, complete: 1, mismatchedHalves: 0 } });
      expect(res.json().matches[0]).toMatchObject({ altA: 494, hr1A: 350, recalculated: false, halves: [{ recalculated: false, walk: 494, mapLen: 25983, walkPool: 987.35, hr1Total: 350, mismatch: false }] });
    }
  });

  it('refuses an unknown rule', async () => {
    const a = await server();
    const cookies = await authedCookie(a, db, ADMIN);
    db.prepare('UPDATE players SET is_admin = 1 WHERE steamid = ?').run(ADMIN);
    expect((await a.inject({ method: 'GET', url: `${URL}?rule=hr3`, cookies })).statusCode).toBe(400);
  });
});

describe('/api/admin/balance/alt-scoring/mode (health-run scoring real mode)', () => {
  let db: ReturnType<typeof openDb>;
  beforeEach(() => { db = openDb(':memory:'); });
  const server = () => buildServer({ config: loadConfig({}), db, orchestrator: stubOrchestrator(), serverCleaner: async () => {}, serverExec: async () => {} });
  const M = `${URL}/mode`;

  it('admins read and set it; anything but off, selected or all_pugs is refused; others are refused', async () => {
    const a = await server();
    expect((await a.inject({ method: 'GET', url: M })).statusCode).toBe(401);
    const user = await authedCookie(a, db, USER);
    expect((await a.inject({ method: 'POST', url: M, cookies: user, payload: { mode: 'all_pugs' } })).statusCode).toBe(403);
    expect((await a.inject({ method: 'GET', url: M, cookies: user })).statusCode).toBe(403);
    const cookies = await authedCookie(a, db, ADMIN);
    db.prepare('UPDATE players SET is_admin = 1 WHERE steamid = ?').run(ADMIN);
    expect((await a.inject({ method: 'GET', url: M, cookies })).json()).toEqual({ mode: 'off' });
    expect((await a.inject({ method: 'POST', url: M, cookies, payload: { mode: 'on' } })).statusCode).toBe(400);
    const set = await a.inject({ method: 'POST', url: M, cookies, payload: { mode: 'all_pugs' } });
    expect(set.statusCode).toBe(200);
    expect(set.json()).toEqual({ mode: 'all_pugs' });
    expect((await a.inject({ method: 'GET', url: M, cookies })).json()).toEqual({ mode: 'all_pugs' });
    expect(db.prepare("SELECT action, detail FROM admin_actions WHERE action = 'health_run_mode'").all())
      .toEqual([{ action: 'health_run_mode', detail: JSON.stringify({ from: 'off', to: 'all_pugs' }) }]);
    expect((await a.inject({ method: 'POST', url: M, cookies, payload: { mode: 'selected' } })).json()).toEqual({ mode: 'selected' });
  });

  it('a moderator may set every position, including all_pugs, and is audited as the actor', async () => {
    const a = await server();
    const mod = await authedCookie(a, db, MOD);
    db.prepare('UPDATE players SET is_mod = 1 WHERE steamid = ?').run(MOD);
    for (const mode of ['selected', 'all_pugs', 'off']) {
      const r = await a.inject({ method: 'POST', url: M, cookies: mod, payload: { mode } });
      expect(r.statusCode).toBe(200);
      expect(r.json()).toEqual({ mode });
    }
    expect(db.prepare("SELECT admin_id, detail FROM admin_actions WHERE action = 'health_run_mode' ORDER BY id").all()).toEqual([
      { admin_id: MOD, detail: JSON.stringify({ from: 'off', to: 'selected' }) },
      { admin_id: MOD, detail: JSON.stringify({ from: 'selected', to: 'all_pugs' }) },
      { admin_id: MOD, detail: JSON.stringify({ from: 'all_pugs', to: 'off' }) },
    ]);
    // The report itself stays admin only.
    expect((await a.inject({ method: 'GET', url: URL, cookies: mod })).statusCode).toBe(403);
  });
});

describe('POST /api/admin/live/:matchId/health-run (staff pick)', () => {
  let db: ReturnType<typeof openDb>;
  beforeEach(() => {
    db = openDb(':memory:');
    db.prepare("INSERT INTO seasons (name) VALUES ('t')").run();
    db.prepare("INSERT INTO matches (id, season_id, state, campaign, origin) VALUES (5, 1, 'configuring', 'c_test', 'queue')").run();
    db.prepare("INSERT INTO settings (key, value) VALUES ('health_run_real_mode', 'selected')").run();
  });
  const server = () => buildServer({ config: loadConfig({}), db, orchestrator: stubOrchestrator(), serverCleaner: async () => {}, serverExec: async () => {} });
  const P = '/api/admin/live/5/health-run';

  it('refuses without a session and for a non-staff player', async () => {
    const a = await server();
    expect((await a.inject({ method: 'POST', url: P, payload: { picked: true } })).statusCode).toBe(401);
    const user = await authedCookie(a, db, USER);
    expect((await a.inject({ method: 'POST', url: P, cookies: user, payload: { picked: true } })).statusCode).toBe(403);
    expect(db.prepare('SELECT hr_pick FROM matches WHERE id = 5').get()).toEqual({ hr_pick: 0 });
  });

  it('a moderator picks and unpicks before the push, audited; refused once the mode was sent', async () => {
    const a = await server();
    const mod = await authedCookie(a, db, MOD);
    db.prepare('UPDATE players SET is_mod = 1 WHERE steamid = ?').run(MOD);
    expect((await a.inject({ method: 'POST', url: P, cookies: mod, payload: { picked: 'yes' } })).statusCode).toBe(400);
    const on = await a.inject({ method: 'POST', url: P, cookies: mod, payload: { picked: true } });
    expect(on.statusCode).toBe(200);
    expect(on.json()).toEqual({ ok: true, picked: true });
    expect(db.prepare('SELECT hr_pick, hr_pick_by FROM matches WHERE id = 5').get()).toEqual({ hr_pick: 1, hr_pick_by: MOD });
    // The board shows it.
    const board = (await a.inject({ method: 'GET', url: '/api/admin/live', cookies: mod })).json();
    expect(board.healthRunMode).toBe('selected');
    expect(board.matches[0].healthRun).toMatchObject({ picked: true, rule: 'hr2', locked: false, canChange: true });
    expect((await a.inject({ method: 'POST', url: P, cookies: mod, payload: { picked: false } })).json()).toEqual({ ok: true, picked: false });
    expect((await a.inject({ method: 'POST', url: P, cookies: mod, payload: { picked: true } })).statusCode).toBe(200);
    expect(db.prepare("SELECT admin_id, target, detail FROM admin_actions WHERE action = 'health_run_pick' ORDER BY id").all()).toEqual([
      { admin_id: MOD, target: '5', detail: JSON.stringify({ picked: true }) },
      { admin_id: MOD, target: '5', detail: JSON.stringify({ picked: false }) },
      { admin_id: MOD, target: '5', detail: JSON.stringify({ picked: true }) },
    ]);
    // The orchestrator sends the mode (lockScoringRule inside pushScoreMode).
    db.prepare("UPDATE matches SET score_mode_sent_at = '2026-12-03T20:00:00.000Z', scoring_rule = 'hr2' WHERE id = 5").run();
    const late = await a.inject({ method: 'POST', url: P, cookies: mod, payload: { picked: false } });
    expect(late.statusCode).toBe(409);
    expect(late.json().error).toMatch(/already sent to the server/);
    expect(db.prepare("SELECT COUNT(*) AS n FROM admin_actions WHERE action = 'health_run_pick'").get()).toEqual({ n: 3 });
    expect(db.prepare('SELECT hr_pick FROM matches WHERE id = 5').get()).toEqual({ hr_pick: 1 });
  });

  it('refuses a pick with the setting off, with a plain reason', async () => {
    db.prepare("UPDATE settings SET value = 'off' WHERE key = 'health_run_real_mode'").run();
    const a = await server();
    const cookies = await authedCookie(a, db, ADMIN);
    db.prepare('UPDATE players SET is_admin = 1 WHERE steamid = ?').run(ADMIN);
    const r = await a.inject({ method: 'POST', url: P, cookies, payload: { picked: true } });
    expect(r.statusCode).toBe(409);
    expect(r.json().error).toMatch(/Health-run scoring is off/);
    expect((await a.inject({ method: 'POST', url: '/api/admin/live/77/health-run', cookies, payload: { picked: true } })).statusCode).toBe(404);
  });
});
