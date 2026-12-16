import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { openDb, type DB } from '../src/db.js';
import { upsertPlayer } from '../src/players.js';
import { SelfStartedMatches } from '../src/selfStarted.js';
import type { LogEvent } from '../src/logParse.js';
import { subscribeAdminEvents } from '../src/adminFeed.js';
import { addAlias, canonicalise } from '../src/aliases.js';
import { banPlayer } from '../src/admin/players.js';
import { endGame, holdBox, markEnding, markReady, openGames, startNight } from '../src/saferoom/store.js';

const TOKEN = '0123456789abcdef0123456789abcdef';
const MAP = 'l4d_vs_hospital01_apartment';

function ids(n: number): string[] {
  return Array.from({ length: n }, (_, i) => `7656119900000000${i}`);
}

function create(token = TOKEN, players = 2, map = MAP): LogEvent {
  return { kind: 'match_create', token, map, players };
}
function roster(steamid: string, team: 'a' | 'b', name = 'someone', token = TOKEN, joinedMap = 0): LogEvent {
  return { kind: 'match_roster', token, steamid, team, name, joinedMap };
}
function end(players = 2, token = TOKEN): LogEvent {
  return { kind: 'match_create_end', token, players };
}

let db: DB;
let registered: string[];
let setIds: Array<{ token: string; matchId: number }>;
let adopter: SelfStartedMatches;
let adopted: number[];

function build(serverId: number | null = 1) {
  registered = [];
  setIds = [];
  adopted = [];
  adopter = new SelfStartedMatches({
    db,
    listener: { register: (t: string) => registered.push(t) },
    setMatchId: async (token, matchId) => { setIds.push({ token, matchId }); },
    resolveServerId: () => serverId,
    adminSteamIds: [],
    adopted: (id) => adopted.push(id),
  });
}

beforeEach(() => {
  db = openDb(':memory:');
  db.prepare(
    "INSERT INTO servers (name, host, port, rcon_port, rcon_password, status) VALUES ('t','127.0.0.1',27015,27015,'x','idle')",
  ).run();
  build();
});

async function burst(n = 2) {
  const [a, b] = ids(n);
  adopter.handle(create(TOKEN, n));
  adopter.handle(roster(a, 'a', 'Alice'));
  if (n > 1) adopter.handle(roster(b, 'b', 'Bob'));
  adopter.handle(end(n));
  await vi.waitFor(() => expect(setIds.length).toBe(1));
}

// Match 65 (2026-09-20): a player connected on a second Steam account that
// had never signed in anywhere, and the plugin rostered both of his accounts.
// Team B went to five, the account that never connected held a replay slot as
// a permanently empty panel, the account that actually played fell off the end
// of the eight the replay format carries, and both were rated, scoring his
// team as a five-man side in four matches.
//
// Nothing in here refuses a roster wholesale: a roster line describes players
// who are ON the server, and dropping one loses a real person's stats. What it
// refuses is the one shape that cannot be legitimate, and it reports the rest.
describe('SelfStartedMatches adoption hook', () => {
  it('tells the server once a match is adopted, so browsers refresh', async () => {
    await burst(2);
    expect(adopted).toEqual([setIds[0]!.matchId]);
  });

  it('says nothing for a burst it refuses', async () => {
    build(null);
    const [a, b] = ids(2);
    adopter.handle(create(TOKEN, 2));
    adopter.handle(roster(a, 'a', 'Alice'));
    adopter.handle(roster(b, 'b', 'Bob'));
    adopter.handle(end(2));
    await new Promise((r) => setTimeout(r, 10));
    expect(adopted).toEqual([]);
  });
});

