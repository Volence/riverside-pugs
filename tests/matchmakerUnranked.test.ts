import { describe, it, expect, beforeEach } from 'vitest';
import type { DB } from '../src/db.js';
import { UNRANKED_OFF, type Matchmaker } from '../src/matchmaker.js';
import { setSetting } from '../src/settings.js';
import { setNextPick, nextPick, lobbyPickView } from '../src/healthRunPicks.js';
import { HEALTH_RUN_SETTING } from '../src/healthRunMode.js';
import type { QueueMode } from '../src/queueMode.js';
import { unrankedFixture, pairDuo, IDS, A, B, type FakeScheduler } from './unrankedFixture.js';

let db: DB;
let mm: Matchmaker;
let sched: FakeScheduler;
let notes: string[];
let setupCalls: number[];
let fill: (mode: QueueMode, ids: string[]) => void;
let play: (lobbyId: string) => number;

beforeEach(() => {
  ({ db, mm, sched, notes, setupCalls, fill, play } = unrankedFixture());
});

const queued = (mode: QueueMode) => mm.publicQueue(mode).players.map((p) => p.steamid);

describe('the Unranked queue in the matchmaker', () => {
  it('refuses an unranked join while the switch is off, and stateFor says nothing about unranked', () => {
    setSetting(db, 'unranked_queue_enabled', '0');
    expect(mm.join(A, 'unranked')).toEqual({ ok: false, error: UNRANKED_OFF });
    expect(mm.stateFor(A).unrankedQueue).toBeNull();
  });

  it('keeps the two queues apart', () => {
    mm.join(A, 'unranked'); mm.join(B);
    expect(queued('unranked')).toEqual([A]);
    expect(queued('ranked')).toEqual([B]);
    expect(mm.stateFor(A).unrankedQueue).toMatchObject({ count: 1, joined: true, guardAt: 6 });
    expect(mm.stateFor(A).queue.joined).toBe(false);
    expect([mm.isQueued(A, 'unranked'), mm.isQueued(A, 'ranked')]).toEqual([true, false]);
    mm.leave(A, 'unranked');
    expect(queued('unranked')).toEqual([]);
    expect(queued('ranked')).toEqual([B]);
  });

  it('eight unranked joins pop an unranked lobby that becomes an unranked queue match', () => {
    const seen: [string, QueueMode | undefined][] = [];
    const done: [string, number, QueueMode | undefined][] = [];
    mm.on({ lobbyStarted: (id, _p, mode) => seen.push([id, mode]), lobbyCompleted: (id, m, mode) => done.push([id, m, mode]) });
    fill('unranked', IDS.slice(0, 8));
    const [lob] = mm.lobbies('unranked');
    expect(lob.mode).toBe('unranked');
    expect(seen).toEqual([[lob.id, 'unranked']]);
    expect(mm.lobbies('ranked')).toEqual([]);
    expect(mm.publicQueue('unranked').phase).toBe('ready_check');
    expect(mm.publicQueue().phase).toBeNull();
    expect(mm.adminLobbies().map((l) => l.mode)).toEqual(['unranked']);
    expect(notes).toEqual(['🔔 Unranked queue popped, ready check started!']);
    expect(mm.stateFor(IDS[0]).lobby?.mode).toBe('unranked');
    const id = play(lob.id);
    expect(db.prepare('SELECT kind, origin FROM matches WHERE id = ?').get(id)).toEqual({ kind: 'unranked', origin: 'queue' });
    expect(done).toEqual([[lob.id, id, 'unranked']]);
    expect(mm.stateFor(IDS[0]).match?.unranked).toBe(true);
  });

  it('a ranked pop still makes a PUG, says so as before and is marked ranked', () => {
    fill('ranked', IDS.slice(0, 8));
    const [lob] = mm.lobbies();
    expect(lob.mode).toBe('ranked');
    expect(notes.filter((n) => n.startsWith('🔔'))).toEqual(['🔔 Queue popped, ready check started!']);
    expect(mm.stateFor(IDS[0]).lobby?.mode).toBe('ranked');
    const id = play(lob.id);
    expect(db.prepare('SELECT kind FROM matches WHERE id = ?').get(id)).toEqual({ kind: 'pug' });
    expect(mm.stateFor(IDS[0]).match?.unranked).toBe(false);
  });

  it('an unranked pop writes no balance log and leaves the one-shot health-run pick for ranked', () => {
    setSetting(db, HEALTH_RUN_SETTING, 'selected');
    expect(setNextPick(db, true, IDS[15])).toMatchObject({ ok: true, changed: true });
    fill('unranked', IDS.slice(0, 8));
    play(mm.lobbies('unranked')[0].id);
    expect(db.prepare('SELECT COUNT(*) AS n FROM match_balance_log').get()).toEqual({ n: 0 });
    expect(nextPick(db)).not.toBeNull();
    fill('ranked', IDS.slice(8, 16));
    expect(lobbyPickView(db, mm.lobbies('ranked')[0].id)).toMatchObject({ picked: true, source: 'next' });
  });

  it('an unranked slot ballot is recorded but leaves the ballot bumps alone', () => {
    setSetting(db, 'ballot_mode', 'slots');
    const bumps = () => db.prepare('SELECT slug, bump FROM ballot_bumps ORDER BY slug').all();
    // Three votes for the option that loses: on a ranked ballot that bumps it.
    const voteAndPlay = (lobbyId: string) => {
      const lob = mm.lobbies().find((l) => l.id === lobbyId)!;
      const [lose, win] = lob.snapshot.options;
      const players = lob.snapshot.players;
      for (const p of players) mm.ready(p);
      players.forEach((p, i) => mm.vote(p, i < 3 ? lose : win));
      sched.fireAll();
      return { matchId: setupCalls.at(-1)!, lose };
    };
    const before = bumps();
    fill('unranked', IDS.slice(0, 8));
    const { matchId } = voteAndPlay(mm.lobbies('unranked')[0].id);
    expect(bumps()).toEqual(before);
    expect(db.prepare('SELECT match_id, votes_json IS NOT NULL AS tallied FROM ballots').get()).toEqual({ match_id: matchId, tallied: 1 });
    // A ranked one still moves them.
    fill('ranked', IDS.slice(8, 16));
    const { lose } = voteAndPlay(mm.lobbies('ranked')[0].id);
    expect(bumps()).toContainEqual(expect.objectContaining({ slug: lose }));
  });

  it('a duo queues unranked together', () => {
    pairDuo(db, A, B);
    mm.join(A, 'unranked');
    expect(queued('unranked')).toEqual([A, B]);
    expect(mm.stateFor(A).unrankedQueue?.duos).toEqual([[A, B]]);
    expect(queued('ranked')).toEqual([]);
    mm.leave(B, 'unranked');
    expect(mm.publicQueue('unranked').count).toBe(0);
  });

  it('side games are ranked only', () => {
    mm.join(A, 'unranked');
    expect(mm.setSideOptIn(A, true)).toEqual({ ok: false, error: 'join the queue first' });
    expect(mm.sideCandidates()).toEqual([]);
  });

  it('leaving the unranked queue keeps the ranked side-game opt-in', () => {
    mm.join(A); mm.join(A, 'unranked');
    expect(mm.setSideOptIn(A, true)).toEqual({ ok: true });
    mm.leave(A, 'unranked');
    expect(mm.isSideOptedIn(A)).toBe(true);
    expect(mm.sideCandidates()).toEqual([A]);
  });

  it('switching unranked off empties its queue on the next change and lets a running pop finish', () => {
    fill('unranked', IDS.slice(0, 8)); mm.join(IDS[8], 'unranked');
    setSetting(db, 'unranked_queue_enabled', '0');
    mm.join(IDS[9]); // any change
    expect(mm.publicQueue('unranked').count).toBe(0);
    const id = play(mm.lobbies('unranked')[0].id);
    expect(db.prepare('SELECT kind FROM matches WHERE id = ?').get(id)).toEqual({ kind: 'unranked' });
  });

  it('a failed unranked ready check puts the ready back at the front of unranked, with an unranked notice', () => {
    const failed: [string, QueueMode | undefined][] = [];
    mm.on({ lobbyFailed: (id, _r, _n, mode) => failed.push([id, mode]) });
    fill('unranked', IDS.slice(0, 8));
    const [lob] = mm.lobbies('unranked');
    for (const p of IDS.slice(0, 7)) mm.ready(p); // IDS[7] misses it
    sched.fireAll();
    expect(failed).toEqual([[lob.id, 'unranked']]);
    expect(queued('unranked')).toEqual(IDS.slice(0, 7));
    expect(queued('ranked')).toEqual([]);
    expect(mm.stateFor(IDS[0]).lobbyNotice).toMatchObject({ mode: 'unranked', youWereReady: true });
  });

  it('staff cancel of an unranked pop requeues to unranked and names the mode', () => {
    fill('unranked', IDS.slice(0, 8));
    const [lob] = mm.lobbies('unranked');
    expect(mm.cancelLobby(lob.id, [IDS[0]])).toMatchObject({ ok: true, mode: 'unranked', requeued: IDS.slice(1, 8) });
    expect(queued('unranked')).toEqual(IDS.slice(1, 8));
    expect(queued('ranked')).toEqual([]);
  });

  it('remove takes a player out of both queues', () => {
    mm.join(A); mm.join(A, 'unranked');
    mm.remove(A);
    expect([mm.isQueued(A, 'ranked'), mm.isQueued(A, 'unranked')]).toEqual([false, false]);
  });

  it('removing a player from an unranked pop puts the others back in unranked', () => {
    fill('unranked', IDS.slice(0, 8));
    mm.remove(IDS[0]);
    expect(queued('unranked')).toEqual(IDS.slice(1, 8));
    expect(queued('ranked')).toEqual([]);
  });

  it('staff remove from one queue leaves the other alone', () => {
    mm.join(A); mm.join(A, 'unranked');
    mm.staffRemoveFromQueue(A, 'unranked');
    expect([mm.isQueued(A, 'ranked'), mm.isQueued(A, 'unranked')]).toEqual([true, false]);
  });
});
