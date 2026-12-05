import { createHash } from 'node:crypto';

/**
 * Reader for Mod API match record files (`MAPIREC1`), written by the
 * l4d-source server when its recorder is on.
 *
 * Format authorities (read-only, outside this repo):
 *   l4d-source src/mapi/mapi_record.hpp          (writer, wire format)
 *   l4d-source src/mapi/mapi_record_reader.cpp   (C++ reader: the rules mirrored here)
 *   mapi-tools mapi_tools/record.py               (Python reader: the parity target in tests)
 *
 * Bytes: "MAPIREC1", u32 format = 1, then frames [u16 id][u32 len][payload],
 * all little-endian. The first frame is record.schema: one str holding the
 * schema text, which names every record row and recstruct with its fields, so
 * this reader needs no copy of the IDL. A str is u32 length + bytes, a list is
 * u16 count + items, vec3/qangle are three f32. There are no varints.
 *
 * Malformed input fails closed, the same way the C++ reader does:
 * - bad magic, unknown format, a missing, broken or cut schema frame, or a
 *   file over `maxBytes` throw MapiRecordError: nothing is returned;
 * - a file cut mid-frame (a server killed while writing) returns the frames
 *   before the cut with `truncated` set, never a frame built from the cut bytes;
 * - a frame whose payload does not decode (a type this reader does not know, a
 *   corrupt length or count, the value budget spent) is kept raw with
 *   decoded=false and counted in `undecoded`; the frames after it still read,
 *   since every frame is length prefixed;
 * - every length and count is checked against the bytes left before anything
 *   is allocated, and decoding is bounded by a value budget proportional to
 *   the file size (8 values per byte plus 4096, as in the C++ reader), so no
 *   file can make the reader allocate more than a small multiple of itself.
 *
 * Pure: no database, no file system, no network. Reading a record never
 * changes anything; it is shadow data (playbook owner decision 4: the PUG dump
 * stays the authority for every result).
 */

export const MAPI_RECORD_MAGIC = 'MAPIREC1';
export const MAPI_RECORD_FORMAT = 1;
/** Values a file may decode per byte of file, plus a floor (mapi_record_reader.cpp kValuesPerByte / kValueFloor). */
export const VALUES_PER_BYTE = 8;
export const VALUE_FLOOR = 4096;
/** Nesting limit for one value, as in the C++ and Python readers. */
export const MAX_DEPTH = 16;
/** Default refusal size. A ranked map's record is well under this (the
 *  biggest real one seen in the wave 3b evidence is under 1 MB); the server's
 *  own size limit writes record.overflow long before it. */
export const DEFAULT_MAX_BYTES = 64 * 1024 * 1024;
/** Raw bytes kept per undecoded frame, for display; matches record.py. */
export const RAW_HEX_BYTES = 256;
export const HANDLE_NONE = 0xffffffff;

export type MapiRecordErrorCode = 'magic' | 'format' | 'oversize' | 'schema' | 'no_schema';

export class MapiRecordError extends Error {
  constructor(readonly code: MapiRecordErrorCode, message: string) {
    super(message);
    this.name = 'MapiRecordError';
  }
}

export type MapiVec3 = readonly [number, number, number];
/** A decoded value. Integers up to 32 bits are numbers; u64 and i64 are
 *  bigints (a u64 keeps its unsigned value, unlike the C++ reader's int64
 *  bit pattern); f32 is widened to a number exactly; vec3/qangle are a
 *  three-number tuple. */
export type MapiValue = number | bigint | string | MapiVec3 | MapiValue[] | MapiStruct;
/** Field name -> value, in schema order. A null-prototype object, so a
 *  schema field named `__proto__` or `constructor` is just a field. */
export type MapiStruct = { [field: string]: MapiValue };

export type MapiFieldDef = readonly [name: string, type: string];

export interface MapiSchemaNames {
  /** `name <hex id> <name>`: rows (events, queries, actions, rules) by id. */
  rows: Map<number, string>;
  /** `value <enum> <n> <name> [text]`. */
  values: Map<string, Map<number, { name: string; text: string }>>;
  /** `reason <hex id> <name>`. */
  reasons: Map<number, string>;
}

export interface MapiSchema {
  records: Map<number, { name: string; fields: MapiFieldDef[] }>;
  structs: Map<string, MapiFieldDef[]>;
  names: MapiSchemaNames;
}