describe('SelfStartedMatches over-full teams', () => {
  const problems: string[] = [];
  let unsub: () => void;
  beforeEach(() => {
    problems.length = 0;
    unsub?.();
    unsub = subscribeAdminEvents((e) => { if (e.kind === 'problem') problems.push(e.text); });
  });

  async function fullTeamB(): Promise<string[]> {
    const members = ids(8);
    adopter.handle(create(TOKEN, 8));
    members.forEach((id, i) => adopter.handle(roster(id, i < 4 ? 'a' : 'b', `p${i}`)));
    adopter.handle(end(8));
    await vi.waitFor(() => expect(setIds.length).toBe(1));
    return members;
  }

  it('commits an over-full burst rather than dropping anyone, and says so', async () => {
    const members = ids(9);
    adopter.handle(create(TOKEN, 9));
    members.forEach((id, i) => adopter.handle(roster(id, i < 4 ? 'a' : 'b', `p${i}`)));
    adopter.handle(end(9));
    await vi.waitFor(() => expect(setIds.length).toBe(1));

    // Everyone is rostered: the fifth player is really on the server and
    // really scoring, and silently dropping them would lose that.
    const n = db.prepare("SELECT COUNT(*) AS n FROM match_players WHERE match_id = 1 AND team = 'b'").get() as any;
    expect(n.n).toBe(5);
    expect(problems.join('\n')).toMatch(/team b/i);
    expect(problems.join('\n')).toMatch(/5/);
  });

  it('refuses a late joiner onto a full team when that account has never signed in', async () => {
    await fullTeamB();
    const alt = '76561199861598482';
    adopter.handle(roster(alt, 'b', 'mayhem', TOKEN, 2));

    expect(db.prepare('SELECT 1 FROM match_players WHERE match_id = 1 AND player_id = ?').get(alt)).toBeUndefined();
    // And no player row is conjured for it either, which is what gave the alt
    // a rating of its own.
    expect(db.prepare('SELECT 1 FROM players WHERE steamid = ?').get(alt)).toBeUndefined();
    expect(problems.join('\n')).toMatch(/mayhem/);
  });

  it('still allows a known player to sub onto a full team, and reports it', async () => {
    await fullTeamB();
    const sub = '76561198000000123';
    upsertPlayer(db, { steamid: sub, name: 'sub', avatar: null }, [sub]); // admin => active

    adopter.handle(roster(sub, 'b', 'sub', TOKEN, 2));
    expect(db.prepare('SELECT 1 FROM match_players WHERE match_id = 1 AND player_id = ?').get(sub)).toBeTruthy();
    expect(problems.join('\n')).toMatch(/sub/);
  });

  // The end of the story that started with match 65: once the two accounts
  // are merged, the alt is not refused, it is simply the person. This is what
  // makes the merge permanent rather than a nightly chore.
  it('rosters a merged alt as the account it was merged into, not as a fifth player', async () => {
    const members = await fullTeamB();
    const alt = '76561199861598482';
    addAlias(db, { steamid: alt, canonical: members[4], by: 'admin' });

    // What server.ts does to every datagram before dispatching it.
    adopter.handle(canonicalise(db, roster(alt, 'b', 'mayhem', TOKEN, 2)));

    expect(db.prepare("SELECT COUNT(*) AS n FROM match_players WHERE match_id = 1 AND team = 'b'").get())
      .toEqual({ n: 4 });
    expect(db.prepare('SELECT 1 FROM players WHERE steamid = ?').get(alt)).toBeUndefined();
    expect(problems).toEqual([]);
  });

  it('says nothing when a late joiner lands on a team with room', async () => {
    await burst();
    adopter.handle(roster('76561199000000009', 'b', 'mayhem', TOKEN, 2));
    expect(problems).toEqual([]);
  });
});

