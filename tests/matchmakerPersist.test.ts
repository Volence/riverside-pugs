import { describe, it, expect, beforeEach } from 'vitest';
import { openDb, type DB } from '../src/db.js';
import { Matchmaker } from '../src/matchmaker.js';
import { upsertPlayer } from '../src/players.js';
import { setSetting } from '../src/settings.js';
import type { Scheduler } from '../src/lobby.js';

const IDS = Array.from({ length: 10 }, (_, i) => `765611980000000${String(i + 10)}`);
/** Eight more, for a test that needs a pop in each queue at once. */
const MORE = Array.from({ length: 8 }, (_, i) => `765611980000001${String(i + 10)}`);

class FakeScheduler implements Scheduler {
  timers = new Map<number, { fn: () => void; ms: number }>();
  private n = 1;
  set(fn: () => void, ms: number): number { const id = this.n++; this.timers.set(id, { fn, ms }); return id; }
  clear(id: number): void { this.timers.delete(id); }
  fireAll(): void { const f = [...this.timers.values()]; this.timers.clear(); f.forEach((x) => x.fn()); }
}

let db: DB;
const setups: number[] = [];
const make = (sched = new FakeScheduler()) => ({
  sched,
  mm: new Matchmaker(db, {
    broadcast: () => {},
    orchestrator: { setupMatch: async (id) => void setups.push(id), finishMatch: async () => {} },
    scheduler: sched, rng: () => 0,
  }),
});

beforeEach(() => {
  db = openDb(':memory:');
  setups.length = 0;
  for (const id of [...IDS, ...MORE]) upsertPlayer(db, { steamid: id, name: id.slice(-2), avatar: null }, []);
});

/** The state as last written to matchmaker_state. */
const lastSaved = () => JSON.parse((db.prepare('SELECT json FROM matchmaker_state WHERE id = 1').get() as { json: string }).json);
const unrankedOn = () => setSetting(db, 'unranked_queue_enabled', '1');

describe('matchmaker persistence', () => {
  it('a restart keeps the queue in order', () => {
    const a = make();
    a.mm.join(IDS[2]); a.mm.join(IDS[0]); a.mm.join(IDS[1]);
    a.mm.leave(IDS[0]);
    const b = make();
    b.mm.restore();
    expect(b.mm.publicQueue().players.map((p) => p.steamid)).toEqual([IDS[2], IDS[1]]);
  });

  it('a restart mid ready check keeps the lobby, who readied, and its id', () => {
    const a = make();
    for (const id of IDS) a.mm.join(id);
    const lobbyId = a.mm.lobbies()[0].id;
    a.mm.ready(IDS[0]);
    a.mm.ready(IDS[3]);

    const b = make();
    b.mm.restore();
    const [lobby] = b.mm.lobbies();
    expect(lobby.id).toBe(lobbyId);
    expect(lobby.snapshot.phase).toBe('ready_check');
    expect(lobby.snapshot.ready.sort()).toEqual([IDS[0], IDS[3]].sort());
    expect(b.mm.publicQueue().players.map((p) => p.steamid)).toEqual([IDS[8], IDS[9]]);
    expect(b.mm.join(IDS[0]).error).toBe('already in a lobby');
    // The restored lobby still completes.
    for (const id of IDS.slice(0, 8)) b.mm.ready(id);
    for (const id of IDS.slice(0, 8)) b.mm.vote(id, 'dead_air');
    expect(setups).toHaveLength(1);
    expect(b.mm.lobbies()).toEqual([]);
  });

  it('keeps votes in the map vote', () => {
    const a = make();
    for (const id of IDS.slice(0, 8)) a.mm.join(id);
    for (const id of IDS.slice(0, 8)) a.mm.ready(id);
    a.mm.vote(IDS[0], 'no_mercy');
    a.mm.vote(IDS[1], 'no_mercy');
    const b = make();
    b.mm.restore();
    const [lobby] = b.mm.lobbies();
    expect(lobby.snapshot.phase).toBe('map_vote');
    expect(lobby.snapshot.votes).toEqual({ no_mercy: 2 });
  });

  it('resumes the remaining time, with a grace floor for time lost while down', () => {
    const a = make();
    for (const id of IDS.slice(0, 8)) a.mm.join(id);
    // Pretend the process was down past the deadline.
    const row = db.prepare('SELECT json FROM matchmaker_state WHERE id = 1').get() as { json: string };
    const state = JSON.parse(row.json);
    state.lobbies[0].deadline = Date.now() - 60_000;
    db.prepare('UPDATE matchmaker_state SET json = ? WHERE id = 1').run(JSON.stringify(state));

    const sched = new FakeScheduler();
    const b = make(sched);
    b.mm.restore();
    const [timer] = [...sched.timers.values()];
    expect(timer.ms).toBeGreaterThanOrEqual(29_000);
    expect(b.mm.lobbies()[0].snapshot.deadline).toBeGreaterThan(Date.now());
    sched.fireAll();
    expect(b.mm.lobbies()).toEqual([]);
  });

  it('a lobby that ended is not restored', () => {
    const a = make();
    for (const id of IDS.slice(0, 8)) a.mm.join(id);
    for (const id of IDS.slice(0, 8)) a.mm.ready(id);
    for (const id of IDS.slice(0, 8)) a.mm.vote(id, 'dead_air');
    const b = make();
    b.mm.restore();
    expect(b.mm.lobbies()).toEqual([]);
  });

  it('restore on an empty database is a no-op', () => {
    const b = make();
    b.mm.restore();
    expect(b.mm.publicQueue().count).toBe(0);
  });
});

