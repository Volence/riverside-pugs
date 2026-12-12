import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { get } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { openDb } from '../src/db.js';
import { BoxKeyring, boxSignatureHeader } from '../src/mapiBoxKeys.js';
import { LIVE_PUBLIC_ROWS, MapiLiveFeed, liveRowIsPublic, type LiveChunk, type LiveEvent } from '../src/mapiLiveFeed.js';
import { LIVE_CHUNK_MAX_BYTES, LIVE_ROUTE, liveSigningString, mapiLiveRoutes, type LiveChunkHeaders, type LiveRouteOptions } from '../src/mapiLiveIngest.js';
import { STAGE5_ROWS, PIN_KIND, SKILL_WEAPON, STATS_CAUSE, USERCMD_FLAG } from '../src/mapiStage5.js';
import { buildServer } from '../src/server.js';
import { stubOrchestrator } from './helpers.js';
import { endFrame, frame, matchIdentity, playerIdentity, roundEnd, roundStart } from './helpers/mapiRecordBuild.js';
import { buildStage5Record, phase, s5 } from './helpers/mapiStage5Build.js';

/**
 * The live feed: a record still being written, decoded as its bytes arrive
 * and handed to listeners with no delay (Ruling 685 c2), each chunk signed
 * with the box's own secret (Ruling 686 c).
 */

const MAP = 'l4d_vs_hospital01_apartment';
const ALICE = 0x00100001, CAROL = 0x00100003;
const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');

/** A small whole record: 12 frames after the schema and the header. */
function story(matchId = '4242'): Buffer {
  return buildStage5Record({
    header: { matchId, map: MAP },
    frames: [
      playerIdentity(900, { player: ALICE, steamId64: 76561198000000001n, team: 2, name: 'Alice', cause: 1 }),
      playerIdentity(900, { player: CAROL, steamId64: 76561198000000003n, team: 3, name: 'Carol', cause: 1 }),
      roundStart(1000, 0),
      phase(1000, 4, 2),
      s5('record.skill_skeet', 1100, { shooter: ALICE, hunter: CAROL, weapon: SKILL_WEAPON.shotgun, shots: 1, damage: 250 }),
      s5('record.pin_start', 1200, { kind: PIN_KIND.pounce, attacker: CAROL, victim: ALICE, attacker_class: 3 }),
      s5('record.usercmd_window', 1228, { player: ALICE, window_ticks: 128, cmds: 128, ping_ms: 40, flags: USERCMD_FLAG.burst | USERCMD_FLAG.stall }),
      s5('record.pin_end', 1300, { kind: PIN_KIND.pounce, attacker: CAROL, victim: ALICE, attacker_class: 3, reason: 1, by: ALICE, start_tick: 1200, length_ticks: 100 }),
      s5('record.player_round_stats', 3000, { player: ALICE, slot: 1, team: 2, cause: STATS_CAUSE.round_end, common_kills: 7, skeets: 1 }),
      s5('record.round_stats', 3000, { cause: STATS_CAUSE.round_end, players: 1, round_ticks: 2001, common_kills: 7 }),
      roundEnd(3000),
    ],
  });
}

/** Where each frame of a record begins, and the file's length last. */
function frameStarts(file: Buffer): number[] {
  const out: number[] = [];
  let at = 12;
  while (at + 6 <= file.length) { out.push(at); at += 6 + file.readUInt32LE(at + 2); }
  out.push(file.length);
  return out;
}
/** The file up to and including its header frame (the schema is frame 0). */
const afterHeader = (file: Buffer) => frameStarts(file)[2];

const SLOT = { matchId: 4242, attempt: 1, mapOrdinal: 0, half: 1 as const };
const chunk = (bytes: Uint8Array, offset: number, o: Partial<LiveChunk> = {}): LiveChunk =>
  ({ ...SLOT, box: 'riverside-1', fileStarted: 1765540000, offset, sha256: sha(bytes), bytes, ...o });

/** Feeds a file in pieces of `size` bytes; returns the feed's answers. */
function feedAll(feed: MapiLiveFeed, file: Buffer, size: number, o: Partial<LiveChunk> = {}) {
  const out = [];
  for (let at = 0; at < file.length; at += size) out.push(feed.append(chunk(file.subarray(at, Math.min(file.length, at + size)), at, o)));
  return out;
}
const noTimer = { setTimer: () => { throw new Error('a 0 s feed must set no timer'); }, clearTimer: () => {} };

