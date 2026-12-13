// scripts/mapi-stage5-parity.ts
// Compare the Stage 5 stat stream of one or more match records with the
// legacy SKILL / STAT / LIVESTAT / ROUND_STAT lines of the same span
// (src/mapiStage5Parity.ts; docs/mapi-shadow-ingest.md, "Stage 5 parity").
//
// Usage:
//   npx tsx scripts/mapi-stage5-parity.ts --record <a.mapirec> [--record <b.mapirec> ...] --legacy <lines.txt>
//       [--baseline <lines.txt>] [--round-stat <n>|all] [--record-round <k>] [--scope live|round|all] [--no-skill-detect] [--json]
//
//   --record       a record of the span, in play order; give every record the legacy lines cover
//   --legacy       a text file with the legacy lines (a dump, a log, or both; other lines are skipped)
//   --baseline     legacy lines as they stood where the records begin: subtracted from --legacy
//   --round-stat   n: use the n-th ROUND_STAT block of --legacy (1 is the first) instead of the match totals, and on
//                  the record side ONLY the stat round of that block's half (a map's record holds both halves);
//                  all: every ROUND_STAT block added up, with every counted round of the records
//   --record-round with --round-stat n: take the k-th counted round of the records (1 is the first) instead of the
//                  round of the block's half; needed when several rounds have that half and the pairing is not clear
//   --scope        when the record's skill frames count: live (default with phase frames), round, all
//   --no-skill-detect  the legacy source was written with skill detect off: its skill keys are not compared
//   --json         print the report as JSON
//
// Exit status: 0 parity, 1 mismatch, 2 incomplete or empty, 64 bad usage. Reads only.
import { readFileSync } from 'node:fs';
import { readMapiRecord } from '../src/mapiRecord.js';
import {
  compareStage5Parity, formatStage5Parity, legacyDelta, parseLegacyStatLines, selectRoundStat, type LegacyCounters, type ParityScope,
} from '../src/mapiStage5Parity.js';
import { projectStage5, type Stage5Summary } from '../src/mapiStage5Shadow.js';

function usage(why: string): never {
  console.error(`${why}\nusage: tsx scripts/mapi-stage5-parity.ts --record <file.mapirec> [--record ...] --legacy <lines.txt> [--baseline <lines.txt>] [--round-stat <n>|all] [--record-round <k>] [--scope live|round|all] [--no-skill-detect] [--json]`);
  process.exit(64);
}

const records: string[] = [];
let legacyPath = '';
let baselinePath = '';
/** 0: the match totals; n: the n-th ROUND_STAT block; all: every block added up. */
let roundStat: number | 'all' = 0;
let recordRound: number | undefined;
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
  else if (a === '--round-stat') {
    const v = next();
    roundStat = v === 'all' ? 'all' : Number(v);
    if (roundStat !== 'all' && (!Number.isInteger(roundStat) || roundStat < 1)) usage('--round-stat wants a block number, 1 or more, or all');
  }
  else if (a === '--record-round') { recordRound = Number(next()); if (!Number.isInteger(recordRound) || recordRound < 1) usage('--record-round wants a round number, 1 or more'); }
  else if (a === '--scope') { const s = next(); if (s !== 'live' && s !== 'round' && s !== 'all') usage('--scope is live, round or all'); scope = s; }
  else if (a === '--no-skill-detect') skillDetect = false;
  else if (a === '--json') asJson = true;
  else usage(`unknown argument ${a}`);
}
if (records.length === 0 || !legacyPath) usage('--record and --legacy are required');
if (roundStat && baselinePath) usage('--baseline goes with the match totals, not with --round-stat');
if (recordRound !== undefined && (typeof roundStat !== 'number' || roundStat === 0)) usage('--record-round goes with --round-stat <n>');

const parsed = parseLegacyStatLines(readFileSync(legacyPath, 'utf8'));
const notes: string[] = [];
let projected: Stage5Summary[] = records.map((p) => projectStage5(readMapiRecord(readFileSync(p))));
let legacy: LegacyCounters;
/** Totals lines print every key they carry, so a key in none of them was not stated; ROUND_STAT carries nonzero keys only. */
let stated: ReadonlySet<string> | undefined;
if (roundStat) {
  // One half's block against that half's round only, or all blocks against all counted rounds.
  const sel = selectRoundStat(projected, parsed.rounds, roundStat, recordRound);
  if ('error' in sel) usage(sel.error);
  projected = sel.records;
  legacy = sel.legacy;
  notes.push(...sel.notes);
  if (sel.skillDetect === false) skillDetect = false;
} else {
  legacy = parsed.totals;
  stated = parsed.totalsKeys;
  if (baselinePath) {
    const d = legacyDelta(legacy, parseLegacyStatLines(readFileSync(baselinePath, 'utf8')).totals);
    legacy = d.delta;
    for (const s of d.shrunk) notes.push(`a total shrank against the baseline: ${s}`);
  }
}
if (parsed.lines.malformed > 0) notes.push(`${parsed.lines.malformed} legacy line(s) were malformed and skipped`);

const report = compareStage5Parity({ records: projected, legacy, scope, skillDetect, stated });
report.warnings.push(...notes);
if (asJson) console.log(JSON.stringify(report, null, 2));
else {
  const l = parsed.lines;
  process.stdout.write(`legacy lines: SKILL ${l.skill}, STAT ${l.stat}, LIVESTAT ${l.livestat}, ROUND_STAT ${l.roundStat} in ${parsed.rounds.length} block(s)\n`);
  process.stdout.write(formatStage5Parity(report));
}
process.exit(report.verdict === 'parity' ? 0 : report.verdict === 'mismatch' ? 1 : 2);