// A match started from inside the game never went through the queue, which is
// where a ban is normally enforced, so a banned player could be rostered and
// rated by simply being on the server when somebody typed !load_4v4p.
describe('SelfStartedMatches: a banned account is not rostered', () => {
  const problems: string[] = [];
  let unsub: () => void;
  beforeEach(() => {
    problems.length = 0;
    unsub?.();
    unsub = subscribeAdminEvents((e) => { if (e.kind === 'problem') problems.push(e.text); });
  });

  const rostered = () => (db.prepare('SELECT player_id FROM match_players ORDER BY player_id').all() as { player_id: string }[])
    .map((r) => r.player_id);

  it('drops a banned SteamID at commit, adopts the rest, and tells the admins', async () => {
    const [a, b, c] = ids(3);
    upsertPlayer(db, { steamid: c, name: 'Carl', avatar: null }, []);
    banPlayer(db, c, 'admin', 'cheating', null);
    adopter.handle(create(TOKEN, 3));
    adopter.handle(roster(a, 'a', 'Alice'));
    adopter.handle(roster(b, 'b', 'Bob'));
    adopter.handle(roster(c, 'b', 'Carl'));
    adopter.handle(end(3));
    await vi.waitFor(() => expect(setIds.length).toBe(1));
    expect(rostered()).toEqual([a, b]);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain(c);
    expect(problems[0]).toMatch(/banned/);
  });

  it('an expired or lifted ban does not drop anyone', async () => {
    const [a, b] = ids(2);
    upsertPlayer(db, { steamid: b, name: 'Bob', avatar: null }, []);
    banPlayer(db, b, 'admin', 'afk', 60, new Date(Date.now() - 2 * 60 * 60 * 1000));
    await burst(2);
    expect(rostered()).toEqual([a, b]);
    expect(problems).toEqual([]);
  });

  it('drops a banned late joiner, and an alt of a banned main, from a live match', async () => {
    await burst(2);
    const [, , c, alt] = ids(4);
    upsertPlayer(db, { steamid: c, name: 'Carl', avatar: null }, []);
    banPlayer(db, c, 'admin', 'cheating', null);
    addAlias(db, { steamid: alt, canonical: c, by: 'test' });
    adopter.handle(roster(c, 'a', 'Carl', TOKEN, 1));
    // Straight to the adopter, without the listener's rewrite in front of it.
    adopter.handle(roster(alt, 'a', 'Carl again', TOKEN, 1));
    expect(rostered()).toEqual(ids(2));
    expect(db.prepare('SELECT 1 FROM players WHERE steamid = ?').get(alt)).toBeUndefined();
    expect(problems).toHaveLength(2);
    expect(problems.every((t) => /banned/.test(t))).toBe(true);
  });
});

