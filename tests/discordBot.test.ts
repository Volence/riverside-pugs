import { describe, it, expect } from 'vitest';
import { openDb } from '../src/db.js';
import { loadConfig } from '../src/config.js';
import { Matchmaker } from '../src/matchmaker.js';
import { Hub } from '../src/ws.js';
import { upsertPlayer, activatePlayer, linkDiscord } from '../src/players.js';
import { startBot, botEnabled } from '../src/discord/index.js';
import { FakeTransport } from './fakes/fakeTransport.js';

const ENV = {
  PUBLIC_URL: 'https://pug.test',
  DISCORD_CLIENT_ID: 'c', DISCORD_CLIENT_SECRET: 's', DISCORD_BOT_TOKEN: 't', DISCORD_GUILD_ID: 'g',
  DISCORD_LOBBY_CHANNEL_ID: 'queue',
};

function setup(env: Record<string, string>) {
  const db = openDb(':memory:');
  const hub = new Hub();
  const matchmaker = new Matchmaker(db, {
    broadcast: (e) => hub.broadcast(e), orchestrator: { setupMatch: async () => {}, finishMatch: async () => {} },
  });
  const t = new FakeTransport();
  return { db, hub, matchmaker, t, config: loadConfig(env) };
}

describe('startBot', () => {
  it('is off without a lobby channel, and in dev mode', async () => {
    const { config } = setup({ ...ENV, DISCORD_LOBBY_CHANNEL_ID: '' });
    expect(botEnabled(config)).toBe(false);
    expect(botEnabled(loadConfig({ ...ENV, DEV_MODE: '1' }))).toBe(false);
    const s = setup({});
    let connected = false;
    const bot = await startBot({ ...s, connect: async () => { connected = true; return s.t; } });
    expect(bot).toBeNull();
    expect(connected).toBe(false);
  });

  it('posts the panel and routes a button press to the queue', async () => {
    const s = setup(ENV);
    upsertPlayer(s.db, { steamid: '76561198000000001', name: 'alice', avatar: null }, []);
    activatePlayer(s.db, '76561198000000001');
    linkDiscord(s.db, '76561198000000001', '901', 'alice');
    const bot = await startBot({ ...s, connect: async () => s.t });
    expect(bot).not.toBeNull();
    expect(s.t.live()).toHaveLength(1);
    const reply = await s.t.handler!({ kind: 'button', customId: 'q:join', userId: '901', userName: 'alice', presserTimedOutUntil: null });
    expect(reply.ephemeral).toBe(true);
    expect(s.matchmaker.publicQueue().count).toBe(1);
    await bot!.stop();
  });

  it('registers slash commands and routes them', async () => {
    const s = setup(ENV);
    const bot = await startBot({
      ...s, connect: async () => s.t,
      commands: {
        defs: [{ name: 'queue', description: 'q' }],
        handle: async (i) => ({ ephemeral: true, payload: { content: `cmd ${i.name}`, embeds: [], components: [] } }),
      },
    });
    expect(s.t.commands.map((c) => c.name)).toEqual(['queue']);
    const r = await s.t.handler!({ kind: 'command', name: 'queue', userId: '1', userName: 'x', options: {}, picked: {}, presserTimedOutUntil: null });
    expect(r.payload.content).toBe('cmd queue');
    await bot!.stop();
  });

  it('routes /alerts to the alert role toggle, with the transport\'s role access', async () => {
    const s = setup(ENV);
    const { setSetting } = await import('../src/settings.js');
    const { COMMAND_DEFS } = await import('../src/discord/commands.js');
    setSetting(s.db, 'discord_pug_role_id', '555000000000000001');
    let handled = false;
    const bot = await startBot({
      ...s, connect: async () => s.t,
      commands: {
        defs: COMMAND_DEFS,
        handle: async () => { handled = true; return { ephemeral: true, payload: { content: 'other', embeds: [], components: [] } }; },
      },
    });
    expect(s.t.commands.map((c) => c.name)).toContain('alerts');
    const run = (turn?: string) => s.t.handler!({
      kind: 'command', name: 'alerts', userId: '901', userName: 'x', options: turn ? { turn } : {}, picked: {}, presserTimedOutUntil: null,
    });
    expect((await run('on')).payload.content).toMatch(/alerts are now ON: you will be pinged whenever/i);
    expect(s.t.rolesOf.get('901')?.has('555000000000000001')).toBe(true);
    expect((await run()).payload.content).toMatch(/alerts are now OFF/i);
    expect(s.t.rolesOf.get('901')?.has('555000000000000001')).toBe(false);
    expect(handled).toBe(false);
    await bot!.stop();
  });
});

