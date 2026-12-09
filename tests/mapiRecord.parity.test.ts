import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { beforeAll, describe, expect, it } from 'vitest';
import { mapiRecordState, normalizeMapiRecord, readMapiRecord, tryReadMapiRecord, type NormalRecord } from '../src/mapiRecord.js';
import {
  buildRecord, countFrames, endFrame, fileHead, frame, matchIdentity, playerIdentity, RecBytes, roundEnd, roundStart, TEST_SCHEMA,
} from './helpers/mapiRecordBuild.js';

/**
 * The same bytes decode identically in TypeScript (src/mapiRecord.ts), Python
 * (mapi-tools mapi_tools/record.py) and C++ (l4d-source
 * src/mapi/mapi_record_reader.cpp), compared field for field in the normal
 * form of normalizeMapiRecord.
 *
 * Always: TypeScript against Python's output for the real fixture, committed
 * as .py-normal.json.gz (mapi-tools 4d3984f), so the check runs without the
 * other repositories; and against the C++ reader's judgement of the rec1
 * fixtures, committed as rec1/expect.txt (see tests/mapiRecord.test.ts).
 * When present (read-only, never written): live Python from MAPI_TOOLS_DIR
 * (default /home/volence/l4d/mapi-tools; API 0.8 needs research/mapi-rec1
 * e2a20d7 or later) and live C++ built from MAPI_SOURCE_DIR (default
 * /home/volence/l4d/source-mapi-post3b, API 0.8) with g++, over the fixtures,
 * the synthetic files and the negative controls. Each reader also gives its
 * own verdict on the file (complete, partial or unknown; last tick; end
 * reason), and the three must agree on it. A checkout from before 0.8 has no
 * verdict: the C++ half is then skipped, the Python half compares the decode
 * only.
 */

const DIR = join(import.meta.dirname, 'fixtures/mapiRecord');
const FIXTURE = join(DIR, 'l4d_vs_hospital02_subway-1796441046.mapirec');
const GOLDEN = join(DIR, 'l4d_vs_hospital02_subway-1796441046.py-normal.json.gz');
const TOOLS = process.env.MAPI_TOOLS_DIR ?? '/home/volence/l4d/mapi-tools';
const SOURCE = process.env.MAPI_SOURCE_DIR ?? '/home/volence/l4d/source-mapi-post3b';
const REC1 = join(DIR, 'rec1');
const REC1_FILES = ['complete-vh.mapirec', 'cut-between.mapirec', 'cut-midframe.mapirec', 'crash-vb.mapirec.part', 'old-0.7-729671081.mapirec'];

const has = (cmd: string) => { try { execFileSync(cmd, ['--version'], { stdio: 'ignore' }); return true; } catch { return false; } };
const holds = (file: string, text: string) => existsSync(file) && readFileSync(file, 'utf8').includes(text);
const havePy = has('python3') && existsSync(join(TOOLS, 'mapi_tools/record.py'));
/** Whether that mapi-tools judges completeness (3991e0b and later). */
const pyJudges = havePy && holds(join(TOOLS, 'mapi_tools/record.py'), 'end_reason');
/** The C++ normaliser prints RFile::completeness, so it needs an API 0.8 reader. */
const haveCpp = has('g++') && holds(join(SOURCE, 'src/mapi/mapi_record_reader.hpp'), 'kComplete');

interface Judge { completeness: 'complete' | 'partial' | 'unknown'; last_tick: number; end_reason: number; state?: string }
type Out = { ok: true; record: NormalRecord; judge?: Judge } | { ok: false; error: string };

/** JSON round trip: the form the other readers' output arrives in. */
const asJson = (v: unknown) => JSON.parse(JSON.stringify(v));

function ts(bytes: Uint8Array): Out {
  const r = tryReadMapiRecord(bytes);
  if (!r.ok) return { ok: false, error: r.error };
  const c = r.record.completeness;
  return {
    ok: true, record: asJson(normalizeMapiRecord(r.record)),
    judge: { completeness: c.status, last_tick: c.lastTick, end_reason: c.endReason, state: mapiRecordState(r.record) },
  };
}

/** The verdict fields every reader prints (the one-line state is the C++ reader's alone). */
const verdict = (j: Judge | undefined) => (j ? { completeness: j.completeness, last_tick: j.last_tick, end_reason: j.end_reason } : undefined);

function py(file: string): Out {
  return JSON.parse(execFileSync('python3', ['-I', '-B', join(DIR, 'normalize_py.py'), TOOLS, file], { encoding: 'utf8', maxBuffer: 64 << 20 }));
}

