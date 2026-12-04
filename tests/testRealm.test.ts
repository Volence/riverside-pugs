import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import dgram from 'node:dgram';
import type { AddressInfo } from 'node:net';
import type { FastifyInstance } from 'fastify';
import { openDb, type DB } from '../src/db.js';
import { loadConfig } from '../src/config.js';
import { buildServer } from '../src/server.js';
import { addServer } from '../src/serverPool.js';
import { subscribeAdminEvents, type AdminEvent } from '../src/adminFeed.js';
import { _resetTestRealmDrops, droppedFor, setTestRealm } from '../src/testRealm.js';
import { opsMac } from '../src/opsReport.js';

/**
 * Test realm, end to end: the real UDP listener and the real handlers behind
 * it. Every line kind a game server streams is sent twice, once from a
 * normal server and once from a test realm on the same address (told apart
 * by the sender's port, as #7 and #8 are on one box), and the test realm's
 * copy must leave every table it would have written exactly as it was.
 */

const PLAYER = '76561198030413993';
const OTHER = '76561198005192652';
const TOKEN_A = 'a'.repeat(32);
const TOKEN_B = 'b'.repeat(32);

function freeUdpPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = dgram.createSocket('udp4');
    s.on('error', reject);
    s.bind(0, '127.0.0.1', () => {
      const { port } = s.address() as AddressInfo;
      s.close(() => resolve(port));
    });
  });
}

/** Send log lines to the listener FROM a given UDP port, the way srcds sends
 *  from its game port. */
function sendFrom(fromPort: number, toPort: number, bodies: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const c = dgram.createSocket('udp4');
    c.on('error', reject);
    c.bind(fromPort, '127.0.0.1', async () => {
      try {
        for (const body of bodies) {
          const pkt = Buffer.concat([Buffer.from([0xff, 0xff, 0xff, 0xff, 0x52]), Buffer.from(`L 12/04/2026 - 14:23:01: ${body}\n`, 'utf8')]);
          await new Promise<void>((res, rej) => c.send(pkt, toPort, '127.0.0.1', (err) => (err ? rej(err) : res())));
        }
        c.close(() => resolve());
      } catch (err) { c.close(); reject(err); }
    });
  });
}
const settle = (ms = 120) => new Promise((r) => setTimeout(r, ms));

