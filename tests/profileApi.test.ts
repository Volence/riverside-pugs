import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { openDb, type DB } from '../src/db.js';
import { loadConfig } from '../src/config.js';
import { buildServer } from '../src/server.js';
import { upsertPlayer } from '../src/players.js';
import { recordNameUses } from '../src/playerNames.js';
import { authedCookie, stubOrchestrator } from './helpers.js';

const P1 = '76561198000000001';
const P2 = '76561198000000002';
let db: DB;
let app: FastifyInstance;

beforeEach(async () => {
  db = openDb(':memory:');
  app = await buildServer({
    config: loadConfig({}), db, orchestrator: stubOrchestrator(),
    verifyLogin: async () => P1,
    fetchPersona: async () => ({ name: 'alice', avatar: null }),
    serverExec: async () => {},
  });
  upsertPlayer(db, { steamid: P1, name: 'alice', avatar: null }, []);
  upsertPlayer(db, { steamid: P2, name: 'bob', avatar: null }, []);
});
afterEach(async () => { await app.close(); });

describe('GET /api/players/:steamid also known as', () => {
  it('lists earlier names with their match counts, never the current one', async () => {
    for (let i = 0; i < 12; i++) {
      recordNameUses(db, P2, `m:${i}`, [{ source: 'ingame', name: 'amour plastique' }], '2026-09-19 00:00:00', { queue: false });
    }
    recordNameUses(db, P2, 'm:20', [{ source: 'steam', name: 'bob' }], '2026-09-24 00:00:00', { queue: false });
    const res = await app.inject({ method: 'GET', url: `/api/players/${P2}` });
    expect(res.json().alsoKnownAs).toEqual([{ name: 'amour plastique', matches: 12 }]);
  });
});

