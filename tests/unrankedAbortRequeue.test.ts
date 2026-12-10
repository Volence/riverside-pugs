import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { openDb, type DB } from '../src/db.js';
import { loadConfig } from '../src/config.js';
import { buildServer } from '../src/server.js';
import { setSetting } from '../src/settings.js';
import { noteMatchAborted } from '../src/matchAborts.js';
import { authedCookie, stubOrchestrator } from './helpers.js';

const ROSTER = Array.from({ length: 8 }, (_, i) => `7656119800000070${i}`);

let db: DB;
let app: FastifyInstance;
let cookie: Record<string, string>;

beforeEach(async () => {
  db = openDb(':memory:');
  setSetting(db, 'unranked_queue_enabled', '1');
  app = await buildServer({ config: loadConfig({}), db, orchestrator: stubOrchestrator(), serverExec: async () => {} });
  cookie = authedCookie(app, db, ROSTER[0]);
  for (const id of ROSTER.slice(1)) authedCookie(app, db, id);
});

afterEach(async () => {
  await app.close();
});

/** A live match of this kind, all eight rostered, then aborted the way every
 *  abort path writes it before it reports. Origin 'queue' for the queue
 *  kinds; a scrim has none. */
function abortedMatch(kind: string): number {
  const id = Number(db.prepare(
    "INSERT INTO matches (season_id, state, campaign, kind, origin) VALUES (1, 'live', 'dead_air', ?, ?)",
  ).run(kind, kind === 'scrim' ? null : 'queue').lastInsertRowid);
  const ins = db.prepare('INSERT INTO match_players (match_id, player_id, team) VALUES (?, ?, ?)');
  ROSTER.forEach((p, i) => ins.run(id, p, i < 4 ? 'a' : 'b'));
  db.prepare("UPDATE matches SET state = 'aborted', ended_at = datetime('now') WHERE id = ?").run(id);
  return id;
}

/** ROSTER[7] is the culprit, so seven go back: not enough to pop again. */
const abort = (matchId: number) => noteMatchAborted(db, { matchId, cause: 'abandon', culprits: [ROSTER[7]], requeue: true });
const stateOf = async () => (await app.inject({ method: 'GET', url: '/api/state', cookies: cookie })).json();

describe('abort requeue by match kind', () => {
  it('an aborted unranked match requeues into unranked', async () => {
    const matchId = abortedMatch('unranked');
    expect(abort(matchId).requeued).toEqual(ROSTER.slice(0, 7));
    const s = await stateOf();
    expect(s.unrankedQueue.joined).toBe(true);
    expect(s.queue.joined).toBe(false);
  });

  it('an aborted ranked PUG still requeues into ranked', async () => {
    const matchId = abortedMatch('pug');
    expect(abort(matchId).requeued).toEqual(ROSTER.slice(0, 7));
    const s = await stateOf();
    expect(s.queue.joined).toBe(true);
    expect(s.unrankedQueue.joined).toBe(false);
  });

  it('an aborted match no queue made requeues nobody', async () => {
    const matchId = abortedMatch('scrim');
    expect(abort(matchId).requeued).toEqual([]);
    const s = await stateOf();
    expect(s.queue.joined).toBe(false);
    expect(s.unrankedQueue.joined).toBe(false);
  });
});
