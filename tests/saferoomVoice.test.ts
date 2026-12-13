import { describe, it, expect, beforeEach } from 'vitest';
import { openDb, type DB } from '../src/db.js';
import { setSetting } from '../src/settings.js';
import type { VoiceOps } from '../src/discord/transport.js';
import { startNight, addGame, endGame, closeNight, getGame, openGames, type NightRow } from '../src/saferoom/store.js';
import { SaferoomVoice } from '../src/saferoom/voice.js';

/** A small fake of the VoiceOps members SaferoomVoice uses. */
class FakeVoice {
  next = 1;
  channels = new Map<string, { name: string; parent: string | null; members: Set<string> }>();
  log: string[] = [];
  failCreate = false;
  failDelete = new Set<string>();
  /** The view roles each create call was given, by channel name. */
  roles = new Map<string, string[] | undefined>();
  ops = {
    createOpenCategory: async (name: string, first: string, viewRoleIds?: string[]) => {
      this.roles.set(name, viewRoleIds);
      this.roles.set(first, viewRoleIds);
      if (this.failCreate) throw new Error('missing permissions');
      const categoryId = `c${this.next++}`;
      this.channels.set(categoryId, { name, parent: null, members: new Set() });
      const channelId = `c${this.next++}`;
      this.channels.set(channelId, { name: first, parent: categoryId, members: new Set() });
      this.log.push(`create ${name}`, `create ${first}`);
      return { categoryId, channelId };
    },
    createOpenVoice: async (categoryId: string, name: string, viewRoleIds?: string[]) => {
      this.roles.set(name, viewRoleIds);
      if (this.failCreate) throw new Error('missing permissions');
      const id = `c${this.next++}`;
      this.channels.set(id, { name, parent: categoryId, members: new Set() });
      this.log.push(`create ${name}`);
      return id;
    },
    channelMemberIds: async (id: string) => {
      const ch = this.channels.get(id);
      return ch ? [...ch.members] : null;
    },
    move: async (userId: string, channelId: string) => {
      for (const ch of this.channels.values()) ch.members.delete(userId);
      this.channels.get(channelId)?.members.add(userId);
      this.log.push(`move ${userId} ${channelId}`);
    },
    deleteChannel: async (id: string) => {
      if (this.failDelete.has(id)) throw new Error('discord down');
      this.channels.delete(id);
      this.log.push(`delete ${id}`);
    },
  } as unknown as VoiceOps;
}

let db: DB;
let fv: FakeVoice;
let connected: boolean;
let sv: SaferoomVoice;
let night: NightRow;

const nightRow = (id: number) => db.prepare('SELECT * FROM saferoom_nights WHERE id = ?').get(id) as NightRow;

beforeEach(() => {
  db = openDb(':memory:');
  fv = new FakeVoice();
  connected = true;
  sv = new SaferoomVoice({ db, voice: () => (connected ? fv.ops : null) });
  night = startNight(db, 'admin', 1);
});

