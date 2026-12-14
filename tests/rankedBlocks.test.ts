import { describe, it, expect, beforeEach } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { openDb, type DB } from '../src/db.js';
import { loadConfig } from '../src/config.js';
import { buildServer } from '../src/server.js';
import { authedCookie, stubOrchestrator } from './helpers.js';
import { activeRankedBlock, blockFromRanked, liftRankedBlock } from '../src/rankedBlocks.js';
import { setSetting } from '../src/settings.js';
import { setRequeue } from '../src/matchRequeue.js';
import type { Matchmaker } from '../src/matchmaker.js';
import type { QueueMode } from '../src/queueMode.js';
import { unrankedFixture, pairDuo, IDS, A, type FakeScheduler } from './unrankedFixture.js';

const STAFF = '76561198000000299';
const P1 = '76561198000000201';
const P2 = '76561198000000202';

describe('rankedBlocks store', () => {
  it('creates, expires, and lifts blocks cleanly', () => {
    const db = openDb(':memory:');
    db.prepare('INSERT INTO players (steamid, name) VALUES (?, ?)').run(P1, 'mizi');
    db.prepare('INSERT INTO players (steamid, name) VALUES (?, ?)').run(STAFF, 'boss');
    const t0 = new Date('2026-12-14T00:00:00.000Z');
    const t30 = new Date('2026-12-14T00:30:00.000Z');
    const t61 = new Date('2026-12-14T01:01:00.000Z');

    expect(activeRankedBlock(db, P1, t0)).toBeNull();
    blockFromRanked(db, P1, STAFF, 'saferoom nights first', 60, t0);
    expect(activeRankedBlock(db, P1, t30)).toMatchObject({
      playerId: P1,
      reason: 'saferoom nights first',
      createdBy: STAFF,
      createdByName: 'boss',
      expiresAt: '2026-12-14T01:00:00.000Z',
    });
    expect(activeRankedBlock(db, P1, t61)).toBeNull();

    // Permanent block lifts cleanly and reports false when already lifted.
    blockFromRanked(db, P1, STAFF, 'still ignoring comms', null, t61);
    expect(activeRankedBlock(db, P1, t61)?.expiresAt).toBeNull();
    expect(liftRankedBlock(db, P1, STAFF, t61)).toBe(true);
    expect(activeRankedBlock(db, P1, t61)).toBeNull();
    expect(liftRankedBlock(db, P1, STAFF, t61)).toBe(false);
  });
});