describe('MapiLiveFeed: 0 s delivery', () => {
  it('hands every frame to its listeners inside append(), with no timer and no queue', () => {
    const file = story();
    let clock = 1_000_000;
    const feed = new MapiLiveFeed({ now: () => clock, ...noTimer });
    expect(feed.delayMs).toBe(0);
    // the first chunk: the file head, the schema and the header
    const head = afterHeader(file);
    const first = feed.append(chunk(file.subarray(0, head), 0));
    expect(first).toMatchObject({ ok: true, duplicate: false, stored: head, frames: 2, ended: false });
    if (!first.ok) throw new Error('unreachable');
    const seen: LiveEvent[] = [];
    const off = feed.subscribe(first.publicId, 'public', (e) => seen.push(e));
    expect(off).not.toBeNull();
    const before = seen.length;
    clock += 7;
    const rest = feed.append(chunk(file.subarray(head), head));
    // delivered before append() returned: nothing waited for a timer or a later turn
    expect(rest).toMatchObject({ ok: true, frames: 12, ended: true, stored: file.length });
    const live = seen.slice(before);
    expect(live.map((e) => e.name)).toEqual([
      'record.player_identity', 'record.player_identity', 'record.round_start', 'record.match_phase_change', 'record.skill_skeet',
      'record.pin_start', 'record.pin_end', 'record.player_round_stats', 'record.round_stats', 'record.round_end', 'record.end',
    ]);
    // the arrival time is the append's, the delay is nothing
    expect(live.every((e) => e.at === clock)).toBe(true);
    expect(live[4]).toMatchObject({ name: 'record.skill_skeet', tick: 1100, attempt: 1, mapOrdinal: 0, half: 1, v: { shooter: ALICE, hunter: CAROL, weapon: 1, damage: 250 }, names: { weapon: 'shotgun' } });
    expect(live[6]).toMatchObject({ name: 'record.pin_end', v: { length_ticks: 100 }, names: { kind: 'pounce', reason: 'cleared_by_shove' } });
    expect(live[0].v).toMatchObject({ steamid64: '76561198000000001', name: 'Alice' });
    off!();
  });

  it('decodes the same events however the bytes are cut, one byte at a time included', () => {
    const file = story();
    const names = (size: number) => {
      const feed = new MapiLiveFeed(noTimer);
      const res = feedAll(feed, file, size);
      expect(res.every((r) => r.ok), `size ${size}`).toBe(true);
      const last = res[res.length - 1];
      if (!last.ok) throw new Error('unreachable');
      expect(last.stored).toBe(file.length);
      return feed.events(last.publicId, 'admin')!.events.map((e) => [e.name, e.index, e.tick]);
    };
    const whole = names(file.length);
    expect(whole).toHaveLength(15); // live.file_start, then the file's 14 frames
    for (const size of [1, 7, 64, 1000, 4096]) expect(names(size), `size ${size}`).toEqual(whole);
  });

  it('the public audience is an allow-list: no usercmd telemetry, a cut header, no row it does not list', () => {
    const custom = frame(0x1705, Buffer.alloc(0));
    const whole = story();
    const file = Buffer.concat([whole.subarray(0, frameStarts(whole)[13]), custom]); // in place of record.end
    const feed = new MapiLiveFeed(noTimer);
    const res = feed.append(chunk(file, 0));
    if (!res.ok) throw new Error(JSON.stringify(res));
    const pub = feed.events(res.publicId, 'public')!.events;
    const adm = feed.events(res.publicId, 'admin')!.events;
    expect(pub.some((e) => e.name === 'record.usercmd_window')).toBe(false);
    expect(pub.some((e) => e.name === 'record.schema')).toBe(false);
    expect(pub.some((e) => e.id === 0x1705)).toBe(false);
    expect(adm.find((e) => e.name === 'record.usercmd_window')).toMatchObject({ v: { cmds: 128, ping_ms: 40 }, names: { flags: ['burst', 'stall'] } });
    expect(adm.some((e) => e.id === 0x1705)).toBe(true);
    // record.header: four fields for the public, the whole frame for an admin
    const header = pub.find((e) => e.name === 'record.header')!;
    expect(header.v).toEqual({ api_version: '0.8', map: MAP, match_id: '4242', tick_interval: expect.any(Number) });
    expect(Object.keys(adm.find((e) => e.name === 'record.header')!.v!)).toContain('rules');
    // the cursor is shared: the public sees gaps where admin-only frames are
    expect(pub.map((e) => e.n).every((n) => adm.some((a) => a.n === n))).toBe(true);
    expect(adm.length).toBeGreaterThan(pub.length);
  });

  it('the allow-list names every Stage 5 row but usercmd_window, and nothing by default', () => {
    for (const r of STAGE5_ROWS) expect(LIVE_PUBLIC_ROWS.has(r.name), r.name).toBe(r.name !== 'record.usercmd_window');
    for (const no of ['record.usercmd_window', 'record.schema', 'record.spawn_class_choose', 'record.ghost_materialize', 'record.client_net_sample', 'something.new']) {
      expect(liveRowIsPublic(no), no).toBe(false);
    }
    expect(liveRowIsPublic('record.header')).toBe(true);
  });

  it('a late joiner gets what the feed holds, then the live events; a cursor skips what it has', () => {
    const file = story();
    const feed = new MapiLiveFeed({ ...noTimer, ringEvents: 4 });
    const cut = file.length - 60;
    const res = feed.append(chunk(file.subarray(0, cut), 0));
    if (!res.ok) throw new Error('unreachable');
    const late: LiveEvent[] = [];
    feed.subscribe(res.publicId, 'public', (e) => late.push(e));
    // the ring holds 4; the header, the file start, the round start and both identities are kept past it
    const names = late.map((e) => e.name);
    expect(names.slice(0, 5)).toEqual(['live.file_start', 'record.header', 'record.player_identity', 'record.player_identity', 'record.round_start']);
    expect(names.slice(5)).toHaveLength(4);
    expect(late.map((e) => e.n)).toEqual([...late.map((e) => e.n)].sort((a, b) => a - b));
    const cursor = late[late.length - 1].n;
    feed.append(chunk(file.subarray(cut), cut));
    expect(late[late.length - 1].name).toBe('record.end');
    const resumed = feed.events(res.publicId, 'public', cursor)!;
    expect(resumed.events.every((e) => e.n > cursor)).toBe(true);
    expect(resumed.events.map((e) => e.name)).toEqual(late.filter((e) => e.n > cursor).map((e) => e.name));
    expect(resumed.cursor).toBe(late[late.length - 1].n);
    expect(feed.events('no-such-feed', 'public')).toBeNull();
    expect(feed.subscribe('no-such-feed', 'public', () => {})).toBeNull();
  });

  it('a listener that throws does not stop the feed or the other listeners', () => {
    const file = story();
    const feed = new MapiLiveFeed(noTimer);
    const first = feed.append(chunk(file.subarray(0, 100), 0));
    if (!first.ok) throw new Error('unreachable');
    let n = 0;
    feed.subscribe(first.publicId, 'public', () => { throw new Error('bad listener'); });
    feed.subscribe(first.publicId, 'public', () => { n++; });
    expect(feed.append(chunk(file.subarray(100), 100))).toMatchObject({ ok: true, ended: true });
    expect(n).toBeGreaterThan(5);
  });
});

