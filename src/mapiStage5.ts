import { type MapiFieldDef, type MapiFrame, type MapiRecord, type MapiSchema } from './mapiRecord.js';

/**
 * The Stage 5 built-in gameplay stat stream of a Mod API match record: the
 * 23 frames 0x2B01 to 0x2C20 and their six enums, API 1.1 (rulings 685 c1).
 *
 * Wire authority (read-only, outside this repo): l4d-source
 * `api/record_stage5.toml`. The tables below are that file's rows, field for
 * field; tests/mapiStage5.test.ts holds them against a byte for byte copy of
 * the IDL, against the checkout when it is there, and against bytes written
 * by the game's own generated C++ writer.
 *
 * Every Stage 5 field is a fixed width little-endian scalar: u8, u16, u32,
 * i32, f32 or handle (the 32-bit entity handle value, 0xFFFFFFFF for none).
 * No string, list or struct occurs, so a frame's size is known from its row.
 * Every frame begins `tick:u32 seq:u32`. Times are server ticks.
 *
 * Two ways in:
 *  - stage5Frames(record): the typed view of a file read by readMapiRecord
 *    (the schema-driven reader). The file's own schema decodes the bytes;
 *    this module names and types the result, and refuses a row whose schema
 *    line contradicts the pinned layout (checkStage5Schema) instead of
 *    reading numbers out of the wrong fields.
 *  - decodeStage5Payload / encodeStage5Payload: the pinned layout applied to
 *    one frame payload, with no schema. The exact inverse of each other.
 *
 * Pure: no database, no file system, no network.
 */

export type Stage5Scalar = 'u8' | 'u16' | 'u32' | 'i32' | 'f32' | 'handle';

/** Bytes of one scalar on the wire. */
export const STAGE5_SCALAR_BYTES: Readonly<Record<Stage5Scalar, number>> = { u8: 1, u16: 2, u32: 4, i32: 4, f32: 4, handle: 4 };

// ---------------------------------------------------------------------------
// The rows (api/record_stage5.toml, [[record]], in file order)
// ---------------------------------------------------------------------------

const HEAD = 'tick:u32 seq:u32';

/** name -> [id, fields]. The field text is the IDL's `fields` array joined by
 *  spaces, which is also how the record's schema frame lists a row. */
