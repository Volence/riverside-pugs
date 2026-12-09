import { describe, expect, it } from 'vitest';
import { openDb, type DB } from '../src/db.js';
import { makePugShadowContext } from '../src/mapiShadowPugContext.js';
import { compareRecordWithPug } from '../src/mapiShadowCompare.js';
import { readMapiRecord } from '../src/mapiRecord.js';
import { buildRecord } from './helpers/mapiRecordBuild.js';

const M1 = 'l4d_vs_hospital01_apartment';
const M2 = 'l4d_vs_hospital02_subway';
const P1 = '76561198000000001';
const P2 = '76561198000000002';

/** A PUG database with one completed match (10), one live match (11), one configuring match (12). */
function seeded(): DB {
  const db = openDb(':memory:');
  db.prepare("INSERT INTO seasons (name) VALUES ('t')").run();
  for (const p of [P1, P2]) db.prepare("INSERT INTO players (steamid, name, status) VALUES (?, ?, 'active')").run(p, `p${p.slice(-1)}`);
  db.prepare(`INSERT INTO matches (id, season_id, state, campaign, winner, team_a_score, team_b_score, origin)
              VALUES (10, 1, 'completed', 'no_mercy', 'a', 900, 700, 'queue')`).run();
  db.prepare(`INSERT INTO match_maps (match_id, ordinal, map, team_a_score, team_b_score) VALUES (10, 0, ?, 500, 300), (10, 1, ?, 400, 400)`).run(M1, M2);
  db.prepare(`INSERT INTO match_players (match_id, player_id, team, si_damage, si_kills, common_kills, ff_dealt, revives, joined_map)
              VALUES (10, ?, 'a', 1200, 14, 230, 3, 2, 0), (10, ?, 'b', 800, 9, 150, 0, 1, 1)`).run(P1, P2);
  db.prepare(`INSERT INTO balance_patches (id, fingerprint, name, source, inputs_json, first_seen_at) VALUES
    (1, 'fp1', 'Folded', 'detected', '{"c:z_tank_health":"6000"}', '2026-12-01 00:00:00'),
    (2, 'fp2', 'Sighted', 'detected', '{"c:z_tank_health":"7500","p:l4dscores":"12.abcd","n":7}', '2026-12-02 00:00:00'),
    (3, 'fp3', 'Broken', 'detected', 'not json', '2026-12-03 00:00:00')`).run();
  db.prepare(`INSERT INTO match_rounds (match_id, ordinal, half, surv_team, score, patch_id, sighted_patch_id) VALUES
    (10, 0, 1, 'a', 500, 1, 2), (10, 0, 2, 'b', 300, 1, NULL), (10, 1, 1, 'b', 400, 3, NULL), (10, 1, 2, 'a', 400, NULL, NULL)`).run();

  db.prepare("INSERT INTO matches (id, season_id, state, campaign, origin) VALUES (11, 1, 'live', 'no_mercy', 'queue')").run();
  db.prepare("INSERT INTO match_live (match_id, current_map, last_seen) VALUES (11, ?, '2026-12-09 03:00:00')").run(M2);
  db.prepare('INSERT INTO match_live_maps (match_id, map, ordinal, team_a_score, team_b_score) VALUES (11, ?, 0, 100, 200)').run(M1);

  db.prepare("INSERT INTO matches (id, season_id, state, campaign, origin) VALUES (12, 1, 'configuring', 'c_custom', 'queue')").run();
  return db;
}

const key = (matchId: number, mapOrdinal = 0, half: 1 | 2 = 1, attempt = 1) => ({ matchId, attempt, mapOrdinal, half });

/** Every table's row count, and SQLite's own count of rows this connection ever changed. */
function fingerprint(db: DB) {
  const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string }[]).map((t) => t.name);
  const counts = Object.fromEntries(tables.map((t) => [t, (db.prepare(`SELECT COUNT(*) AS n FROM "${t}"`).get() as { n: number }).n]));
  const changes = (db.prepare('SELECT total_changes() AS n').get() as { n: number }).n;
  const version = db.pragma('data_version', { simple: true });
  const schema = db.pragma('schema_version', { simple: true });
  return { counts, changes, version, schema };
}