describe('MapiLiveFeed: an exact prefix, one file a slot', () => {
  const file = story();

  it('appends only at the stored length and answers a repeat as a duplicate', () => {
    const feed = new MapiLiveFeed(noTimer);
    expect(feed.append(chunk(file.subarray(500, 900), 500))).toEqual({ ok: false, code: 'offset', stored: 0, error: 'the site has no bytes of this file: start at offset 0' });
    const a = feed.append(chunk(file.subarray(0, 500), 0));
    expect(a).toMatchObject({ ok: true, stored: 500 });
    expect(feed.stored(chunk(file, 0))).toBe(500);
    // a gap, and an overlap with other bounds: the sidecar is told where to resume
    expect(feed.append(chunk(file.subarray(600, 900), 600))).toMatchObject({ ok: false, code: 'offset', stored: 500 });
    expect(feed.append(chunk(file.subarray(400, 900), 400))).toMatchObject({ ok: false, code: 'offset', stored: 500 });
    // the same chunk again (a retry whose answer was lost)
    expect(feed.append(chunk(file.subarray(0, 500), 0))).toMatchObject({ ok: true, duplicate: true, stored: 500, frames: 0 });
    // the same place with other bytes is no duplicate
    const other = Buffer.from(file.subarray(0, 500));
    other[499] ^= 1;
    expect(feed.append(chunk(other, 0))).toMatchObject({ ok: false, code: 'offset', stored: 500 });
    expect(feed.append(chunk(file.subarray(500), 500))).toMatchObject({ ok: true, stored: file.length, ended: true });
  });

  it('checks the body against its sha256 before it decodes anything', () => {
    const feed = new MapiLiveFeed(noTimer);
    expect(feed.append(chunk(file.subarray(0, 500), 0, { sha256: 'ab'.repeat(32) }))).toMatchObject({ ok: false, code: 'sha', stored: 0 });
    expect(feed.list()).toEqual([]);
    feed.append(chunk(file.subarray(0, 500), 0));
    expect(feed.append(chunk(file.subarray(500), 500, { sha256: 'ab'.repeat(32) }))).toMatchObject({ ok: false, code: 'sha', stored: 500 });
    expect(feed.append(chunk(file.subarray(500), 500))).toMatchObject({ ok: true, ended: true });
  });

  it('first bytes that are no record are refused and forgotten; garbage later ends the file', () => {
    const feed = new MapiLiveFeed(noTimer);
    expect(feed.append(chunk(Buffer.from('not a record at all'), 0))).toMatchObject({ ok: false, code: 'unreadable', stored: 0, recordCode: 'magic' });
    expect(feed.list()).toEqual([]);
    // a record whose first frame is not the schema
    const noSchema = Buffer.concat([file.subarray(0, 12), roundStart(1, 0)]);
    expect(feed.append(chunk(noSchema, 0))).toMatchObject({ ok: false, code: 'unreadable', stored: 0 });
    // the sidecar starts over with the real file
    expect(feed.append(chunk(file.subarray(0, 500), 0))).toMatchObject({ ok: true, stored: 500 });
    const small = new MapiLiveFeed({ ...noTimer, fileMaxBytes: file.length - 10 });
    expect(small.append(chunk(file.subarray(0, 500), 0))).toMatchObject({ ok: true, stored: 500 });
    expect(small.append(chunk(file.subarray(500), 500))).toMatchObject({ ok: false, code: 'unreadable', recordCode: 'oversize', stored: 500 });
    expect(small.append(chunk(file.subarray(500, 520), 500))).toMatchObject({ ok: false, code: 'dead', stored: 500 });
  });

  it('nothing follows record.end', () => {
    const feed = new MapiLiveFeed(noTimer);
    feed.append(chunk(file, 0));
    const more = s5('record.skill_deadstop', 4000, { survivor: 1, hunter: 2 });
    expect(feed.append(chunk(more, file.length))).toMatchObject({ ok: false, code: 'ended', stored: file.length });
  });

  it('a restarted round is a later file and takes the slot; an earlier file and another box are refused', () => {
    const feed = new MapiLiveFeed(noTimer);
    const a = feed.append(chunk(file.subarray(0, 900), 0));
    if (!a.ok) throw new Error('unreachable');
    const seen: LiveEvent[] = [];
    feed.subscribe(a.publicId, 'public', (e) => seen.push(e), Number.MAX_SAFE_INTEGER);
    expect(feed.append(chunk(file.subarray(0, 900), 0, { box: 'dallas-2', fileStarted: 1765540999 }))).toMatchObject({ ok: false, code: 'other_box' });
    expect(feed.append(chunk(file.subarray(0, 900), 0, { fileStarted: 1765530000 }))).toMatchObject({ ok: false, code: 'stale_file' });
    const b = feed.append(chunk(file.subarray(0, 700), 0, { fileStarted: 1765540999 }));
    expect(b).toMatchObject({ ok: true, stored: 700, publicId: a.publicId });
    expect(seen[0]).toMatchObject({ name: 'live.file_start', index: -1, fileStarted: 1765540999, v: { file_started: 1765540999, half: 1 } });
    // the old file is gone: its next chunk is told to start over, and is then stale
    expect(feed.stored(chunk(file, 0))).toBe(0);
    expect(feed.append(chunk(file.subarray(900), 900))).toMatchObject({ ok: false, code: 'stale_file' });
    // the other half of the same match is its own file under the same public id
    const h2 = feed.append(chunk(file.subarray(0, 300), 0, { half: 2 }));
    expect(h2).toMatchObject({ ok: true, publicId: a.publicId });
    expect(feed.info(a.publicId)!.files.map((f) => [f.half, f.fileStarted, f.bytes])).toEqual([[1, 1765540999, 700], [2, 1765540000, 300]]);
  });

  it('a guard refuses a chunk before any of its frames is published', () => {
    const feed = new MapiLiveFeed(noTimer);
    const refuse = () => 'the record header names another match';
    expect(feed.append(chunk(file.subarray(0, 900), 0), refuse)).toEqual({ ok: false, code: 'refused', stored: 0, error: 'the record header names another match' });
    expect(feed.list()).toEqual([]);
    const a = feed.append(chunk(file.subarray(0, 900), 0));
    if (!a.ok) throw new Error('unreachable');
    const before = feed.events(a.publicId, 'admin')!.events.length;
    expect(feed.append(chunk(file.subarray(900), 900), refuse)).toMatchObject({ ok: false, code: 'refused', stored: file.length });
    expect(feed.events(a.publicId, 'admin')!.events).toHaveLength(before);
    expect(feed.append(chunk(file.subarray(900), 900))).toMatchObject({ ok: false, code: 'dead' });
  });

  it('keeps a bounded number of matches and drops a feed nothing feeds', () => {
    let clock = 0;
    const feed = new MapiLiveFeed({ ...noTimer, now: () => clock, maxMatches: 2, idleMs: 1000 });
    const ids: string[] = [];
    for (const matchId of [1, 2, 3]) {
      clock += 10;
      const r = feed.append(chunk(story(String(matchId)).subarray(0, 400), 0, { matchId }));
      if (!r.ok) throw new Error('unreachable');
      ids.push(r.publicId);
    }
    expect(new Set(ids).size).toBe(3);
    expect(feed.list().map((f) => f.matchId)).toEqual([2, 3]);
    expect(feed.has(ids[0])).toBe(false);
    clock += 2000;
    expect(feed.list()).toEqual([]);
    expect(feed.publicIdOf(3)).toBeNull();
  });
});

