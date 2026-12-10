import { describe, it, expect, beforeEach, vi } from 'vitest';
import { openDb, type DB } from '../src/db.js';
import { upsertPlayer, activatePlayer } from '../src/players.js';
import { addServer } from '../src/serverPool.js';
import { setSetting } from '../src/settings.js';
import { handleAbandon, abandonBanMinutes, RANKED_ABANDON_LADDER, unrankedAbandonLadder } from '../src/abandon.js';
import { insertBan } from '../src/admin/players.js';

// An unranked abandon (owner decision 5): the game ends, aborted, and the
// abandon ban applies on the same 30-day tally, its length from the unranked
// ladder. No rating and no !gg decided end: those are ranked concepts.

const IDS = Array.from({ length: 8 }, (_, i) => `7656119900000001${i}`);
const P = IDS[2];
const TOKEN = 'u'.repeat(32);
let db: DB;
let released: number[];
let matchId: number;

beforeEach(() => {
  db = openDb(':memory:');
  for (const p of IDS) { upsertPlayer(db, { steamid: p, name: `p${p.slice(-1)}`, avatar: null }, []); activatePlayer(db, p); }
  const serverId = addServer(db, { name: 's', host: '1.2.3.4', port: 27015, rconPort: 27015, rconPassword: 'x', status: 'live' });
  released = [];
  matchId = Number(db.prepare(
    "INSERT INTO matches (season_id, state, campaign, server_id, token, kind, origin) VALUES (1, 'live', 'dead_air', ?, ?, 'unranked', 'queue')",
  ).run(serverId, TOKEN).lastInsertRowid);
  const ins = db.prepare('INSERT INTO match_players (match_id, player_id, team) VALUES (?, ?, ?)');
  IDS.forEach((p, i) => ins.run(matchId, p, i < 4 ? 'a' : 'b'));
  db.prepare("INSERT OR REPLACE INTO match_live (match_id, last_seen) VALUES (?, datetime('now'))").run(matchId);
});

const decidedDeps = () => ({
  db,
  releaser: { release: (id: number) => void released.push(id) } as never,
  confirm: async () => ({ abandoner: true, abandoners: [P], gg: { decided: 'a' as const, gap: 900, ceiling: 800, known: true } }),
  endDecided: vi.fn(async () => 'ok' as const),
});

describe('unranked abandons', () => {
  // Regression pin (ruling R8): already true before this task, since
  // handleAbandon only ends a kind 'pug' match as decided (src/abandon.ts).
  it('an unranked abandon is aborted, never ended as decided, and moves no rating (regression pin)', async () => {
    const deps = decidedDeps();
    expect(await handleAbandon(deps, TOKEN, P)).toBe(matchId);
    expect(deps.endDecided).not.toHaveBeenCalled();
    expect(db.prepare('SELECT state FROM matches WHERE id = ?').pluck().get(matchId)).toBe('aborted');
    expect(db.prepare('SELECT COUNT(*) FROM rating_history').pluck().get()).toBe(0);
  });

  it('its ban uses the unranked ladder on the shared tally, reason Abandoned match #N', async () => {
    setSetting(db, 'unranked_abandon_ban_minutes', '[30,60]');
    insertBan(db, P, 'system', 'Abandoned match #1', 1440);
    await handleAbandon(decidedDeps(), TOKEN, P);
    const ban = db.prepare('SELECT reason, created_at, expires_at FROM bans WHERE player_id = ? ORDER BY id DESC LIMIT 1')
      .get(P) as { reason: string; created_at: string; expires_at: string };
    expect(ban.reason).toBe(`Abandoned match #${matchId}`);
    expect((Date.parse(ban.expires_at) - Date.parse(ban.created_at)) / 60_000).toBe(60);
  });

  it('the unranked ladder falls back to the ranked constant when its setting is not a valid ladder', () => {
    expect(RANKED_ABANDON_LADDER).toEqual([1440, 4320, 10080]);
    setSetting(db, 'unranked_abandon_ban_minutes', '[30,60]');
    expect(unrankedAbandonLadder(db)).toEqual([30, 60]);
    for (const bad of ['', 'nope', '[]', '[30,-1]', '[1.5]', '{"a":1}']) {
      setSetting(db, 'unranked_abandon_ban_minutes', bad);
      expect(unrankedAbandonLadder(db)).toEqual(RANKED_ABANDON_LADDER);
    }
  });

  it('the shared tally picks the rung for either queue, each on its own ladder', () => {
    setSetting(db, 'unranked_abandon_ban_minutes', '[30,60]');
    insertBan(db, P, 'system', 'Abandoned match #1', 1440);
    expect(abandonBanMinutes(db, P, new Date(), 'unranked')).toBe(60);
    expect(abandonBanMinutes(db, P, new Date(), 'ranked')).toBe(4320);
    expect(abandonBanMinutes(db, P)).toBe(4320);
  });
});
