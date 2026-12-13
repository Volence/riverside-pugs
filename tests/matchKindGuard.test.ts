// tests/matchKindGuard.test.ts
import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Any raw "state = 'completed'" or "state IN (... 'completed' ...)" outside
 * this allowlist is a query that would count scrims and tournament matches as
 * PUGs. Use completedPug() from src/matchKinds.ts instead, or, if the code is
 * operational and must see every kind, add the file here with the reason.
 * Counts are per file so a second raw filter in an allowed file still fails.
 */
const ALLOWED: Record<string, number> = {
  'src/bookings/rules.ts': 1,       // campaign length estimate: every kind holds a server as long
  'src/db.ts': 1,                   // matches.state CHECK constraint, valid for every kind
  'src/matchResult.ts': 1,          // the result writer
  'src/demoOffload.ts': 1,          // offload demos of every kind
  'src/replayOffload.ts': 1,        // offload replays of every kind
  'src/replayPrune.ts': 1,          // prune replays of every kind
  'src/playerNames.ts': 1,          // name scratch cleanup
  'src/reindex.ts': 1,              // relink files
  'src/nameBackfill.ts': 1,         // log token to match
  'src/tickets/filing.ts': 1,       // reports about any shared match
  'src/discord/reportButton.ts': 1, // co-players from any match
  'src/discord/voice.ts': 1,        // voice sweep
  'src/admin/matches.ts': 1,        // staff list
  'src/admin/conduct.ts': 1,        // IN (...) plus kind = 'pug'
  'src/routes/people.ts': 1,        // staff chat log
  'src/routes/replays.ts': 2,       // gated by canViewMatch
  'src/routes/stats.ts': 2,         // gated by visibleMatchesSql / canViewMatch
  'src/discord/commands.ts': 1,     // public matches only
  'src/matchArchive.ts': 1,         // comment
  'src/cast/access.ts': 2,          // caster picker and canCastMatch's recent window
  'src/inputBursts.ts': 1,          // end-of-match input checks, every kind (a scrim cheater is still one)
  'src/aimRules.ts': 1,             // end-of-match aim sweep, every kind (same reason as inputBursts)
  'src/fingerprintReplay.ts': 1,    // replays every match end, every kind, as the end-of-match sweep does
  'src/campaignRegistry.ts': 1,     // has the player got the maps: a scrim on a custom map counts too
  'src/widgets.ts': 1,              // live widget's final hold: any public match /live showed, every kind
  'src/streamsView.ts': 1,          // Streams lists recent players: a scrim or tournament match is playing too
  'src/scoreCheck.ts': 1,           // token to match for a score line, every kind (a scrim's scores are checked too)
  'src/saferoom/runner.ts': 1,      // one Saferoom game's own completed campaigns (saferoom_game_id): first-side swap, never a PUG count
};

const RAW = /state\s*=\s*'completed'|state\s+IN\s*\([^)]*'completed'/g;

/**
 * A raw origin = 'queue' test (SQL `=`, JS `===` or `!==`) also takes
 * Unranked queue games. Ranked readers use rankedQueueMatch(), readers that
 * mean either queue use anyQueueMatch() (src/matchKinds.ts). Counts are per
 * file, as above.
 */
const ORIGIN_ALLOWED: Record<string, number> = {
  'src/matchKinds.ts': 2,      // rankedQueueMatch / anyQueueMatch themselves
  'src/healthRunMode.ts': 1,   // healthRunEligible: kind checked in the same expression
  'src/routes/cast.ts': 1,     // caster connect line; the live list query above it picks the kinds
};

const ORIGIN = /origin\s*(?:={1,3}|!==?)\s*'queue'/g;

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const walk = (dir: string): string[] => readdirSync(join(root, dir), { withFileTypes: true })
  .flatMap((e) => (e.isDirectory() ? walk(`${dir}/${e.name}`) : e.name.endsWith('.ts') ? [`${dir}/${e.name}`] : []));

function overAllowance(re: RegExp, allowed: Record<string, number>): [string, number][] {
  const found: Record<string, number> = {};
  for (const f of walk('src')) {
    const n = (readFileSync(join(root, f), 'utf8').match(re) ?? []).length;
    if (n > 0) found[f] = n;
  }
  return Object.entries(found).filter(([f, n]) => n > (allowed[f] ?? 0));
}

describe('completed-match filters', () => {
  it('only allowlisted files keep raw filters, and no more of them than allowed', () => {
    const offenders = overAllowance(RAW, ALLOWED);
    expect(offenders).toEqual([]);
  });

  it("only allowlisted files test origin = 'queue' by hand", () => {
    const offenders = overAllowance(ORIGIN, ORIGIN_ALLOWED);
    expect(offenders).toEqual([]);
  });
});
