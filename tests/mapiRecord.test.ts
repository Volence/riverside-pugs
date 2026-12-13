import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_MAX_BYTES, MapiRecordError, MapiStreamReader, framesNamed, identitiesAt, mapiRecordState, normalizeMapiRecord, parseMapiSchema,
  playerIdentities, readMapiRecord, roundStarts, tryReadMapiRecord,
} from '../src/mapiRecord.js';
import {
  RecBytes, TEST_SCHEMA, buildRecord, countFrames, endFrame, fileHead, frame, headerPayload, matchIdentity, playerIdentity, roundEnd,
  roundStart,
} from './helpers/mapiRecordBuild.js';

const REC1 = join(import.meta.dirname, 'fixtures/mapiRecord/rec1');
const rec1 = (name: string) => readFileSync(join(REC1, name));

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

  it('calls a file from before API 0.8 unknown, and keeps the open round as a note', () => {
    // An API 0.6 file: no record.end row. The scripted run stopped during round 2 (record.round_start at tick 2803,
    // no round_end after it), which the file alone cannot tell from a whole map.
    const rec = readMapiRecord(real());
    expect(rec.completeness).toEqual({
      status: 'unknown',
      reasons: ['written before API 0.8 (the schema has no record.end row): the file alone cannot say whether it is whole'],
      endMarker: false, endReason: -1, endReasonName: '', lastTick: 4599,
      notes: ['round started at tick 2803 has no record.round_end'],
    });
    expect(mapiRecordState(rec)).toBe('unknown (written before record.end, 0.8), 1446 frames');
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
    expect(rec.completeness).toEqual({ status: 'complete', reasons: [], endMarker: true, endReason: 1, endReasonName: 'map_end', lastTick: 9999, notes: [] });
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
    expect(rec.frames[rec.frames.length - 2].name).toBe('record.round_start');
    expect(rec.completeness.status).toBe('complete'); // an id the schema does not know still counts as a frame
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
  });

  it('by default reads a record the server cut at its own 64 MiB size limit, and refuses one over the limit plus the slack', () => {
    // The server's limit is 64 MiB of frames (kDefaultRecordLimit). A record cut there is longer than the limit: the
    // frame that would cross it is taken back, then two record.overflow markers (27 bytes each) and record.end (19
    // bytes) are written past it. The local srcds verification's cut record (finding F9) was 67108912 bytes: 67108839
    // bytes before the first marker, then 73. The default limit used to be the server's own number and refused it.
    const SERVER_LIMIT = 64 * 1024 * 1024;
    const CUT_RECORD_BYTES = 67108912;

    const schema = `${TEST_SCHEMA}\nrecord 0x0E05 record.filler tick:u32 seq:u32 text:str`;
    const filler = (tick: number, textBytes: number) => {
      const p = Buffer.alloc(12 + textBytes, 0x61);
      p.writeUInt32LE(tick, 0);
      p.writeUInt32LE(tick, 4);
      p.writeUInt32LE(textBytes, 8);
      return frame(0x0e05, p);
    };
    const overflow = (tick: number, frames: number, bytes: number, final: number) =>
      frame(0x0c18, new RecBytes().u32(tick).u32(tick).u32(SERVER_LIMIT).u32(frames).u32(bytes).u8(final).bytes());
    const parts: Buffer[] = [fileHead(), frame(0x0c01, new RecBytes().str(schema).bytes()), frame(0x0c02, headerPayload({ matchId: 'cut' }))];
    const BEFORE_MARKERS = CUT_RECORD_BYTES - 27 - 27 - 19;
    let size = parts.reduce((n, b) => n + b.length, 0);
    let frames = 2;
    const FRAME_HEAD = 6 + 12; // the frame head, then tick, seq and the str length
    while (size < BEFORE_MARKERS) {
      const text = Math.min(1024 * 1024, BEFORE_MARKERS - size - FRAME_HEAD);
      const f = filler(100 + frames, text);
      parts.push(f);
      size += f.length;
      frames++;
    }
    expect(size).toBe(BEFORE_MARKERS);
    expect(size).toBeLessThanOrEqual(SERVER_LIMIT);
    expect(size + 27).toBeGreaterThan(SERVER_LIMIT); // one more 27 byte frame would cross the limit: that is where the server cuts
    parts.push(overflow(3429, 1, 27, 0), overflow(21966, 118338, 3195438, 1), endFrame(21966, frames + 2));
    const cut = Buffer.concat(parts);
    expect(cut.length).toBe(CUT_RECORD_BYTES);
    expect(cut.length).toBeGreaterThan(SERVER_LIMIT);

    const rec = readMapiRecord(cut); // no maxBytes: the default
    expect(rec.truncated).toBe(false);
    expect(rec.undecoded).toBe(0);
    expect(rec.valueBudgetHit).toBe(false);
    expect(rec.frames).toHaveLength(frames + 3);
    expect(rec.frames.slice(-3).map((f) => f.name)).toEqual(['record.overflow', 'record.overflow', 'record.end']);
    expect(rec.frames.slice(-3).map((f) => f.value)).toEqual([
      { tick: 3429, seq: 3429, limit: SERVER_LIMIT, dropped_frames: 1, dropped_bytes: 27, final: 0 },
      { tick: 21966, seq: 21966, limit: SERVER_LIMIT, dropped_frames: 118338, dropped_bytes: 3195438, final: 1 },
      { tick: 21966, seq: 21966, reason: 1, frames: frames + 2 },
    ]);
    expect(rec.completeness).toMatchObject({ status: 'complete', endMarker: true, endReason: 1, lastTick: 21966 });
    expect(rec.completeness.notes).toEqual([
      'the size limit dropped 1 frames (record.overflow)',
      'the size limit dropped 118338 frames (record.overflow)',
    ]);
    // The incremental reader has the same default.
    const stream = new MapiStreamReader();
    let streamed = 0;
    for (let at = 0; at < cut.length; at += 4 * 1024 * 1024) streamed += stream.push(cut.subarray(at, Math.min(cut.length, at + 4 * 1024 * 1024))).length;
    expect(streamed).toBe(frames + 3);

    // The default is the server's limit plus its kRecordReserveSlack (64 KiB), the most a cut record can be. Over
    // it the file is still refused before it is read; exactly at it the size is not the reason.
    expect(DEFAULT_MAX_BYTES).toBe(SERVER_LIMIT + 64 * 1024);
    expect(DEFAULT_MAX_BYTES).toBe(67174400);
    expect(code(() => readMapiRecord(Buffer.alloc(DEFAULT_MAX_BYTES + 1)))).toBe('oversize');
    expect(code(() => readMapiRecord(Buffer.alloc(DEFAULT_MAX_BYTES)))).toBe('magic');
    expect(code(() => readMapiRecord(cut, { maxBytes: SERVER_LIMIT }))).toBe('oversize'); // the old default, as the finding saw it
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
      expect(rec.completeness.status).toBe('unknown'); // a pre-0.8 file: the cut is a note, the status stays unknown
      expect(rec.completeness.notes[0]).toBe('the file ends inside a frame');
      expect(rec.frames).toHaveLength(700);
      expect(normalizeMapiRecord(rec).frames).toEqual(normalizeMapiRecord(whole).frames.slice(0, 700));
    }
    // A pre-0.8 file cut exactly on a frame boundary is not detectable as a cut: it has no end row.
    const atBoundary = readMapiRecord(bytes.subarray(0, f.offset - 6));
    expect(atBoundary.truncated).toBe(false);
    expect(atBoundary.completeness.endMarker).toBe(false);
    expect(atBoundary.completeness.status).toBe('unknown');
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
    expect(rec.frames[rec.frames.length - 2]).toMatchObject({ name: 'record.deep', decoded: false });
    expect(rec.undecoded).toBe(1);
  });

  it('a file asking for more values than its size allows hits the value budget', () => {
    // 65535 zero-field structs per 2 bytes, twice: far past 8 values per byte + 4096.
    const bomb = frame(0x0e02, new RecBytes().u32(1).u16(0xffff).bytes());
    const rec = readMapiRecord(buildRecord({ extra: [bomb, bomb] }));
    expect(rec.valueBudgetHit).toBe(true);
    // The budget is shared by the file: once spent, the closing record.end does not decode either, so the file
    // cannot read complete.
    expect(rec.undecoded).toBe(3);
    expect(rec.completeness).toMatchObject({ status: 'partial', reasons: ['the last frame is a record.end that does not decode'] });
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

describe('completeness: the API 0.8 record.end rule (FOR-PUG.md section 6)', () => {
  const status = (b: Uint8Array) => readMapiRecord(b).completeness;

  it('complete: the schema lists record.end, the last frame is a whole record.end, its count is right', () => {
    for (const [reason, name] of [[1, 'map_end'], [2, 'shutdown'], [3, 'record_stop']] as const) {
      const c = status(buildRecord({ end: reason }));
      expect(c).toMatchObject({ status: 'complete', reasons: [], endMarker: true, endReason: reason, endReasonName: name });
    }
    // The smallest whole file: schema, header, record.end counting those two.
    const whole = buildRecord({ halves: 0 });
    expect(readMapiRecord(whole).frames.map((f) => f.name)).toEqual(['record.schema', 'record.header', 'record.end']);
    expect(status(whole).status).toBe('complete');
  });

  it('a round left open or frames dropped at the size limit do not decide it: they are notes', () => {
    const overflow = frame(0x0c18, new RecBytes().u32(950).u32(9).u32(4096).u32(12).u32(999).u8(1).bytes());
    const c = status(buildRecord({ halves: 1, extra: [roundStart(5000, 1), overflow] })); // half 2 started, never ended
    expect(c.status).toBe('complete');
    expect(c.notes).toEqual(['the size limit dropped 12 frames (record.overflow)', 'round started at tick 5000 has no record.round_end']);
  });

  it('partial: cut between frames (no record.end frame)', () => {
    const c = status(buildRecord({ end: false }));
    expect(c).toMatchObject({ status: 'partial', endReason: -1, endReasonName: '', lastTick: 1900 });
    expect(c.reasons).toEqual(['no record.end frame: the record was still being written, or the server died while writing it']);
    // Every boundary of a whole file but its end reads partial; no prefix is ever complete.
    const whole = buildRecord();
    const rec = readMapiRecord(whole);
    for (const f of rec.frames.slice(2)) expect(status(whole.subarray(0, f.offset - 6)).status, `cut before frame ${f.index}`).toBe('partial');
  });

  it('partial: cut inside a frame, the end frame included', () => {
    const whole = buildRecord();
    for (const drop of [1, 5, 12, 18, 20, 40]) {
      const rec = readMapiRecord(whole.subarray(0, whole.length - drop));
      expect(rec.truncated, `drop ${drop}`).toBe(true);
      expect(rec.completeness.status, `drop ${drop}`).toBe('partial');
      expect(rec.completeness.reasons[0]).toBe('the file ends inside a frame');
      expect(mapiRecordState(rec)).toMatch(/^partial, \d+ frames, last tick \d+ \(the last frame is cut\)$/);
    }
  });

  it('partial: anything after record.end, a whole frame or loose bytes', () => {
    const whole = buildRecord();
    const frameAfter = status(Buffer.concat([whole, roundEnd(10000)]));
    expect(frameAfter).toMatchObject({ status: 'partial', reasons: ['1 frame(s) follow record.end (frame 6); it must be the last frame'] });
    const unknownAfter = status(Buffer.concat([whole, frame(0x9999, Buffer.from([1]))]));
    expect(unknownAfter.status).toBe('partial');
    // The rule looks only at the last frame: a second record.end that counts the 7 frames before it reads complete,
    // in the C++ and Python readers too (the parity test holds this case).
    expect(status(Buffer.concat([whole, endFrame(10001, 7)])).status).toBe('complete');
    const bytesAfter = readMapiRecord(Buffer.concat([whole, Buffer.from([1, 2, 3])]));
    expect(bytesAfter.truncated).toBe(true);
    expect(bytesAfter.completeness).toMatchObject({ status: 'partial', reasons: ['the file ends inside a frame'] });
  });

  it('partial: a wrong count, or an end frame without one', () => {
    const body = buildRecord({ end: false });
    const n = countFrames(body.subarray(12));
    expect(n).toBe(6);
    for (const wrong of [0, n - 1, n + 1, 0xffffffff]) {
      const c = status(Buffer.concat([body, endFrame(9999, wrong)]));
      expect(c, `count ${wrong}`).toMatchObject({ status: 'partial', endReason: -1, reasons: [`record.end counts ${wrong} frames before it, the file has ${n}`] });
    }
    const short = frame(0x0c27, new RecBytes().u32(9999).u32(1).u8(1).bytes()); // an end frame cut short of its count
    expect(status(Buffer.concat([body, short]))).toMatchObject({ status: 'partial', reasons: [`record.end counts no frames before it, the file has ${n}`] });
    const noDecode = frame(0x0c27, Buffer.from([1, 2])); // a record.end too short for its first field
    expect(status(Buffer.concat([body, noDecode])).reasons).toEqual(['the last frame is a record.end that does not decode']);
  });

  it('unknown: a file whose schema does not list record.end, whatever else it holds', () => {
    const old = readMapiRecord(buildRecord({ api: '0.7' }));
    expect(old.header?.apiVersion).toBe('0.7');
    expect(old.completeness).toMatchObject({ status: 'unknown', endMarker: false, endReason: -1, lastTick: 1900, notes: [] });
    expect(mapiRecordState(old)).toBe('unknown (written before record.end, 0.8), 6 frames');
    // A frame with record.end's id in such a file is an unknown id: it proves nothing.
    const fake = readMapiRecord(Buffer.concat([buildRecord({ api: '0.7' }), endFrame(9999, 6)]));
    expect(fake.completeness.status).toBe('unknown');
    expect(fake.frames[fake.frames.length - 1]).toMatchObject({ name: '', decoded: false });
  });
});

describe('the rec1 fixtures (l4d-source tests/fixtures/rec1, API 0.8 and one 0.7 file)', () => {
  it('reads each file as the C++ reader judges it (expect.txt, word for word)', () => {
    const want = rec1('expect.txt').toString('utf8').trim().split('\n');
    expect(want).toHaveLength(5);
    for (const line of want) {
      const name = line.slice(0, line.indexOf(': '));
      const rec = readMapiRecord(rec1(name));
      expect(`${name}: ${mapiRecordState(rec)}, end reason ${rec.completeness.endReason}, undecoded ${rec.undecoded}`).toBe(line);
    }
  });

  it('gives the reason for each partial file', () => {
    expect(readMapiRecord(rec1('complete-vh.mapirec')).completeness).toEqual({
      status: 'complete', reasons: [], endMarker: true, endReason: 1, endReasonName: 'map_end', lastTick: 3931,
      notes: ['round started at tick 30 has no record.round_end'], // the map changed mid-round: still a whole file
    });
    const none = ['no record.end frame: the record was still being written, or the server died while writing it'];
    expect(readMapiRecord(rec1('cut-between.mapirec')).completeness.reasons).toEqual(none);
    expect(readMapiRecord(rec1('cut-midframe.mapirec')).completeness.reasons).toEqual(['the file ends inside a frame', ...none]);
    const crash = readMapiRecord(rec1('crash-vb.mapirec.part'));
    expect(crash.truncated).toBe(false); // the kill landed between two writes
    expect(crash.completeness.reasons).toEqual(none);
  });

  it('decodes the 0.8 header identity: build commit, match id, attempt, map ordinal', () => {
    const h = readMapiRecord(rec1('complete-vh.mapirec')).header!;
    expect(h).toMatchObject({
      apiVersion: '0.8', buildId: 'l4dsrc server.so standalone a9a46fc2dea1de7fcc705d302e6e0769a4675676',
      map: 'l4d_vs_hospital01_apartment', matchId: 'rec1-b77', attempt: 1, mapOrdinal: 1,
    });
    const old = readMapiRecord(rec1('old-0.7-729671081.mapirec')).header!;
    expect(old.apiVersion).toBe('0.7');
    expect(old.matchId).toBe('');
    expect('attempt' in old).toBe(false); // absent, never a made-up default
    expect('mapOrdinal' in old).toBe(false);
  });

  it('decodes record.player_identity: handles to people, SteamID64 past the safe integer range', () => {
    const rec = readMapiRecord(rec1('complete-vh.mapirec'));
    const ids = playerIdentities(rec);
    expect(ids).toHaveLength(24);
    expect(ids[0]).toEqual({ index: 6, tick: 30, seq: 3, player: 12935169, steamId64: '0', bot: true, team: 0, character: 255, cause: 2, causeName: 'connect', name: '' });
    const mal = ids.filter((i) => !i.bot);
    expect(new Set(mal.map((i) => i.steamId64))).toEqual(new Set(['76561197960265728']));
    expect(mal.map((i) => [i.tick, i.team, i.causeName])).toEqual([
      [189, 0, 'connect'], [225, 1, 'team_change'], [225, 2, 'team_change'], [303, 3, 'team_change'], [2823, 1, 'team_change'], [2823, 2, 'team_change'],
    ]);
    // The raw value is a bigint; the normal form prints it as a decimal string, as the Python reader's JSON does.
    expect(framesNamed(rec, 'record.player_identity')[16].value!.steamid64).toBe(76561197960265728n);
    // In force at a tick: the latest frame per handle at or before it.
    expect(identitiesAt(rec, 300).get(115793925)).toMatchObject({ team: 2, character: 0, name: 'Mal' });
    expect(identitiesAt(rec, 303).get(115793925)).toMatchObject({ team: 3, character: 255 });
    expect(identitiesAt(rec, 29).size).toBe(0);
    expect(playerIdentities(readMapiRecord(rec1('old-0.7-729671081.mapirec')))).toEqual([]);
  });

  it('decodes record.match_identity and record.round_start.survivor_slot', () => {
    const rec = readMapiRecord(rec1('complete-vh.mapirec'));
    expect(framesNamed(rec, 'record.match_identity').map((f) => f.value)).toEqual([{ tick: 232, seq: 38, match_id: 'rec1-b77', attempt: 1, map_ordinal: 1 }]);
    expect(roundStarts(rec)).toEqual([{ index: 3, tick: 30, half: 0, round: 1, survivorSlot: 0 }]);
    const old = roundStarts(readMapiRecord(rec1('old-0.7-729671081.mapirec')));
    expect(old.length).toBeGreaterThan(0);
    expect(old.every((r) => !('survivorSlot' in r))).toBe(true);
    expect(framesNamed(rec, 'record.end')[0].value).toEqual({ tick: 3931, seq: 82, reason: 1, frames: 139 });
  });

  it('the synthetic 0.8 rows decode through the same schema-driven path', () => {
    const rec = readMapiRecord(buildRecord({
      header: { matchId: 'b-42', attempt: 3, mapOrdinal: 2 },
      extra: [
        playerIdentity(40, { player: 7, steamId64: 76561198000000001n, team: 2, character: 1, cause: 1, name: 'a' }),
        playerIdentity(50, { player: 8, bot: true, team: 3, cause: 5 }),
        playerIdentity(60, { player: 7, steamId64: 0xffff_ffff_ffff_ffffn, team: 0, cause: 9 }),
        matchIdentity(70, 'b-43', 1, 0),
        roundStart(5000, 1, -1),
      ],
    }));
    expect(rec.undecoded).toBe(0);
    expect(rec.header).toMatchObject({ matchId: 'b-42', attempt: 3, mapOrdinal: 2 });
    expect(playerIdentities(rec).map((i) => [i.player, i.steamId64, i.bot, i.causeName])).toEqual([
      [7, '76561198000000001', false, 'record_start'], [8, '0', true, 'seen'], [7, '18446744073709551615', false, '?'],
    ]);
    expect(roundStarts(rec).map((r) => r.survivorSlot)).toEqual([0, 1, -1]);
    expect(rec.completeness.status).toBe('complete');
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