let cppBin = '';
function cpp(file: string): Out {
  const out = JSON.parse(execFileSync(cppBin, [file], { encoding: 'utf8', maxBuffer: 64 << 20 }));
  if (out.ok) {
    out.record.schema_sha256 = createHash('sha256').update(out.record.schema_text, 'utf8').digest('hex');
    delete out.record.schema_text;
  }
  return out;
}

/** The cases every reader sees: the real file, the synthetic file and the negative controls. */
function cases(): { name: string; bytes: Buffer; expectOk: boolean }[] {
  const real = readFileSync(FIXTURE);
  const realRec = readMapiRecord(real);
  const mid = realRec.frames[700];
  const synthetic = buildRecord({
    numbers: [{ name: 'hunter.pounce_damage', value: '25', delivery: 'z_pounce_damage' }],
    extra: [
      frame(0x0d09, new RecBytes().u32(7).u32(8).u32(0xffffffff).i32(-12).f32(1.1).f32(1).f32(2).f32(3).f32(0).f32(90).f32(-0.5).bytes()),
      frame(0x0e01, new RecBytes().u32(5).u32(6).u64(0x7fff_ffff_ffff_fff0n).i64(-5n).bytes()),
      frame(0x9999, Buffer.from([1, 2, 3, 4])),
      frame(0x1901, new RecBytes().u32(1).u32(2).u32(0x7fffffff).raw(Buffer.from('abc')).bytes()),
      frame(0x0e03, new RecBytes().u32(1).u8(0).bytes()),
      frame(0x0e04, new RecBytes().u32(1).u32(2).bytes()),
      frame(0x0e02, new RecBytes().u32(1).u16(3).bytes()),
      frame(0x0d02, new RecBytes().u32(1).u32(2).bytes()), // an older writer's frame: trailing fields absent
      roundStart(9000, 1),
    ],
  });
  // The value budget is shared by the whole file, so once it is spent every later frame fails in every reader:
  // a case of its own, or it would hide the frames after it.
  const bomb = frame(0x0e02, new RecBytes().u32(1).u16(0xffff).bytes());
  const budget = buildRecord({ extra: [bomb, bomb, roundStart(9000, 1)] });
  // API 0.8: the rows rec1 added, and every way a file can fail the record.end rule.
  const rec1 = (name: string) => readFileSync(join(REC1, name));
  const vh = rec1('complete-vh.mapirec');
  const vhRec = readMapiRecord(vh);
  const vhEnd = vhRec.frames[vhRec.frames.length - 1];
  const identity = buildRecord({
    header: { matchId: 'b-42', attempt: 3, mapOrdinal: 2 },
    extra: [
      playerIdentity(40, { player: 7, steamId64: 76561198000000001n, team: 2, character: 1, cause: 1, name: 'a' }),
      // Below 2^63: the C++ reader holds a u64 as an int64 bit pattern (see MapiValue in src/mapiRecord.ts), and
      // every real SteamID64 is far below it.
      playerIdentity(60, { player: 7, steamId64: 0x7fff_ffff_ffff_fff0n, team: 0, cause: 9 }),
      matchIdentity(70, 'b-43', 1, 0),
      roundStart(5000, 1, -1),
    ],
  });
  const open = buildRecord({ end: false });
  const openFrames = countFrames(open.subarray(12));
  const whole = buildRecord();
  const corruptSchema = Buffer.from(real);
  corruptSchema.write('X', 12 + 6 + 4 + 'record 0x0C01 record.schema text'.length, 'latin1'); // text:str -> textXstr
  const corruptLen = Buffer.from(real);
  corruptLen.writeUInt32LE(0x7fffffff, mid.offset - 4);
  return [
    { name: 'real fixture', bytes: real, expectOk: true },
    ...REC1_FILES.map((f) => ({ name: `rec1 ${f}`, bytes: rec1(f), expectOk: true })),
    { name: '0.8 identity rows, header attempt and ordinal, survivor slot', bytes: identity, expectOk: true },
    { name: '0.8 whole, each end reason', bytes: buildRecord({ end: 2 }), expectOk: true },
    { name: '0.8 smallest whole file', bytes: buildRecord({ halves: 0 }), expectOk: true },
    { name: '0.8 no record.end frame', bytes: open, expectOk: true },
    { name: '0.8 cut inside the end frame', bytes: whole.subarray(0, whole.length - 5), expectOk: true },
    { name: '0.8 cut inside the end frame header', bytes: whole.subarray(0, whole.length - 16), expectOk: true },
    { name: '0.8 a frame after record.end', bytes: Buffer.concat([whole, roundEnd(10000)]), expectOk: true },
    { name: '0.8 an unknown frame after record.end', bytes: Buffer.concat([whole, frame(0x9999, Buffer.from([1]))]), expectOk: true },
    { name: '0.8 loose bytes after record.end', bytes: Buffer.concat([whole, Buffer.from([1, 2, 3])]), expectOk: true },
    { name: '0.8 a second record.end with a right count', bytes: Buffer.concat([whole, endFrame(10001, openFrames + 1)]), expectOk: true },
    { name: '0.8 count one short', bytes: Buffer.concat([open, endFrame(9999, openFrames - 1)]), expectOk: true },
    { name: '0.8 count one over', bytes: Buffer.concat([open, endFrame(9999, openFrames + 1)]), expectOk: true },
    { name: '0.8 end frame without its count', bytes: Buffer.concat([open, frame(0x0c27, new RecBytes().u32(9999).u32(1).u8(1).bytes())]), expectOk: true },
    { name: '0.8 end frame that does not decode', bytes: Buffer.concat([open, frame(0x0c27, Buffer.from([1, 2]))]), expectOk: true },
    { name: '0.8 real file, count patched', bytes: (() => { const b = Buffer.from(vh); b.writeUInt32LE(138, vhEnd.offset + 9); return b; })(), expectOk: true },
    { name: '0.7 synthetic (no record.end row)', bytes: buildRecord({ api: '0.7' }), expectOk: true },
    { name: '0.7 synthetic with a record.end id it does not list', bytes: Buffer.concat([buildRecord({ api: '0.7' }), endFrame(9999, 6)]), expectOk: true },
    { name: 'synthetic, every type and in-frame corruption', bytes: synthetic, expectOk: true },
    { name: 'value budget bomb', bytes: budget, expectOk: true },
    { name: 'bad magic', bytes: Buffer.concat([Buffer.from('MAPIREC2'), real.subarray(8)]), expectOk: false },
    { name: 'unknown format', bytes: Buffer.concat([fileHead(7), real.subarray(12)]), expectOk: false },
    { name: 'truncated mid-frame', bytes: real.subarray(0, mid.offset + Math.floor(mid.length / 2)), expectOk: true },
    { name: 'truncated in a frame header', bytes: real.subarray(0, mid.offset - 3), expectOk: true },
    { name: 'truncated in the schema frame', bytes: real.subarray(0, 100), expectOk: false },
    { name: 'corrupt schema field', bytes: corruptSchema, expectOk: false },
    { name: 'corrupt frame length', bytes: corruptLen, expectOk: true },
    { name: 'schema frame names another row', bytes: Buffer.concat([fileHead(), frame(0x0c02, new RecBytes().str(TEST_SCHEMA).bytes())]), expectOk: false },
  ];
}

