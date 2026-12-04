import { describe, it, expect, beforeEach } from 'vitest';
import { openDb, type DB } from '../src/db.js';
import { Matchmaker } from '../src/matchmaker.js';
import { upsertPlayer } from '../src/players.js';
import { setHealthRunRealMode, plannedScoringRule } from '../src/healthRunMode.js';
import {
  claimNextPick, lobbyPick, lobbyRule, nextPick, releaseLobbyPick, setLobbyPick, setNextPick, transferLobbyPick,
} from '../src/healthRunPicks.js';
import type { Scheduler } from '../src/lobby.js';
import { buildServer } from '../src/server.js';
import { loadConfig } from '../src/config.js';
import { authedCookie, stubOrchestrator } from './helpers.js';

const IDS = Array.from({ length: 16 }, (_, i) => `765611980000001${String(i + 10)}`);
const STAFF = '76561198000000001';

class FakeScheduler implements Scheduler {
  timers = new Map<number, () => void>();
  private nextId = 1;
  set(fn: () => void): number { const id = this.nextId++; this.timers.set(id, fn); return id; }
  clear(id: number): void { this.timers.delete(id); }
  fireAll(): void { const fns = [...this.timers.values()]; this.timers.clear(); fns.forEach((fn) => fn()); }
}

let db: DB;
let mm: Matchmaker;
let sched: FakeScheduler;

beforeEach(() => {
  db = openDb(':memory:');
  for (const id of IDS) upsertPlayer(db, { steamid: id, name: `n${id.slice(-2)}`, avatar: null }, []);
  sched = new FakeScheduler();
  mm = new Matchmaker(db, {
    broadcast: () => {},
    orchestrator: { setupMatch: async () => {}, finishMatch: async () => {} },
    scheduler: sched,
    rng: () => 0,
  });
});

const eight = (from = 0) => IDS.slice(from, from + 8);
const pop = (players = eight()) => { for (const id of players) mm.join(id); };
const openLobby = () => mm.adminLobbies()[0]!;
const playThrough = (players = eight()) => { for (const id of players) mm.ready(id); for (const id of players) mm.vote(id, 'dead_air'); };
const audit = (action: string) => db.prepare('SELECT admin_id, target, detail FROM admin_actions WHERE action = ? ORDER BY id').all(action) as
  { admin_id: string; target: string; detail: string }[];
const onlyMatch = () => db.prepare('SELECT id, hr_pick, hr_pick_by, hr_pick_at FROM matches').get() as
  { id: number; hr_pick: number; hr_pick_by: string | null; hr_pick_at: string | null };

describe('lobby pick (A)', () => {
  it('a pick on the pop is copied onto the match it becomes, and the push then plays it health-run', () => {
    setHealthRunRealMode(db, 'selected');
    pop();
    const l = openLobby();
    expect(mm.stateFor(IDS[0]).lobby?.healthRun).toBe(false);
    expect(setLobbyPick(db, l.id, mm.isOpenLobby(l.id), true, STAFF, new Date('2026-12-03T21:00:00Z'))).toEqual({ ok: true, picked: true, changed: true });
    expect(mm.stateFor(IDS[0]).lobby?.healthRun).toBe(true);
    expect(openLobby().healthRun).toMatchObject({ picked: true, source: 'staff', by: STAFF, rule: 'hr2' });
    playThrough();
    const m = onlyMatch();
    expect(m).toMatchObject({ hr_pick: 1, hr_pick_by: STAFF, hr_pick_at: '2026-12-03T21:00:00.000Z' });
    expect(plannedScoringRule(db, m.id)).toBe('hr2');
    expect(db.prepare('SELECT COUNT(*) AS n FROM hr_lobby_picks').get()).toEqual({ n: 0 });
  });

  it('a pop that fails its ready check drops the pick; the re-formed pop has none', () => {
    setHealthRunRealMode(db, 'selected');
    pop();
    const first = openLobby().id;
    setLobbyPick(db, first, true, true, STAFF);
    // Seven ready, one not: the seven go back to the front, one more joins.
    for (const id of IDS.slice(0, 7)) mm.ready(id);
    sched.fireAll();
    expect(lobbyPick(db, first)).toBeNull();
    mm.join(IDS[8]!);
    const again = openLobby();
    expect(again.id).not.toBe(first);
    expect(again.healthRun.picked).toBe(false);
    expect(nextPick(db)).toBeNull();
  });

  it('a cancelled pop drops the pick', () => {
    setHealthRunRealMode(db, 'selected');
    pop();
    const id = openLobby().id;
    setLobbyPick(db, id, true, true, STAFF);
    mm.cancelLobby(id, [IDS[0]!]);
    expect(lobbyPick(db, id)).toBeNull();
    expect(db.prepare('SELECT COUNT(*) AS n FROM hr_lobby_picks').get()).toEqual({ n: 0 });
  });

  it('refusals: setting not selected (unpick still allowed), and a pop that is not running', () => {
    pop();
    const id = openLobby().id;
    expect(setLobbyPick(db, id, true, true, STAFF)).toMatchObject({ ok: false, status: 409, error: expect.stringMatching(/is off/) });
    setHealthRunRealMode(db, 'all_pugs');
    expect(setLobbyPick(db, id, true, true, STAFF)).toMatchObject({ ok: false, error: expect.stringMatching(/Every PUG/) });
    // In all_pugs the pop is health-run anyway, and the players are told.
    expect(mm.stateFor(IDS[0]).lobby?.healthRun).toBe(true);
    setHealthRunRealMode(db, 'selected');
    setLobbyPick(db, id, true, true, STAFF);
    setHealthRunRealMode(db, 'off');
    expect(lobbyRule(db, id)).toBe('std');
    expect(setLobbyPick(db, id, true, false, STAFF)).toMatchObject({ ok: true, changed: true });
    expect(setLobbyPick(db, 'lob_gone_1', false, true, STAFF)).toMatchObject({ ok: false, status: 404 });
  });
});

