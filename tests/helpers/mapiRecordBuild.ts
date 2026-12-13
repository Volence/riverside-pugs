/** Builds small MAPIREC1 files for tests, the way mapi_record.hpp's RecordWriter lays them out. */

export class RecBytes {
  private parts: Buffer[] = [];
  u8(v: number) { this.parts.push(Buffer.from([v & 0xff])); return this; }
  u16(v: number) { const b = Buffer.alloc(2); b.writeUInt16LE(v); this.parts.push(b); return this; }
  u32(v: number) { const b = Buffer.alloc(4); b.writeUInt32LE(v >>> 0); this.parts.push(b); return this; }
  i32(v: number) { const b = Buffer.alloc(4); b.writeInt32LE(v); this.parts.push(b); return this; }
  u64(v: bigint) { const b = Buffer.alloc(8); b.writeBigUInt64LE(v); this.parts.push(b); return this; }
  i64(v: bigint) { const b = Buffer.alloc(8); b.writeBigInt64LE(v); this.parts.push(b); return this; }
  f32(v: number) { const b = Buffer.alloc(4); b.writeFloatLE(v); this.parts.push(b); return this; }
  str(s: string) { const b = Buffer.from(s, 'utf8'); this.u32(b.length); this.parts.push(b); return this; }
  raw(b: Uint8Array) { this.parts.push(Buffer.from(b)); return this; }
  bytes(): Buffer { return Buffer.concat(this.parts); }
}

export function frame(id: number, payload: Uint8Array): Buffer {
  const h = Buffer.alloc(6);
  h.writeUInt16LE(id, 0);
  h.writeUInt32LE(payload.length, 2);
  return Buffer.concat([h, Buffer.from(payload)]);
}

export function fileHead(format = 1): Buffer {
  const b = Buffer.alloc(12);
  b.write('MAPIREC1', 0, 'latin1');
  b.writeUInt32LE(format, 8);
  return b;
}

/** The rows and fields API 0.8 added (l4d-source order rec1): each is appended, so SCHEMA_07 is a prefix line for line. */
const HEADER_07 = 'record 0x0C02 record.header format:u32 api_version:str abi_version:u32 idl_digest:str build_id:str map:str match_id:str profile:u8 tick_interval:f32 start_tick:u32 mods:list<record.mod_entry> rules:list<record.rule_entry> pending:list<record.rule_entry> match_config:str match_sha256:str required:list<str> forbid_capabilities:list<str> match_name:str match_files:list<record.config_file>';
const ROUND_START_07 = 'record 0x0D02 record.round_start tick:u32 seq:u32 reason:u8 half:u8 round:u16';
const ROWS_08 = [
  'record 0x0C25 record.player_identity tick:u32 seq:u32 player:handle steamid64:u64 bot:u8 team:u8 character:u8 cause:u8 name:str',
  'record 0x0C26 record.match_identity tick:u32 seq:u32 match_id:str attempt:u32 map_ordinal:u32',
  'record 0x0C27 record.end tick:u32 seq:u32 reason:u8 frames:u32',
  'value record.end_reason 1 map_end the map ended',
  'value record.end_reason 2 shutdown the server\'s game ended',
  'value record.end_reason 3 record_stop the host stopped the record',
  'value record.identity_cause 1 record_start',
  'value record.identity_cause 2 connect',
  'value record.identity_cause 3 team_change',
  'value record.identity_cause 4 authorized',
  'value record.identity_cause 5 seen',
];

/** The schema of the synthetic file: a cut-down record.toml with every value type. `api` 0.7 leaves out
 *  everything 0.8 added (no record.end row: such a file's completeness is unknown). */
