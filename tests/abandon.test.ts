import { describe, it, expect, beforeEach, vi } from 'vitest';
import { openDb, type DB } from '../src/db.js';
import { upsertPlayer, activatePlayer, getPlayer } from '../src/players.js';
import { addServer } from '../src/serverPool.js';
import { parseLogDatagram } from '../src/logParse.js';
import { handleAbandon, abandonBanMinutes, statusShowsAbandoner } from '../src/abandon.js';
import { subscribeAdminEvents, type AdminEvent } from '../src/adminFeed.js';
import { activeBan } from '../src/admin/players.js';
import { subscribeBanChanges, type BanChange } from '../src/banEvents.js';
import { watchCauselessAborts } from './helpers.js';

const IDS = Array.from({ length: 8 }, (_, i) => `7656119900000000${i}`);
const TOKEN = 'a'.repeat(32);
let db: DB;
let released: number[];
let matchId: number;
let serverId: number;

function liveMatch(token = TOKEN): number {
  const id = Number(db.prepare("INSERT INTO matches (season_id, state, campaign, server_id, token) VALUES (1, 'live', 'dead_air', ?, ?)").run(serverId, token).lastInsertRowid);
  const ins = db.prepare('INSERT INTO match_players (match_id, player_id, team) VALUES (?, ?, ?)');
  IDS.forEach((p, i) => ins.run(id, p, i < 4 ? 'a' : 'b'));
  db.prepare("INSERT OR REPLACE INTO match_live (match_id, last_seen) VALUES (?, datetime('now'))").run(id);
  return id;
}

beforeEach(() => {
  db = openDb(':memory:');
  for (const p of IDS) { upsertPlayer(db, { steamid: p, name: `p${p.slice(-1)}`, avatar: null }, []); activatePlayer(db, p); }
  serverId = addServer(db, { name: 's', host: '1.2.3.4', port: 27015, rconPort: 27015, rconPassword: 'x', status: 'live' });
  released = [];
  matchId = liveMatch();
});

const deps = (confirm = true) => ({
  db,
  releaser: { release: (id: number) => void released.push(id) } as never,
  confirm: async () => confirm,
});

describe('ABANDON line', () => {
  it('parses LEAVE, RETURN and ABANDON', () => {
    const f = (l: string) => Buffer.concat([Buffer.from([0xff, 0xff, 0xff, 0xff, 0x52]), Buffer.from(`L 09/17/2026 - 20:00:00: ${l}\n\0`)]);
    expect(parseLogDatagram(f(`PUG ${TOKEN} ABANDON steamid=${IDS[2]}`))).toEqual({ kind: 'abandon', token: TOKEN, steamid: IDS[2] });
    expect(parseLogDatagram(f(`PUG ${TOKEN} LEAVE steamid=${IDS[2]} remaining=254`))).toEqual({ kind: 'leave', token: TOKEN, steamid: IDS[2], remaining: 254 });
    expect(parseLogDatagram(f(`PUG ${TOKEN} RETURN steamid=${IDS[2]} remaining=200`))).toEqual({ kind: 'return', token: TOKEN, steamid: IDS[2], remaining: 200 });
    expect(parseLogDatagram(f(`PUG ${TOKEN} ABANDON steamid=nope`))).toBeNull();
  });
});

