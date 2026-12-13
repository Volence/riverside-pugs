import { subscribeAdminEvents } from '../src/adminFeed.js';
import { subscribeMatchAborts } from '../src/matchAborts.js';
import { setLogSecret } from '../src/logAuth.js';
import { setSetting } from '../src/settings.js';
import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import net from 'node:net';
import { openDb, type DB } from '../src/db.js';
import { RealOrchestrator, readyNotice } from '../src/orchestrator.js';
import { ServerReleaser } from '../src/serverRelease.js';
import { addServer, getServer, setHasDlc4 } from '../src/serverPool.js';
import { LogListener } from '../src/logListener.js';
import { currentSeasonId } from '../src/players.js';
import {
  decodePackets, encodePacket, SERVERDATA_AUTH, SERVERDATA_AUTH_RESPONSE,
  SERVERDATA_EXECCOMMAND, SERVERDATA_RESPONSE_VALUE,
} from '../src/rconPacket.js';
import { pugReply, watchCauselessAborts } from './helpers.js';
import { deleteCampaign, insertDraft, publishCampaign, setInstall } from '../src/customCampaigns.js';
import { invalidateCampaignCache, setMissionsDirs } from '../src/campaignRegistry.js';

function fakeServer(
  dumpBody: string | ((cmd: string) => string),
  overrides: Record<string, string> = {},
  // Keyed by command name: how long the box is busy before it answers, which
  // is what a map load does to srcds (nothing is sent until the load is over).
  busyMs: Record<string, number> = {},
): Promise<{ port: number; cmds: string[]; close: () => Promise<void> }> {
  const cmds: string[] = [];
  return new Promise((resolve) => {
    const server = net.createServer((rawSock) => {
      let buf: Buffer = Buffer.alloc(0);
      let free: Promise<void> = Promise.resolve();
      const sock = {
        on: rawSock.on.bind(rawSock),
        write: (b: Buffer) => { void free.then(() => { if (!rawSock.destroyed) rawSock.write(b); }); },
      };
      sock.on('data', (chunk) => {
        buf = Buffer.concat([buf, chunk as Buffer]);
        const { packets, rest } = decodePackets(buf);
        buf = rest;
        for (const p of packets) {
          if (p.type === SERVERDATA_AUTH) {
            sock.write(encodePacket(0, SERVERDATA_RESPONSE_VALUE, ''));
            sock.write(encodePacket(p.id, SERVERDATA_AUTH_RESPONSE, ''));
          } else if (p.type === SERVERDATA_EXECCOMMAND) {
            cmds.push(p.body);
            const busy = busyMs[p.body.split(' ')[0]];
            if (busy) free = free.then(() => new Promise((r) => setTimeout(r, busy)));
            // Keyed by command name: how a test stands in for a plugin too old
            // to know a command, which srcds answers with "Unknown command".
            const canned = overrides[p.body.split(' ')[0]];
            sock.write(encodePacket(p.id, SERVERDATA_RESPONSE_VALUE, canned ?? pugReply(p.body, dumpBody)));
          } else if (p.type === SERVERDATA_RESPONSE_VALUE) {
            // The client's multi-packet terminator. Source answers it with an
            // empty packet and then four junk bytes, both under the marker id.
            sock.write(encodePacket(p.id, SERVERDATA_RESPONSE_VALUE, ''));
            sock.write(encodePacket(p.id, SERVERDATA_RESPONSE_VALUE, '\u0000\u0001\u0000\u0000'));
          }
        }
      });
    });
    server.listen(0, '127.0.0.1', () => {
      resolve({
        port: (server.address() as net.AddressInfo).port,
        cmds,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

const IDS = Array.from({ length: 8 }, (_, i) => `7656119800000000${i + 1}`);

function seedMatch(db: DB, campaign = 'no_mercy'): number {
  const season = currentSeasonId(db);
  for (const id of IDS) db.prepare('INSERT INTO players (steamid, name) VALUES (?, ?)').run(id, `p${id.slice(-1)}`);
  const mid = Number(
    db.prepare("INSERT INTO matches (season_id, state, campaign) VALUES (?, 'configuring', ?)")
      .run(season, campaign).lastInsertRowid,
  );
  IDS.forEach((id, i) => db.prepare('INSERT INTO match_players (match_id, player_id, team) VALUES (?, ?, ?)')
    .run(mid, id, i < 4 ? 'a' : 'b'));
  return mid;
}

let cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const c of cleanup) await c(); cleanup = []; });

let db: DB;
beforeEach(() => { db = openDb(':memory:'); });

describe('RealOrchestrator', () => {
  // Matches 1272 and 1289 (2026-11-23, 2026-11-26): srcds answers changelevel
  // only once the map has loaded, c3m1_plankcountry takes 5.4 s on Riverside
  // #7, and the 5 s exec timeout aborted both as setup_failed.
  it('setupMatch waits out a map load that is longer than the rcon exec timeout', async () => {
    const srv = await fakeServer('', {}, { changelevel: 600 });
    cleanup.push(srv.close);
    const serverId = addServer(db, { name: 's', host: '127.0.0.1', port: 27015, rconPort: srv.port, rconPassword: 'secret' });
    const listener = new LogListener(() => {});
    await listener.listen(0);
    cleanup.push(() => listener.close());
    const orch = new RealOrchestrator({
      db, listener, logPublicAddress: '127.0.0.1:27500',
      releaser: new ServerReleaser(db, async () => {}),
      makeRcon: (o) => ({ ...o, timeoutMs: 300 }),
    });
    const mid = seedMatch(db);
    await orch.setupMatch(mid);

    const m = db.prepare('SELECT state, abort_cause FROM matches WHERE id = ?').get(mid) as any;
    expect(m).toEqual({ state: 'live', abort_cause: null });
    expect(getServer(db, serverId)!.status).toBe('live');
  });

  it('setupMatch reserves a server, configures it over RCON, marks match live', async () => {
    const srv = await fakeServer('');
    cleanup.push(srv.close);
    const serverId = addServer(db, { name: 's', host: '127.0.0.1', port: 27015, rconPort: srv.port, rconPassword: 'secret' });
    const listener = new LogListener(() => {});
    await listener.listen(0);
    cleanup.push(() => listener.close());

    const releaser = new ServerReleaser(db, async () => {});
    const orch = new RealOrchestrator({
      db, listener,
      logPublicAddress: '127.0.0.1:27500',
      releaser,
      makeRcon: (o) => o,
    });
    const mid = seedMatch(db);
    await orch.setupMatch(mid);

    expect(getServer(db, serverId)!.status).toBe('live');
    const m = db.prepare('SELECT * FROM matches WHERE id = ?').get(mid) as any;
    expect(m.state).toBe('live');
    expect(m.server_id).toBe(serverId);
    expect(m.token).toMatch(/^[0-9a-f]{32}$/);

    expect(srv.cmds.some((c) => c.startsWith('logaddress_add 127.0.0.1:27500'))).toBe(true);
    expect(srv.cmds.filter((c) => c.startsWith('sm_pug_roster'))).toHaveLength(8);
    // Tank order (src/tankOrder.ts): a slot 1..4 per team on each roster line,
    // then one shuffled order of the four slots, after the roster.
    const slots = srv.cmds.filter((c) => c.startsWith('sm_pug_roster'))
      .map((c) => /^sm_pug_roster "\d{17}:[ab]:0:([1-4])"$/.exec(c)?.[1]);
    expect(slots.slice(0, 4).sort()).toEqual(['1', '2', '3', '4']);
    expect(slots.slice(4).sort()).toEqual(['1', '2', '3', '4']);
    const order = srv.cmds.findIndex((c) => /^sm_pug_tankorder [1-4]{4}$/.test(c));
    expect(order).toBeGreaterThan(srv.cmds.map((c) => c.startsWith('sm_pug_roster')).lastIndexOf(true));
    expect(srv.cmds[order]!.slice(-4).split('').sort().join('')).toBe('1234');
    expect(srv.cmds.some((c) => c.startsWith(`sm_pug_match ${mid} ${m.token} no_mercy`))).toBe(true);
    expect(srv.cmds.some((c) => c.startsWith('changelevel'))).toBe(true);
    // Shown on the ready-up panel; must follow pug_match, which sets the generic one.
    const notice = srv.cmds.indexOf(`l4d_ready_league_notice "Season 1 - PUG #${mid}"`);
    expect(notice).toBeGreaterThan(srv.cmds.indexOf('exec pug_match'));
    // The leaver rules come from the settings, after pug_match.
    expect(srv.cmds.indexOf('sm_pug_leave_budget 300')).toBeGreaterThan(srv.cmds.indexOf('exec pug_match'));
    expect(srv.cmds).toContain('sm_pug_leave_autounpause 1');
    // The hold ceiling, from clock_hold_max_minutes (30), and what its reply
    // says about the plugin: anything but "Unknown command" is 0.3.4 or later.
    expect(srv.cmds).toContain('sm_pug_leave_hold_max 1800');
    expect(m.leave_control).toBe(1);
  });

  it('health-run real mode: a stock match is sent l4d_score_mode 0 with no version probe', async () => {
    const srv = await fakeServer('');
    cleanup.push(srv.close);
    addServer(db, { name: 's', host: '127.0.0.1', port: 27015, rconPort: srv.port, rconPassword: 'secret' });
    const listener = new LogListener(() => {});
    await listener.listen(0);
    cleanup.push(() => listener.close());
    const orch = new RealOrchestrator({
      db, listener, logPublicAddress: '127.0.0.1:27500', releaser: new ServerReleaser(db, async () => {}), makeRcon: (o) => o,
    });
    const mid = seedMatch(db);
    await orch.setupMatch(mid);
    // One line, before exec pug_match: nothing added to the window after it.
    expect(srv.cmds.filter((c) => c.startsWith('l4d_score_mode'))).toEqual(['l4d_score_mode 0']);
    expect(srv.cmds.indexOf('l4d_score_mode 0')).toBe(srv.cmds.indexOf('exec pug_match') - 1);
    expect(srv.cmds).not.toContain('sm_pug_version');
    expect(db.prepare('SELECT state, scoring_rule FROM matches WHERE id = ?').get(mid)).toEqual({ state: 'live', scoring_rule: 'std' });
  });

  it('health-run real mode: a health-run match on an older pug-match is played as std', async () => {
    const srv = await fakeServer('', { sm_pug_version: 'Unknown command "sm_pug_version"' });
    cleanup.push(srv.close);
    addServer(db, { name: 's', host: '127.0.0.1', port: 27015, rconPort: srv.port, rconPassword: 'secret' });
    const listener = new LogListener(() => {});
    await listener.listen(0);
    cleanup.push(() => listener.close());
    const orch = new RealOrchestrator({
      db, listener, logPublicAddress: '127.0.0.1:27500', releaser: new ServerReleaser(db, async () => {}), makeRcon: (o) => o,
    });
    const mid = seedMatch(db);
    db.prepare("UPDATE matches SET scoring_rule = 'hr2', origin = 'queue' WHERE id = ?").run(mid);
    db.prepare("INSERT INTO settings (key, value) VALUES ('health_run_real_mode', 'all_pugs')").run();
    await orch.setupMatch(mid);
    expect(srv.cmds.slice(srv.cmds.indexOf('sm_pug_version'), srv.cmds.indexOf('exec pug_match') + 1))
      .toEqual(['sm_pug_version', 'l4d_score_mode 0', 'exec pug_match']);
    expect(srv.cmds).not.toContain('l4d_score_mode 1');
    expect(db.prepare('SELECT state, scoring_rule FROM matches WHERE id = ?').get(mid)).toEqual({ state: 'live', scoring_rule: 'std' });
  });

  it('health-run real mode: a staff-picked match (setting selected) on a ready server is sent l4d_score_mode 1', async () => {
    const srv = await fakeServer('', { sm_pug_version: '"sm_pug_version" = "0.3.53" ( def. "0.3.53" )' });
    cleanup.push(srv.close);
    addServer(db, { name: 's', host: '127.0.0.1', port: 27015, rconPort: srv.port, rconPassword: 'secret' });
    const listener = new LogListener(() => {});
    await listener.listen(0);
    cleanup.push(() => listener.close());
    const orch = new RealOrchestrator({
      db, listener, logPublicAddress: '127.0.0.1:27500', releaser: new ServerReleaser(db, async () => {}), makeRcon: (o) => o,
    });
    const mid = seedMatch(db);
    db.prepare("UPDATE matches SET origin = 'queue', hr_pick = 1 WHERE id = ?").run(mid);
    db.prepare("INSERT INTO settings (key, value) VALUES ('health_run_real_mode', 'selected')").run();
    await orch.setupMatch(mid);
    expect(srv.cmds.slice(srv.cmds.indexOf('sm_pug_version'), srv.cmds.indexOf('exec pug_match') + 1))
      .toEqual(['sm_pug_version', 'l4d_score_mode 1', 'exec pug_match']);
    expect(db.prepare('SELECT scoring_rule FROM matches WHERE id = ?').get(mid)).toEqual({ scoring_rule: 'hr2' });
    expect((db.prepare('SELECT score_mode_sent_at FROM matches WHERE id = ?').get(mid) as { score_mode_sent_at: string | null }).score_mode_sent_at).not.toBeNull();
    // The in-game ready-up panel tells the players.
    expect(srv.cmds.find((c) => c.startsWith('l4d_ready_league_notice'))).toMatch(/Health-run scoring/);
  });

  it('notices a plugin too old for clock control, and sets the match up anyway', async () => {
    const srv = await fakeServer('', { sm_pug_leave_hold_max: 'Unknown command "sm_pug_leave_hold_max"' });
    cleanup.push(srv.close);
    addServer(db, { name: 's', host: '127.0.0.1', port: 27015, rconPort: srv.port, rconPassword: 'secret' });
    const listener = new LogListener(() => {});
    await listener.listen(0);
    cleanup.push(() => listener.close());
    const orch = new RealOrchestrator({
      db, listener, logPublicAddress: '127.0.0.1:27500', releaser: new ServerReleaser(db, async () => {}), makeRcon: (o) => o,
    });
    const mid = seedMatch(db);
    await orch.setupMatch(mid);

    const m = db.prepare('SELECT state, leave_control FROM matches WHERE id = ?').get(mid) as { state: string; leave_control: number | null };
    expect(m).toEqual({ state: 'live', leave_control: 0 });
  });

  it('pushes the DEFAULT leaver rules when their settings rows are blank, never 0', async () => {
    // These rows are hand-edited in sqlite, and Number('') is 0, not NaN, so
    // a blank one sails past an integer check. The same bug once aborted every
    // live match through noshow_minutes (src/noShow.ts). Here it is quieter
    // and worse: `sm_pug_leave_hold_max 0` is clamped by the cvar to its own
    // lower bound of 10, so every Hold on that match releases itself after ten
    // seconds while the board's tooltip promises thirty minutes, and
    // `sm_pug_leave_budget 0` turns leave tracking off for the match.
    setSetting(db, 'clock_hold_max_minutes', '');
    setSetting(db, 'leave_budget_seconds', '   ');
    const srv = await fakeServer('');
    cleanup.push(srv.close);
    addServer(db, { name: 's', host: '127.0.0.1', port: 27015, rconPort: srv.port, rconPassword: 'secret' });
    const listener = new LogListener(() => {});
    await listener.listen(0);
    cleanup.push(() => listener.close());
    const orch = new RealOrchestrator({
      db, listener, logPublicAddress: '127.0.0.1:27500', releaser: new ServerReleaser(db, async () => {}), makeRcon: (o) => o,
    });
    await orch.setupMatch(seedMatch(db));

    expect(srv.cmds).toContain('sm_pug_leave_budget 300');
    expect(srv.cmds).toContain('sm_pug_leave_hold_max 1800');
  });

  it('unrelated "Unknown command" console noise in the same reply is not read as an old plugin', async () => {
    // A real console can answer an unrelated command with "Unknown command"
    // in the same window an rcon reply is collected from; the probe must key
    // on the cvar it actually asked about, not on the words anywhere in the body.
    const srv = await fakeServer('', { sm_pug_leave_hold_max: 'Unknown command "sm_cvar"' });
    cleanup.push(srv.close);
    addServer(db, { name: 's', host: '127.0.0.1', port: 27015, rconPort: srv.port, rconPassword: 'secret' });
    const listener = new LogListener(() => {});
    await listener.listen(0);
    cleanup.push(() => listener.close());
    const orch = new RealOrchestrator({
      db, listener, logPublicAddress: '127.0.0.1:27500', releaser: new ServerReleaser(db, async () => {}), makeRcon: (o) => o,
    });
    const mid = seedMatch(db);
    await orch.setupMatch(mid);

    const m = db.prepare('SELECT state, leave_control FROM matches WHERE id = ?').get(mid) as { state: string; leave_control: number | null };
    expect(m).toEqual({ state: 'live', leave_control: 1 });
  });


  it('stamps went_live_at when the match goes live', async () => {
    const srv = await fakeServer('');
    cleanup.push(srv.close);
    addServer(db, { name: 's', host: '127.0.0.1', port: 27015, rconPort: srv.port, rconPassword: 'secret' });
    const listener = new LogListener(() => {});
    await listener.listen(0);
    cleanup.push(() => listener.close());

    const releaser = new ServerReleaser(db, async () => {});
    const orch = new RealOrchestrator({
      db, listener,
      logPublicAddress: '127.0.0.1:27500',
      releaser,
      makeRcon: (o) => o,
    });
    const mid = seedMatch(db);
    await orch.setupMatch(mid);

    const row = db.prepare('SELECT state, went_live_at FROM matches WHERE id = ?').get(mid) as
      { state: string; went_live_at: string | null };
    expect(row.state).toBe('live');
    expect(row.went_live_at).not.toBeNull();
  });

  it('waits rather than aborting when no server is idle', async () => {
    const orch = new RealOrchestrator({
      db, listener: new LogListener(() => {}),
      logPublicAddress: '127.0.0.1:27500', releaser: new ServerReleaser(db, async () => {}), makeRcon: (o) => o,
    });
    const mid = seedMatch(db);
    const pended: number[] = [];
    orch.onNoServer = (id: number) => pended.push(id);

    await orch.setupMatch(mid);

    expect((db.prepare('SELECT state FROM matches WHERE id = ?').get(mid) as any).state)
      .toBe('configuring');
    expect(pended).toEqual([mid]);
  });

  it('setupMatch aborts (and does not pend) when the rcon setup itself fails', async () => {
    const cmds: string[] = [];
    const srv = await new Promise<{ port: number; close: () => Promise<void> }>((resolve) => {
      const server = net.createServer((sock) => {
        let buf: Buffer = Buffer.alloc(0);
        sock.on('data', (chunk) => {
          buf = Buffer.concat([buf, chunk as Buffer]);
          const { packets, rest } = decodePackets(buf);
          buf = rest;
          for (const p of packets) {
            if (p.type === SERVERDATA_AUTH) {
              sock.write(encodePacket(0, SERVERDATA_RESPONSE_VALUE, ''));
              sock.write(encodePacket(p.id, SERVERDATA_AUTH_RESPONSE, ''));
            } else if (p.type === SERVERDATA_EXECCOMMAND) {
              cmds.push(p.body);
              // The plugin refuses the match itself, the way it does on the real
              // box for a bad arg: PUGERR rather than PUGOK. expectPugOk throws,
              // and setupMatch must take the catch-block abort path here, not the
              // no-idle-server path: this test is what tells those two apart.
              if (p.body.startsWith('sm_pug_match')) {
                sock.write(encodePacket(p.id, SERVERDATA_RESPONSE_VALUE, 'PUGERR bad campaign'));
              } else {
                sock.write(encodePacket(p.id, SERVERDATA_RESPONSE_VALUE, pugReply(p.body, '')));
              }
            } else if (p.type === SERVERDATA_RESPONSE_VALUE) {
              sock.write(encodePacket(p.id, SERVERDATA_RESPONSE_VALUE, ''));
              sock.write(encodePacket(p.id, SERVERDATA_RESPONSE_VALUE, '\u0000\u0001\u0000\u0000'));
            }
          }
        });
      });
      server.listen(0, '127.0.0.1', () => {
        resolve({
          port: (server.address() as net.AddressInfo).port,
          close: () => new Promise((r) => server.close(() => r())),
        });
      });
    });
    cleanup.push(srv.close);
    const serverId = addServer(db, { name: 's', host: '127.0.0.1', port: 27015, rconPort: srv.port, rconPassword: 'secret' });
    const listener = new LogListener(() => {});
    await listener.listen(0);
    cleanup.push(() => listener.close());

    const pended: number[] = [];
    const orch = new RealOrchestrator({
      db, listener, logPublicAddress: '127.0.0.1:27500',
      releaser: new ServerReleaser(db, async () => {}),
      makeRcon: (o) => o,
      onNoServer: (id) => pended.push(id),
    });
    const mid = seedMatch(db);
    const events: { kind: string; text?: string; matchId?: number }[] = [];
    const order: string[] = [];
    const offEvents = subscribeAdminEvents((e) => { events.push(e as never); order.push(e.kind); });
    const requeued: string[][] = [];
    // Three of the eight cannot queue right now (a ban, a timeout), so the
    // matchmaker puts five back, and the feed line must say five.
    const offAborts = subscribeMatchAborts((e) => {
      if (e.db !== db) return;
      requeued.push(e.requeueIds);
      order.push('requeue');
      return e.requeueIds.slice(0, 5);
    });
    const causeless = watchCauselessAborts(db);

    try {
      await orch.setupMatch(mid);
    } finally {
      offEvents();
      offAborts();
    }
    expect(causeless()).toEqual([]);

    const row = db.prepare('SELECT state, ended_at, abort_cause, token FROM matches WHERE id = ?').get(mid) as
      { state: string; ended_at: string | null; abort_cause: string | null; token: string };
    expect(row.state).toBe('aborted');
    expect(getServer(db, serverId)!.status).toBe('idle');
    // The invariant this task introduces: a broken setup must never be
    // mistaken for "no server was free" and pended, or a permanently broken
    // box would pin the queue retrying a setup that can never succeed.
    expect(pended).toEqual([]);
    // The same ending as every other abort: ended_at, a cause, the feed told
    // why without the token, and the whole roster handed back for requeue.
    expect(row.ended_at).not.toBeNull();
    expect(row.abort_cause).toBe('setup_failed');
    const problem = events.find((e) => e.kind === 'problem' && e.matchId === mid);
    expect(problem?.text).toMatch(/setting up s failed/);
    expect(problem?.text).toContain('bad campaign');
    expect(problem?.text).not.toContain(row.token);
    expect(problem?.text).toContain('5 of 8 players went back to the front of the queue');
    expect(order.indexOf('requeue')).toBeLessThan(order.indexOf('problem'));
    expect(requeued).toEqual([IDS]);
    expect(db.prepare('SELECT COUNT(*) AS n FROM match_abort_notices WHERE match_id = ?').get(mid)).toEqual({ n: 8 });
  });

  it('finishMatch pulls the dump, persists scores/stats, resets server, completes match', async () => {
    const mid = 1;
    const dump = [
      `DUMP match=${mid}`,
      'MAP map=l4d_hospital01 a=245 b=310',
      ...IDS.map((id, i) => `STAT steamid=${id} team=${i < 4 ? 'a' : 'b'} sidmg=${100 + i} sikill=${i} ck=${i * 10} ff=${i} rev=${i}`),
      'END winner=b a=245 b=310',
    ].join('\n');
    const srv = await fakeServer(dump);
    cleanup.push(srv.close);
    const serverId = addServer(db, { name: 's', host: '127.0.0.1', port: 27015, rconPort: srv.port, rconPassword: 'secret' });
    const listener = new LogListener(() => {});
    await listener.listen(0);
    cleanup.push(() => listener.close());
    const orch = new RealOrchestrator({ db, listener, logPublicAddress: '127.0.0.1:27500', releaser: new ServerReleaser(db, async () => {}), makeRcon: (o) => o });

    const realMid = seedMatch(db);
    expect(realMid).toBe(mid);
    await orch.setupMatch(realMid);
    await orch.finishMatch(realMid);

    const m = db.prepare('SELECT * FROM matches WHERE id = ?').get(realMid) as any;
    expect(m.state).toBe('completed');
    expect(m.winner).toBe('b');
    expect(m.team_a_score).toBe(245);
    expect(m.team_b_score).toBe(310);
    expect(getServer(db, serverId)!.status).toBe('idle');
    const mp = db.prepare('SELECT * FROM match_players WHERE match_id = ? AND player_id = ?').get(realMid, IDS[0]) as any;
    expect(mp.si_damage).toBe(100);
    expect(JSON.parse(mp.stats_json).sidmg).toBe('100');
  });

  it('before Season 1: !rq stays off in game, nobody is requeued and no end notes are sent', async () => {
    const dump = [
      'DUMP match=1', 'MAP map=l4d_hospital01 a=245 b=310',
      ...IDS.map((id, i) => `STAT steamid=${id} team=${i < 4 ? 'a' : 'b'} sidmg=1 sikill=0 ck=0 ff=0 rev=0`),
      'END winner=b a=245 b=310',
    ].join('\n');
    const srv = await fakeServer(dump);
    cleanup.push(srv.close);
    addServer(db, { name: 's', host: '127.0.0.1', port: 27015, rconPort: srv.port, rconPassword: 'secret' });
    const listener = new LogListener(() => {});
    await listener.listen(0);
    cleanup.push(() => listener.close());
    const asked: number[] = [];
    const orch = new RealOrchestrator({
      db, listener, logPublicAddress: '127.0.0.1:27500', releaser: new ServerReleaser(db, async () => {}), makeRcon: (o) => o,
      requeueAfterMatch: (id) => { asked.push(id); return new Map(); },
    });
    const mid = seedMatch(db);
    await orch.setupMatch(mid);
    await orch.finishMatch(mid);
    expect(srv.cmds).toContain('sm_pug_requeue 0');
    expect(asked).toEqual([]);
    expect(srv.cmds.some((c) => c.startsWith('sm_pug_endnote'))).toBe(false);
  });

  it('finishMatch posts the final line for a PUG but not for a Saferoom game', async () => {
    for (const saferoom of [false, true]) {
      db = openDb(':memory:');
      const mid = 1;
      const dump = [
        `DUMP match=${mid}`,
        'MAP map=l4d_hospital01 a=245 b=310',
        ...IDS.map((id, i) => `STAT steamid=${id} team=${i < 4 ? 'a' : 'b'} sidmg=1 sikill=0 ck=0 ff=0 rev=0`),
        'END winner=b a=245 b=310',
      ].join('\n');
      const srv = await fakeServer(dump);
      cleanup.push(srv.close);
      addServer(db, { name: 's', host: '127.0.0.1', port: 27015, rconPort: srv.port, rconPassword: 'secret' });
      const listener = new LogListener(() => {});
      await listener.listen(0);
      cleanup.push(() => listener.close());
      const posts: string[] = [];
      const orch = new RealOrchestrator({
        db, listener, logPublicAddress: '127.0.0.1:27500', releaser: new ServerReleaser(db, async () => {}), makeRcon: (o) => o,
        notify: (m) => { posts.push(m); },
      });
      const realMid = seedMatch(db);
      await orch.setupMatch(realMid);
      if (saferoom) db.prepare('UPDATE matches SET saferoom_game_id = 1 WHERE id = ?').run(realMid);
      posts.length = 0;
      expect(await orch.finishMatch(realMid)).toBe('completed');
      expect(posts.some((m) => m.includes('final:'))).toBe(!saferoom);
    }
  });

  it('the PUG feed says Unranked #N when an unranked match goes live and ends', async () => {
    const dump = [
      'DUMP match=1', 'MAP map=l4d_hospital01 a=245 b=310',
      ...IDS.map((id, i) => `STAT steamid=${id} team=${i < 4 ? 'a' : 'b'} sidmg=1 sikill=0 ck=0 ff=0 rev=0`),
      'END winner=b a=245 b=310',
    ].join('\n');
    const srv = await fakeServer(dump);
    cleanup.push(srv.close);
    addServer(db, { name: 's', host: '127.0.0.1', port: 27015, rconPort: srv.port, rconPassword: 'secret' });
    const listener = new LogListener(() => {});
    await listener.listen(0);
    cleanup.push(() => listener.close());
    const posts: string[] = [];
    const orch = new RealOrchestrator({
      db, listener, logPublicAddress: '127.0.0.1:27500', releaser: new ServerReleaser(db, async () => {}), makeRcon: (o) => o,
      notify: (m) => { posts.push(m); },
    });
    const mid = seedMatch(db);
    db.prepare("UPDATE matches SET kind = 'unranked', origin = 'queue' WHERE id = ?").run(mid);
    await orch.setupMatch(mid);
    expect(await orch.finishMatch(mid)).toBe('completed');
    expect(posts).toEqual([
      `🎮 Unranked #${mid} is live: No Mercy on s`,
      `🏁 Unranked #${mid} final: Team A 245, Team B 310. Team B wins!`,
    ]);
  });

  it('finishMatch requeues who asked and sends each player their end note before sm_pug_abort', async () => {
    const mid = 1;
    const dump = [
      `DUMP match=${mid}`,
      'MAP map=l4d_hospital01 a=245 b=310',
      ...IDS.map((id, i) => `STAT steamid=${id} team=${i < 4 ? 'a' : 'b'} sidmg=1 sikill=0 ck=0 ff=0 rev=0`),
      'END winner=b a=245 b=310',
    ].join('\n');
    const srv = await fakeServer(dump);
    cleanup.push(srv.close);
    addServer(db, { name: 's', host: '127.0.0.1', port: 27015, rconPort: srv.port, rconPassword: 'secret' });
    const listener = new LogListener(() => {});
    await listener.listen(0);
    cleanup.push(() => listener.close());
    const asked: number[] = [];
    const orch = new RealOrchestrator({
      db, listener, logPublicAddress: '127.0.0.1:27500', releaser: new ServerReleaser(db, async () => {}), makeRcon: (o) => o,
      requeueAfterMatch: (id) => { asked.push(id); return new Map([[IDS[0], { ok: true as const }]]); },
    });

    db.prepare('UPDATE seasons SET ranks = 1').run();
    const realMid = seedMatch(db);
    await orch.setupMatch(realMid);
    expect(srv.cmds).toContain('sm_pug_requeue 1');
    await orch.finishMatch(realMid);

    expect(asked).toEqual([realMid]);
    const notes = srv.cmds.filter((c) => c.startsWith('sm_pug_endnote'));
    expect(notes).toHaveLength(8);
    const mine = notes.find((c) => c.includes(IDS[0]))!;
    expect(mine).toMatch(/^sm_pug_endnote [0-9a-f]+ \d+ ".*You are back in the queue\."$/);
    const abort = srv.cmds.findIndex((c) => c.startsWith('sm_pug_abort'));
    expect(srv.cmds.lastIndexOf(mine)).toBeLessThan(abort);
  });

  it('finishMatch still releases the server and completes the match when sm_pug_abort fails', async () => {
    const mid = 1;
    const dump = [
      `DUMP match=${mid}`,
      'MAP map=l4d_hospital01 a=245 b=310',
      ...IDS.map((id, i) => `STAT steamid=${id} team=${i < 4 ? 'a' : 'b'} sidmg=${100 + i} sikill=${i} ck=${i * 10} ff=${i} rev=${i}`),
      'END winner=b a=245 b=310',
    ].join('\n');

    const cmds: string[] = [];
    const srv = await new Promise<{ port: number; close: () => Promise<void> }>((resolve) => {
      const server = net.createServer((sock) => {
        let buf: Buffer = Buffer.alloc(0);
        sock.on('data', (chunk) => {
          buf = Buffer.concat([buf, chunk as Buffer]);
          const { packets, rest } = decodePackets(buf);
          buf = rest;
          for (const p of packets) {
            if (p.type === SERVERDATA_AUTH) {
              sock.write(encodePacket(0, SERVERDATA_RESPONSE_VALUE, ''));
              sock.write(encodePacket(p.id, SERVERDATA_AUTH_RESPONSE, ''));
            } else if (p.type === SERVERDATA_EXECCOMMAND) {
              cmds.push(p.body);
              if (p.body.startsWith('sm_pug_abort')) {
                sock.destroy();
              } else {
                sock.write(encodePacket(p.id, SERVERDATA_RESPONSE_VALUE, pugReply(p.body, dump)));
              }
            } else if (p.type === SERVERDATA_RESPONSE_VALUE) {
              sock.write(encodePacket(p.id, SERVERDATA_RESPONSE_VALUE, ''));
              sock.write(encodePacket(p.id, SERVERDATA_RESPONSE_VALUE, '\u0000\u0001\u0000\u0000'));
            }
          }
        });
      });
      server.listen(0, '127.0.0.1', () => {
        resolve({
          port: (server.address() as net.AddressInfo).port,
          close: () => new Promise((r) => server.close(() => r())),
        });
      });
    });
    cleanup.push(srv.close);
    const serverId = addServer(db, { name: 's', host: '127.0.0.1', port: 27015, rconPort: srv.port, rconPassword: 'secret' });
    const listener = new LogListener(() => {});
    await listener.listen(0);
    cleanup.push(() => listener.close());
    const orch = new RealOrchestrator({
      db, listener, logPublicAddress: '127.0.0.1:27500',
      releaser: new ServerReleaser(db, async () => {}),
      // sm_pug_abort never gets a response once the fake server destroys the socket;
      // use a short rcon exec timeout so the test doesn't wait out the default 5s.
      makeRcon: (o) => ({ ...o, timeoutMs: 300 }),
    });

    const realMid = seedMatch(db);
    expect(realMid).toBe(mid);
    await orch.setupMatch(realMid);
    await orch.finishMatch(realMid);

    const m = db.prepare('SELECT * FROM matches WHERE id = ?').get(realMid) as any;
    expect(m.state).toBe('completed');
    expect(getServer(db, serverId)!.status).toBe('idle');
  });

  it('finishMatch is a no-op when called again after the match already completed', async () => {
    const mid = 1;
    const dump = [
      `DUMP match=${mid}`,
      'MAP map=l4d_hospital01 a=245 b=310',
      ...IDS.map((id, i) => `STAT steamid=${id} team=${i < 4 ? 'a' : 'b'} sidmg=${100 + i} sikill=${i} ck=${i * 10} ff=${i} rev=${i}`),
      'END winner=b a=245 b=310',
    ].join('\n');
    const srv = await fakeServer(dump);
    cleanup.push(srv.close);
    const serverId = addServer(db, { name: 's', host: '127.0.0.1', port: 27015, rconPort: srv.port, rconPassword: 'secret' });
    const listener = new LogListener(() => {});
    await listener.listen(0);
    cleanup.push(() => listener.close());
    const orch = new RealOrchestrator({ db, listener, logPublicAddress: '127.0.0.1:27500', releaser: new ServerReleaser(db, async () => {}), makeRcon: (o) => o });

    const realMid = seedMatch(db);
    expect(realMid).toBe(mid);
    await orch.setupMatch(realMid);
    await orch.finishMatch(realMid);

    const before = db.prepare('SELECT * FROM matches WHERE id = ?').get(realMid) as any;
    expect(before.state).toBe('completed');
    expect(getServer(db, serverId)!.status).toBe('idle');

    await expect(orch.finishMatch(realMid)).resolves.not.toThrow();

    const after = db.prepare('SELECT * FROM matches WHERE id = ?').get(realMid) as any;
    expect(after.state).toBe('completed');
    expect(after.ended_at).toBe(before.ended_at);
    expect(getServer(db, serverId)!.status).toBe('idle');
  });

  // pug-match 0.3.3 echoes the nonce and its state. WriteDump answers in ANY
  // state, so before this a forged MATCH_END (it needs the token, which crosses
  // the cleartext log stream) completed and rated a match at its current score.
  describe('finishMatch against a plugin that echoes the nonce', () => {
    const echoDump = (state: string, nonceOf: (cmd: string) => string) => (cmd: string): string => {
      const n = nonceOf(cmd);
      return [
        `DUMP match=1 skilldetect=0 nonce=${n} state=${state}`,
        'MAP map=l4d_hospital01 a=245 b=310',
        ...IDS.map((id, i) => `STAT steamid=${id} team=${i < 4 ? 'a' : 'b'} joined_map=0 sidmg=${100 + i} sikill=${i} ck=${i * 10} ff=${i} rev=${i}`),
        `END winner=b a=245 b=310 nonce=${n} state=${state}`,
      ].join('\n');
    };
    const sentNonce = (cmd: string): string => cmd.split(' ')[2] ?? '';

    async function rig(dump: (cmd: string) => string) {
      const srv = await fakeServer(dump);
      cleanup.push(srv.close);
      const serverId = addServer(db, { name: 's', host: '127.0.0.1', port: 27015, rconPort: srv.port, rconPassword: 'secret' });
      const listener = new LogListener(() => {});
      await listener.listen(0);
      cleanup.push(() => listener.close());
      const orch = new RealOrchestrator({ db, listener, logPublicAddress: '127.0.0.1:27500', releaser: new ServerReleaser(db, async () => {}), makeRcon: (o) => o });
      const mid = seedMatch(db);
      await orch.setupMatch(mid);
      return { srv, serverId, orch, mid };
    }

    it('sends a fresh nonce after the token, and completes on state=ended', async () => {
      const { srv, orch, mid } = await rig(echoDump('ended', sentNonce));
      expect(await orch.finishMatch(mid)).toBe('completed');
      const dumps = srv.cmds.filter((c) => c.startsWith('sm_pug_dump '));
      expect(dumps).toHaveLength(1);
      expect(dumps[0]).toMatch(/^sm_pug_dump [0-9a-f]{32} [0-9a-f]{16}$/);
      expect((db.prepare('SELECT state FROM matches WHERE id = ?').get(mid) as any).state).toBe('completed');
    });

    it('does NOT complete, rate or release a match the plugin says is still live, and tells an admin', async () => {
      const problems: string[] = [];
      const unsub = subscribeAdminEvents((e) => { if (e.kind === 'problem') problems.push(e.text); });
      cleanup.push(async () => unsub());
      const { srv, serverId, orch, mid } = await rig(echoDump('live', sentNonce));
      expect(await orch.finishMatch(mid)).toBe('not_ended');
      expect((db.prepare('SELECT state FROM matches WHERE id = ?').get(mid) as any).state).toBe('live');
      expect(db.prepare('SELECT COUNT(*) AS n FROM rating_history').get()).toEqual({ n: 0 });
      expect(getServer(db, serverId)!.status).toBe('live');
      // The plugin must keep the match: no abort behind a dump we refused.
      expect(srv.cmds.some((c) => c.startsWith('sm_pug_abort'))).toBe(false);
      expect(problems.some((t) => t.includes(`#${mid}`))).toBe(true);
    });

    it('leaves the match live for a retry when the answer carries somebody else\'s nonce', async () => {
      const { orch, mid } = await rig(echoDump('ended', () => 'ffffffffffffffff'));
      expect(await orch.finishMatch(mid)).toBe('retry');
      expect((db.prepare('SELECT state FROM matches WHERE id = ?').get(mid) as any).state).toBe('live');
    });
  });

  // Audit 2026-09-21 item 15: a server with a log secret is given it on the
  // setup connection, so its plugins sign every line of the match.
  describe('the log secret', () => {
    const SECRET = 'a'.repeat(32);
    async function rig(secret: string | null) {
      const srv = await fakeServer('');
      cleanup.push(srv.close);
      const serverId = addServer(db, { name: 's', host: '127.0.0.1', port: 27015, rconPort: srv.port, rconPassword: 'secret' });
      if (secret) setLogSecret(db, serverId, secret);
      const listener = new LogListener(() => {});
      await listener.listen(0);
      cleanup.push(() => listener.close());
      const orch = new RealOrchestrator({ db, listener, logPublicAddress: '127.0.0.1:27500', releaser: new ServerReleaser(db, async () => {}), makeRcon: (o) => o });
      return { srv, serverId, orch };
    }

    it('is pushed during setup with rcon logging off around it, since srcds logs every rcon command onto the very stream this protects', async () => {
      const { srv, orch } = await rig(SECRET);
      await orch.setupMatch(seedMatch(db));
      const at = srv.cmds.indexOf(`sm_pug_log_secret "${SECRET}"`);
      expect(at).toBeGreaterThan(-1);
      expect(srv.cmds[at - 1]).toBe('sv_rcon_log 0');
      expect(srv.cmds[at + 1]).toBe('sv_rcon_log 1');
      // Before the match is configured, so MATCH lines are signed from the first.
      expect(at).toBeLessThan(srv.cmds.findIndex((c) => c.startsWith('sm_pug_match')));
    });

    it('is not mentioned to a server that has none', async () => {
      const { srv, orch } = await rig(null);
      await orch.setupMatch(seedMatch(db));
      expect(srv.cmds.some((c) => c.includes('sm_pug_log_secret') || c.includes('sv_rcon_log'))).toBe(false);
    });

    it('goes along with sm_pug_setid too, which is the only rcon a match started in game ever gets', async () => {
      const { srv, serverId, orch } = await rig(SECRET);
      await orch.assignMatchId(serverId, '0123456789abcdef0123456789abcdef', 7).catch(() => {});
      expect(srv.cmds).toContain(`sm_pug_log_secret "${SECRET}"`);
    });
  });

  // exec pug_match makes the game reload the current map about two seconds
  // later ("Staying on original map"), and the rcon connection goes quiet
  // while it loads. Every command after it has to fit inside that window, so
  // the ban push (dozens of commands) must be done before it. Matches 342 to
  // 345 died on Riverside #5 on 2026-09-30 when the push outgrew the window.
  it('runs beforeLive on the setup connection before exec pug_match', async () => {
    const srv = await fakeServer('');
    cleanup.push(srv.close);
    addServer(db, { name: 's', host: '127.0.0.1', port: 27015, rconPort: srv.port, rconPassword: 'secret' });
    const listener = new LogListener(() => {});
    await listener.listen(0);
    cleanup.push(() => listener.close());
    const orch = new RealOrchestrator({
      db, listener, logPublicAddress: '127.0.0.1:27500',
      releaser: new ServerReleaser(db, async () => {}), makeRcon: (o) => o,
      beforeLive: async (rcon) => { await rcon.exec('sm_addban 0 "STEAM_1:1:35074132" "probe"'); },
    });
    const mid = seedMatch(db);
    await orch.setupMatch(mid);
    const ban = srv.cmds.indexOf('sm_addban 0 "STEAM_1:1:35074132" "probe"');
    const config = srv.cmds.indexOf('exec pug_match');
    expect(ban).toBeGreaterThanOrEqual(0);
    expect(ban).toBeLessThan(config);
  });

  it('a failing beforeLive does not cost the match its server', async () => {
    const srv = await fakeServer('');
    cleanup.push(srv.close);
    const serverId = addServer(db, { name: 's', host: '127.0.0.1', port: 27015, rconPort: srv.port, rconPassword: 'secret' });
    const listener = new LogListener(() => {});
    await listener.listen(0);
    cleanup.push(() => listener.close());
    const orch = new RealOrchestrator({
      db, listener, logPublicAddress: '127.0.0.1:27500',
      releaser: new ServerReleaser(db, async () => {}), makeRcon: (o) => o,
      beforeLive: async () => { throw new Error('ban push exploded'); },
    });
    const mid = seedMatch(db);
    await orch.setupMatch(mid);
    expect(getServer(db, serverId)!.status).toBe('live');
    expect((db.prepare('SELECT state FROM matches WHERE id = ?').get(mid) as { state: string }).state).toBe('live');
  });
});

describe('custom campaign availability', () => {
  // Same rcon fake and orchestrator wiring as the RealOrchestrator suite
  // above, factored out here because every test in this block needs it.
  async function setup(): Promise<{ orch: RealOrchestrator; cmds: string[]; serverId: number }> {
    const srv = await fakeServer('');
    cleanup.push(srv.close);
    const serverId = addServer(db, { name: 's', host: '127.0.0.1', port: 27015, rconPort: srv.port, rconPassword: 'secret' });
    const listener = new LogListener(() => {});
    await listener.listen(0);
    cleanup.push(() => listener.close());
    const orch = new RealOrchestrator({
      db, listener,
      logPublicAddress: '127.0.0.1:27500',
      releaser: new ServerReleaser(db, async () => {}),
      makeRcon: (o) => o,
    });
    return { orch, cmds: srv.cmds, serverId };
  }

  function publishCustom(serverId: number, installed: boolean): void {
    insertDraft(db, {
      slug: 'dbd', name: 'DBD', vpkFilename: 'dbd.vpk',
      sizeBytes: 9, sha256: 'a'.repeat(64), uploadedBy: null,
    }, [{ map: 'dbd1_alley', display: null, isFinale: true }]);
    publishCampaign(db, 'dbd', 'DBD');
    if (installed) setInstall(db, 'dbd', serverId, 'installed');
    invalidateCampaignCache();
  }

  // The pool flag can be stale by exactly the window that matters: a server
  // rebuilt between the vote and the changelevel has no VPK, and changelevel
  // into a map it does not have strands the match on a black screen with no
  // error anyone sees. Refusing the setup is the visible failure. setupMatch
  // catches its own setup errors (see the "aborts" test above), so the
  // observable result is an aborted match, not a rejected promise.
  it('refuses a custom campaign the claimed server does not have', async () => {
    const { orch, cmds, serverId } = await setup();
    publishCustom(serverId, false);
    const mid = seedMatch(db, 'dbd');

    await orch.setupMatch(mid);

    expect(cmds.some((c) => c.startsWith('changelevel'))).toBe(false);
    expect((db.prepare('SELECT state FROM matches WHERE id = ?').get(mid) as any).state).toBe('aborted');
  });

  it('allows it once that server reports installed', async () => {
    const { orch, cmds, serverId } = await setup();
    publishCustom(serverId, true);
    const mid = seedMatch(db, 'dbd');

    await orch.setupMatch(mid);

    expect(cmds).toContain('changelevel dbd1_alley');
    expect((db.prepare('SELECT state FROM matches WHERE id = ?').get(mid) as any).state).toBe('live');
  });

  // Defence in depth. parseMission refuses such a name at upload, but a row
  // can predate that check or be written some other way, and changelevel is
  // an rcon command line: ';' starts a second command.
  it('refuses to changelevel to a first map that is not a map name', async () => {
    const { orch, cmds, serverId } = await setup();
    insertDraft(db, {
      slug: 'evil', name: 'Evil', vpkFilename: 'evil.vpk',
      sizeBytes: 9, sha256: 'e'.repeat(64), uploadedBy: null,
    }, [{ map: 'x;rcon_password pwned', display: null, isFinale: true }]);
    publishCampaign(db, 'evil', 'Evil');
    setInstall(db, 'evil', serverId, 'installed');
    invalidateCampaignCache();
    const mid = seedMatch(db, 'evil');

    await orch.setupMatch(mid);

    expect(cmds.some((c) => c.startsWith('changelevel'))).toBe(false);
    expect(cmds.some((c) => c.includes('rcon_password'))).toBe(false);
    expect((db.prepare('SELECT state FROM matches WHERE id = ?').get(mid) as any).state).toBe('aborted');
  });

  // Stock campaigns have no VPK to install, so they must not be gated by a
  // table that will never have a row for them.
  it('never gates a stock campaign on an install row', async () => {
    const { orch, cmds } = await setup();
    const mid = seedMatch(db, 'dead_air');

    await orch.setupMatch(mid);

    expect(cmds).toContain('changelevel l4d_vs_airport01_greenhouse');
    expect((db.prepare('SELECT state FROM matches WHERE id = ?').get(mid) as any).state).toBe('live');
  });

  // A deleted campaign has no registry entry at all, so entry?.custom used
  // to read as undefined and skip the guard entirely: firstMapOf then fell
  // back to No Mercy while the match row still said 'dbd'. map_pool pruning
  // is supposed to keep this from ever being voted for, but this match row
  // already exists (queued before the delete, say), so the guard has to
  // catch it on its own rather than trust the pool was kept clean.
  it('refuses a campaign the registry has lost, not just an uninstalled custom one', async () => {
    const { orch, cmds, serverId } = await setup();
    publishCustom(serverId, true);
    const mid = seedMatch(db, 'dbd');
    deleteCampaign(db, 'dbd');
    invalidateCampaignCache();

    await orch.setupMatch(mid);

    expect(cmds.some((c) => c.startsWith('changelevel'))).toBe(false);
    expect((db.prepare('SELECT state FROM matches WHERE id = ?').get(mid) as any).state).toBe('aborted');
  });
});

describe('dlc4 campaign availability', () => {
  // Same rcon fake and orchestrator wiring as the custom-campaign suite above.
  async function setup(): Promise<{ orch: RealOrchestrator; cmds: string[]; serverId: number }> {
    const srv = await fakeServer('');
    cleanup.push(srv.close);
    const serverId = addServer(db, { name: 's', host: '127.0.0.1', port: 27015, rconPort: srv.port, rconPassword: 'secret' });
    const listener = new LogListener(() => {});
    await listener.listen(0);
    cleanup.push(() => listener.close());
    const orch = new RealOrchestrator({
      db, listener,
      logPublicAddress: '127.0.0.1:27500',
      releaser: new ServerReleaser(db, async () => {}),
      makeRcon: (o) => o,
    });
    return { orch, cmds: srv.cmds, serverId };
  }

  // The pool flag can be stale the same way the custom-campaign one can: a
  // server added or re-enabled after the vote has no mappack, and
  // changelevel into c1m1_hotel with no left4dead_dlc4 strands the match on
  // a black screen with no error anyone sees.
  it('refuses a dlc4 campaign on a server that does not have the mappack', async () => {
    const { orch, cmds, serverId } = await setup();
    setHasDlc4(db, serverId, false);
    const mid = seedMatch(db, 'dead_center');

    await orch.setupMatch(mid);

    expect(cmds.some((c) => c.startsWith('changelevel'))).toBe(false);
    expect((db.prepare('SELECT state FROM matches WHERE id = ?').get(mid) as any).state).toBe('aborted');
  });

  it('allows a dlc4 campaign once that server reports the mappack installed', async () => {
    const { orch, cmds, serverId } = await setup();
    setHasDlc4(db, serverId, true);
    const mid = seedMatch(db, 'dead_center');

    await orch.setupMatch(mid);

    expect(cmds).toContain('changelevel c1m1_hotel');
    expect((db.prepare('SELECT state FROM matches WHERE id = ?').get(mid) as any).state).toBe('live');
  });
});

describe('stop-after map', () => {
  // Same rcon fake and orchestrator wiring as the other describe blocks in
  // this file.
  async function setup(): Promise<{ orch: RealOrchestrator; cmds: string[] }> {
    const srv = await fakeServer('');
    cleanup.push(srv.close);
    addServer(db, { name: 's', host: '127.0.0.1', port: 27015, rconPort: srv.port, rconPassword: 'secret' });
    const listener = new LogListener(() => {});
    await listener.listen(0);
    cleanup.push(() => listener.close());
    const orch = new RealOrchestrator({
      db, listener,
      logPublicAddress: '127.0.0.1:27500',
      releaser: new ServerReleaser(db, async () => {}),
      makeRcon: (o) => o,
    });
    return { orch, cmds: srv.cmds };
  }

  function publishFive(): void {
    insertDraft(db, {
      slug: 'five', name: 'Five', vpkFilename: 'five.vpk',
      sizeBytes: 1, sha256: 'a'.repeat(64), uploadedBy: null,
    }, [1, 2, 3, 4, 5].map((n) => ({ map: `m${n}`, display: null, isFinale: n === 5 })));
    publishCampaign(db, 'five', 'Five');
    invalidateCampaignCache();
  }

  const matchCmd = (cmds: string[]) => cmds.find((c) => c.startsWith('sm_pug_match')) ?? '';

  it('sends the stop map as a fourth argument when one is known', async () => {
    const { orch, cmds } = await setup();
    publishFive();
    const mid = seedMatch(db, 'five');

    await orch.setupMatch(mid);

    // Default rule: one before the last, so the fourth of five. Quoted like
    // the roster arg above it, since a chapter map name is uploaded data, not
    // something the backend can trust to be one bare token.
    expect(matchCmd(cmds).endsWith(' "m4"')).toBe(true);
  });

  // A map name out of an uploaded VPK is refused at upload now (parseMission),
  // and the orchestrator asserts it again rather than trust every row to have
  // come through that door. Quotes would carry a space, but they do not stop
  // a newline ending the command, so there is one rule for every name: the
  // match is refused before the line is ever sent.
  it.each([['a space', 'm two'], ['a newline', 'm2\nrcon_password pwned']])(
    'refuses a stop map whose name contains %s', async (_what, bad) => {
      const { orch, cmds } = await setup();
      insertDraft(db, {
        slug: 'spacey', name: 'Spacey', vpkFilename: 'spacey.vpk',
        sizeBytes: 1, sha256: 'b'.repeat(64), uploadedBy: null,
      }, [1, 2, 3].map((n) => ({ map: n === 2 ? bad : `m${n}`, display: null, isFinale: n === 3 })));
      publishCampaign(db, 'spacey', 'Spacey');
      invalidateCampaignCache();
      const mid = seedMatch(db, 'spacey');

      await orch.setupMatch(mid);

      expect(matchCmd(cmds)).toBe('');
      expect(cmds.some((c) => c.includes('rcon_password'))).toBe(false);
      expect((db.prepare('SELECT state FROM matches WHERE id = ?').get(mid) as any).state).toBe('aborted');
    });

  // This is the regression guard for every match the site already runs. A
  // stock campaign has no known chapters until a missions directory is
  // configured, so the command must keep its exact old shape: three
  // arguments, no trailing anything.
  it('sends three arguments when no stop map is known', async () => {
    const { orch, cmds } = await setup();
    setMissionsDirs([]);
    invalidateCampaignCache();
    const mid = seedMatch(db, 'dead_air');

    await orch.setupMatch(mid);

    expect(matchCmd(cmds)).toMatch(/^sm_pug_match \d+ \S+ dead_air$/);
  });
});

function readyNoticeOf(db: DB, matchId: number, season: string): { stock: string; hr: string } {
  db.prepare('UPDATE seasons SET name = ? WHERE id = ?').run(season, currentSeasonId(db));
  db.prepare("UPDATE matches SET scoring_rule = 'std' WHERE id = ?").run(matchId);
  const stock = readyNotice(db, matchId);
  db.prepare("UPDATE matches SET scoring_rule = 'hr2' WHERE id = ?").run(matchId);
  return { stock, hr: readyNotice(db, matchId) };
}

describe('readyNotice', () => {
  it('names the match season, made safe for the console', () => {
    const db = openDb(':memory:');
    const mid = seedMatch(db);
    db.prepare('UPDATE seasons SET name = ? WHERE id = ?').run('Season 1: Wrong Way', currentSeasonId(db));
    expect(readyNotice(db, mid)).toBe(`Season 1: Wrong Way - PUG #${mid}`);
    db.prepare('UPDATE seasons SET name = ? WHERE id = ?').run('S2 "Höt"; quit', currentSeasonId(db));
    expect(readyNotice(db, mid)).toBe(`S2 H?t quit - PUG #${mid}`);
    db.prepare('UPDATE seasons SET name = ? WHERE id = ?').run('   ', currentSeasonId(db));
    expect(readyNotice(db, mid)).toBe(`Riverside PUG #${mid}`);
  });

  it('readyNotice says Unranked #N for an unranked match', () => {
    const db = openDb(':memory:');
    const id = 1234;
    db.prepare("INSERT INTO matches (id, season_id, state, campaign, kind, origin) VALUES (?, ?, 'configuring', 'no_mercy', 'unranked', 'queue')")
      .run(id, currentSeasonId(db));
    // No season name: an Unranked game is not part of the season.
    expect(readyNoticeOf(db, id, 'Season 1: Wrong Way')).toEqual({ stock: 'Unranked #1234', hr: 'Unranked #1234 - Health-run scoring' });
    expect(readyNoticeOf(db, id, '   ')).toEqual({ stock: 'Unranked #1234', hr: 'Unranked #1234 - Health-run scoring' });
  });

  it('appends health-run scoring to the stock line, within l4dready\'s 63 bytes', () => {
    const db = openDb(':memory:');
    const id = 1234;
    db.prepare("INSERT INTO matches (id, season_id, state, campaign) VALUES (?, ?, 'configuring', 'no_mercy')").run(id, currentSeasonId(db));
    expect(readyNoticeOf(db, id, 'S1')).toEqual({ stock: 'S1 - PUG #1234', hr: 'S1 - PUG #1234 - Health-run scoring' });
    expect(readyNoticeOf(db, id, '   ')).toEqual({ stock: 'Riverside PUG #1234', hr: 'Riverside PUG #1234 - Health-run scoring' });
    for (const name of ['S1', '   ', 'Season 1: Wrong Way', 'Season One of the Riverside League!!', 'x'.repeat(40)]) {
      const { stock, hr } = readyNoticeOf(db, id, name);
      expect(Buffer.byteLength(hr)).toBeLessThanOrEqual(63);
      expect(hr.endsWith(' - Health-run scoring')).toBe(true);
      expect(hr).toContain('PUG #1234');
      // The stock line, unchanged, unless the season had to be shortened to fit.
      if (Buffer.byteLength(stock) + 21 <= 63) expect(hr.startsWith(stock)).toBe(true);
      else expect(stock.startsWith(hr.slice(0, hr.indexOf(' - PUG #')))).toBe(true);
    }
  });
});

describe('firstMapOf', () => {
  // Base game campaigns use l4d_vs_ BSPs (the versus variants, since the plain
  // l4d_ ones are co-op-only). Dlc4 campaigns use plain map names like c1m1_hotel
  // because those BSPs serve both modes.
  it('returns the correct first map for each campaign', async () => {
    const { firstMapOf } = await import('../src/campaignRegistry.js');
    const { CAMPAIGNS, DLC4_CAMPAIGNS } = await import('../src/campaigns.js');
    const db = openDb(':memory:');
    for (const slug of Object.keys(CAMPAIGNS)) {
      const map = firstMapOf(db, slug);
      if (DLC4_CAMPAIGNS.has(slug)) {
        // dlc4 campaigns use plain names like c1m1_hotel
        expect(map).toMatch(/^c\d+m\d+/);
      } else {
        // base game campaigns use l4d_vs_ BSPs
        expect(map).toMatch(/^l4d_vs_/);
      }
    }
    expect(firstMapOf(db, 'unknown')).toMatch(/^l4d_vs_/);
  });
});

describe('setupMatch with a held side-game box', () => {
  let releases: [number, unknown][];
  let noServer: number[];
  async function build(takeHeld: ConstructorParameters<typeof RealOrchestrator>[0]['takeHeld']) {
    const listener = new LogListener(() => {}); await listener.listen(0); cleanup.push(() => listener.close());
    const releaser = new ServerReleaser(db, async () => {});
    releases = [];
    noServer = [];
    const real = releaser.release.bind(releaser);
    releaser.release = (id, opts, onSettled) => { releases.push([id, opts]); real(id, opts, onSettled); };
    return new RealOrchestrator({
      db, listener, logPublicAddress: '127.0.0.1:27500', releaser, makeRcon: (o) => o, takeHeld,
      onNoServer: (id) => noServer.push(id),
    });
  }
  const FORCED = { restart: true, forceRestart: true };
  const matchRow = (id: number) => db.prepare('SELECT state, server_id, token FROM matches WHERE id = ?').get(id) as { state: string; server_id: number | null; token: string | null };

  it('a refused sm_side_stop force-releases the held box and the match takes another', async () => {
    const heldSrv = await fakeServer('', { sm_side_stop: 'PUGERR token' }); cleanup.push(heldSrv.close);
    const otherSrv = await fakeServer(''); cleanup.push(otherSrv.close);
    const held = addServer(db, { name: 'held', host: '127.0.0.1', port: 27016, rconPort: heldSrv.port, rconPassword: 'secret' });
    const other = addServer(db, { name: 'other', host: '127.0.0.1', port: 27017, rconPort: otherSrv.port, rconPassword: 'secret' });
    db.prepare("UPDATE servers SET status = 'reserved' WHERE id = ?").run(held);
    const orch = await build(() => ({ server: { ...getServer(db, held)!, status: 'reserved' }, firstCommands: ['sm_side_stop abc'] }));
    const matchId = seedMatch(db, 'no_mercy');
    await orch.setupMatch(matchId);
    expect(heldSrv.cmds).toEqual(['sm_side_stop abc']);
    expect(releases).toEqual([[held, FORCED]]);
    expect(matchRow(matchId)).toMatchObject({ state: 'live', server_id: other });
    expect(otherSrv.cmds).not.toContain('sm_side_stop abc');
  });

  it('an unreachable held box is force-released, and with no other box the match waits', async () => {
    const held = addServer(db, { name: 'held', host: '127.0.0.1', port: 27016, rconPort: 1, rconPassword: 'x' });
    db.prepare("UPDATE servers SET status = 'reserved' WHERE id = ?").run(held);
    const orch = await build(() => ({ server: { ...getServer(db, held)!, status: 'reserved' }, firstCommands: ['sm_side_stop abc'] }));
    const matchId = seedMatch(db, 'no_mercy');
    await orch.setupMatch(matchId);
    expect(releases).toEqual([[held, FORCED]]);
    expect(noServer).toEqual([matchId]);
    expect(matchRow(matchId)).toEqual({ state: 'configuring', server_id: null, token: null });
  });

  it('a later setup failure on a taken held box releases it with a forced restart', async () => {
    const srv = await fakeServer('', { sm_pug_match: 'PUGERR busy' }); cleanup.push(srv.close);
    const held = addServer(db, { name: 'held', host: '127.0.0.1', port: 27016, rconPort: srv.port, rconPassword: 'secret' });
    db.prepare("UPDATE servers SET status = 'reserved' WHERE id = ?").run(held);
    const orch = await build(() => ({ server: { ...getServer(db, held)!, status: 'reserved' }, firstCommands: ['sm_side_stop abc'] }));
    const matchId = seedMatch(db, 'no_mercy');
    await orch.setupMatch(matchId);
    expect(releases).toEqual([[held, FORCED]]);
    expect(matchRow(matchId).state).toBe('aborted');
  });

  it('uses the held box and sends its first commands before exec pug_match', async () => {
    const srv = await fakeServer(''); cleanup.push(srv.close);
    const held = addServer(db, { name: 'held', host: '127.0.0.1', port: 27016, rconPort: srv.port, rconPassword: 'secret' });
    addServer(db, { name: 'other', host: '127.0.0.1', port: 27017, rconPort: 1, rconPassword: 'x' });
    const orch = await build(() => ({ server: { ...getServer(db, held)!, status: 'reserved' }, firstCommands: ['sm_side_stop abc'] }));
    const matchId = seedMatch(db, 'no_mercy');
    await orch.setupMatch(matchId);
    expect(srv.cmds[0]).toBe('sm_side_stop abc');
    expect(srv.cmds.indexOf('exec pug_match')).toBeGreaterThan(0);
    expect(db.prepare('SELECT server_id FROM matches WHERE id = ?').get(matchId)).toEqual({ server_id: held });
    expect(releases).toEqual([]);
  });

  it('falls back when the campaign cannot run there', async () => {
    const srv = await fakeServer(''); cleanup.push(srv.close);
    // The held box lacks the dlc4 mappack (has_dlc4 defaults to 0); the other has it.
    const heldNoDlc4 = addServer(db, { name: 'held', host: '127.0.0.1', port: 27016, rconPort: 1, rconPassword: 'x' });
    const other = addServer(db, { name: 'other', host: '127.0.0.1', port: 27017, rconPort: srv.port, rconPassword: 'secret' });
    setHasDlc4(db, other, true);
    // What SideGames does: hide the held box from claimIdle while it is held,
    // ask runsOn, and on false close the game and answer null.
    db.prepare("INSERT INTO side_games (server_id, token, password) VALUES (?, 't', 'p')").run(heldNoDlc4);
    let asked: boolean | null = null;
    const orch = await build((_id, _c, runsOn) => {
      asked = runsOn(getServer(db, heldNoDlc4)!);
      return null;
    });
    const matchId = seedMatch(db, 'dead_center');
    await orch.setupMatch(matchId);
    expect(asked).toBe(false);
    expect(db.prepare('SELECT server_id FROM matches WHERE id = ?').get(matchId)).toEqual({ server_id: other });
  });
});