const ROWS = {
  'record.skill_skeet': [0x2b01, `${HEAD} shooter:handle hunter:handle weapon:u8 shots:u16 damage:u16 team:u8 headshot:u8 lagcomp:u8`],
  'record.skill_skeet_hurt': [0x2b02, `${HEAD} shooter:handle hunter:handle weapon:u8 shots:u16 damage:u16 team:u8 overkill:u8 headshot:u8 lagcomp:u8`],
  'record.skill_skeet_assist': [0x2b03, `${HEAD} hunter:handle helper:handle shooter:handle shots:u16 damage:u16`],
  'record.skill_deadstop': [0x2b04, `${HEAD} survivor:handle hunter:handle`],
  'record.skill_special_shoved': [0x2b05, `${HEAD} survivor:handle special:handle special_class:u8`],
  'record.skill_boomer_pop': [0x2b06, `${HEAD} survivor:handle boomer:handle shoves:u8 alive_ticks:u32`],
  'record.skill_boomer_pop_stop': [0x2b07, `${HEAD} survivor:handle boomer:handle already_hit:u8 vomit_ticks:u32`],
  'record.skill_witch_crown': [0x2b08, `${HEAD} survivor:handle witch:handle damage:u16`],
  'record.skill_witch_draw_crown': [0x2b09, `${HEAD} survivor:handle witch:handle final_damage:u16 chip:u16`],
  'record.skill_tongue_cut': [0x2b0a, `${HEAD} survivor:handle smoker:handle`],
  'record.skill_smoker_self_clear': [0x2b0b, `${HEAD} survivor:handle smoker:handle shove:u8 damage:u16`],
  'record.skill_special_clear': [0x2b0c, `${HEAD} clearer:handle pinner:handle victim:handle pinner_class:u8 since_pin_ticks:i32 since_grab_ticks:i32 shove:u8 instant:u8`],
  'record.skill_hunter_high_pounce': [0x2b0d, `${HEAD} hunter:handle survivor:handle damage:u16 calc_damage:f32 distance:f32 height:f32 high:u8`],
  'record.skill_rock_skeeted': [0x2b0e, `${HEAD} attacker:handle tank:handle melee:u8 fold:u8`],
  'record.skill_rock_eaten': [0x2b0f, `${HEAD} tank:handle survivor:handle`],
  'record.skill_vomit_landed': [0x2b10, `${HEAD} boomer:handle survivors:u8 start_tick:u32`],
  'record.skill_bhop_streak': [0x2b11, `${HEAD} survivor:handle streak:u16 top_speed:f32 start_tick:u32`],
  'record.skill_car_alarm': [0x2b12, `${HEAD} survivor:handle infected:handle reason:u8 car:handle`],
  'record.player_round_stats': [0x2c01, `${HEAD} player:handle slot:u8 team:u8 cause:u8 special_damage:u32 special_kills:u16 common_kills:u16 tank_damage:u32 witch_damage:u32 ff_damage:u32 ff_taken:u32 ff_incaps:u16 headshot_kills:u16 common_damage_taken:u32 special_damage_taken:u32 incaps:u16 deaths:u16 revives_given:u16 pounces_eaten:u16 dps_eaten:u16 boomed_by_vomit:u16 boomed_by_proxy:u16 skeets:u16 team_skeets:u16 skeet_assists:u16 deadstops:u16 boomer_pops:u16 clears:u16 pinned_ticks:u32 damage_as_infected:u32 pounces_landed:u16 dps_landed:u16 boom_attempts:u16 boom_successes:u16 skeeted:u16 deadstopped:u16 pin_ticks:u32 rocks_landed:u16`],
  'record.round_stats': [0x2c02, `${HEAD} cause:u8 players:u8 round_ticks:u32 special_kills:u16 common_kills:u16 special_damage:u32 tank_damage:u32 witch_damage:u32 ff_damage:u32 damage_as_infected:u32 incaps:u16 deaths:u16 pins:u16`],
  'record.pin_start': [0x2c10, `${HEAD} kind:u8 attacker:handle victim:handle attacker_class:u8`],
  'record.pin_end': [0x2c11, `${HEAD} kind:u8 attacker:handle victim:handle attacker_class:u8 reason:u8 by:handle start_tick:u32 length_ticks:u32 choke_ticks:u32`],
  'record.usercmd_window': [0x2c20, `${HEAD} player:handle window_ticks:u16 packets:u16 cmds:u16 cmds_over_budget:u16 max_burst:u16 longest_stall_ticks:u16 dropped:u16 fake_loss:u16 missed_cmdnums:u16 tickcount_off_min:i32 tickcount_off_max:i32 tickcount_repeats:u16 angle_delta_max:f32 angle_snaps:u16 pitch_out_of_range:u16 attack_presses:u16 jump_presses:u16 ping_ms:u16 loss:f32 choke:f32 lerp_ms:f32 jitter_ms:f32 flags:u32`],
} as const;

type SplitWords<S extends string, Acc extends string = never> = S extends `${infer H} ${infer R}` ? SplitWords<R, Acc | H> : Acc | S;
type FieldNameOf<S extends string> = S extends `${infer N}:${string}` ? N : never;

export type Stage5Name = keyof typeof ROWS;
/** The fields of one row by name. Every Stage 5 value is a number: integers
 *  as they are, f32 widened exactly, a handle as its unsigned 32-bit value. */
export type Stage5Fields<N extends Stage5Name> = { [K in FieldNameOf<SplitWords<(typeof ROWS)[N][1]>>]: number };

export interface Stage5Frame<N extends Stage5Name = Stage5Name> {
  id: number;
  name: N;
  /** Position of the frame in the file (0 = the schema frame); -1 for a payload decoded on its own. */
  index: number;
  v: Stage5Fields<N>;
}
/** A frame of any Stage 5 row, discriminated by `name`. */
export type Stage5AnyFrame = { [N in Stage5Name]: Stage5Frame<N> }[Stage5Name];

export interface Stage5Row {
  id: number;
  name: Stage5Name;
  fields: readonly (readonly [name: string, type: Stage5Scalar])[];
  /** Payload bytes of a frame with every pinned field. */
  bytes: number;
}

function parseFields(text: string): [string, Stage5Scalar][] {
  return text.split(' ').map((tok) => {
    const c = tok.indexOf(':');
    return [tok.slice(0, c), tok.slice(c + 1) as Stage5Scalar];
  });
}

/** The 23 rows in IDL order. */
export const STAGE5_ROWS: readonly Stage5Row[] = (Object.keys(ROWS) as Stage5Name[]).map((name) => {
  const fields = parseFields(ROWS[name][1]);
  return { id: ROWS[name][0], name, fields, bytes: fields.reduce((n, [, t]) => n + STAGE5_SCALAR_BYTES[t], 0) };
});

