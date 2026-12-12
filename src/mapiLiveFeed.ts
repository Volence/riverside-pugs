import { createHash, randomBytes } from 'node:crypto';
import { MapiRecordError, MapiStreamReader, type MapiFrame, type MapiRecordHeader, type MapiValue } from './mapiRecord.js';
import { STAGE5_ENUM_FIELDS, STAGE5_ROWS, STAGE5_SKILL_NAMES, stage5EnumName, usercmdFlagNames } from './mapiStage5.js';

/**
 * The live feed of a match record that is still being written.
 *
 * A sidecar on the game box sends the growing `.mapirec.part` in chunks
 * (src/mapiLiveIngest.ts, POST /api/mapi/live-chunk). Each chunk is decoded
 * as it arrives (MapiStreamReader) and every whole frame becomes one JSON
 * event for the listeners of the match.
 *
 * Delay: 0 s by default (Ruling 685 c2: no artificial server or feed delay).
 * With delay 0 an event is handed to its listeners inside append(), before
 * append() returns: there is no timer, no queue and no tick of latency. A
 * delay may still be configured (`delayMs`, MAPI_LIVE_DELAY_MS); it is
 * strictly optional. With a delay D > 0 a public event is released when
 * BOTH its arrival time plus D has passed AND, while the file is still
 * growing, its tick is at least D / tick_interval behind the newest tick
 * received (a box that buffered a burst cannot leak it early). Every
 * failure of that rule releases less, never more.
 *
 * Audiences. With no delay the content rule is the only anti-ghosting
 * control, so it is an allow-list, not a block list:
 *
 *   public  the frames both teams already see happen: round start and end,
 *           match phase, player identity, the 18 skill events, the round
 *           stat rows and totals, pin start and end, record.overflow and
 *           record.end. Of record.header only the map, the match id, the
 *           API version and the tick interval. A row this file does not
 *           list (a later API's, another stage's) is NOT public.
 *   admin   every frame as decoded, record.usercmd_window and any row that
 *           did not decode included; never delayed. Nothing here routes the
 *           admin audience to the network: that belongs behind the site
 *           login.
 *
 * One feed per match, named to viewers by a random public id (the match id
 * is no secret, but a public id cannot be guessed ahead of the match). A
 * feed holds the files of its slots (attempt, map ordinal, half); a round
 * that restarts is a new file with a later `fileStarted` and takes the
 * slot over. Everything is in memory: a site restart drops the feeds, and
 * the sidecar's next chunk gets 409 with stored length 0 and starts over.
 */

export const LIVE_DEFAULT_DELAY_MS = 0;
export const LIVE_MAX_DELAY_MS = 10 * 60_000;
export const LIVE_FILE_MAX_BYTES = 16 * 1024 * 1024;
export const LIVE_RING_EVENTS = 4096;
export const LIVE_MAX_MATCHES = 16;
export const LIVE_IDLE_MS = 15 * 60_000;

export type LiveAudience = 'public' | 'admin';

export type LiveJson = null | boolean | number | string | LiveJson[] | { [k: string]: LiveJson };

export interface LiveEvent {
  /** The cursor: grows by one for every frame of the match, so a public listener sees gaps. */
  n: number;
  /** The slot and file the frame is from. */
  attempt: number;
  mapOrdinal: number;
  half: 1 | 2;
  fileStarted: number;
  /** The frame's position in its file (-1 for an event the feed itself makes). */
  index: number;
  id: number;
  name: string;
  tick: number | null;
  /** Wall time (ms) at which the site had the frame. */
  at: number;
  /** The frame's fields in JSON normal form (a 64 bit number is a decimal string). Null: not decoded. */
  v: { [k: string]: LiveJson } | null;
  /** Names of the enum fields of a Stage 5 row, e.g. { weapon: 'shotgun' }. */
  names?: { [field: string]: string | string[] };
  /** Admin only: the first bytes of a frame that did not decode. */
  rawHex?: string;
}

export interface LiveSlot { matchId: number; attempt: number; mapOrdinal: number; half: 1 | 2 }

export interface LiveChunk extends LiveSlot {
  box: string;
  fileStarted: number;
  offset: number;
  sha256: string;
  bytes: Uint8Array;
}

export type LiveAppend =
  | { ok: true; duplicate: boolean; stored: number; frames: number; publicId: string; ended: boolean }
  | { ok: false; code: 'offset' | 'sha' | 'unreadable' | 'ended' | 'stale_file' | 'other_box' | 'refused' | 'dead'; stored: number; error: string; recordCode?: string };

