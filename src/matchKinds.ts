/**
 * What kind of match a row is, and the one definition of "a completed PUG".
 *
 * Scrims and tournament matches live in the same `matches` table as PUGs so
 * they reuse setup, capture, replays and the viewer, but they must never count
 * toward anything PUG-facing: SR, the leaderboard, profiles, standings,
 * chemistry, endorsements, weekly awards, skeet posts, balance analytics. Every
 * such query builds its filter from completedPug(); tests/matchKindGuard.test.ts
 * fails on a raw completed-match filter anywhere else.
 *
 * voided_at is deliberately NOT part of it: some PUG aggregates count voided
 * matches and some do not, and each call site keeps its own rule.
 */
export type MatchKind = 'pug' | 'scrim' | 'tournament';
export type MatchVisibility = 'public' | 'participants' | 'staff';

const COMPLETED_STATE = 'completed';

/** ` AND <alias>.season_id = N` for one season, '' for all of them (a
 *  profile's Career view). The id is forced to an integer before it goes
 *  into the SQL, so the fragment can be appended to any match filter. */
export function seasonFilter(alias: string, seasonId: number | null | undefined): string {
  if (seasonId === null || seasonId === undefined) return '';
  return ` AND ${alias}.season_id = ${Math.trunc(Number(seasonId))}`;
}

export function completedPug(alias?: string): string {
  const p = alias ? `${alias}.` : '';
  return `${p}state = '${COMPLETED_STATE}' AND ${p}kind = 'pug'`;
}

/**
 * A match on the stock score scale, for every aggregate of score VALUES or
 * margins (win chance, averages, records, recaps). Health-run scoring real
 * mode (2026-12-03) puts a match's scores on a different scale; mixing the two
 * would skew every such number. A match is on the stock scale when it was
 * created to be scored by the stock rule AND the server did not report
 * anything else (scoring_seen null for an older plugin, or 'std'). A match
 * whose report disagrees with its rule is on NEITHER scale (healthRunScored
 * excludes it too). Winner, ratings and saferoom-rate counts do not use this:
 * they follow the reported result whatever the rule.
 * tests/stockScoredGuard.test.ts pins the call sites.
 */
export function stockScored(alias?: string): string {
  const p = alias ? `${alias}.` : '';
  return `${p}scoring_rule = 'std' AND (${p}scoring_seen IS NULL OR ${p}scoring_seen = 'std')`;
}

/** A match scored under health-run scoring end to end (see stockScored). */
export function healthRunScored(alias?: string): string {
  const p = alias ? `${alias}.` : '';
  return `${p}scoring_rule = 'hr2' AND (${p}scoring_seen IS NULL OR ${p}scoring_seen = 'hr2')`;
}

/** The same test in code, for rows already loaded. */
export function isStockScored(m: { scoring_rule?: string | null; scoring_seen?: string | null }): boolean {
  return (m.scoring_rule ?? 'std') === 'std' && (m.scoring_seen == null || m.scoring_seen === 'std');
}

/** A finished tournament game. It is stored as participants-only so nothing
 *  leaks while it is played, and opens to everyone once it is over
 *  (canViewMatch in src/matchVisibility.ts). Never PUG stats: highlights only. */
export function completedTournament(alias?: string): string {
  const p = alias ? `${alias}.` : '';
  return `${p}state = '${COMPLETED_STATE}' AND ${p}kind = 'tournament'`;
}

/** A finished Saferoom Night game: stored as a public scrim with no booking,
 *  tied to its night (docs/superpowers/specs/2026-12-07-saferoom-nights-design.md).
 *  Never PUG stats: a profile lists these on their own, apart from the totals. */
export function completedSaferoom(alias?: string): string {
  const p = alias ? `${alias}.` : '';
  return `${p}state = '${COMPLETED_STATE}' AND ${p}kind = 'scrim' AND ${p}saferoom_night_id IS NOT NULL`;
}

/** The SQL for a match's Saferoom Night date (YYYY-MM-DD) and game number,
 *  as two columns `srNightDate` and `srGame`, both NULL for any other match. */
export function saferoomColumns(alias: string): string {
  return `(SELECT substr(sn.started_at, 1, 10) FROM saferoom_nights sn WHERE sn.id = ${alias}.saferoom_night_id) AS srNightDate,
          (SELECT sg.number FROM saferoom_games sg WHERE sg.id = ${alias}.saferoom_game_id) AS srGame`;
}

/** What the match page and the list say of a Saferoom Night game, from the
 *  saferoomColumns pair: null for anything else. */
export function saferoomOf(r: { srNightDate?: string | null; srGame?: number | null }): { nightDate: string; game: number } | null {
  return r.srNightDate != null && r.srGame != null ? { nightDate: r.srNightDate, game: r.srGame } : null;
}
