import { describe, it, expect } from 'vitest';
import {
  renderPanel, renderLobby, renderLobbyFailed, renderMatch, renderResult, renderCancelled, playerLabel,
  renderEndorsePicker, renderEndorseKinds, escapeName, renderMatchAborted, renderQueueAlert, renderQueueAlertClosed,
} from '../src/discord/presenter.js';
import type { MessagePayload } from '../src/discord/transport.js';
import type { EndorseKind } from '../src/endorsements.js';

const URL_ = 'https://pug.test';
const text = (p: MessagePayload) => JSON.stringify(p);
const buttons = (p: MessagePayload) => p.components.flat();
const alice = { name: 'alice', discordId: '111', sr: 1200 };
const bob = { name: 'b*o_b', discordId: null, sr: null };

describe('playerLabel', () => {
  it('mentions linked players, escapes markdown in plain names, appends SR', () => {
    expect(playerLabel(alice)).toBe('<@111> (1200)');
    expect(playerLabel(bob)).toBe('b\\*o\\_b');
  });

  it('mentions alone when the discord name is the same as the steam name', () => {
    expect(playerLabel({ ...alice, discordName: 'Alice' })).toBe('<@111> (1200)');
  });

  it('adds the steam name beside the mention when the discord name reads differently', () => {
    expect(playerLabel({ ...alice, discordName: 'br1' })).toBe('<@111> (alice) (1200)');
  });

  it('eight players with long, differing names still fit an embed field (1024 chars)', () => {
    const roster = Array.from({ length: 8 }, (_, i) => ({
      name: 'x'.repeat(32), discordId: String(1000 + i), discordName: 'y'.repeat(32), sr: 1234,
    }));
    const field = roster.map((p) => playerLabel(p)).join('\n');
    expect(field.length).toBeLessThanOrEqual(1024);
  });
});

describe('escapeName', () => {
  it('neutralises brackets so a name can never open a markdown link', () => {
    const out = escapeName('[x](http://evil.example)');
    for (const m of out.matchAll(/[[\]]/g)) {
      expect(out[m.index! - 1]).toBe('\\');
    }
  });

  it('still escapes markdown emphasis as before', () => {
    expect(escapeName('b*o_b')).toBe('b\\*o\\_b');
  });
});

describe('renderPanel', () => {
  it('shows the count, the players and the queue buttons', () => {
    const p = renderPanel({ publicUrl: URL_, size: 8, players: [alice, bob], phase: null });
    expect(p.embeds[0].title).toContain('Queue');
    expect(text(p)).toContain('2/8');
    expect(text(p)).toContain('<@111> (1200)');
    const b = buttons(p);
    expect(b.find((x) => x.kind === 'button' && x.customId === 'q:join')).toBeTruthy();
    expect(b.find((x) => x.kind === 'button' && x.customId === 'q:leave')).toBeTruthy();
    expect(b.find((x) => x.kind === 'link' && x.url === `${URL_}/`)).toBeTruthy();
    expect(b.find((x) => x.kind === 'link' && x.url === `${URL_}/leaderboard`)).toBeTruthy();
    // Nobody is pinged by the panel.
    expect(p.mentionUserIds ?? []).toEqual([]);
  });

  it('says the queue is empty rather than listing nothing', () => {
    expect(text(renderPanel({ publicUrl: URL_, size: 8, players: [], phase: null }))).toContain('empty');
  });

  const players = (n: number) => Array.from({ length: n }, (_, i) => ({
    name: `p${i}`, discordId: null, sr: null,
  }));

  const hasSide = (p: ReturnType<typeof renderPanel>) => p.components.flat().some((b) => b.kind === 'button' && b.customId === 'q:side');

  it('offers Side games only at 4+ queued', () => {
    const few = renderPanel({ publicUrl: URL_, size: 8, players: players(3), phase: null, sideGame: null, sideGamesEnabled: true });
    expect(hasSide(few)).toBe(false);
  });

  it('shows a running side game on the queue card', () => {
    const p = renderPanel({ publicUrl: URL_, size: 8, players: players(5), phase: null, sideGamesEnabled: true, sideGame: { phase: 'running', size: 2, players: 5 } });
    expect(p.embeds[0].description).toContain('Side game: 2v2, 5 in the game (opt in with Side games).');
    expect(hasSide(p)).toBe(true);
  });

  it('says a paused side game is paused', () => {
    const closing = renderPanel({ publicUrl: URL_, size: 8, players: players(3), phase: null, sideGamesEnabled: true, sideGame: { phase: 'closing', size: null, players: 3 } });
    expect(closing.embeds[0].description).toContain('Side game: paused, waiting for more players (opt in with Side games).');
    const popped = renderPanel({ publicUrl: URL_, size: 8, players: players(0), phase: 'ready_check', sideGamesEnabled: true, sideGame: { phase: 'popped', size: null, players: 4 } });
    expect(popped.embeds[0].description).toContain('Side game: paused, the queue popped.');
  });

  it('offers Side games at 4+ queued even without a running game', () => {
    const p = renderPanel({ publicUrl: URL_, size: 8, players: players(4), phase: null, sideGame: null, sideGamesEnabled: true });
    expect(hasSide(p)).toBe(true);
  });

  it('with side games off the card is exactly the plain queue card', () => {
    const off = renderPanel({ publicUrl: URL_, size: 8, players: players(6), phase: null, sideGamesEnabled: false, sideGame: { phase: 'running', size: 3, players: 6 } });
    expect(hasSide(off)).toBe(false);
    expect(off).toEqual(renderPanel({ publicUrl: URL_, size: 8, players: players(6), phase: null }));
  });

  it('keeps the two link buttons on their own row', () => {
    const p = renderPanel({ publicUrl: URL_, size: 8, players: [alice, bob], phase: null });
    expect(p.components).toHaveLength(2);
    const links = p.components[1];
    expect(links.every((b) => b.kind === 'link')).toBe(true);
    expect(links).toHaveLength(2);
  });
});