/** Called for each frame of a chunk before any of them is published; a string refuses the chunk and ends the file. */
export type LiveGuard = (file: { header: MapiRecordHeader | null; slot: LiveSlot }, frames: readonly MapiFrame[]) => string | null;

export interface LiveFeedOptions {
  /** Public delay in ms. Default 0: none. */
  delayMs?: number;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (t: unknown) => void;
  ringEvents?: number;
  maxMatches?: number;
  fileMaxBytes?: number;
  idleMs?: number;
  newPublicId?: () => string;
}

export interface LiveFeedInfo {
  publicId: string;
  matchId: number;
  startedAt: number;
  lastAt: number;
  map: string | null;
  files: { attempt: number; mapOrdinal: number; half: 1 | 2; fileStarted: number; bytes: number; frames: number; ended: boolean }[];
  /** The cursor of the newest event published to the public. */
  cursor: number;
}

const PUBLIC_CORE = ['record.round_start', 'record.round_end', 'record.match_phase_change', 'record.player_identity', 'record.match_identity', 'record.overflow', 'record.end'];
const PUBLIC_STAGE5 = STAGE5_ROWS.map((r) => r.name).filter((n) => n !== 'record.usercmd_window');

/** The rows a public listener may see whole. record.header is public in a cut form only. */
export const LIVE_PUBLIC_ROWS: ReadonlySet<string> = new Set([...PUBLIC_CORE, ...PUBLIC_STAGE5]);
/** What of record.header is public. */
export const LIVE_PUBLIC_HEADER_FIELDS = ['api_version', 'map', 'match_id', 'tick_interval'] as const;

export function liveRowIsPublic(name: string): boolean {
  return name === 'record.header' || LIVE_PUBLIC_ROWS.has(name);
}

function json(v: MapiValue): LiveJson {
  if (typeof v === 'bigint') return v.toString();
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string') return v;
  if (Array.isArray(v)) return (v as MapiValue[]).map(json);
  const o: { [k: string]: LiveJson } = {};
  for (const [k, x] of Object.entries(v as { [f: string]: MapiValue })) o[k] = json(x);
  return o;
}

function enumNames(name: string, v: { [k: string]: LiveJson }): LiveEvent['names'] {
  let out: LiveEvent['names'];
  for (const [field, x] of Object.entries(v)) {
    const en = STAGE5_ENUM_FIELDS[`${name}.${field}`];
    if (!en || typeof x !== 'number') continue;
    (out ??= {})[field] = en === 'record.usercmd_window_flag' ? usercmdFlagNames(x) : stage5EnumName(en, x);
  }
  return out;
}

interface Held { ev: LiveEvent; releaseAt: number }

class LiveFile {
  readonly reader: MapiStreamReader;
  readonly chunks: { offset: number; length: number; sha256: string }[] = [];
  ended = false;
  dead: string | null = null;
  newestTick = -1;
  constructor(readonly slot: LiveSlot, readonly box: string, readonly fileStarted: number, maxBytes: number) {
    this.reader = new MapiStreamReader({ maxBytes });
  }
  get stored(): number { return this.reader.received; }
  get tickInterval(): number {
    const t = this.reader.header?.tickInterval;
    return typeof t === 'number' && t > 0 ? t : 0;
  }
}

type Listener = (ev: LiveEvent) => void;

class LiveMatch {
  readonly files = new Map<string, LiveFile>();
  readonly listeners: Record<LiveAudience, Set<Listener>> = { public: new Set(), admin: new Set() };
  /** The newest events of each audience, for a listener that joins late. */
  readonly ring: Record<LiveAudience, LiveEvent[]> = { public: [], admin: [] };
  /** Kept past the ring: the header, the last round start and each player's last identity. */
  readonly sticky: Record<LiveAudience, Map<string, LiveEvent>> = { public: new Map(), admin: new Map() };
  readonly held: Held[] = [];
  timer: unknown = null;
  n = 0;
  publicCursor = 0;
  lastAt: number;
  constructor(readonly matchId: number, readonly publicId: string, readonly startedAt: number) { this.lastAt = startedAt; }
}

const slotOf = (s: LiveSlot) => `${s.attempt}:${s.mapOrdinal}:${s.half}`;

export class MapiLiveFeed {
  readonly delayMs: number;
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (t: unknown) => void;
  private readonly ringEvents: number;
  private readonly maxMatches: number;
  private readonly fileMaxBytes: number;
  private readonly idleMs: number;
  private readonly newPublicId: () => string;
  private readonly matches = new Map<number, LiveMatch>();
  private readonly byPublicId = new Map<string, LiveMatch>();

