import { describe, it, expect } from 'vitest';
import { openDb, type DB } from '../src/db.js';

function columns(db: DB, table: string): string[] {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name);
}

describe('saferoom nights schema', () => {
  it('a fresh database has the three saferoom tables', () => {
    const db = openDb(':memory:');
    expect(columns(db, 'saferoom_nights')).toEqual([
      'id', 'started_by', 'started_at', 'ended_at', 'end_reason', 'password', 'voice_category_id', 'voice_meetup_id',
    ]);
    expect(columns(db, 'saferoom_games')).toEqual([
      'id', 'night_id', 'number', 'server_id', 'wanted_server_id', 'requested_at', 'ready_at', 'ended_at', 'end_reason',
      'voice_a_id', 'voice_b_id', 'campaign', 'map_requested_at', 'first_side', 'campaigns_played', 'empty_since', 'ending_at', 'seen_human_at', 'scoring_rule',
    ]);
    expect(columns(db, 'saferoom_people')).toEqual(['night_id', 'game_id', 'steamid', 'name', 'side', 'seen_at']);
  });

  it('matches has both saferoom columns, nullable', () => {
    const db = openDb(':memory:');
    const cols = db.prepare('PRAGMA table_info(matches)').all() as { name: string; notnull: number; type: string }[];
    for (const name of ['saferoom_night_id', 'saferoom_game_id']) {
      const c = cols.find((x) => x.name === name);
      expect(c, name).toBeDefined();
      expect(c!.notnull).toBe(0);
      expect(c!.type).toBe('INTEGER');
    }
  });

  it('saferoom_games has a partial index on open server_id', () => {
    const db = openDb(':memory:');
    const idx = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'saferoom_games'").all() as { sql: string }[];
    expect(idx.some((i) => /\(server_id\)\s+WHERE ended_at IS NULL/.test(i.sql))).toBe(true);
  });

  it('first_side defaults to a and only takes a or b; people keyed by (night, steamid)', () => {
    const db = openDb(':memory:');
    const night = Number(db.prepare("INSERT INTO saferoom_nights (started_by, password) VALUES ('7656', 'pw')").run().lastInsertRowid);
    const game = Number(db.prepare('INSERT INTO saferoom_games (night_id, number) VALUES (?, 1)').run(night).lastInsertRowid);
    expect(db.prepare('SELECT first_side, campaigns_played, scoring_rule FROM saferoom_games WHERE id = ?').get(game))
      .toEqual({ first_side: 'a', campaigns_played: 0, scoring_rule: 'std' });
    expect(() => db.prepare("UPDATE saferoom_games SET first_side = 'c' WHERE id = ?").run(game)).toThrow();
    db.prepare("INSERT INTO saferoom_people (night_id, game_id, steamid, side) VALUES (?, ?, 's1', 'a')").run(night, game);
    expect(() => db.prepare("INSERT INTO saferoom_people (night_id, game_id, steamid) VALUES (?, ?, 's1')").run(night, game)).toThrow();
    expect(() => db.prepare("INSERT INTO saferoom_people (night_id, game_id, steamid, side) VALUES (?, ?, 's2', 'x')").run(night, game)).toThrow();
  });
});
