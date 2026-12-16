import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { openDb, type DB } from '../src/db.js';
import { addServer, type ServerRow } from '../src/serverPool.js';
import { setSetting } from '../src/settings.js';
import { subscribeAdminEvents, type AdminEvent } from '../src/adminFeed.js';
import { CLEAR_LINES } from '../src/bookings/runner.js';
import { ServerReleaser, recoverOfflineServers } from '../src/serverRelease.js';
import { getGame, openNight, openGames, saferoomGameOnServer } from '../src/saferoom/store.js';
import { LOST_AFTER_MS, SaferoomRunner, type SaferoomDeps } from '../src/saferoom/runner.js';
import type { SaferoomVoice } from '../src/saferoom/voice.js';

const P = Array.from({ length: 6 }, (_, i) => `765611990000009${String(i).padStart(2, '0')}`);
const ADMIN = '76561199000000999';
const START = Date.parse('2026-12-08T01:00:00.000Z');
const MIN = 60_000;
const PUB = 'Roto-AZ Riverside / 4v4 VS';

interface Box {
  scoreMode?: string; noHealthRun?: boolean;
  type: string; map: string; humans: string[]; extra: string[]; down: boolean; failExec: boolean; mode: string; hasMode: boolean;
}

let db: DB;
let now: number;
let box: Record<string, Box>;
let sent: { server: string; cmds: string[] }[];
let log: string[];
let released: number[];
let restarted: string[];
let freed: number;
let unregistered: string[];
let events: AdminEvent[];
let unsub: () => void;
let ids: Record<string, number>;
let runner: SaferoomRunner;

const steam2 = (sid: string) => { const n = BigInt(sid) - 76561197960265728n; return `STEAM_1:${n % 2n}:${n / 2n}`; };
const status = (b: Box) => [
  'hostname: test', `map     : ${b.map} at: 0 x, 0 y, 0 z`, `players : ${b.humans.length} humans, 0 bots (31 max)`,
  '# userid name uniqueid connected ping loss state rate adr',
  ...b.humans.map((sid, i) => `#  ${i + 2} ${i + 1} "h${i}" ${steam2(sid)} 01:12 33 0 active 128000 10.0.0.${i}:27005`),
  ...b.extra,
].join('\n');

const fakeRcon = async (server: ServerRow, cmds: string[]): Promise<string[]> => {
  const b = box[server.name]!;
  if (b.down) throw new Error('rcon connect timeout');
  sent.push({ server: server.name, cmds });
  for (const c of cmds) log.push(`rcon ${server.name}: ${c}`);
  return cmds.map((c) => {
    if (c === 'status') return status(b);
    if (c.startsWith('l4d_score_mode')) {
      if (b.noHealthRun) return 'Unknown command "l4d_score_mode"';
      if (c === 'l4d_score_mode') return `"l4d_score_mode" = "${b.scoreMode ?? '0'}"`;
      b.scoreMode = c.split(' ')[1];
    }
    if (c === 'l4d_game_type_name') return `"l4d_game_type_name" = "${b.type}" ( def. "" )`;
    const gt = /^sm_cvar l4d_game_type_name "(.*)"$/.exec(c);
    if (gt) { b.type = gt[1]!; return ''; }
    if (c === 'exec pug_match' && !b.failExec) b.type = 'Roto-AZ Riverside PUG';
    if (c === 'sm_pug_book_mode') return b.hasMode ? `"sm_pug_book_mode" = "${b.mode}" ( def. "" )` : 'Unknown command "sm_pug_book_mode"';
    const md = /^sm_pug_book_mode (\S*)$/.exec(c);
    if (md && b.hasMode) b.mode = md[1]!;
    const m = /^changelevel (\S+)$/.exec(c);
    if (m) b.map = m[1]!;
    return '';
  });
};

function build(over: Partial<SaferoomDeps> = {}): SaferoomRunner {
  return new SaferoomRunner({
    db,
    rcon: fakeRcon,
    release: async (id) => {
      log.push(`release ${id}`);
      released.push(id);
      return true;
    },
    restart: async (server) => {
      restarted.push(server.name);
      const b = box[server.name]!;
      b.type = PUB; b.map = 'l4d_vs_hospital01_apartment'; b.mode = '';
      return true;
    },
    freed: () => { freed++; },
    unregisterToken: (t) => { unregistered.push(t); },
    logPublicAddress: '10.9.9.9:27500',
    sleep: async () => {},
    now: () => now,
    ...over,
  });
}

const cmdsTo = (name: string) => sent.filter((s) => s.server === name).flatMap((s) => s.cmds);

