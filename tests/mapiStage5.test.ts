import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { HANDLE_NONE, MapiStreamReader, parseMapiSchema, readMapiRecord } from '../src/mapiRecord.js';
import {
  CAR_ALARM_REASON, PIN_END_REASON, PIN_KIND, SKILL_WEAPON, STAGE5_ENUMS, STAGE5_ENUM_FIELDS, STAGE5_ID_RANGE, STAGE5_ROWS,
  STAGE5_SCALAR_BYTES, STAGE5_SKILL_NAMES, STATS_CAUSE, USERCMD_FLAG, checkStage5Schema, decodeStage5Payload,
  encodeStage5Frame, encodeStage5Payload, isStage5Id, stage5EnumName, stage5Frames, stage5RowById, stage5RowByName,
  stage5SchemaLines, usercmdFlagNames, type Stage5Name, type Stage5Scalar,
} from '../src/mapiStage5.js';
import { STAGE5_TEST_SCHEMA, buildStage5Record, s5 } from './helpers/mapiStage5Build.js';

/**
 * The Stage 5 decoder against its wire authority, three ways:
 *  1. the pinned tables against a byte for byte copy of l4d-source
 *     api/record_stage5.toml (and that copy against the checkout, when there);
 *  2. the decoder against two files written by the game's own generated C++
 *     writer (tests/fixtures/mapiRecord/stage5/gen_stage5.cpp), every row
 *     twice: hashed values and the extremes of every type;
 *  3. the writer itself, compiled from the checkout when it and g++ are
 *     there, against the committed files.
 */

const DIR = join(__dirname, 'fixtures/mapiRecord/stage5');
const SOURCE = process.env.MAPI_STAGE5_SOURCE_DIR ?? '/home/volence/l4d/source-mapi-s5-stats';
const TOML = readFileSync(join(DIR, 'record_stage5.toml'), 'utf8');
const ALL = readFileSync(join(DIR, 'stage5-all.mapirec'));
const OVERFLOW = readFileSync(join(DIR, 'stage5-overflow.mapirec'));
const haveSource = existsSync(join(SOURCE, 'api/record_stage5.toml'));
const haveGen = existsSync(join(SOURCE, 'src/mapi/gen/mapi_records.hpp')) && existsSync(join(SOURCE, 'src/mapi/gen/mapi_tables.cpp'));
const haveGxx = (() => { try { execFileSync('g++', ['--version'], { stdio: 'ignore' }); return true; } catch { return false; } })();

// ---- a reader of exactly this IDL file's shape

interface TomlRow { name: string; id: number; since: string; fields: string[] }
interface TomlEnum { name: string; id: number; since: string; values: { name: string; value: number; text: string }[] }

function parseIdl(text: string): { rows: TomlRow[]; enums: TomlEnum[]; idRange: [number, number] } {
  const parts = text.split(/^\[\[(enum|record)\]\]\s*$/m);
  const rows: TomlRow[] = [];
  const enums: TomlEnum[] = [];
  const one = (body: string, re: RegExp) => { const m = re.exec(body); if (!m) throw new Error(`IDL block without ${re}`); return m[1]; };
  for (let i = 1; i < parts.length; i += 2) {
    const kind = parts[i], body = parts[i + 1];
    const name = one(body, /^name\s*=\s*"([^"]+)"/m);
    const id = Number.parseInt(one(body, /^id\s*=\s*(0x[0-9A-Fa-f]+)/m), 16);
    const since = one(body, /^since\s*=\s*"([^"]+)"/m);
    if (kind === 'record') {
      const fields = [...one(body, /^fields\s*=\s*\[([\s\S]*?)\]/m).matchAll(/"([^"]+)"/g)].map((m) => m[1]);
      rows.push({ name, id, since, fields });
    } else {
      const values = [...body.slice(body.search(/^values\s*=/m)).matchAll(/\{\s*name\s*=\s*"([^"]+)",\s*value\s*=\s*(\d+),\s*text\s*=\s*"([^"]*)"/g)]
        .map((m) => ({ name: m[1], value: Number(m[2]), text: m[3] }));
      enums.push({ name, id, since, values });
    }
  }
  const r = /^id_range\s*=\s*\[(0x[0-9A-Fa-f]+),\s*(0x[0-9A-Fa-f]+)\]/m.exec(text)!;
  return { rows, enums, idRange: [Number.parseInt(r[1], 16), Number.parseInt(r[2], 16)] };
}

