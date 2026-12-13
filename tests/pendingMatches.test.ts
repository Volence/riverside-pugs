import { describe, it, expect } from 'vitest';
import { openDb, type DB } from '../src/db.js';
import { currentSeasonId } from '../src/players.js';
import { PendingMatches } from '../src/pendingMatches.js';
import { addServer, setEnabled } from '../src/serverPool.js';

function configuringMatch(db: DB): number {
  return Number(
    db.prepare("INSERT INTO matches (season_id, state, campaign) VALUES (?, 'configuring', 'no_mercy')")
      .run(currentSeasonId(db)).lastInsertRowid,
  );
}

function configuringMatchOfKind(db: DB, kind: 'pug' | 'unranked'): number {
  return Number(
    db.prepare("INSERT INTO matches (season_id, state, campaign, kind) VALUES (?, 'configuring', 'no_mercy', ?)")
      .run(currentSeasonId(db), kind).lastInsertRowid,
  );
}

describe('PendingMatches', () => {
  it('retries the oldest waiting match when a box frees', async () => {
    const db = openDb(':memory:');
    const a = configuringMatch(db);
    const b = configuringMatch(db);
    const tried: number[] = [];
    const pending = new PendingMatches(db, async (id) => { tried.push(id); });

    pending.add(a);
    pending.add(b);
    pending.drain();
    await new Promise((r) => setImmediate(r));

    expect(tried).toEqual([a]);
    expect(pending.size()).toBe(1);
  });

  it('drain retries the oldest waiting ranked match before an older unranked one', async () => {
    const db = openDb(':memory:');
    const u = configuringMatchOfKind(db, 'unranked');
    const r = configuringMatchOfKind(db, 'pug');
    expect(u).toBeLessThan(r);
    const tried: number[] = [];
    const pending = new PendingMatches(db, async (id) => { tried.push(id); });

    pending.add(u);
    pending.add(r);
    pending.drain();
    await new Promise((res) => setImmediate(res));
    expect(tried).toEqual([r]);
    expect(pending.size()).toBe(1);

    pending.drain();
    await new Promise((res) => setImmediate(res));
    expect(tried).toEqual([r, u]);
    expect(pending.size()).toBe(0);
  });

  it('does not retry a match that is no longer configuring', async () => {
    const db = openDb(':memory:');
    const id = configuringMatch(db);
    const tried: number[] = [];
    const pending = new PendingMatches(db, async (i) => { tried.push(i); });

    pending.add(id);
    db.prepare("UPDATE matches SET state = 'aborted' WHERE id = ?").run(id);
    pending.drain();
    await new Promise((r) => setImmediate(r));

    expect(tried).toEqual([]);
    expect(pending.size()).toBe(0);
  });

  it('never queues the same match twice', () => {
    const db = openDb(':memory:');
    const id = configuringMatch(db);
    const pending = new PendingMatches(db, async () => {});

    pending.add(id);
    pending.add(id);

    expect(pending.size()).toBe(1);
  });

  it('rebuilds from the database at boot so a restart does not strand anyone', () => {
    const db = openDb(':memory:');
    const a = configuringMatch(db);
    const b = configuringMatch(db);
    db.prepare("UPDATE matches SET state = 'live' WHERE id = ?").run(b);
    const pending = new PendingMatches(db, async () => {});

    pending.rebuildFromDb();

    expect(pending.size()).toBe(1);
  });

  // 2026-11-30, match 1346: the watchdog had drained every box, an operator set
  // enabled=1 straight in the database, and nothing freed a server, so the
  // waiting match never heard about it until the site restarted.
  it('sweep retries a waiting match once a box is claimable by any route', async () => {
    const db = openDb(':memory:');
    const id = configuringMatch(db);
    const box = addServer(db, { name: 'S1', host: '127.0.0.1', port: 27015, rconPort: 27015, rconPassword: 'x' });
    setEnabled(db, box, false);
    const tried: number[] = [];
    const pending = new PendingMatches(db, async (i) => { tried.push(i); });
    pending.add(id);

    pending.sweep();
    await new Promise((r) => setImmediate(r));
    expect(tried).toEqual([]);
    expect(pending.size()).toBe(1);

    db.prepare('UPDATE servers SET enabled = 1 WHERE id = ?').run(box);
    pending.sweep();
    await new Promise((r) => setImmediate(r));
    expect(tried).toEqual([id]);
  });

  it('sweep does nothing with no match waiting', async () => {
    const db = openDb(':memory:');
    addServer(db, { name: 'S1', host: '127.0.0.1', port: 27015, rconPort: 27015, rconPassword: 'x' });
    const tried: number[] = [];
    const pending = new PendingMatches(db, async (i) => { tried.push(i); });
    pending.sweep();
    await new Promise((r) => setImmediate(r));
    expect(tried).toEqual([]);
  });
});
