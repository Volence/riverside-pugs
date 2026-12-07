import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { openDb, type DB } from '../src/db.js';
import { setSetting } from '../src/settings.js';
import { addMember, createPerson, dismissFingerprint } from '../src/evaderPeople.js';
import { rankFor, sharedWords, styleCounts, styleSpace, typedLine, wordTokens, allTypedLines } from '../src/chatStyle.js';
import { checkMatchChatStyle, runChatStyleCheck } from '../src/chatStyleCheck.js';
import { subscribeAdminEvents, type AdminEvent } from '../src/adminFeed.js';
import { banPlayer } from '../src/admin/players.js';
import { endedMatch, player } from './fingerprintFixtures.js';

/** Deterministic lines in one "voice": its own slang, casing and endings,
 *  over words everyone uses. */
function voice(seed: number, slang: string[], opts: { upper?: boolean; period?: boolean } = {}) {
  let s = seed;
  const r = () => { s = (s * 1103515245 + 12345) % 2147483648; return s / 2147483648; };
  const common = ['go', 'tank', 'nice', 'gg', 'r', 'back', 'witch', 'pills', 'lol', 'hunter', 'boomer', 'push'];
  return (n: number) => Array.from({ length: n }, () => {
    const words = Array.from({ length: 2 + Math.floor(r() * 4) }, () => {
      const list = r() < 0.55 ? slang : common;
      return list[Math.floor(r() * list.length)];
    });
    let line = words.join(' ');
    if (opts.upper) line = line.toUpperCase();
    if (opts.period) line += '.';
    return line;
  });
}

const VOICES = [
  ['bro', 'fr', 'ong', 'ngl'], ['mate', 'cheers', 'innit', 'proper'], ['xd', 'lmao', 'jaja', 'wey'],
  ['dude', 'sick', 'gnarly', 'stoked'], ['bruh', 'cap', 'bussin', 'sus'], ['oof', 'yikes', 'welp', 'meh'],
  ['kek', 'pog', 'ez', 'clap'], ['nah', 'dawg', 'yo', 'bet'], ['sheesh', 'goated', 'mid', 'ratio'],
  ['rip', 'unlucky', 'gj', 'wp'], ['hola', 'vamos', 'dale', 'che'], ['ok', 'sure', 'right', 'indeed'],
  ['damn', 'hell', 'shoot', 'dang'], ['ayo', 'deadass', 'mad', 'type'],
];
const EVADER_SLANG = ['huzz', 'finna', 'aight', 'lowkey', 'chalupa', 'dip'];

describe('chat style model', () => {
  it('drops plugin echoes and commands, keeps typed lines', () => {
    expect(typedLine('[TS] yeins did 7 friendly fire damage')).toBeNull();
    expect(typedLine('(Infected) I am not zero')).toBeNull();
    expect(typedLine('!ready')).toBeNull();
    expect(typedLine('  ')).toBeNull();
    expect(typedLine(' goi fast ')).toBe('goi fast');
  });

  it('tokenises words and single punctuation marks, lower-cased', () => {
    expect(wordTokens("Dont get scared now.")).toEqual(['dont', 'get', 'scared', 'now', '.']);
  });

  it('ranks an account written in the same voice first, and names the shared words', () => {
    const docs = new Map(VOICES.map((v, i) => [`h${i}`, styleCounts(voice(i + 1, v)(60))]));
    docs.set('member', styleCounts(voice(100, EVADER_SLANG, { period: true })(60)));
    docs.set('cand', styleCounts(voice(200, EVADER_SLANG, { period: true })(40)));
    const space = styleSpace(docs);
    const ranked = rankFor(space, 'cand');
    expect(ranked[0].id).toBe('member');
    expect(ranked).toHaveLength(docs.size - 1);
    expect(sharedWords(space, 'cand', 'member').some((w) => EVADER_SLANG.includes(w))).toBe(true);
  });
});

const STAFF = '76561198000000009';
const MEMBER = '76561198000000001';
const CAND = '76561198000000002';
const HONEST = VOICES.map((_, i) => `765611980000001${10 + i}`);
const NOW = new Date('2026-12-06T21:00:00Z');

let db: DB;
let personId: number;
let events: Extract<AdminEvent, { kind: 'chat_style_match' }>[];
let off: () => void;

function chat(steamid: string, matchId: number, lines: string[]) {
  const seq = (db.prepare('SELECT COALESCE(MAX(seq), 0) AS s FROM match_chat WHERE match_id = ?').get(matchId) as { s: number }).s;
  const ins = db.prepare('INSERT INTO match_chat (match_id, seq, steamid, message) VALUES (?, ?, ?, ?)');
  lines.forEach((l, i) => ins.run(matchId, seq + i + 1, steamid, l));
}