describe('SelfStartedMatches', () => {
  it('adds a late joiner to a live match from a lone MATCH_ROSTER line', async () => {
    await burst();
    const sub = '76561199000000009';
    adopter.handle(roster(sub, 'b', 'mayhem', TOKEN, 2));
    const rows = db.prepare('SELECT player_id, team, joined_map FROM match_players WHERE match_id = 1 ORDER BY player_id').all() as any[];
    expect(rows).toHaveLength(3);
    expect(rows.find((r) => r.player_id === sub)).toEqual({ player_id: sub, team: 'b', joined_map: 2 });
    expect((db.prepare('SELECT name, status FROM players WHERE steamid = ?').get(sub) as any)).toEqual({ name: 'mayhem', status: 'invited' });
    // A repeat of the same line changes nothing and creates no second match.
    adopter.handle(roster(sub, 'b', 'mayhem', TOKEN, 2));
    expect((db.prepare('SELECT COUNT(*) AS n FROM match_players WHERE match_id = 1').get() as any).n).toBe(3);
    expect((db.prepare('SELECT COUNT(*) AS n FROM matches').get() as any).n).toBe(1);
  });

  // completeMatch holds exactly these rows to the RCON dump before rating.
  it("marks every row it writes as having come off the log stream", async () => {
    await burst(2);
    adopter.handle(roster('76561199000000055', 'a', 'Late', TOKEN, 1));
    const rows = db.prepare('SELECT DISTINCT source FROM match_players').all();
    expect(rows).toEqual([{ source: 'udp' }]);
    expect((db.prepare('SELECT COUNT(*) AS n FROM match_players').get() as any).n).toBe(3);
  });

  it('creates a live match with the right campaign, players and teams', async () => {
    await burst(2);
    const [a, b] = ids(2);

    const match = db.prepare('SELECT * FROM matches WHERE token = ?').get(TOKEN) as any;
    expect(match).toBeDefined();
    expect(match.state).toBe('live');
    expect(match.campaign).toBe('no_mercy');
    expect(match.server_id).toBe(1);

    const mp = db
      .prepare('SELECT player_id, team FROM match_players WHERE match_id = ? ORDER BY player_id')
      .all(match.id) as Array<{ player_id: string; team: string }>;
    expect(mp).toEqual([
      { player_id: a, team: 'a' },
      { player_id: b, team: 'b' },
    ]);
  });

  it('auto-creates unknown players using their in-game name', async () => {
    await burst(2);
    const row = db.prepare('SELECT name, status FROM players WHERE steamid = ?').get(ids(2)[0]) as any;
    expect(row.name).toBe('Alice');
    // Recorded, but not granted site access just for being in a server.
    expect(row.status).toBe('invited');
  });

  it('does NOT overwrite an existing player name or status', async () => {
    // Someone who already signed in has a real Steam persona and an avatar.
    // An in-game nickname must not clobber that.
    const [a] = ids(2);
    upsertPlayer(db, { steamid: a, name: 'RealPersona', avatar: 'http://x/y.jpg' }, []);
    db.prepare("UPDATE players SET status = 'active' WHERE steamid = ?").run(a);

    await burst(2);

    const row = db.prepare('SELECT name, status, avatar FROM players WHERE steamid = ?').get(a) as any;
    expect(row.name).toBe('RealPersona');
    expect(row.status).toBe('active');
    expect(row.avatar).toBe('http://x/y.jpg');
  });

  it('registers the token and hands the match id back to the plugin', async () => {
    await burst(2);
    const match = db.prepare('SELECT id FROM matches WHERE token = ?').get(TOKEN) as any;
    expect(registered).toEqual([TOKEN]);
    expect(setIds).toEqual([{ token: TOKEN, matchId: match.id }]);
  });

  it('is idempotent: a duplicate burst does not create a second match', async () => {
    await burst(2);
    adopter.handle(create(TOKEN, 2));
    adopter.handle(roster(ids(2)[0], 'a', 'Alice'));
    adopter.handle(end(2));
    await new Promise((r) => setTimeout(r, 30));

    const n = db.prepare('SELECT COUNT(*) AS n FROM matches').get() as { n: number };
    expect(n.n).toBe(1);
  });

  it('tolerates roster lines arriving before the create line', async () => {
    // UDP is unordered. Roster lines must not be dropped just for being early.
    const [a, b] = ids(2);
    adopter.handle(roster(a, 'a', 'Alice'));
    adopter.handle(create(TOKEN, 2));
    adopter.handle(roster(b, 'b', 'Bob'));
    adopter.handle(end(2));
    await vi.waitFor(() => expect(setIds.length).toBe(1));

    const match = db.prepare('SELECT id FROM matches WHERE token = ?').get(TOKEN) as any;
    const n = db.prepare('SELECT COUNT(*) AS n FROM match_players WHERE match_id = ?').get(match.id) as { n: number };
    expect(n.n).toBe(2);
  });

  it('commits once the expected roster has arrived even if MATCH_CREATE_END is lost', async () => {
    const [a, b] = ids(2);
    adopter.handle(create(TOKEN, 2));
    adopter.handle(roster(a, 'a', 'Alice'));
    adopter.handle(roster(b, 'b', 'Bob'));
    // no end line
    await vi.waitFor(() => expect(setIds.length).toBe(1));
  });

  // Match 698 (2026-10-16): started in game on Hotel, filed as Dead Center,
  // while the game played it as Crash Center into Alleys.
  it('files a match started in game on a Dead Center map as Crash Center', async () => {
    adopter.handle(create(TOKEN, 2, 'c1m1_hotel'));
    adopter.handle(roster(ids(2)[0], 'a', 'Alice'));
    adopter.handle(roster(ids(2)[1], 'b', 'Bob'));
    adopter.handle(end(2));
    await new Promise((r) => setTimeout(r, 30));

    expect(db.prepare('SELECT campaign FROM matches WHERE token = ?').get(TOKEN)).toEqual({ campaign: 'crash_center' });
  });

  it('refuses an unknown map rather than filing it under a wrong campaign', async () => {
    adopter.handle(create(TOKEN, 2, 'de_dust2'));
    adopter.handle(roster(ids(2)[0], 'a', 'Alice'));
    adopter.handle(roster(ids(2)[1], 'b', 'Bob'));
    adopter.handle(end(2));
    await new Promise((r) => setTimeout(r, 30));

    expect(db.prepare('SELECT COUNT(*) AS n FROM matches').get()).toEqual({ n: 0 });
    expect(setIds).toEqual([]);
  });

  it('refuses to adopt when no server can be resolved', async () => {
    build(null);
    adopter.handle(create(TOKEN, 2));
    adopter.handle(roster(ids(2)[0], 'a', 'Alice'));
    adopter.handle(roster(ids(2)[1], 'b', 'Bob'));
    adopter.handle(end(2));
    await new Promise((r) => setTimeout(r, 30));

    expect(db.prepare('SELECT COUNT(*) AS n FROM matches').get()).toEqual({ n: 0 });
  });

  it('ignores a burst with no roster at all', async () => {
    adopter.handle(create(TOKEN, 1));
    adopter.handle(end(1));
    await new Promise((r) => setTimeout(r, 30));
    expect(db.prepare('SELECT COUNT(*) AS n FROM matches').get()).toEqual({ n: 0 });
  });

  it('does not create a match if one with that token already exists', async () => {
    db.prepare(
      "INSERT INTO matches (season_id, state, campaign, token) VALUES (1, 'live', 'no_mercy', ?)",
    ).run(TOKEN);
    adopter.handle(create(TOKEN, 2));
    adopter.handle(roster(ids(2)[0], 'a', 'Alice'));
    adopter.handle(roster(ids(2)[1], 'b', 'Bob'));
    adopter.handle(end(2));
    await new Promise((r) => setTimeout(r, 30));

    const n = db.prepare('SELECT COUNT(*) AS n FROM matches').get() as { n: number };
    expect(n.n).toBe(1);
  });

  it('survives setMatchId failing: the match is still recorded', async () => {
    // If the rcon call back to the plugin fails, the dump will later mismatch
    // on match id, but losing the row entirely would be worse.
    registered = [];
    setIds = [];
    adopter = new SelfStartedMatches({
      db,
      listener: { register: (t: string) => registered.push(t) },
      setMatchId: async () => { throw new Error('rcon down'); },
      resolveServerId: () => 1,
      adminSteamIds: [],
    });
    adopter.handle(create(TOKEN, 2));
    adopter.handle(roster(ids(2)[0], 'a', 'Alice'));
    adopter.handle(roster(ids(2)[1], 'b', 'Bob'));
    adopter.handle(end(2));
    await vi.waitFor(() => {
      const n = db.prepare('SELECT COUNT(*) AS n FROM matches').get() as { n: number };
      expect(n.n).toBe(1);
    });
  });
});