beforeEach(() => {
  db = openDb(':memory:');
  now = START;
  box = {}; sent = []; log = []; released = []; restarted = []; freed = 0; unregistered = []; events = []; ids = {};
  unsub = subscribeAdminEvents((e) => { events.push(e); });
  for (const n of ['a', 'b', 'c']) {
    ids[n] = addServer(db, { name: n, host: '10.0.0.1', port: 27015 + Object.keys(ids).length, rconPort: 1, rconPassword: 'x' });
    box[n] = { type: PUB, map: 'l4d_vs_hospital01_apartment', humans: [], extra: [], down: false, failExec: false, mode: '', hasMode: true };
  }
  runner = build();
});

afterEach(() => { unsub(); runner.stop(); });

/** A night whose single game is set up and ready on box `a`. */
async function readyNight(): Promise<number> {
  runner.startNight(ADMIN, 1);
  await runner.tick();
  await runner.idle();
  const g = openGames(db, openNight(db)!.id)[0]!;
  expect(g.server_id).toBe(ids.a);
  expect(g.ready_at).not.toBeNull();
  return g.id;
}

function insertMatch(gameId: number, state: 'live' | 'completed', token = 'tok123'): number {
  const g = getGame(db, gameId)!;
  return Number(db.prepare(
    `INSERT INTO matches (season_id, state, campaign, server_id, token, origin, kind, visibility, game_config, saferoom_night_id, saferoom_game_id)
     VALUES (1, ?, 'no_mercy', ?, ?, 'in_game', 'scrim', 'public', 'standard', ?, ?)`,
  ).run(state, g.server_id, token, g.night_id, g.id).lastInsertRowid);
}

describe('allocation', () => {
  it('skips a busy box and a held one, waits when none is free, then takes one when it frees', async () => {
    db.prepare("UPDATE servers SET status = 'live' WHERE id = ?").run(ids.a);
    // b: held by an open booking.
    db.prepare("INSERT INTO players (steamid, name, status) VALUES (?, 'x', 'active')").run(P[0]);
    db.prepare(
      `INSERT INTO bookings (purpose, starts_at, ends_at, state, server_id, password, tv_password, game_config, rules_json, playlist_json, created_by, created_at)
       VALUES ('scrim', 'x', 'y', 'active', ?, 'p', 't', 'standard', '{}', '[]', ?, 'x')`,
    ).run(ids.b, P[0]);
    db.prepare('UPDATE servers SET enabled = 0 WHERE id = ?').run(ids.c);
    runner.startNight(ADMIN, 1);
    await runner.tick();
    await runner.idle();
    const night = openNight(db)!;
    let g = openGames(db, night.id)[0]!;
    expect(g.server_id).toBeNull();
    expect(runner.view()!.games[0]!.state).toBe('waiting');
    expect(restarted).toEqual([]);

    // The live match on a finishes and its box goes back to idle.
    db.prepare("UPDATE servers SET status = 'idle' WHERE id = ?").run(ids.a);
    await runner.tick();
    await runner.idle();
    g = getGame(db, g.id)!;
    expect(g.server_id).toBe(ids.a);
    expect(g.ready_at).not.toBeNull();
    expect(restarted).toEqual(['a']);
    expect(released).toEqual([]);
  });

  it('takes the lowest pick_order box, or the wanted one when it is free', async () => {
    db.prepare('UPDATE servers SET pick_order = 10 WHERE id = ?').run(ids.a);
    db.prepare('UPDATE servers SET pick_order = 5 WHERE id = ?').run(ids.b);
    db.prepare('UPDATE servers SET pick_order = 7 WHERE id = ?').run(ids.c);
    const night = runner.startNight(ADMIN, 1);
    const second = runner.addGame(night.id, ids.a);
    await runner.tick();
    await runner.idle();
    const games = openGames(db, night.id);
    expect(games.map((g) => g.server_id)).toEqual([ids.b, ids.a]);
    expect(second.wanted_server_id).toBe(ids.a);
  });

  it('refuses a wanted server that does not exist', () => {
    const night = runner.startNight(ADMIN, 1);
    expect(() => runner.addGame(night.id, 999)).toThrow('no_such_server');
  });
});