export interface MapiFrame {
  /** Position in the file, 0 = the schema frame. */
  index: number;
  id: number;
  /** Row name from the schema; '' when the schema does not know the id. */
  name: string;
  /** False: an unknown id, or a payload that did not decode. `value` is then null. */
  decoded: boolean;
  /** Byte offset of the frame's payload in the file. */
  offset: number;
  length: number;
  value: MapiStruct | null;
  /** Hex of the first RAW_HEX_BYTES payload bytes of an undecoded frame; '' when decoded. */
  rawHex: string;
}

export interface MapiModEntry {
  mod: number;
  name: string;
  version: string;
  host: number;
  sha256: string;
  capabilities: string[];
}

export interface MapiRuleEntry {
  rule: number;
  name: string;
  layer: number;
  setter: string;
  tick: number;
  value: string;
}

export interface MapiConfigFile {
  layer: number;
  path: string;
  sha256: string;
}

/** record.header, typed. Every field is optional because an older writer
 *  wrote fewer of them (fields are only ever appended); a field the header
 *  frame did not carry is undefined, never a made-up default. */
export interface MapiRecordHeader {
  format?: number;
  apiVersion?: string;
  abiVersion?: number;
  idlDigest?: string;
  /** Build label. Today the generic "l4dsrc server.so standalone"; the
   *  playbook asks for the exact build (git sha). */
  buildId?: string;
  map?: string;
  /** The booking / match id. Empty in every record written so far
   *  (mapi_server.cpp writes ""); undefined when the field is absent. */
  matchId?: string;
  profile?: number;
  tickInterval?: number;
  startTick?: number;
  mods?: MapiModEntry[];
  rules?: MapiRuleEntry[];
  pending?: MapiRuleEntry[];
  matchConfig?: string;
  matchSha256?: string;
  required?: string[];
  forbidCapabilities?: string[];
  matchName?: string;
  matchFiles?: MapiConfigFile[];
}

/**
 * Whether the file holds a whole map.
 * - `truncated`: the file ends inside a frame (a crash or a cut copy).
 * - `partial`: it ends on a frame boundary but something says it is not
 *   whole: no header, a round that started and never ended, or frames
 *   dropped at the size limit (record.overflow).
 * - `complete`: none of those. The format has no end-of-file frame, so a
 *   file cut exactly between two frames after the last round ended reads as
 *   complete; `endMarker` says so, and the gap report asks for one.
 */
export interface MapiCompleteness {
  status: 'complete' | 'partial' | 'truncated';
  reasons: string[];
  /** Whether the schema has an end-of-file row at all (none does today). */
  endMarker: boolean;
}

export interface MapiRecord {
  format: number;
  size: number;
  schemaText: string;
  /** sha256 (hex) of the schema text: identifies the schema the file was written with. */
  schemaDigest: string;
  schema: MapiSchema;
  frames: MapiFrame[];
  truncated: boolean;
  /** Byte offset of the cut when truncated, else null. */
  truncatedAt: number | null;
  /** "truncated at byte X of Y" when truncated (the C++ and Python wording), else ''. */
  warning: string;
  undecoded: number;
  valueBudgetHit: boolean;
  header: MapiRecordHeader | null;
  completeness: MapiCompleteness;
}

export interface ReadMapiRecordOptions {
  /** Refuse a file larger than this (default DEFAULT_MAX_BYTES). */
  maxBytes?: number;
}

// ---------------------------------------------------------------------------
// Schema text
// ---------------------------------------------------------------------------

/** strtoul(..., 16) for the forms the writer uses: optional 0x, hex digits. */
function parseHexId(tok: string): number | null {
  const m = /^(?:0[xX])?([0-9a-fA-F]+)$/.exec(tok);
  if (!m) return null;
  const v = Number.parseInt(m[1], 16);
  return Number.isSafeInteger(v) ? v : null;
}

const splitWs = (s: string): string[] => s.split(/\s+/).filter((t) => t !== '');

/** Parses the schema frame's text. Throws MapiRecordError('schema') on a
 *  record or recstruct line the reader cannot use, as the C++ reader fails
 *  the file; other kinds of line (a kind a newer writer added) are skipped. */