describe('renderLobby', () => {
  const players = [{ ...alice, ready: true }, { ...bob, ready: false }];

  it('ready check: deadline, ticks, a Ready button, pings linked players', () => {
    const p = renderLobby({
      lobbyId: 'lob_1', phase: 'ready_check', deadlineMs: 1_800_000_000_000, players, options: [],
    });
    expect(text(p)).toContain('<t:1800000000:R>');
    expect(text(p)).toContain('✅');
    expect(text(p)).toContain('⬜');
    expect(buttons(p)).toContainEqual(expect.objectContaining({ customId: 'l:lob_1:ready' }));
    expect(p.content).toContain('<@111>');
    expect(p.mentionUserIds).toEqual(['111']);
  });

  it('ready check with voice required: marks who is not in voice and says so in the footer', () => {
    const p = renderLobby({
      lobbyId: 'lob_1', phase: 'ready_check', deadlineMs: 1_800_000_000_000, options: [],
      voiceRequired: true,
      players: [{ ...alice, ready: true, blocked: false }, { ...bob, ready: false, blocked: true }],
    });
    const desc = p.embeds[0].description!;
    expect(desc).toContain('✅ <@111> (1200)');
    expect(desc).toContain('⬜ 🔇 b\\*o\\_b');
    expect(p.embeds[0].footer).toMatch(/voice channel/i);
  });

  it('ready check without voice required: no markers, the old footer', () => {
    const p = renderLobby({
      lobbyId: 'lob_1', phase: 'ready_check', deadlineMs: 1_800_000_000_000, options: [], players,
    });
    expect(text(p)).not.toContain('🔇');
    expect(p.embeds[0].footer).not.toMatch(/voice/i);
  });

  it('map vote: one button per campaign with counts', () => {
    const p = renderLobby({
      lobbyId: 'lob_1', phase: 'map_vote', deadlineMs: 1_800_000_000_000, players,
      options: [{ campaign: 'dead_air', name: 'Dead Air', votes: 3 }, { campaign: 'no_mercy', name: 'No Mercy', votes: 0 }],
    });
    const b = buttons(p);
    expect(b).toContainEqual(expect.objectContaining({ customId: 'l:lob_1:vote:dead_air', label: 'Dead Air (3)' }));
    expect(b).toContainEqual(expect.objectContaining({ customId: 'l:lob_1:vote:no_mercy', label: 'No Mercy (0)' }));
    expect(b.find((x) => x.kind === 'button' && x.customId.endsWith(':ready'))).toBeUndefined();
  });
});