describe('MapiLiveFeed: an optional delay', () => {
  it('refuses a delay that is not 0 to ten minutes', () => {
    for (const bad of [-1, NaN, Infinity, 600_001]) expect(() => new MapiLiveFeed({ delayMs: bad }), String(bad)).toThrow(RangeError);
    expect(new MapiLiveFeed({ delayMs: 600_000 }).delayMs).toBe(600_000);
    expect(new MapiLiveFeed({}).delayMs).toBe(0);
  });

  it('holds public events for the delay and by the tick rule; an admin is never delayed', () => {
    let clock = 0;
    const timers: { fn: () => void; at: number }[] = [];
    const feed = new MapiLiveFeed({
      delayMs: 5000, now: () => clock,
      setTimer: (fn, ms) => { const t = { fn, at: clock + ms }; timers.push(t); return t; },
      clearTimer: (t) => { const i = timers.indexOf(t as (typeof timers)[number]); if (i >= 0) timers.splice(i, 1); },
    });
    const run = (to: number) => {
      clock = to;
      for (;;) {
        const due = timers.filter((t) => t.at <= clock).sort((a, b) => a.at - b.at)[0];
        if (!due) return;
        timers.splice(timers.indexOf(due), 1);
        due.fn();
      }
    };
    // tick_interval 1/30 s: a 5 s delay is 150 ticks
    const head = buildStage5Record({ header: { matchId: '4242', map: MAP }, frames: [], end: false });
    const a = feed.append(chunk(head, 0));
    if (!a.ok) throw new Error('unreachable');
    const pub: LiveEvent[] = [];
    const adm: LiveEvent[] = [];
    feed.subscribe(a.publicId, 'public', (e) => pub.push(e));
    feed.subscribe(a.publicId, 'admin', (e) => adm.push(e));
    expect(pub).toEqual([]);
    expect(adm.map((e) => e.name)).toEqual(['live.file_start', 'record.schema', 'record.header']);
    run(4999);
    expect(pub).toEqual([]);
    run(5000);
    expect(pub.map((e) => e.name)).toEqual(['live.file_start', 'record.header']);

    // a burst the box had buffered: ticks 1000 to 1300 arrive at once
    const burst = Buffer.concat([1000, 1100, 1200, 1300].map((t) => s5('record.skill_deadstop', t, { survivor: ALICE, hunter: CAROL })));
    clock = 6000;
    feed.append(chunk(burst, head.length));
    expect(adm.filter((e) => e.name === 'record.skill_deadstop')).toHaveLength(4);
    run(10_999);
    expect(pub.filter((e) => e.name === 'record.skill_deadstop')).toEqual([]);
    // the arrival rule is met at 11 s; the tick rule releases only what is 150 ticks behind the newest (1300)
    run(11_000);
    expect(pub.filter((e) => e.name === 'record.skill_deadstop').map((e) => e.tick)).toEqual([1000, 1100]);
    run(60_000);
    expect(pub.filter((e) => e.name === 'record.skill_deadstop').map((e) => e.tick)).toEqual([1000, 1100]);
    // newer ticks let the older ones go, once their own arrival delay has passed
    const next = s5('record.skill_deadstop', 1500, { survivor: ALICE, hunter: CAROL });
    feed.append(chunk(next, head.length + burst.length));
    expect(pub.filter((e) => e.name === 'record.skill_deadstop').map((e) => e.tick)).toEqual([1000, 1100, 1200, 1300]);
    // the record ends: what is left goes by the arrival rule alone
    const end = endFrame(1600, 8);
    clock = 61_000;
    const done = feed.append(chunk(end, head.length + burst.length + next.length));
    expect(done).toMatchObject({ ok: true });
    run(64_999);
    expect(pub.some((e) => e.tick === 1500)).toBe(false);
    run(65_000); // it arrived at 60 s
    expect(pub.filter((e) => e.name === 'record.skill_deadstop').map((e) => e.tick)).toEqual([1000, 1100, 1200, 1300, 1500]);
    expect(pub.some((e) => e.name === 'record.end')).toBe(false);
    run(66_000);
    expect(pub[pub.length - 1].name).toBe('record.end');
    // every public event left in the order it arrived
    expect(pub.map((e) => e.n)).toEqual([...pub.map((e) => e.n)].sort((x, y) => x - y));
    feed.close();
    expect(timers).toEqual([]);
  });
});