const count = (db: DB, table: string): number => (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;

/** One line of every token-less kind that writes something, plus the in-game
 *  match-create burst. */
function linesFor(token: string): { name: string; table: string; bodies: string[] }[] {
  return [
    { name: 'LilAC flag', table: 'integrity_flags', bodies: [`L4DL id=${PLAYER} cheat=3 banned=1`] },
    { name: 'spray exploit flag', table: 'integrity_flags', bodies: [`L4DS id=${PLAYER} crc=deadbeef off=1 val=2`] },
    { name: 'in-game name', table: 'player_ingame_last', bodies: [`PUGNAME steamid=${PLAYER} event=change name=Tester`] },
    { name: 'chat line', table: 'server_chat', bodies: [`PUGSAY steamid=${PLAYER} team=2 scope=all msg=hello there`] },
    { name: 'connection hash', table: 'player_networks', bodies: [`PUGNET steamid=${PLAYER} ip=203.0.113.7 cc=US`] },
    { name: '!mod call', table: 'mod_calls', bodies: [`PUGCALL steamid=${PLAYER} target=general reason=other via=game text=help`] },
    {
      name: 'match-create burst (adoption)', table: 'matches', bodies: [
        `PUG ${token} MATCH_CREATE map=l4d_vs_hospital01_apartment players=2`,
        `PUG ${token} MATCH_ROSTER steamid=${PLAYER} team=a name=one`,
        `PUG ${token} MATCH_ROSTER steamid=${OTHER} team=b name=two`,
        `PUG ${token} MATCH_CREATE_END players=2`,
      ],
    },
  ];
}

let db: DB;
let app: FastifyInstance | null = null;
let events: AdminEvent[];
let unsub: () => void;
beforeEach(() => {
  db = openDb(':memory:');
  _resetTestRealmDrops();
  events = [];
  unsub = subscribeAdminEvents((e) => { events.push(e); });
});
afterEach(async () => {
  unsub();
  await app?.close();
  app = null;
});

async function boot(): Promise<{ listen: number; normal: { id: number; port: number }; realm: { id: number; port: number } }> {
  const listen = await freeUdpPort();
  const normalPort = await freeUdpPort();
  const realmPort = await freeUdpPort();
  const normal = addServer(db, { name: 'Riverside #7', host: '127.0.0.1', port: normalPort, rconPort: 1, rconPassword: 'x' });
  const realm = addServer(db, { name: 'Riverside #8', host: '127.0.0.1', port: realmPort, rconPort: 1, rconPassword: 'x' });
  expect(setTestRealm(db, realm, true)).toEqual({ ok: true, changed: true });
  app = await buildServer({
    config: { ...loadConfig({}), devMode: false, logListenPort: listen, opsReportSecret: 's'.repeat(32) },
    db,
  });
  return { listen, normal: { id: normal, port: normalPort }, realm: { id: realm, port: realmPort } };
}

describe('test realm: the UDP log listener', () => {
  for (const row of linesFor(TOKEN_A)) {
    it(`drops a ${row.name} from a test realm, and takes the same line from a normal server`, async () => {
      const { listen, normal, realm } = await boot();
      const before = count(db, row.table);
      await sendFrom(realm.port, listen, row.bodies);
      await settle();
      expect(count(db, row.table)).toBe(before);
      expect(droppedFor(realm.id).count).toBe(row.bodies.length);
      // Nothing about it reached the admin feed either.
      expect(events.filter((e) => JSON.stringify(e).includes('Riverside #8'))).toEqual([]);

      await sendFrom(normal.port, listen, row.bodies.map((b) => b.replaceAll(TOKEN_A, TOKEN_B)));
      await settle(row.table === 'matches' ? 300 : 120);
      expect(count(db, row.table)).toBeGreaterThan(before);
      expect(droppedFor(normal.id).count).toBe(0);
    });
  }

  it('creates no player row, no match row and no server status change from a test realm burst', async () => {
    const { listen, realm } = await boot();
    const players = count(db, 'players');
    await sendFrom(realm.port, listen, linesFor(TOKEN_A).flatMap((r) => r.bodies));
    await settle(300);
    expect(count(db, 'players')).toBe(players);
    expect(count(db, 'matches')).toBe(0);
    expect(count(db, 'match_players')).toBe(0);
    expect((db.prepare('SELECT status FROM servers WHERE id = ?').get(realm.id) as { status: string }).status).not.toBe('live');
  });

  it('fails closed on a shared address when the port matches neither server', async () => {
    const { listen, realm } = await boot();
    const stray = await freeUdpPort();
    await sendFrom(stray, listen, [`L4DL id=${PLAYER} cheat=3 banned=1`]);
    await settle();
    expect(count(db, 'integrity_flags')).toBe(0);
    expect(droppedFor(realm.id).count).toBe(1);
  });

  it('turned off, the same server is heard again', async () => {
    const { listen, realm } = await boot();
    setTestRealm(db, realm.id, false);
    await sendFrom(realm.port, listen, [`L4DL id=${PLAYER} cheat=3 banned=1`]);
    await settle();
    expect(count(db, 'integrity_flags')).toBe(1);
  });
});

describe('test realm: the box ops report', () => {
  const report = (server: string) => {
    const ts = Math.floor(Date.now() / 1000);
    const payload = JSON.stringify({ server, kind: 'sm_errors', fresh: [{ plugin: 'x.smx', text: 'boom' }] });
    return { ts, payload, mac: opsMac('s'.repeat(32), ts, payload) };
  };

  it('a test realm\'s report is answered ok and posted nowhere; a normal one is posted', async () => {
    const { realm } = await boot();
    const r1 = await app!.inject({ method: 'POST', url: '/api/ops/report', payload: report('riverside #8') });
    expect(r1.statusCode).toBe(200);
    expect(events.filter((e) => e.kind === 'problem')).toEqual([]);
    expect(droppedFor(realm.id).count).toBe(1);
    const r2 = await app!.inject({ method: 'POST', url: '/api/ops/report', payload: report('Riverside #7') });
    expect(r2.statusCode).toBe(200);
    expect(events.filter((e) => e.kind === 'problem')).toHaveLength(1);
  });
});