describe('renderLobby: health-run line', () => {
  const players = [{ ...alice, ready: true }, { ...bob, ready: false }];
  it('ready check and vote say so with a /scoring link when the pop is health-run; not otherwise', () => {
    for (const phase of ['ready_check', 'map_vote'] as const) {
      const base = { lobbyId: 'lob_1', phase, deadlineMs: 1_800_000_000_000, players, options: [{ campaign: 'dead_air', name: 'Dead Air', votes: 0 }], publicUrl: URL_ };
      const p = renderLobby({ ...base, healthRun: true });
      expect(text(p)).toContain('health-run scoring');
      expect(text(p)).toContain(`(${URL_}/scoring)`);
      expect(text(renderLobby(base))).not.toContain('health-run');
    }
  });
});

describe('renderLobbyFailed', () => {
  it('names who did not ready and removes the buttons', () => {
    const p = renderLobbyFailed({ ready: [alice], notReady: [bob] });
    expect(text(p)).toContain('b\\\\*o\\\\_b');
    expect(p.components).toEqual([]);
  });
});

describe('renderMatch', () => {
  const base = {
    matchId: 42, campaignName: 'Dead Air', publicUrl: URL_,
    teamA: [alice], teamB: [bob], voice: null, unlinked: ['b*o_b'],
  };

  it('live: both teams, connect, and the Live page instead of the match page', () => {
    const p = renderMatch({ ...base, state: 'live' });
    expect(text(p)).toContain('Dead Air');
    expect(text(p)).toContain('<@111> (1200)');
    const b = buttons(p);
    expect(b).toContainEqual(expect.objectContaining({ customId: 'm:42:connect' }));
    expect(b).toContainEqual(expect.objectContaining({ url: `${URL_}/live#match-42`, label: 'Watch live' }));
    expect(b.find((x) => x.kind === 'link' && x.url.endsWith('/match/42'))).toBeUndefined();
    expect(p.embeds[0].url).toBe(`${URL_}/live#match-42`);
  });

  it('finished and aborted cards link the match page again', () => {
    for (const state of ['finished', 'aborted', 'waiting', 'configuring'] as const) {
      const p = renderMatch({ ...base, state });
      expect(buttons(p)).toContainEqual(expect.objectContaining({ url: `${URL_}/match/42`, label: 'Match page' }));
      expect(p.embeds[0].url).toBe(`${URL_}/match/42`);
    }
  });

  it('a health-run match says so with a link to /scoring while it is open; a stock one does not', () => {
    for (const state of ['waiting', 'configuring', 'live'] as const) {
      const p = renderMatch({ ...base, state, healthRun: true });
      expect(text(p)).toContain('health-run scoring');
      expect(text(p)).toContain(`(${URL_}/scoring)`);
      expect(text(renderMatch({ ...base, state }))).not.toContain('health-run');
      expect(text(renderMatch({ ...base, state, healthRun: false }))).not.toContain('health-run');
    }
    expect(text(renderMatch({ ...base, state: 'finished', healthRun: true }))).not.toContain('health-run');
  });

  it('waiting for a server says so and has no connect button yet', () => {
    const p = renderMatch({ ...base, state: 'waiting' });
    expect(text(p).toLowerCase()).toContain('waiting for a server');
    expect(buttons(p).find((x) => x.kind === 'button' && x.customId === 'm:42:connect')).toBeUndefined();
  });

  it('shows voice channels and who could not be moved', () => {
    const p = renderMatch({ ...base, state: 'live', voice: { teamAId: 'va', teamBId: 'vb' } });
    expect(text(p)).toContain('<#va>');
    expect(text(p)).toContain('<#vb>');
    expect(text(p)).toContain('not linked');
  });

  it('eight rostered players with 32-char names on both sides still fit each embed field', () => {
    const team = (offset: number) => Array.from({ length: 4 }, (_, i) => ({
      name: 'x'.repeat(32), discordId: String(2000 + offset + i), discordName: 'y'.repeat(32), sr: 1234,
    }));
    const p = renderMatch({ ...base, state: 'live', teamA: team(0), teamB: team(4) });
    for (const f of p.embeds[0].fields ?? []) expect(f.value.length).toBeLessThanOrEqual(1024);
  });

  it('finished and aborted drop the buttons except the match page', () => {
    for (const state of ['finished', 'aborted'] as const) {
      const p = renderMatch({ ...base, state });
      expect(buttons(p).every((x) => x.kind === 'link')).toBe(true);
    }
  });
});