describe('MAPIREC1 parity: TypeScript against the committed Python output', () => {
  it('decodes the real fixture field for field as mapi-tools did', () => {
    const golden = JSON.parse(gunzipSync(readFileSync(GOLDEN)).toString('utf8')) as Out;
    const mine = ts(readFileSync(FIXTURE));
    expect(golden.ok).toBe(true);
    expect(mine.ok).toBe(true);
    if (!golden.ok || !mine.ok) return;
    expect(mine.record.frames.length).toBe(golden.record.frames.length);
    for (let i = 0; i < golden.record.frames.length; i++) expect(mine.record.frames[i], `frame ${i}`).toEqual(golden.record.frames[i]);
    expect(mine.record).toEqual(golden.record);
    expect(golden.judge).toBeUndefined(); // written by mapi-tools 4d3984f, before the reader judged completeness
  });
});

describe.skipIf(!havePy && !haveCpp)('MAPIREC1 parity: live Python and C++ readers', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mapirec-parity-'));
  const files: { name: string; file: string; bytes: Buffer; expectOk: boolean }[] = [];

  beforeAll(() => {
    for (const [i, c] of cases().entries()) {
      const file = join(dir, `case${i}.mapirec`);
      writeFileSync(file, c.bytes);
      files.push({ ...c, file });
    }
    if (haveCpp) {
      cppBin = join(dir, 'normalize_cpp');
      execFileSync('g++', ['-std=c++17', '-O1', `-I${SOURCE}/src/mapi`, `-I${SOURCE}/src/mapi/gen`,
        join(DIR, 'normalize_cpp.cpp'), join(SOURCE, 'src/mapi/mapi_record_reader.cpp'), '-o', cppBin], { stdio: 'pipe' });
    }
  }, 120_000);

  it.skipIf(!havePy)('live Python still matches the committed golden', () => {
    const golden = JSON.parse(gunzipSync(readFileSync(GOLDEN)).toString('utf8')) as Out;
    const live = py(FIXTURE);
    expect(live.ok && golden.ok && live.record).toEqual(golden.ok && golden.record);
  });

  it('the checkouts are API 0.8 readers, or this run proves nothing about record.end', () => {
    // Not a skip: a silent fall back to a 0.7 checkout would leave the completeness rule unchecked.
    if (havePy) expect(pyJudges, `${TOOLS} has no completeness (needs research/mapi-rec1 e2a20d7 or later)`).toBe(true);
    if (existsSync(join(SOURCE, 'src/mapi/mapi_record_reader.cpp'))) expect(haveCpp, `${SOURCE} has no RFile::completeness (needs API 0.8)`).toBe(true);
  });

  for (const lang of ['python', 'c++'] as const) {
    it.skipIf(lang === 'python' ? !havePy : !haveCpp)(`${lang}: every case decodes the same, or fails in all readers`, () => {
      for (const c of files) {
        const mine = ts(c.bytes);
        const theirs = lang === 'python' ? py(c.file) : cpp(c.file);
        expect(mine.ok, `${c.name}: TypeScript ok`).toBe(c.expectOk);
        expect(theirs.ok, `${c.name}: ${lang} ok`).toBe(c.expectOk);
        if (mine.ok && theirs.ok) {
          expect(mine.record, c.name).toEqual(theirs.record);
          if (theirs.judge) {
            expect(verdict(mine.judge), `${c.name}: verdict`).toEqual(verdict(theirs.judge));
            if (theirs.judge.state !== undefined) expect(mine.judge?.state, `${c.name}: state line`).toBe(theirs.judge.state);
          } else {
            expect(lang === 'python' && !pyJudges, `${c.name}: ${lang} gave no verdict`).toBe(true);
          }
        }
      }
    }, 120_000);
  }

  it.skipIf(!pyJudges && !haveCpp)('the verdicts cover complete, partial and unknown, and are what the cases were built to be', () => {
    const got = Object.fromEntries(files.map((c) => { const m = ts(c.bytes); return [c.name, m.ok ? m.judge!.completeness : 'refused']; }));
    const of = (s: string) => Object.keys(got).filter((k) => got[k] === s && (k.startsWith('0.') || k.startsWith('rec1'))).sort();
    expect(of('complete')).toEqual([
      '0.8 a second record.end with a right count', '0.8 identity rows, header attempt and ordinal, survivor slot', '0.8 smallest whole file',
      '0.8 whole, each end reason', 'rec1 complete-vh.mapirec',
    ]);
    expect(of('unknown')).toEqual(['0.7 synthetic (no record.end row)', '0.7 synthetic with a record.end id it does not list', 'rec1 old-0.7-729671081.mapirec']);
    expect(of('partial')).toHaveLength(14);
  });

  it.skipIf(!havePy || !haveCpp)('random corruption: all three readers agree, on the decode and on the verdict', () => {
    // The 0.6 fixture (always unknown) and the 0.8 one, where a flipped byte or a cut decides complete or partial.
    const seen = new Set<string>();
    for (const [tag, src, maxCut] of [['real', readFileSync(FIXTURE), 2000], ['vh', readFileSync(join(REC1, 'complete-vh.mapirec')), 40]] as const) {
      let seed = 777;
      const rnd = () => ((seed = (seed * 1103515245 + 12345) >>> 0) / 2 ** 32);
      for (let i = 0; i < 12; i++) {
        const b = Buffer.from(src);
        for (let k = 0; k < 4; k++) b[12 + Math.floor(rnd() * (b.length - 12))] = Math.floor(rnd() * 256);
        // Every third 0.8 file keeps its end, so a flip inside a whole file is judged too.
        const cut = b.subarray(0, b.length - (tag === 'vh' && i % 3 === 0 ? 0 : Math.floor(rnd() * maxCut)));
        const file = join(dir, `fuzz-${tag}${i}.mapirec`);
        writeFileSync(file, cut);
        const [m, p, c] = [ts(cut), py(file), cpp(file)];
        expect(p.ok, `fuzz ${tag} ${i}: python`).toBe(m.ok);
        expect(c.ok, `fuzz ${tag} ${i}: c++`).toBe(m.ok);
        if (m.ok && p.ok && c.ok) {
          expect(m.record, `fuzz ${tag} ${i}: python`).toEqual(p.record);
          expect(m.record, `fuzz ${tag} ${i}: c++`).toEqual(c.record);
          expect(verdict(m.judge), `fuzz ${tag} ${i}: python verdict`).toEqual(verdict(p.judge));
          expect(verdict(m.judge), `fuzz ${tag} ${i}: c++ verdict`).toEqual(verdict(c.judge));
          expect(m.judge?.state, `fuzz ${tag} ${i}: state line`).toBe(c.judge?.state);
          seen.add(`${tag}:${m.judge?.completeness}`);
        }
      }
    }
    expect(seen.has('real:unknown')).toBe(true);
    expect(seen.has('vh:partial')).toBe(true);
  }, 120_000);
});