describe('SelfStartedMatches: server status', () => {
  it('marks the server live so a queued match cannot claim it mid-PUG', async () => {
    await burst(2);
    const s = db.prepare('SELECT status FROM servers WHERE id = 1').get() as { status: string };
    expect(s.status).toBe('live');
  });
});

describe('SelfStartedMatches: the no-show reaper must not see these', () => {
  // went_live_at is the no-show reaper's entire scope guard (src/noShow.ts).
  // Stamping it here enrolled adopted matches in a reaper they can never
  // satisfy: rule 1 counts match_players.connected_at, which is written only
  // from `PLAYER ... event=connect`, which the plugin emits only from
  // OnClientPostAdminCheck for a client joining a match that already has a
  // roster. An adopted match snapshots its roster from players who are already
  // in game, so that forward never fires and all eight stay NULL. Ten minutes
  // after adoption the reaper would abort a match being actively played and
  // hand its server to the next queue pop, which would changelevel everyone
  // out mid-match. The reaper is for web-driven matches only.
  it('leaves went_live_at NULL so an adopted match is out of the reaper scope', async () => {
    await burst(2);
    const m = db.prepare('SELECT state, went_live_at FROM matches WHERE id = 1').get() as
      { state: string; went_live_at: string | null };
    expect(m.state).toBe('live');
    expect(m.went_live_at).toBeNull();
  });
});