describe('setup', () => {
  it('restarts, execs the standard cfg, sends the Saferoom, log and placement lines, and loads no map', async () => {
    await readyNight();
    const night = openNight(db)!;
    const cmds = cmdsTo('a');
    expect(cmds).toContain('exec pug_match');
    expect(cmds).toContain(`l4d_booking_password "${night.password}"`);
    expect(cmds).toContain('sm_pug_book_mode saferoom');
    expect(cmds).toContain('sm_pug_auto_min_players 8');
    expect(cmds).toContain('logaddress_add 10.9.9.9:27500');
    expect(cmds).toContain('sm_pug_book_commit a');
    expect(cmds.indexOf('exec pug_match')).toBeLessThan(cmds.indexOf('sm_pug_book_mode saferoom'));
    expect(cmds.some((c) => c.startsWith('changelevel'))).toBe(false);
    expect(cmds.some((c) => c.startsWith('sm_booking_allow'))).toBe(false);
  });

  it('a setup that fails twice ends the game as lost, gives the box back and tells the admins', async () => {
    box.a!.failExec = true;
    runner.startNight(ADMIN, 1);
    await runner.tick();
    await runner.idle();
    const g = db.prepare('SELECT * FROM saferoom_games').get() as { ended_at: string | null; end_reason: string | null };
    expect(g.end_reason).toBe('lost');
    expect(restarted).toEqual(['a', 'a']);
    expect(released).toEqual([ids.a]);
    expect(events.some((e) => e.kind === 'problem' && e.text.includes('Saferoom game 1'))).toBe(true);
  });

  it('a setup that fails while a tick is queued never starts a third restart', async () => {
    // Game 2 (box b) gets ready; ending it with a release held keeps the
    // chain busy, so a tick queues behind it while game 1's setup fails.
    let firstRestart: (ok: boolean) => void = () => {};
    let letRelease: () => void = () => {};
    runner = build({
      restart: (server) => {
        restarted.push(server.name);
        if (server.name !== 'a') return Promise.resolve(true);
        if (restarted.filter((n) => n === 'a').length === 1) return new Promise<boolean>((r) => { firstRestart = r; });
        return Promise.resolve(false);
      },
      release: async (id) => {
        released.push(id);
        if (id === ids.b) await new Promise<void>((r) => { letRelease = r; });
        return true;
      },
    });
    const night = runner.startNight(ADMIN, 2);
    await runner.tick();
    for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
    const [g1, g2] = openGames(db, night.id);
    expect(g1!.server_id).toBe(ids.a);
    expect(getGame(db, g2!.id)!.ready_at).not.toBeNull();
    const ending = runner.endGame(g2!.id, 'staff');
    const queued = runner.tick();
    firstRestart(false);
    for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
    letRelease();
    await ending;
    await queued;
    await runner.idle();
    expect(restarted.filter((n) => n === 'a')).toEqual(['a', 'a']);
    const g = getGame(db, g1!.id)!;
    expect(g.end_reason).toBe('lost');
    expect(g.ended_at).not.toBeNull();
  });

  it('resuming a lost teardown says nothing to the dead box', async () => {
    const gameId = await readyNight();
    db.prepare("UPDATE saferoom_games SET ending_at = ?, end_reason = 'lost' WHERE id = ?").run(new Date(START).toISOString(), gameId);
    const again = build();
    sent = [];
    await again.tick();
    expect(getGame(db, gameId)!.end_reason).toBe('lost');
    expect(sent.filter((x) => x.server === 'a')).toEqual([]);
    expect(released).toEqual([ids.a]);
    again.stop();
  });

  it('a box whose pug-match has no Saferoom mode fails its setup', async () => {
    box.a!.hasMode = false;
    runner.startNight(ADMIN, 1);
    await runner.tick();
    await runner.idle();
    const g = db.prepare('SELECT * FROM saferoom_games').get() as { end_reason: string | null };
    expect(g.end_reason).toBe('lost');
  });
});