describe('next-PUG pick (B)', () => {
  it('set without a lobby; the next pop to form takes it once, audited', () => {
    setHealthRunRealMode(db, 'selected');
    expect(setNextPick(db, true, STAFF, new Date('2026-12-03T20:00:00Z'))).toEqual({ ok: true, picked: true, changed: true });
    expect(setNextPick(db, true, STAFF)).toMatchObject({ changed: false });
    pop();
    const l = openLobby();
    expect(l.healthRun).toMatchObject({ picked: true, source: 'next', by: STAFF });
    expect(mm.stateFor(IDS[0]).lobby?.healthRun).toBe(true);
    expect(nextPick(db)).toBeNull();
    expect(audit('health_run_next_consume')).toEqual([{ admin_id: 'system', target: l.id, detail: JSON.stringify({ setBy: STAFF, setAt: '2026-12-03T20:00:00.000Z' }) }]);
    playThrough();
    expect(onlyMatch()).toMatchObject({ hr_pick: 1, hr_pick_by: STAFF });
    // Consumed once: the next pop is not picked.
    pop(eight(8));
    expect(openLobby().healthRun.picked).toBe(false);
    expect(audit('health_run_next_consume')).toHaveLength(1);
  });

  it('a pop that took it and was cancelled gives it back; the re-formed pop takes it', () => {
    setHealthRunRealMode(db, 'selected');
    setNextPick(db, true, STAFF, new Date('2026-12-03T20:00:00Z'));
    pop();
    const first = openLobby().id;
    expect(lobbyPick(db, first)?.source).toBe('next');
    // Cancel with one left out: seven requeue, nothing re-forms yet.
    mm.cancelLobby(first, [IDS[0]!]);
    expect(nextPick(db)).toEqual({ by: STAFF, at: '2026-12-03T20:00:00.000Z' });
    expect(audit('health_run_next_restore')).toEqual([{ admin_id: 'system', target: first, detail: JSON.stringify({ setBy: STAFF }) }]);
    mm.join(IDS[8]!);
    expect(openLobby().healthRun).toMatchObject({ picked: true, source: 'next' });
    expect(nextPick(db)).toBeNull();
  });

  it('a failed ready check also gives it back (no match was played)', () => {
    setHealthRunRealMode(db, 'selected');
    setNextPick(db, true, STAFF);
    pop();
    sched.fireAll();
    expect(nextPick(db)?.by).toBe(STAFF);
  });

  it('unpicking a pop that took it is a staff decision: it does not come back', () => {
    setHealthRunRealMode(db, 'selected');
    setNextPick(db, true, STAFF);
    pop();
    const id = openLobby().id;
    setLobbyPick(db, id, true, false, STAFF);
    mm.cancelLobby(id);
    expect(nextPick(db)).toBeNull();
  });

  it('two pops forming at once: the first to form takes it', () => {
    setHealthRunRealMode(db, 'selected');
    setNextPick(db, true, STAFF);
    pop(IDS);
    const lobbies = mm.adminLobbies();
    expect(lobbies).toHaveLength(2);
    expect(lobbies.map((l) => l.healthRun.picked)).toEqual([true, false]);
  });

  it('refused when the setting is not selected; clear always works; waits while not selected', () => {
    expect(setNextPick(db, true, STAFF)).toMatchObject({ ok: false, status: 409, error: expect.stringMatching(/is off/) });
    setHealthRunRealMode(db, 'all_pugs');
    expect(setNextPick(db, true, STAFF)).toMatchObject({ ok: false, error: expect.stringMatching(/Every PUG/) });
    setHealthRunRealMode(db, 'selected');
    setNextPick(db, true, STAFF);
    setHealthRunRealMode(db, 'off');
    // Not consumed by a pop formed while the setting is off.
    expect(claimNextPick(db, 'lob_x_1')).toBeNull();
    expect(nextPick(db)).not.toBeNull();
    expect(setNextPick(db, false, STAFF)).toMatchObject({ ok: true, changed: true });
    expect(nextPick(db)).toBeNull();
  });

  it('release and transfer helpers', () => {
    setHealthRunRealMode(db, 'selected');
    expect(releaseLobbyPick(db, 'lob_none_1')).toBe('none');
    const mid = Number(db.prepare("INSERT INTO matches (season_id, state, campaign, origin) VALUES (1, 'configuring', 'x', 'queue')").run().lastInsertRowid);
    expect(transferLobbyPick(db, 'lob_none_1', mid)).toBe(false);
  });
});