  constructor(o: LiveFeedOptions = {}) {
    const d = o.delayMs ?? LIVE_DEFAULT_DELAY_MS;
    if (!Number.isFinite(d) || d < 0 || d > LIVE_MAX_DELAY_MS) throw new RangeError(`live feed: delayMs must be 0 to ${LIVE_MAX_DELAY_MS}, got ${d}`);
    this.delayMs = Math.floor(d);
    this.now = o.now ?? Date.now;
    this.setTimer = o.setTimer ?? ((fn, ms) => { const t = setTimeout(fn, ms); t.unref?.(); return t; });
    this.clearTimer = o.clearTimer ?? ((t) => clearTimeout(t as NodeJS.Timeout));
    this.ringEvents = o.ringEvents ?? LIVE_RING_EVENTS;
    this.maxMatches = o.maxMatches ?? LIVE_MAX_MATCHES;
    this.fileMaxBytes = o.fileMaxBytes ?? LIVE_FILE_MAX_BYTES;
    this.idleMs = o.idleMs ?? LIVE_IDLE_MS;
    this.newPublicId = o.newPublicId ?? (() => randomBytes(12).toString('base64url'));
  }

  /** Bytes the site holds of this file (0: none, or another file of the slot). The offset a sidecar resumes at. */
  stored(c: Pick<LiveChunk, 'matchId' | 'attempt' | 'mapOrdinal' | 'half' | 'fileStarted' | 'box'>): number {
    const f = this.matches.get(c.matchId)?.files.get(slotOf(c));
    return f && f.fileStarted === c.fileStarted && f.box === c.box ? f.stored : 0;
  }

  /**
   * Takes the next chunk of a file. The file keeps an exact prefix: a chunk
   * is appended only at the stored length. A chunk the site already has
   * (same offset, length and sha256 as one it took) is a duplicate and
   * changes nothing. The checks run in the protocol's order: the slot's
   * box and file, the offset, the duplicate, the body against its sha256,
   * then the decode. `guard` sees the chunk's frames before any is
   * published and may refuse them (a record naming another match).
   */
  append(c: LiveChunk, guard?: LiveGuard): LiveAppend {
    const at = this.now();
    this.sweep(at);
    let m = this.matches.get(c.matchId);
    const key = slotOf(c);
    let f = m?.files.get(key);
    if (f && f.box !== c.box) return { ok: false, code: 'other_box', stored: 0, error: 'this slot is fed by another server box' };
    if (f && c.fileStarted < f.fileStarted) return { ok: false, code: 'stale_file', stored: 0, error: 'a later file of this slot is being fed' };
    if (f && c.fileStarted === f.fileStarted) {
      const len = c.bytes.byteLength;
      if (c.offset + len <= f.stored && f.chunks.some((k) => k.offset === c.offset && k.length === len && k.sha256 === c.sha256)) {
        return { ok: true, duplicate: true, stored: f.stored, frames: 0, publicId: m!.publicId, ended: f.ended };
      }
      if (f.dead) return { ok: false, code: 'dead', stored: f.stored, error: f.dead };
      if (c.offset !== f.stored) return { ok: false, code: 'offset', stored: f.stored, error: 'the chunk does not continue the stored bytes' };
      if (f.ended) return { ok: false, code: 'ended', stored: f.stored, error: 'the record has ended (record.end): nothing follows it' };
    } else {
      // A new file: of a new slot, or a later file of a slot (a restarted round).
      if (c.offset !== 0) return { ok: false, code: 'offset', stored: 0, error: 'the site has no bytes of this file: start at offset 0' };
      f = new LiveFile({ matchId: c.matchId, attempt: c.attempt, mapOrdinal: c.mapOrdinal, half: c.half }, c.box, c.fileStarted, this.fileMaxBytes);
    }
    const isNew = m?.files.get(key) !== f;
    if (createHash('sha256').update(c.bytes).digest('hex') !== c.sha256.toLowerCase()) {
      return { ok: false, code: 'sha', stored: isNew ? 0 : f.stored, error: 'the body does not match its sha256' };
    }

    let frames: MapiFrame[];
    try {
      frames = f.reader.push(c.bytes);
    } catch (err) {
      if (!(err instanceof MapiRecordError)) throw err;
      // A first chunk that is no record is forgotten whole, so the sidecar can start over; a later one ends the file.
      if (!isNew) f.dead = `unreadable record: ${err.message}`;
      return { ok: false, code: 'unreadable', stored: isNew ? 0 : f.stored, error: `unreadable record: ${err.message}`, recordCode: err.code };
    }
    const refused = guard?.({ header: f.reader.header, slot: f.slot }, frames) ?? null;
    if (refused !== null) {
      if (!isNew) f.dead = refused;
      return { ok: false, code: 'refused', stored: isNew ? 0 : f.stored, error: refused };
    }

    if (!m) {
      m = new LiveMatch(c.matchId, this.newPublicId(), at);
      this.matches.set(c.matchId, m);
      this.byPublicId.set(m.publicId, m);
      this.evict(m);
    }
    m.lastAt = at;
    if (isNew) {
      m.files.set(key, f);
      this.publish(m, f, { index: -1, id: 0, name: 'live.file_start', tick: null, v: { attempt: c.attempt, map_ordinal: c.mapOrdinal, half: c.half, file_started: c.fileStarted } }, at, true);
    }
    f.chunks.push({ offset: c.offset, length: c.bytes.byteLength, sha256: c.sha256 });
    for (const fr of frames) {
      const tick = typeof fr.value?.tick === 'number' ? fr.value.tick : null;
      if (tick !== null && tick > f.newestTick) f.newestTick = tick;
      if (fr.decoded && fr.name === 'record.end') f.ended = true;
      const v = fr.decoded && fr.value ? (json(fr.value) as { [k: string]: LiveJson }) : null;
      this.publish(m, f, { index: fr.index, id: fr.id, name: fr.name, tick, v, rawHex: fr.decoded ? undefined : fr.rawHex }, at, fr.decoded);
    }
    this.release(m);
    return { ok: true, duplicate: false, stored: f.stored, frames: frames.length, publicId: m.publicId, ended: f.ended };
  }

