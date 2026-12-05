import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_MAX_BYTES, MapiRecordError, framesNamed, normalizeMapiRecord, parseMapiSchema, readMapiRecord, tryReadMapiRecord,
} from '../src/mapiRecord.js';
import { RecBytes, TEST_SCHEMA, buildRecord, fileHead, frame, roundStart } from './helpers/mapiRecordBuild.js';

const FIXTURE = join(import.meta.dirname, 'fixtures/mapiRecord/l4d_vs_hospital02_subway-1796441046.mapirec');
const real = () => readFileSync(FIXTURE);

function code(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    if (e instanceof MapiRecordError) return e.code;
    throw e;
  }
  return 'no error';
}

describe('readMapiRecord: a real server record', () => {
  it('reads the header, schema and every frame', () => {
    const rec = readMapiRecord(real());
    expect(rec.format).toBe(1);
    expect(rec.truncated).toBe(false);
    expect(rec.undecoded).toBe(0);
    expect(rec.valueBudgetHit).toBe(false);
    expect(rec.frames).toHaveLength(1446);
    expect(rec.frames[0].name).toBe('record.schema');
    expect(rec.schemaDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(rec.header).toMatchObject({
      apiVersion: '0.6', buildId: 'l4dsrc server.so standalone', map: 'l4d_vs_hospital02_subway', matchId: '',
      matchName: 'dir2-plain', matchConfig: 'cfg/w2found/dir2-plain.match.toml', startTick: 30,
    });
    expect(rec.header?.mods?.map((m) => m.name)).toEqual(['l4d_boss_percent', 'l4dready']);
    expect(rec.header?.matchFiles).toHaveLength(3);
    expect(framesNamed(rec, 'record.damage_take')).toHaveLength(640);
    const dmg = framesNamed(rec, 'record.damage_take')[0].value!;
    expect(typeof dmg.raw).toBe('number');
  });

  it('calls a file whose second half never ended partial, not complete', () => {
    // The scripted run stopped during round 2: record.round_start at tick 2803, no round_end after it.
    const rec = readMapiRecord(real());
    expect(rec.completeness).toEqual({ status: 'partial', reasons: ['round started at tick 2803 has no record.round_end'], endMarker: false });
  });

  it('re-decodes identically and never touches its input', () => {
    const bytes = real();
    const copy = Buffer.from(bytes);
    const a = normalizeMapiRecord(readMapiRecord(bytes));
    const b = normalizeMapiRecord(readMapiRecord(bytes));
    expect(b).toEqual(a);
    expect(bytes.equals(copy)).toBe(true);
    // A view into a bigger buffer at an odd offset reads the same.
    const padded = Buffer.concat([Buffer.from([1, 2, 3]), bytes, Buffer.from([9])]);
    const view = new Uint8Array(padded.buffer, padded.byteOffset + 3, bytes.length);
    expect(normalizeMapiRecord(readMapiRecord(view))).toEqual(a);
  });
});

describe('readMapiRecord: the synthetic file', () => {
  it('decodes every value type, the schema names and a complete file', () => {
    const wide = frame(0x0e01, new RecBytes().u32(5).u32(6).u64(0xffff_ffff_ffff_fff0n).i64(-5n).bytes());
    const dmg = frame(0x0d09, new RecBytes().u32(7).u32(8).u32(0xffffffff).i32(-12).f32(1.5).f32(1).f32(2).f32(3).f32(0).f32(90).f32(-0.5).bytes());
    const rec = readMapiRecord(buildRecord({ extra: [wide, dmg] }));
    expect(rec.completeness).toEqual({ status: 'complete', reasons: [], endMarker: false });
    const w = framesNamed(rec, 'record.wide')[0].value!;
    expect(w.big).toBe(0xffff_ffff_ffff_fff0n);
    expect(w.neg).toBe(-5n);
    expect(normalizeMapiRecord(rec).frames.find((f) => f.name === 'record.wide')!.value).toEqual({ tick: 5, seq: 6, big: '18446744073709551600', neg: -5 });
    expect(framesNamed(rec, 'record.damage_take')[0].value).toEqual({
      tick: 7, seq: 8, victim: 0xffffffff, health_before: -12, raw: 1.5, origin: [1, 2, 3], angles: [0, 90, -0.5],
    });
    expect(rec.schema.names.rows.get(0x201)).toBe('tank.spawn');
    expect(rec.schema.names.values.get('record.error_kind')?.get(1)).toEqual({ name: 'callback_error', text: 'callback   error' });
    expect(rec.schema.names.reasons.get(0x101)).toBe('not_allowed');
  });

  it('keeps a frame of an unknown id raw and reads on', () => {
    const rec = readMapiRecord(buildRecord({ extra: [frame(0x9999, Buffer.from([1, 2, 3, 4])), roundStart(5000, 0)] }));
    const unknown = rec.frames.find((f) => f.id === 0x9999)!;
    expect(unknown).toMatchObject({ name: '', decoded: false, value: null, rawHex: '01020304', length: 4 });
    expect(rec.undecoded).toBe(0); // unknown ids are not "undecoded": only known rows that failed
    expect(rec.frames[rec.frames.length - 1].name).toBe('record.round_start');
  });

  it('an older writer\'s frame without trailing fields decodes with those fields absent', () => {
    const rec = readMapiRecord(buildRecord({ extra: [frame(0x0d02, new RecBytes().u32(1).u32(2).bytes())] }));
    const f = framesNamed(rec, 'record.round_start').pop()!;
    expect(f.value).toEqual({ tick: 1, seq: 2 });
  });

  it('a field name like __proto__ is a plain field', () => {
    const schema = 'record 0x0C01 record.schema text:str\nrecord 0x0001 record.odd __proto__:u8 constructor:u8';
    const bytes = Buffer.concat([fileHead(), frame(0x0c01, new RecBytes().str(schema).bytes()), frame(1, Buffer.from([7, 8]))]);
    const v = readMapiRecord(bytes).frames[1].value!;
    expect(Object.keys(v)).toEqual(['__proto__', 'constructor']);
    expect(v.__proto__).toBe(7);
    expect(({} as Record<string, unknown>).constructor).toBe(Object);
  });
});

describe('readMapiRecord: fails closed', () => {
  it('bad magic, short file, unknown format', () => {
    expect(code(() => readMapiRecord(Buffer.from('NOTAMAPIREC1xxxx')))).toBe('magic');
    expect(code(() => readMapiRecord(Buffer.from('MAPIREC1')))).toBe('magic');
    expect(code(() => readMapiRecord(new Uint8Array(0)))).toBe('magic');
    expect(code(() => readMapiRecord(fileHead(2)))).toBe('format');
    expect(tryReadMapiRecord(Buffer.from('nope'))).toEqual({ ok: false, code: 'magic', error: 'not a match record (magic)' });
  });

  it('a header with no frames, or a schema frame that is cut, is no record', () => {
    expect(code(() => readMapiRecord(fileHead()))).toBe('no_schema');
    const whole = buildRecord();
    expect(code(() => readMapiRecord(whole.subarray(0, 15)))).toBe('schema'); // inside the schema frame header
    expect(code(() => readMapiRecord(whole.subarray(0, 40)))).toBe('schema'); // inside the schema text
  });

  it('refuses a broken schema', () => {
    const withSchema = (s: string, id = 0x0c01) => Buffer.concat([fileHead(), frame(id, new RecBytes().str(s).bytes())]);
    expect(code(() => readMapiRecord(withSchema(`${TEST_SCHEMA}\nrecord 0x0F01 record.bad tick`)))).toBe('schema');
    expect(code(() => readMapiRecord(withSchema(`${TEST_SCHEMA}\nrecord zz record.bad tick:u32`)))).toBe('schema');
    expect(code(() => readMapiRecord(withSchema(`${TEST_SCHEMA}\nrecord 0x10000 record.bad tick:u32`)))).toBe('schema');
    expect(code(() => readMapiRecord(withSchema(`${TEST_SCHEMA}\nrecord 0x0F01`)))).toBe('schema');
    expect(code(() => readMapiRecord(withSchema(TEST_SCHEMA, 0x0c02)))).toBe('schema'); // first frame is not record.schema
    expect(code(() => readMapiRecord(withSchema('record 0x0C02 record.header map:str')))).toBe('schema');
    // A schema str whose length runs past its frame
    const lying = Buffer.concat([fileHead(), frame(0x0c01, new RecBytes().u32(9999).raw(Buffer.from(TEST_SCHEMA)).bytes())]);
    expect(code(() => readMapiRecord(lying))).toBe('schema');
  });

  it('refuses a file over maxBytes before reading it', () => {
    const whole = buildRecord();
    expect(code(() => readMapiRecord(whole, { maxBytes: whole.length - 1 }))).toBe('oversize');
    expect(readMapiRecord(whole, { maxBytes: whole.length }).truncated).toBe(false);
    expect(DEFAULT_MAX_BYTES).toBe(64 * 1024 * 1024);
  });

  it('a file cut mid-frame keeps only the whole frames before the cut', () => {
    const bytes = real();
    const whole = readMapiRecord(bytes);
    const f = whole.frames[700];
    for (const cut of [f.offset - 6 + 1, f.offset - 1, f.offset, f.offset + Math.floor(f.length / 2), f.offset + f.length - 1]) {
      const rec = readMapiRecord(bytes.subarray(0, cut));
      expect(rec.truncated).toBe(true);
      expect(rec.truncatedAt).toBe(f.offset - 6);
      expect(rec.warning).toBe(`truncated at byte ${f.offset - 6} of ${cut}`);
      expect(rec.completeness.status).toBe('truncated');
      expect(rec.frames).toHaveLength(700);
      expect(normalizeMapiRecord(rec).frames).toEqual(normalizeMapiRecord(whole).frames.slice(0, 700));
    }
    // A cut exactly on a frame boundary is not detectable as truncation: no end marker exists.
    const atBoundary = readMapiRecord(bytes.subarray(0, f.offset - 6));
    expect(atBoundary.truncated).toBe(false);
    expect(atBoundary.completeness.endMarker).toBe(false);
  });

  it('a frame length that runs past the end reads as a cut, not a frame', () => {
    const bad = Buffer.concat([buildRecord(), Buffer.from([0x02, 0x0d, 0xff, 0xff, 0xff, 0x7f, 1, 2, 3])]);
    const rec = readMapiRecord(bad);
    expect(rec.truncated).toBe(true);
    expect(rec.frames.every((f) => f.decoded)).toBe(true);
  });

  it('a corrupt length or count inside a frame keeps that frame raw and reads on', () => {
    const longStr = frame(0x1901, new RecBytes().u32(1).u32(2).u32(0x7fffffff).raw(Buffer.from('abc')).bytes());
    const longList = frame(0x0e02, new RecBytes().u32(1).u16(3).bytes()); // 3 empty structs: fine
    const shortList = frame(0x1902, new RecBytes().u32(1).u32(2).u16(500).bytes()); // 500 entries promised, none there
    const unknownType = frame(0x0e04, new RecBytes().u32(1).u32(2).bytes());
    const rec = readMapiRecord(buildRecord({ extra: [longStr, longList, shortList, unknownType, roundStart(9000, 1)] }));
    expect(rec.undecoded).toBe(3);
    expect(rec.frames.filter((f) => !f.decoded).map((f) => f.name)).toEqual(['record.number_set', 'record.match_numbers', 'record.newer']);
    expect(framesNamed(rec, 'record.empties')[0].value).toEqual({ tick: 1, items: [{}, {}, {}] });
    expect(framesNamed(rec, 'record.round_start').pop()!.value!.tick).toBe(9000);
    expect(rec.truncated).toBe(false);
  });

  it('a self-referencing recstruct stops at the depth limit', () => {
    // One byte after tick, so the frame does not end before `node` (that would be an older writer's frame).
    const deep = frame(0x0e03, new RecBytes().u32(1).u8(0).bytes());
    const rec = readMapiRecord(buildRecord({ extra: [deep] }));
    expect(rec.frames[rec.frames.length - 1]).toMatchObject({ name: 'record.deep', decoded: false });
    expect(rec.undecoded).toBe(1);
  });

  it('a file asking for more values than its size allows hits the value budget', () => {
    // 65535 zero-field structs per 2 bytes, twice: far past 8 values per byte + 4096.
    const bomb = frame(0x0e02, new RecBytes().u32(1).u16(0xffff).bytes());
    const rec = readMapiRecord(buildRecord({ extra: [bomb, bomb] }));
    expect(rec.valueBudgetHit).toBe(true);
    expect(rec.undecoded).toBe(2);
  });

  it('random corruption never throws anything but MapiRecordError', () => {
    const bytes = real();
    let seed = 12345;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) >>> 0) / 2 ** 32);
    let read = 0, refused = 0;
    for (let i = 0; i < 300; i++) {
      const b = Buffer.from(bytes);
      const n = 1 + Math.floor(rnd() * 8);
      for (let k = 0; k < n; k++) b[Math.floor(rnd() * b.length)] = Math.floor(rnd() * 256);
      const r = tryReadMapiRecord(b.subarray(0, Math.floor(rnd() * b.length) + 1));
      if (r.ok) {
        read++;
        expect(Array.isArray(r.record.frames)).toBe(true);
      } else refused++;
    }
    expect(read + refused).toBe(300);
  });
});

describe('parseMapiSchema', () => {
  it('skips kinds it does not know and keeps value text spacing', () => {
    const s = parseMapiSchema('future thing\nvalue core.layer 1 mode\nvalue x notanumber y\nname zz bad\n\n');
    expect(s.records.size).toBe(0);
    expect(s.names.values.get('core.layer')?.get(1)).toEqual({ name: 'mode', text: '' });
    expect(s.names.values.has('x')).toBe(false);
    expect(s.names.rows.size).toBe(0);
  });
});