// ---- the routes

const TOKEN = 'test-live-token';
const RIVER = 'riverside-1';
const K_RIVER = 'river-secret-0123456789abcdef0123456789abcdef';
const K_DALLAS = 'dallas-secret-0123456789abcdef0123456789abcde';
const NOW = 1_765_540_100_000;

let app: FastifyInstance | null = null;
afterEach(async () => { await app?.close(); app = null; });

async function make(o: Partial<LiveRouteOptions> = {}) {
  const feed = o.feed ?? new MapiLiveFeed({ ...noTimer, now: () => NOW });
  app = Fastify();
  await app.register(mapiLiveRoutes, {
    enabled: true, token: TOKEN, feed,
    boxKeys: new BoxKeyring({ boxSecrets: { [RIVER]: K_RIVER, 'dallas-2': K_DALLAS } }),
    pugContext: (k) => (k.matchId === 4242 ? { expectedMap: MAP } : null),
    now: () => NOW,
    ...o,
  });
  await app.ready();
  return { app, feed };
}

interface Send { box?: string; secret?: string; offset?: number; half?: number; match?: number; fileStarted?: number; sentMs?: number; headers?: Record<string, string>; signed?: Partial<LiveChunkHeaders> }

/** A chunk as the sidecar sends it: the headers, and the box's signature over them. */
function post(a: FastifyInstance, body: Buffer, o: Send = {}) {
  const h: LiveChunkHeaders = {
    box: o.box ?? RIVER,
    key: { matchId: o.match ?? 4242, attempt: 1, mapOrdinal: 0, half: (o.half ?? 1) as 1 | 2 },
    fileStarted: o.fileStarted ?? 1765540000, offset: o.offset ?? 0, length: body.length, sha256: sha(body), sentMs: o.sentMs ?? NOW,
  };
  return a.inject({
    method: 'POST', url: LIVE_ROUTE, payload: body,
    headers: {
      'content-type': 'application/octet-stream', 'x-mapi-live-token': TOKEN, 'x-mapi-server': h.box,
      'x-mapi-match': String(h.key.matchId), 'x-mapi-attempt': '1', 'x-mapi-map': '0', 'x-mapi-half': String(h.key.half),
      'x-mapi-file-started': String(h.fileStarted), 'x-mapi-offset': String(h.offset), 'x-mapi-sha256': h.sha256, 'x-mapi-sent-ms': String(h.sentMs),
      'x-mapi-signature': boxSignatureHeader(o.secret ?? K_RIVER, liveSigningString({ ...h, ...o.signed })),
      ...o.headers,
    },
  });
}
const REFUSED = { error: 'missing or invalid x-mapi-signature' };

