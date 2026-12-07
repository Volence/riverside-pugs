import { describe, it, expect, beforeEach } from 'vitest';
import { openDb, type DB } from '../src/db.js';
import { addServer, setEnabled } from '../src/serverPool.js';
import { setSetting } from '../src/settings.js';
import {
  openNight, startNight, addGame, openGames, getGame, holdBox, endGame, closeNight,
  seePeople, setSide, roster, setCampaign, noteCampaignDone, setEmptySince,
  saferoomGameOnServer, markReady, markSeenHuman, clearReady, markEnding,
} from '../src/saferoom/store.js';

const ADMIN = '76561199000000001';
const P1 = '76561199000000011';
const P2 = '76561199000000012';
const P3 = '76561199000000013';

let hosts = 0;
function box(db: DB, name: string, status: 'idle' | 'reserved' | 'live' | 'offline' = 'idle'): number {
  return addServer(db, { name, host: `10.0.1.${++hosts}`, port: 27015, rconPort: 27015, rconPassword: 'x', status });
}
const now = new Date('2026-12-07T20:00:00Z');

let db: DB;
beforeEach(() => {
  db = openDb(':memory:');
  db.prepare("INSERT INTO players (steamid, name) VALUES (?, 'admin')").run(ADMIN);
});

describe('nights', () => {
  it('starts a night with numbered games and a random password; a second start throws night_open', () => {
    expect(openNight(db)).toBeNull();
    const night = startNight(db, ADMIN, 2);
    expect(night.password).toMatch(/^[a-z0-9]{8}$/);
    expect(night.started_by).toBe(ADMIN);
    expect(openNight(db)?.id).toBe(night.id);
    expect(openGames(db, night.id).map((g) => g.number)).toEqual([1, 2]);
    expect(() => startNight(db, ADMIN, 1)).toThrow('night_open');
  });

  it('caps the starting games at saferoom_max_games (default 4)', () => {
    const night = startNight(db, ADMIN, 9);
    expect(openGames(db, night.id)).toHaveLength(4);
  });

  it('closeNight ends every open game with reason night and frees a new start', () => {
    const night = startNight(db, ADMIN, 2);
    closeNight(db, night.id, 'staff');
    expect(openNight(db)).toBeNull();
    expect(openGames(db, night.id)).toHaveLength(0);
    const ended = db.prepare('SELECT end_reason FROM saferoom_games WHERE night_id = ?').all(night.id) as { end_reason: string }[];
    expect(ended.every((g) => g.end_reason === 'night')).toBe(true);
    expect(() => startNight(db, ADMIN, 1)).not.toThrow();
  });
});

describe('addGame', () => {
  it('numbers the next game and throws max_games beyond the setting', () => {
    setSetting(db, 'saferoom_max_games', '3');
    const night = startNight(db, ADMIN, 2);
    const s = box(db, 's1');
    const g = addGame(db, night.id, s);
    expect(g.number).toBe(3);
    expect(g.wanted_server_id).toBe(s);
    expect(getGame(db, g.id)?.id).toBe(g.id);
    expect(() => addGame(db, night.id)).toThrow('max_games');
    endGame(db, g.id, 'staff');
    expect(addGame(db, night.id).number).toBe(4);
  });
});

describe('holdBox', () => {
  it('holds an idle, enabled, free box', () => {
    const night = startNight(db, ADMIN, 1);
    const [g] = openGames(db, night.id);
    const s = box(db, 's1');
    expect(holdBox(db, g.id, s)).toBe(true);
    expect(getGame(db, g.id)?.server_id).toBe(s);
  });

  it('refuses a busy, held or disabled box', () => {
    const night = startNight(db, ADMIN, 3);
    const [g1, g2, g3] = openGames(db, night.id);
    const busy = box(db, 'busy', 'live');
    const disabled = box(db, 'off');
    setEnabled(db, disabled, false);
    const held = box(db, 'held');
    db.prepare("INSERT INTO side_games (server_id, token, password) VALUES (?, 't', 'p')").run(held);
    expect(holdBox(db, g1.id, busy)).toBe(false);
    expect(holdBox(db, g1.id, disabled)).toBe(false);
    expect(holdBox(db, g1.id, held)).toBe(false);
    // a box another saferoom game holds is held too
    const s = box(db, 's');
    expect(holdBox(db, g2.id, s)).toBe(true);
    expect(holdBox(db, g3.id, s)).toBe(false);
    expect(getGame(db, g1.id)?.server_id).toBeNull();
  });
});