const IDL = parseIdl(TOML);

// ---- the values gen_stage5.cpp writes

function fnv(s: string): number {
  let h = 0x811c9dc5;
  for (const c of Buffer.from(s, 'latin1')) { h ^= c; h = Math.imul(h, 16777619) >>> 0; }
  return h >>> 0;
}
function hashed(row: string, field: string, type: Stage5Scalar): number {
  const h = fnv(`${row}.${field}`);
  switch (type) {
    case 'u8': return h & 0xff;
    case 'u16': return h & 0xffff;
    case 'i32': return h | 0;
    case 'f32': return ((h % 200001) - 100000) / 8;
    default: return h;
  }
}
const EXTREME: Record<Stage5Scalar, number> = { u8: 0xff, u16: 0xffff, u32: 0xffffffff, handle: 0xffffffff, i32: -0x80000000, f32: -3.4028234663852886e38 };

describe('the pinned Stage 5 tables against api/record_stage5.toml', () => {
  it('has the 23 rows 0x2B01 to 0x2C20, field for field, in the IDL order', () => {
    expect(IDL.rows).toHaveLength(23);
    expect(STAGE5_ROWS.map((r) => ({ name: r.name, id: r.id, fields: r.fields.map(([n, t]) => `${n}:${t}`) })))
      .toEqual(IDL.rows.map((r) => ({ name: r.name, id: r.id, fields: r.fields })));
    expect(IDL.rows.every((r) => r.since === '1.1')).toBe(true);
    expect(STAGE5_ROWS[0].id).toBe(0x2b01);
    expect(STAGE5_ROWS[22].id).toBe(0x2c20);
    expect(STAGE5_ROWS.map((r) => r.id)).toEqual([
      ...Array.from({ length: 18 }, (_, i) => 0x2b01 + i), 0x2c01, 0x2c02, 0x2c10, 0x2c11, 0x2c20,
    ]);
    expect(STAGE5_SKILL_NAMES).toHaveLength(18);
    expect([...STAGE5_ID_RANGE]).toEqual(IDL.idRange);
  });

  it('every row begins tick:u32 seq:u32 and holds fixed width scalars only', () => {
    for (const r of STAGE5_ROWS) {
      expect(r.fields.slice(0, 2), r.name).toEqual([['tick', 'u32'], ['seq', 'u32']]);
      for (const [, t] of r.fields) expect(Object.keys(STAGE5_SCALAR_BYTES), r.name).toContain(t);
      expect(r.bytes, r.name).toBe(r.fields.reduce((n, [, t]) => n + STAGE5_SCALAR_BYTES[t], 0));
      expect(new Set(r.fields.map(([n]) => n)).size, `${r.name}: a field name twice`).toBe(r.fields.length);
      expect(stage5RowById(r.id)).toBe(r);
      expect(stage5RowByName(r.name)).toBe(r);
    }
    expect(stage5RowByName('record.player_round_stats')!.fields).toHaveLength(40);
    expect(stage5RowByName('record.usercmd_window')!.bytes).toBe(74);
    expect(stage5RowByName('record.player_round_stats')!.bytes).toBe(103);
    expect(isStage5Id(0x2c20)).toBe(true);
    expect(isStage5Id(0x2c21)).toBe(false);
    expect(isStage5Id(0x0d02)).toBe(false);
  });

  it('has the six enums with every value, name and text', () => {
    expect(IDL.enums).toHaveLength(6);
    expect(STAGE5_ENUMS.map((e) => ({ name: e.name, id: e.id, values: e.values.map((v) => ({ name: v.name, value: v.value, text: v.text })) })))
      .toEqual(IDL.enums.map((e) => ({ name: e.name, id: e.id, values: e.values })));
    expect(IDL.enums.every((e) => e.since === '1.1')).toBe(true);
    expect(STAGE5_ENUMS.map((e) => [e.name, e.values.length])).toEqual([
      ['record.skill_weapon', 6], ['record.car_alarm_reason', 5], ['record.pin_kind', 4], ['record.pin_end_reason', 10],
      ['record.stats_cause', 4], ['record.usercmd_window_flag', 8],
    ]);
  });

  it('names every value of the six enums, and the constants agree with them', () => {
    for (const e of STAGE5_ENUMS) for (const v of e.values) expect(stage5EnumName(e.name, v.value), `${e.name} ${v.value}`).toBe(v.name);
    const consts = {
      'record.skill_weapon': SKILL_WEAPON, 'record.car_alarm_reason': CAR_ALARM_REASON, 'record.pin_kind': PIN_KIND,
      'record.pin_end_reason': PIN_END_REASON, 'record.stats_cause': STATS_CAUSE, 'record.usercmd_window_flag': USERCMD_FLAG,
    } as const;
    for (const e of STAGE5_ENUMS) {
      expect(Object.entries(consts[e.name]).sort(), e.name).toEqual(e.values.map((v) => [v.name, v.value]).sort());
    }
    expect(stage5EnumName('record.pin_kind', 0)).toBe('?');
    expect(stage5EnumName('record.pin_end_reason', 10)).toBe('?');
    expect(stage5EnumName('record.stats_cause', 255)).toBe('?');
  });

  it('every enum field names a real field of a real row and one of the six enums', () => {
    for (const [key, en] of Object.entries(STAGE5_ENUM_FIELDS)) {
      const dot = key.lastIndexOf('.');
      const row = stage5RowByName(key.slice(0, dot));
      expect(row, key).toBeDefined();
      expect(row!.fields.map(([n]) => n), key).toContain(key.slice(dot + 1));
      expect(STAGE5_ENUMS.map((e) => e.name)).toContain(en);
    }
  });

  it('reads the usercmd window flags as bits', () => {
    expect(usercmdFlagNames(0)).toEqual([]);
    expect(usercmdFlagNames(1 | 4 | 128)).toEqual(['sequence_jump', 'stall', 'rebased']);
    expect(usercmdFlagNames(0xff)).toEqual(['sequence_jump', 'burst', 'stall', 'tick_window', 'angle_snap', 'pitch_range', 'over_budget', 'rebased']);
    expect(usercmdFlagNames(0x100 | 2)).toEqual(['burst', 'bit_0x100']);
    expect(usercmdFlagNames(0x80000000)).toEqual(['bit_0x80000000']);
  });

  it.skipIf(!haveSource)('the committed IDL copy is the checkout\'s file, byte for byte', () => {
    expect(readFileSync(join(SOURCE, 'api/record_stage5.toml')).equals(readFileSync(join(DIR, 'record_stage5.toml')))).toBe(true);
  });
});

