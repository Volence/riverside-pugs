// tests/stockScoredGuard.test.ts
import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Health-run scoring real mode (2026-12-03) puts some matches' scores on a
 * different scale. Every aggregate of score VALUES or margins across matches
 * must keep to one scale with stockScored() / isStockScored() from
 * src/matchKinds.ts. This guard has two halves:
 *
 *  1. A raw SQL aggregate over a score column (AVG/SUM/MAX/MIN/ABS of score,
 *     team_a_score or team_b_score) anywhere outside this allowlist fails.
 *     Add the file with the reason: either it is gated, or it sums ONE
 *     match's own scores (a display of that match, any scale is fine).
 *  2. The call sites the design names must keep their gate.
 *
 * Aggregates written in TypeScript over loaded rows cannot be found by a
 * regex; those live in the files of part 2. Reviewed 2026-12-03 and left
 * ungated on purpose (each sums ONE match's or one series' own halves):
 * winProb.ts (finishedPlayed / storedInHalfPoints running totals),
 * winLive/liveState.ts and winLive/finishedLine.ts (one match's running
 * score), matchArchive.ts (one match), web event/room/seriesMath.ts (one
 * Bo2 series, std-only in this build).
 */
const ALLOWED: Record<string, number> = {
  'src/admin/liveBoard.ts': 2,     // one live match's own totals
  'src/cast/access.ts': 2,         // one match's own totals for the caster picker
  'src/events/roomViews.ts': 1,    // one event game's own totals
  'src/routes/cast.ts': 2,         // one match's own totals
  'src/mapLooks.ts': 1,            // AVG over a column already nulled off the stock scale
  'src/routes/stats.ts': 2,        // matchListSummary: CASE WHEN stockScored, picks AND stockScored
  'src/weeklyRecap.ts': 1,         // closest match: AND stockScored()
};

const GATED: Record<string, RegExp> = {
  'src/winProb.ts': /stockScored\('m'\)[\s\S]*isStockScored\(match\)[\s\S]*scoring_rule !== 'std'/, // training, finished line, live line
  'src/winLive/finishedLine.ts': /stockScored\('m'\)/,   // stored in-half points
  'src/metrics/defs/outcomes.ts': /stockScale\(c\)/,      // round.score, round.score_on_wipe
  'src/metrics/loadRound.ts': /isStockScored\(/,
  'src/mapLooks.ts': /stockScored\('m'\)/,                // look avg score
  'src/seasonWrapped.ts': /stockScored\('m'\)[\s\S]*onStock\(/, // half and margin records, side averages
  'src/routes/stats.ts': /stockScored\('m'\)/,            // margin records
  'src/weeklyRecap.ts': /stockScored\(\)/,                // closest-match line
  'src/playerStats.ts': /stockScored\('m'\)[\s\S]*isRecorded && r\.stock === 1[\s\S]*r\.stock === 1/, // map pages: mapDetail and mapIndex avgScore
};

const RAW = /(AVG|SUM|MAX|MIN|ABS)\s*\(\s*[a-z_.]*(team_a_score|team_b_score|\bscore)\b/g;

describe('score aggregates keep to one scale', () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  it('only allowlisted files aggregate raw score columns in SQL', () => {
    const walk = (dir: string): string[] => readdirSync(join(root, dir), { withFileTypes: true })
      .flatMap((e) => (e.isDirectory() ? walk(`${dir}/${e.name}`) : e.name.endsWith('.ts') ? [`${dir}/${e.name}`] : []));
    const found: Record<string, number> = {};
    for (const f of walk('src')) {
      const n = (readFileSync(join(root, f), 'utf8').match(RAW) ?? []).length;
      if (n > 0) found[f] = n;
    }
    const offenders = Object.entries(found).filter(([f, n]) => n > (ALLOWED[f] ?? 0));
    expect(offenders).toEqual([]);
  });
  it('the named call sites keep their stockScored gate', () => {
    const missing = Object.entries(GATED).filter(([f, re]) => !re.test(readFileSync(join(root, f), 'utf8'))).map(([f]) => f);
    expect(missing).toEqual([]);
  });
});