  private publish(m: LiveMatch, f: LiveFile, e: Pick<LiveEvent, 'index' | 'id' | 'name' | 'tick' | 'v' | 'rawHex'>, at: number, decoded: boolean): void {
    const base = { n: ++m.n, attempt: f.slot.attempt, mapOrdinal: f.slot.mapOrdinal, half: f.slot.half, fileStarted: f.fileStarted, index: e.index, id: e.id, name: e.name, tick: e.tick, at };
    const names = e.v ? enumNames(e.name, e.v) : undefined;
    const admin: LiveEvent = { ...base, v: e.v, ...(names ? { names } : {}), ...(e.rawHex !== undefined ? { rawHex: e.rawHex } : {}) };
    this.deliver(m, 'admin', admin);
    if (!decoded || !e.v) return;
    let pub: LiveEvent | null = null;
    if (e.name === 'live.file_start' || LIVE_PUBLIC_ROWS.has(e.name)) pub = { ...base, v: e.v, ...(names ? { names } : {}) };
    else if (e.name === 'record.header') {
      const cut: { [k: string]: LiveJson } = {};
      for (const k of LIVE_PUBLIC_HEADER_FIELDS) if (k in e.v) cut[k] = e.v[k];
      pub = { ...base, v: cut };
    }
    if (!pub) return;
    if (this.delayMs === 0) this.deliver(m, 'public', pub);
    else m.held.push({ ev: pub, releaseAt: at + this.delayMs });
  }

  private deliver(m: LiveMatch, audience: LiveAudience, ev: LiveEvent): void {
    const ring = m.ring[audience];
    ring.push(ev);
    if (ring.length > this.ringEvents) ring.splice(0, ring.length - this.ringEvents);
    const sticky = ev.name === 'record.header' || ev.name === 'record.round_start' || ev.name === 'live.file_start' ? `${ev.name}@${ev.attempt}:${ev.mapOrdinal}:${ev.half}`
      : ev.name === 'record.player_identity' && typeof ev.v?.player === 'number' ? `id@${ev.v.player}` : null;
    if (sticky) m.sticky[audience].set(sticky, ev);
    if (audience === 'public') m.publicCursor = ev.n;
    for (const fn of [...m.listeners[audience]]) {
      try { fn(ev); } catch { /* one listener's failure is not the feed's */ }
    }
  }

