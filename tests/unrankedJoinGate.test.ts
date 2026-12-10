import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { DB } from '../src/db.js';
import type { Matchmaker } from '../src/matchmaker.js';
import { setSetting } from '../src/settings.js';
import { setRequeue } from '../src/matchRequeue.js';
import type { QueueMode } from '../src/queueMode.js';
import { unrankedFixture, pairDuo, IDS, A, type FakeScheduler } from './unrankedFixture.js';

const BARRED = IDS[15];

// Who the gate bars right now: BARRED from the start of each test, and
// anyone a test bars part way through (after they joined).
const gate = vi.hoisted(() => ({ barred: new Set<string>() }));

// The real gate is always open today; the planned rules (new players only,
// staff "barred from Unranked") plug in there. Every Unranked join path must
// ask it.
vi.mock('../src/queueGate.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/queueGate.js')>();
  return {
    ...real,
    unrankedJoinBlock: vi.fn((_db: unknown, steamid: string) => (gate.barred.has(steamid) ? 'barred from unranked' : null)),
  };
});

let db: DB;
let mm: Matchmaker;
let sched: FakeScheduler;
let fill: (mode: QueueMode, ids: string[]) => void;

beforeEach(() => {
  ({ db, mm, sched, fill } = unrankedFixture());
  gate.barred = new Set([BARRED]);
});

const queued = (mode: QueueMode) => mm.publicQueue(mode).players.map((p) => p.steamid);
const failWithout = (missing: string) => {
  const lob = mm.lobbies()[0];
  for (const p of lob.snapshot.players) if (p !== missing) mm.ready(p);
  sched.fireAll();
};

describe('the Unranked join gate', () => {
  it('a barred player cannot join unranked, and ranked is unaffected', () => {
    expect(mm.join(BARRED, 'unranked')).toEqual({ ok: false, error: 'barred from unranked' });
    expect(mm.isQueued(BARRED, 'unranked')).toBe(false);
    expect(mm.join(BARRED)).toEqual({ ok: true });
    expect(mm.isQueued(BARRED, 'ranked')).toBe(true);
  });

  it('a barred player is not put back into unranked after a failed ranked pop', () => {
    setSetting(db, 'unranked_ranked_guard', '8');
    gate.barred.clear();
    mm.join(BARRED, 'unranked');
    fill('ranked', [BARRED, ...IDS.slice(0, 7)]);
    gate.barred.add(BARRED);                                 // barred during the ready check
    failWithout(IDS[6]);
    expect(mm.isQueued(BARRED, 'ranked')).toBe(true);
    expect(mm.isQueued(BARRED, 'unranked')).toBe(false);
  });

  it('a barred player is not put back at the front of unranked after a failed unranked pop', () => {
    gate.barred.clear();
    fill('unranked', [BARRED, ...IDS.slice(0, 7)]);
    gate.barred.add(BARRED);
    failWithout(IDS[6]);
    expect(queued('unranked')).toEqual(IDS.slice(0, 6));
  });

  it('a duo goes back to unranked whole or not at all: a barred partner keeps both out', () => {
    setSetting(db, 'unranked_ranked_guard', '8');
    gate.barred.clear();
    pairDuo(db, A, BARRED);
    mm.join(A, 'unranked'); mm.join(A);                      // the duo in both
    fill('ranked', IDS.slice(1, 7));
    gate.barred.add(BARRED);
    failWithout(IDS[6]);
    expect(queued('ranked')).toEqual([A, BARRED, ...IDS.slice(1, 6)]);
    expect(queued('unranked')).toEqual([]);
  });

  it('a barred player is not requeued into unranked after a match or an abort', () => {
    const id = Number(db.prepare(
      "INSERT INTO matches (season_id, state, campaign, kind, origin, ended_at) VALUES (1, 'completed', 'dead_air', 'unranked', 'queue', datetime('now'))",
    ).run().lastInsertRowid);
    const ins = db.prepare('INSERT INTO match_players (match_id, player_id, team) VALUES (?, ?, ?)');
    [BARRED, ...IDS.slice(0, 7)].forEach((p, i) => ins.run(id, p, i < 4 ? 'a' : 'b'));
    setRequeue(db, id, BARRED, true);
    setRequeue(db, id, IDS[0], true);
    const r = mm.requeueAfterMatch(id);
    expect(r.get(BARRED)).toEqual({ ok: false, error: 'barred from unranked' });
    expect(r.get(IDS[0])).toEqual({ ok: true });
    expect(mm.requeueAfterAbort([BARRED, IDS[1]], 'unranked')).toEqual([IDS[1]]);
    expect(queued('unranked')).toEqual([IDS[1], IDS[0]]);
    expect(mm.isQueued(BARRED, 'unranked') || mm.isQueued(BARRED, 'ranked')).toBe(false);
  });
});