describe('bytes written by the game\'s generated C++ writer (stage5-all.mapirec)', () => {
  const rec = readMapiRecord(ALL);
  const view = stage5Frames(rec);

  it('reads complete, with the real 1.1 schema listing every pinned row and enum value as pinned', () => {
    expect(rec.completeness.status).toBe('complete');
    expect(rec.completeness.endReasonName).toBe('map_end');
    expect(rec.undecoded).toBe(0);
    expect(rec.header?.apiVersion).toBe('1.1');
    expect(rec.header?.tickInterval).toBe(0.0078125);
    expect(view.schema.present).toBe(true);
    expect(view.schema.ok).toBe(true);
    expect(view.schema.notes).toEqual([]);
    expect(Object.values(view.schema.rows).every((s) => s === 'same')).toBe(true);
    expect(view.problems).toEqual([]);
    const lines = new Set(rec.schemaText.split('\n'));
    for (const line of stage5SchemaLines()) expect(lines.has(line), line).toBe(true);
  });

  it('decodes all 23 rows twice: the hashed values, then the extremes of every type', () => {
    expect(view.frames).toHaveLength(46);
    expect(view.frames.map((f) => f.name)).toEqual([...STAGE5_ROWS.map((r) => r.name), ...STAGE5_ROWS.map((r) => r.name)]);
    STAGE5_ROWS.forEach((row, k) => {
      const a = view.frames[k].v as Record<string, number>;
      const b = view.frames[23 + k].v as Record<string, number>;
      for (const [field, type] of row.fields) {
        if (field === 'tick') { expect(a.tick).toBe(1000 + k); expect(b.tick).toBe(2000 + k); continue; }
        if (field === 'seq') { expect(a.seq).toBe(k); expect(b.seq).toBe(100 + k); continue; }
        expect(a[field], `${row.name}.${field} (${type}), hashed`).toBe(hashed(row.name, field, type));
        expect(b[field], `${row.name}.${field} (${type}), extreme`).toBe(EXTREME[type]);
      }
      expect(Object.keys(a)).toEqual(row.fields.map(([n]) => n));
    });
  });

  it('the pinned decoder reads each payload to the same values, and the encoder writes the same bytes back', () => {
    for (const f of view.frames) {
      const raw = rec.frames[f.index];
      const payload = ALL.subarray(raw.offset, raw.offset + raw.length);
      expect(raw.length, f.name).toBe(stage5RowById(f.id)!.bytes);
      const d = decodeStage5Payload(f.id, payload, f.index);
      expect(d.ok, f.name).toBe(true);
      if (!d.ok) continue;
      expect(d.extraBytes).toBe(0);
      expect(d.frame).toEqual(f);
      const back = encodeStage5Payload(f.name, f.v as never);
      expect(back.equals(payload), `${f.name}: encode(decode(bytes)) differs from the writer's bytes`).toBe(true);
      // and the whole frame, head included
      expect(encodeStage5Frame(f.name, f.v as never).equals(ALL.subarray(raw.offset - 6, raw.offset + raw.length))).toBe(true);
    }
  });

  it('negative i32, the none handle and the largest values keep their meaning', () => {
    const clear = view.frames.filter((f) => f.name === 'record.skill_special_clear')[1];
    if (clear.name !== 'record.skill_special_clear') throw new Error('unreachable');
    expect(clear.v.since_pin_ticks).toBe(-2147483648);
    expect(clear.v.clearer).toBe(HANDLE_NONE);
    const win = view.frames.filter((f) => f.name === 'record.usercmd_window')[1];
    if (win.name !== 'record.usercmd_window') throw new Error('unreachable');
    expect(win.v.tickcount_off_min).toBe(-2147483648);
    expect(win.v.window_ticks).toBe(65535);
    expect(win.v.flags).toBe(0xffffffff);
    expect(usercmdFlagNames(win.v.flags)).toHaveLength(32);
    expect(Object.is(win.v.loss, Math.fround(-3.4028234663852886e38))).toBe(true);
  });

  it('the incremental reader decodes the same frames from any chunking', () => {
    for (const step of [1, 7, 4096, ALL.length]) {
      const r = new MapiStreamReader();
      const got = [];
      for (let at = 0; at < ALL.length; at += step) got.push(...r.push(ALL.subarray(at, Math.min(ALL.length, at + step))));
      expect(got, `chunks of ${step}`).toEqual(rec.frames);
      expect(r.pendingBytes).toBe(0);
      expect(r.received).toBe(ALL.length);
      expect(r.header).toEqual(rec.header);
      if (step === 1) break; // one byte at a time over 82 KB is proof enough once
    }
    const r = new MapiStreamReader();
    const frames = [];
    for (let at = 0; at < ALL.length; at += 997) frames.push(...r.push(ALL.subarray(at, Math.min(ALL.length, at + 997))));
    expect(frames).toEqual(rec.frames);
  });

  it.skipIf(!haveGen || !haveGxx)('gen_stage5.cpp, compiled against the checkout, writes the committed files again', () => {
    const work = mkdtempSync(join(tmpdir(), 'mapi-stage5-gen-'));
    try {
      const src = readFileSync(join(SOURCE, 'src/mapi/gen/mapi_tables.cpp'), 'utf8');
      const from = src.indexOf('const char kRecordSchema[] = ');
      const lit = src.slice(from, src.indexOf(';\n', from));
      const text = [...lit.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => JSON.parse(`"${m[1]}"`) as string).join('');
      expect(text).toBe(rec.schemaText);
      writeFileSync(join(work, 'schema.txt'), text);
      execFileSync('g++', ['-std=c++17', '-O1', `-I${SOURCE}/src/mapi`, `-I${SOURCE}/src/mapi/gen`, join(DIR, 'gen_stage5.cpp'), '-o', join(work, 'gen')], { stdio: 'pipe' });
      execFileSync(join(work, 'gen'), [join(work, 'schema.txt'), join(work, 'all'), join(work, 'overflow')]);
      expect(readFileSync(join(work, 'all')).equals(ALL)).toBe(true);
      expect(readFileSync(join(work, 'overflow')).equals(OVERFLOW)).toBe(true);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  }, 120_000);
});

describe('one payload by the pinned layout', () => {
  const v = { tick: 77, seq: 5, shooter: 0x00100001, hunter: 0x00100002, weapon: 1, shots: 2, damage: 250, team: 0, headshot: 1, lagcomp: 0 };

  it('lays record.skill_skeet down little-endian, in field order', () => {
    const b = encodeStage5Payload('record.skill_skeet', v);
    expect(b.toString('hex')).toBe('4d000000' + '05000000' + '01001000' + '02001000' + '01' + '0200' + 'fa00' + '00' + '01' + '00');
    const d = decodeStage5Payload(0x2b01, b);
    expect(d).toEqual({ ok: true, extraBytes: 0, frame: { id: 0x2b01, name: 'record.skill_skeet', index: -1, v } });
    expect(encodeStage5Frame('record.skill_skeet', v).subarray(0, 6).toString('hex')).toBe('012b' + '18000000');
  });

  it('skips bytes a newer writer appended and refuses a short or unknown payload', () => {
    const b = encodeStage5Payload('record.skill_skeet', v);
    const longer = decodeStage5Payload(0x2b01, Buffer.concat([b, Buffer.from([9, 9, 9])]));
    expect(longer.ok && longer.extraBytes).toBe(3);
    expect(longer.ok && longer.frame.v).toEqual(v);
    for (let n = 0; n < b.length; n++) {
      const short = decodeStage5Payload(0x2b01, b.subarray(0, n));
      expect(short.ok, `${n} bytes`).toBe(false);
      if (!short.ok) expect(short.error).toBe('short');
    }
    const unknown = decodeStage5Payload(0x2b13, b);
    expect(unknown.ok).toBe(false);
    if (!unknown.ok) expect(unknown.error).toBe('unknown_id');
    // a payload that sits in a larger buffer at an offset
    const padded = Buffer.concat([Buffer.alloc(3, 0xee), b, Buffer.alloc(2, 0xee)]);
    expect(decodeStage5Payload(0x2b01, padded.subarray(3, 3 + b.length))).toEqual(decodeStage5Payload(0x2b01, b));
  });

  it('the encoder refuses what does not fit its type', () => {
    expect(() => encodeStage5Payload('record.skill_skeet', { ...v, weapon: 256 })).toThrow(RangeError);
    expect(() => encodeStage5Payload('record.skill_skeet', { ...v, shots: -1 })).toThrow(RangeError);
    expect(() => encodeStage5Payload('record.skill_skeet', { ...v, damage: 1.5 })).toThrow(RangeError);
    expect(() => encodeStage5Payload('record.skill_skeet', { ...v, shooter: 2 ** 32 })).toThrow(RangeError);
    const { lagcomp: _gone, ...missing } = v;
    expect(() => encodeStage5Payload('record.skill_skeet', missing as never)).toThrow(/lagcomp: missing/);
    expect(() => encodeStage5Payload('record.nothing' as Stage5Name, v as never)).toThrow(RangeError);
    expect(() => encodeStage5Payload('record.skill_special_clear', {
      tick: 1, seq: 1, clearer: 1, pinner: 2, victim: 3, pinner_class: 1, since_pin_ticks: -2147483649, since_grab_ticks: 0, shove: 0, instant: 0,
    })).toThrow(RangeError);
  });

  it('round-trips every row through the synthetic schema too', () => {
    const frames = STAGE5_ROWS.map((r, k) => {
      const vals: Record<string, number> = {};
      for (const [f, t] of r.fields) vals[f] = hashed(r.name, f, t);
      vals.tick = 500 + k;
      return encodeStage5Frame(r.name, vals as never);
    });
    const rec = readMapiRecord(buildStage5Record({ frames }));
    const view = stage5Frames(rec);
    expect(view.problems).toEqual([]);
    expect(view.schema.ok).toBe(true);
    expect(view.frames).toHaveLength(23);
    view.frames.forEach((f, k) => {
      for (const [field, type] of STAGE5_ROWS[k].fields) {
        if (field !== 'tick') expect((f.v as Record<string, number>)[field], `${f.name}.${field}`).toBe(hashed(f.name, field, type));
      }
    });
  });
});

describe('the file\'s schema against the pinned layout', () => {
  const lines = STAGE5_TEST_SCHEMA.split('\n');
  const swap = (from: string, to: string) => lines.map((l) => (l.includes(from) ? l.replace(from, to) : l)).join('\n');
  const skeet = s5('record.skill_skeet', 300, { shooter: 1, hunter: 2, weapon: 1 });

  it('a file from before API 1.1 has no stat stream', () => {
    const c = checkStage5Schema(parseMapiSchema('record 0x0C01 record.schema text:str'));
    expect(c.present).toBe(false);
    expect(c.ok).toBe(true);
    expect(Object.values(c.rows).every((s) => s === 'missing')).toBe(true);
    const view = stage5Frames(readMapiRecord(buildStage5Record({ frames: [], schema: lines.filter((l) => !/ 0x2[BC]/.test(l)).join('\n') })));
    expect(view.schema.present).toBe(false);
    expect(view.frames).toEqual([]);
  });

  it('an appended field is an extension: the row still reads, the new field is left alone', () => {
    const schema = swap('headshot:u8 lagcomp:u8', 'headshot:u8 lagcomp:u8 range:f32');
    const longer = Buffer.concat([skeet, Buffer.alloc(4)]);
    longer.writeUInt32LE(skeet.length - 6 + 4, 2);
    const rec = readMapiRecord(buildStage5Record({ frames: [longer, skeet], schema }));
    const view = stage5Frames(rec);
    expect(view.schema.ok).toBe(true);
    expect(view.schema.rows['record.skill_skeet']).toBe('extended');
    expect(view.schema.rows['record.skill_skeet_hurt']).toBe('extended'); // the same tail, the same edit
    expect(view.schema.notes.some((n) => n.includes('record.skill_skeet: the schema appends range:f32'))).toBe(true);
    // the long frame, and the short one an older writer of the same schema would have written
    expect(view.frames.map((f) => f.name)).toEqual(['record.skill_skeet', 'record.skill_skeet']);
    expect(Object.keys(view.frames[0].v)).not.toContain('range');
    expect(view.problems).toEqual([]);
  });

  it.each([
    ['a field renamed', 'weapon:u8 shots:u16 damage:u16 team:u8 headshot:u8', 'gun:u8 shots:u16 damage:u16 team:u8 headshot:u8'],
    ['a type changed', 'shooter:handle hunter:handle weapon:u8 shots:u16 damage:u16 team:u8 headshot', 'shooter:handle hunter:handle weapon:u16 shots:u16 damage:u16 team:u8 headshot'],
    ['two fields swapped', 'shooter:handle hunter:handle weapon:u8', 'hunter:handle shooter:handle weapon:u8'],
    ['a field dropped', ' headshot:u8 lagcomp:u8', ' lagcomp:u8'],
  ])('%s is a conflict: the row is not read', (_what, from, to) => {
    const rec = readMapiRecord(buildStage5Record({ frames: [skeet, s5('record.skill_deadstop', 301, { survivor: 1, hunter: 2 })], schema: swap(from, to) }));
    const view = stage5Frames(rec);
    expect(view.schema.ok).toBe(false);
    expect(view.schema.rows['record.skill_skeet']).toBe('conflict');
    expect(view.schema.rows['record.skill_deadstop']).toBe('same');
    expect(view.frames.map((f) => f.name)).toEqual(['record.skill_deadstop']);
    expect(view.problems).toHaveLength(1);
    expect(view.problems[0]).toMatch(/record\.skill_skeet.*contradicts the pinned layout/);
  });

  it('a row under another name or id, and an enum value renamed, are conflicts', () => {
    const renamed = checkStage5Schema(parseMapiSchema(swap('record 0x2B04 record.skill_deadstop', 'record 0x2B04 record.skill_stop')));
    expect(renamed.rows['record.skill_deadstop']).toBe('conflict');
    const moved = checkStage5Schema(parseMapiSchema(`${STAGE5_TEST_SCHEMA}\nrecord 0x2B77 record.skill_deadstop tick:u32 seq:u32 survivor:handle hunter:handle`));
    expect(moved.ok).toBe(false);
    expect(moved.notes.some((n) => n.includes('listed under id 0x2b77'))).toBe(true);
    const enumRenamed = checkStage5Schema(parseMapiSchema(swap('value record.pin_kind 1 pounce', 'value record.pin_kind 1 jump')));
    expect(enumRenamed.ok).toBe(false);
    expect(enumRenamed.notes).toContain('record.pin_kind 1: the schema names it jump, pinned pounce');
    const enumGrown = checkStage5Schema(parseMapiSchema(`${STAGE5_TEST_SCHEMA}\nvalue record.pin_kind 5 carry carried`));
    expect(enumGrown.ok).toBe(true);
    expect(enumGrown.notes.some((n) => n.includes('record.pin_kind 5: carry'))).toBe(true);
  });

  it('a frame cut inside a field does not decode and is reported, the next frame still reads', () => {
    const cut = Buffer.from(skeet.subarray(0, skeet.length - 4)); // ends inside damage:u16
    cut.writeUInt32LE(cut.length - 6, 2);
    const rec = readMapiRecord(buildStage5Record({ frames: [cut, s5('record.skill_deadstop', 301, { survivor: 1, hunter: 2 })] }));
    expect(rec.undecoded).toBe(1);
    const view = stage5Frames(rec);
    expect(view.frames.map((f) => f.name)).toEqual(['record.skill_deadstop']);
    expect(view.problems[0]).toMatch(/record\.skill_skeet.*did not decode/);
    // cut between two fields: an older writer's shorter frame, which no 1.1 writer makes
    const shortAtField = Buffer.from(skeet.subarray(0, skeet.length - 1));
    shortAtField.writeUInt32LE(shortAtField.length - 6, 2);
    const v2 = stage5Frames(readMapiRecord(buildStage5Record({ frames: [shortAtField] })));
    expect(v2.frames).toEqual([]);
    expect(v2.problems[0]).toMatch(/field lagcomp is absent/);
  });
});