  /** Releases the held public events whose time has come (delay > 0 only) and arms the timer for the next. */
  private release(m: LiveMatch): void {
    if (this.delayMs === 0) return;
    const now = this.now();
    while (m.held.length > 0) {
      const h = m.held[0];
      if (h.releaseAt > now) break;
      const f = m.files.get(`${h.ev.attempt}:${h.ev.mapOrdinal}:${h.ev.half}`);
      // The tick rule holds only while the file still grows and says how long a tick is.
      if (f && f.fileStarted === h.ev.fileStarted && !f.ended && h.ev.tick !== null && f.tickInterval > 0
        && h.ev.tick > f.newestTick - this.delayMs / 1000 / f.tickInterval) break;
      m.held.shift();
      this.deliver(m, 'public', h.ev);
    }
    if (m.timer !== null) { this.clearTimer(m.timer); m.timer = null; }
    if (m.held.length > 0 && m.held[0].releaseAt > now) {
      m.timer = this.setTimer(() => { m.timer = null; this.release(m); }, m.held[0].releaseAt - now);
    }
  }

  /**
   * Listens to a match by its public id. The listener first gets, in order
   * and before subscribe() returns, what a late joiner needs: the kept
   * frames (header, round start, identities) and the newest events after
   * cursor `after` (default 0: all the ring holds). Null: no such feed.
   */
  subscribe(publicId: string, audience: LiveAudience, fn: Listener, after = 0): (() => void) | null {
    const m = this.byPublicId.get(publicId);
    if (!m) return null;
    for (const ev of this.replay(m, audience, after)) {
      try { fn(ev); } catch { /* as in deliver(): a listener's failure is its own */ }
    }
    m.listeners[audience].add(fn);
    return () => { m.listeners[audience].delete(fn); };
  }

  private replay(m: LiveMatch, audience: LiveAudience, after: number): LiveEvent[] {
    const ring = m.ring[audience];
    const first = ring.length > 0 ? ring[0].n : Infinity;
    // Kept frames older than the ring, only for a listener that has not seen them.
    const kept = [...m.sticky[audience].values()].filter((e) => e.n > after && e.n < first).sort((a, b) => a.n - b.n);
    return [...kept, ...ring.filter((e) => e.n > after)];
  }

  /** The events a late joiner would get, without listening (a polling client). */
  events(publicId: string, audience: LiveAudience, after = 0): { events: LiveEvent[]; cursor: number } | null {
    const m = this.byPublicId.get(publicId);
    if (!m) return null;
    const events = this.replay(m, audience, after);
    return { events, cursor: events.length > 0 ? events[events.length - 1].n : Math.max(after, 0) };
  }

  publicIdOf(matchId: number): string | null { return this.matches.get(matchId)?.publicId ?? null; }

  list(): LiveFeedInfo[] {
    this.sweep(this.now());
    return [...this.matches.values()].sort((a, b) => a.matchId - b.matchId).map((m) => this.infoOf(m));
  }

  info(publicId: string): LiveFeedInfo | null {
    const m = this.byPublicId.get(publicId);
    return m ? this.infoOf(m) : null;
  }

  private infoOf(m: LiveMatch): LiveFeedInfo {
    let map: string | null = null;
    const files = [...m.files.values()].map((f) => {
      map = f.reader.header?.map ?? map;
      return { attempt: f.slot.attempt, mapOrdinal: f.slot.mapOrdinal, half: f.slot.half, fileStarted: f.fileStarted, bytes: f.stored, frames: f.reader.frames, ended: f.ended };
    });
    return { publicId: m.publicId, matchId: m.matchId, startedAt: m.startedAt, lastAt: m.lastAt, map, files, cursor: m.publicCursor };
  }

  has(publicId: string): boolean { return this.byPublicId.has(publicId); }

  /** Ends a match's feed: its listeners get nothing more and its public id stops answering. */
  drop(matchId: number): boolean {
    const m = this.matches.get(matchId);
    if (!m) return false;
    if (m.timer !== null) this.clearTimer(m.timer);
    m.listeners.public.clear();
    m.listeners.admin.clear();
    this.matches.delete(matchId);
    this.byPublicId.delete(m.publicId);
    return true;
  }

  /** Drops the feeds nothing has fed for idleMs. */
  sweep(now: number = this.now()): number {
    let n = 0;
    for (const m of [...this.matches.values()]) if (now - m.lastAt > this.idleMs && this.drop(m.matchId)) n++;
    return n;
  }

  private evict(keep: LiveMatch): void {
    while (this.matches.size > this.maxMatches) {
      let oldest: LiveMatch | null = null;
      for (const m of this.matches.values()) if (m !== keep && (!oldest || m.lastAt < oldest.lastAt)) oldest = m;
      if (!oldest) return;
      this.drop(oldest.matchId);
    }
  }

  close(): void {
    for (const id of [...this.matches.keys()]) this.drop(id);
  }
}

/** The skill rows, for a consumer that filters a ticker. */
export const LIVE_SKILL_ROWS: readonly string[] = STAGE5_SKILL_NAMES;