describe('ranked block enforcement in matchmaker', () => {
  const BARRED = IDS[15];
  let db: DB;
  let mm: Matchmaker;
  let sched: FakeScheduler;
  let fill: (mode: QueueMode, ids: string[]) => void;

  beforeEach(() => {
    ({ db, mm, sched, fill } = unrankedFixture());
  });

  const queued = (mode: QueueMode) => mm.publicQueue(mode).players.map((p) => p.steamid);
  const failWithout = (missing: string) => {
    const lob = mm.lobbies()[0];
    for (const p of lob.snapshot.players) if (p !== missing) mm.ready(p);
    sched.fireAll();
  };

  it('blocks ranked join while leaving unranked open, and shows rankedBlock in stateFor without reason', () => {
    blockFromRanked(db, BARRED, STAFF, 'internal staff note', null);
    const res = mm.join(BARRED, 'ranked');
    expect(res.ok).toBe(false);
    expect(res.error).toContain('restricted from the ranked queue');
    expect(res.error).not.toContain('internal staff note');
    expect(mm.isQueued(BARRED, 'ranked')).toBe(false);

    // Unranked stays open.
    expect(mm.join(BARRED, 'unranked')).toEqual({ ok: true });
    expect(mm.isQueued(BARRED, 'unranked')).toBe(true);

    // StateSnapshot exposes expiresAt only, never the staff reason.
    const st = mm.stateFor(BARRED);
    expect(st.rankedBlock).toEqual({ expiresAt: null });
    expect(JSON.stringify(st)).not.toContain('internal staff note');
  });

  it('blocks a duo partner from pulling a ranked-blocked player into ranked, but allows unranked', () => {
    pairDuo(db, A, BARRED);
    blockFromRanked(db, BARRED, STAFF, 'needs practice', null);
    const r = mm.join(A, 'ranked');
    expect(r.ok).toBe(false);
    expect(r.error).toContain('restricted from the ranked queue');
    expect(mm.isQueued(A, 'ranked')).toBe(false);
    expect(mm.isQueued(BARRED, 'ranked')).toBe(false);

    expect(mm.join(A, 'unranked')).toEqual({ ok: true });
    expect(mm.isQueued(A, 'unranked')).toBe(true);
    expect(mm.isQueued(BARRED, 'unranked')).toBe(true);
  });

  it('rankedBlocked removes from ranked queue (and duo partner) while keeping unranked intact', () => {
    setSetting(db, 'unranked_ranked_guard', '8');
    pairDuo(db, A, BARRED);
    expect(mm.join(BARRED, 'ranked')).toEqual({ ok: true });
    expect(mm.join(BARRED, 'unranked')).toEqual({ ok: true });

    blockFromRanked(db, BARRED, STAFF, 'needs saferoom', null);
    mm.rankedBlocked(BARRED);

    expect(mm.isQueued(BARRED, 'ranked')).toBe(false);
    expect(mm.isQueued(A, 'ranked')).toBe(false);
    expect(mm.stateFor(A).lobbyNotice?.duoMissed?.steamid).toBe(BARRED);
    expect(mm.isQueued(BARRED, 'unranked')).toBe(true);
    expect(mm.isQueued(A, 'unranked')).toBe(true);
  });

  it('rankedBlocked cancels an active ranked pop and puts the other 7 back at the front', () => {
    fill('ranked', [BARRED, ...IDS.slice(0, 7)]);
    expect(mm.lobbies()).toHaveLength(1);

    blockFromRanked(db, BARRED, STAFF, 'needs saferoom', null);
    mm.rankedBlocked(BARRED);

    expect(mm.lobbies()).toHaveLength(0);
    expect(queued('ranked')).toEqual(IDS.slice(0, 7));
    expect(mm.stateFor(IDS[0]).lobbyNotice?.removed?.steamid).toBe(BARRED);
  });

  it('rankedBlocked does not cancel an active unranked pop', () => {
    fill('unranked', [BARRED, ...IDS.slice(0, 7)]);
    expect(mm.lobbies()).toHaveLength(1);

    blockFromRanked(db, BARRED, STAFF, 'needs saferoom', null);
    mm.rankedBlocked(BARRED);

    expect(mm.lobbies()).toHaveLength(1);
  });

  it('does not put a newly ranked-blocked player back into ranked after a failed pop', () => {
    setSetting(db, 'unranked_ranked_guard', '8');
    mm.join(BARRED, 'ranked');
    fill('unranked', [BARRED, ...IDS.slice(0, 7)]);
    blockFromRanked(db, BARRED, STAFF, 'mid pop', null);
    failWithout(IDS[6]);
    expect(mm.isQueued(BARRED, 'unranked')).toBe(true);
    expect(mm.isQueued(BARRED, 'ranked')).toBe(false);
  });

  it('does not requeue a ranked-blocked player into ranked after a match or an abort', () => {
    blockFromRanked(db, BARRED, STAFF, 'needs saferoom', null);
    const id = Number(db.prepare(
      "INSERT INTO matches (season_id, state, campaign, kind, origin, ended_at) VALUES (1, 'completed', 'dead_air', 'pug', 'queue', datetime('now'))",
    ).run().lastInsertRowid);
    const ins = db.prepare('INSERT INTO match_players (match_id, player_id, team) VALUES (?, ?, ?)');
    [BARRED, ...IDS.slice(0, 7)].forEach((p, i) => ins.run(id, p, i < 4 ? 'a' : 'b'));
    setRequeue(db, id, BARRED, true);
    setRequeue(db, id, IDS[0], true);

    const r = mm.requeueAfterMatch(id);
    expect(r.get(BARRED)?.ok).toBe(false);
    expect(r.get(IDS[0])).toEqual({ ok: true });
    expect(mm.requeueAfterAbort([BARRED, IDS[1]], 'ranked')).toEqual([IDS[1]]);
    expect(queued('ranked')).toEqual([IDS[1], IDS[0]]);
    expect(mm.isQueued(BARRED, 'ranked')).toBe(false);
  });
});