export function parseMapiSchema(text: string): MapiSchema {
  const schema: MapiSchema = {
    records: new Map(),
    structs: new Map(),
    names: { rows: new Map(), values: new Map(), reasons: new Map() },
  };
  for (const raw of text.split('\n')) {
    const toks = splitWs(raw);
    if (toks.length === 0) continue;
    const kind = toks[0];
    if (kind === 'record' || kind === 'recstruct') {
      if (toks.length < 3) throw new MapiRecordError('schema', `schema line without a name: ${raw.trim()}`);
      const fields: MapiFieldDef[] = [];
      for (const ftok of toks.slice(3)) {
        const c = ftok.indexOf(':');
        if (c < 0) throw new MapiRecordError('schema', `schema field without a type: ${ftok}`);
        fields.push([ftok.slice(0, c), ftok.slice(c + 1)]);
      }
      if (kind === 'record') {
        const id = parseHexId(toks[1]);
        if (id === null || id > 0xffff) throw new MapiRecordError('schema', `schema record id is not a 16-bit hex number: ${toks[1]}`);
        schema.records.set(id, { name: toks[2], fields });
      } else {
        schema.structs.set(toks[2], fields);
      }
    } else if (kind === 'name' && toks.length >= 3) {
      const id = parseHexId(toks[1]);
      if (id !== null) schema.names.rows.set(id, toks[2]);
    } else if (kind === 'reason' && toks.length >= 3) {
      const id = parseHexId(toks[1]);
      if (id !== null) schema.names.reasons.set(id, toks[2]);
    } else if (kind === 'value' && toks.length >= 4) {
      // value <enum> <n> <name> [text...]; the text keeps its inner spaces (record.py: line.split(None, 4))
      if (!/^-?\d+$/.test(toks[2])) continue;
      const m = /^\s*\S+\s+\S+\s+\S+\s+\S+\s*(.*)$/.exec(raw);
      const text = (m?.[1] ?? '').replace(/\s+$/, '');
      let e = schema.names.values.get(toks[1]);
      if (!e) schema.names.values.set(toks[1], (e = new Map()));
      e.set(Number(toks[2]), { name: toks[3], text });
    }
  }
  return schema;
}

// ---------------------------------------------------------------------------
// Values
// ---------------------------------------------------------------------------

const FAIL = Symbol('decode-fail');
type Decoded = MapiValue | typeof FAIL;

const utf8 = new TextDecoder('utf-8', { fatal: false });

class Cursor {
  private at = 0;
  constructor(private readonly view: DataView, private readonly budget: { left: number }) {}

  get remaining(): number { return this.view.byteLength - this.at; }
  get atEnd(): boolean { return this.at === this.view.byteLength; }

  /** Spends one value; false once the file's budget is gone. */
  spend(): boolean {
    if (this.budget.left <= 0) return false;
    this.budget.left--;
    return true;
  }

  /** The offset of `n` bytes taken from here, or -1 when fewer are left. */
  take(n: number): number {
    if (this.remaining < n) return -1;
    const p = this.at;
    this.at += n;
    return p;
  }

  u8(): number | null { const p = this.take(1); return p < 0 ? null : this.view.getUint8(p); }
  u16(): number | null { const p = this.take(2); return p < 0 ? null : this.view.getUint16(p, true); }
  u32(): number | null { const p = this.take(4); return p < 0 ? null : this.view.getUint32(p, true); }
  i32(): number | null { const p = this.take(4); return p < 0 ? null : this.view.getInt32(p, true); }
  u64(): bigint | null { const p = this.take(8); return p < 0 ? null : this.view.getBigUint64(p, true); }
  i64(): bigint | null { const p = this.take(8); return p < 0 ? null : this.view.getBigInt64(p, true); }
  f32(): number | null { const p = this.take(4); return p < 0 ? null : this.view.getFloat32(p, true); }
  bytes(n: number): Uint8Array | null {
    const p = this.take(n);
    return p < 0 ? null : new Uint8Array(this.view.buffer, this.view.byteOffset + p, n);
  }
}

const newStruct = (): MapiStruct => Object.create(null) as MapiStruct;

function decodeFields(c: Cursor, fields: readonly MapiFieldDef[], schema: MapiSchema, depth: number, stopAtEnd: boolean): MapiStruct | typeof FAIL {
  const out = newStruct();
  for (const [name, type] of fields) {
    if (stopAtEnd && c.atEnd) return out; // an older writer: trailing fields absent
    const v = decodeValue(c, type, schema, depth + 1);
    if (v === FAIL) return FAIL;
    out[name] = v;
  }
  return out;
}

