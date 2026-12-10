import { describe, it, expect, beforeEach } from 'vitest';
import { openDb, type DB } from '../src/db.js';
import { Matchmaker } from '../src/matchmaker.js';
import { upsertPlayer, activatePlayer, linkDiscord } from '../src/players.js';
import { Hub } from '../src/ws.js';
import { DiscordSync } from '../src/discord/sync.js';
import { getMessage } from '../src/discord/messageStore.js';
import { setSetting } from '../src/settings.js';
import { FakeTransport } from './fakes/fakeTransport.js';
import type { MessagePayload } from '../src/discord/transport.js';
import type { Scheduler } from '../src/lobby.js';
import { currentSeasonId } from '../src/players.js';
import { playerSeasonState } from '../src/seasonRules.js';

/** Eight for ranked, eight others for Unranked, so the ranked guard (a
 *  player in both) never moves anyone in these tests. */
const IDS = Array.from({ length: 16 }, (_, i) => `765611980000001${String(i).padStart(2, '0')}`);
const RANKED = IDS.slice(0, 8);
const UNRANKED = IDS.slice(8);
const CH = 'queue-here';
const UCH = '200000000000000001';
const ADMIN = 'admin-chan';

class FakeScheduler implements Scheduler {
  timers = new Map<number, () => void>();
  private n = 1;
  set(fn: () => void): number { const id = this.n++; this.timers.set(id, fn); return id; }
  clear(id: number): void { this.timers.delete(id); }
  fireAll(): void { const f = [...this.timers.values()]; this.timers.clear(); f.forEach((x) => x()); }
}

let db: DB;
let mm: Matchmaker;
let hub: Hub;
let t: FakeTransport;
let sched: FakeScheduler;
let ranked: DiscordSync;
let unranked: DiscordSync;
const clock = 1_000_000;

async function startBoth(): Promise<void> {
  const base = { db, matchmaker: mm, hub, transport: t, publicUrl: 'https://pug.test', now: () => clock, autoSchedule: false };
  ranked = new DiscordSync({ ...base, channelId: CH, unrankedChannelId: UCH });
  unranked = new DiscordSync({ ...base, channelId: UCH, mode: 'unranked' });
  await ranked.start();
  await unranked.start();
}
const pass = async () => { await ranked.pass(); await unranked.pass(); };
const inChannel = (ch: string) => t.live().filter((m) => m.channelId === ch);
const titles = (ch: string) => inChannel(ch).map((m) => m.payload.embeds[0]?.title ?? '');
const text = (p: MessagePayload) => JSON.stringify(p);

beforeEach(() => {
  db = openDb(':memory:');
  IDS.forEach((id, i) => {
    upsertPlayer(db, { steamid: id, name: `n${i}`, avatar: null }, []);
    activatePlayer(db, id);
    linkDiscord(db, id, `9${String(i).padStart(2, '0')}`, `d${i}`);
  });
  setSetting(db, 'unranked_queue_enabled', '1');
  setSetting(db, 'discord_unranked_channel_id', UCH);
  hub = new Hub();
  sched = new FakeScheduler();
  mm = new Matchmaker(db, {
    broadcast: (e) => hub.broadcast(e),
    orchestrator: { setupMatch: async () => {}, finishMatch: async () => {} },
    scheduler: sched, rng: () => 0,
  });
  t = new FakeTransport();
});

/** Every Unranked player joins, readies and votes: an Unranked match. */
const unrankedMatch = async (): Promise<number> => {
  for (const id of UNRANKED) mm.join(id, 'unranked');
  await pass();
  for (const id of UNRANKED) mm.ready(id);
  for (const id of UNRANKED) mm.vote(id, 'dead_air');
  await pass();
  return (db.prepare("SELECT id FROM matches WHERE kind = 'unranked'").get() as { id: number }).id;
};