describe('watching a ready game', () => {
  it('lists two humans, ignoring a pending id and a BOT, and re-pushes the lines', async () => {
    const gameId = await readyNight();
    box.a!.humans = [P[0]!, P[1]!];
    box.a!.extra = [
      '#  9 8 "newbie" STEAM_ID_PENDING 00:05 80 0 spawning 30000 10.0.0.9:27005',
      '#  10 9 "Zoey" BOT 01:12 0 0 active 0 loopback',
    ];
    sent = [];
    await runner.tick();
    const people = db.prepare('SELECT steamid, side FROM saferoom_people WHERE game_id = ? ORDER BY steamid').all(gameId);
    expect(people).toEqual([{ steamid: P[0], side: null }, { steamid: P[1], side: null }]);
    expect(getGame(db, gameId)!.empty_since).toBeNull();
    const burst = sent.find((s) => s.cmds[0] === 'status')!.cmds;
    expect(burst).toContain('sm_pug_book_mode saferoom');
    expect(burst).toContain('sm_pug_book_commit a');
    const v = runner.view()!;
    expect(v.games[0]!.unassigned.map((p) => p.steamid).sort()).toEqual([P[0], P[1]]);
    expect(v.games[0]!.state).toBe('lobby');
    expect(v.games[0]!.connect).toBe(`password ${v.password}; connect 10.0.0.1:27015`);
  });

  it('frees a game after saferoom_empty_minutes with nobody on, and closes the night', async () => {
    const gameId = await readyNight();
    box.a!.humans = [P[0]!];
    await runner.tick();
    box.a!.humans = [];
    await runner.tick();
    expect(getGame(db, gameId)!.empty_since).toBe(new Date(START).toISOString());
    now = START + 14 * MIN;
    await runner.tick();
    expect(getGame(db, gameId)!.ended_at).toBeNull();
    now = START + 15 * MIN;
    await runner.tick();
    const g = getGame(db, gameId)!;
    expect(g.end_reason).toBe('empty');
    expect(released).toEqual([ids.a]);
    expect(freed).toBe(1);
    const cmds = cmdsTo('a');
    for (const line of CLEAR_LINES) expect(cmds).toContain(line);
    expect(cmds).toContain('sm_kick @humans "Saferoom Night is over for this server. Thanks for playing!"');
    expect(openNight(db)).toBeNull();
    const night = db.prepare('SELECT end_reason FROM saferoom_nights').get() as { end_reason: string };
    expect(night.end_reason).toBe('empty');
  });

  it('someone connecting clears the empty clock', async () => {
    const gameId = await readyNight();
    box.a!.humans = [P[0]!];
    await runner.tick();
    box.a!.humans = [];
    await runner.tick();
    expect(getGame(db, gameId)!.empty_since).not.toBeNull();
    box.a!.extra = ['#  9 8 "newbie" STEAM_ID_PENDING 00:05 80 0 spawning 30000 10.0.0.9:27005'];
    now = START + 10 * MIN;
    await runner.tick();
    expect(getGame(db, gameId)!.empty_since).toBeNull();
  });

  it('honours the saferoom_empty_minutes setting', async () => {
    setSetting(db, 'saferoom_empty_minutes', '5');
    const gameId = await readyNight();
    box.a!.humans = [P[0]!];
    await runner.tick();
    box.a!.humans = [];
    await runner.tick();
    now = START + 5 * MIN;
    await runner.tick();
    expect(getGame(db, gameId)!.end_reason).toBe('empty');
  });

  it('a box silent for LOST_AFTER_MS is lost: game ended, admins told', async () => {
    const gameId = await readyNight();
    box.a!.humans = [P[0]!];
    await runner.tick();
    box.a!.down = true;
    now = START + MIN;
    await runner.tick();
    expect(getGame(db, gameId)!.ended_at).toBeNull();
    now = START + MIN + LOST_AFTER_MS;
    await runner.tick();
    await runner.idle();
    expect(getGame(db, gameId)!.end_reason).toBe('lost');
    expect(getGame(db, gameId)!.ended_at).not.toBeNull();
    expect(released).toEqual([ids.a]);
    expect(events.some((e) => e.kind === 'problem' && e.text.includes('stopped answering'))).toBe(true);
  });

  it("a game being ended reads 'ending' until the teardown finishes, not 'lobby'", async () => {
    const gameId = await readyNight();
    expect(runner.view()!.games[0]!.state).toBe('lobby');
    db.prepare("UPDATE saferoom_games SET ending_at = '2026-12-09T00:00:00.000Z', end_reason = 'staff' WHERE id = ?").run(gameId);
    expect(runner.view()!.games[0]!.state).toBe('ending');
  });

  it('first_side alternates once per completed match, never twice for the same one', async () => {
    const gameId = await readyNight();
    box.a!.humans = [P[0]!];
    insertMatch(gameId, 'completed');
    sent = [];
    await runner.tick();
    expect(getGame(db, gameId)!).toMatchObject({ first_side: 'b', campaigns_played: 1 });
    expect(sent.flatMap((s) => s.cmds)).toContain('sm_pug_book_commit b');
    await runner.tick();
    expect(getGame(db, gameId)!).toMatchObject({ first_side: 'b', campaigns_played: 1 });
    expect(runner.view()!.games[0]!.state).toBe('between');
    insertMatch(gameId, 'completed', 'tok2');
    await runner.tick();
    expect(getGame(db, gameId)!).toMatchObject({ first_side: 'a', campaigns_played: 2 });
  });
});

describe('a site restart', () => {
  it('a new runner on the same DB carries on a ready game without setting it up again', async () => {
    const gameId = await readyNight();
    box.a!.humans = [P[0]!];
    const again = build();
    sent = [];
    await again.tick();
    await again.idle();
    expect(restarted).toEqual(['a']);
    expect(sent.flatMap((s) => s.cmds)).not.toContain('exec pug_match');
    expect(sent[0]!.cmds[0]).toBe('status');
    expect(getGame(db, gameId)!.ended_at).toBeNull();
    again.stop();
  });

  it('a teardown cut short by a restart is finished, with its reason', async () => {
    const gameId = await readyNight();
    db.prepare("UPDATE saferoom_games SET ending_at = ?, end_reason = 'empty' WHERE id = ?").run(new Date(START).toISOString(), gameId);
    const again = build();
    await again.tick();
    expect(getGame(db, gameId)!.end_reason).toBe('empty');
    expect(getGame(db, gameId)!.ended_at).not.toBeNull();
    expect(released).toEqual([ids.a]);
    again.stop();
  });

  it('a game caught mid-setup is set up again from the start', async () => {
    const gameId = await readyNight();
    db.prepare('UPDATE saferoom_games SET ready_at = NULL WHERE id = ?').run(gameId);
    const again = build();
    await again.tick();
    await again.idle();
    expect(restarted).toEqual(['a', 'a']);
    expect(getGame(db, gameId)!.ready_at).not.toBeNull();
    again.stop();
  });
});

