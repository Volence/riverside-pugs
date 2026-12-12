// scripts/mapi-stage5-parity.ts
// Compare the Stage 5 stat stream of one or more match records with the
// legacy SKILL / STAT / LIVESTAT / ROUND_STAT lines of the same span
// (src/mapiStage5Parity.ts; docs/mapi-shadow-ingest.md, "Stage 5 parity").
//
// Usage:
//   npx tsx scripts/mapi-stage5-parity.ts --record <a.mapirec> [--record <b.mapirec> ...] --legacy <lines.txt>
//       [--baseline <lines.txt>] [--round-stat <n>] [--scope live|round|all] [--no-skill-detect] [--json]
//
//   --record       a record of the span, in play order; give every record the legacy lines cover
//   --legacy       a text file with the legacy lines (a dump, a log, or both; other lines are skipped)
//   --baseline     legacy lines as they stood where the records begin: subtracted from --legacy
//   --round-stat   use the n-th ROUND_STAT block of --legacy (1 is the first) instead of the match totals
//   --scope        when the record's skill frames count: live (default with phase frames), round, all
//   --no-skill-detect  the legacy source was written with skill detect off: its skill keys are not compared
//   --json         print the report as JSON
//
// Exit status: 0 parity, 1 mismatch, 2 incomplete or empty, 64 bad usage. Reads only.
import { readFileSync } from 'node:fs';
import { readMapiRecord } from '../src/mapiRecord.js';
import { compareStage5Parity, formatStage5Parity, legacyDelta, parseLegacyStatLines, type LegacyCounters, type ParityScope } from '../src/mapiStage5Parity.js';
import { projectStage5 } from '../src/mapiStage5Shadow.js';

function usage(why: string): never {
  console.error(`${why}\nusage: tsx scripts/mapi-stage5-parity.ts --record <file.mapirec> [--record ...] --legacy <lines.txt> [--baseline <lines.txt>] [--round-stat <n>] [--scope live|round|all] [--no-skill-detect] [--json]`);
  process.exit(64);
}

const records: string[] = [];
let legacyPath = '';
let baselinePath = '';
let roundStat = 0;
let scope: ParityScope | undefined;
let skillDetect = true;
let asJson = false;
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  const next = () => argv[++i] ?? usage(`${a} needs a value`);
  if (a === '--record') records.push(next());
  else if (a === '--legacy') legacyPath = next();
  else if (a === '--baseline') baselinePath = next();
  else if (a === '--round-stat') { roundStat = Number(next()); if (!Number.isInteger(roundStat) || roundStat < 1) usage('--round-stat wants a block number, 1 or more'); }
  else if (a === '--scope') { const s = next(); if (s !== 'live' && s !== 'round' && s !== 'all') usage('--scope is live, round or all'); scope = s; }
  else if (a === '--no-skill-detect') skillDetect = false;
  else if (a === '--json') asJson = true;
  else usage(`unknown argument ${a}`);
}
if (records.length === 0 || !legacyPath) usage('--record and --legacy are required');
if (roundStat && baselinePath) usage('--baseline goes with the match totals, not with --round-stat');

const parsed = parseLegacyStatLines(readFileSync(legacyPath, 'utf8'));
const notes: string[] = [];
let legacy: LegacyCounters;
if (roundStat) {
  const block = parsed.rounds[roundStat - 1];
  if (!block) usage(`--legacy has ${parsed.rounds.length} ROUND_STAT block(s), no block ${roundStat}`);
  legacy = block.players;
  if (!block.closed) notes.push(`ROUND_STAT block ${roundStat} has no ROUND_STATS_END: it may be cut short`);
  if (block.skillDetect === false) skillDetect = false;
} else {
  legacy = parsed.totals;
  if (baselinePath) {
    const d = legacyDelta(legacy, parseLegacyStatLines(readFileSync(baselinePath, 'utf8')).totals);
    legacy = d.delta;
    for (const s of d.shrunk) notes.push(`a total shrank against the baseline: ${s}`);
  }
}
if (parsed.lines.malformed > 0) notes.push(`${parsed.lines.malformed} legacy line(s) were malformed and skipped`);

const report = compareStage5Parity({
  records: records.map((p) => projectStage5(readMapiRecord(readFileSync(p)))),
  legacy, scope, skillDetect,
});
report.warnings.push(...notes);
if (asJson) console.log(JSON.stringify(report, null, 2));
else {
  const l = parsed.lines;
  process.stdout.write(`legacy lines: SKILL ${l.skill}, STAT ${l.stat}, LIVESTAT ${l.livestat}, ROUND_STAT ${l.roundStat} in ${parsed.rounds.length} block(s)\n`);
  process.stdout.write(formatStage5Parity(report));
}
process.exit(report.verdict === 'parity' ? 0 : report.verdict === 'mismatch' ? 1 : 2);