const schemaFor = (api: '0.7' | '0.8') => [
  'record 0x0C01 record.schema text:str',
  api === '0.8' ? `${HEADER_07} attempt:u32 map_ordinal:u32` : HEADER_07,
  api === '0.8' ? `${ROUND_START_07} survivor_slot:i32` : ROUND_START_07,
  ...(api === '0.8' ? ROWS_08 : []),
  'record 0x0D03 record.round_end tick:u32 seq:u32 reason:u8 survivors_made_it:u8 winner:u8 cancelled:u8',
  'record 0x0D09 record.damage_take tick:u32 seq:u32 victim:handle health_before:i32 raw:f32 origin:vec3 angles:qangle',
  'record 0x0E01 record.wide tick:u32 seq:u32 big:u64 neg:i64',
  'record 0x0E02 record.empties tick:u32 items:list<record.empty>',
  'record 0x0E03 record.deep tick:u32 node:record.node',
  'record 0x0E04 record.newer tick:u32 thing:float128',
  'record 0x0C18 record.overflow tick:u32 seq:u32 limit:u32 dropped_frames:u32 dropped_bytes:u32 final:u8',
  'record 0x1902 record.match_numbers tick:u32 seq:u32 numbers:list<record.number_entry> waivers:str',
  'record 0x1901 record.number_set tick:u32 seq:u32 name:str case_text:str value:str base:str layer:u8 setter:str delivery:str would_be:str reason:u8 key:str',
  'recstruct 0x0C80 record.mod_entry mod:u32 name:str version:str host:u8 sha256:str capabilities:list<str> streams:list<str> undeclared:list<str>',
  'recstruct 0x0C81 record.rule_entry rule:u32 name:str layer:u8 setter:str tick:u32 value:str',
  'recstruct 0x0C85 record.config_file layer:u8 path:str sha256:str',
  'recstruct 0x0E80 record.empty',
  'recstruct 0x0E81 record.node child:record.node',
  'recstruct 0x1981 record.number_entry name:str case_text:str value:str base:str layer:u8 setter:str delivery:str would_be:str',
  'name 0x0201 tank.spawn',
  'value core.layer 1 mode',
  'value core.layer 3 match',
  'value record.error_kind 1 callback_error callback   error',
  'reason 0x0101 not_allowed',
  'future 0x0001 a kind a newer writer added',
].join('\n');

export const TEST_SCHEMA = schemaFor('0.8');
export const TEST_SCHEMA_07 = schemaFor('0.7');

export interface HeaderOpts {
  map?: string;
  matchId?: string;
  buildId?: string;
  mods?: { mod: number; name: string; version: string; host: number; sha256?: string }[];
  matchName?: string;
  matchSha256?: string;
  matchFiles?: { layer: number; path: string; sha256: string }[];
  /** API 0.8 header fields; default 1 and 1 with a match id, else 0 and 0, as the server writes them. */
  attempt?: number;
  mapOrdinal?: number;
  /** Seconds a server tick lasts, written as a binary32 number as the server does; default 1/30. */
  tickInterval?: number;
}

export function headerPayload(o: HeaderOpts = {}, api: '0.7' | '0.8' = '0.8'): Buffer {
  const w = new RecBytes()
    .u32(1).str(api).u32(0).str('ab'.repeat(32)).str(o.buildId ?? 'l4dsrc server.so standalone')
    .str(o.map ?? 'l4d_vs_hospital01_apartment').str(o.matchId ?? '').u8(0).f32(o.tickInterval ?? 1 / 30).u32(30);
  const mods = o.mods ?? [];
  w.u16(mods.length);
  for (const m of mods) w.u32(m.mod).str(m.name).str(m.version).u8(m.host).str(m.sha256 ?? '').u16(0).u16(0).u16(0);
  w.u16(1).u32(0x10501).str('boss.plan.tank').u8(1).str('cfg/riverside/modes/base.toml:6').u32(30).str('always');
  w.u16(0); // pending
  w.str('cfg/riverside/pug_4v4.match.toml').str(o.matchSha256 ?? 'cd'.repeat(32)).u16(0).u16(0).str(o.matchName ?? 'pug_4v4');
  const files = o.matchFiles ?? [{ layer: 3, path: 'cfg/riverside/pug_4v4.match.toml', sha256: 'ef'.repeat(32) }];
  w.u16(files.length);
  for (const f of files) w.u8(f.layer).str(f.path).str(f.sha256);
  if (api === '0.8') w.u32(o.attempt ?? (o.matchId ? 1 : 0)).u32(o.mapOrdinal ?? (o.matchId ? 1 : 0));
  return w.bytes();
}