function decodeValue(c: Cursor, type: string, schema: MapiSchema, depth: number): Decoded {
  if (depth > MAX_DEPTH) return FAIL;
  if (!c.spend()) return FAIL;
  switch (type) {
    case 'u8': return c.u8() ?? FAIL;
    case 'u16': return c.u16() ?? FAIL;
    case 'u32':
    case 'handle': return c.u32() ?? FAIL;
    case 'i32': return c.i32() ?? FAIL;
    case 'i64': return c.i64() ?? FAIL;
    case 'u64': return c.u64() ?? FAIL;
    case 'f32': return c.f32() ?? FAIL;
    case 'vec3':
    case 'qangle': {
      const x = c.f32(), y = c.f32(), z = c.f32();
      return x === null || y === null || z === null ? FAIL : [x, y, z] as const;
    }
    case 'str': {
      const n = c.u32();
      if (n === null || n > c.remaining) return FAIL; // checked before anything is allocated
      const b = c.bytes(n);
      return b === null ? FAIL : utf8.decode(b);
    }
  }
  if (type.startsWith('list<') && type.endsWith('>')) {
    const inner = type.slice(5, -1);
    const n = c.u16();
    if (n === null) return FAIL;
    const items: MapiValue[] = [];
    for (let i = 0; i < n; i++) {
      const v = decodeValue(c, inner, schema, depth + 1);
      if (v === FAIL) return FAIL;
      items.push(v);
    }
    return items;
  }
  const st = schema.structs.get(type);
  if (!st) return FAIL;
  return decodeFields(c, st, schema, depth, false);
}

// ---------------------------------------------------------------------------
// File
// ---------------------------------------------------------------------------

const toHex = (b: Uint8Array): string => Buffer.from(b.buffer, b.byteOffset, b.byteLength).toString('hex');

/**
 * Reads a whole record. Throws MapiRecordError when the file cannot be read
 * at all; a file cut mid-frame returns with `truncated` set.
 */
export function readMapiRecord(data: Uint8Array, opts: ReadMapiRecordOptions = {}): MapiRecord {
  const size = data.byteLength;
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
  if (size > maxBytes) throw new MapiRecordError('oversize', `record is ${size} bytes, over the ${maxBytes} byte limit`);
  if (size < 12 || Buffer.from(data.buffer, data.byteOffset, 8).toString('latin1') !== MAPI_RECORD_MAGIC) {
    throw new MapiRecordError('magic', 'not a match record (magic)');
  }
  const view = new DataView(data.buffer, data.byteOffset, size);
  const format = view.getUint32(8, true);
  if (format !== MAPI_RECORD_FORMAT) throw new MapiRecordError('format', `unknown record format ${format}`);

  const budget = { left: size * VALUES_PER_BYTE + VALUE_FLOOR };
  const frames: MapiFrame[] = [];
  let schema: MapiSchema | null = null;
  let schemaText = '';
  let truncatedAt: number | null = null;
  let undecoded = 0;
  let valueBudgetHit = false;
  let at = 12;

  while (at < size) {
    const left = size - at;
    const len = left >= 6 ? view.getUint32(at + 2, true) : 0;
    if (left < 6 || left - 6 < len) {
      // A cut mid-frame: keep what came before it, never the cut frame.
      if (!schema) throw new MapiRecordError('schema', 'truncated schema frame');
      truncatedAt = at;
      break;
    }
    const id = view.getUint16(at, true);
    const offset = at + 6;
    at = offset + len;
    const payload = new DataView(data.buffer, data.byteOffset + offset, len);
    const c = new Cursor(payload, budget);
    const index = frames.length;

    if (!schema) {
      const v = decodeValue(c, 'str', parseMapiSchema(''), 0);
      if (typeof v !== 'string') throw new MapiRecordError('schema', 'first frame is not the schema');
      const s = parseMapiSchema(v);
      if (s.records.get(id)?.name !== 'record.schema') throw new MapiRecordError('schema', 'first frame is not the schema');
      schema = s;
      schemaText = v;
      const value = newStruct();
      value.text = v;
      frames.push({ index, id, name: 'record.schema', decoded: true, offset, length: len, value, rawHex: '' });
      continue;
    }

    const def = schema.records.get(id);
    const raw = () => toHex(new Uint8Array(data.buffer, data.byteOffset + offset, Math.min(len, RAW_HEX_BYTES)));
    if (!def) {
      frames.push({ index, id, name: '', decoded: false, offset, length: len, value: null, rawHex: raw() });
      continue;
    }
    const v = decodeFields(c, def.fields, schema, 0, true);
    if (v === FAIL) {
      undecoded++;
      if (budget.left <= 0) valueBudgetHit = true;
      frames.push({ index, id, name: def.name, decoded: false, offset, length: len, value: null, rawHex: raw() });
    } else {
      frames.push({ index, id, name: def.name, decoded: true, offset, length: len, value: v, rawHex: '' });
    }
  }
  if (!schema) throw new MapiRecordError('no_schema', 'no schema frame');

  const truncated = truncatedAt !== null;
  const headerFrame = frames.find((f) => f.decoded && f.name === 'record.header');
  const header = headerFrame?.value ? headerOf(headerFrame.value) : null;
  return {
    format,
    size,
    schemaText,
    schemaDigest: createHash('sha256').update(schemaText, 'utf8').digest('hex'),
    schema,
    frames,
    truncated,
    truncatedAt,
    warning: truncated ? `truncated at byte ${truncatedAt} of ${size}` : '',
    undecoded,
    valueBudgetHit,
    header,
    completeness: completenessOf(frames, schema, truncated, header),
  };
}