describe('renderResult', () => {
  it('score, winner and signed SR changes', () => {
    const p = renderResult({
      matchId: 42, campaignName: 'Dead Air', publicUrl: URL_, scoreA: 1053, scoreB: 2548, winner: 'b',
      teamA: [{ ...alice, srBefore: 1200, srAfter: 1180 }],
      teamB: [{ ...bob, srBefore: 900, srAfter: 925 }],
    });
    const t = text(p);
    expect(t).toContain('1053');
    expect(t).toContain('2548');
    expect(t).toContain('Team B wins');
    expect(t).toContain('-20');
    expect(t).toContain('+25');
    expect(buttons(p)).toContainEqual(expect.objectContaining({ url: `${URL_}/match/42` }));
  });

  it('a comeback from under 25% says so, and an ordinary win says nothing', () => {
    const base = {
      matchId: 42, campaignName: 'Dead Air', publicUrl: URL_, scoreA: 1269, scoreB: 1175, winner: 'a' as const,
      teamA: [{ ...alice, srBefore: 1200, srAfter: 1220 }], teamB: [{ ...bob, srBefore: 900, srAfter: 880 }],
    };
    expect(renderResult({ ...base, comebackFrom: 0.079 }).embeds[0]!.description).toBe('**Team A wins**, 1269 to 1175 · comeback from 8% to win');
    expect(renderResult({ ...base, comebackFrom: 0.002 }).embeds[0]!.description).toContain('comeback from 1% to win');
    expect(renderResult({ ...base, comebackFrom: null }).embeds[0]!.description).toBe('**Team A wins**, 1269 to 1175');
    expect(renderResult(base).embeds[0]!.description).toBe('**Team A wins**, 1269 to 1175');
  });

  it('a forfeit names the side that forfeited', () => {
    const p = renderResult({
      matchId: 9, campaignName: 'No Mercy', publicUrl: URL_, scoreA: 300, scoreB: 2100, winner: 'b', forfeit: 'a', teamA: [], teamB: [],
    });
    expect(text(p)).toContain('Team B wins, Team A forfeited');
  });

  it('a draw says draw', () => {
    const p = renderResult({
      matchId: 1, campaignName: 'No Mercy', publicUrl: URL_, scoreA: 5, scoreB: 5, winner: 'draw', teamA: [], teamB: [],
    });
    expect(text(p)).toContain('Draw');
  });

  it('names both the steam and discord identity when they differ, mention alone when they do not, and the escaped steam name when unlinked', () => {
    const p = renderResult({
      matchId: 1, campaignName: 'No Mercy', publicUrl: URL_, scoreA: 5, scoreB: 5, winner: 'draw',
      teamA: [
        { name: 'mira', discordId: '111', discordName: 'br1', sr: null, srBefore: 1200, srAfter: 1180 },
        { name: 'js', discordId: '222', discordName: 'JS', sr: null, srBefore: 900, srAfter: 925 },
      ],
      teamB: [{ name: 'b*o_b', discordId: null, sr: null, srBefore: 800, srAfter: 800 }],
    });
    const t = text(p);
    expect(t).toContain('<@111> (mira) 1180 (-20)');
    expect(t).toContain('<@222> 925 (+25)');
    expect(t).not.toContain('<@222> (js)');
    expect(t).toContain('b\\\\*o\\\\_b 800 (+0)');
  });
});

describe('copy rules', () => {
  it('no em dashes in anything rendered', () => {
    const all = [
      renderPanel({ publicUrl: URL_, size: 8, players: [alice], phase: 'ready_check' }),
      renderLobby({ lobbyId: 'x', phase: 'ready_check', deadlineMs: 0, players: [{ ...alice, ready: false }], options: [] }),
      renderLobbyFailed({ ready: [], notReady: [alice] }),
      renderMatch({ matchId: 1, campaignName: 'x', publicUrl: URL_, teamA: [], teamB: [], voice: null, unlinked: [], state: 'configuring' }),
      renderCancelled(),
    ];
    for (const p of all) expect(text(p)).not.toContain('—');
  });
});

