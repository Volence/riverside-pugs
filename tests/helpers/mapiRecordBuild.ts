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

/** The schema of the synthetic file: a cut-down record.toml with every value type. */
export const TEST_SCHEMA = [
  'record 0x0C01 record.schema text:str',
  'record 0x0C02 record.header format:u32 api_version:str abi_version:u32 idl_digest:str build_id:str map:str match_id:str profile:u8 tick_interval:f32 start_tick:u32 mods:list<record.mod_entry> rules:list<record.rule_entry> pending:list<record.rule_entry> match_config:str match_sha256:str required:list<str> forbid_capabilities:list<str> match_name:str match_files:list<record.config_file>',
  'record 0x0D02 record.round_start tick:u32 seq:u32 reason:u8 half:u8 round:u16',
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

export interface HeaderOpts {
  map?: string;
  matchId?: string;
  buildId?: string;
  mods?: { mod: number; name: string; version: string; host: number; sha256?: string }[];
  matchName?: string;
  matchSha256?: string;
  matchFiles?: { layer: number; path: string; sha256: string }[];
}

export function headerPayload(o: HeaderOpts = {}): Buffer {
  const w = new RecBytes()
    .u32(1).str('0.7').u32(0).str('ab'.repeat(32)).str(o.buildId ?? 'l4dsrc server.so standalone')
    .str(o.map ?? 'l4d_vs_hospital01_apartment').str(o.matchId ?? '').u8(0).f32(1 / 30).u32(30);
  const mods = o.mods ?? [];
  w.u16(mods.length);
  for (const m of mods) w.u32(m.mod).str(m.name).str(m.version).u8(m.host).str(m.sha256 ?? '').u16(0).u16(0).u16(0);
  w.u16(1).u32(0x10501).str('boss.plan.tank').u8(1).str('cfg/riverside/modes/base.toml:6').u32(30).str('always');
  w.u16(0); // pending
  w.str('cfg/riverside/pug_4v4.match.toml').str(o.matchSha256 ?? 'cd'.repeat(32)).u16(0).u16(0).str(o.matchName ?? 'pug_4v4');
  const files = o.matchFiles ?? [{ layer: 3, path: 'cfg/riverside/pug_4v4.match.toml', sha256: 'ef'.repeat(32) }];
  w.u16(files.length);
  for (const f of files) w.u8(f.layer).str(f.path).str(f.sha256);
  return w.bytes();
}

export const roundStart = (tick: number, half: number) => frame(0x0d02, new RecBytes().u32(tick).u32(tick).u8(0).u8(half).u16(half + 1).bytes());
export const roundEnd = (tick: number) => frame(0x0d03, new RecBytes().u32(tick).u32(tick).u8(0).u8(1).u8(0).u8(0).bytes());

export function numbersFrame(nums: { name: string; value: string; delivery: string }[]): Buffer {
  const w = new RecBytes().u32(31).u32(3).u16(nums.length);
  for (const n of nums) w.str(n.name).str('').str(n.value).str('none').u8(3).str('cfg/riverside/pug_4v4.match.toml:9').str(n.delivery).str('');
  return frame(0x1902, w.str('').bytes());
}

/** A whole synthetic map: schema, header, numbers, both halves started and ended. */
export function buildRecord(opts: { header?: HeaderOpts; numbers?: { name: string; value: string; delivery: string }[]; extra?: Buffer[]; halves?: number } = {}): Buffer {
  const parts: Buffer[] = [fileHead(), frame(0x0c01, new RecBytes().str(TEST_SCHEMA).bytes()), frame(0x0c02, headerPayload(opts.header))];
  if (opts.numbers) parts.push(numbersFrame(opts.numbers));
  const halves = opts.halves ?? 2;
  for (let h = 0; h < halves; h++) parts.push(roundStart(100 + h * 1000, h), roundEnd(900 + h * 1000));
  parts.push(...(opts.extra ?? []));
  return Buffer.concat(parts);
}