beforeEach(() => {
  db = openDb(':memory:');
  for (const id of [MEMBER, CAND, STAFF, ...HONEST]) player(db, id);
  endedMatch(db, 800, '2026-12-05 20:00:00');
  endedMatch(db, 900, '2026-12-06 20:00:00');
  HONEST.forEach((id, i) => chat(id, 800, voice(i + 1, VOICES[i])(60)));
  chat(MEMBER, 800, voice(100, EVADER_SLANG, { period: true })(60));
  chat(CAND, 900, voice(200, EVADER_SLANG, { period: true })(40));
  chat(CAND, 900, ['[TS] not typed', '!ready']);
  db.prepare("INSERT INTO match_players (match_id, player_id, team) VALUES (900, ?, 'a')").run(CAND);
  db.prepare("INSERT INTO match_players (match_id, player_id, team) VALUES (900, ?, 'b')").run(HONEST[0]);
  personId = createPerson(db, 'TRUTH', '', STAFF);
  addMember(db, personId, 'steam', MEMBER, STAFF, 'seed');
  setSetting(db, 'evader_chat_style', 'alert');
  events = [];
  off = subscribeAdminEvents((e) => { if (e.kind === 'chat_style_match') events.push(e); });
});
afterEach(() => { off(); vi.restoreAllMocks(); });

describe('checkMatchChatStyle', () => {
  it('reads typed lines only', () => {
    expect(allTypedLines(db).get(CAND)).toHaveLength(40);
  });

  it('does nothing while the setting is off', () => {
    setSetting(db, 'evader_chat_style', 'off');
    expect(checkMatchChatStyle(db, 900, NOW)).toEqual([]);
    expect(events).toEqual([]);
  });

  it('alerts once on a new account that types like a known evader, without a ping', () => {
    const [o] = checkMatchChatStyle(db, 900, NOW);
    expect(o).toMatchObject({ steamid: CAND, personId, rank: 1, member: MEMBER, alsoFingerprint: false });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ personLabel: 'TRUTH', rank: 1, lines: 40, matchId: 900, member: MEMBER });
    expect(events[0].nearest[0]).toEqual({ steamid: MEMBER, evader: true });
    const row = db.prepare('SELECT rank, lines, match_id FROM chat_style_alerts WHERE steamid = ?').get(CAND);
    expect(row).toEqual({ rank: 1, lines: 40, match_id: 900 });
    expect(checkMatchChatStyle(db, 900, NOW)).toEqual([]);
    expect(events).toHaveLength(1);
  });

  it('says so when the press fingerprint matched the same person', () => {
    db.prepare("INSERT INTO fingerprint_alerts (steamid, person_id, level, distance, threshold, rank, match_id, created_at) VALUES (?, ?, 'alert', 0.1, 0.2, 1, 900, ?)")
      .run(CAND, personId, NOW.toISOString());
    const [o] = checkMatchChatStyle(db, 900, NOW);
    expect(o.alsoFingerprint).toBe(true);
    expect(events[0].alsoFingerprint).toBe(true);
  });

  it('skips a pair staff dismissed and a banned account', () => {
    dismissFingerprint(db, CAND, personId, STAFF);
    expect(checkMatchChatStyle(db, 900, NOW)).toEqual([]);
    db.prepare('DELETE FROM fingerprint_dismissals').run();
    banPlayer(db, CAND, STAFF, 'test', null, new Date('2026-12-06T20:30:00Z'));
    expect(checkMatchChatStyle(db, 900, NOW)).toEqual([]);
  });

  it('skips an account with fewer than 30 typed lines', () => {
    db.prepare('DELETE FROM match_chat WHERE steamid = ? AND seq > 20 + (SELECT MIN(seq) FROM match_chat WHERE steamid = ?)').run(CAND, CAND);
    expect(checkMatchChatStyle(db, 900, NOW)).toEqual([]);
  });

  it('skips a canonical account whose alias is already a member of a person', () => {
    const alias = '76561198000000077';
    db.prepare("INSERT INTO player_aliases (steamid, canonical_id, created_at, created_by) VALUES (?, ?, '2026-12-01', ?)").run(alias, CAND, STAFF);
    const other = createPerson(db, 'other', '', STAFF);
    addMember(db, other, 'steam', alias, STAFF, 'seed');
    expect(checkMatchChatStyle(db, 900, NOW)).toEqual([]);
  });

  it('posts with the account\'s earlier Steam names once Steam answers', async () => {
    const out = runChatStyleCheck(db, 900, NOW, async () => ['Su1C1D4L 4Ng3L', 'Touch Love']);
    expect(out).toHaveLength(1);
    await vi.waitFor(() => expect(events).toHaveLength(1));
    expect(events[0].steamNames).toEqual(['Su1C1D4L 4Ng3L', 'Touch Love']);
  });

  it('still posts, without names, when Steam does not answer', async () => {
    runChatStyleCheck(db, 900, NOW, async () => { throw new Error('down'); });
    await vi.waitFor(() => expect(events).toHaveLength(1));
    expect(events[0].steamNames).toBeUndefined();
  });

  it('never throws into the sweep', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    db.exec('DROP TABLE chat_style_alerts');
    expect(runChatStyleCheck(db, 900, NOW)).toEqual([]);
  });
});