const ROW_BY_ID = new Map(STAGE5_ROWS.map((r) => [r.id, r]));
const ROW_BY_NAME = new Map<string, Stage5Row>(STAGE5_ROWS.map((r) => [r.name, r]));

export const stage5RowById = (id: number): Stage5Row | undefined => ROW_BY_ID.get(id);
export const stage5RowByName = (name: string): Stage5Row | undefined => ROW_BY_NAME.get(name);
export const isStage5Id = (id: number): boolean => ROW_BY_ID.has(id);
export const isStage5Name = (name: string): name is Stage5Name => ROW_BY_NAME.has(name);

/** The id range of the IDL file (`id_range`): skill frames 0x2B00 to 0x2BFF, summaries, pins and windows 0x2C00 to 0x2CFF. */
export const STAGE5_ID_RANGE = [0x2b00, 0x2cff] as const;
/** The 18 gameplay skill rows (0x2B01 to 0x2B12). */
export const STAGE5_SKILL_NAMES: readonly Stage5Name[] = STAGE5_ROWS.filter((r) => r.id >= 0x2b00 && r.id <= 0x2bff).map((r) => r.name);

// ---------------------------------------------------------------------------
// The enums (api/record_stage5.toml, [[enum]], in file order)
// ---------------------------------------------------------------------------

export interface Stage5EnumValue { name: string; value: number; text: string }
export interface Stage5Enum { name: Stage5EnumName; id: number; values: readonly Stage5EnumValue[] }

const val = (value: number, name: string, text: string): Stage5EnumValue => ({ name, value, text });

const ENUMS = {
  'record.skill_weapon': [0x2b90, [
    val(0, 'other', 'other gun'), val(1, 'shotgun', 'shotgun'), val(2, 'sniper', 'hunting rifle'),
    val(3, 'magnum', 'magnum'), val(4, 'melee', 'melee'), val(5, 'grenade_launcher', 'grenade launcher'),
  ]],
  'record.car_alarm_reason': [0x2b91, [
    val(0, 'unknown', 'unknown'), val(1, 'hit', 'shot or hit'), val(2, 'touched', 'touched'),
    val(3, 'explosion', 'explosion'), val(4, 'boomer', 'boomer blast'),
  ]],
  'record.pin_kind': [0x2c90, [
    val(1, 'pounce', 'hunter pounce'), val(2, 'tongue', 'smoker tongue'), val(3, 'incap', 'incapacitated'),
    val(4, 'ledge', 'hanging from a ledge'),
  ]],
  'record.pin_end_reason': [0x2c91, [
    val(0, 'other', 'other'), val(1, 'cleared_by_shove', 'cleared by a shove'), val(2, 'cleared_by_kill', 'cleared by a kill'),
    val(3, 'self_clear', 'self clear'), val(4, 'tongue_cut', 'tongue cut'), val(5, 'victim_died', 'the victim died'),
    val(6, 'attacker_died', 'the pinner died another way'), val(7, 'revived', 'revived'),
    val(8, 'round_end', 'the round or the record ended'), val(9, 'cleared_by_damage', 'cleared by damage'),
  ]],
  'record.stats_cause': [0x2c92, [
    val(1, 'round_end', 'round end'), val(2, 'checkpoint', 'live checkpoint'),
    val(3, 'player_left', 'the player left the server'), val(4, 'record_stop', 'the record stopped'),
  ]],
  'record.usercmd_window_flag': [0x2c93, [
    val(1, 'sequence_jump', 'fake loss over the sequence jump threshold'),
    val(2, 'burst', 'a packet carried more commands than the burst limit'),
    val(4, 'stall', 'a gap between packets longer than the stall limit'),
    val(8, 'tick_window', "a command's tick count lay outside the allowed window"),
    val(16, 'angle_snap', 'a view angle step over the snap limit'),
    val(32, 'pitch_range', 'a pitch outside -89 to 89 degrees'),
    val(64, 'over_budget', "more commands than the window's tick budget"),
    val(128, 'rebased', 'the window began again (new player in the slot, a long silence or a command number reset)'),
  ]],
} as const satisfies Record<string, readonly [number, readonly Stage5EnumValue[]]>;

export type Stage5EnumName = keyof typeof ENUMS;