describe('startBot extras', () => {
  it('loads the member list and routes prefixed buttons', async () => {
    const { GuildMembership } = await import('../src/discord/membership.js');
    const s = setup(ENV);
    s.t.guildMembers = ['1', '2'];
    const membership = new GuildMembership();
    let connected = false;
    const bot = await startBot({
      ...s, connect: async () => s.t, membership,
      onConnected: () => { connected = true; },
      extraButtons: { 'r:': async () => ({ ephemeral: true, payload: { content: 'report button', embeds: [], components: [] } }) },
    });
    expect(connected).toBe(true);
    expect(membership.isMember('2')).toBe(true);
    const r = await s.t.handler!({ kind: 'button', customId: 'r:1:resolve', userId: '1', userName: 'x', presserTimedOutUntil: null });
    expect(r.payload.content).toBe('report button');
    await bot!.stop();
    expect(membership.isMember('2')).toBeNull();
  });

  it('loads voice states, follows updates, and forgets them on stop', async () => {
    const { VoicePresence } = await import('../src/discord/voicePresence.js');
    const s = setup(ENV);
    s.t.voiceOf.set('1', 'chan-a');
    const presence = new VoicePresence();
    const left: string[] = [];
    presence.onLeave((id) => left.push(id));
    const bot = await startBot({ ...s, connect: async () => s.t, presence });
    expect(presence.inVoice('1')).toBe(true);
    expect(presence.inVoice('2')).toBe(false);
    s.t.voiceHandlers!.update('2', 'chan-a');
    expect(presence.inVoice('2')).toBe(true);
    s.t.voiceHandlers!.update('1', null);
    expect(presence.inVoice('1')).toBe(false);
    expect(left).toEqual(['1']);
    await bot!.stop();
    expect(presence.inVoice('2')).toBeNull();
  });

  it('routes a modal submit by prefix and tells the transport which buttons open a modal', async () => {
    const s = setup(ENV);
    const bot = await startBot({
      ...s, connect: async () => s.t,
      opensModal: (customId) => customId.endsWith(':close'),
      extraModals: { 't:': async (i) => ({ ephemeral: true, payload: { content: `closed with ${i.fields.outcome}`, embeds: [], components: [] } }) },
    });
    expect(s.t.opensModal?.('t:1:close')).toBe(true);
    expect(s.t.opensModal?.('t:1:claim')).toBe(false);
    const r = await s.t.handler!({ kind: 'modal', customId: 't:1:close', userId: '1', userName: 'x', fields: { outcome: 'warned' }, picked: {}, presserTimedOutUntil: null });
    expect(r.payload.content).toBe('closed with warned');
    const stray = await s.t.handler!({ kind: 'modal', customId: 'zz:1', userId: '1', userName: 'x', fields: {}, picked: {}, presserTimedOutUntil: null });
    expect(stray.ephemeral).toBe(true);
    await bot!.stop();
  });

  it('registers message commands beside the slash commands and routes them by name', async () => {
    const s = setup(ENV);
    const bot = await startBot({
      ...s, connect: async () => s.t,
      messageCommands: { 'Remove from ticket': async (i) => ({ ephemeral: true, payload: { content: `removed ${i.messageId} in ${i.channelId}`, embeds: [], components: [] } }) },
    });
    expect(s.t.messageCommands).toEqual([{ name: 'Remove from ticket' }]);
    const r = await s.t.handler!({ kind: 'message_command', name: 'Remove from ticket', userId: '1', userName: 'x', channelId: 'th1', messageId: 'm9' });
    expect(r.payload.content).toBe('removed m9 in th1');
    const stray = await s.t.handler!({ kind: 'message_command', name: 'Something else', userId: '1', userName: 'x', channelId: 'th1', messageId: 'm9' });
    expect(stray.ephemeral).toBe(true);
    await bot!.stop();
  });
});

