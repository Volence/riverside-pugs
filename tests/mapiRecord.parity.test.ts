import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { beforeAll, describe, expect, it } from 'vitest';
import { normalizeMapiRecord, readMapiRecord, tryReadMapiRecord, type NormalRecord } from '../src/mapiRecord.js';
import { buildRecord, fileHead, frame, RecBytes, roundStart, TEST_SCHEMA } from './helpers/mapiRecordBuild.js';

/**
 * The same bytes decode identically in TypeScript (src/mapiRecord.ts), Python
 * (mapi-tools mapi_tools/record.py) and C++ (l4d-source
 * src/mapi/mapi_record_reader.cpp), compared field for field in the normal
 * form of normalizeMapiRecord.
 *
 * Always: TypeScript against Python's output for the real fixture, committed
 * as .py-normal.json.gz (mapi-tools 4d3984f), so the check runs without the
 * other repositories.
 * When present (read-only, never written): live Python from MAPI_TOOLS_DIR
 * (default /home/volence/l4d/mapi-tools) and live C++ built from
 * MAPI_SOURCE_DIR (default /home/volence/l4d/source-w3b-int) with g++, over
 * the fixture, the synthetic file and the negative controls.
 */

const DIR = join(import.meta.dirname, 'fixtures/mapiRecord');
const FIXTURE = join(DIR, 'l4d_vs_hospital02_subway-1796441046.mapirec');
const GOLDEN = join(DIR, 'l4d_vs_hospital02_subway-1796441046.py-normal.json.gz');
const TOOLS = process.env.MAPI_TOOLS_DIR ?? '/home/volence/l4d/mapi-tools';
const SOURCE = process.env.MAPI_SOURCE_DIR ?? '/home/volence/l4d/source-w3b-int';

const has = (cmd: string) => { try { execFileSync(cmd, ['--version'], { stdio: 'ignore' }); return true; } catch { return false; } };
const havePy = has('python3') && existsSync(join(TOOLS, 'mapi_tools/record.py'));
const haveCpp = has('g++') && existsSync(join(SOURCE, 'src/mapi/mapi_record_reader.cpp'));

type Out = { ok: true; record: NormalRecord } | { ok: false; error: string };

/** JSON round trip: the form the other readers' output arrives in. */
const asJson = (v: unknown) => JSON.parse(JSON.stringify(v));

function ts(bytes: Uint8Array): Out {
  const r = tryReadMapiRecord(bytes);
  return r.ok ? { ok: true, record: asJson(normalizeMapiRecord(r.record)) } : { ok: false, error: r.error };
}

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
  const corruptSchema = Buffer.from(real);
  corruptSchema.write('X', 12 + 6 + 4 + 'record 0x0C01 record.schema text'.length, 'latin1'); // text:str -> textXstr
  const corruptLen = Buffer.from(real);
  corruptLen.writeUInt32LE(0x7fffffff, mid.offset - 4);
  return [
    { name: 'real fixture', bytes: real, expectOk: true },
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
    expect(mine).toEqual(golden);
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
    const golden = JSON.parse(gunzipSync(readFileSync(GOLDEN)).toString('utf8'));
    expect(py(FIXTURE)).toEqual(golden);
  });

  for (const lang of ['python', 'c++'] as const) {
    it.skipIf(lang === 'python' ? !havePy : !haveCpp)(`${lang}: every case decodes the same, or fails in all readers`, () => {
      for (const c of files) {
        const mine = ts(c.bytes);
        const theirs = lang === 'python' ? py(c.file) : cpp(c.file);
        expect(mine.ok, `${c.name}: TypeScript ok`).toBe(c.expectOk);
        expect(theirs.ok, `${c.name}: ${lang} ok`).toBe(c.expectOk);
        if (mine.ok && theirs.ok) expect(mine.record, c.name).toEqual(theirs.record);
      }
    }, 120_000);
  }

  it.skipIf(!havePy || !haveCpp)('random corruption: all three readers agree', () => {
    const real = readFileSync(FIXTURE);
    let seed = 777;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) >>> 0) / 2 ** 32);
    for (let i = 0; i < 12; i++) {
      const b = Buffer.from(real);
      for (let k = 0; k < 4; k++) b[12 + Math.floor(rnd() * (b.length - 12))] = Math.floor(rnd() * 256);
      const cut = b.subarray(0, b.length - Math.floor(rnd() * 2000));
      const file = join(dir, `fuzz${i}.mapirec`);
      writeFileSync(file, cut);
      const [m, p, c] = [ts(cut), py(file), cpp(file)];
      expect(p.ok, `fuzz ${i}: python`).toBe(m.ok);
      expect(c.ok, `fuzz ${i}: c++`).toBe(m.ok);
      if (m.ok && p.ok && c.ok) {
        expect(m.record, `fuzz ${i}: python`).toEqual(p.record);
        expect(m.record, `fuzz ${i}: c++`).toEqual(c.record);
      }
    }
  }, 120_000);
});