export type ReadMapiRecordResult = { ok: true; record: MapiRecord } | { ok: false; code: MapiRecordErrorCode; error: string };

/** readMapiRecord without the throw, for callers that want a result value. */
export function tryReadMapiRecord(data: Uint8Array, opts: ReadMapiRecordOptions = {}): ReadMapiRecordResult {
  try {
    return { ok: true, record: readMapiRecord(data, opts) };
  } catch (err) {
    if (err instanceof MapiRecordError) return { ok: false, code: err.code, error: err.message };
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Typed views
// ---------------------------------------------------------------------------

const num = (v: MapiValue | undefined): number | undefined => (typeof v === 'number' ? v : undefined);
const str = (v: MapiValue | undefined): string | undefined => (typeof v === 'string' ? v : undefined);
const isStruct = (v: MapiValue | undefined): v is MapiStruct =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const structs = (v: MapiValue | undefined): MapiStruct[] | undefined =>
  Array.isArray(v) ? (v as MapiValue[]).filter(isStruct) : undefined;
const strs = (v: MapiValue | undefined): string[] | undefined =>
  Array.isArray(v) ? (v as MapiValue[]).filter((x): x is string => typeof x === 'string') : undefined;

const modOf = (m: MapiStruct): MapiModEntry => ({
  mod: num(m.mod) ?? 0, name: str(m.name) ?? '', version: str(m.version) ?? '', host: num(m.host) ?? 0,
  sha256: str(m.sha256) ?? '', capabilities: strs(m.capabilities) ?? [],
});
const ruleOf = (r: MapiStruct): MapiRuleEntry => ({
  rule: num(r.rule) ?? 0, name: str(r.name) ?? '', layer: num(r.layer) ?? 0, setter: str(r.setter) ?? '',
  tick: num(r.tick) ?? 0, value: str(r.value) ?? '',
});
const fileOf = (f: MapiStruct): MapiConfigFile => ({ layer: num(f.layer) ?? 0, path: str(f.path) ?? '', sha256: str(f.sha256) ?? '' });

/** Drops the keys whose value is undefined, so an absent field stays absent. */
function defined<T extends object>(o: T): T {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;
}

export function headerOf(v: MapiStruct): MapiRecordHeader {
  return defined<MapiRecordHeader>({
    format: num(v.format),
    apiVersion: str(v.api_version),
    abiVersion: num(v.abi_version),
    idlDigest: str(v.idl_digest),
    buildId: str(v.build_id),
    map: str(v.map),
    matchId: str(v.match_id),
    profile: num(v.profile),
    tickInterval: num(v.tick_interval),
    startTick: num(v.start_tick),
    mods: structs(v.mods)?.map(modOf),
    rules: structs(v.rules)?.map(ruleOf),
    pending: structs(v.pending)?.map(ruleOf),
    matchConfig: str(v.match_config),
    matchSha256: str(v.match_sha256),
    required: strs(v.required),
    forbidCapabilities: strs(v.forbid_capabilities),
    matchName: str(v.match_name),
    matchFiles: structs(v.match_files)?.map(fileOf),
  });
}

/** Decoded frames of one row name, in file order. */
export function framesNamed(rec: Pick<MapiRecord, 'frames'>, name: string): MapiFrame[] {
  return rec.frames.filter((f) => f.decoded && f.name === name);
}

/** Enum value name from the schema's `value` lines, or '?' (record.py's SchemaNames.value). */
export function enumName(schema: MapiSchema, enumKey: string, n: number): string {
  return schema.names.values.get(enumKey)?.get(n)?.name ?? '?';
}

/** Rows a future writer may add to close a file; none exists in API 0.7. */
const END_MARKERS = ['record.end', 'record.close', 'record.file_end'];

function completenessOf(frames: MapiFrame[], schema: MapiSchema, truncated: boolean, header: MapiRecordHeader | null): MapiCompleteness {
  const endRows = [...schema.records.values()].filter((r) => END_MARKERS.includes(r.name)).map((r) => r.name);
  const endMarker = endRows.length > 0;
  const reasons: string[] = [];
  if (truncated) reasons.push('the file ends inside a frame');
  if (!header) reasons.push('no record.header frame');
  // Rounds: every round_start should be closed by a round_end before the next start or the end of file.
  let open: number | null = null;
  for (const f of frames) {
    if (!f.decoded || !f.value) continue;
    if (f.name === 'record.round_start') {
      if (open !== null) reasons.push(`round started at tick ${open} has no record.round_end`);
      open = num(f.value.tick) ?? -1;
    } else if (f.name === 'record.round_end') {
      open = null;
    } else if (f.name === 'record.overflow') {
      reasons.push(`the size limit dropped ${num(f.value.dropped_frames) ?? '?'} frames (record.overflow)`);
    }
  }
  if (open !== null) reasons.push(`round started at tick ${open} has no record.round_end`);
  if (endMarker && !frames.some((f) => f.decoded && endRows.includes(f.name))) reasons.push('no end-of-file frame');
  const status = truncated ? 'truncated' : reasons.length ? 'partial' : 'complete';
  // record.overflow is written twice (final 0, then final 1); keep one line per distinct reason
  return { status, reasons: [...new Set(reasons)], endMarker };
}

// ---------------------------------------------------------------------------
// Normal form (cross-language parity)
// ---------------------------------------------------------------------------

/**
 * JSON-safe normal form of a decoded record, field for field what the
 * Python normaliser in tests/fixtures/mapiRecord/normalize_py.py and the C++
 * dumper (normalize_cpp.cpp) print for the same bytes:
 * - integers outside the safe range (u64/i64) become decimal strings;
 * - NaN and infinities become the strings "nan", "inf", "-inf";
 * - vec3/qangle are three-number arrays;
 * - an undecoded frame has value null and raw_hex of its first 256 bytes.
 */
export interface NormalFrame {
  index: number;
  id: number;
  name: string;
  decoded: boolean;
  length: number;
  value: unknown;
  raw_hex: string;
}
export interface NormalRecord {
  format: number;
  size: number;
  truncated: boolean;
  undecoded: number;
  value_budget_hit: boolean;
  warning: string;
  schema_sha256: string;
  frames: NormalFrame[];
}

export function normalValue(v: MapiValue): unknown {
  if (typeof v === 'bigint') return v >= BigInt(Number.MIN_SAFE_INTEGER) && v <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(v) : v.toString();
  if (typeof v === 'number') {
    if (Number.isNaN(v)) return 'nan';
    if (v === Infinity) return 'inf';
    if (v === -Infinity) return '-inf';
    return v;
  }
  if (typeof v === 'string') return v;
  if (Array.isArray(v)) return (v as MapiValue[]).map(normalValue);
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(v as MapiStruct)) out[k] = normalValue((v as MapiStruct)[k]);
  return out;
}

export function normalizeMapiRecord(rec: MapiRecord): NormalRecord {
  return {
    format: rec.format,
    size: rec.size,
    truncated: rec.truncated,
    undecoded: rec.undecoded,
    value_budget_hit: rec.valueBudgetHit,
    warning: rec.warning,
    schema_sha256: rec.schemaDigest,
    frames: rec.frames.map((f) => ({
      index: f.index,
      id: f.id,
      name: f.name,
      decoded: f.decoded,
      length: f.length,
      value: f.value ? normalValue(f.value) : null,
      raw_hex: f.rawHex,
    })),
  };
}