describe('people', () => {
  it('seePeople inserts unassigned, keeps a side across ticks', () => {
    const night = startNight(db, ADMIN, 1);
    const [g] = openGames(db, night.id);
    seePeople(db, g.id, [{ steamid: P1, name: 'one' }, { steamid: P2, name: 'two' }], now);
    expect(roster(db, g.id)).toEqual({ a: [], b: [], unassigned: [{ steamid: P1, name: 'one' }, { steamid: P2, name: 'two' }] });
    expect(setSide(db, night.id, P1, 'a')).toBe(true);
    seePeople(db, g.id, [{ steamid: P1, name: 'one!' }, { steamid: P2, name: 'two' }], new Date(now.getTime() + 60_000));
    expect(roster(db, g.id)).toEqual({ a: [P1], b: [], unassigned: [{ steamid: P2, name: 'two' }] });
  });

  it('a person seen on another game moves only while unassigned', () => {
    const night = startNight(db, ADMIN, 2);
    const [g1, g2] = openGames(db, night.id);
    seePeople(db, g1.id, [{ steamid: P1, name: 'one' }, { steamid: P2, name: 'two' }], now);
    setSide(db, night.id, P1, 'b');
    seePeople(db, g2.id, [{ steamid: P1, name: 'one' }, { steamid: P2, name: 'two' }], now);
    expect(roster(db, g1.id)).toEqual({ a: [], b: [P1], unassigned: [] });
    expect(roster(db, g2.id)).toEqual({ a: [], b: [], unassigned: [{ steamid: P2, name: 'two' }] });
  });

  it('setSide moves a person between games, and can place someone not yet seen', () => {
    const night = startNight(db, ADMIN, 2);
    const [g1, g2] = openGames(db, night.id);
    seePeople(db, g1.id, [{ steamid: P1, name: 'one' }], now);
    expect(setSide(db, night.id, P1, 'a', g2.id)).toBe(true);
    expect(roster(db, g1.id).a).toEqual([]);
    expect(roster(db, g2.id).a).toEqual([P1]);
    expect(setSide(db, night.id, P3, 'b', g1.id)).toBe(true);
    expect(roster(db, g1.id).b).toEqual([P3]);
    expect(setSide(db, night.id, P1, null)).toBe(true);
    expect(roster(db, g2.id).unassigned.map((p) => p.steamid)).toEqual([P1]);
    expect(setSide(db, night.id, P2, 'a')).toBe(false); // unknown, no game given
    endGame(db, g1.id, 'staff');
    expect(setSide(db, night.id, P1, 'a', g1.id)).toBe(false); // ended game
  });

  it('endGame removes that game\'s people only', () => {
    const night = startNight(db, ADMIN, 2);
    const [g1, g2] = openGames(db, night.id);
    seePeople(db, g1.id, [{ steamid: P1, name: 'one' }], now);
    seePeople(db, g2.id, [{ steamid: P2, name: 'two' }, { steamid: P3, name: 'three' }], now);
    setSide(db, night.id, P2, 'a');
    endGame(db, g1.id, 'empty');
    const g = getGame(db, g1.id)!;
    expect(g.ended_at).not.toBeNull();
    expect(g.end_reason).toBe('empty');
    expect(roster(db, g1.id)).toEqual({ a: [], b: [], unassigned: [] });
    expect(roster(db, g2.id)).toEqual({ a: [P2], b: [], unassigned: [{ steamid: P3, name: 'three' }] });
    expect(openGames(db, night.id).map((x) => x.id)).toEqual([g2.id]);
  });
});

