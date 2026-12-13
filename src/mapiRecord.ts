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
/** Default refusal size: the server's own record size limit (64 MiB,
 *  kDefaultRecordLimit) plus its kRecordReserveSlack (64 KiB). The server's
 *  limit counts the frames before the cut; a record cut there still gets two
 *  record.overflow markers and record.end written past it, so the file is a
 *  little longer than the limit (67108912 bytes in the local srcds
 *  verification, finding F9). With the bare 64 MiB here such a record was
 *  refused as oversize. A ranked map's record is far under either number
 *  (the biggest real one seen in the wave 3b evidence is under 1 MB). */
export const DEFAULT_MAX_BYTES = 64 * 1024 * 1024 + 64 * 1024;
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
  /** Build label. From API 0.8: "l4dsrc server.so standalone <40-hex commit>"
   *  ("+dirty" after the commit for an unclean tree), or a "commit unknown ..."
   *  / "commit unverified ..." text when the build stamp beside the image is
   *  missing or names another image. Before 0.8: the generic label only. */
  buildId?: string;
  map?: string;
  /** The booking / match id (mapi_match_id on the server console). Empty on a
   *  server with no booking and in every file before 0.8; undefined when the
   *  field is absent. */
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
  /** API 0.8: how many times this booking was started (1 the first time; 0
   *  with no match id). Undefined in a file written before 0.8. */
  attempt?: number;
  /** API 0.8: which map of the match this file is (1 = the first map started
   *  after the id was named; 0 with no match id, or for a map already running
   *  when the id was named). Undefined before 0.8. */
  mapOrdinal?: number;
}

/** One record.player_identity frame (API 0.8): who an entity handle is from
 *  `tick` on. A later frame for the same handle replaces it; handles are
 *  reused after a disconnect. */
export interface MapiPlayerIdentity {
  /** Position of the frame in the file. */
  index: number;
  tick: number;
  seq: number;
  /** The entity handle every other row uses for this player. */
  player: number;
  /** Decimal SteamID64. '0' for a bot and for a human whose id is not known
   *  yet (a later frame with cause `authorized` carries it). A string because
   *  the value is past the safe integer range. */
  steamId64: string;
  bot: boolean;
  /** 0 unassigned (also written at a disconnect), 1 spectator, 2 survivors, 3 infected. */
  team: number;
  /** Survivor character 0 to 3 on team 2, else 255. */
  character: number;
  /** record.identity_cause number and its name from the schema ('?' when the schema has none). */
  cause: number;
  causeName: string;
  name: string;
}

/** One record.round_start frame. `survivorSlot` (API 0.8) is the score slot
 *  the survivors hold this round (0 or 1; flips at the half-time swap; -1
 *  outside versus); undefined in a file written before 0.8. */
export interface MapiRoundStart {
  index: number;
  tick: number;
  /** 0-based half, as the record counts it. */
  half: number;
  round: number;
  survivorSlot?: number;
}

/**
 * Whether the file is a whole record. The rule is the C++ reader's
 * (RFile::completeness) and mapi-tools' (RecordFile.completeness), from
 * l4d-source order rec1, API 0.8:
 * - `complete`: the schema lists record.end (0x0C27), the last frame is a
 *   whole, decoded record.end, and its `frames` equals the number of frames
 *   before it (the schema and header frames count).
 * - `partial`: the schema lists record.end and that is not so: a file cut
 *   between frames, cut inside a frame, anything after the end frame, or a
 *   wrong count. `reasons` says which.
 * - `unknown`: the schema does not list record.end. The file was written
 *   before 0.8 and cannot say on its own whether it is whole.
 *
 * Nothing else decides the status. A whole 0.8 file may close with a round
 * still open (a level change mid-round) or after the size limit dropped
 * frames; those are listed in `notes`, as are the old hints for a pre-0.8
 * file (no header, an open round, a cut inside a frame).
 */