/** The six enums in IDL order. */
export const STAGE5_ENUMS: readonly Stage5Enum[] = (Object.keys(ENUMS) as Stage5EnumName[]).map((name) => ({ name, id: ENUMS[name][0], values: ENUMS[name][1] }));

const ENUM_NAMES = new Map(STAGE5_ENUMS.map((e) => [e.name as string, new Map(e.values.map((v) => [v.value, v.name]))]));

/** The value's name in one of the six enums, or '?' for a number the enum does not list. */
export function stage5EnumName(enumName: Stage5EnumName, value: number): string {
  return ENUM_NAMES.get(enumName)?.get(value) ?? '?';
}

/** Which enum a field's number belongs to. record.usercmd_window.flags is a set of bits of its enum, the others one value. */
export const STAGE5_ENUM_FIELDS: Readonly<Record<string, Stage5EnumName>> = {
  'record.skill_skeet.weapon': 'record.skill_weapon',
  'record.skill_skeet_hurt.weapon': 'record.skill_weapon',
  'record.skill_car_alarm.reason': 'record.car_alarm_reason',
  'record.pin_start.kind': 'record.pin_kind',
  'record.pin_end.kind': 'record.pin_kind',
  'record.pin_end.reason': 'record.pin_end_reason',
  'record.player_round_stats.cause': 'record.stats_cause',
  'record.round_stats.cause': 'record.stats_cause',
  'record.usercmd_window.flags': 'record.usercmd_window_flag',
};

export const SKILL_WEAPON = { other: 0, shotgun: 1, sniper: 2, magnum: 3, melee: 4, grenade_launcher: 5 } as const;
export const CAR_ALARM_REASON = { unknown: 0, hit: 1, touched: 2, explosion: 3, boomer: 4 } as const;
export const PIN_KIND = { pounce: 1, tongue: 2, incap: 3, ledge: 4 } as const;
export const PIN_END_REASON = {
  other: 0, cleared_by_shove: 1, cleared_by_kill: 2, self_clear: 3, tongue_cut: 4, victim_died: 5, attacker_died: 6,
  revived: 7, round_end: 8, cleared_by_damage: 9,
} as const;
export const STATS_CAUSE = { round_end: 1, checkpoint: 2, player_left: 3, record_stop: 4 } as const;
export const USERCMD_FLAG = {
  sequence_jump: 1, burst: 2, stall: 4, tick_window: 8, angle_snap: 16, pitch_range: 32, over_budget: 64, rebased: 128,
} as const;
/** player.class_kind (api/infected.toml), the class numbers special_class, pinner_class and attacker_class carry. */
export const CLASS_KIND = { none: 0, smoker: 1, boomer: 2, hunter: 3, witch: 4, tank: 5, survivor: 6 } as const;