describe('endorse flow payloads', () => {
  const cands = (n: number) => Array.from({ length: n }, (_, i) => ({
    steamid: `7656119800000000${i + 2}`, name: `p${i}`, given: null as EndorseKind | null,
  }));

  it('the result card carries an Endorse button beside the match page link', () => {
    const p = renderResult({
      matchId: 7, campaignName: 'No Mercy', publicUrl: 'https://pug.test',
      scoreA: 10, scoreB: 5, winner: 'a', teamA: [], teamB: [],
    });
    const row = p.components[0];
    expect(row).toHaveLength(2);
    expect(row[0]).toMatchObject({ kind: 'link', label: 'Match page' });
    expect(row[1]).toEqual({ kind: 'button', customId: 'm:7:endorse', label: 'Endorse', style: 'secondary' });
  });

  it('the picker fits seven players into two rows of at most five', () => {
    const p = renderEndorsePicker({ matchId: 7, budget: 2, remaining: 2, candidates: cands(7) });
    expect(p.components.map((r) => r.length)).toEqual([5, 2]);
    expect(p.components.flat().every((b) => b.kind === 'button' && b.customId.startsWith('e:7:p:'))).toBe(true);
    expect(p.content).toContain('2 of 2');
    expect(p.embeds).toEqual([]);
    expect(p.mentionUserIds).toEqual([]);
  });

  it('shows what was already given and locks that player', () => {
    const list = cands(7);
    list[0] = { ...list[0], given: 'caller' };
    const p = renderEndorsePicker({ matchId: 7, budget: 2, remaining: 1, candidates: list, notice: 'Endorsed p0 as Caller.' });
    const first = p.components[0][0];
    expect(first).toMatchObject({ kind: 'button', label: 'p0: Caller', disabled: true, style: 'success' });
    expect(p.components[0][1]).toMatchObject({ disabled: false });
    expect(p.content?.startsWith('Endorsed p0 as Caller.')).toBe(true);
  });

  it('locks everything once the budget is spent', () => {
    const p = renderEndorsePicker({ matchId: 7, budget: 2, remaining: 0, candidates: cands(7) });
    expect(p.components.flat().every((b) => b.kind === 'button' && b.disabled === true)).toBe(true);
    expect(p.content).toMatch(/given all/i);
  });

  it('never lets a long name break the 80 character label limit', () => {
    const p = renderEndorsePicker({
      matchId: 7, budget: 2, remaining: 2,
      candidates: [{ steamid: '76561198000000002', name: 'x'.repeat(200), given: null }],
    });
    const b = p.components[0][0];
    expect(b.kind === 'button' && b.label.length).toBe(80);
  });

  it('the kind step offers exactly the three kinds and a way back, and no negative one', () => {
    const p = renderEndorseKinds({ matchId: 7, steamid: '76561198000000002', name: 'b*ob' });
    expect(p.components).toHaveLength(1);
    expect(p.components[0].map((b) => (b.kind === 'button' ? b.customId : ''))).toEqual([
      'e:7:k:76561198000000002:caller', 'e:7:k:76561198000000002:clutch', 'e:7:k:76561198000000002:vibes', 'm:7:endorse',
    ]);
    expect(p.components[0].map((b) => b.label)).toEqual(['Caller', 'Clutch', 'Good vibes', 'Back']);
    // Names are user text and the content is markdown.
    expect(p.content).toContain('b\\*ob');
  });
});