/** A round start as API 0.8 writes it (survivor_slot = the half: the sides swap at half time). An 0.7 reader
 *  schema stops before the last field, so the same bytes do not suit an 0.7 file: use roundStart07 there. */
export const roundStart = (tick: number, half: number, survivorSlot = half) =>
  frame(0x0d02, new RecBytes().u32(tick).u32(tick).u8(0).u8(half).u16(half + 1).i32(survivorSlot).bytes());
export const roundStart07 = (tick: number, half: number) => frame(0x0d02, new RecBytes().u32(tick).u32(tick).u8(0).u8(half).u16(half + 1).bytes());
export const playerIdentity = (tick: number, o: { player: number; steamId64?: bigint; bot?: boolean; team: number; character?: number; cause?: number; name?: string }) =>
  frame(0x0c25, new RecBytes().u32(tick).u32(tick).u32(o.player).u64(o.steamId64 ?? 0n).u8(o.bot ? 1 : 0).u8(o.team).u8(o.character ?? 255).u8(o.cause ?? 3).str(o.name ?? '').bytes());
export const matchIdentity = (tick: number, matchId: string, attempt: number, mapOrdinal: number) =>
  frame(0x0c26, new RecBytes().u32(tick).u32(tick).str(matchId).u32(attempt).u32(mapOrdinal).bytes());
/** record.end: `frames` is the number of frames before it (the schema and header frames count). */
export const endFrame = (tick: number, frames: number, reason = 1) => frame(0x0c27, new RecBytes().u32(tick).u32(tick).u8(reason).u32(frames).bytes());

/** Whole frames in a run of frame bytes (no file head). */
export function countFrames(b: Uint8Array): number {
  const v = Buffer.from(b.buffer, b.byteOffset, b.byteLength);
  let n = 0;
  for (let at = 0; at + 6 <= v.length; at += 6 + v.readUInt32LE(at + 2)) n++;
  return n;
}
export const roundEnd = (tick: number) => frame(0x0d03, new RecBytes().u32(tick).u32(tick).u8(0).u8(1).u8(0).u8(0).bytes());

export function numbersFrame(nums: { name: string; value: string; delivery: string }[]): Buffer {
  const w = new RecBytes().u32(31).u32(3).u16(nums.length);
  for (const n of nums) w.str(n.name).str('').str(n.value).str('none').u8(3).str('cfg/riverside/pug_4v4.match.toml:9').str(n.delivery).str('');
  return frame(0x1902, w.str('').bytes());
}

export interface BuildOpts {
  header?: HeaderOpts;
  numbers?: { name: string; value: string; delivery: string }[];
  extra?: Buffer[];
  halves?: number;
  /** '0.8' (default): the 0.8 schema and a closing record.end. '0.7': the older schema, no record.end row or frame. */
  api?: '0.7' | '0.8';
  /** 0.8 only. false: leave the record.end frame out (a file still being written, or a crash). A number: the
   *  record.end reason (default 1 map_end). */
  end?: boolean | number;
}

/** A whole synthetic map: schema, header, numbers, both halves started and ended, then (0.8) record.end. */
export function buildRecord(opts: BuildOpts = {}): Buffer {
  const api = opts.api ?? '0.8';
  const rs = api === '0.8' ? roundStart : roundStart07;
  const parts: Buffer[] = [frame(0x0c01, new RecBytes().str(schemaFor(api)).bytes()), frame(0x0c02, headerPayload(opts.header, api))];
  if (opts.numbers) parts.push(numbersFrame(opts.numbers));
  const halves = opts.halves ?? 2;
  for (let h = 0; h < halves; h++) parts.push(rs(100 + h * 1000, h), roundEnd(900 + h * 1000));
  parts.push(...(opts.extra ?? []));
  const body = Buffer.concat(parts);
  if (api === '0.7' || opts.end === false) return Buffer.concat([fileHead(), body]);
  return Buffer.concat([fileHead(), body, endFrame(9999, countFrames(body), typeof opts.end === 'number' ? opts.end : 1)]);
}
