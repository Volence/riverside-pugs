/**
 * Shared setup for the Unranked queue tests (tests/matchmakerUnranked.test.ts,
 * tests/unrankedJoinGate.test.ts): a Matchmaker on an in-memory db with the
 * Unranked switch on, 16 active players, a fake scheduler and the helpers to
 * fill a queue, play a pop through to a match, and pair a duo.
 */
import { openDb, type DB } from '../src/db.js';
import { Matchmaker } from '../src/matchmaker.js';
import { upsertPlayer, activatePlayer } from '../src/players.js';
import { setSetting } from '../src/settings.js';
import { createDuoInvite, acceptDuoInvite } from '../src/duos.js';
import type { Scheduler } from '../src/lobby.js';
import type { QueueMode } from '../src/queueMode.js';

export const IDS = Array.from({ length: 16 }, (_, i) => `765611980000003${String(i).padStart(2, '0')}`);
export const [A, B] = IDS;

export class FakeScheduler implements Scheduler {
  timers = new Map<number, () => void>();
  private nextId = 1;
  set(fn: () => void, _ms: number): number {
    const id = this.nextId++;
    this.timers.set(id, fn);
    return id;
  }
  clear(id: number): void {
    this.timers.delete(id);
  }
  fireAll(): void {
    const fns = [...this.timers.values()];
    this.timers.clear();
    fns.forEach((fn) => fn());
  }
}

export interface UnrankedFixture {
  db: DB;
  mm: Matchmaker;
  sched: FakeScheduler;
  /** Match ids handed to the orchestrator, in order. */
  setupCalls: number[];
  /** Everything posted through deps.notify (Discord). */
  notes: string[];
  /** Every id in `ids` joins `mode`, in order. */
  fill(mode: QueueMode, ids: string[]): void;
  /** Everyone in the lobby readies, the vote is tallied, and the new match id
   *  (the last one handed to the orchestrator) is returned. */
  play(lobbyId: string): number;
}

export function unrankedFixture(): UnrankedFixture {
  const db = openDb(':memory:');
  for (const id of IDS) {
    upsertPlayer(db, { steamid: id, name: `n${id.slice(-2)}`, avatar: null }, []);
    activatePlayer(db, id);
  }
  setSetting(db, 'unranked_queue_enabled', '1');
  const sched = new FakeScheduler();
  const setupCalls: number[] = [];
  const notes: string[] = [];
  const mm = new Matchmaker(db, {
    broadcast: () => {},
    orchestrator: { setupMatch: async (id) => void setupCalls.push(id), finishMatch: async () => {} },
    scheduler: sched,
    rng: () => 0,
    notify: (m) => notes.push(m),
  });
  return {
    db, mm, sched, setupCalls, notes,
    fill: (mode, ids) => { for (const id of ids) mm.join(id, mode); },
    play: (lobbyId) => {
      const lob = mm.lobbies().find((l) => l.id === lobbyId);
      if (!lob) throw new Error(`no lobby ${lobbyId}`);
      for (const p of lob.snapshot.players) mm.ready(p);
      sched.fireAll();
      const id = setupCalls.at(-1);
      if (id === undefined) throw new Error(`lobby ${lobbyId} made no match`);
      return id;
    },
  };
}

/**
 * Make `a` and `b` a duo, straight in the db (invite and accept), before
 * either queues. Duos exist only once Season 1 is live (src/duos.ts
 * duoQueueLive), so this switches Season 1 on for the test's db.
 */
export function pairDuo(db: DB, a: string, b: string): void {
  db.prepare('UPDATE seasons SET ranks = 1').run();
  const inv = createDuoInvite(db, a, b, 'site');
  if (!inv.ok) throw new Error(inv.error);
  const r = acceptDuoInvite(db, inv.inviteId, b);
  if (!r.ok) throw new Error(r.error);
}