describe('handleAbandon', () => {
  it('aborts the match, frees the server, bans the leaver for a day, and tells admins', async () => {
    const events: AdminEvent[] = [];
    const off = subscribeAdminEvents((e) => events.push(e));
    const causeless = watchCauselessAborts(db);
    expect(await handleAbandon(deps(), TOKEN, IDS[2])).toBe(matchId);
    off();
    expect(causeless()).toEqual([]);
    expect((db.prepare('SELECT state FROM matches WHERE id = ?').get(matchId) as { state: string }).state).toBe('aborted');
    expect(released).toEqual([serverId]);
    expect(db.prepare('SELECT 1 FROM match_live WHERE match_id = ?').get(matchId)).toBeUndefined();
    expect(getPlayer(db, IDS[2])?.status).toBe('banned');
    const ban = activeBan(db, IDS[2])!;
    expect(ban.reason).toBe(`Abandoned match #${matchId}`);
    expect(Math.round((Date.parse(ban.expiresAt!) - Date.now()) / 60_000)).toBe(1440);
    expect(events).toContainEqual(expect.objectContaining({ kind: 'abandon', steamid: IDS[2], matchId, minutes: 1440 }));
    for (const p of IDS.filter((x) => x !== IDS[2])) expect(getPlayer(db, p)?.status).toBe('active');
    // No rating change for anyone but the leaver, who takes a loss (owner
    // ruling 2026-10-10; tests/abandonRating.test.ts covers the math).
    expect(db.prepare('SELECT player_id FROM rating_history').all()).toEqual([{ player_id: IDS[2] }]);
    expect(db.prepare('SELECT wins, losses FROM player_ratings WHERE player_id = ?').get(IDS[2])).toEqual({ wins: 0, losses: 1 });
  });

  it('never ends a booked game (a tournament game): no abort, no ban, no release, logged once (T3b final review)', async () => {
    db.prepare("INSERT INTO bookings (id, purpose, region, starts_at, ends_at, password, tv_password, game_config, rules_json, playlist_json, games_allowed, created_by, created_at) VALUES (77, 'tournament', 'na', '2026-10-06T00:00:00Z', '2026-10-06T02:00:00Z', 'pw', 'tv', 'standard', '{}', '[\"dead_air\"]', 1, ?, '2026-10-06T00:00:00Z')").run(IDS[0]);
    db.prepare('UPDATE matches SET booking_id = 77 WHERE id = ?').run(matchId);
    let asked = 0;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const d = { ...deps(), confirm: async () => { asked++; return true; } };
      expect(await handleAbandon(d, TOKEN, IDS[2])).toBeNull();
      expect(await handleAbandon(d, TOKEN, IDS[2])).toBeNull();
      expect(warn.mock.calls.filter((c) => String(c[0]).includes('booked'))).toHaveLength(1);
    } finally {
      warn.mockRestore();
    }
    expect(asked).toBe(0);
    expect(db.prepare('SELECT state FROM matches WHERE id = ?').pluck().get(matchId)).toBe('live');
    expect(released).toEqual([]);
    expect(db.prepare('SELECT COUNT(*) AS n FROM bans').get()).toEqual({ n: 0 });
  });

  it('never ends a Saferoom game: no abort, no ban, no requeue, no release', async () => {
    db.prepare('UPDATE matches SET saferoom_game_id = 5, saferoom_night_id = 1 WHERE id = ?').run(matchId);
    let asked = 0;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const d = { ...deps(), confirm: async () => { asked++; return true; } };
      expect(await handleAbandon(d, TOKEN, IDS[2])).toBeNull();
    } finally {
      warn.mockRestore();
    }
    expect(asked).toBe(0);
    expect(db.prepare('SELECT state FROM matches WHERE id = ?').pluck().get(matchId)).toBe('live');
    expect(released).toEqual([]);
    expect(db.prepare('SELECT COUNT(*) AS n FROM bans').get()).toEqual({ n: 0 });
    expect(db.prepare('SELECT COUNT(*) AS n FROM match_abandons').get()).toEqual({ n: 0 });
  });

  it('is idempotent: the repeated heartbeat line does nothing the second time', async () => {
    await handleAbandon(deps(), TOKEN, IDS[2]);
    expect(await handleAbandon(deps(), TOKEN, IDS[2])).toBeNull();
    expect(released).toHaveLength(1);
    expect(db.prepare('SELECT COUNT(*) AS n FROM bans').get()).toEqual({ n: 1 });
  });

  it('does nothing when the server does not confirm, or the player is not on the roster', async () => {
    expect(await handleAbandon(deps(false), TOKEN, IDS[2])).toBeNull();
    expect(await handleAbandon(deps(), TOKEN, '76561199999999999')).toBeNull();
    expect((db.prepare('SELECT state FROM matches WHERE id = ?').get(matchId) as { state: string }).state).toBe('live');
    expect(released).toEqual([]);
  });

  it('escalates within 30 days: 1 day, 3 days, then 7 days', async () => {
    expect(abandonBanMinutes(db, IDS[2])).toBe(1440);
    await handleAbandon(deps(), TOKEN, IDS[2]);
    expect(abandonBanMinutes(db, IDS[2])).toBe(4320);
    db.prepare("INSERT INTO bans (player_id, reason, created_by, created_at, expires_at) VALUES (?, 'Abandoned match #99', 'system', ?, ?)")
      .run(IDS[2], new Date().toISOString(), new Date().toISOString());
    expect(abandonBanMinutes(db, IDS[2])).toBe(10080);
    db.prepare("UPDATE bans SET created_at = '2026-01-01T00:00:00.000Z'").run();
    expect(abandonBanMinutes(db, IDS[2])).toBe(1440);
  });
});