describe('SaferoomVoice.ensureNight / ensureGame', () => {
  it('saferoom_voice_role_ids limits every channel to those roles', async () => {
    setSetting(db, 'saferoom_voice_role_ids', '1579710068809793606, 1579951408378286110, 1539967662388551791');
    const game = addGame(db, night.id);
    await sv.ensureGame(game.id);
    const want = ['1579710068809793606', '1579951408378286110', '1539967662388551791'];
    const names = ['Saferoom Night', 'Meetup', `Game ${game.number} · A`, `Game ${game.number} · B`];
    for (const name of names) expect(fv.roles.get(name)).toEqual(want);
  });

  it('no saferoom_voice_role_ids: the channels stay open to everyone', async () => {
    const game = addGame(db, night.id);
    await sv.ensureGame(game.id);
    const names = ['Saferoom Night', 'Meetup', `Game ${game.number} · A`, `Game ${game.number} · B`];
    for (const name of names) expect(fv.roles.get(name)).toEqual([]);
  });

  it('makes the Saferoom Night category with Meetup once, ids on the row', async () => {
    await sv.ensureNight(night.id);
    await sv.ensureNight(night.id);
    const r = nightRow(night.id);
    expect(fv.channels.get(r.voice_category_id!)!.name).toBe('Saferoom Night');
    expect(fv.channels.get(r.voice_meetup_id!)!.name).toBe('Meetup');
    expect(fv.log.filter((l) => l.startsWith('create'))).toEqual(['create Saferoom Night', 'create Meetup']);
  });

  it('a game gets Game <n> · A and · B under the category, once', async () => {
    const g = openGames(db, night.id)[0];
    await sv.ensureGame(g.id);
    await sv.ensureGame(g.id);
    const row = getGame(db, g.id)!;
    const cat = nightRow(night.id).voice_category_id!;
    expect(fv.channels.get(row.voice_a_id!)).toMatchObject({ name: 'Game 1 · A', parent: cat });
    expect(fv.channels.get(row.voice_b_id!)).toMatchObject({ name: 'Game 1 · B', parent: cat });
    expect(fv.log.filter((l) => l.startsWith('create'))).toHaveLength(4);
    const g2 = addGame(db, night.id);
    await sv.ensureGame(g2.id);
    expect(fv.channels.get(getGame(db, g2.id)!.voice_a_id!)!.name).toBe('Game 2 · A');
  });

  it('two ensures at once still create one set', async () => {
    const g = openGames(db, night.id)[0];
    await Promise.all([sv.ensureGame(g.id), sv.ensureGame(g.id), sv.ensureNight(night.id)]);
    expect(fv.log.filter((l) => l.startsWith('create'))).toHaveLength(4);
  });

  it('no bot connected: no throw, nothing written', async () => {
    connected = false;
    const g = openGames(db, night.id)[0];
    await expect(sv.ensureNight(night.id)).resolves.toBeUndefined();
    await expect(sv.ensureGame(g.id)).resolves.toBeUndefined();
    expect(nightRow(night.id).voice_category_id).toBeNull();
    expect(getGame(db, g.id)!.voice_a_id).toBeNull();
  });

  it('a create failure leaves no id and does not throw', async () => {
    fv.failCreate = true;
    const g = openGames(db, night.id)[0];
    await expect(sv.ensureGame(g.id)).resolves.toBeUndefined();
    expect(nightRow(night.id).voice_category_id).toBeNull();
    expect(getGame(db, g.id)!.voice_a_id).toBeNull();
    // Later, with Discord working, it is made.
    fv.failCreate = false;
    await sv.ensureGame(g.id);
    expect(getGame(db, g.id)!.voice_b_id).not.toBeNull();
  });

  it('B failing keeps A written; the next ensure only makes B', async () => {
    const g = openGames(db, night.id)[0];
    await sv.ensureNight(night.id);
    const real = fv.ops.createOpenVoice!;
    let calls = 0;
    (fv.ops as { createOpenVoice: VoiceOps['createOpenVoice'] }).createOpenVoice = async (c, n) => {
      if (++calls === 2) throw new Error('rate limited');
      return real(c, n);
    };
    await sv.ensureGame(g.id);
    expect(getGame(db, g.id)!.voice_a_id).not.toBeNull();
    expect(getGame(db, g.id)!.voice_b_id).toBeNull();
    await sv.ensureGame(g.id);
    expect(getGame(db, g.id)!.voice_b_id).not.toBeNull();
    expect(fv.log.filter((l) => l === 'create Game 1 · A')).toHaveLength(1);
  });

  it('an older VoiceOps without the open-channel members: no throw, nothing written', async () => {
    const bare = { ...fv.ops, createOpenCategory: undefined, createOpenVoice: undefined } as VoiceOps;
    const s = new SaferoomVoice({ db, voice: () => bare });
    await expect(s.ensureGame(openGames(db, night.id)[0].id)).resolves.toBeUndefined();
    expect(nightRow(night.id).voice_category_id).toBeNull();
  });

  it('an ended game or night gets no channels', async () => {
    const g = openGames(db, night.id)[0];
    endGame(db, g.id, 'staff');
    await sv.ensureGame(g.id);
    expect(getGame(db, g.id)!.voice_a_id).toBeNull();
    closeNight(db, night.id, 'staff');
    await sv.ensureNight(night.id);
    expect(fv.channels.size).toBe(0);
  });
});