// A self-started match is rated like any other, so what gets adopted has to
// be a match: two sides, on a server that is not already running one.
describe('SelfStartedMatches: what is not a match is not adopted', () => {
  const problems: Array<{ text: string; matchId?: number }> = [];
  let unsub: () => void;
  beforeEach(() => {
    problems.length = 0;
    unsub?.();
    unsub = subscribeAdminEvents((e) => { if (e.kind === 'problem') problems.push({ text: e.text, matchId: e.matchId }); });
    vi.useFakeTimers();
  });
  afterEach(() => { vi.useRealTimers(); });

  const matches = () => (db.prepare('SELECT COUNT(*) AS n FROM matches').get() as { n: number }).n;

  it('refuses a roster with nobody on one side, and says so once the burst is over', () => {
    const [a, b] = ids(2);
    adopter.handle(create(TOKEN, 2));
    adopter.handle(roster(a, 'a', 'Alice'));
    adopter.handle(roster(b, 'a', 'Bob'));
    adopter.handle(end(2));
    expect(matches()).toBe(0);
    // Not yet a refusal: the other side's lines may simply be behind.
    expect(problems).toEqual([]);

    vi.advanceTimersByTime(5_000);
    expect(matches()).toBe(0);
    expect(setIds).toEqual([]);
    expect(registered).toEqual([]);
    expect(db.prepare('SELECT COUNT(*) AS n FROM players').get()).toEqual({ n: 0 });
    expect(db.prepare('SELECT status FROM servers WHERE id = 1').get()).toEqual({ status: 'idle' });
    expect(problems).toHaveLength(1);
    expect(problems[0].text).toMatch(/team B/);
  });

  it('refuses a one-player roster, which used to be adopted and rated', () => {
    adopter.handle(create(TOKEN, 1));
    adopter.handle(roster(ids(1)[0], 'a', 'Alice'));
    adopter.handle(end(1));
    vi.advanceTimersByTime(5_000);
    expect(matches()).toBe(0);
  });

  it('still adopts when the other side arrives after MATCH_CREATE_END', () => {
    // UDP reorders. One side being early is not one side being absent.
    const [a, b] = ids(2);
    adopter.handle(create(TOKEN, 2));
    adopter.handle(roster(a, 'a', 'Alice'));
    adopter.handle(end(2));
    expect(matches()).toBe(0);
    adopter.handle(roster(b, 'b', 'Bob'));
    expect(matches()).toBe(1);
    expect(problems).toEqual([]);
  });

  it.each(['live', 'configuring'])('refuses when the server already has a %s match, and tells the admins', (state) => {
    db.prepare("INSERT INTO matches (id, season_id, state, campaign, server_id, token) VALUES (7, 1, ?, 'dead_air', 1, ?)")
      .run(state, 'f'.repeat(32));
    const [a, b] = ids(2);
    adopter.handle(create(TOKEN, 2));
    adopter.handle(roster(a, 'a', 'Alice'));
    adopter.handle(roster(b, 'b', 'Bob'));
    adopter.handle(end(2));

    expect(matches()).toBe(1);
    expect(setIds).toEqual([]);
    expect(registered).toEqual([]);
    expect(db.prepare('SELECT COUNT(*) AS n FROM players').get()).toEqual({ n: 0 });
    expect(problems).toHaveLength(1);
    expect(problems[0].matchId).toBe(7);
    expect(problems[0].text).toMatch(/#7/);
  });

  it('is not put off by a finished match on the server, or a live one elsewhere', () => {
    db.prepare("INSERT INTO servers (name, host, port, rcon_port, rcon_password, status) VALUES ('u','127.0.0.2',27015,27015,'x','live')").run();
    db.prepare("INSERT INTO matches (season_id, state, campaign, server_id) VALUES (1, 'completed', 'dead_air', 1)").run();
    db.prepare("INSERT INTO matches (season_id, state, campaign, server_id) VALUES (1, 'aborted', 'dead_air', 1)").run();
    db.prepare("INSERT INTO matches (season_id, state, campaign, server_id) VALUES (1, 'live', 'dead_air', 2)").run();
    const [a, b] = ids(2);
    adopter.handle(create(TOKEN, 2));
    adopter.handle(roster(a, 'a', 'Alice'));
    adopter.handle(roster(b, 'b', 'Bob'));
    expect(matches()).toBe(4);
    expect(problems).toEqual([]);
  });

  it('a repeat of the burst it just adopted is not a second match on a busy server', () => {
    const [a, b] = ids(2);
    const send = () => {
      adopter.handle(create(TOKEN, 2));
      adopter.handle(roster(a, 'a', 'Alice'));
      adopter.handle(roster(b, 'b', 'Bob'));
      adopter.handle(end(2));
    };
    send();
    send();
    vi.advanceTimersByTime(5_000);
    expect(matches()).toBe(1);
    expect(problems).toEqual([]);
  });
});

// Roster lines that never get their MATCH_CREATE have no grace timer, so they
// used to sit in memory for the life of the process, one entry per token, and
// a token costs whoever is sending them nothing.
describe('SelfStartedMatches: a burst that never completes is forgotten', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  const tokenN = (n: number) => n.toString(16).padStart(32, '0');

  it('drops pending entries a minute after they were first seen, on the next line', () => {
    for (let i = 0; i < 500; i++) adopter.handle(roster(ids(1)[0], 'a', 'x', tokenN(i)));
    expect(adopter.pendingCount).toBe(500);

    vi.advanceTimersByTime(59_000);
    adopter.handle(roster(ids(1)[0], 'a', 'x', tokenN(500)));
    expect(adopter.pendingCount).toBe(501);

    vi.advanceTimersByTime(2_000);
    adopter.handle(roster(ids(1)[0], 'a', 'x', tokenN(501)));
    // The 500 old ones are gone; the two recent ones remain.
    expect(adopter.pendingCount).toBe(2);
  });

  it('does not build a match out of a stale half and a fresh half', () => {
    const [a, b] = ids(2);
    adopter.handle(roster(a, 'a', 'Alice'));
    vi.advanceTimersByTime(61_000);
    adopter.handle(create(TOKEN, 2));
    adopter.handle(roster(b, 'b', 'Bob'));
    adopter.handle(end(2));
    expect(db.prepare('SELECT COUNT(*) AS n FROM matches').get()).toEqual({ n: 0 });
  });

  it('forgets a create with no roster too, once its grace timer has been and gone', () => {
    adopter.handle(create(TOKEN, 2));
    adopter.handle(end(2));
    vi.advanceTimersByTime(61_000);
    adopter.handle(roster(ids(1)[0], 'a', 'x', tokenN(1)));
    expect(adopter.pendingCount).toBe(1);
  });
});