describe('abandonBanMinutes and lifted bans', () => {
  const ban = (lifted: { by: string; at: string } | null, expires: string) =>
    db.prepare("INSERT INTO bans (player_id, reason, created_by, created_at, expires_at, lifted_by, lifted_at) VALUES (?, 'Abandoned match #7', 'system', ?, ?, ?, ?)")
      .run(IDS[2], new Date(Date.now() - 3600_000).toISOString(), expires, lifted?.by ?? null, lifted?.at ?? null);
  const future = () => new Date(Date.now() + 86_400_000).toISOString();
  const past = () => new Date(Date.now() - 60_000).toISOString();

  it('a ban staff lifted early stops counting toward the next one', () => {
    ban({ by: IDS[7], at: new Date().toISOString() }, future());
    expect(abandonBanMinutes(db, IDS[2])).toBe(1440);
  });

  it('a ban that ran out and was lifted by the expiry sweep still counts: it was served', () => {
    ban({ by: 'system', at: new Date().toISOString() }, past());
    expect(abandonBanMinutes(db, IDS[2])).toBe(4320);
  });

  it('a ban a human lifted after it had already run out still counts', () => {
    ban({ by: IDS[7], at: new Date().toISOString() }, new Date(Date.now() - 3000_000).toISOString());
    expect(abandonBanMinutes(db, IDS[2])).toBe(4320);
  });
});

describe('statusShowsAbandoner', () => {
  const body = `STATUS state=live match=1\nSTATUS leave abandoner=${IDS[2]} budget=300 autounpause=1 paused=1\nSTATUS end`;
  it('matches only the recorded abandoner', () => {
    expect(statusShowsAbandoner(body, IDS[2])).toBe(true);
    expect(statusShowsAbandoner(body, IDS[3])).toBe(false);
    expect(statusShowsAbandoner(body.replace(IDS[2], 'none'), IDS[2])).toBe(false);
  });
});

describe('abandon teardown', () => {
  it('releases the box with a teardown', async () => {
    const calls: { id: number; opts: unknown }[] = [];
    const d = {
      db,
      releaser: { release: (id: number, opts: unknown) => void calls.push({ id, opts }) } as never,
      confirm: async () => true,
    };
    await handleAbandon(d, TOKEN, IDS[0]);
    // restart too: an abandon is a match ending on that box, and a box set to
    // restart-after-match cycles before it can be claimed again.
    expect(calls).toEqual([{ id: serverId, opts: { teardown: true, restart: true } }]);
  });
});

describe('abandon ban publish ordering', () => {
  // banPlayer used to run inside the same outer transaction that flips the
  // match to 'aborted', so a subscriber (ServerBanSync) could see the ban
  // before that transaction committed. A throw after the ban insert would
  // then roll back the bans row while the game server kept a PERMANENT
  // engine ban the sweep can never lift. This proves the publish now happens
  // only after the match row is already visibly 'aborted'.
  it('publishes the ban after the outer transaction commits, not from inside it', async () => {
    const seen: { change: BanChange; stateAtPublish: string | undefined }[] = [];
    const off = subscribeBanChanges((change) => {
      const row = db.prepare('SELECT state FROM matches WHERE id = ?').get(matchId) as { state: string } | undefined;
      seen.push({ change, stateAtPublish: row?.state });
    });
    expect(await handleAbandon(deps(), TOKEN, IDS[2])).toBe(matchId);
    off();
    expect(seen).toEqual([
      { change: { kind: 'ban', steamid: IDS[2], reason: `Abandoned match #${matchId}` }, stateAtPublish: 'aborted' },
    ]);
  });
});
