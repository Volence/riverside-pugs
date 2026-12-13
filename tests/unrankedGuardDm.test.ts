import { describe, it, expect, beforeEach } from 'vitest';
import { openDb, type DB } from '../src/db.js';
import { upsertPlayer, activatePlayer, linkDiscord } from '../src/players.js';
import { dmGuarded, guardDmPayload } from '../src/discord/unrankedGuardDm.js';
import { FakeTransport } from './fakes/fakeTransport.js';

const IDS = Array.from({ length: 4 }, (_, i) => `7656119800000020${i}`);

let db: DB;
let t: FakeTransport;

beforeEach(() => {
  db = openDb(':memory:');
  IDS.forEach((id, i) => {
    upsertPlayer(db, { steamid: id, name: `n${i}`, avatar: null }, []);
    activatePlayer(db, id);
  });
  linkDiscord(db, IDS[0], '900', 'd0');
  linkDiscord(db, IDS[1], '901', 'd1');
  linkDiscord(db, IDS[3], '903', 'd3');
  t = new FakeTransport();
});

const dm = (u: string, p: Parameters<FakeTransport['dm']>[1]) => t.dm(u, p);

describe('the ranked guard DM', () => {
  it('says why, with the ranked count', () => {
    const p = guardDmPayload(6);
    expect(p.content).toBe('You were taken out of the unranked queue: the ranked queue is at 6/8 and about to pop, and you are in it. If ranked falls back without popping, you can join unranked again.');
    expect(p.mentionUserIds ?? []).toEqual([]);
  });

  it('DMs only players who joined from Discord and are linked', async () => {
    const sent = await dmGuarded(db, dm, [
      { steamid: IDS[0], source: 'discord' },   // linked, from Discord: told
      { steamid: IDS[1], source: 'site' },      // joined on the site: the site tells them
      { steamid: IDS[2], source: 'discord' },   // no Discord linked
    ], 7);
    expect(sent).toBe(1);
    expect(t.dms.map((d) => d.userId)).toEqual(['900']);
    expect(t.dms[0].payload).toEqual(guardDmPayload(7));
  });

  it('a closed DM does not stop the others', async () => {
    t.dmsClosed.add('900');
    const sent = await dmGuarded(db, dm, [
      { steamid: IDS[0], source: 'discord' },
      { steamid: IDS[3], source: 'discord' },
    ], 6);
    expect(sent).toBe(1);
    expect(t.dms.map((d) => d.userId)).toEqual(['903']);
  });
});