describe('makePugShadowContext: what PUG knows for a slot', () => {
  it('an unknown match is null (the upload is then a 404)', () => {
    const ctx = makePugShadowContext(seeded());
    expect(ctx(key(999))).toBeNull();
  });

  it('a completed match: the map and the dump as PUG persisted it, per ordinal', () => {
    const ctx = makePugShadowContext(seeded());
    const c = ctx(key(10, 1, 2))!;
    expect(c.expectedMap).toBe(M2);
    expect(c.dump).toMatchObject({
      matchId: 10, winner: 'a', totalA: 900, totalB: 700, skillDetect: false, skills: [],
      maps: [{ map: M1, a: 500, b: 300 }, { map: M2, a: 400, b: 400 }],
      players: [
        { steamid: P1, team: 'a', joinedMap: 0, sidmg: 1200, sikill: 14, ck: 230, ff: 3, rev: 2 },
        { steamid: P2, team: 'b', joinedMap: 1, sidmg: 800, sikill: 9, ck: 150, ff: 0, rev: 1 },
      ],
    });
    expect(ctx(key(10, 0))!.expectedMap).toBe(M1);
    expect(ctx(key(10, 2))).toBeNull(); // the match had two maps: PUG knows no map 2
  });

  it('the inventory is the patch sighted for that half, else the patch it ran on, else none', () => {
    const ctx = makePugShadowContext(seeded());
    // sighted wins over the folded patch; non-string values are dropped, never guessed
    expect(ctx(key(10, 0, 1))!.inventory).toEqual({ 'c:z_tank_health': '7500', 'p:l4dscores': '12.abcd' });
    expect(ctx(key(10, 0, 2))!.inventory).toEqual({ 'c:z_tank_health': '6000' });
    expect(ctx(key(10, 1, 1))!.inventory).toBeNull(); // unreadable JSON is no inventory
    expect(ctx(key(10, 1, 2))!.inventory).toBeNull(); // the round names no patch
  });

  it('a live match: finished maps from the feed, the map in play from the heartbeat, no dump', () => {
    const ctx = makePugShadowContext(seeded());
    const done = ctx(key(11, 0))!;
    expect(done.expectedMap).toBe(M1);
    expect(done.dump).toBeNull();
    expect(done.inventory).toBeNull();
    expect(ctx(key(11, 1))!.expectedMap).toBe(M2); // one finished map, so ordinal 1 is the map in play
    expect(ctx(key(11, 2))).toBeNull(); // not played, not planned
  });

  it('the planned map list (the booking) answers for a map not started; without one the slot is unknown', () => {
    const db = seeded();
    expect(makePugShadowContext(db)(key(12, 0))).toBeNull();
    const asked: string[] = [];
    const ctx = makePugShadowContext(db, { plannedMaps: (c) => { asked.push(c); return c === 'c_custom' ? ['cm1', 'cm2'] : undefined; } });
    expect(ctx(key(12, 0))!.expectedMap).toBe('cm1');
    expect(ctx(key(12, 1))!.expectedMap).toBe('cm2');
    expect(ctx(key(12, 2))).toBeNull();
    expect(asked).toContain('c_custom');
    // what PUG recorded wins over the plan
    const planned = makePugShadowContext(db, { plannedMaps: () => ['other_a', 'other_b', 'other_c'] });
    expect(planned(key(10, 1))!.expectedMap).toBe(M2);
    expect(planned(key(11, 0))!.expectedMap).toBe(M1);
    expect(planned(key(11, 2))!.expectedMap).toBe('other_c');
  });

  it('a completed match whose map rows are not the dump list (a gap) gives the map but no dump', () => {
    const db = seeded();
    db.prepare(`INSERT INTO matches (id, season_id, state, campaign, winner, origin) VALUES (13, 1, 'completed', 'no_mercy', 'b', 'queue')`).run();
    db.prepare('INSERT INTO match_maps (match_id, ordinal, map) VALUES (13, 1, ?)').run(M2);
    const c = makePugShadowContext(db)(key(13, 1))!;
    expect(c.expectedMap).toBe(M2);
    expect(c.dump).toBeNull();
  });

  it('feeds the shadow compare: the record agrees with PUG, and a wrong map is a finding, not a change', () => {
    const db = seeded();
    const ctx = makePugShadowContext(db);
    const rec = readMapiRecord(buildRecord({ header: { matchId: '10', mapOrdinal: 1 } }));
    const agree = compareRecordWithPug(rec, { ...ctx(key(10, 0, 1))!, ...key(10, 0, 1) });
    expect(agree.authority).toBe('pug-dump');
    expect(agree.matched.map((i) => i.key)).toEqual(expect.arrayContaining(['map', 'map (dump)', 'match_id']));
    const wrong = compareRecordWithPug(rec, { ...ctx(key(10, 1, 1))!, ...key(10, 1, 1) });
    expect(wrong.verdict).toBe('disagree');
    expect(wrong.mismatched.map((i) => i.key)).toEqual(expect.arrayContaining(['map']));
  });
});

describe('makePugShadowContext: read-only, checked', () => {
  it('no lookup changes a row, a table or the schema of the PUG database', () => {
    const db = seeded();
    const before = fingerprint(db);
    const ctx = makePugShadowContext(db, { plannedMaps: () => ['a', 'b', 'c'] });
    for (const m of [10, 11, 12, 13, 999]) for (const o of [0, 1, 2, 3]) for (const h of [1, 2] as const) ctx(key(m, o, h));
    expect(fingerprint(db)).toEqual(before);
  });

  it('works on a connection SQLite itself holds read-only (query_only): a write there would throw', () => {
    const db = seeded();
    const ctx = makePugShadowContext(db);
    db.pragma('query_only = ON');
    expect(() => db.prepare("UPDATE matches SET winner = 'b' WHERE id = 10").run()).toThrow(/readonly/);
    expect(ctx(key(10, 0, 1))!.expectedMap).toBe(M1);
    expect(ctx(key(11, 1, 1))!.expectedMap).toBe(M2);
    expect(ctx(key(999))).toBeNull();
    db.pragma('query_only = OFF');
  });

  it('refuses to be built when a statement is not read-only', () => {
    const db = seeded();
    let n = 0;
    const tampered = new Proxy(db, {
      get(target, prop) {
        if (prop === 'prepare') {
          // the third statement prepared is a real write (never run): what a careless edit would produce
          return (sql: string) => target.prepare(++n === 3 ? 'UPDATE matches SET winner = winner WHERE id = ?' : sql);
        }
        return Reflect.get(target, prop);
      },
    }) as DB;
    expect(() => makePugShadowContext(tampered)).toThrow(/is not read-only; the shadow ingest never writes PUG state/);
    expect(n).toBe(3); // refused at that statement, before any lookup exists
    expect(fingerprint(db).changes).toBe(fingerprint(seeded()).changes); // and the write was never run
  });
});