describe('POST /api/mapi/live-chunk', () => {
  const file = story();

  it('pins the signing string', () => {
    expect(liveSigningString({ box: RIVER, key: SLOT, fileStarted: 1765540000, offset: 512, length: 300, sha256: 'AB'.repeat(32), sentMs: NOW }))
      .toBe(`mapi-live-v1\n${RIVER}\n4242\n1\n0\n1\n1765540000\n512\n300\n${'ab'.repeat(32)}\n${NOW}`);
  });

  it('is off unless enabled with a token and a box secret', async () => {
    for (const o of [{ enabled: false }, { token: '' }, { boxKeys: null }, { boxKeys: new BoxKeyring() }] as Partial<LiveRouteOptions>[]) {
      const { app: a } = await make(o);
      expect((await post(a, file)).statusCode, JSON.stringify(Object.keys(o))).toBe(404);
      expect((await a.inject({ method: 'GET', url: '/api/mapi/live' })).statusCode).toBe(404);
      await a.close(); app = null;
    }
  });

  it('a valid chunk from a box signing as itself is live at once: 0 s from the request to the listener', async () => {
    const { app: a, feed } = await make();
    const cut = 1000;
    const first = await post(a, file.subarray(0, cut));
    expect(first.statusCode).toBe(200);
    const id = first.json().feed as string;
    expect(first.json()).toEqual({ ok: true, duplicate: false, stored: cut, frames: expect.any(Number), ended: false, feed: id });
    const seen: LiveEvent[] = [];
    feed.subscribe(id, 'public', (e) => seen.push(e), Number.MAX_SAFE_INTEGER);
    const second = await post(a, file.subarray(cut), { offset: cut });
    expect(second.json()).toMatchObject({ ok: true, stored: file.length, ended: true });
    // the listener had every event by the time the box had its answer, stamped with the arrival and nothing added
    expect(seen[seen.length - 1].name).toBe('record.end');
    expect(seen.every((e) => e.at === NOW)).toBe(true);
    expect(seen.some((e) => e.name === 'record.skill_skeet')).toBe(true);
    expect(seen.some((e) => e.name === 'record.usercmd_window')).toBe(false);
  });

  it('the wrong box key, a tampered payload, an unknown box id and a changed header are refused alike (401)', async () => {
    const { app: a, feed } = await make();
    const body = file.subarray(0, 1000);
    const tampered = Buffer.from(body);
    tampered[999] ^= 1;
    const cases: [string, Promise<{ statusCode: number; json: () => unknown }>][] = [
      ['another box\'s secret', post(a, body, { secret: K_DALLAS })],
      ['a real box\'s signature offered as another box', post(a, body, { headers: { 'x-mapi-server': 'dallas-2' } })],
      ['an unknown box id', post(a, body, { box: 'riverside-9' })],
      ['a tampered payload (the sha256 header follows the body)', post(a, tampered, { signed: { sha256: sha(body) } })],
      ['another offset', post(a, body, { headers: { 'x-mapi-offset': '4' } })],
      ['another slot', post(a, body, { headers: { 'x-mapi-half': '2' } })],
      ['another file', post(a, body, { headers: { 'x-mapi-file-started': '1765549999' } })],
      ['another time', post(a, body, { headers: { 'x-mapi-sent-ms': String(NOW + 1) } })],
      ['no signature', post(a, body, { headers: { 'x-mapi-signature': '' } })],
      ['a signature made over another length', post(a, body, { signed: { length: body.length + 1 } })],
    ];
    for (const [what, p] of cases) {
      const res = await p;
      expect(res.statusCode, what).toBe(401);
      expect(res.json(), what).toEqual(REFUSED);
    }
    // a tampered body under its old sha256 header: the signature holds, the body check refuses it
    const res = await post(a, tampered, { headers: { 'x-mapi-sha256': sha(body) }, signed: { sha256: sha(body) } });
    expect(res.statusCode).toBe(400);
    expect(feed.list()).toEqual([]);
  });

  it('token first (404), then the headers (400), then the size (413), then the clock (401)', async () => {
    const { app: a, feed } = await make();
    const body = file.subarray(0, 1000);
    expect((await post(a, body, { headers: { 'x-mapi-live-token': 'nope' } })).statusCode).toBe(404);
    const bad: Record<string, string>[] = [{ 'x-mapi-half': '3' }, { 'x-mapi-offset': '-1' }, { 'x-mapi-sha256': 'xyz' }, { 'x-mapi-server': 'Riverside 1' }, { 'x-mapi-file-started': '' }, { 'x-mapi-sent-ms': 'now' }];
    for (const h of bad) {
      expect((await post(a, body, { headers: h })).statusCode, JSON.stringify(h)).toBe(400);
    }
    expect((await post(a, Buffer.alloc(LIVE_CHUNK_MAX_BYTES + 1))).statusCode).toBe(413);
    // a correctly signed chunk whose clock is more than 60 s from the site's: a replay, or a box with a bad clock
    for (const sentMs of [NOW - 60_001, NOW + 60_001]) {
      const res = await post(a, body, { sentMs });
      expect(res.statusCode).toBe(401);
      expect(res.json()).toEqual({ error: 'x-mapi-sent-ms is too far from the site clock' });
    }
    expect((await post(a, body, { sentMs: NOW - 60_000 })).statusCode).toBe(200);
    expect(feed.list()).toHaveLength(1);
  });

  it('offsets: 409 with the stored length to resume at, a repeat is a duplicate', async () => {
    const { app: a } = await make();
    const lost = await post(a, file.subarray(1000, 1500), { offset: 1000 });
    expect(lost.statusCode).toBe(409);
    expect(lost.json()).toMatchObject({ code: 'offset', stored: 0 });
    expect((await post(a, file.subarray(0, 1000))).json()).toMatchObject({ ok: true, stored: 1000 });
    const gap = await post(a, file.subarray(1200), { offset: 1200 });
    expect(gap.statusCode).toBe(409);
    expect(gap.json()).toMatchObject({ code: 'offset', stored: 1000 });
    expect((await post(a, file.subarray(0, 1000))).json()).toMatchObject({ ok: true, duplicate: true, stored: 1000, frames: 0 });
    expect((await post(a, file.subarray(1000), { offset: 1000 })).json()).toMatchObject({ ok: true, ended: true, stored: file.length });
    const after = await post(a, roundStart(9000, 1), { offset: file.length });
    expect(after.statusCode).toBe(409);
    expect(after.json()).toMatchObject({ code: 'ended', stored: file.length });
  });

  it('bytes that are no record are a 422; a record of another match or map, or a match PUG does not know, is refused', async () => {
    const { app: a, feed } = await make();
    const junk = await post(a, Buffer.from('GET / HTTP/1.1 is not a record'));
    expect(junk.statusCode).toBe(422);
    expect(junk.json()).toMatchObject({ code: 'magic', stored: 0 });
    const other = await post(a, story('4243'));
    expect(other.statusCode).toBe(409);
    expect(other.json()).toMatchObject({ error: 'the record header names another match', stored: 0 });
    const otherMap = await post(a, buildStage5Record({ header: { matchId: '4242', map: 'l4d_vs_farm01_hilltop' }, frames: [] }));
    expect(otherMap.json()).toMatchObject({ error: 'the record header names another map' });
    const unknown = await post(a, story('5000'), { match: 5000 });
    expect(unknown.statusCode).toBe(404);
    expect(feed.list()).toEqual([]);
    // an id named after the map began: an empty header, then record.match_identity
    const late = buildStage5Record({ header: { matchId: '', map: MAP }, frames: [matchIdentity(500, '4242', 1, 0)], end: false });
    expect((await post(a, late)).json()).toMatchObject({ ok: true });
    const wrong = await post(a, matchIdentity(600, '4243', 1, 0), { offset: late.length });
    expect(wrong.statusCode).toBe(409);
    expect(wrong.json()).toMatchObject({ error: 'record.match_identity names another match' });
    expect((await post(a, roundStart(700, 0), { offset: late.length })).statusCode).toBe(409);
  });

  it('single secret (a test harness): every box is checked with the one secret', async () => {
    const { app: a } = await make({ boxKeys: new BoxKeyring({ singleSecret: 'harness-secret' }) });
    expect((await post(a, file, { secret: 'harness-secret' })).json()).toMatchObject({ ok: true, ended: true });
    expect((await post(a, file, { secret: 'harness-secret', box: 'any-box', half: 2 })).json()).toMatchObject({ ok: true });
    expect((await post(a, file, { secret: K_RIVER, half: 2 })).statusCode).toBe(401);
  });
});

