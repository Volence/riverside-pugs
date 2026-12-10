import { describe, it, expect, beforeEach } from 'vitest';
import { openDb, type DB } from '../src/db.js';
import { seedPlayers, seedMatch, type SeedLine } from './weeklyFixtures.js';
import { profileData } from '../src/playerQueries.js';
import { startNewSeason } from '../src/seasons.js';

/** Spec "Profiles": one Unranked section reading Unranked queue games and
 *  Saferoom Night games together, the same in every season view and Career,
 *  apart from every ranked figure. */

let db: DB;
let ids: string[];

/** ME on team a, the other player on b. ME's figures are given; the other's are zero. */
function lines(me: { si_damage: number; si_kills: number; common_kills: number; ff_dealt: number; revives: number }, skeets: number): SeedLine[] {
  return [
    { id: ids[0], team: 'a', fixed: me, stats: { skeets } },
    { id: ids[1], team: 'b' },
  ];
}

/** A completed Saferoom Night game as adoption stores it: a public scrim tied to its night. */
function saferoomGame(winner: 'a' | 'b', seedLines: SeedLine[]): number {
  const night = Number(db.prepare(
    "INSERT INTO saferoom_nights (started_by, started_at, password) VALUES (?, '2026-09-22T00:30:00.000Z', 'pw')",
  ).run(ids[0]).lastInsertRowid);
  const game = Number(db.prepare('INSERT INTO saferoom_games (night_id, number) VALUES (?, 1)').run(night).lastInsertRowid);
  const id = seedMatch(db, { endedAt: '2026-09-21 22:00:00', kind: 'scrim', winner, lines: seedLines });
  db.prepare('UPDATE matches SET saferoom_night_id = ?, saferoom_game_id = ? WHERE id = ?').run(night, game, id);
  return id;
}

let unrankedId: number;
let saferoomId: number;

beforeEach(() => {
  db = openDb(':memory:');
  ids = seedPlayers(db, 2);
  // One ranked PUG, in none of the Unranked numbers.
  seedMatch(db, { endedAt: '2026-09-20 12:00:00', winner: 'a', lines: lines({ si_damage: 999, si_kills: 99, common_kills: 99, ff_dealt: 99, revives: 99 }, 9) });
  unrankedId = seedMatch(db, {
    endedAt: '2026-09-21 21:00:00', kind: 'unranked', winner: 'a',
    lines: lines({ si_damage: 100, si_kills: 5, common_kills: 20, ff_dealt: 3, revives: 1 }, 2),
  });
  saferoomId = saferoomGame('b', lines({ si_damage: 50, si_kills: 2, common_kills: 10, ff_dealt: 1, revives: 2 }, 3));
  // An aborted Unranked game: never counted.
  seedMatch(db, {
    endedAt: '2026-09-21 23:00:00', kind: 'unranked', winner: 'a', state: 'aborted',
    lines: lines({ si_damage: 7777, si_kills: 77, common_kills: 77, ff_dealt: 77, revives: 77 }, 7),
  });
});

describe('profile Unranked section', () => {
  it('totals and list cover unranked queue games and Saferoom games together', () => {
    const p = profileData(db, ids[0], null)!;
    expect(p.unranked.totals).toEqual({
      games: 2, wins: 1, losses: 1, siDamage: 150, siKills: 7, commonKills: 30, ffDealt: 4, revives: 3,
    });
    expect(p.unranked.statTotals.skeets).toBe(5);
    expect(p.unranked.matches.map((m) => [m.id, m.saferoom])).toEqual([[saferoomId, true], [unrankedId, false]]);
    expect(p.unranked.matches[0]).toMatchObject({ result: 'loss', srDelta: null, placement: null, placedRank: null });
    expect(p.unranked.matches[1]).toMatchObject({ result: 'win', srDelta: null });
    // The ranked figures read the one ranked PUG only.
    expect(p.totals.games).toBe(1);
    expect(p.totals.siDamage).toBe(999);
    expect(p.statTotals.skeets).toBe(9);
    expect(p.matches.map((m) => m.id)).not.toContain(unrankedId);
  });

  it('is the same in a season view and in Career', () => {
    // The games above are in season 1; the current season becomes 2.
    expect(startNewSeason(db, 'Season 2').ok).toBe(true);
    const current = profileData(db, ids[0], null)!;
    expect(current.scope).toMatchObject({ kind: 'season', seasonId: 2 });
    expect(current.totals.games).toBe(0);
    expect(current.unranked.totals.games).toBe(2);
    expect(profileData(db, ids[0], null, { kind: 'career' })!.unranked).toEqual(current.unranked);
    expect(profileData(db, ids[0], null, { kind: 'season', seasonId: 1 })!.unranked).toEqual(current.unranked);
  });
});