describe('routes: lobby pick and next-PUG pick', () => {
  const MOD = '76561198000000011';
  const USER = '76561198000000010';
  it('non-staff refused; staff pick a running pop and set the one-shot, audited', async () => {
    const a = await buildServer({ config: loadConfig({}), db, orchestrator: stubOrchestrator(), serverCleaner: async () => {}, serverExec: async () => {} });
    db.prepare("INSERT INTO settings (key, value) VALUES ('health_run_real_mode', 'selected')").run();
    const user = await authedCookie(a, db, USER);
    expect((await a.inject({ method: 'POST', url: '/api/admin/health-run/next', cookies: user, payload: { on: true } })).statusCode).toBe(403);
    expect((await a.inject({ method: 'POST', url: '/api/admin/lobbies/lob_abc_1/health-run', cookies: user, payload: { picked: true } })).statusCode).toBe(403);
    const mod = await authedCookie(a, db, MOD);
    db.prepare('UPDATE players SET is_mod = 1 WHERE steamid = ?').run(MOD);
    const on = await a.inject({ method: 'POST', url: '/api/admin/health-run/next', cookies: mod, payload: { on: true } });
    expect(on.statusCode).toBe(200);
    expect(on.json()).toMatchObject({ on: true, by: MOD });
    expect((await a.inject({ method: 'POST', url: '/api/admin/health-run/next', cookies: mod, payload: { on: false } })).json()).toMatchObject({ on: false });
    expect(audit('health_run_next')).toEqual([
      { admin_id: MOD, target: 'next', detail: JSON.stringify({ on: true }) },
      { admin_id: MOD, target: 'next', detail: JSON.stringify({ on: false }) },
    ]);
    // No such pop on this server's matchmaker.
    const gone = await a.inject({ method: 'POST', url: '/api/admin/lobbies/lob_abc_1/health-run', cookies: mod, payload: { picked: true } });
    expect(gone.statusCode).toBe(404);
    expect(gone.json().error).toMatch(/no longer running/);
    expect((await a.inject({ method: 'POST', url: '/api/admin/lobbies/x;y/health-run', cookies: mod, payload: { picked: true } })).statusCode).toBe(400);
    // The overview carries the one-shot for the board.
    expect((await a.inject({ method: 'GET', url: '/api/admin/overview', cookies: mod })).json().healthRunNext).toMatchObject({ on: false, canChange: true });
  });

  it('staff pick a running pop through the route; the overview and audit show it', async () => {
    const a = await buildServer({ config: loadConfig({}), db, orchestrator: stubOrchestrator(), serverCleaner: async () => {}, serverExec: async () => {} });
    db.prepare("INSERT INTO settings (key, value) VALUES ('health_run_real_mode', 'selected')").run();
    for (const id of eight()) {
      const res = await a.inject({ method: 'POST', url: '/api/queue/join', cookies: await authedCookie(a, db, id) });
      expect(res.statusCode).toBe(200);
    }
    const mod = await authedCookie(a, db, MOD);
    db.prepare('UPDATE players SET is_mod = 1 WHERE steamid = ?').run(MOD);
    const lobby = (await a.inject({ method: 'GET', url: '/api/admin/overview', cookies: mod })).json().lobbies[0];
    expect(lobby.healthRun).toMatchObject({ picked: false, canChange: true });
    const r = await a.inject({ method: 'POST', url: `/api/admin/lobbies/${lobby.id}/health-run`, cookies: mod, payload: { picked: true } });
    expect(r.statusCode).toBe(200);
    expect((await a.inject({ method: 'GET', url: '/api/admin/overview', cookies: mod })).json().lobbies[0].healthRun)
      .toMatchObject({ picked: true, source: 'staff', by: MOD, rule: 'hr2' });
    expect((await a.inject({ method: 'GET', url: '/api/state', cookies: await authedCookie(a, db, IDS[0]!) })).json().lobby.healthRun).toBe(true);
    expect(audit('health_run_lobby_pick')).toEqual([{ admin_id: MOD, target: lobby.id, detail: JSON.stringify({ picked: true }) }]);
    await a.close();
  });
});
