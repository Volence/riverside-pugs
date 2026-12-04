import { describe, it, expect, beforeEach } from 'vitest';
import { openDb, type DB } from '../src/db.js';
import { Matchmaker } from '../src/matchmaker.js';
import { activatePlayer, upsertPlayer } from '../src/players.js';
import { setHealthRunRealMode, plannedScoringRule } from '../src/healthRunMode.js';
import {
  claimNextPick, clearNextOnModeChange, lobbyPick, lobbyRule, nextPick, nextPickView, releaseLobbyPick,
  restoreNextFromAbortedMatch, setLobbyPick, setNextPick, transferLobbyPick,
} from '../src/healthRunPicks.js';
import type { Scheduler } from '../src/lobby.js';
import { archiveAborted } from '../src/matchArchive.js';
import { abortMatch } from '../src/admin/matches.js';
import { ServerReleaser } from '../src/serverRelease.js';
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

  it('two pops forming in one pass: the first to form takes it, the second sees none', () => {
    setHealthRunRealMode(db, 'selected');
    setNextPick(db, true, STAFF);
    for (const id of IDS) activatePlayer(db, id);
    // All sixteen go back at once (one requeueFront, one maybeStartLobby pass).
    expect(mm.requeueAfterAbort(IDS)).toHaveLength(16);
    const lobbies = mm.adminLobbies();
    expect(lobbies).toHaveLength(2);
    expect(lobbies.map((l) => l.healthRun.picked)).toEqual([true, false]);
    expect(audit('health_run_next_consume')).toHaveLength(1);
    expect(nextPick(db)).toBeNull();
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

  it('release and transfer with real rows', () => {
    setHealthRunRealMode(db, 'selected');
    expect(releaseLobbyPick(db, 'lob_none_1')).toBe('none');
    const mid = Number(db.prepare("INSERT INTO matches (season_id, state, campaign, origin) VALUES (1, 'configuring', 'x', 'queue')").run().lastInsertRowid);
    expect(transferLobbyPick(db, 'lob_none_1', mid)).toBe(false);
    // A staff lobby pick moves onto the match with its source.
    setLobbyPick(db, 'lob_a_1', true, true, STAFF, new Date('2026-12-03T21:00:00Z'));
    expect(transferLobbyPick(db, 'lob_a_1', mid)).toBe(true);
    expect(db.prepare('SELECT hr_pick, hr_pick_by, hr_pick_at, hr_pick_source, hr_next_at FROM matches WHERE id = ?').get(mid))
      .toEqual({ hr_pick: 1, hr_pick_by: STAFF, hr_pick_at: '2026-12-03T21:00:00.000Z', hr_pick_source: 'staff', hr_next_at: null });
    expect(lobbyPick(db, 'lob_a_1')).toBeNull();
    // A staff pick released is dropped; a one-shot pick released comes back.
    setLobbyPick(db, 'lob_b_1', true, true, STAFF);
    expect(releaseLobbyPick(db, 'lob_b_1')).toBe('dropped');
    setNextPick(db, true, STAFF, new Date('2026-12-03T20:00:00Z'));
    expect(claimNextPick(db, 'lob_c_1')?.source).toBe('next');
    expect(releaseLobbyPick(db, 'lob_c_1')).toBe('restored');
    expect(nextPick(db)).toEqual({ by: STAFF, at: '2026-12-03T20:00:00.000Z' });
    // Not over a newer one-shot, and not outside selected.
    claimNextPick(db, 'lob_d_1');
    setNextPick(db, true, '76561198000000002');
    expect(releaseLobbyPick(db, 'lob_d_1')).toBe('dropped');
    expect(nextPick(db)?.by).toBe('76561198000000002');
  });

  it('a match that took the one-shot and is aborted before its mode was sent gives it back, once', () => {
    setHealthRunRealMode(db, 'selected');
    setNextPick(db, true, STAFF, new Date('2026-12-03T20:00:00Z'));
    pop();
    playThrough();
    const m = onlyMatch();
    expect(db.prepare('SELECT hr_pick_source, hr_next_at FROM matches WHERE id = ?').get(m.id))
      .toEqual({ hr_pick_source: 'next', hr_next_at: '2026-12-03T20:00:00.000Z' });
    // Staff abort it while it waits for a server (the archive runs the restore).
    db.prepare("UPDATE matches SET state = 'aborted' WHERE id = ?").run(m.id);
    archiveAborted(db, m.id);
    expect(nextPick(db)).toEqual({ by: STAFF, at: '2026-12-03T20:00:00.000Z' });
    expect(audit('health_run_next_restore')).toEqual([{ admin_id: 'system', target: String(m.id), detail: JSON.stringify({ setBy: STAFF, matchId: m.id }) }]);
    setNextPick(db, false, STAFF);
    expect(restoreNextFromAbortedMatch(db, m.id)).toBe(false);
    expect(nextPick(db)).toBeNull();
  });

  it('a match aborted after its mode was sent keeps the one-shot spent', () => {
    setHealthRunRealMode(db, 'selected');
    setNextPick(db, true, STAFF);
    pop();
    playThrough();
    const m = onlyMatch();
    db.prepare("UPDATE matches SET state = 'aborted', score_mode_sent_at = '2026-12-03T22:00:00Z' WHERE id = ?").run(m.id);
    expect(restoreNextFromAbortedMatch(db, m.id)).toBe(false);
    expect(nextPick(db)).toBeNull();
  });

  it('a staff abort through the real path gives it back', () => {
    setHealthRunRealMode(db, 'selected');
    setNextPick(db, true, STAFF);
    pop();
    playThrough();
    const m = onlyMatch();
    const r = abortMatch(db, new ServerReleaser(db, async () => {}), m.id);
    expect(r.ok).toBe(true);
    expect(nextPick(db)?.by).toBe(STAFF);
  });

  it('leaving Selected clears the one-shot, audited with the actor and the reason', () => {
    setHealthRunRealMode(db, 'selected');
    setNextPick(db, true, STAFF);
    expect(clearNextOnModeChange(db, 'selected', 'selected', STAFF)).toBe(false);
    setHealthRunRealMode(db, 'off');
    // The board never says the next pop takes it outside selected.
    expect(nextPickView(db)).toMatchObject({ on: false });
    expect(clearNextOnModeChange(db, 'selected', 'off', '76561198000000003')).toBe(true);
    expect(nextPick(db)).toBeNull();
    expect(audit('health_run_next')).toEqual([{ admin_id: '76561198000000003', target: 'next', detail: JSON.stringify({ on: false, reason: 'the setting changed from selected to off' }) }]);
  });

  it('restart: a pick for a lobby that did not come back is released; a restored lobby keeps its pick', () => {
    setHealthRunRealMode(db, 'selected');
    pop();
    const kept = openLobby().id;
    setLobbyPick(db, kept, true, true, STAFF);
    // An orphan from a lobby the saved state does not have, taken from the one-shot.
    setNextPick(db, true, STAFF, new Date('2026-12-03T20:00:00Z'));
    claimNextPick(db, 'lob_gone_9');
    const mm2 = new Matchmaker(db, {
      broadcast: () => {}, orchestrator: { setupMatch: async () => {}, finishMatch: async () => {} }, scheduler: new FakeScheduler(), rng: () => 0,
    });
    mm2.restore();
    expect(mm2.adminLobbies().map((l) => [l.id, l.healthRun.picked])).toEqual([[kept, true]]);
    expect(lobbyPick(db, 'lob_gone_9')).toBeNull();
    expect(nextPick(db)).toEqual({ by: STAFF, at: '2026-12-03T20:00:00.000Z' });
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
    // Leaving Selected through the route clears a set one-shot, as that actor.
    await a.inject({ method: 'POST', url: '/api/admin/health-run/next', cookies: mod, payload: { on: true } });
    expect((await a.inject({ method: 'POST', url: '/api/admin/balance/alt-scoring/mode', cookies: mod, payload: { mode: 'all_pugs' } })).statusCode).toBe(200);
    expect(nextPick(db)).toBeNull();
    expect(audit('health_run_next').at(-1)).toEqual({ admin_id: MOD, target: 'next', detail: JSON.stringify({ on: false, reason: 'the setting changed from selected to all_pugs' }) });
    db.prepare("UPDATE settings SET value = 'selected' WHERE key = 'health_run_real_mode'").run();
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