describe('game state', () => {
  it('noteCampaignDone counts campaigns and flips first_side a -> b -> a', () => {
    const night = startNight(db, ADMIN, 1);
    const [g] = openGames(db, night.id);
    expect(g.first_side).toBe('a');
    noteCampaignDone(db, g.id);
    expect(getGame(db, g.id)).toMatchObject({ first_side: 'b', campaigns_played: 1 });
    noteCampaignDone(db, g.id);
    expect(getGame(db, g.id)).toMatchObject({ first_side: 'a', campaigns_played: 2 });
  });

  it('setCampaign and setEmptySince store their values', () => {
    const night = startNight(db, ADMIN, 1);
    const [g] = openGames(db, night.id);
    setCampaign(db, g.id, 'l4d_hospital');
    setEmptySince(db, g.id, now);
    expect(getGame(db, g.id)).toMatchObject({ campaign: 'l4d_hospital', empty_since: now.toISOString() });
    expect(getGame(db, g.id)?.map_requested_at).not.toBeNull();
    setEmptySince(db, g.id, null);
    expect(getGame(db, g.id)?.empty_since).toBeNull();
  });

  it('saferoomGameOnServer finds the open game on a box only once ready', () => {
    const night = startNight(db, ADMIN, 1);
    const [g] = openGames(db, night.id);
    const s = box(db, 's1');
    holdBox(db, g.id, s);
    expect(saferoomGameOnServer(db, s)).toBeNull();
    markReady(db, g.id, now);
    expect(saferoomGameOnServer(db, s)?.id).toBe(g.id);
    expect(getGame(db, g.id)?.ready_at).toBe(now.toISOString());
    endGame(db, g.id, 'lost');
    expect(saferoomGameOnServer(db, s)).toBeNull();
  });
});

describe('timestamps', () => {
  it('every timestamp the store writes is ISO', () => {
    const ISO = /^\d{4}-\d\d-\d\dT/;
    const night = startNight(db, ADMIN, 1, now);
    const [g] = openGames(db, night.id);
    expect(night.started_at).toBe(now.toISOString());
    expect(g.requested_at).toBe(now.toISOString());
    const g2 = addGame(db, night.id, null, now);
    expect(g2.requested_at).toMatch(ISO);
    markReady(db, g.id, now);
    setEmptySince(db, g.id, now);
    setCampaign(db, g.id, 'l4d_farm', now);
    const got = getGame(db, g.id)!;
    expect(got.ready_at).toMatch(ISO);
    expect(got.empty_since).toMatch(ISO);
    expect(got.map_requested_at).toBe(now.toISOString());
    endGame(db, g2.id, 'staff', now);
    expect(getGame(db, g2.id)?.ended_at).toBe(now.toISOString());
    closeNight(db, night.id, 'staff', now);
    expect(getGame(db, g.id)?.ended_at).toMatch(ISO);
    const n = db.prepare('SELECT ended_at FROM saferoom_nights WHERE id = ?').get(night.id) as { ended_at: string };
    expect(n.ended_at).toBe(now.toISOString());
  });

  it('a non-finite games count still starts one game', () => {
    const night = startNight(db, ADMIN, Number.NaN);
    expect(openGames(db, night.id)).toHaveLength(1);
  });
});

describe('seen_human_at and clearReady', () => {
  it('markSeenHuman stamps the first sighting only', () => {
    const night = startNight(db, ADMIN, 1, now);
    const g = openGames(db, night.id)[0]!;
    expect(g.seen_human_at).toBeNull();
    markSeenHuman(db, g.id, now);
    markSeenHuman(db, g.id, new Date(now.getTime() + 60_000));
    expect(getGame(db, g.id)!.seen_human_at).toBe(now.toISOString());
  });

  it('clearReady drops ready_at on an open game, never on one being ended', () => {
    const night = startNight(db, ADMIN, 2, now);
    const [g1, g2] = openGames(db, night.id);
    markReady(db, g1!.id, now);
    markReady(db, g2!.id, now);
    clearReady(db, g1!.id);
    expect(getGame(db, g1!.id)!.ready_at).toBeNull();
    markEnding(db, g2!.id, now, 'lost');
    clearReady(db, g2!.id);
    expect(getGame(db, g2!.id)!.ready_at).toBe(now.toISOString());
  });
});