describe('startBot: the Unranked channel', () => {
  const UCH = '200000000000000001';
  const LOBBY = '100000000000000001';

  it('starts the unranked sync in its own channel when the setting is a Discord id', async () => {
    const s = setup(ENV);
    const { setSetting } = await import('../src/settings.js');
    setSetting(s.db, 'unranked_queue_enabled', '1');
    setSetting(s.db, 'discord_unranked_channel_id', UCH);
    const bot = await startBot({ ...s, connect: async () => s.t });
    expect(bot!.unrankedSync).not.toBeNull();
    expect(s.t.live().filter((m) => m.channelId === UCH).map((m) => m.payload.embeds[0]?.title)).toEqual(['Unranked 4v4']);
    expect(s.t.live().filter((m) => m.channelId === 'queue')).toHaveLength(1);
    // The ranked card links to where the unranked card really is.
    expect(JSON.stringify(s.t.live().find((m) => m.channelId === 'queue')!.payload)).toContain(`join in <#${UCH}>`);
    await bot!.stop();
  });

  it('never starts it without a valid channel id distinct from the lobby channel, and logs why', async () => {
    const { setSetting } = await import('../src/settings.js');
    const { vi } = await import('vitest');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      for (const [lobby, unranked] of [['queue', ''], ['queue', 'unranked-queue'], [LOBBY, LOBBY]]) {
        const s = setup({ ...ENV, DISCORD_LOBBY_CHANNEL_ID: lobby });
        setSetting(s.db, 'unranked_queue_enabled', '1');
        setSetting(s.db, 'discord_unranked_channel_id', unranked);
        const bot = await startBot({ ...s, connect: async () => s.t });
        expect(bot!.unrankedSync).toBeNull();
        // Only the ranked card went up, in the lobby channel.
        expect(s.t.live().map((m) => m.channelId)).toEqual([lobby]);
        await bot!.stop();
      }
      const why = log.mock.calls.map((c) => String(c[0])).filter((x) => x.includes('unranked'));
      expect(why).toHaveLength(3);
    } finally {
      log.mockRestore();
    }
  });

  it('a guard DM pass that throws is logged, never an unhandled rejection', async () => {
    const s = setup(ENV);
    const { setSetting } = await import('../src/settings.js');
    const { vi } = await import('vitest');
    setSetting(s.db, 'unranked_queue_enabled', '1');
    const ids = Array.from({ length: 6 }, (_, i) => `7656119800000040${i}`);
    ids.forEach((id, i) => {
      upsertPlayer(s.db, { steamid: id, name: `p${i}`, avatar: null }, []);
      activatePlayer(s.db, id);
      linkDiscord(s.db, id, `81${i}`, `p${i}`);
    });
    const bot = await startBot({ ...s, connect: async () => s.t });
    await s.t.handler!({ kind: 'button', customId: 'q:join:unranked', userId: '810', userName: 'p0', presserTimedOutUntil: null });
    // The DM pass's own read fails (a locked database, say).
    const prepare = s.db.prepare.bind(s.db);
    const spy = vi.spyOn(s.db, 'prepare').mockImplementation(((sql: string) => {
      if (sql.startsWith('SELECT discord_id FROM players')) throw new Error('database is locked');
      return prepare(sql);
    }) as typeof s.db.prepare);
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      for (const id of ids) s.matchmaker.join(id);   // ranked 6: the guard
      await new Promise((r) => setTimeout(r, 0));
      expect(err.mock.calls.map((c) => String(c[0]))).toContain('[discord] the ranked guard DMs failed:');
    } finally {
      spy.mockRestore();
      err.mockRestore();
    }
    await bot!.stop();
  });

  it('DMs a Discord joiner the ranked guard takes out of unranked', async () => {
    const s = setup(ENV);
    const { setSetting } = await import('../src/settings.js');
    setSetting(s.db, 'unranked_queue_enabled', '1');
    const ids = Array.from({ length: 6 }, (_, i) => `7656119800000030${i}`);
    ids.forEach((id, i) => {
      upsertPlayer(s.db, { steamid: id, name: `p${i}`, avatar: null }, []);
      activatePlayer(s.db, id);
      linkDiscord(s.db, id, `80${i}`, `p${i}`);
    });
    const bot = await startBot({ ...s, connect: async () => s.t });
    await s.t.handler!({ kind: 'button', customId: 'q:join:unranked', userId: '800', userName: 'p0', presserTimedOutUntil: null });
    for (const id of ids) s.matchmaker.join(id);   // ranked 6: the guard
    await new Promise((r) => setTimeout(r, 0));
    expect(s.t.dms.map((d) => d.userId)).toEqual(['800']);
    expect(s.t.dms[0].payload.content).toContain('the ranked queue is at 6/8');
    await bot!.stop();
  });
});