export interface MapiCompleteness {
  status: 'complete' | 'partial' | 'unknown';
  /** Why the file is not complete; empty for a complete file. */
  reasons: string[];
  /** Whether the schema lists record.end (false: a file from before API 0.8). */
  endMarker: boolean;
  /** record.end's reason of a complete file (record.end_reason: 1 map_end, 2 shutdown, 3 record_stop); -1 otherwise. */
  endReason: number;
  /** The reason's name from the schema; '' when there is no end reason. */
  endReasonName: string;
  /** The largest integer `tick` field of a decoded frame; -1 when none has one. */
  lastTick: number;
  /** Observations that do not decide the status. */
  notes: string[];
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

/** Bytes of the file head: the magic and the format word. */
export const MAPI_RECORD_HEAD_BYTES = 12;

function checkHead(data: Uint8Array): number {
  if (data.byteLength < MAPI_RECORD_HEAD_BYTES || Buffer.from(data.buffer, data.byteOffset, 8).toString('latin1') !== MAPI_RECORD_MAGIC) {
    throw new MapiRecordError('magic', 'not a match record (magic)');
  }
  const format = new DataView(data.buffer, data.byteOffset, data.byteLength).getUint32(8, true);
  if (format !== MAPI_RECORD_FORMAT) throw new MapiRecordError('format', `unknown record format ${format}`);
  return format;
}

/** The decoding state shared by the frames of one file: the schema once the
 *  first frame gave it, the value budget, and the two counters a caller reports. */
interface FrameState {
  schema: MapiSchema | null;
  schemaText: string;
  budget: { left: number };
  undecoded: number;
  valueBudgetHit: boolean;
}

/**
 * Decodes the whole frame that starts at `at` in `data` (the caller has
 * checked that all of it is there): `index` is its position in the file and
 * `fileOffset` the file offset of data[0]. The one place a frame is decoded,
 * for the whole-file reader and the incremental one alike.
 */
function decodeFrameAt(data: Uint8Array, at: number, index: number, fileOffset: number, st: FrameState): MapiFrame {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const id = view.getUint16(at, true);
  const len = view.getUint32(at + 2, true);
  const start = at + 6;
  const offset = fileOffset + start;
  const c = new Cursor(new DataView(data.buffer, data.byteOffset + start, len), st.budget);

  if (!st.schema) {
    const v = decodeValue(c, 'str', parseMapiSchema(''), 0);
    if (typeof v !== 'string') throw new MapiRecordError('schema', 'first frame is not the schema');
    const s = parseMapiSchema(v);
    if (s.records.get(id)?.name !== 'record.schema') throw new MapiRecordError('schema', 'first frame is not the schema');
    st.schema = s;
    st.schemaText = v;
    const value = newStruct();
    value.text = v;
    return { index, id, name: 'record.schema', decoded: true, offset, length: len, value, rawHex: '' };
  }

  const def = st.schema.records.get(id);
  const raw = () => toHex(new Uint8Array(data.buffer, data.byteOffset + start, Math.min(len, RAW_HEX_BYTES)));
  if (!def) return { index, id, name: '', decoded: false, offset, length: len, value: null, rawHex: raw() };
  const v = decodeFields(c, def.fields, st.schema, 0, true);
  if (v === FAIL) {
    st.undecoded++;
    if (st.budget.left <= 0) st.valueBudgetHit = true;
    return { index, id, name: def.name, decoded: false, offset, length: len, value: null, rawHex: raw() };
  }
  return { index, id, name: def.name, decoded: true, offset, length: len, value: v, rawHex: '' };
}

/**
 * Reads a whole record. Throws MapiRecordError when the file cannot be read
 * at all; a file cut mid-frame returns with `truncated` set.
 */
export function readMapiRecord(data: Uint8Array, opts: ReadMapiRecordOptions = {}): MapiRecord {
  const size = data.byteLength;
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
  if (size > maxBytes) throw new MapiRecordError('oversize', `record is ${size} bytes, over the ${maxBytes} byte limit`);
  const format = checkHead(data);
  const view = new DataView(data.buffer, data.byteOffset, size);

  const st: FrameState = { schema: null, schemaText: '', budget: { left: size * VALUES_PER_BYTE + VALUE_FLOOR }, undecoded: 0, valueBudgetHit: false };
  const frames: MapiFrame[] = [];
  let truncatedAt: number | null = null;
  let at = MAPI_RECORD_HEAD_BYTES;

  while (at < size) {
    const left = size - at;
    const len = left >= 6 ? view.getUint32(at + 2, true) : 0;
    if (left < 6 || left - 6 < len) {
      // A cut mid-frame: keep what came before it, never the cut frame.
      if (!st.schema) throw new MapiRecordError('schema', 'truncated schema frame');
      truncatedAt = at;
      break;
    }
    frames.push(decodeFrameAt(data, at, frames.length, 0, st));
    at += 6 + len;
  }
  const schema = st.schema;
  if (!schema) throw new MapiRecordError('no_schema', 'no schema frame');
  const { schemaText, undecoded, valueBudgetHit } = st;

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

/**
 * Incremental reader for a record that is still being written (the live
 * feed): bytes are pushed as they arrive, in file order, and every frame that
 * is whole comes back decoded by the same code readMapiRecord uses. The tail
 * of a frame that is not whole yet waits for the next push; nothing is ever
 * built from a cut frame.
 *
 * It keeps only the bytes of the unfinished frame, never the file. The value
 * budget grows with the bytes received (8 values a byte plus the floor, the
 * whole-file rule), and one frame may not be longer than `maxFrameBytes`, so
 * a length field that lies cannot make the reader buffer without bound.
 *
 * Throws MapiRecordError, as readMapiRecord does, for bad magic, an unknown
 * format, a first frame that is not the schema, and (code 'oversize') more
 * than `maxBytes` in all or a frame over `maxFrameBytes`. After a throw the
 * reader is dead: every later push throws the same error.
 */
export class MapiStreamReader {
  private pending: Buffer = Buffer.alloc(0);
  private st: FrameState = { schema: null, schemaText: '', budget: { left: VALUE_FLOOR }, undecoded: 0, valueBudgetHit: false };
  private consumed = 0;
  private count = 0;
  private headRead = false;
  private dead: MapiRecordError | null = null;
  private hdr: MapiRecordHeader | null = null;
  private readonly maxBytes: number;
  private readonly maxFrameBytes: number;

  constructor(opts: { maxBytes?: number; maxFrameBytes?: number } = {}) {
    this.maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
    this.maxFrameBytes = opts.maxFrameBytes ?? this.maxBytes;
  }

  /** Bytes received so far (the file offset the next push continues at). */
  get received(): number { return this.consumed + this.pending.length; }
  /** Bytes of whole frames decoded so far, the file head included. */
  get decodedBytes(): number { return this.consumed; }
  /** Bytes of a frame that is not whole yet. */
  get pendingBytes(): number { return this.pending.length; }
  /** Whole frames decoded so far (the schema frame counts). */
  get frames(): number { return this.count; }
  get schema(): MapiSchema | null { return this.st.schema; }
  get schemaText(): string { return this.st.schemaText; }
  /** record.header once its frame has arrived. */
  get header(): MapiRecordHeader | null { return this.hdr; }
  get undecoded(): number { return this.st.undecoded; }
  get valueBudgetHit(): boolean { return this.st.valueBudgetHit; }

  /** Takes the next bytes of the file and returns the frames they completed, in order. */
  push(chunk: Uint8Array): MapiFrame[] {
    if (this.dead) throw this.dead;
    try {
      return this.take(chunk);
    } catch (err) {
      if (err instanceof MapiRecordError) this.dead = err;
      throw err;
    }
  }

  private take(chunk: Uint8Array): MapiFrame[] {
    if (this.received + chunk.byteLength > this.maxBytes) {
      throw new MapiRecordError('oversize', `record is over the ${this.maxBytes} byte limit`);
    }
    this.st.budget.left += chunk.byteLength * VALUES_PER_BYTE;
    const add = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    const data = this.pending.length ? Buffer.concat([this.pending, add]) : add;
    const out: MapiFrame[] = [];
    let at = 0;
    if (!this.headRead) {
      // The magic is judged as soon as its bytes are there: garbage is refused on the first chunk.
      const have = Math.min(data.length, 8);
      if (data.toString('latin1', 0, have) !== MAPI_RECORD_MAGIC.slice(0, have)) throw new MapiRecordError('magic', 'not a match record (magic)');
      if (data.length < MAPI_RECORD_HEAD_BYTES) { this.pending = Buffer.from(data); return out; }
      checkHead(data);
      this.headRead = true;
      at = MAPI_RECORD_HEAD_BYTES;
    }
    while (data.length - at >= 6) {
      const len = data.readUInt32LE(at + 2);
      if (len > this.maxFrameBytes) throw new MapiRecordError('oversize', `a frame of ${len} bytes is over the ${this.maxFrameBytes} byte limit`);
      if (data.length - at - 6 < len) break;
      const f = decodeFrameAt(data, at, this.count, this.consumed, this.st);
      this.count++;
      if (!this.hdr && f.decoded && f.name === 'record.header' && f.value) this.hdr = headerOf(f.value);
      out.push(f);
      at += 6 + len;
    }
    this.consumed += at;
    // A copy: the caller's chunk is not kept alive, and may be reused by it.
    this.pending = Buffer.from(data.subarray(at));
    return out;
  }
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
    attempt: num(v.attempt),
    mapOrdinal: num(v.map_ordinal),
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

/** record.player_identity frames in file order (API 0.8; none in an older file). */
export function playerIdentities(rec: Pick<MapiRecord, 'frames' | 'schema'>): MapiPlayerIdentity[] {
  return framesNamed(rec, 'record.player_identity').map((f) => {
    const v = f.value!;
    const cause = num(v.cause) ?? 0;
    return {
      index: f.index, tick: num(v.tick) ?? 0, seq: num(v.seq) ?? 0, player: num(v.player) ?? HANDLE_NONE,
      steamId64: typeof v.steamid64 === 'bigint' ? v.steamid64.toString() : '0',
      bot: num(v.bot) === 1, team: num(v.team) ?? 0, character: num(v.character) ?? 255,
      cause, causeName: enumName(rec.schema, 'record.identity_cause', cause), name: str(v.name) ?? '',
    };
  });
}

/** The identity in force for each handle at `tick`: the latest frame for that
 *  handle with a tick at or before it (FOR-PUG section 3). */
export function identitiesAt(rec: Pick<MapiRecord, 'frames' | 'schema'>, tick: number): Map<number, MapiPlayerIdentity> {
  const out = new Map<number, MapiPlayerIdentity>();
  for (const id of playerIdentities(rec)) if (id.tick <= tick) out.set(id.player, id);
  return out;
}

/** record.round_start frames in file order. */
export function roundStarts(rec: Pick<MapiRecord, 'frames'>): MapiRoundStart[] {
  return framesNamed(rec, 'record.round_start').map((f) => {
    const v = f.value!;
    return defined<MapiRoundStart>({
      index: f.index, tick: num(v.tick) ?? 0, half: num(v.half) ?? 0, round: num(v.round) ?? 0, survivorSlot: num(v.survivor_slot),
    });
  });
}

/** The row that closes a file from API 0.8 on (api/record.toml, 0x0C27). */
export const END_ROW = 'record.end';
/** Field types the other readers hold as integers (a `tick` of another type never counts toward lastTick). */
const INT_TYPES = new Set(['u8', 'u16', 'u32', 'handle', 'i32', 'i64', 'u64']);

function completenessOf(frames: MapiFrame[], schema: MapiSchema, truncated: boolean, header: MapiRecordHeader | null): MapiCompleteness {
  const endMarker = [...schema.records.values()].some((r) => r.name === END_ROW);

  let lastTick = -1;
  const notes: string[] = [];
  let open: number | null = null;
  for (const f of frames) {
    if (!f.decoded || !f.value) continue;
    const t = f.value.tick;
    const tickType = schema.records.get(f.id)?.fields.find(([n]) => n === 'tick')?.[1];
    if (tickType !== undefined && INT_TYPES.has(tickType)) {
      const n = typeof t === 'bigint' ? Number(t) : typeof t === 'number' ? t : -1;
      if (n > lastTick) lastTick = n;
    }
    if (f.name === 'record.round_start') {
      if (open !== null) notes.push(`round started at tick ${open} has no record.round_end`);
      open = num(f.value.tick) ?? -1;
    } else if (f.name === 'record.round_end') {
      open = null;
    } else if (f.name === 'record.overflow') {
      notes.push(`the size limit dropped ${num(f.value.dropped_frames) ?? '?'} frames (record.overflow)`);
    }
  }
  if (open !== null) notes.push(`round started at tick ${open} has no record.round_end`);
  if (!header) notes.push('no record.header frame');
  // record.overflow is written twice (final 0, then final 1); keep one line per distinct note
  const uniqueNotes = [...new Set(notes)];

  if (!endMarker) {
    if (truncated) uniqueNotes.unshift('the file ends inside a frame');
    return {
      status: 'unknown',
      reasons: ['written before API 0.8 (the schema has no record.end row): the file alone cannot say whether it is whole'],
      endMarker, endReason: -1, endReasonName: '', lastTick, notes: uniqueNotes,
    };
  }

  const reasons: string[] = [];
  const before = frames.length - 1;
  const last = frames.length ? frames[frames.length - 1] : null;
  const count = last?.decoded && last.name === END_ROW ? last.value?.frames : undefined;
  if (truncated) reasons.push('the file ends inside a frame');
  if (!last || last.name !== END_ROW) {
    const at = frames.findIndex((f) => f.name === END_ROW);
    reasons.push(at >= 0
      ? `${before - at} frame(s) follow record.end (frame ${at}); it must be the last frame`
      : 'no record.end frame: the record was still being written, or the server died while writing it');
  } else if (!last.decoded) {
    reasons.push('the last frame is a record.end that does not decode');
  } else if (count !== before) {
    reasons.push(`record.end counts ${typeof count === 'number' ? count : 'no'} frames before it, the file has ${before}`);
  }
  const whole = reasons.length === 0;
  const endReason = whole ? num(last!.value!.reason) ?? -1 : -1;
  return {
    status: whole ? 'complete' : 'partial',
    reasons, endMarker,
    endReason,
    endReasonName: whole && endReason >= 0 ? enumName(schema, 'record.end_reason', endReason) : '',
    lastTick, notes: uniqueNotes,
  };
}

/** The C++ reader's one-line state (RFile::State), word for word:
 *  "complete, N frames, last tick T" / "partial, N frames, last tick T|none
 *  [(the last frame is cut)]" / "unknown (written before record.end, 0.8), N frames". */
export function mapiRecordState(rec: Pick<MapiRecord, 'frames' | 'truncated' | 'completeness'>): string {
  const c = rec.completeness;
  const n = rec.frames.length;
  if (c.status === 'complete') return `complete, ${n} frames, last tick ${c.lastTick}`;
  if (c.status === 'partial') return `partial, ${n} frames, last tick ${c.lastTick < 0 ? 'none' : c.lastTick}${rec.truncated ? ' (the last frame is cut)' : ''}`;
  return `unknown (written before record.end, 0.8), ${n} frames`;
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
