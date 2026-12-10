import { describe, it, expect } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb, rebuildWithCheck, MATCH_KIND_CHECK, MATCH_KIND_CHECK_V1, type DB } from '../src/db.js';
import { upsertPlayer } from '../src/players.js';
import { getSetting, setSetting } from '../src/settings.js';
import { settingDef, validateSetting } from '../src/settingsSchema.js';

const P = '76561199000000001';

describe('unranked schema', () => {
  it('accepts kind unranked on a fresh database', () => {
    const db = openDb(':memory:');
    expect(() => db.prepare("INSERT INTO matches (season_id, state, campaign, kind, origin) VALUES (1, 'live', 'c', 'unranked', 'queue')").run()).not.toThrow();
    expect(() => db.prepare("INSERT INTO matches (season_id, state, campaign, kind) VALUES (1, 'live', 'c', 'ranked')").run()).toThrow(/CHECK/);
  });

  it('upgrades an old-CHECK file database in place', () => {
    // A real file db, narrowed back to the V1 CHECK, with rows, a child row and a gap in the ids.
    const dir = mkdtempSync(join(tmpdir(), 'unranked-')); const file = join(dir, 'pug.db');
    let db = openDb(file);
    upsertPlayer(db, { steamid: P, name: 'p', avatar: null }, []);
    const ins = db.prepare("INSERT INTO matches (season_id, state, campaign) VALUES (1, 'completed', 'c')");
    const a = Number(ins.run().lastInsertRowid); const b = Number(ins.run().lastInsertRowid);
    db.prepare("INSERT INTO match_players (match_id, player_id, team) VALUES (?, ?, 'a')").run(b, P);
    db.prepare("UPDATE sqlite_sequence SET seq = 40 WHERE name = 'matches'").run(); // a gap the rebuild must keep
    const indexes = (d: DB) => (d.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'matches' AND sql IS NOT NULL ORDER BY name").all() as { name: string }[]).map((r) => r.name);
    const before = indexes(db);
    rebuildWithCheck(db, 'matches', MATCH_KIND_CHECK, MATCH_KIND_CHECK_V1);
    db.close();
    db = openDb(file);
    expect(db.prepare("SELECT sql FROM sqlite_master WHERE name = 'matches'").get()).toMatchObject({ sql: expect.stringContaining("'unranked'") });
    expect((db.prepare('SELECT id FROM matches ORDER BY id').all() as { id: number }[]).map((r) => r.id)).toEqual([a, b]);
    expect(db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'matches'").get()).toEqual({ seq: 40 });
    expect(indexes(db)).toEqual(before);
    expect(db.prepare('SELECT COUNT(*) AS n FROM match_players WHERE match_id = ?').get(b)).toEqual({ n: 1 });
    const id = Number(db.prepare("INSERT INTO matches (season_id, state, campaign, kind) VALUES (1, 'live', 'c', 'unranked')").run().lastInsertRowid);
    expect(id).toBe(41);
    db.close(); const again = openDb(file); // second open is a no-op
    expect(again.prepare('SELECT COUNT(*) AS n FROM matches').get()).toEqual({ n: 3 });
    again.close(); rmSync(dir, { recursive: true, force: true });
  });

  it('records which queue an offense came from, ranked by default', () => {
    const db = openDb(':memory:');
    upsertPlayer(db, { steamid: P, name: 'p', avatar: null }, []);
    db.prepare("INSERT INTO penalties (player_id, kind, created_at) VALUES (?, 'ready_fail', '2026-12-08T00:00:00Z')").run(P);
    expect(db.prepare('SELECT queue FROM penalties').get()).toEqual({ queue: 'ranked' });
    expect(() => db.prepare("INSERT INTO penalties (player_id, kind, created_at, queue) VALUES (?, 'no_show', 'x', 'casual')").run(P)).toThrow(/CHECK/);
  });

  it('seeds the unranked settings from the ranked values at first open', () => {
    const dir = mkdtempSync(join(tmpdir(), 'unranked-')); const file = join(dir, 'pug.db');
    let db = openDb(file);
    setSetting(db, 'penalty_minutes', '[2,4]');
    setSetting(db, 'queue_alert_cooldown_minutes', '30');
    db.prepare("DELETE FROM settings WHERE key IN ('unranked_penalty_minutes', 'unranked_alert_cooldown_minutes')").run();
    db.close(); db = openDb(file);
    expect(getSetting(db, 'unranked_penalty_minutes')).toBe('[2,4]');
    expect(getSetting(db, 'unranked_alert_cooldown_minutes')).toBe('30');
    expect(getSetting(db, 'unranked_noshow_penalty_minutes')).toBe(getSetting(db, 'noshow_penalty_minutes'));
    expect(getSetting(db, 'unranked_queue_enabled')).toBe('0');
    expect(getSetting(db, 'unranked_ranked_guard')).toBe('6');
    db.close(); rmSync(dir, { recursive: true, force: true });
  });

  it('validates the Discord ids and the guard', () => {
    expect(validateSetting('discord_unranked_channel_id', 'abc')).toMatchObject({ ok: false });
    expect(validateSetting('discord_unranked_role_id', '123456789012345678')).toEqual({ ok: true, value: '123456789012345678' });
    expect(validateSetting('unranked_ranked_guard', 9)).toMatchObject({ ok: false });
  });

  it('the Unranked ladder help says the lengths are used in order and a later offense never shortens a running one', () => {
    const help = (key: string) => settingDef(key)?.help ?? '';
    expect(help('unranked_penalty_minutes')).toContain('used in order');
    expect(help('unranked_penalty_minutes')).toContain('A later offense never shortens a timeout already running');
    expect(help('unranked_noshow_penalty_minutes')).toContain('used in order');
    expect(help('unranked_noshow_penalty_minutes')).toContain('A later no-show never shortens a timeout already running');
    expect(help('unranked_abandon_ban_minutes')).toContain('used in order');
    expect(help('unranked_abandon_ban_minutes')).toContain('A later abandon never shortens a ban already running');
    for (const key of ['unranked_penalty_minutes', 'unranked_noshow_penalty_minutes', 'unranked_abandon_ban_minutes']) {
      expect(help(key)).not.toMatch(/\u2014|\u2013/);
    }
  });
});
