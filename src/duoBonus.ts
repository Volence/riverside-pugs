import type { DB } from './db.js';
import { currentSeasonId, ensureRating, type RatingRow } from './players.js';
import { settingNumber } from './settings.js';

/**
 * How much stronger than their two ratings a duo counts, in mu, for balancing
 * and for rating (spec section 5). Slides from duo_bonus_min_sr for the
 * lowest-rated pairs to duo_bonus_max_sr for the highest, by the share of
 * this season's rated players below the pair's average mu. Hidden mu, not
 * display SR: SR is hidden through placement and the soft reset keeps the
 * order, so mu ranks a pair properly from Season 1's first day.
 */
export function duoBonusMu(
  db: DB, a: string, b: string,
  peek?: { ratings: Map<string, RatingRow>; unstored: Map<string, RatingRow> },
): number {
  const season = currentSeasonId(db);
  // Read only when given `peek` (an Unranked pop, src/players.ts
  // peekRatings): the pair's ratings come from it, and the pop's players with
  // no row yet count as if they had one, as a ranked pop's getRatings would
  // have written them by now, so the percentile is the one ranked would read.
  const mu = (id: string) => (peek ? peek.ratings.get(id)! : ensureRating(db, id, season)).mu;
  const avg = (mu(a) + mu(b)) / 2;
  const row = db.prepare(
    'SELECT COUNT(*) AS n, SUM(CASE WHEN mu < ? THEN 1 ELSE 0 END) AS below FROM player_ratings WHERE season_id = ?',
  ).get(avg, season) as { n: number; below: number | null };
  let n = row.n;
  let below = row.below ?? 0;
  for (const r of peek?.unstored.values() ?? []) {
    n += 1;
    if (r.mu < avg) below += 1;
  }
  const pct = n > 0 ? below / n : 0.5;
  const min = settingNumber(db, 'duo_bonus_min_sr', 50, { min: 0, max: 1000, integer: true });
  const max = Math.max(min, settingNumber(db, 'duo_bonus_max_sr', 200, { min: 0, max: 1000, integer: true }));
  return (min + (max - min) * pct) / 100;
}