describe('admin actions', () => {
  it('endGame aborts a live match before the box is released', async () => {
    const gameId = await readyNight();
    const matchId = insertMatch(gameId, 'live', 'livetok');
    let stateAtRelease = '';
    let adoptableAtAbort: unknown = 'unset';
    runner = build({
      rcon: async (server, cmds) => {
        // The adoption check a go-live in the teardown would run.
        if (cmds.some((c) => c.startsWith('sm_pug_abort'))) adoptableAtAbort = saferoomGameOnServer(db, server.id);
        return fakeRcon(server, cmds);
      },
      release: async (id) => {
        stateAtRelease = (db.prepare('SELECT state FROM matches WHERE id = ?').get(matchId) as { state: string }).state;
        log.push(`release ${id}`);
        released.push(id);
        return true;
      },
    });
    log = [];
    await runner.endGame(gameId, 'staff');
    expect(stateAtRelease).toBe('aborted');
    // ending_at is stamped before the abort: a go-live from then on is not adopted.
    expect(adoptableAtAbort).toBeNull();
    expect(getGame(db, gameId)!.ending_at).not.toBeNull();
    expect(unregistered).toEqual(['livetok']);
    const abortAt = log.indexOf('rcon a: sm_pug_abort livetok');
    const sayAt = log.indexOf('rcon a: say [Saferoom] This game is closing. Thanks for playing!');
    expect(abortAt).toBeGreaterThanOrEqual(0);
    expect(sayAt).toBeGreaterThan(abortAt);
    expect(log.indexOf(`release ${ids.a}`)).toBeGreaterThan(sayAt);
    expect(getGame(db, gameId)!.end_reason).toBe('staff');
    expect(freed).toBe(1);
    const m = db.prepare('SELECT abort_cause FROM matches WHERE id = ?').get(matchId) as { abort_cause: string };
    expect(m.abort_cause).toBe('saferoom_ended');
  });

  it('setSide pushes placement to the box at once', async () => {
    const gameId = await readyNight();
    box.a!.humans = [P[0]!];
    await runner.tick();
    sent = [];
    await runner.setSide(P[0]!, 'a');
    const cmds = sent.flatMap((s) => s.cmds);
    expect(cmds).toContain(`sm_pug_book_add a ${P[0]}`);
    expect(cmds).toContain('sm_pug_book_commit a');
    expect(runner.view()!.games[0]!.a.map((p) => p.steamid)).toEqual([P[0]]);
    expect(getGame(db, gameId)!.ended_at).toBeNull();
  });

  it('uses the current PUG default at setup and each campaign load, never on the live tick', async () => {
    setSetting(db, 'health_run_real_mode', 'all_pugs');
    const gameId = await readyNight();
    expect(cmdsTo('a')).toContain('l4d_score_mode 1');
    expect(cmdsTo('a').indexOf('l4d_score_mode 1')).toBeLessThan(cmdsTo('a').indexOf('exec pug_match'));
    expect(getGame(db, gameId)!.scoring_rule).toBe('hr2');
    setSetting(db, 'health_run_real_mode', 'selected');
    sent = [];
    expect(await runner.loadCampaign(gameId, 'death_toll')).toEqual({ ok: true });
    expect(cmdsTo('a')).toContain('l4d_score_mode 0');
    expect(getGame(db, gameId)!.scoring_rule).toBe('std');
    setSetting(db, 'health_run_real_mode', 'all_pugs');
    sent = [];
    expect(await runner.loadCampaign(gameId, 'no_mercy')).toEqual({ ok: true });
    const cmds = cmdsTo('a');
    expect(cmds).toContain('l4d_score_mode 1');
    expect(cmds.indexOf('l4d_score_mode 1')).toBeLessThan(cmds.indexOf('changelevel l4d_vs_hospital01_apartment'));
    insertMatch(gameId, 'live');
    setSetting(db, 'health_run_real_mode', 'off');
    sent = [];
    runner = build();
    await runner.tick();
    expect(cmdsTo('a').some(c => c.startsWith('l4d_score_mode'))).toBe(false);
    expect(getGame(db, gameId)!.scoring_rule).toBe('hr2');
    expect(box.a!.scoreMode).toBe('1');
  });

  it('records stock and alerts staff if the box lacks health-run support', async () => {
    box.a!.noHealthRun = true;
    setSetting(db, 'health_run_real_mode', 'all_pugs');
    const gameId = await readyNight();
    expect(getGame(db, gameId)!.scoring_rule).toBe('std');
    expect(events.some(e => e.kind === 'problem' && e.text.includes('health-run'))).toBe(true);
  });

  it('loadCampaign is refused while a match on the game is live', async () => {
    const gameId = await readyNight();
    insertMatch(gameId, 'live');
    sent = [];
    expect(await runner.loadCampaign(gameId, 'no_mercy')).toEqual({ ok: false, error: 'live' });
    expect(sent.flatMap((s) => s.cmds).some((c) => c.startsWith('changelevel'))).toBe(false);
  });

  it('loadCampaign changes level to chapter 1 with placement first, checks it and stores the campaign', async () => {
    const gameId = await readyNight();
    box.a!.map = 'l4d_vs_farm05_cornfield';
    sent = [];
    expect(await runner.loadCampaign(gameId, 'death_toll')).toEqual({ ok: true });
    const cmds = sent.flatMap((s) => s.cmds);
    expect(cmds.indexOf('sm_pug_book_commit a')).toBeLessThan(cmds.indexOf('changelevel l4d_vs_smalltown01_caves'));
    expect(getGame(db, gameId)!.campaign).toBe('death_toll');
    expect(runner.view()!.games[0]!.map).toBe('l4d_vs_smalltown01_caves');
    expect(await runner.loadCampaign(gameId, 'not_a_campaign')).toEqual({ ok: false, error: 'unknown_campaign' });
  });

  it('closeNight ends every game, releases their boxes and closes the night', async () => {
    runner.startNight(ADMIN, 2);
    await runner.tick();
    await runner.idle();
    await runner.closeNight('staff');
    expect(released.sort()).toEqual([ids.a, ids.b].sort());
    expect(openNight(db)).toBeNull();
    const games = db.prepare('SELECT end_reason FROM saferoom_games').all();
    expect(games).toEqual([{ end_reason: 'night' }, { end_reason: 'night' }]);
    expect(runner.view()).toBeNull();
  });

  it('endGame during a setup waits for it and never sets the box up afterwards', async () => {
    let letGo: () => void = () => {};
    runner = build({ restart: async (server) => { restarted.push(server.name); await new Promise<void>((r) => { letGo = r; }); return true; } });
    runner.startNight(ADMIN, 1);
    await runner.tick();
    const g = openGames(db, openNight(db)!.id)[0]!;
    const ending = runner.endGame(g.id, 'staff');
    letGo();
    await ending;
    await runner.idle();
    expect(cmdsTo('a')).not.toContain('exec pug_match');
    expect(getGame(db, g.id)!.end_reason).toBe('staff');
    expect(released).toEqual([ids.a]);
  });
});