/** The names of the bits set in a record.usercmd_window flags word, lowest bit first; a bit the enum does not list reads `bit_0x<hex>`. */
export function usercmdFlagNames(flags: number): string[] {
  const out: string[] = [];
  const known = ENUM_NAMES.get('record.usercmd_window_flag')!;
  for (let bit = 0; bit < 32; bit++) {
    const m = 2 ** bit;
    if (Math.floor(flags / m) % 2 === 1) out.push(known.get(m) ?? `bit_0x${m.toString(16)}`);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Schema text
// ---------------------------------------------------------------------------

/** The `record` and `value` lines a 1.1 writer's schema frame lists for the stream, as the generator prints them. */
export function stage5SchemaLines(): string[] {
  const hex = (id: number) => `0x${id.toString(16).toUpperCase().padStart(4, '0')}`;
  const lines = STAGE5_ROWS.map((r) => `record ${hex(r.id)} ${r.name} ${r.fields.map(([n, t]) => `${n}:${t}`).join(' ')}`);
  for (const e of STAGE5_ENUMS) for (const v of e.values) lines.push(`value ${e.name} ${v.value} ${v.name} ${v.text}`);
  return lines;
}

export type Stage5RowStatus =
  /** The schema line is the pinned row, field for field. */
  | 'same'
  /** The schema line begins with the pinned fields and appends more (a newer writer): read as pinned, the rest ignored. */
  | 'extended'
  /** The schema does not list the row (a file from before API 1.1). */
  | 'missing'
  /** The schema line differs inside the pinned fields (a name, a type, the order, the row's name): not read. */
  | 'conflict';

export interface Stage5SchemaCheck {
  /** The schema lists at least one Stage 5 row. False: a file from before API 1.1, with no stat stream. */
  present: boolean;
  /** No row and no enum value contradicts the pinned tables. */
  ok: boolean;
  rows: Record<Stage5Name, Stage5RowStatus>;
  /** One line per contradiction, and per extension, for a report. */
  notes: string[];
}

/** Holds a file's schema against the pinned tables. Never throws. */
export function checkStage5Schema(schema: MapiSchema): Stage5SchemaCheck {
  const rows = {} as Record<Stage5Name, Stage5RowStatus>;
  const notes: string[] = [];
  let present = false;
  let ok = true;
  for (const row of STAGE5_ROWS) {
    const got = schema.records.get(row.id);
    if (!got) { rows[row.name] = 'missing'; continue; }
    present = true;
    const diff = fieldDiff(row, got.name, got.fields);
    if (diff) { rows[row.name] = 'conflict'; ok = false; notes.push(`${row.name}: ${diff}`); continue; }
    if (got.fields.length > row.fields.length) {
      rows[row.name] = 'extended';
      notes.push(`${row.name}: the schema appends ${got.fields.slice(row.fields.length).map(([n, t]) => `${n}:${t}`).join(' ')}`);
    } else {
      rows[row.name] = 'same';
    }
  }
  // A Stage 5 name under an id outside the pinned one is a contradiction too.
  for (const [id, r] of schema.records) {
    const pinned = ROW_BY_NAME.get(r.name);
    if (pinned && pinned.id !== id) { ok = false; notes.push(`${r.name}: listed under id 0x${id.toString(16)}, pinned 0x${pinned.id.toString(16)}`); }
  }
  if (present) {
    for (const e of STAGE5_ENUMS) {
      const got = schema.names.values.get(e.name);
      if (!got) continue; // a schema may leave value lines out; the pinned names still apply
      for (const v of e.values) {
        const g = got.get(v.value);
        if (g && g.name !== v.name) { ok = false; notes.push(`${e.name} ${v.value}: the schema names it ${g.name}, pinned ${v.name}`); }
      }
      for (const [n, g] of got) {
        if (!e.values.some((v) => v.value === n)) notes.push(`${e.name} ${n}: ${g.name} is a value this reader does not know (a newer writer)`);
      }
    }
  }
  return { present, ok, rows, notes };
}

function fieldDiff(row: Stage5Row, gotName: string, got: readonly MapiFieldDef[]): string | null {
  if (gotName !== row.name) return `the schema names id 0x${row.id.toString(16)} ${gotName}`;
  for (let i = 0; i < row.fields.length; i++) {
    const [n, t] = row.fields[i];
    const g = got[i];
    if (!g) return `the schema has ${got.length} fields, pinned ${row.fields.length} (field ${n}:${t} is absent)`;
    if (g[0] !== n || g[1] !== t) return `field ${i} is ${g[0]}:${g[1]} in the schema, pinned ${n}:${t}`;
  }
  return null;
}

// ---------------------------------------------------------------------------
// One payload, by the pinned layout
// ---------------------------------------------------------------------------

export type Stage5PayloadResult =
  | { ok: true; frame: Stage5AnyFrame; /** Bytes after the pinned fields (fields a newer writer appended). */ extraBytes: number }
  | { ok: false; error: 'unknown_id' | 'short'; message: string };

/**
 * Decodes one frame payload (the bytes after the frame's [u16 id][u32 len])
 * by the pinned layout. Little-endian. Bytes past the pinned fields are
 * skipped (rows are append-only, a reader skips what a newer writer added).
 * A payload shorter than the pinned fields is refused: no writer older than
 * 1.1 wrote these rows, so a short one is a cut or corrupt frame.
 */
export function decodeStage5Payload(id: number, payload: Uint8Array, index = -1): Stage5PayloadResult {
  const row = ROW_BY_ID.get(id);
  if (!row) return { ok: false, error: 'unknown_id', message: `0x${id.toString(16)} is not a Stage 5 record id` };
  if (payload.byteLength < row.bytes) {
    return { ok: false, error: 'short', message: `${row.name}: ${payload.byteLength} payload bytes, the row has ${row.bytes}` };
  }
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const v: Record<string, number> = {};
  let at = 0;
  for (const [name, type] of row.fields) {
    switch (type) {
      case 'u8': v[name] = view.getUint8(at); break;
      case 'u16': v[name] = view.getUint16(at, true); break;
      case 'u32':
      case 'handle': v[name] = view.getUint32(at, true); break;
      case 'i32': v[name] = view.getInt32(at, true); break;
      case 'f32': v[name] = view.getFloat32(at, true); break;
    }
    at += STAGE5_SCALAR_BYTES[type];
  }
  return { ok: true, frame: { id, name: row.name, index, v } as unknown as Stage5AnyFrame, extraBytes: payload.byteLength - at };
}

const INT_RANGE: Readonly<Record<Exclude<Stage5Scalar, 'f32'>, readonly [number, number]>> = {
  u8: [0, 0xff], u16: [0, 0xffff], u32: [0, 0xffffffff], handle: [0, 0xffffffff], i32: [-0x80000000, 0x7fffffff],
};

/**
 * Encodes one frame payload by the pinned layout: the inverse of
 * decodeStage5Payload, byte for byte what the game's generated writer lays
 * down for the same values. Throws RangeError for a missing field, a value
 * that is not an integer in its type's range, or (f32) not a number.
 */
export function encodeStage5Payload<N extends Stage5Name>(name: N, values: Stage5Fields<N>): Buffer {
  const row = ROW_BY_NAME.get(name);
  if (!row) throw new RangeError(`${name} is not a Stage 5 row`);
  const out = Buffer.alloc(row.bytes);
  const vals = values as Record<string, number>;
  let at = 0;
  for (const [field, type] of row.fields) {
    const x = vals[field];
    if (typeof x !== 'number') throw new RangeError(`${name}.${field}: missing`);
    if (type === 'f32') {
      out.writeFloatLE(x, at);
    } else {
      const [lo, hi] = INT_RANGE[type];
      if (!Number.isInteger(x) || x < lo || x > hi) throw new RangeError(`${name}.${field}: ${x} is not a ${type}`);
      if (type === 'u8') out.writeUInt8(x, at);
      else if (type === 'u16') out.writeUInt16LE(x, at);
      else if (type === 'i32') out.writeInt32LE(x, at);
      else out.writeUInt32LE(x, at);
    }
    at += STAGE5_SCALAR_BYTES[type];
  }
  return out;
}

/** A whole frame: [u16 id][u32 len][payload]. */
export function encodeStage5Frame<N extends Stage5Name>(name: N, values: Stage5Fields<N>): Buffer {
  const payload = encodeStage5Payload(name, values);
  const head = Buffer.alloc(6);
  head.writeUInt16LE(ROWS[name][0], 0);
  head.writeUInt32LE(payload.length, 2);
  return Buffer.concat([head, payload]);
}

// ---------------------------------------------------------------------------
// The typed view of a decoded record
// ---------------------------------------------------------------------------

export interface Stage5View {
  schema: Stage5SchemaCheck;
  /** The Stage 5 frames of the file, typed, in file order. */
  frames: Stage5AnyFrame[];
  /** Frames of a Stage 5 row that were not taken, with the reason (a row in conflict, a frame that did not decode, a missing field). */
  problems: string[];
}

/**
 * One decoded frame as a typed Stage 5 frame, or a string saying why not.
 * Null for a frame of another row. `check` is the file's checkStage5Schema.
 */
export function stage5FrameOf(f: MapiFrame, check: Stage5SchemaCheck): Stage5AnyFrame | string | null {
  const row = ROW_BY_ID.get(f.id);
  if (!row) return null;
  if (check.rows[row.name] === 'conflict') return `frame ${f.index} (${row.name}): its schema row contradicts the pinned layout, not read`;
  if (!f.decoded || !f.value) return `frame ${f.index} (${row.name}): the payload did not decode (${f.length} bytes, the row has ${row.bytes})`;
  const v: Record<string, number> = {};
  for (const [name] of row.fields) {
    const x = f.value[name];
    if (typeof x !== 'number') return `frame ${f.index} (${row.name}): field ${name} is absent (a short frame)`;
    v[name] = x;
  }
  return { id: f.id, name: row.name, index: f.index, v } as unknown as Stage5AnyFrame;
}

/** The Stage 5 frames of a record read by readMapiRecord. */
export function stage5Frames(rec: Pick<MapiRecord, 'frames' | 'schema'>): Stage5View {
  const schema = checkStage5Schema(rec.schema);
  const frames: Stage5AnyFrame[] = [];
  const problems: string[] = [];
  for (const f of rec.frames) {
    const t = stage5FrameOf(f, schema);
    if (t === null) continue;
    if (typeof t === 'string') problems.push(t);
    else frames.push(t);
  }
  return { schema, frames, problems };
}
