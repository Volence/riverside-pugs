import type { FastifyInstance } from 'fastify';
import type { DB } from '../db.js';
import { completedPug } from '../matchKinds.js';
import { viewerFor, visibleMatchesSql } from '../matchVisibility.js';
import { publicHealthRun } from '../altScoringReport.js';

export interface ScoringRecentMatch {
  id: number;
  endedAt: string | null;
  campaign: string;
  realA: number;
  realB: number;
  /** The test scoring's totals. */
  testA: number;
  testB: number;
  /** The test totals do not favour the team that won. */
  otherAhead: boolean;
}

/** Rows on the public /scoring page. */
export const SCORING_RECENT_LIMIT = 10;
/** How many of the newest candidates are looked at to find them; a match
 *  whose test score is incomplete is skipped, and this bounds the work. */
const CANDIDATES = 40;
/** The list is the same for everyone, so it is kept this long. */
const CACHE_MS = 60_000;

const cache = new WeakMap<DB, { at: number; matches: ScoringRecentMatch[] }>();

/** The newest completed, unvoided ranked PUGs any visitor may see (the
 *  public match list's own predicate, for a signed-out viewer) whose every
 *  half has a test score, server computed or recalculated. Only numbers the
 *  match page already shows publicly. */
export function scoringRecent(db: DB): ScoringRecentMatch[] {
  const vis = visibleMatchesSql(viewerFor(db, null), 'm');
  const rows = db.prepare(
    `SELECT m.id, m.ended_at AS endedAt, m.campaign, m.team_a_score AS realA, m.team_b_score AS realB
     FROM matches m
     WHERE ${completedPug('m')} AND m.voided_at IS NULL AND ${vis.sql}
       AND m.id IN (SELECT match_id FROM match_round_alt)
     ORDER BY m.id DESC LIMIT ?`,
  ).all(...vis.params, CANDIDATES) as { id: number; endedAt: string | null; campaign: string; realA: number; realB: number }[];
  const out: ScoringRecentMatch[] = [];
  for (const r of rows) {
    if (out.length >= SCORING_RECENT_LIMIT) break;
    const hr = publicHealthRun(db, r.id);
    if (!hr || !hr.complete) continue;
    out.push({ ...r, testA: hr.totalA, testB: hr.totalB, otherAhead: hr.otherWinner });
  }
  return out;
}

/** Public: the recent matches table on /scoring. */
export async function scoringRecentRoutes(app: FastifyInstance, opts: { db: DB }): Promise<void> {
  const { db } = opts;
  app.get('/api/scoring/recent', async (req) => {
    const hit = cache.get(db);
    if (hit && Date.now() - hit.at < CACHE_MS) return { matches: hit.matches };
    try {
      const matches = scoringRecent(db);
      cache.set(db, { at: Date.now(), matches });
      return { matches };
    } catch (err) {
      // A test feature: an empty list, never a broken page, and not kept.
      req.log.warn({ err }, 'scoring recent failed');
      return { matches: [] };
    }
  });
}
