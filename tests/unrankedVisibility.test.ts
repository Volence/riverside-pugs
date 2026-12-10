import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { openDb, type DB } from '../src/db.js';
import { loadConfig } from '../src/config.js';
import { buildServer } from '../src/server.js';
import { addServer } from '../src/serverPool.js';
import { currentSeasonId } from '../src/players.js';
import { canCastMatch } from '../src/cast/access.js';
import { buildMatchView } from '../src/cast/matchView.js';
import { buildWinModel, matchWinLine, type HalfRow } from '../src/winProb.js';
import { authedCookie, stubOrchestrator } from './helpers.js';

/** Unranked games are shown wherever a ranked queue game is, labelled
 *  Unranked, with nothing ranked-only on them (spec 2026-12-08, Visibility). */

const IDS = Array.from({ length: 8 }, (_, i) => `7656119900000010${i}`);
const CASTER = '76561199000000194';
const TOKEN = 'u'.repeat(32);

let db: DB;
let app: FastifyInstance;
let serverId: number;
let caster: Record<string, string>;

beforeEach(async () => {
  db = openDb(':memory:');
  app = await buildServer({
    config: loadConfig({}), db, orchestrator: stubOrchestrator(), serverCleaner: async () => {}, serverExec: async () => {},
  });
  for (const id of IDS) authedCookie(app, db, id);
  caster = authedCookie(app, db, CASTER);
  db.prepare('UPDATE players SET is_caster = 1, is_admin = 0 WHERE steamid = ?').run(CASTER);
  serverId = addServer(db, { name: 'Dallas', host: '1.2.3.4', port: 27015, rconPort: 27015, rconPassword: 'x', status: 'live' });
});
afterEach(async () => { await app.close(); });

/** A match with the full roster, of the given kind and state. */
function seed(kind: string, state: 'live' | 'completed', o: { token?: string | null } = {}): number {
  const id = Number(db.prepare(
    `INSERT INTO matches (season_id, state, campaign, server_id, token, origin, kind, team_a_score, team_b_score, winner, ended_at)
     VALUES (?, ?, 'dead_air', ?, ?, 'queue', ?, 500, 400, ?, ?)`,
  ).run(
    currentSeasonId(db), state, serverId, o.token ?? null, kind,
    state === 'completed' ? 'a' : null, state === 'completed' ? new Date().toISOString().replace('T', ' ').slice(0, 19) : null,
  ).lastInsertRowid);
  const ins = db.prepare('INSERT INTO match_players (match_id, player_id, team) VALUES (?, ?, ?)');
  IDS.forEach((p, i) => ins.run(id, p, i < 4 ? 'a' : 'b'));
  return id;
}

describe('Unranked visibility', () => {
  it('casters may cast a live or recent unranked match', () => {
    const live = seed('unranked', 'live', { token: TOKEN });
    const recent = seed('unranked', 'completed');
    const scrim = seed('scrim', 'live');
    expect(canCastMatch(db, CASTER, live)).toBe(true);
    expect(canCastMatch(db, CASTER, recent)).toBe(true);
    expect(canCastMatch(db, CASTER, scrim)).toBe(false);
  });

  it('the caster live list includes unranked', async () => {
    const id = seed('unranked', 'live', { token: TOKEN });
    const res = await app.inject({ method: 'GET', url: '/api/cast', cookies: caster });
    expect(res.statusCode).toBe(200);
    expect(res.json().matches.map((m: { id: number }) => m.id)).toEqual([id]);
  });

  it('/api/matches lists a public unranked match with kind unranked', async () => {
    const pug = seed('pug', 'completed');
    const unranked = seed('unranked', 'completed');
    const rows = (await app.inject({ method: 'GET', url: '/api/matches' })).json().matches as { id: number; kind: string }[];
    expect(rows.map((r) => [r.id, r.kind])).toEqual([[unranked, 'unranked'], [pug, 'pug']]);
  });

  it('/api/live carries kind', async () => {
    const pug = seed('pug', 'live');
    const unranked = seed('unranked', 'live');
    const rows = (await app.inject({ method: 'GET', url: '/api/live' })).json().matches as { id: number; kind: string }[];
    expect(rows.map((r) => [r.id, r.kind])).toEqual([[unranked, 'unranked'], [pug, 'pug']]);
  });

  it('an unranked finished game gets the same win line as the same game as a PUG', () => {
    const history: HalfRow[] = [];
    for (let i = 0; i < 40; i++) history.push({ map: 'm1', score: i % 2 ? 600 : 60, made: i % 2 === 1 });
    const model = buildWinModel(history);
    const id = Number(db.prepare(
      "INSERT INTO matches (season_id, state, campaign, winner, team_a_score, team_b_score, kind) VALUES (1, 'completed', 'no_mercy', 'a', 600, 60, 'pug')",
    ).run().lastInsertRowid);
    db.prepare("INSERT INTO match_maps (match_id, ordinal, map, team_a_score, team_b_score) VALUES (?, 0, 'm1', 600, 60)").run(id);
    const round = db.prepare(
      "INSERT INTO match_rounds (match_id, ordinal, half, surv_team, score, survivors_alive, ended_at) VALUES (?, 0, ?, ?, ?, ?, datetime('now'))",
    );
    round.run(id, 1, 'a', 600, 2);
    round.run(id, 2, 'b', 60, 0);
    // The chart is public and read off the scoreboard alone (no ratings), so
    // it is not ranked-only: an Unranked game keeps it, as a scrim does.
    const asPug = matchWinLine(db, id, model);
    expect(asPug).not.toBeNull();
    db.prepare("UPDATE matches SET kind = 'unranked' WHERE id = ?").run(id);
    expect(matchWinLine(db, id, model)).toEqual(asPug);
  });

  it('casting shows no SR and no PUG career for an unranked match', () => {
    // A placed player: a season with no placement games and a rating row.
    const season = currentSeasonId(db);
    db.prepare('UPDATE seasons SET placement_games = 0 WHERE id = ?').run(season);
    db.prepare('INSERT INTO player_ratings (player_id, season_id, mu, sigma, wins, losses) VALUES (?, ?, 30, 2, 0, 0)').run(IDS[0], season);
    const viewOf = (kind: string) => buildMatchView(db, seed(kind, 'live'), { overrides: { a: {}, b: {} } })!;
    const srOf = (kind: string) => viewOf(kind).teams.a.players.find((p) => p.steamid === IDS[0])!;
    // The same player on a PUG shows SR, so it is the kind that hides it.
    expect(srOf('pug').sr).not.toBeNull();
    const unranked = srOf('unranked');
    expect(unranked.sr).toBeNull();
    expect(unranked.career).toBeNull();
  });
});