describe('matchmaker persistence, both queues', () => {
  it('a restart keeps both queues, their order, join times and sources', () => {
    unrankedOn();
    const a = make();
    a.mm.join(IDS[2], 'unranked', 'discord'); a.mm.join(IDS[0], 'unranked'); a.mm.join(IDS[1]); a.mm.join(IDS[3], 'unranked');
    const before = a.mm.publicQueue('unranked').players.map((p) => p.steamid);
    const joinedAt = lastSaved().unranked.queueJoinedAt;
    expect(before).toEqual([IDS[2], IDS[0], IDS[3]]);

    const b = make();
    b.mm.restore();
    expect(b.mm.publicQueue('unranked').players.map((p) => p.steamid)).toEqual(before);
    expect(b.mm.publicQueue().players.map((p) => p.steamid)).toEqual([IDS[1]]);
    expect(lastSaved().unranked.queueJoinedAt).toEqual(joinedAt);
    // The source came back too: the ranked guard names IDS[2] as a Discord joiner.
    const guarded: unknown[] = [];
    b.mm.on({ unrankedGuarded: (r, n) => guarded.push([r, n]) });
    for (const id of [IDS[2], IDS[4], IDS[5], IDS[6], IDS[7]]) b.mm.join(id);   // ranked 6: the guard
    expect(guarded).toEqual([[[{ steamid: IDS[2], source: 'discord' }], 6]]);
  });

  it('a restart mid unranked ready check restores it as unranked, and it becomes an unranked match', () => {
    unrankedOn();
    const a = make();
    for (const id of IDS.slice(0, 9)) a.mm.join(id, 'unranked');
    const lobbyId = a.mm.lobbies('unranked')[0].id;
    a.mm.ready(IDS[0]);

    const b = make();
    b.mm.restore();
    expect(b.mm.lobbies('unranked')[0].id).toBe(lobbyId);
    expect(b.mm.lobbies('ranked')).toEqual([]);
    expect(b.mm.lobbies('unranked')[0].snapshot.ready).toEqual([IDS[0]]);
    expect(b.mm.publicQueue('unranked').players.map((p) => p.steamid)).toEqual([IDS[8]]);
    for (const id of IDS.slice(0, 8)) b.mm.ready(id);
    for (const id of IDS.slice(0, 8)) b.mm.vote(id, 'dead_air');
    expect(setups).toHaveLength(1);
    expect(db.prepare('SELECT kind FROM matches WHERE id = ?').get(setups[0])).toEqual({ kind: 'unranked' });
  });

  it('a restart keeps who a pop took from the other queue', () => {
    unrankedOn();
    setSetting(db, 'unranked_ranked_guard', '8');
    const X = IDS[7];
    const a = make();
    a.mm.join(X, 'unranked', 'discord');
    for (const id of IDS.slice(0, 7)) a.mm.join(id);          // ranked 7, X not in it yet
    a.mm.join(X);                                              // ranked pops with X, out of unranked
    expect(a.mm.isQueued(X, 'unranked')).toBe(false);

    const sched = new FakeScheduler();
    const b = make(sched);
    b.mm.restore();
    for (const id of [...IDS.slice(0, 6), X]) b.mm.ready(id);
    sched.fireAll();                                           // IDS[6] never readied: the check fails
    expect(b.mm.lobbies()).toEqual([]);
    expect(b.mm.isQueued(X, 'unranked')).toBe(true);
    // And where X joined Unranked from came back with them.
    const guarded: unknown[] = [];
    b.mm.on({ unrankedGuarded: (r, n) => guarded.push([r, n]) });
    setSetting(db, 'unranked_ranked_guard', '7');
    b.mm.join(IDS[8], 'unranked');                             // any change; ranked is at 7
    expect(guarded).toEqual([[[{ steamid: X, source: 'discord' }], 7]]);
  });

  it('state saved by the previous build restores as ranked', () => {
    unrankedOn();
    db.prepare(`INSERT INTO matchmaker_state (id, json, updated_at) VALUES (1, ?, datetime('now'))`)
      .run(JSON.stringify({ queue: [IDS[0], IDS[1]], lobbies: [], sideOptIn: [] }));
    const b = make();
    b.mm.restore();
    expect(b.mm.publicQueue().players.map((p) => p.steamid)).toEqual([IDS[0], IDS[1]]);
    expect(b.mm.publicQueue('unranked').count).toBe(0);
  });

  it('a malformed saved Unranked state restores as an empty Unranked queue and the ranked restore intact', () => {
    unrankedOn();
    const a = make();
    for (const id of IDS.slice(0, 9)) a.mm.join(id);         // a ranked pop and one queued
    a.mm.ready(IDS[0]);
    const lobbyId = a.mm.lobbies('ranked')[0].id;
    const good = lastSaved();
    const rankedLobby = good.lobbies[0];
    const garbage: unknown[] = [
      5, 'x', [], null,
      { queue: 5 },
      { queue: 'abc', queueRequeued: 3, queueJoinedAt: 'q', sources: 'x', holdSince: 'soon' },
      { queue: [7, null, { id: 1 }] },
      { lobbies: 'x' },
      { lobbies: [null, 4, 'y'] },
      { lobbies: [{ id: 'z', players: 7 }] },
      { lobbies: [{ ...rankedLobby, id: 'u1', ready: 3 }] },
      // An Unranked lobby naming a player already in a ranked pop.
      { lobbies: [{ ...rankedLobby, id: 'u2', players: [IDS[0], ...MORE.slice(0, 7)], ready: [] }] },
    ];
    for (const u of garbage) {
      db.prepare('UPDATE matchmaker_state SET json = ? WHERE id = 1').run(JSON.stringify({ ...good, unranked: u }));
      const sched = new FakeScheduler();
      const b = make(sched);
      expect(() => b.mm.restore(), JSON.stringify(u)).not.toThrow();
      expect(b.mm.lobbies().map((l) => [l.id, l.mode]), JSON.stringify(u)).toEqual([[lobbyId, 'ranked']]);
      expect(b.mm.lobbies('ranked')[0].snapshot.ready, JSON.stringify(u)).toEqual([IDS[0]]);
      expect(b.mm.publicQueue().players.map((p) => p.steamid), JSON.stringify(u)).toEqual([IDS[8]]);
      expect(b.mm.publicQueue('unranked').count, JSON.stringify(u)).toBe(0);
      // Only the ranked lobby's timer: nothing half-restored left one running.
      expect(sched.timers.size, JSON.stringify(u)).toBe(1);
      // Put the good state back for the next case (b saved its own).
      db.prepare('UPDATE matchmaker_state SET json = ? WHERE id = 1').run(JSON.stringify(good));
    }
  });

  it('the saved top level holds ranked only, for a rollback', () => {
    unrankedOn();
    const a = make();
    for (const id of IDS.slice(0, 9)) a.mm.join(id);
    for (const id of [...MORE, IDS[9]]) a.mm.join(id, 'unranked');
    const ranked = a.mm.lobbies('ranked')[0].id;
    const unranked = a.mm.lobbies('unranked')[0].id;
    const json = lastSaved();
    expect(json.queue).toEqual([IDS[8]]);
    expect(json.lobbies.map((l: { id: string }) => l.id)).toEqual([ranked]);
    expect(json.unranked.queue).toEqual([IDS[9]]);
    expect(json.unranked.lobbies.map((l: { id: string }) => l.id)).toEqual([unranked]);
  });
});
