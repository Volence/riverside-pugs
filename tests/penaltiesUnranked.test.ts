import { describe, it, expect, beforeEach } from 'vitest';
import { openDb, type DB } from '../src/db.js';
import { upsertPlayer, activatePlayer } from '../src/players.js';
import { setSetting } from '../src/settings.js';
import { Matchmaker } from '../src/matchmaker.js';
import { reapNoShowMatches } from '../src/noShow.js';
import { recordPenalty, activeTimeout, liftTimeout, offenseTimeout, penaltyHistory } from '../src/penalties.js';
import type { Scheduler } from '../src/lobby.js';

// Unranked offenses go on the one shared record (owner decision 4) with
// their own ladders (decision 6); spec "Inside an unranked game" > Penalties.

const IDS = Array.from({ length: 8 }, (_, i) => `7656119800000000${i + 1}`);
const P = IDS[0];
const T0 = new Date('2026-09-18T12:00:00Z');
const plus = (min: number) => new Date(T0.getTime() + min * 60_000);

class FakeScheduler implements Scheduler {
  timers = new Map<number, () => void>();
  private n = 1;
  set(fn: () => void): number { const id = this.n++; this.timers.set(id, fn); return id; }
  clear(id: number): void { this.timers.delete(id); }
  fireAll(): void { const f = [...this.timers.values()]; this.timers.clear(); f.forEach((x) => x()); }
}

let db: DB;
beforeEach(() => {
  db = openDb(':memory:');
  for (const id of IDS) { upsertPlayer(db, { steamid: id, name: id.slice(-1), avatar: null }, []); activatePlayer(db, id); }
});

describe('unranked penalty sources', () => {
  it('an unranked ready-check fail is recorded as unranked and blocks both queues', () => {
    setSetting(db, 'unranked_queue_enabled', '1');
    const sched = new FakeScheduler();
    const mm = new Matchmaker(db, { broadcast: () => {}, orchestrator: { setupMatch: async () => {}, finishMatch: async () => {} }, scheduler: sched });
    for (const id of IDS) expect(mm.join(id, 'unranked').ok).toBe(true);
    sched.fireAll();
    expect(penaltyHistory(db, IDS[0])[0]).toMatchObject({ kind: 'ready_fail', queue: 'unranked' });
    expect(mm.join(IDS[0]).ok).toBe(false);
    expect(mm.join(IDS[0], 'unranked').ok).toBe(false);
  });

  it('an unranked no-show is recorded as unranked', () => {
    const release = { release: () => {} } as never;
    const id = Number(db.prepare(
      "INSERT INTO matches (season_id, state, campaign, kind, origin, went_live_at) VALUES (1, 'live', 'dead_air', 'unranked', 'queue', datetime('now', '-20 minutes'))",
    ).run().lastInsertRowid);
    const ins = db.prepare('INSERT INTO match_players (match_id, player_id, team) VALUES (?, ?, ?)');
    IDS.forEach((p, i) => ins.run(id, p, i < 4 ? 'a' : 'b'));
    expect(reapNoShowMatches(db, release)).toEqual([id]);
    expect(penaltyHistory(db, IDS[0])[0]).toMatchObject({ kind: 'no_show', matchId: id, queue: 'unranked' });
  });
});

describe('the shared timeout across both queues', () => {
  it('the newest offense picks the ladder, the shared count picks the rung', () => {
    setSetting(db, 'unranked_penalty_minutes', '[2,7,30]');
    recordPenalty(db, P, 'ready_fail', null, T0, 'ranked');
    recordPenalty(db, P, 'ready_fail', null, plus(1), 'unranked');
    expect(activeTimeout(db, P, plus(2))).toEqual({ until: plus(8), offenses: 2, kind: 'ready_fail', queue: 'unranked' });
  });

  it('a later offense on a shorter ladder never shortens the running timeout', () => {
    setSetting(db, 'unranked_penalty_minutes', '[1,1,1]');
    recordPenalty(db, P, 'ready_fail', null, T0, 'ranked');
    recordPenalty(db, P, 'ready_fail', null, plus(1), 'ranked');     // ends plus(16)
    recordPenalty(db, P, 'ready_fail', null, plus(2), 'unranked');   // would end plus(3)
    expect(activeTimeout(db, P, plus(3))?.until).toEqual(plus(16));
  });

  it('offenseTimeout reads the rung from the offense\'s own queue', () => {
    setSetting(db, 'unranked_penalty_minutes', '[2,7,30]');
    recordPenalty(db, P, 'ready_fail', null, T0, 'ranked');
    recordPenalty(db, P, 'ready_fail', null, plus(1), 'unranked');
    const [unranked, ranked] = penaltyHistory(db, P);
    expect(offenseTimeout(db, unranked.id)).toMatchObject({ minutes: 7, offense: 2 });
    expect(offenseTimeout(db, ranked.id)).toMatchObject({ minutes: 5, offense: 1 });
  });

  it('lift clears offenses of both queues', () => {
    recordPenalty(db, P, 'ready_fail', null, T0, 'ranked');
    recordPenalty(db, P, 'ready_fail', null, plus(1), 'unranked');
    expect(activeTimeout(db, P, plus(2))).not.toBeNull();
    expect(liftTimeout(db, P, IDS[7], plus(2))).toEqual({ cleared: 2, kinds: ['ready_fail'] });
    expect(activeTimeout(db, P, plus(2))).toBeNull();
    expect(penaltyHistory(db, P).map((r) => [r.queue, r.clearedBy])).toEqual([['unranked', IDS[7]], ['ranked', IDS[7]]]);
  });
});