it('numbers duo members on the queue card so each pair can be told apart', () => {
  const out = renderPanel({
    publicUrl: 'https://x.test', size: 8, phase: null,
    players: [
      { name: 'a', discordId: null, sr: null, duo: 1 }, { name: 'b', discordId: null, sr: null, duo: 2 },
      { name: 'c', discordId: null, sr: null }, { name: 'd', discordId: null, sr: null, duo: 1 },
      { name: 'e', discordId: null, sr: null, duo: 2 },
    ],
  });
  const lines = (out.embeds[0].description ?? '').split('\n');
  expect(lines.find((l) => l.includes(' a'))).toMatch(/ · duo 1$/);
  expect(lines.find((l) => l.includes(' d'))).toMatch(/ · duo 1$/);
  expect(lines.find((l) => l.includes(' b'))).toMatch(/ · duo 2$/);
  expect(lines.find((l) => l.includes(' e'))).toMatch(/ · duo 2$/);
  expect(lines.find((l) => l.includes(' c'))).not.toMatch(/duo/);
});

describe('Unranked cards', () => {
  const ids = (p: MessagePayload) => buttons(p).flatMap((b) => (b.kind === 'button' ? [b.customId] : []));

  it('the unranked card is Unranked 4v4 with its own buttons and no SR', () => {
    const p = renderPanel({
      publicUrl: URL_, size: 8, players: [alice, bob], phase: null, mode: 'unranked',
      alertRoleId: '555000000000000002', sideGamesEnabled: true, sideGame: { phase: 'running', size: 3, players: 6 },
    });
    const e = p.embeds[0];
    expect(e.title).toBe('Unranked 4v4');
    expect(e.description!.startsWith('**2/8** in the unranked queue')).toBe(true);
    expect(e.description).toContain('<@111>');
    expect(e.description).not.toContain('1200');
    expect(e.description).not.toContain('Side game');
    expect(e.footer).toBe('Practice games: they never change your rating. Queue here or on the website, it is the same queue.');
    expect(p.components[0]).toEqual([
      { kind: 'button', customId: 'q:join:unranked', label: 'Join Unranked', style: 'success' },
      { kind: 'button', customId: 'q:leave:unranked', label: 'Leave Unranked', style: 'danger' },
      { kind: 'button', customId: 'q:notify:unranked', label: 'Unranked alerts (on/off)', style: 'secondary' },
    ]);
    expect(p.components[1]).toEqual([{ kind: 'link', url: `${URL_}/`, label: 'Website' }]);
    expect(p.components).toHaveLength(2);
    // Without a role there is no alerts toggle; the empty card says so.
    const empty = renderPanel({ publicUrl: URL_, size: 8, players: [], phase: null, mode: 'unranked' });
    expect(ids(empty)).toEqual(['q:join:unranked', 'q:leave:unranked']);
    expect(empty.embeds[0].description).toContain('_The unranked queue is empty. Be the first in._');
  });

  it('the ranked card shows the Unranked line only when given one', () => {
    const plain = renderPanel({ publicUrl: URL_, size: 8, players: [alice], phase: null });
    expect(renderPanel({ publicUrl: URL_, size: 8, players: [alice], phase: null, unrankedLine: null })).toEqual(plain);
    expect(renderPanel({ publicUrl: URL_, size: 8, players: [alice], phase: null, mode: 'ranked' })).toEqual(plain);
    expect(text(plain)).not.toContain('Unranked');
    const withLine = renderPanel({
      publicUrl: URL_, size: 8, players: [alice], phase: null, unrankedLine: { count: 5, size: 8, channelId: '777' },
    });
    expect(withLine.embeds[0].description!.startsWith('**1/8** in queue\nUnranked: **5/8**, join in <#777>')).toBe(true);
    expect(withLine.embeds[0].title).toBe(plain.embeds[0].title);
    expect(withLine.components).toEqual(plain.components);
  });

  it('an unranked match card and result say Unranked and carry no SR and no Endorse', () => {
    const m = renderMatch({
      matchId: 42, campaignName: 'Dead Air', publicUrl: URL_, teamA: [alice], teamB: [bob], voice: null, unlinked: [],
      state: 'live', unranked: true,
    });
    expect(m.embeds[0].title).toBe('Riverside Unranked #42: Dead Air');
    expect(text(m)).toContain('<@111>');
    expect(text(m)).not.toContain('1200');
    for (const state of ['finished', 'aborted'] as const) {
      const done = renderMatch({
        matchId: 42, campaignName: 'Dead Air', publicUrl: URL_, teamA: [alice], teamB: [bob], voice: null, unlinked: [],
        state, unranked: true,
      });
      expect(text(done)).not.toContain('1200');
      expect(text(done)).not.toContain('rating');
    }

    const r = renderResult({
      matchId: 42, campaignName: 'Dead Air', publicUrl: URL_, scoreA: 1053, scoreB: 2548, winner: 'b', unranked: true,
      teamA: [{ ...alice, srBefore: null, srAfter: null }],
      teamB: [{ ...bob, srBefore: null, srAfter: null }],
    });
    expect(r.embeds[0].title).toBe('Unranked #42 result: Dead Air');
    const t = text(r);
    expect(t).toContain('<@111>');
    expect(t).toContain('b\\\\*o\\\\_b');
    expect(t).not.toContain('not rated');
    expect(t).not.toContain('1200');
    expect(ids(r).some((id) => id.endsWith(':endorse'))).toBe(false);
    expect(r.components).toEqual([[{ kind: 'link', url: `${URL_}/match/42`, label: 'Match page' }]]);

    expect(renderMatchAborted({ matchId: 42, reason: 'nobody joined', requeued: true, unranked: true }).embeds[0].description)
      .toBe('Unranked #42 was aborted: nobody joined. Everyone who was not at fault is back at the front of the unranked queue.');
    expect(renderMatchAborted({ matchId: 42, reason: 'nobody joined', requeued: false, unranked: true }).embeds[0].description)
      .toBe('Unranked #42 was aborted: nobody joined.');
    // Ranked keeps its own line.
    expect(renderMatchAborted({ matchId: 42, reason: 'x', requeued: false }).embeds[0].description).toBe('PUG #42 was aborted: x. Nothing was rated.');

    const lobby = renderLobby({
      lobbyId: 'L', phase: 'ready_check', deadlineMs: 0, players: [{ ...alice, ready: false }], options: [], unranked: true,
    });
    expect(lobby.embeds[0].title).toBe('Unranked queue popped! Ready up');
    expect(text(lobby)).not.toContain('1200');
  });

  it('an unranked failed ready check names who missed it without SR', () => {
    const p = renderLobbyFailed({ ready: [bob], notReady: [alice], unranked: true });
    expect(p.embeds[0].description).toBe('Not ready: <@111>.\n1 ready player went back to the front of the queue.');
    expect(text(p)).not.toContain('1200');
    // Ranked still shows it.
    expect(text(renderLobbyFailed({ ready: [bob], notReady: [alice] }))).toContain('<@111> (1200)');
  });

  it('a closed unranked alert says it was the Unranked queue', () => {
    const u = (why: 'popped' | 'emptied' | 'dropped' | 'off') => renderQueueAlertClosed({ why, count: 3, size: 8, unranked: true }).content;
    expect(u('popped')).toBe('**Unranked queue popped: match started.** This alert is over; the next one goes out when the queue fills again.');
    expect(u('emptied')).toBe('**Unranked queue emptied.** This alert is over; the next one goes out when the queue fills again.');
    expect(u('off')).toBe('**Unranked queue alerts turned off.** This alert is over.');
    expect(u('dropped')).toBe('**Unranked queue dropped to 3/8.** It is not close to popping any more; the next alert goes out when it fills again.');
    // Ranked keeps its own words.
    expect(renderQueueAlertClosed({ why: 'popped', count: 3, size: 8 }).content).toMatch(/^\*\*Queue popped: match started\.\*\*/);
  });

  it('an unranked alert names the unranked queue and joins it', () => {
    const p = renderQueueAlert({ count: 6, size: 8, roleId: '9', publicUrl: URL_, unranked: true });
    expect(p.content).toBe('<@&9> **6/8** in the unranked queue, 2 more needed. Join from the button below or on the website.');
    expect(ids(p)).toEqual(['q:join:unranked']);
    expect(p.mentionRoleIds).toEqual(['9']);
    const inChannel = renderQueueAlert({ count: 7, size: 8, roleId: '9', publicUrl: URL_, unranked: true, inQueueChannel: true });
    expect(inChannel.content).toBe('<@&9> **7/8** in the unranked queue, one more and it pops. Join from the queue panel below or on the website.');
    expect(inChannel.components).toEqual([]);
  });
});