const settle = async () => { for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r)); };
/** Resolves 'timeout' if `p` has not settled within a few event-loop turns. */
async function within<T>(p: Promise<T>): Promise<T | 'timeout'> {
  return Promise.race([p, new Promise<'timeout'>((r) => { setTimeout(() => r('timeout'), 200); })]);
}
const hungVoice = () => {
  const never = () => new Promise<void>(() => {});
  return {
    available: () => true,
    ensureNight: never, ensureGame: never, retryLeftovers: never, closeGame: never, closeNight: never,
  } as unknown as SaferoomVoice;
};

describe('the chain never waits on slow work (I1)', () => {
  it('a hung Discord voice op delays neither the tick nor setSide nor endGame', async () => {
    runner = build({ voice: hungVoice() });
    const gameId = await readyNight();
    box.a!.humans = [P[0]!];
    expect(await within(runner.tick())).not.toBe('timeout');
    expect(await within(runner.setSide(P[0]!, 'a'))).not.toBe('timeout');
    expect(await within(runner.endGame(gameId, 'staff'))).not.toBe('timeout');
    expect(getGame(db, gameId)!.end_reason).toBe('staff');
  });

  it('ticks never stack: one queued or running tick at a time', async () => {
    const gameId = await readyNight();
    let open: () => void = () => {};
    const gate = new Promise<void>((r) => { open = r; });
    let statuses = 0;
    runner = build({
      rcon: async (server, cmds) => {
        if (cmds[0] === 'status') { statuses++; await gate; }
        return fakeRcon(server, cmds);
      },
    });
    const first = runner.tick();
    await settle();
    const second = runner.tick();
    const third = runner.tick();
    expect(second).toBe(first);
    expect(third).toBe(first);
    open();
    await first;
    expect(statuses).toBe(1);
    await runner.tick();
    expect(statuses).toBe(2);
    expect(getGame(db, gameId)!.ended_at).toBeNull();
  });

  it('a lost game whose release never settles blocks neither setSide nor loadCampaign on another game', async () => {
    let letGo: (back: boolean) => void = () => {};
    let goneAtRelease: string | null = 'unset';
    let optsAtRelease: unknown = null;
    runner = build({
      release: (id, opts) => {
        released.push(id);
        goneAtRelease = (db.prepare('SELECT gone_since FROM servers WHERE id = ?').get(id) as { gone_since: string | null }).gone_since;
        optsAtRelease = opts ?? null;
        return new Promise<boolean>((r) => { letGo = r; });
      },
    });
    const night = runner.startNight(ADMIN, 2);
    await runner.tick();
    await runner.idle();
    const [g1, g2] = openGames(db, night.id);
    expect(g1!.server_id).toBe(ids.a);
    expect(g2!.server_id).toBe(ids.b);
    box.a!.humans = [P[0]!];
    box.b!.humans = [P[1]!];
    await runner.tick();
    box.a!.down = true;
    await runner.tick();
    now = START + LOST_AFTER_MS;
    expect(await within(runner.tick())).not.toBe('timeout');
    // Ending, not ended: adoption stays refused while the release runs.
    expect(released).toEqual([ids.a]);
    expect(getGame(db, g1!.id)!).toMatchObject({ end_reason: 'lost', ended_at: null });
    expect(getGame(db, g1!.id)!.ending_at).not.toBeNull();
    expect(saferoomGameOnServer(db, ids.a)).toBeNull();
    // I2: the box is marked gone before the release, which passes the gone give-back.
    expect(goneAtRelease).not.toBeNull();
    expect(optsAtRelease).toEqual({ gone: true });
    expect(await within(runner.setSide(P[1]!, 'b'))).not.toBe('timeout');
    expect(await within(runner.loadCampaign(g2!.id, 'death_toll'))).toEqual({ ok: true });
    expect(await within(runner.tick())).not.toBe('timeout');
    expect(released).toEqual([ids.a]);
    letGo(true);
    await runner.idle();
    expect(getGame(db, g1!.id)!.ended_at).not.toBeNull();
    expect(freed).toBe(1);
    // Back in the pool after its restart: the gone flag clears.
    expect((db.prepare('SELECT gone_since FROM servers WHERE id = ?').get(ids.a) as { gone_since: string | null }).gone_since).toBeNull();
  });
});

