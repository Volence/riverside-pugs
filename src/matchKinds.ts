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
export type MatchKind = 'pug' | 'scrim' | 'tournament' | 'unranked';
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
 *  Never PUG stats: a profile shows these in its Unranked section (completedUnranked). */
export function completedSaferoom(alias?: string): string {
  const p = alias ? `${alias}.` : '';
  return `${p}state = '${COMPLETED_STATE}' AND ${p}kind = 'scrim' AND ${p}saferoom_night_id IS NOT NULL`;
}

/** A finished game for a profile's Unranked section: an Unranked queue game
 *  or a Saferoom Night game (which keeps its stored scrim kind). Never PUG
 *  stats. */
export function completedUnranked(alias?: string): string {
  const p = alias ? `${alias}.` : '';
  return `${p}state = '${COMPLETED_STATE}' AND (${p}kind = 'unranked' OR (${p}kind = 'scrim' AND ${p}saferoom_night_id IS NOT NULL))`;
}

/** A match the ranked queue made. A filter on the queue origin alone also
 *  takes Unranked games, so ranked readers use this. */
export function rankedQueueMatch(alias?: string): string {
  const p = alias ? `${alias}.` : '';
  return `${p}origin = 'queue' AND ${p}kind = 'pug'`;
}

/** A match either queue made, ranked or Unranked. */
export function anyQueueMatch(alias?: string): string {
  const p = alias ? `${alias}.` : '';
  return `${p}origin = 'queue' AND ${p}kind IN ('pug','unranked')`;
}

/** The SQL for a match's Saferoom Night start (saferoom_nights.started_at,
 *  raw) and game number, as two columns `srStartedAt` and `srGame`, both NULL
 *  for any other match. saferoomOf turns the start into the night's date. */
export function saferoomColumns(alias: string): string {
  return `(SELECT sn.started_at FROM saferoom_nights sn WHERE sn.id = ${alias}.saferoom_night_id) AS srStartedAt,
          (SELECT sg.number FROM saferoom_games sg WHERE sg.id = ${alias}.saferoom_game_id) AS srGame`;
}

/** Nights are held in the US evening, so their date is the America/New_York
 *  one: a night started at 8 PM Eastern is 01:00Z the next day. */
const NIGHT_DATE = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' });

/** A night's date (YYYY-MM-DD, Eastern) from its stored start: an ISO time
 *  with a zone (store.ts startNight) or SQLite's zoneless UTC
 *  `2026-12-06 01:00:00` (the column default). Null when it cannot be read. */
export function saferoomNightDate(startedAt: string): string | null {
  const t = Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(startedAt) ? startedAt : `${startedAt.replace(' ', 'T')}Z`);
  return Number.isNaN(t) ? null : NIGHT_DATE.format(new Date(t));
}

/** What the match page and the list say of a Saferoom Night game, from the
 *  saferoomColumns pair: null for anything else. */
export function saferoomOf(r: { srStartedAt?: string | null; srGame?: number | null }): { nightDate: string; game: number } | null {
  const nightDate = r.srStartedAt != null ? saferoomNightDate(r.srStartedAt) : null;
  return nightDate !== null && r.srGame != null ? { nightDate, game: r.srGame } : null;
}