describe('POST /api/profile', () => {
  it('needs a session', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/profile', payload: { bio: 'hi' } });
    expect(res.statusCode).toBe(401);
  });

  it('refuses an account that was never let in, and a banned one, and saves nothing', async () => {
    const { banPlayer } = await import('../src/admin/players.js');
    const invited = authedCookie(app, db, P1, { active: false });
    const a = await app.inject({ method: 'POST', url: '/api/profile', cookies: invited, payload: { bio: 'buy gold at evil' } });
    expect(a.statusCode).toBe(403);
    authedCookie(app, db, P2);
    banPlayer(db, P2, P1, 'toxic', 60);
    // Signed in again after the ban, which ended the session they had.
    const banned = authedCookie(app, db, P2, { active: false });
    const b = await app.inject({ method: 'POST', url: '/api/profile', cookies: banned, payload: { bio: 'still here' } });
    expect(b.statusCode).toBe(403);
    expect(db.prepare('SELECT bio FROM players WHERE bio IS NOT NULL').all()).toEqual([]);
    // Reading your own profile is untouched by any of this.
    expect((await app.inject({ method: 'GET', url: `/api/players/${P2}`, cookies: banned })).statusCode).toBe(200);
  });

  it('saves the signed-in player their own fields', async () => {
    const cookies = authedCookie(app, db, P1);
    const res = await app.inject({
      method: 'POST', url: '/api/profile', cookies,
      payload: { bio: 'i main hunter', pronouns: 'they/them', country: 'us', links: { x: '@alice' } },
    });
    expect(res.statusCode).toBe(200);
    const prof = await app.inject({ method: 'GET', url: `/api/players/${P1}` });
    const body = prof.json();
    expect(body.player.bio).toBe('i main hunter');
    expect(body.player.pronouns).toBe('they/them');
    expect(body.player.country).toBe('US');
    expect(body.social).toEqual([
      { platform: 'x', label: 'X', handle: 'alice', url: 'https://x.com/alice' },
    ]);
  });

  it('refuses a link in the bio with a message the form can show', async () => {
    const cookies = authedCookie(app, db, P1);
    const res = await app.inject({
      method: 'POST', url: '/api/profile', cookies, payload: { bio: 'visit evil.gg' },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(/links/i);
  });

  it('writes only to the caller, whatever the body says', async () => {
    const cookies = authedCookie(app, db, P1);
    await app.inject({
      method: 'POST', url: '/api/profile', cookies,
      payload: { steamid: P2, bio: 'not bobs' },
    });
    const bob = await app.inject({ method: 'GET', url: `/api/players/${P2}` });
    expect(bob.json().player.bio).toBe(null);
    const me = await app.inject({ method: 'GET', url: `/api/players/${P1}` });
    expect(me.json().player.bio).toBe('not bobs');
  });

  it('serves nulls and an empty social list for an untouched profile', async () => {
    const prof = await app.inject({ method: 'GET', url: `/api/players/${P2}` });
    const body = prof.json();
    expect(body.player.bio).toBe(null);
    expect(body.player.pronouns).toBe(null);
    expect(body.player.country).toBe(null);
    expect(body.player.twitchName).toBe(null);
    expect(body.social).toEqual([]);
  });

  it('exposes twitchName on a profile once linked', async () => {
    db.prepare("UPDATE players SET twitch_id = '9', twitch_name = 'alicetv' WHERE steamid = ?").run(P1);
    const prof = await app.inject({ method: 'GET', url: `/api/players/${P1}` });
    expect(prof.json().player.twitchName).toBe('alicetv');
  });

  it('never serves the twitch id, only the public login', async () => {
    db.prepare("UPDATE players SET twitch_id = '123456', twitch_name = 'alicetv' WHERE steamid = ?").run(P1);
    const prof = await app.inject({ method: 'GET', url: `/api/players/${P1}` });
    expect(JSON.stringify(prof.json())).not.toContain('123456');
  });
});

describe('Saferoom Night games on the site', () => {
  function seedSaferoom(): number {
    const night = Number(db.prepare(
      "INSERT INTO saferoom_nights (started_by, started_at, password) VALUES (?, '2026-12-06T01:00:00.000Z', 'pw')",
    ).run(P1).lastInsertRowid);
    const game = Number(db.prepare('INSERT INTO saferoom_games (night_id, number) VALUES (?, 3)').run(night).lastInsertRowid);
    const id = Number(db.prepare(
      `INSERT INTO matches (season_id, state, campaign, winner, team_a_score, team_b_score, ended_at, kind, visibility, saferoom_night_id, saferoom_game_id)
       VALUES (1, 'completed', 'no_mercy', 'b', 400, 500, '2026-12-05 21:00:00', 'scrim', 'public', ?, ?)`,
    ).run(night, game).lastInsertRowid);
    db.prepare('INSERT INTO match_players (match_id, player_id, team) VALUES (?, ?, ?)').run(id, P1, 'a');
    db.prepare('INSERT INTO match_players (match_id, player_id, team) VALUES (?, ?, ?)').run(id, P2, 'b');
    return id;
  }

  it('lists it under unranked.matches on the profile, never under matches or the totals', async () => {
    const id = seedSaferoom();
    const body = (await app.inject({ method: 'GET', url: `/api/players/${P1}` })).json();
    expect(body.unranked.matches.map((m: { id: number }) => m.id)).toEqual([id]);
    expect(body.unranked.matches[0]).toMatchObject({ result: 'loss', teamAScore: 400, teamBScore: 500, saferoom: true });
    expect(body.matches).toEqual([]);
    expect(body.totals.games).toBe(0);
    const career = (await app.inject({ method: 'GET', url: `/api/players/${P1}?season=career` })).json();
    expect(career.unranked.matches.map((m: { id: number }) => m.id)).toEqual([id]);
    expect(career.totals.games).toBe(0);
    expect(career.record).toEqual({ wins: 0, losses: 0 });
  });

  it('gives the match page and the public list its night date and game number', async () => {
    const id = seedSaferoom();
    const detail = (await app.inject({ method: 'GET', url: `/api/matches/${id}` })).json();
    expect(detail.saferoom).toEqual({ nightDate: '2026-12-05', game: 3 });
    expect(detail.booked).toBeUndefined();
    const list = (await app.inject({ method: 'GET', url: '/api/matches' })).json();
    const row = list.matches.find((m: { id: number }) => m.id === id);
    expect(row.saferoom).toEqual({ nightDate: '2026-12-05', game: 3 });
    expect(row.booked).toBeUndefined();
  });

  it('gives a PUG saferoom null on both', async () => {
    const id = Number(db.prepare(
      `INSERT INTO matches (season_id, state, campaign, winner, team_a_score, team_b_score, ended_at)
       VALUES (1, 'completed', 'no_mercy', 'a', 500, 400, '2026-12-05 21:00:00')`,
    ).run().lastInsertRowid);
    expect((await app.inject({ method: 'GET', url: `/api/matches/${id}` })).json().saferoom).toBeNull();
    const list = (await app.inject({ method: 'GET', url: '/api/matches' })).json();
    expect(list.matches.find((m: { id: number }) => m.id === id).saferoom).toBeNull();
  });
});