describe('the Unranked DiscordSync', () => {
  it('the unranked sync posts its own Unranked 4v4 card in its channel', async () => {
    await startBoth();
    expect(titles(UCH)).toEqual(['Unranked 4v4']);
    expect(getMessage(db, 'panel', 'unranked')?.channel_id).toBe(UCH);
    expect(getMessage(db, 'panel', 'queue')?.channel_id).toBe(CH);
    mm.join(UNRANKED[0], 'unranked');
    await pass();
    expect(text(inChannel(UCH)[0].payload)).toContain('**1/8** in the unranked queue');
    expect(text(inChannel(CH)[0].payload)).toContain('**0/8** in queue');
  });

  it('an unranked pop posts its lobby card in the unranked channel only, and its match card is Riverside Unranked #N', async () => {
    await startBoth();
    for (const id of UNRANKED) mm.join(id, 'unranked');
    await pass();
    expect(titles(UCH)).toEqual(['Unranked queue popped! Ready up', 'Unranked 4v4']);
    const card = inChannel(UCH)[0];
    // No SR on an Unranked card, ever.
    expect(text(card.payload)).not.toMatch(/\(\d+\)/);
    for (const id of UNRANKED) mm.ready(id);
    for (const id of UNRANKED) mm.vote(id, 'dead_air');
    await pass();
    const matchId = (db.prepare("SELECT id FROM matches WHERE kind = 'unranked'").get() as { id: number }).id;
    expect(t.byId(card.id)!.payload.embeds[0].title).toMatch(new RegExp(`^Riverside Unranked #${matchId}: `));
    expect(getMessage(db, 'match', String(matchId))?.channel_id).toBe(UCH);
    expect(titles(CH).filter((x) => x.includes('Unranked'))).toEqual([]);
    expect(titles(CH)).toEqual(['Riverside PUG Queue']);
  });

  it('a ranked pop never shows in the unranked channel', async () => {
    await startBoth();
    for (const id of RANKED) mm.join(id);
    await pass();
    for (const id of RANKED) mm.ready(id);
    for (const id of RANKED) mm.vote(id, 'dead_air');
    await pass();
    const matchId = (db.prepare("SELECT id FROM matches WHERE kind = 'pug'").get() as { id: number }).id;
    expect(titles(UCH)).toEqual(['Unranked 4v4']);
    expect(titles(CH)).toHaveLength(2);
    expect(titles(CH)[0]).toMatch(new RegExp(`^Riverside PUG #${matchId}: `));
  });

  it('the ranked card shows Unranked: n/8 with the channel link while the switch is on', async () => {
    await startBoth();
    mm.join(UNRANKED[0], 'unranked');
    mm.join(UNRANKED[1], 'unranked');
    await pass();
    const card = () => text(t.byId(getMessage(db, 'panel', 'queue')!.message_id)!.payload);
    expect(card()).toContain(`Unranked: **2/8**, join in <#${UCH}>`);
    setSetting(db, 'unranked_queue_enabled', '0');
    await pass();
    expect(card()).not.toContain('Unranked:');
  });

  it('the ranked card links to the channel the unranked sync runs in, never the setting read live', async () => {
    // No unranked sync running: no line, whatever the setting says.
    const alone = new DiscordSync({ db, matchmaker: mm, hub, transport: t, publicUrl: 'https://pug.test', channelId: CH, now: () => clock, autoSchedule: false });
    await alone.start();
    mm.join(UNRANKED[0], 'unranked');
    await alone.pass();
    const card = () => text(t.byId(getMessage(db, 'panel', 'queue')!.message_id)!.payload);
    expect(card()).not.toContain('Unranked:');
    // Running in UCH: the setting changing afterwards does not move the link.
    const linked = new DiscordSync({
      db, matchmaker: mm, hub, transport: t, publicUrl: 'https://pug.test', channelId: CH, now: () => clock, autoSchedule: false, unrankedChannelId: UCH,
    });
    setSetting(db, 'discord_unranked_channel_id', '200000000000000999');
    await linked.start();
    expect(card()).toContain(`Unranked: **1/8**, join in <#${UCH}>`);
  });

  it('the ranked sync keeps a ranked card from another channel (a lobby channel change), and never takes the unranked channel\'s', async () => {
    await startBoth();
    for (const id of RANKED) mm.join(id);
    await pass();
    for (const id of RANKED) mm.ready(id);
    for (const id of RANKED) mm.vote(id, 'dead_air');
    await pass();
    const matchId = (db.prepare("SELECT id FROM matches WHERE kind = 'pug'").get() as { id: number }).id;
    // The card was posted before the lobby channel changed.
    db.prepare("UPDATE discord_messages SET channel_id = 'old-lobby' WHERE kind = 'match' AND ref = ?").run(String(matchId));
    db.prepare("UPDATE matches SET state = 'completed', winner = 'a', team_a_score = 900, team_b_score = 700, ended_at = datetime('now') WHERE id = ?").run(matchId);
    await pass();
    expect(getMessage(db, 'match', String(matchId))?.state).toBe('removed');
    expect(t.live().filter((m) => m.payload.embeds[0]?.title?.includes('result'))).toHaveLength(1);
  });

  it('the unranked alert pings the unranked role in the unranked channel and leaves the ranked alert alone', async () => {
    const ROLE = '555000000000000002';
    setSetting(db, 'discord_unranked_role_id', ROLE);
    setSetting(db, 'discord_pug_role_id', '555000000000000001');
    await startBoth();
    for (const id of UNRANKED.slice(0, 6)) mm.join(id, 'unranked');
    await pass();
    const rows = (kind: string) => db.prepare('SELECT state, channel_id FROM discord_messages WHERE kind = ?').all(kind);
    expect(rows('alert_unranked')).toEqual([{ state: 'open', channel_id: UCH }]);
    expect(rows('alert')).toEqual([]);
    const alert = inChannel(UCH).find((m) => (m.payload.mentionRoleIds ?? []).length > 0)!;
    expect(alert.payload.mentionRoleIds).toEqual([ROLE]);
    expect(alert.payload.content).toContain('6/8** in the unranked queue');
    // The panel stays last in the unranked channel.
    expect(inChannel(UCH).at(-1)!.id).toBe(getMessage(db, 'panel', 'unranked')!.message_id);
    // And the unranked card offers its own toggle.
    const ids = t.byId(getMessage(db, 'panel', 'unranked')!.message_id)!.payload.components.flat()
      .map((b) => ('customId' in b ? b.customId : ''));
    expect(ids).toContain('q:notify:unranked');
  });

  it('an unranked pop does not mute the ranked alert, and its pop closes only the unranked alert', async () => {
    setSetting(db, 'discord_unranked_role_id', '555000000000000002');
    setSetting(db, 'discord_pug_role_id', '555000000000000001');
    await startBoth();
    for (const id of UNRANKED.slice(0, 6)) mm.join(id, 'unranked');
    await pass();
    for (const id of UNRANKED.slice(6)) mm.join(id, 'unranked');   // the unranked pop is running
    for (const id of RANKED.slice(0, 6)) mm.join(id);              // ranked reaches its threshold
    await pass();
    const state = (kind: string) => (db.prepare('SELECT state FROM discord_messages WHERE kind = ?').all(kind) as { state: string }[]).map((r) => r.state);
    expect(state('alert')).toEqual(['open']);
    for (const id of UNRANKED) mm.ready(id);
    for (const id of UNRANKED) mm.vote(id, 'dead_air');
    await pass();
    expect(state('alert_unranked')).toEqual(['popped']);
    expect(state('alert')).toEqual(['open']);
    const closed = t.byId((db.prepare("SELECT message_id FROM discord_messages WHERE kind = 'alert_unranked'").get() as { message_id: string }).message_id)!;
    expect(closed.payload.content).toMatch(/^\*\*Unranked queue popped: match started\.\*\*/);
  });

  it('switching unranked off removes the unranked card', async () => {
    setSetting(db, 'discord_unranked_role_id', '555000000000000002');
    await startBoth();
    for (const id of UNRANKED.slice(0, 6)) mm.join(id, 'unranked');
    await pass();
    const panel = getMessage(db, 'panel', 'unranked')!.message_id;
    setSetting(db, 'unranked_queue_enabled', '0');
    await pass();
    expect(t.byId(panel)!.deleted).toBe(true);
    expect(inChannel(UCH).filter((m) => m.payload.embeds[0]?.title === 'Unranked 4v4')).toEqual([]);
    const alert = db.prepare("SELECT state, message_id FROM discord_messages WHERE kind = 'alert_unranked'").get() as { state: string; message_id: string };
    expect(alert.state).toBe('off');
    expect(t.byId(alert.message_id)!.payload.content).toMatch(/Unranked/);
    // Back on, the card comes back.
    setSetting(db, 'unranked_queue_enabled', '1');
    await pass();
    expect(titles(UCH)).toContain('Unranked 4v4');
  });

  it('an unranked pop and match show the health-run line when the rule is hr2, as ranked does', async () => {
    setSetting(db, 'health_run_real_mode', 'all_pugs');
    await startBoth();
    for (const id of UNRANKED) mm.join(id, 'unranked');
    await pass();
    expect(text(inChannel(UCH)[0].payload)).toContain('health-run scoring');
    for (const id of UNRANKED) mm.ready(id);
    for (const id of UNRANKED) mm.vote(id, 'dead_air');
    await pass();
    expect(text(inChannel(UCH)[0].payload)).toContain('health-run scoring');
  });

  it('an unranked pop under the standard rule has no health-run line', async () => {
    await startBoth();
    for (const id of UNRANKED) mm.join(id, 'unranked');
    await pass();
    expect(text(inChannel(UCH)[0].payload)).not.toContain('health-run');
    for (const id of UNRANKED) mm.ready(id);
    for (const id of UNRANKED) mm.vote(id, 'dead_air');
    await pass();
    expect(text(inChannel(UCH)[0].payload)).not.toContain('health-run');
  });

  it('switching unranked off mid ready check still advances the pop to its match card', async () => {
    await startBoth();
    for (const id of UNRANKED) mm.join(id, 'unranked');
    await pass();
    const card = inChannel(UCH)[0].id;
    setSetting(db, 'unranked_queue_enabled', '0');
    await pass();
    expect(t.byId(getMessage(db, 'panel', 'unranked')!.message_id)!.deleted).toBe(true);
    for (const id of UNRANKED) mm.ready(id);
    await pass();
    expect(t.byId(card)!.payload.embeds[0].title).toMatch(/vote/i);
    for (const id of UNRANKED) mm.vote(id, 'dead_air');
    await pass();
    expect(t.byId(card)!.payload.embeds[0].title).toMatch(/^Riverside Unranked #/);
  });

  it('switching unranked off mid match still posts its live ping and result', async () => {
    await startBoth();
    const matchId = await unrankedMatch();
    setSetting(db, 'unranked_queue_enabled', '0');
    await pass();
    db.prepare("INSERT INTO servers (name, host, port, rcon_port, rcon_password, status) VALUES ('s','1.2.3.4',27015,27015,'x','live')").run();
    db.prepare("UPDATE matches SET state = 'live', server_id = 1, token = 'abcdef1234567890' WHERE id = ?").run(matchId);
    await pass();
    expect(inChannel(UCH).some((m) => (m.payload.content ?? '').includes(`Unranked #${matchId}: the server is ready.`))).toBe(true);
    db.prepare("UPDATE matches SET state = 'completed', winner = 'a', team_a_score = 900, team_b_score = 700, ended_at = datetime('now') WHERE id = ?").run(matchId);
    await pass();
    expect(t.live().filter((m) => m.payload.embeds[0]?.title?.startsWith(`Unranked #${matchId} result`))).toHaveLength(1);
    // The card and the ping went (the result stays, with no results
    // channel set); the queue card did not come back.
    expect(inChannel(UCH)).toHaveLength(1);
    expect(titles(UCH)).not.toContain('Unranked 4v4');
    // Nothing running: a later pass posts nothing.
    const sends = t.sends;
    await pass();
    expect(t.sends).toBe(sends);
  });

  it('a failed unranked pop names who missed it without SR, in the admin channel', async () => {
    setSetting(db, 'discord_admin_channel_id', ADMIN);
    // A placed season player, whose SR a ranked card would show.
    db.prepare('INSERT INTO player_ratings (player_id, season_id, mu, sigma) VALUES (?, ?, 30, 2)').run(UNRANKED[7], currentSeasonId(db));
    expect(playerSeasonState(db, currentSeasonId(db), UNRANKED[7])?.placed).toBe(true);
    await startBoth();
    for (const id of UNRANKED) mm.join(id, 'unranked');
    await pass();
    for (const id of UNRANKED.slice(0, 7)) mm.ready(id);
    sched.fireAll();
    await pass();
    const posted = t.live().filter((m) => m.channelId === ADMIN);
    expect(posted).toHaveLength(1);
    expect(posted[0].payload.embeds[0].description).toMatch(/^Not ready: <@915> \(n15\)\.\n/);
    expect(titles(CH)).toEqual(['Riverside PUG Queue']);
  });

  it('an unranked result names no forfeit or decided abandon, and lands as Unranked #N', async () => {
    setSetting(db, 'discord_results_channel_id', 'results');
    await startBoth();
    const matchId = await unrankedMatch();
    db.prepare("UPDATE matches SET state = 'completed', winner = 'a', forfeit_team = 'b', team_a_score = 900, team_b_score = 700, ended_at = datetime('now') WHERE id = ?").run(matchId);
    db.prepare("INSERT INTO match_abandons (match_id, player_id, team, decided, created_at) VALUES (?, ?, 'a', 'b', datetime('now'))").run(matchId, UNRANKED[0]);
    await pass();
    const results = t.live().filter((m) => m.channelId === 'results');
    expect(results).toHaveLength(1);
    const r = text(results[0].payload);
    expect(results[0].payload.embeds[0].title).toMatch(new RegExp(`^Unranked #${matchId} result: `));
    expect(r).not.toMatch(/forfeit|abandon|decided/i);
    expect(r).toContain('Team A wins');
    // The ranked instance never posts an unranked result, so exactly one.
    await pass();
    expect(t.live().filter((m) => m.channelId === 'results')).toHaveLength(1);
  });

  it('a live unranked match pings its roster in the unranked channel, as Unranked #N', async () => {
    await startBoth();
    const matchId = await unrankedMatch();
    db.prepare("INSERT INTO servers (name, host, port, rcon_port, rcon_password, status) VALUES ('s','1.2.3.4',27015,27015,'x','live')").run();
    db.prepare("UPDATE matches SET state = 'live', server_id = 1, token = 'abcdef1234567890' WHERE id = ?").run(matchId);
    await pass();
    const pings = t.live().filter((m) => (m.payload.content ?? '').includes('server is ready'));
    expect(pings.map((m) => m.channelId)).toEqual([UCH]);
    expect(pings[0].payload.content).toContain(`Unranked #${matchId}: the server is ready.`);
  });
});
