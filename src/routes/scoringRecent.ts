import type { FastifyInstance } from 'fastify';
import type { DB } from '../db.js';
import { completedPug } from '../matchKinds.js';
import { viewerFor, visibleMatchesSql } from '../matchVisibility.js';
import { currentHrRules, latestReportedLengths, publicHealthRuns } from '../altScoringReport.js';
import { HR_CONFIG_DEFAULT, hrConfigOf, type HrConfig } from '../altScore.js';
import { STOCK_VERSUS_MAPS } from '../altMapLengthTable.js';
import { healthRunRealMode, type HealthRunRealMode } from '../healthRunMode.js';

export interface ScoringRecentMatch {
  id: number;
  endedAt: string | null;
  campaign: string;
  realA: number;
  realB: number;
  /** The test scoring's totals. */
  testA: number;
  testB: number;
  /** The other scoring's totals do not favour the team that won. */
  otherAhead: boolean;
  /** 'hr2': played under health-run scoring, so realA/realB (= testA/testB)
   *  are health-run totals and otherA/otherB the old (stock) scoring. 'std':
   *  otherA/otherB are the test totals, as testA/testB. */
  scoring: 'std' | 'hr2';
  /** The scoring that did not decide the match; null when a half lacks it. */
  otherA: number | null;
  otherB: number | null;
  /** Hold finales: the walking points the holdout added to a half's pool on
   *  the match's hold finale (the largest when it has several). Absent when
   *  no half was played on one. */
  holdout?: number;
}

/** hr2's rule numbers for the page: the built-in defaults and the newest set
 *  a completed PUG's server sent (ALT_ROUND cfg=, pug-match 0.3.54), null
 *  until one has. The page shows `latest ?? defaults`. */
export interface ScoringRules {
  defaults: HrConfig;
  latest: HrConfig | null;
}

/** Rows on the public /scoring page. */
export const SCORING_RECENT_LIMIT = 10;
/** How many of the newest candidates are looked at to find them; a match
 *  whose test score is incomplete is skipped, and this bounds the work. */
const CANDIDATES = 40;
/** The list is the same for everyone, so it is kept this long; an empty list
 *  or a failed build only briefly, so a new or fixed one shows soon and a
 *  failing build is not retried on every request. */
const CACHE_MS = 60_000;
const CACHE_EMPTY_MS = 10_000;

const cache = new WeakMap<DB, { until: number; body: ScoringRecentBody }>();

export interface ScoringRecentBody {
  matches: ScoringRecentMatch[];
  /** The servers' latest reported length per stock map, where one exists; the
   *  page shows its built-in length for a map left out. */
  lengths: Record<string, number>;
  /** The admin setting (src/healthRunMode.ts): 'all_pugs' when new PUGs are
   *  scored with health-run scoring. Drives the page's wording. */
  mode?: HealthRunRealMode;
  /** The rule numbers (absent from an older site: the page's built-in ones). */
  rules?: ScoringRules;
}

const STOCK_MAP_NAMES = STOCK_VERSUS_MAPS.flatMap((c) => c.maps);

/** The 16 stock maps' latest server-reported lengths (bounded and indexed:
 *  latestReportedLengths stops once all 16 are found). */
export function stockLengths(db: DB): Record<string, number> {
  return Object.fromEntries(latestReportedLengths(db, STOCK_MAP_NAMES));
}

/** The newest completed, unvoided, unforfeited ranked PUGs any visitor may
 *  see (the public match list's own predicate, for a signed-out viewer) whose
 *  every half has a test score, server computed or recalculated. Only numbers
 *  the match page already shows publicly. The candidates are walked newest
 *  first by id and their rows read in one keyed lookup per table, so the
 *  cost does not grow with the number of matches stored. */
export function scoringRecent(db: DB): ScoringRecentMatch[] {
  const vis = visibleMatchesSql(viewerFor(db, null), 'm');
  const rows = db.prepare(
    `SELECT m.id, m.ended_at AS endedAt, m.campaign, m.team_a_score AS realA, m.team_b_score AS realB
     FROM matches m
     WHERE ${completedPug('m')} AND m.voided_at IS NULL AND m.forfeit_team IS NULL AND ${vis.sql}
       AND EXISTS (SELECT 1 FROM match_round_alt a WHERE a.match_id = m.id)
     ORDER BY m.id DESC LIMIT ?`,
  ).all(...vis.params, CANDIDATES) as { id: number; endedAt: string | null; campaign: string; realA: number; realB: number }[];
  const runs = publicHealthRuns(db, rows.map((r) => r.id));
  const out: ScoringRecentMatch[] = [];
  for (const r of rows) {
    if (out.length >= SCORING_RECENT_LIMIT) break;
    const hr = runs.get(r.id);
    if (!hr || !hr.complete) continue;
    const holdouts = hr.maps.flatMap((x) => x.halves).map((h) => h.holdout ?? 0);
    const holdout = Math.max(0, ...holdouts);
    const hold = holdout > 0 ? { holdout } : {};
    if (hr.scoring === 'hr2') {
      const halves = hr.maps.flatMap((x) => x.halves);
      const whole = halves.every((h) => h.stock !== undefined);
      const sum = (t: 'a' | 'b') => halves.filter((h) => h.team === t).reduce((n, h) => n + (h.stock ?? 0), 0);
      const otherA = whole ? sum('a') : null;
      const otherB = whole ? sum('b') : null;
      const realWinner = r.realA > r.realB ? 'a' : r.realB > r.realA ? 'b' : null;
      const otherAhead = otherA !== null && otherB !== null && realWinner !== null && otherA !== otherB
        && (otherA > otherB ? 'a' : 'b') !== realWinner;
      out.push({ ...r, testA: hr.totalA, testB: hr.totalB, otherAhead, scoring: 'hr2', otherA, otherB, ...hold });
      continue;
    }
    out.push({ ...r, testA: hr.totalA, testB: hr.totalB, otherAhead: hr.otherWinner, scoring: 'std', otherA: hr.totalA, otherB: hr.totalB, ...hold });
  }
  return out;
}

function realMode(db: DB): HealthRunRealMode {
  try { return healthRunRealMode(db); } catch { return 'off'; }
}

/** Public: the recent matches table on /scoring. */
export async function scoringRecentRoutes(app: FastifyInstance, opts: { db: DB }): Promise<void> {
  const { db } = opts;
  app.get('/api/scoring/recent', async (req): Promise<ScoringRecentBody> => {
    const hit = cache.get(db);
    // The setting is read fresh (one keyed row), so a switch shows at once.
    if (hit && Date.now() < hit.until) return { ...hit.body, mode: realMode(db) };
    // Each half fails alone: an empty list or no lengths, never a broken page.
    let matches: ScoringRecentMatch[] = [];
    let lengths: Record<string, number> = {};
    let rules: ScoringRules = { defaults: hrConfigOf(HR_CONFIG_DEFAULT), latest: null };
    try {
      matches = scoringRecent(db);
    } catch (err) {
      req.log.warn({ err }, 'scoring recent failed');
    }
    try {
      lengths = stockLengths(db);
    } catch (err) {
      req.log.warn({ err }, 'scoring lengths failed');
    }
    try {
      const r = currentHrRules(db);
      rules = { defaults: r.defaults, latest: r.latest === null ? null : hrConfigOf(r.latest) };
    } catch (err) {
      req.log.warn({ err }, 'scoring rules failed');
    }
    const body = { matches, lengths, rules };
    cache.set(db, { until: Date.now() + (matches.length > 0 ? CACHE_MS : CACHE_EMPTY_MS), body });
    return { ...body, mode: realMode(db) };
  });
}