describe('a lost box is marked gone (I2)', () => {
  it('a lost box whose restart never comes back stays gone, so nothing hands it out unrestarted', async () => {
    runner = build({ release: async (id) => { released.push(id); return false; } });
    const gameId = await readyNight();
    box.a!.humans = [P[0]!];
    await runner.tick();
    box.a!.down = true;
    await runner.tick();
    now = START + LOST_AFTER_MS;
    await runner.tick();
    await runner.idle();
    expect(getGame(db, gameId)!).toMatchObject({ end_reason: 'lost' });
    expect(getGame(db, gameId)!.ended_at).not.toBeNull();
    expect((db.prepare('SELECT gone_since FROM servers WHERE id = ?').get(ids.a) as { gone_since: string | null }).gone_since).not.toBeNull();
  });

  it('with the real releaser: a lost box whose restart fails stays offline and gone; a plain release and the offline recovery both leave it', async () => {
    let restarts = 0;
    const releaser = new ServerReleaser(db, async () => {}, { restart: async () => { restarts++; return false; } });
    runner = build({
      release: (serverId, opts) => new Promise<boolean>((resolve) => {
        releaser.release(serverId, { restart: true, forceRestart: true, saferoom: true, gone: opts?.gone === true }, resolve);
      }),
    });
    db.prepare('UPDATE servers SET restart_after_match = 1 WHERE id = ?').run(ids.a);
    const gameId = await readyNight();
    box.a!.humans = [P[0]!];
    await runner.tick();
    box.a!.down = true;
    await runner.tick();
    now = START + LOST_AFTER_MS;
    await runner.tick();
    await runner.idle();
    await releaser.settled();
    expect(restarts).toBe(1);
    expect(getGame(db, gameId)!.ended_at).not.toBeNull();
    const row = () => db.prepare('SELECT status, gone_since FROM servers WHERE id = ?').get(ids.a) as { status: string; gone_since: string | null };
    expect(row().status).toBe('offline');
    expect(row().gone_since).not.toBeNull();
    // A plain release (staff Set idle on a box that is not gone) is refused.
    releaser.release(ids.a);
    expect(row().status).toBe('offline');
    // The offline recovery never flips a gone box idle without its restart.
    expect(await recoverOfflineServers(db, releaser, async () => ({ idle: true, humans: 0 }))).toEqual([]);
    expect(row().status).toBe('offline');
  });

  it('a staff end is not gone and releases without the gone flag', async () => {
    let opts: unknown = 'unset';
    runner = build({ release: async (id, o) => { released.push(id); opts = o; return true; } });
    const gameId = await readyNight();
    await runner.endGame(gameId, 'staff');
    expect(opts).toBeUndefined();
    expect((db.prepare('SELECT gone_since FROM servers WHERE id = ?').get(ids.a) as { gone_since: string | null }).gone_since).toBeNull();
  });
});