describe('the public live routes', () => {
  const file = story();

  it('lists the feeds and serves the newest public events by cursor', async () => {
    const { app: a } = await make();
    expect((await a.inject({ method: 'GET', url: '/api/mapi/live' })).json()).toEqual({ delayMs: 0, feeds: [] });
    const cut = afterHeader(file);
    const id = (await post(a, file.subarray(0, cut))).json().feed as string;
    const list = (await a.inject({ method: 'GET', url: '/api/mapi/live' })).json();
    expect(list.feeds).toEqual([{
      publicId: id, matchId: 4242, map: MAP, startedAt: NOW, lastAt: NOW, cursor: expect.any(Number),
      files: [{ attempt: 1, mapOrdinal: 0, half: 1, fileStarted: 1765540000, bytes: cut, frames: 2, ended: false }],
    }]);
    const all = (await a.inject({ method: 'GET', url: `/api/mapi/live/${id}/events` })).json();
    expect(all.delayMs).toBe(0);
    expect(all.events[0].name).toBe('live.file_start');
    expect(all.events.some((e: LiveEvent) => e.name === 'record.schema')).toBe(false);
    await post(a, file.subarray(cut), { offset: cut });
    const more = (await a.inject({ method: 'GET', url: `/api/mapi/live/${id}/events?after=${all.cursor}` })).json();
    expect(more.events.length).toBeGreaterThan(0);
    expect(more.events.every((e: LiveEvent) => e.n > all.cursor)).toBe(true);
    expect(more.events[more.events.length - 1].name).toBe('record.end');
    expect(JSON.stringify([all, more])).not.toContain('usercmd_window');
    expect((await a.inject({ method: 'GET', url: '/api/mapi/live/nope/events' })).statusCode).toBe(404);
    expect((await a.inject({ method: 'GET', url: '/api/mapi/live/nope/stream' })).statusCode).toBe(404);
  });

  it('streams events to a viewer as they arrive (Server-Sent Events), and resumes from Last-Event-ID', async () => {
    const { app: a } = await make();
    await a.listen({ port: 0, host: '127.0.0.1' });
    const port = (a.server.address() as AddressInfo).port;
    const cut = afterHeader(file);
    const id = (await post(a, file.subarray(0, cut))).json().feed as string;

    const open = (headers: Record<string, string> = {}) => new Promise<{ text: () => string; waitFor: (s: string) => Promise<void>; close: () => void; type: string }>((resolve, reject) => {
      const req = get({ host: '127.0.0.1', port, path: `/api/mapi/live/${id}/stream`, headers }, (res) => {
        let buf = '';
        const waiters: { s: string; done: () => void }[] = [];
        res.setEncoding('utf8');
        res.on('data', (d: string) => {
          buf += d;
          for (const w of [...waiters]) if (buf.includes(w.s)) { waiters.splice(waiters.indexOf(w), 1); w.done(); }
        });
        resolve({
          text: () => buf,
          waitFor: (s) => new Promise<void>((done) => { if (buf.includes(s)) done(); else waiters.push({ s, done }); }),
          close: () => req.destroy(),
          type: String(res.headers['content-type']),
        });
      });
      req.on('error', reject);
    });
    const ids = (t: string) => [...t.matchAll(/^id: (\d+)$/gm)].map((m) => Number(m[1]));

    const viewer = await open();
    expect(viewer.type).toBe('text/event-stream; charset=utf-8');
    await viewer.waitFor('record.header');
    expect(viewer.text()).toContain('delay 0 ms');
    expect(viewer.text()).not.toContain('record.end');
    const seenSoFar = ids(viewer.text());
    // the rest of the file arrives: the viewer has it without asking
    await post(a, file.subarray(cut), { offset: cut });
    await viewer.waitFor('"name":"record.end"');
    expect(viewer.text()).toContain('event: frame');
    expect(viewer.text()).not.toContain('usercmd_window');
    viewer.close();

    const resumed = await open({ 'last-event-id': String(seenSoFar[seenSoFar.length - 1]) });
    await resumed.waitFor('"name":"record.end"');
    expect(ids(resumed.text()).every((n) => n > seenSoFar[seenSoFar.length - 1])).toBe(true);
    expect(resumed.text()).not.toContain('"name":"record.header"');
    resumed.close();
  });
});

