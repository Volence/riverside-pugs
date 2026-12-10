import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { DB } from '../src/db.js';
import { UNRANKED_OFF, unrankedGuardMessage, type Matchmaker } from '../src/matchmaker.js';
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

describe('the two queues together', () => {
  const X = IDS[15];
  /** The guard at 8 is effectively off: it can only act on a full ranked
   *  queue, which pops first. Tests of the pop and put-back rules use it so
   *  the guard is not what moves anyone. */
  const guardOff = () => setSetting(db, 'unranked_ranked_guard', '8');
  /** Everyone in the lobby but `missing` readies; the ready check ends. */
  const failWithout = (lobbyId: string, missing: string) => {
    const lob = mm.lobbies().find((l) => l.id === lobbyId)!;
    for (const p of lob.snapshot.players) if (p !== missing) mm.ready(p);
    sched.fireAll();
  };

  it('a player may sit in both queues, and a pop of either takes them out of the other', () => {
    guardOff();
    mm.join(X, 'unranked'); mm.join(X);
    expect([mm.isQueued(X, 'ranked'), mm.isQueued(X, 'unranked')]).toEqual([true, true]);
    fill('ranked', IDS.slice(0, 7));
    expect(mm.lobbies('ranked')[0].snapshot.players).toContain(X);
    expect(mm.isQueued(X, 'unranked')).toBe(false);
    expect(mm.join(X, 'unranked')).toEqual({ ok: false, error: 'already in a lobby' });
    // The other way: an unranked pop takes its players out of ranked.
    const Y = IDS[14];
    mm.join(Y); mm.join(Y, 'unranked');
    fill('unranked', IDS.slice(7, 14));
    expect(mm.lobbies('unranked')[0].snapshot.players).toContain(Y);
    expect(mm.isQueued(Y, 'ranked')).toBe(false);
    expect(mm.join(Y)).toEqual({ ok: false, error: 'already in a lobby' });
  });

  it('a failed ready check puts the blameless back at the front of the popped queue and at the back of the other, only if they were in it', () => {
    guardOff();
    const U1 = IDS[14];
    mm.join(X, 'unranked'); mm.join(U1, 'unranked');
    fill('ranked', [X, ...IDS.slice(0, 7)]);
    const [lob] = mm.lobbies('ranked');
    expect(queued('unranked')).toEqual([U1]);
    failWithout(lob.id, IDS[6]);
    expect(queued('ranked')).toEqual([X, ...IDS.slice(0, 6)]);
    expect(queued('unranked')).toEqual([U1, X]);
    expect(mm.isQueued(IDS[0], 'unranked')).toBe(false); // was never in unranked
    expect(mm.isQueued(IDS[6], 'ranked') || mm.isQueued(IDS[6], 'unranked')).toBe(false);
  });

  it('a staff cancel puts back the same way', () => {
    guardOff();
    const U1 = IDS[14];
    mm.join(X, 'unranked'); mm.join(U1, 'unranked');
    fill('ranked', [X, ...IDS.slice(0, 7)]);
    const [lob] = mm.lobbies('ranked');
    expect(mm.cancelLobby(lob.id, [IDS[6]])).toMatchObject({ ok: true, mode: 'ranked', requeued: [X, ...IDS.slice(0, 6)] });
    expect(queued('ranked')).toEqual([X, ...IDS.slice(0, 6)]);
    expect(queued('unranked')).toEqual([U1, X]);
    expect(mm.isQueued(IDS[6], 'ranked') || mm.isQueued(IDS[6], 'unranked')).toBe(false);
  });

  it('a failed unranked pop puts an in-both player back at the front of unranked and the back of ranked', () => {
    guardOff();
    const R1 = IDS[14];
    mm.join(R1); mm.join(X); mm.join(X, 'unranked');
    fill('unranked', IDS.slice(0, 7));
    const [lob] = mm.lobbies('unranked');
    expect(queued('ranked')).toEqual([R1]);
    failWithout(lob.id, IDS[6]);
    expect(queued('unranked')).toEqual([X, ...IDS.slice(0, 6)]);
    expect(queued('ranked')).toEqual([R1, X]);
    expect(mm.isQueued(IDS[6], 'ranked') || mm.isQueued(IDS[6], 'unranked')).toBe(false);
  });

  it('a duo in both queues goes back to unranked as a pair', () => {
    guardOff();
    pairDuo(db, A, B); mm.join(A, 'unranked'); mm.join(A);
    fill('ranked', IDS.slice(2, 8));
    expect(mm.isQueued(A, 'unranked') || mm.isQueued(B, 'unranked')).toBe(false);
    mm.cancelLobby(mm.lobbies('ranked')[0].id, [IDS[7]]);
    expect(queued('unranked')).toEqual([A, B]);
    expect(mm.publicQueue('unranked').duos).toEqual([[A, B]]);
  });

  it('ranked is evaluated first when a put-back fills both queues at once', () => {
    guardOff();
    const U = IDS.slice(0, 8);
    const R = IDS.slice(8, 15);
    mm.join(X); mm.join(X, 'unranked');
    fill('unranked', U.slice(0, 7));             // unranked pops with X, out of ranked
    const [lob] = mm.lobbies('unranked');
    fill('ranked', R);                           // ranked 7
    mm.join(U[7], 'unranked');                   // unranked 1
    failWithout(lob.id, U[6]);                   // X back in both: unranked 8 and ranked 8 in one change
    expect(mm.lobbies('ranked')).toHaveLength(1);
    expect(mm.lobbies('ranked')[0].snapshot.players).toContain(X);
    expect(mm.lobbies('unranked')).toHaveLength(0);
    expect(queued('unranked')).toEqual([...U.slice(0, 6), U[7]]);
  });

  it('at the guard, in-both players leave unranked with a notice and the guarded event; their unranked join is refused', () => {
    const C = IDS[2];
    const guarded: unknown[] = [];
    mm.on({ unrankedGuarded: (r, n) => guarded.push([r, n]) });
    mm.join(A, 'unranked', 'discord'); mm.join(A);
    mm.join(B, 'unranked'); mm.join(B);
    fill('ranked', IDS.slice(3, 7));                         // ranked 6
    expect(mm.publicQueue('unranked').count).toBe(0);
    expect(guarded).toEqual([[[{ steamid: A, source: 'discord' }, { steamid: B, source: 'site' }], 6]]);
    expect(mm.stateFor(A).lobbyNotice?.unrankedGuard).toEqual({ rankedCount: 6 });
    expect(mm.stateFor(A).lobbyNotice?.mode).toBe('unranked');
    expect(mm.join(A, 'unranked')).toEqual({ ok: false, error: unrankedGuardMessage(6) });
    expect(unrankedGuardMessage(6)).toBe('the ranked queue is at 6/8 and about to pop; you stay in ranked only until it pops or you leave it');
    expect(mm.join(C, 'unranked')).toEqual({ ok: true });   // not in ranked
    mm.leave(IDS[3]);                                        // ranked 5
    expect(mm.isQueued(A, 'unranked')).toBe(false);          // no auto put-back
    expect(mm.join(A, 'unranked')).toEqual({ ok: true });
    expect(guarded).toHaveLength(1);
  });

  it('the guard reads its setting', () => {
    setSetting(db, 'unranked_ranked_guard', '7');
    mm.join(A, 'unranked'); mm.join(A);
    fill('ranked', IDS.slice(2, 7));                         // ranked 6
    expect(mm.isQueued(A, 'unranked')).toBe(true);
    mm.join(IDS[7]);                                         // ranked 7
    expect(mm.isQueued(A, 'unranked')).toBe(false);
  });

  it('a failed ranked pop does not put an in-both player back in unranked while ranked is at the guard', () => {
    mm.join(X, 'unranked');
    fill('ranked', IDS.slice(0, 7));                         // ranked 7; X not in ranked, so the guard takes nobody
    expect(mm.isQueued(X, 'unranked')).toBe(true);
    mm.join(X);                                              // ranked pops with X (in both)
    const [lob] = mm.lobbies('ranked');
    expect(mm.isQueued(X, 'unranked')).toBe(false);
    failWithout(lob.id, IDS[6]);                             // 7 back in ranked, over the guard of 6
    expect(queued('ranked')).toEqual([...IDS.slice(0, 6), X]);
    expect(mm.isQueued(X, 'unranked')).toBe(false);
    expect(mm.join(X, 'unranked')).toEqual({ ok: false, error: unrankedGuardMessage(7) });
  });

  it('a put-back into unranked refused by the guard tells the player the same way', () => {
    const guarded: unknown[] = [];
    mm.on({ unrankedGuarded: (r, n) => guarded.push([r, n]) });
    mm.join(X, 'unranked', 'discord');
    fill('ranked', IDS.slice(0, 7));                         // ranked 7; X not in ranked yet
    mm.join(X);                                              // ranked pops with X (in both)
    expect(guarded).toEqual([]);
    failWithout(mm.lobbies('ranked')[0].id, IDS[6]);        // 7 back in ranked, over the guard of 6
    expect(mm.isQueued(X, 'unranked')).toBe(false);
    expect(guarded).toEqual([[[{ steamid: X, source: 'discord' }], 7]]);
    expect(mm.stateFor(X).lobbyNotice).toMatchObject({ unrankedGuard: { rankedCount: 7 }, mode: 'unranked' });
  });

  it('a ready player guarded out of unranked after a failed ranked pop keeps the ready check failure in their notice', () => {
    mm.join(X, 'unranked', 'discord');
    fill('ranked', IDS.slice(0, 7));                         // ranked 7; X not in ranked yet
    mm.join(X);                                              // ranked pops with X (in both)
    failWithout(mm.lobbies('ranked')[0].id, IDS[6]);        // X readied; 7 back in ranked, over the guard
    const n = mm.stateFor(X).lobbyNotice;
    expect(n?.unrankedGuard).toEqual({ rankedCount: 7 });
    expect(n?.youWereReady).toBe(true);
    expect(n?.notReady.map((p) => p.steamid)).toEqual([IDS[6]]);
  });

  it('a put-back keeps where the player joined unranked from, for a later guard', () => {
    guardOff();
    const guarded: unknown[] = [];
    mm.on({ unrankedGuarded: (r, n) => guarded.push([r, n]) });
    mm.join(X, 'unranked', 'discord');
    fill('ranked', [X, ...IDS.slice(0, 7)]);
    failWithout(mm.lobbies('ranked')[0].id, IDS[6]);        // X back at the back of unranked; ranked 7
    expect(queued('unranked')).toEqual([X]);
    setSetting(db, 'unranked_ranked_guard', '7');
    mm.join(IDS[7], 'unranked');                             // any change
    expect(guarded).toEqual([[[{ steamid: X, source: 'discord' }], 7]]);
  });

  it('a failed unranked pop keeps the source of those it puts back', () => {
    const guarded: unknown[] = [];
    mm.on({ unrankedGuarded: (r, n) => guarded.push([r, n]) });
    mm.join(X, 'unranked', 'discord');
    fill('unranked', IDS.slice(0, 7));
    failWithout(mm.lobbies('unranked')[0].id, IDS[6]);      // X back at the front of unranked
    mm.join(X);
    fill('ranked', IDS.slice(7, 12));                        // ranked 6: the guard
    expect(guarded).toEqual([[[{ steamid: X, source: 'discord' }], 6]]);
  });

  it('a held unranked pop forced by its re-check timer still obeys the switch', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      setSetting(db, 'duo_hold_max_minutes', '1');
      pairDuo(db, A, B);
      fill('unranked', IDS.slice(2, 9));                     // 7 solos
      mm.join(A, 'unranked');                                // + the duo: 9, held
      expect(mm.lobbies('unranked')).toEqual([]);
      vi.setSystemTime(Date.now() + 2 * 60 * 1000);          // past the hold limit
      setSetting(db, 'unranked_queue_enabled', '0');
      sched.fireAll();                                       // the re-check timer
      expect(mm.lobbies('unranked')).toEqual([]);
      expect(mm.publicQueue('unranked').count).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  /** A duo (A, B) whose unranked pop failed through someone else: both are
   *  back at the front of unranked holding an unranked notice. */
  const duoWithUnrankedNotice = () => {
    pairDuo(db, A, B);
    fill('unranked', IDS.slice(2, 8)); mm.join(A, 'unranked');
    failWithout(mm.lobbies('unranked')[0].id, IDS[7]);
    expect(mm.stateFor(B).lobbyNotice?.mode).toBe('unranked');
  };

  it('a ranked duoMissed from staff remove does not keep an older notice\'s unranked mode', () => {
    guardOff();
    pairDuo(db, A, B);
    mm.join(A); mm.join(A, 'unranked');                      // the duo in both
    fill('unranked', IDS.slice(2, 8));                       // unranked pops with them, out of ranked
    failWithout(mm.lobbies('unranked')[0].id, IDS[7]);       // back in both, unranked notices
    expect(mm.stateFor(B).lobbyNotice?.mode).toBe('unranked');
    expect(queued('ranked')).toEqual([A, B]);
    mm.staffRemoveFromQueue(A, 'ranked');
    expect(mm.stateFor(B).lobbyNotice).toMatchObject({ duoMissed: { steamid: A } });
    expect(mm.stateFor(B).lobbyNotice?.mode).toBeUndefined();
  });

  it('a ranked duoMissed from an abort requeue does not keep an older notice\'s unranked mode', () => {
    duoWithUnrankedNotice();
    expect(mm.requeueAfterAbort([B])).toEqual([]);
    expect(mm.stateFor(B).lobbyNotice).toMatchObject({ duoMissed: { steamid: A } });
    expect(mm.stateFor(B).lobbyNotice?.mode).toBeUndefined();
  });

  it('a ranked duoNoRequeue does not keep an older notice\'s unranked mode', () => {
    duoWithUnrankedNotice();
    // A ranked PUG B was on, which A did not ask to queue again from.
    const pug = Number(db.prepare(
      "INSERT INTO matches (season_id, state, campaign, kind, origin, ended_at) VALUES (1, 'completed', 'dead_air', 'pug', 'queue', datetime('now'))",
    ).run().lastInsertRowid);
    expect(mm.requeueOne(B, pug)).toMatchObject({ ok: false });
    expect(mm.stateFor(B).lobbyNotice).toMatchObject({ duoNoRequeue: { steamid: A } });
    expect(mm.stateFor(B).lobbyNotice?.mode).toBeUndefined();
  });

  it('a put-back while ranked refills past the guard pops the player in ranked and says nothing about the guard', () => {
    const guarded: unknown[] = [];
    mm.on({ unrankedGuarded: (r, n) => guarded.push([r, n]) });
    mm.join(X, 'unranked', 'discord');
    fill('ranked', IDS.slice(0, 7));                         // ranked 7; X not in ranked yet
    mm.join(X);                                              // ranked pops with X (in both)
    const [lob] = mm.lobbies('ranked');
    fill('ranked', IDS.slice(7, 14));                        // seven more wait in ranked
    failWithout(lob.id, IDS[6]);                             // 7 back in front: 14, so ranked pops again
    const [again] = mm.lobbies('ranked');
    expect(again.snapshot.players).toContain(X);
    expect(guarded).toEqual([]);
    expect(mm.stateFor(X).lobbyNotice?.unrankedGuard).toBeUndefined();
    expect(mm.stateFor(X).lobbyNotice).toMatchObject({ youWereReady: true, notReady: [{ steamid: IDS[6] }] });
    // X was in both when this pop took them: a failed pop puts them back in unranked too.
    setSetting(db, 'unranked_ranked_guard', '8');
    for (const id of IDS.slice(8, 14)) mm.leave(id);        // nobody left to pop with
    failWithout(again.id, IDS[7]);
    expect(queued('ranked')).toEqual([...IDS.slice(0, 6), X]);
    expect(mm.isQueued(X, 'unranked')).toBe(true);
  });

  it('the guard never says the ranked queue is past 8', () => {
    const guarded: unknown[] = [];
    mm.on({ unrankedGuarded: (r, n) => guarded.push([r, n]) });
    guardOff();
    pairDuo(db, A, B);
    mm.join(X, 'unranked');
    fill('ranked', [X, ...IDS.slice(2, 8)]);                 // 7 solos, X one of them
    mm.join(A);                                              // + the duo: 9, held, nothing pops
    expect(mm.lobbies()).toEqual([]);
    expect(mm.isQueued(X, 'unranked')).toBe(false);
    expect(guarded).toEqual([[[{ steamid: X, source: 'site' }], 8]]);
    expect(mm.stateFor(X).lobbyNotice?.unrankedGuard).toEqual({ rankedCount: 8 });
    expect(mm.join(X, 'unranked')).toEqual({ ok: false, error: unrankedGuardMessage(8) });
  });

  it('an abort requeue into unranked obeys its switch and the ranked guard', () => {
    const C = IDS[2];
    setSetting(db, 'unranked_queue_enabled', '0');
    expect(mm.requeueAfterAbort([A], 'unranked')).toEqual([]);
    expect(mm.isQueued(A, 'ranked') || mm.isQueued(A, 'unranked')).toBe(false);
    setSetting(db, 'unranked_queue_enabled', '1');
    mm.join(A);
    fill('ranked', IDS.slice(3, 8));                         // ranked 6 with A: the guard
    expect(mm.requeueAfterAbort([A, C], 'unranked')).toEqual([C]);
    expect(queued('unranked')).toEqual([C]);
  });
});

describe('switching the Unranked queue off', () => {
  const off = () => setSetting(db, 'unranked_queue_enabled', '0');
  const CLOSED = { notReady: [], youWereReady: true, mode: 'unranked', unrankedClosed: true };

  it('each player taken out of the Unranked queue by the switch-off gets the closed notice', () => {
    const C = IDS[2];
    mm.join(C, 'unranked'); mm.join(A, 'unranked');
    off();
    mm.join(B);                                              // any change
    expect(mm.publicQueue('unranked').count).toBe(0);
    expect(mm.stateFor(C).lobbyNotice).toEqual(CLOSED);
    expect(mm.stateFor(A).lobbyNotice).toEqual(CLOSED);
    expect(mm.stateFor(B).lobbyNotice).toBeNull();           // never in Unranked
  });

  it('while the switch is off the ranked guard says nothing: no guard notice, no guarded event', () => {
    const guarded: unknown[] = [];
    mm.on({ unrankedGuarded: (r, n) => guarded.push([r, n]) });
    mm.join(A, 'unranked', 'discord'); mm.join(A);
    fill('ranked', IDS.slice(3, 7));                         // ranked 5, under the guard of 6
    expect(mm.isQueued(A, 'unranked')).toBe(true);
    off();
    mm.join(IDS[7]);                                         // ranked 6: the guard would fire
    expect(mm.isQueued(A, 'unranked')).toBe(false);
    expect(guarded).toEqual([]);
    expect(mm.stateFor(A).lobbyNotice?.unrankedGuard).toBeUndefined();
    expect(mm.stateFor(A).lobbyNotice).toEqual(CLOSED);
  });

  it('the closed line joins a notice the player already holds and keeps its queue', () => {
    const X = IDS[15];
    setSetting(db, 'unranked_ranked_guard', '8');
    mm.join(X, 'unranked');
    fill('ranked', IDS.slice(0, 7));
    mm.join(X);                                              // ranked pops with X (in both)
    const lob = mm.lobbies('ranked')[0];
    for (const p of lob.snapshot.players) if (p !== IDS[6]) mm.ready(p);
    sched.fireAll();                                         // X back at the front of ranked, back in unranked
    expect(mm.isQueued(X, 'unranked')).toBe(true);
    off();
    mm.leave(IDS[0]);                                        // any change (ranked 6, nothing pops)
    const n = mm.stateFor(X).lobbyNotice;
    expect(n).toMatchObject({ youWereReady: true, notReady: [{ steamid: IDS[6] }], unrankedClosed: true });
    expect(n?.mode).toBeUndefined();                         // still the ranked ready check's notice
  });

  it('a failed ranked pop that took a player out of Unranked tells them it closed when the switch went off meanwhile', () => {
    const X = IDS[15];
    setSetting(db, 'unranked_ranked_guard', '8');
    mm.join(X, 'unranked');
    fill('ranked', IDS.slice(0, 7));
    mm.join(X);                                              // ranked pops with X (in both)
    off();
    const lob = mm.lobbies('ranked')[0];
    for (const p of lob.snapshot.players) if (p !== IDS[6]) mm.ready(p);
    sched.fireAll();
    expect(queued('ranked')).toEqual([...IDS.slice(0, 6), X]);
    expect(mm.isQueued(X, 'unranked')).toBe(false);
    const n = mm.stateFor(X).lobbyNotice;
    expect(n).toMatchObject({ youWereReady: true, notReady: [{ steamid: IDS[6] }], unrankedClosed: true });
    expect(n?.mode).toBeUndefined();
    expect(mm.stateFor(IDS[0]).lobbyNotice?.unrankedClosed).toBeUndefined(); // never in Unranked
  });

  it('an Unranked pop cancelled while the switch is off puts nobody back and its notice says the queue is closed', () => {
    fill('unranked', IDS.slice(0, 8));
    const [lob] = mm.lobbies('unranked');
    off();
    expect(mm.cancelLobby(lob.id)).toMatchObject({ ok: true, mode: 'unranked', requeued: [] });
    expect(mm.publicQueue('unranked').count).toBe(0);
    expect(mm.stateFor(IDS[0]).lobbyNotice).toEqual({ ...CLOSED, cancelled: true });
  });

  it('a failed Unranked ready check while the switch is off: the ready are told the queue is closed', () => {
    fill('unranked', IDS.slice(0, 8));
    off();
    for (const p of IDS.slice(0, 7)) mm.ready(p);           // IDS[7] misses it
    sched.fireAll();
    expect(mm.publicQueue('unranked').count).toBe(0);
    expect(mm.stateFor(IDS[0]).lobbyNotice).toMatchObject({ youWereReady: true, mode: 'unranked', unrankedClosed: true });
    // Not put back, so not told the queue is closed either: their notice is the timeout.
    expect(mm.stateFor(IDS[7]).lobbyNotice?.unrankedClosed).toBeUndefined();
  });
});