describe('the empty timer starts after the first human (I3)', () => {
  it('a ready game nobody ever joined is held for 30 minutes and more', async () => {
    const gameId = await readyNight();
    for (const m of [0, 10, 20, 30, 45]) {
      now = START + m * MIN;
      await runner.tick();
    }
    const g = getGame(db, gameId)!;
    expect(g.ended_at).toBeNull();
    expect(g.empty_since).toBeNull();
    expect(released).toEqual([]);
  });

  it('after a human came and left, the game frees after saferoom_empty_minutes', async () => {
    const gameId = await readyNight();
    now = START + 30 * MIN;
    await runner.tick();
    box.a!.humans = [P[0]!];
    now = START + 31 * MIN;
    await runner.tick();
    expect(getGame(db, gameId)!.seen_human_at).toBe(new Date(START + 31 * MIN).toISOString());
    box.a!.humans = [];
    now = START + 32 * MIN;
    await runner.tick();
    now = START + 46 * MIN;
    await runner.tick();
    expect(getGame(db, gameId)!.ended_at).toBeNull();
    now = START + 47 * MIN;
    await runner.tick();
    expect(getGame(db, gameId)!.end_reason).toBe('empty');
  });
});

describe('minor fixes', () => {
  it('M1: a load right after a completed match uses the swapped first side', async () => {
    const gameId = await readyNight();
    insertMatch(gameId, 'completed');
    sent = [];
    expect(await runner.loadCampaign(gameId, 'death_toll')).toEqual({ ok: true });
    const cmds = sent.flatMap((s) => s.cmds);
    expect(cmds).toContain('sm_pug_book_commit b');
    expect(cmds).not.toContain('sm_pug_book_commit a');
    expect(getGame(db, gameId)!).toMatchObject({ first_side: 'b', campaigns_played: 1 });
  });

  it('M2: a box that restarted onto its boot mode is set up again, without a restart and without a failed try', async () => {
    const gameId = await readyNight();
    box.a!.humans = [P[0]!];
    await runner.tick();
    expect(restarted).toEqual(['a']);
    // The box restarted on its own: boot game type, pug-match mode gone.
    box.a!.type = PUB;
    sent = [];
    await runner.tick();
    await runner.idle();
    expect(restarted).toEqual(['a']);
    expect(cmdsTo('a')).toContain('exec pug_match');
    const g = getGame(db, gameId)!;
    expect(g.ready_at).not.toBeNull();
    expect(g.ended_at).toBeNull();
    expect(box.a!.type).toBe('Roto-AZ Riverside PUG');
  });

  it('M2: a box that reverts more than 3 times in a row is lost', async () => {
    const gameId = await readyNight();
    box.a!.humans = [P[0]!];
    for (let i = 1; i <= 3; i++) {
      box.a!.type = PUB;
      now += MIN;
      await runner.tick();
      await runner.idle();
      expect(getGame(db, gameId)!.ended_at, `revert ${i}`).toBeNull();
      expect(getGame(db, gameId)!.ready_at).not.toBeNull();
    }
    box.a!.type = PUB;
    now += MIN;
    await runner.tick();
    await runner.idle();
    expect(getGame(db, gameId)!.end_reason).toBe('lost');
    expect(getGame(db, gameId)!.ended_at).not.toBeNull();
  });

  it('M3: with no Discord transport voice the view says voice is off', async () => {
    const voice = {
      available: () => false,
      ensureNight: async () => {}, ensureGame: async () => {}, retryLeftovers: async () => {},
      closeGame: async () => {}, closeNight: async () => {},
    } as unknown as SaferoomVoice;
    runner = build({ voice });
    runner.startNight(ADMIN, 1);
    now = START + 5 * MIN;
    expect(runner.view()!.voiceWarning).toMatch(/Discord voice is off/);
  });

  it('M3: with voice up but no category after a minute, the view says the channels could not be made', async () => {
    const voice = {
      available: () => true,
      ensureNight: async () => {}, ensureGame: async () => {}, retryLeftovers: async () => {},
      closeGame: async () => {}, closeNight: async () => {},
    } as unknown as SaferoomVoice;
    runner = build({ voice });
    runner.startNight(ADMIN, 1);
    now = START + 5 * MIN;
    expect(runner.view()!.voiceWarning).toMatch(/could not be made/);
  });
});