describe('the live feed wiring in src/server.ts', () => {
  const ENV = ['MAPI_LIVE_INGEST', 'MAPI_LIVE_TOKEN', 'MAPI_LIVE_DELAY_MS', 'MAPI_BOX_HMAC_SECRETS', 'MAPI_BOX_HMAC_SECRETS_FILE', 'MAPI_SHADOW_HMAC_SECRET', 'MAPI_SHADOW_INGEST', 'MAPI_SHADOW_TOKEN'] as const;
  let saved: Record<string, string | undefined> = {};
  beforeEach(() => {
    saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
    for (const k of ENV) delete process.env[k];
  });
  afterEach(async () => {
    await app?.close(); app = null;
    for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  });
  async function server(env: Partial<Record<(typeof ENV)[number], string>>) {
    Object.assign(process.env, env);
    const db = openDb(':memory:');
    db.prepare("INSERT INTO seasons (name) VALUES ('t')").run();
    db.prepare(`INSERT INTO matches (id, season_id, state, campaign, winner, team_a_score, team_b_score, origin)
                VALUES (4242, 1, 'completed', 'no_mercy', 'a', 900, 700, 'queue')`).run();
    db.prepare('INSERT INTO match_maps (match_id, ordinal, map, team_a_score, team_b_score) VALUES (4242, 0, ?, 900, 700)').run(MAP);
    app = await buildServer({ config: loadConfig({}), db, orchestrator: stubOrchestrator(), serverCleaner: async () => {}, serverExec: async () => {} });
    await app.ready();
    return app;
  }
  const ON = { MAPI_LIVE_INGEST: '1', MAPI_LIVE_TOKEN: TOKEN, MAPI_BOX_HMAC_SECRETS: JSON.stringify({ [RIVER]: K_RIVER }) };
  const now = () => Date.now();

  it('is off by default, without a token, without a box secret, and with a delay that is no number', async () => {
    for (const env of [{}, { ...ON, MAPI_LIVE_INGEST: 'true' }, { ...ON, MAPI_LIVE_TOKEN: ' ' }, { MAPI_LIVE_INGEST: '1', MAPI_LIVE_TOKEN: TOKEN }, { ...ON, MAPI_LIVE_DELAY_MS: 'soon' }, { ...ON, MAPI_BOX_HMAC_SECRETS: '[]' }]) {
      for (const k of ENV) delete process.env[k];
      const a = await server(env);
      const what = JSON.stringify(env);
      expect((await post(a, story(), { sentMs: now() })).statusCode, what).toBe(404);
      expect((await a.inject({ method: 'GET', url: '/api/mapi/live' })).statusCode, what).toBe(404);
      await a.close(); app = null;
    }
  });

  it('on: a signed chunk is taken, the feed has no delay, and PUG is asked for the match', async () => {
    const a = await server(ON);
    const res = await post(a, story(), { sentMs: now() });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ ok: true, ended: true });
    const list = (await a.inject({ method: 'GET', url: '/api/mapi/live' })).json();
    expect(list.delayMs).toBe(0);
    expect(list.feeds).toHaveLength(1);
    expect((await post(a, story(), { sentMs: now(), secret: K_DALLAS, half: 2 })).statusCode).toBe(401);
    expect((await post(a, story('777'), { sentMs: now(), match: 777 })).statusCode).toBe(404);
  });

  it('MAPI_LIVE_DELAY_MS sets an optional delay', async () => {
    const a = await server({ ...ON, MAPI_LIVE_DELAY_MS: '90000' });
    expect((await a.inject({ method: 'GET', url: '/api/mapi/live' })).json()).toEqual({ delayMs: 90000, feeds: [] });
  });
});