describe('SaferoomVoice.closeGame', () => {
  it('moves everyone in A and B to Meetup, then deletes both and clears the ids', async () => {
    const g = openGames(db, night.id)[0];
    await sv.ensureGame(g.id);
    const row = getGame(db, g.id)!;
    const meetup = nightRow(night.id).voice_meetup_id!;
    fv.channels.get(row.voice_a_id!)!.members.add('u1');
    fv.channels.get(row.voice_b_id!)!.members.add('u2');
    fv.log = [];
    await sv.closeGame(g.id);
    expect(fv.log).toEqual([
      `move u1 ${meetup}`, `move u2 ${meetup}`, `delete ${row.voice_a_id}`, `delete ${row.voice_b_id}`,
    ]);
    expect(fv.channels.get(meetup)!.members).toEqual(new Set(['u1', 'u2']));
    const after = getGame(db, g.id)!;
    expect(after.voice_a_id).toBeNull();
    expect(after.voice_b_id).toBeNull();
  });

  it('a failed delete keeps that id; retryLeftovers deletes it once the game has ended', async () => {
    const g = openGames(db, night.id)[0];
    await sv.ensureGame(g.id);
    const row = getGame(db, g.id)!;
    fv.failDelete.add(row.voice_b_id!);
    await expect(sv.closeGame(g.id)).resolves.toBeUndefined();
    expect(getGame(db, g.id)!.voice_a_id).toBeNull();
    expect(getGame(db, g.id)!.voice_b_id).toBe(row.voice_b_id);
    endGame(db, g.id, 'staff');
    fv.failDelete.clear();
    await sv.retryLeftovers();
    expect(getGame(db, g.id)!.voice_b_id).toBeNull();
    expect(fv.channels.has(row.voice_b_id!)).toBe(false);
  });

  it('no bot: no throw, ids kept for later', async () => {
    const g = openGames(db, night.id)[0];
    await sv.ensureGame(g.id);
    connected = false;
    await expect(sv.closeGame(g.id)).resolves.toBeUndefined();
    expect(getGame(db, g.id)!.voice_a_id).not.toBeNull();
  });
});

describe('SaferoomVoice.closeNight', () => {
  it('moves everyone to the lobby, deletes the games, Meetup and the category', async () => {
    setSetting(db, 'discord_lobby_channel_id', 'lobby');
    fv.channels.set('lobby', { name: 'Lobby', parent: null, members: new Set() });
    const g = openGames(db, night.id)[0];
    await sv.ensureGame(g.id);
    const row = getGame(db, g.id)!;
    const n = nightRow(night.id);
    fv.channels.get(row.voice_a_id!)!.members.add('u1');
    fv.channels.get(n.voice_meetup_id!)!.members.add('u2');
    closeNight(db, night.id, 'staff');
    await sv.closeNight(night.id);
    expect(fv.channels.get('lobby')!.members).toEqual(new Set(['u1', 'u2']));
    expect([...fv.channels.keys()]).toEqual(['lobby']);
    // The category goes last.
    expect(fv.log.at(-1)).toBe(`delete ${n.voice_category_id}`);
    const after = nightRow(night.id);
    expect(after.voice_category_id).toBeNull();
    expect(after.voice_meetup_id).toBeNull();
    expect(getGame(db, g.id)!.voice_a_id).toBeNull();
  });

  it('no lobby set: nobody is moved, everything is still deleted', async () => {
    const g = openGames(db, night.id)[0];
    await sv.ensureGame(g.id);
    fv.channels.get(nightRow(night.id).voice_meetup_id!)!.members.add('u2');
    await sv.closeNight(night.id);
    expect(fv.log.some((l) => l.startsWith('move'))).toBe(false);
    expect(fv.channels.size).toBe(0);
  });

  it('a child that will not delete keeps the category; retryLeftovers finishes after the night ended', async () => {
    const g = openGames(db, night.id)[0];
    await sv.ensureGame(g.id);
    const n = nightRow(night.id);
    fv.failDelete.add(n.voice_meetup_id!);
    await expect(sv.closeNight(night.id)).resolves.toBeUndefined();
    expect(fv.channels.has(n.voice_category_id!)).toBe(true);
    expect(nightRow(night.id).voice_category_id).toBe(n.voice_category_id);
    expect(getGame(db, g.id)!.voice_a_id).toBeNull();
    // Still open: retry leaves an open night alone.
    fv.failDelete.clear();
    await sv.retryLeftovers();
    expect(fv.channels.has(n.voice_category_id!)).toBe(true);
    closeNight(db, night.id, 'staff');
    await sv.retryLeftovers();
    expect(fv.channels.size).toBe(0);
    expect(nightRow(night.id).voice_category_id).toBeNull();
  });
});

describe('SaferoomVoice.available', () => {
  it('is true with a connected transport that has the open channel calls, false otherwise', () => {
    connected = true;
    expect(sv.available()).toBe(true);
    connected = false;
    expect(sv.available()).toBe(false);
    const bare = { ...fv.ops, createOpenCategory: undefined, createOpenVoice: undefined } as VoiceOps;
    expect(new SaferoomVoice({ db, voice: () => bare }).available()).toBe(false);
  });
});