// Saferoom Nights: a go-live on a box a Saferoom game holds is that game's
// match (public, unrated scrim filed under the night), never a rated PUG, and
// the box stays idle and held by the game.
describe('SelfStartedMatches: a Saferoom box', () => {
  const problems: string[] = [];
  let unsub: () => void;
  beforeEach(() => {
    problems.length = 0;
    unsub?.();
    unsub = subscribeAdminEvents((e) => { if (e.kind === 'problem') problems.push(e.text); });
  });

  function saferoomGame(ready: boolean): { nightId: number; gameId: number } {
    const night = startNight(db, ids(1)[0], 1, new Date('2026-12-07T20:00:00Z'));
    const game = openGames(db, night.id)[0];
    if (!holdBox(db, game.id, 1)) throw new Error('hold failed');
    if (ready) markReady(db, game.id, new Date('2026-12-07T20:01:00Z'));
    return { nightId: night.id, gameId: game.id };
  }

  function go() {
    const [a, b] = ids(2);
    adopter.handle(create(TOKEN, 2));
    adopter.handle(roster(a, 'a', 'Alice'));
    adopter.handle(roster(b, 'b', 'Bob'));
    adopter.handle(end(2));
  }

  it('adopts the scoring rule sent to the Saferoom server even if the PUG default has since changed', async () => {
    const { gameId } = saferoomGame(true);
    db.prepare("UPDATE saferoom_games SET scoring_rule = 'hr2' WHERE id = ?").run(gameId);
    go();
    await vi.waitFor(() => expect(setIds.length).toBe(1));
    expect(db.prepare('SELECT kind, scoring_rule FROM matches').get()).toEqual({ kind: 'scrim', scoring_rule: 'hr2' });
  });

  it('adopts a go-live on a ready Saferoom box as the game\'s match, leaving the box idle', async () => {
    const { nightId, gameId } = saferoomGame(true);
    go();
    await vi.waitFor(() => expect(setIds.length).toBe(1));
    const rows = db.prepare(
      `SELECT kind, visibility, game_config, rules_json, booking_id, origin, saferoom_night_id, saferoom_game_id, state
       FROM matches`,
    ).all();
    expect(rows).toEqual([{
      kind: 'scrim', visibility: 'public', game_config: 'standard', rules_json: null, booking_id: null,
      origin: 'in_game', saferoom_night_id: nightId, saferoom_game_id: gameId, state: 'live',
    }]);
    expect(db.prepare('SELECT status FROM servers WHERE id = 1').get()).toEqual({ status: 'idle' });
    expect(db.prepare('SELECT COUNT(*) AS n FROM match_players').get()).toEqual({ n: 2 });
    expect(problems).toEqual([]);
  });

  it('adopts nothing after the game has ended, and makes no PUG', () => {
    const { gameId } = saferoomGame(true);
    endGame(db, gameId, 'staff');
    go();
    expect(db.prepare('SELECT COUNT(*) AS n FROM matches').get()).toEqual({ n: 0 });
    expect(setIds).toEqual([]);
    expect(registered).toEqual([]);
    expect(db.prepare('SELECT status FROM servers WHERE id = 1').get()).toEqual({ status: 'idle' });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/Saferoom server whose game has just ended/);
  });

  it('adopts a PUG as before once the ended game\'s box has had time to restart', async () => {
    const { gameId } = saferoomGame(true);
    endGame(db, gameId, 'staff', new Date(Date.now() - 10 * 60_000));
    go();
    await vi.waitFor(() => expect(setIds.length).toBe(1));
    expect(db.prepare('SELECT kind, saferoom_game_id FROM matches').get()).toEqual({ kind: 'pug', saferoom_game_id: null });
    expect(db.prepare('SELECT status FROM servers WHERE id = 1').get()).toEqual({ status: 'live' });
  });

  it('adopts nothing while the runner is ending the game (ending_at set, ended_at not yet)', () => {
    const { gameId } = saferoomGame(true);
    markEnding(db, gameId, new Date());
    go();
    expect(db.prepare('SELECT COUNT(*) AS n FROM matches').get()).toEqual({ n: 0 });
    expect(setIds).toEqual([]);
    expect(db.prepare('SELECT status FROM servers WHERE id = 1').get()).toEqual({ status: 'idle' });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/Saferoom server whose game is still being set up or is ending/);
  });

  it('adopts nothing while the game is still setting the box up, and tells the admins', () => {
    saferoomGame(false);
    go();
    expect(db.prepare('SELECT COUNT(*) AS n FROM matches').get()).toEqual({ n: 0 });
    expect(setIds).toEqual([]);
    expect(db.prepare('SELECT status FROM servers WHERE id = 1').get()).toEqual({ status: 'idle' });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/Saferoom server whose game is still being set up/);
  });
});
