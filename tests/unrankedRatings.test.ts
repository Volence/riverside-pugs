import { describe, it, expect } from 'vitest';
import type { DB } from '../src/db.js';
import { currentSeasonId } from '../src/players.js';
import type { QueueMode } from '../src/queueMode.js';
import { unrankedFixture, pairDuo, IDS, type UnrankedFixture } from './unrankedFixture.js';

/**
 * An Unranked pop is balanced on the same ratings as a ranked one but writes
 * no player_ratings row: a row there counts toward this season's rated
 * players, which the ranked duo bonus percentile (src/duoBonus.ts) reads.
 */

const NEWCOMER = IDS[7];

/** Seven rated players and a newcomer with no rating row but a season seed
 *  (a returning player's soft-reset start), so the newcomer's starting
 *  rating decides the split. */
function seed(db: DB): void {
  const season = currentSeasonId(db);
  const mus = [40, 35, 30, 26, 22, 18, 12];
  IDS.slice(0, 7).forEach((id, i) => {
    db.prepare('INSERT INTO player_ratings (player_id, season_id, mu, sigma) VALUES (?, ?, ?, ?)').run(id, season, mus[i], 5);
  });
  db.prepare('INSERT INTO season_seeds (season_id, player_id, mu, sigma) VALUES (?, ?, ?, ?)').run(season, NEWCOMER, 44, 4);
}

const rows = (db: DB, ids: string[]) =>
  (db.prepare(`SELECT player_id FROM player_ratings WHERE player_id IN (${ids.map(() => '?').join(',')}) ORDER BY player_id`)
    .all(...ids) as { player_id: string }[]).map((r) => r.player_id);

/** The teams (and duo bonus) the match was made with, each team sorted. */
function teams(db: DB, matchId: number) {
  const mp = db.prepare('SELECT player_id, team, duo_bonus FROM match_players WHERE match_id = ? ORDER BY player_id')
    .all(matchId) as { player_id: string; team: 'a' | 'b'; duo_bonus: number | null }[];
  const a = mp.filter((r) => r.team === 'a').map((r) => r.player_id);
  const b = mp.filter((r) => r.team === 'b').map((r) => r.player_id);
  // Which side is "a" is not the point: the split is.
  const split = [a, b].sort((x, y) => x[0].localeCompare(y[0]));
  return { split, bonus: Object.fromEntries(mp.map((r) => [r.player_id, r.duo_bonus])) };
}

function popAndPlay(f: UnrankedFixture, mode: QueueMode): number {
  f.fill(mode, IDS.slice(0, 8));
  return f.play(f.mm.lobbies(mode)[0].id);
}

describe('Unranked pops write no rating rows', () => {
  it('an Unranked pop with a newcomer writes no player_ratings row and splits as a ranked pop would', () => {
    const u = unrankedFixture();
    const r = unrankedFixture();
    seed(u.db); seed(r.db);
    const um = popAndPlay(u, 'unranked');
    const rm = popAndPlay(r, 'ranked');
    expect(rows(u.db, [NEWCOMER])).toEqual([]);
    expect(rows(r.db, [NEWCOMER])).toEqual([NEWCOMER]);       // ranked unchanged: it writes the row
    expect(teams(u.db, um).split).toEqual(teams(r.db, rm).split);
  });

  it('an Unranked duo of newcomers writes no rows and gets the duo bonus a ranked pop would give', () => {
    const u = unrankedFixture();
    const r = unrankedFixture();
    for (const f of [u, r]) {
      seed(f.db);
      pairDuo(f.db, IDS[6], NEWCOMER);
      // IDS[6] a newcomer too: no row, no seed.
      f.db.prepare('DELETE FROM player_ratings WHERE player_id = ?').run(IDS[6]);
    }
    const um = popAndPlay(u, 'unranked');
    const rm = popAndPlay(r, 'ranked');
    expect(rows(u.db, [IDS[6], NEWCOMER])).toEqual([]);
    expect(rows(r.db, [IDS[6], NEWCOMER])).toEqual([IDS[6], NEWCOMER].sort());
    const ut = teams(u.db, um);
    const rt = teams(r.db, rm);
    expect(ut.bonus[NEWCOMER]).not.toBeNull();
    expect(ut.bonus).toEqual(rt.bonus);
    expect(ut.split).toEqual(rt.split);
  });
});