describe('staff ranked block routes', () => {
  let db: DB;
  let app: FastifyInstance;

  beforeEach(async () => {
    db = openDb(':memory:');
    app = await buildServer({ config: loadConfig({}), db, orchestrator: stubOrchestrator(), serverExec: async () => {} });
  });

  const post = (url: string, cookies: Record<string, string>, payload?: object) =>
    app.inject({ method: 'POST', url, cookies, payload });
  const audit = () => db.prepare('SELECT admin_id, action, target, detail FROM admin_actions ORDER BY id').all();

  it('blocks from ranked, removes from ranked queue, exposes on player file, and lifts cleanly', async () => {
    setSetting(db, 'unranked_queue_enabled', '1');
    const c1 = authedCookie(app, db, P1);
    const staff = authedCookie(app, db, STAFF);
    db.prepare('UPDATE players SET is_admin = 1 WHERE steamid = ?').run(STAFF);

    expect((await post('/api/queue/join', c1, { mode: 'ranked' })).statusCode).toBe(200);
    expect((await post('/api/queue/join', c1, { mode: 'unranked' })).statusCode).toBe(200);

    const blocked = await post(`/api/admin/players/${P1}/ranked-block`, staff, { reason: 'saferoom nights first', minutes: 20160 });
    expect(blocked.statusCode).toBe(200);

    const st = (await app.inject({ method: 'GET', url: '/api/state', cookies: c1 })).json();
    expect(st.queue.joined).toBe(false);
    expect(st.unrankedQueue.joined).toBe(true);
    expect(st.rankedBlock.expiresAt).toBeTruthy();

    // Joining ranked is refused; player file shows the block.
    const retry = await post('/api/queue/join', c1, { mode: 'ranked' });
    expect(retry.statusCode).toBe(409);
    expect(retry.json().error).toContain('restricted from the ranked queue');

    const f = (await app.inject({ method: 'GET', url: `/api/admin/people/${P1}`, cookies: staff })).json();
    expect(f.sections.standing.rankedBlock).toMatchObject({ reason: 'saferoom nights first', createdBy: STAFF });

    // Lift allows ranked join again.
    expect((await post(`/api/admin/players/${P1}/ranked-unblock`, staff)).statusCode).toBe(200);
    expect((await post(`/api/admin/players/${P1}/ranked-unblock`, staff)).statusCode).toBe(409);
    expect((await post('/api/queue/join', c1, { mode: 'ranked' })).statusCode).toBe(200);

    expect(audit()).toEqual([
      { admin_id: STAFF, action: 'ranked_block', target: P1, detail: JSON.stringify({ reason: 'saferoom nights first', minutes: 20160 }) },
      { admin_id: STAFF, action: 'ranked_unblock', target: P1, detail: '{}' },
    ]);
  });

  it('refuses non-admins and invalid payloads', async () => {
    authedCookie(app, db, P1);
    const c2 = authedCookie(app, db, P2);
    const staff = authedCookie(app, db, STAFF);
    db.prepare('UPDATE players SET is_admin = 1 WHERE steamid = ?').run(STAFF);

    expect((await post(`/api/admin/players/${P1}/ranked-block`, c2, { reason: 'x' })).statusCode).toBe(403);
    expect((await post(`/api/admin/players/${P1}/ranked-unblock`, c2)).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: `/api/admin/players/${P1}/ranked-block`, payload: { reason: 'x' } })).statusCode).toBe(401);
    expect((await post(`/api/admin/players/${P1}/ranked-block`, staff, { reason: ' ' })).statusCode).toBe(400);
    expect((await post(`/api/admin/players/${P1}/ranked-block`, staff, { reason: 'x', minutes: 0 })).statusCode).toBe(400);
    expect(audit()).toEqual([]);
  });
});
