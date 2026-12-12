import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readMapiRecord } from '../src/mapiRecord.js';
import { CLASS_KIND, SKILL_WEAPON, STATS_CAUSE, type Stage5Fields } from '../src/mapiStage5.js';
import {
  PARITY_KEYS, PARITY_RECORD_ONLY_KEYS, compareStage5Parity, formatStage5Parity, legacyDelta, parseLegacyStatLines, type LegacyCounters,
} from '../src/mapiStage5Parity.js';
import { projectStage5, type Stage5Summary } from '../src/mapiStage5Shadow.js';
import { STAT_DEFS, statDef } from '../src/statKeys.js';
import { playerIdentity, roundEnd, roundStart } from './helpers/mapiRecordBuild.js';
import { buildStage5Record, overflow, phase, s5 } from './helpers/mapiStage5Build.js';

/**
 * The parity comparator: the Stage 5 stat stream against the legacy SKILL,
 * STAT, LIVESTAT and ROUND_STAT lines. An exact match must read as parity,
 * and every injected difference must be found and named.
 */

const ALICE = 0x00100001, BOB = 0x00100002, CAROL = 0x00100003, DAVE = 0x00100004, BOT = 0x00100005;
const A = '76561198000000001', B = '76561198000000002', C = '76561198000000003', D = '76561198000000004';
const who = (player: number, steam: string | null, team: number, name: string) =>
  playerIdentity(900, { player, steamId64: steam ? BigInt(steam) : 0n, bot: steam === null, team, name, cause: 1 });
const row = (tick: number, player: number, team: number, f: Partial<Stage5Fields<'record.player_round_stats'>>) =>
  s5('record.player_round_stats', tick, { player, slot: player & 0xff, team, cause: STATS_CAUSE.round_end, ...f });

/** Half 1: Alice and Bob survive, Carol and Dave are infected. One skeet falls in ready-up. */
function half1(o: { end?: boolean | number; tail?: Buffer[] } = {}): Buffer {
  return buildStage5Record({
    end: o.end,
    frames: [
      who(ALICE, A, 2, 'Alice'), who(BOB, B, 2, 'Bob'), who(CAROL, C, 3, 'Carol'), who(DAVE, D, 3, 'Dave'), who(BOT, null, 3, 'Hunter'),
      roundStart(1000, 0), phase(1000, 2),
      s5('record.skill_skeet', 1100, { shooter: ALICE, hunter: CAROL, weapon: SKILL_WEAPON.shotgun, shots: 1, damage: 250 }), // ready-up
      phase(1200, 4, 2),
      s5('record.skill_skeet', 1300, { shooter: ALICE, hunter: CAROL, weapon: SKILL_WEAPON.shotgun, shots: 1, damage: 250 }),
      s5('record.skill_skeet_hurt', 1400, { shooter: BOB, hunter: DAVE, weapon: SKILL_WEAPON.sniper, shots: 1, damage: 90, team: 1 }),
      s5('record.skill_skeet_assist', 1400, { hunter: DAVE, helper: ALICE, shooter: BOB, shots: 2, damage: 60 }),
      s5('record.skill_deadstop', 1500, { survivor: ALICE, hunter: DAVE }),
      s5('record.skill_special_shoved', 1500, { survivor: ALICE, special: DAVE, special_class: CLASS_KIND.hunter }),
      s5('record.skill_hunter_high_pounce', 1600, { hunter: CAROL, survivor: BOB, damage: 20, calc_damage: 24.5, distance: 900, height: 450, high: 1 }),
      s5('record.skill_special_clear', 1700, { clearer: ALICE, pinner: CAROL, victim: BOB, pinner_class: CLASS_KIND.hunter, since_pin_ticks: 100, since_grab_ticks: -1, shove: 1, instant: 1 }),
      s5('record.skill_boomer_pop', 1800, { survivor: BOB, boomer: DAVE, shoves: 1, alive_ticks: 400 }),
      s5('record.skill_vomit_landed', 1900, { boomer: DAVE, survivors: 3, start_tick: 1600 }),
      s5('record.skill_witch_crown', 1950, { survivor: ALICE, witch: 0x300, damage: 1000 }),
      s5('record.skill_rock_eaten', 2500, { tank: DAVE, survivor: ALICE }),
      s5('record.skill_rock_skeeted', 2600, { attacker: BOB, tank: DAVE, melee: 0, fold: 1 }),
      s5('record.skill_skeet', 2700, { shooter: BOB, hunter: BOT, weapon: SKILL_WEAPON.melee, shots: 1, damage: 250 }), // a bot hunter
      row(3000, ALICE, 2, { common_kills: 25, special_damage: 700, special_kills: 3, ff_damage: 12, revives_given: 1, tank_damage: 1500, boomed_by_vomit: 1, skeets: 2, deadstops: 1, clears: 1, skeet_assists: 1 }),
      row(3000, BOB, 2, { common_kills: 9, special_damage: 190, special_kills: 2, tank_damage: 800, incaps: 1, boomed_by_vomit: 2, skeets: 1, boomer_pops: 1, pounces_eaten: 1, dps_eaten: 1 }),
      row(3000, CAROL, 3, { damage_as_infected: 75, skeeted: 2, pounces_landed: 1, dps_landed: 1 }),
      row(3000, DAVE, 3, { damage_as_infected: 140, deadstopped: 1, boom_successes: 1, boom_attempts: 2, rocks_landed: 1 }),
      row(3000, BOT, 3, { skeeted: 1 }),
      s5('record.round_stats', 3000, { cause: STATS_CAUSE.round_end, players: 5, round_ticks: 2001, common_kills: 34, special_damage: 890, special_kills: 5, ff_damage: 12, tank_damage: 2300, damage_as_infected: 215, incaps: 1 }),
      roundEnd(3000), phase(3000, 7, 4),
      ...(o.tail ?? []),
    ],
  });
}

/** Half 2: the sides swap. */
function half2(): Buffer {
  return buildStage5Record({
    frames: [
      who(ALICE, A, 3, 'Alice'), who(BOB, B, 3, 'Bob'), who(CAROL, C, 2, 'Carol'), who(DAVE, D, 2, 'Dave'),
      roundStart(1000, 1), phase(1000, 4, 7),
      s5('record.skill_deadstop', 1500, { survivor: CAROL, hunter: ALICE }),
      s5('record.skill_tongue_cut', 1600, { survivor: DAVE, smoker: BOB }),
      s5('record.skill_special_clear', 1700, { clearer: CAROL, pinner: BOB, victim: DAVE, pinner_class: CLASS_KIND.smoker, since_pin_ticks: -1, since_grab_ticks: 30, shove: 0, instant: 0 }),
      row(3000, CAROL, 2, { common_kills: 12, special_damage: 300, special_kills: 1, deadstops: 1, clears: 1 }),
      row(3000, DAVE, 2, { common_kills: 5, revives_given: 2 }),
      row(3000, ALICE, 3, { damage_as_infected: 30, deadstopped: 1 }),
      row(3000, BOB, 3, { damage_as_infected: 10 }),
      s5('record.round_stats', 3000, { cause: STATS_CAUSE.round_end, players: 4, round_ticks: 2001, common_kills: 17, special_damage: 300, special_kills: 1, damage_as_infected: 40 }),
      roundEnd(3000), phase(3000, 7, 4),
    ],
  });
}

const project = (b: Buffer): Stage5Summary => projectStage5(readMapiRecord(b));
const R1 = project(half1());
const R2 = project(half2());

/** Half 1 as pug-match counts it while live: the ROUND_STAT block of the half (a long line is split, as the plugin splits it). */
const ROUND1 = `
ROUND_STAT half=1 steamid=${A} ck=25 sidmg=700 sikill=3 ff=12 rev=1 skeets=1 skeets_shotgun=1 skeet_assists=1 deadstops=1
ROUND_STAT half=1 steamid=${A} clears=1 insta_clears=1 crowns=1 tank_damage=1500
ROUND_STAT half=1 steamid=${B} ck=9 sidmg=190 sikill=2 team_skeets=1 skeets_sniper=1 skeets_hurt=1 boomer_pops=1 rock_skeets=1 skeets=1 skeets_melee=1 tank_damage=800
ROUND_STAT half=1 steamid=${C} times_skeeted=1 dps_landed=1 pounce_damage_high=20 damage_as_si=75
ROUND_STAT half=1 steamid=${D} times_skeeted=1 times_deadstopped=1 biles_landed=1 survivors_biled=3 tank_rocks_landed=1 damage_as_si=140 boom_successes=1 boomed_vomit=3
ROUND_STATS_END half=1 players=4 sd=1
`;
/** The whole match as the completion dump says it: both halves. */
const DUMP = `
STAT steamid=${A} team=a sidmg=700 sikill=3 ck=25 ff=12 rev=1 joined_map=0
STAT steamid=${B} team=a sidmg=190 sikill=2 ck=9 ff=0 rev=0 joined_map=0
STAT steamid=${C} team=b sidmg=300 sikill=1 ck=12 ff=0 rev=0 joined_map=0
STAT steamid=${D} team=b sidmg=0 sikill=0 ck=5 ff=0 rev=2 joined_map=0
SKILL steamid=${A} skeets=1 team_skeets=0 skeets_shotgun=1 skeet_assists=1 deadstops=1 clears=1 insta_clears=1 crowns=1 tank_damage=1500 times_deadstopped=1 damage_as_si=30
SKILL steamid=${B} team_skeets=1 skeets_sniper=1 skeets_hurt=1 boomer_pops=1 rock_skeets=1 skeets=1 skeets_melee=1 tank_damage=800 damage_as_si=10
SKILL steamid=${C} times_skeeted=1 dps_landed=1 pounce_damage_high=20 damage_as_si=75 deadstops=1 clears=1 tongue_clears=1
SKILL steamid=${D} times_skeeted=1 times_deadstopped=1 biles_landed=1 survivors_biled=3 tank_rocks_landed=1 damage_as_si=140 boom_successes=1 boomed_vomit=3 tongue_cuts=1
`;

describe('parseLegacyStatLines', () => {
  it('reads SKILL and STAT dump lines into match totals', () => {
    const p = parseLegacyStatLines(DUMP);
    expect(p.lines).toEqual({ skill: 4, stat: 4, livestat: 0, roundStat: 0, roundStatsEnd: 0, ignored: 0, malformed: 0 });
    expect(p.totals.get(A)).toEqual({
      sidmg: 700, sikill: 3, ck: 25, ff: 12, rev: 1, skeets: 1, team_skeets: 0, skeets_shotgun: 1, skeet_assists: 1, deadstops: 1, clears: 1,
      insta_clears: 1, crowns: 1, tank_damage: 1500, times_deadstopped: 1, damage_as_si: 30,
    });
    expect(p.totals.get(D)?.rev).toBe(2);
  });

  it('reads LIVESTAT lines from a log: prefix, PUG token, lseq and mac trailer; later lines win key by key; hp is no count', () => {
    const log = [
      `L 12/12/2026 - 12:00:01: PUG 0123456789abcdef0123456789abcdef LIVESTAT steamid=${A} hp=100 ck=10 sidmg=200 sikill=1 ff=0 rev=0 lseq=1.1 mac=ab12cd34`,
      `L 12/12/2026 - 12:00:01: PUG 0123456789abcdef0123456789abcdef LIVESTAT steamid=${A} skeets=1 deadstops=1 lseq=1.2 mac=ab12cd35`,
      'L 12/12/2026 - 12:00:02: PUG 0123456789abcdef0123456789abcdef LIVEHUD prog=40 tank=0 witch=1 lseq=1.3 mac=00000000',
      `L 12/12/2026 - 12:00:31: PUG 0123456789abcdef0123456789abcdef LIVESTAT steamid=${A} hp=40 ck=25 sidmg=700 sikill=3 ff=12 rev=1 lseq=1.9 mac=ab12cd36`,
      '',
      'rcon from "10.0.0.1": command "status"',
    ];
    const p = parseLegacyStatLines(log);
    expect(p.lines).toMatchObject({ livestat: 3, ignored: 2, malformed: 0 });
    expect(p.totals.get(A)).toEqual({ ck: 25, sidmg: 700, sikill: 3, ff: 12, rev: 1, skeets: 1, deadstops: 1 });
  });

  it('keeps ROUND_STAT lines as blocks, one a half, in the order they come', () => {
    const p = parseLegacyStatLines(`${ROUND1}ROUND_STAT half=2 steamid=${C} deadstops=1\nROUND_STATS_END half=2 players=1 sd=0\nROUND_STAT half=1 steamid=${A} skeets=4\n`);
    expect(p.rounds.map((r) => [r.half, r.players.size, r.closed, r.skillDetect, r.statedPlayers])).toEqual([[1, 4, true, true, 4], [2, 1, true, false, 1], [1, 1, false, null, null]]);
    expect(p.rounds[0].players.get(B)).toMatchObject({ team_skeets: 1, skeets_melee: 1 });
    expect(p.totals.size).toBe(0);
    // an end with no lines before it is an empty block
    expect(parseLegacyStatLines('ROUND_STATS_END half=1 players=0 sd=1').rounds).toMatchObject([{ half: 1, closed: true, statedPlayers: 0 }]);
  });

  it('skips a malformed stat line whole', () => {
    const p = parseLegacyStatLines([
      'SKILL steamid=123 skeets=1', `SKILL steamid=${A} skeets=one`, `SKILL steamid=${A} skeets`, `ROUND_STAT half=3 steamid=${A} skeets=1`,
      `SKILL steamid=${A} skeets=-1`, `SKILL steamid=${A} skeets=2`,
    ]);
    expect(p.lines).toMatchObject({ skill: 1, malformed: 5 });
    expect(p.totals.get(A)).toEqual({ skeets: 2 });
  });

  it('legacyDelta subtracts a baseline and reports a total that shrank', () => {
    const after: LegacyCounters = new Map<string, Record<string, number>>([[A, { skeets: 5, ck: 40 }], [B, { ck: 3 }]]);
    const before: LegacyCounters = new Map<string, Record<string, number>>([[A, { skeets: 2, ck: 41 }], [C, { ck: 9 }]]);
    const d = legacyDelta(after, before);
    expect(Object.fromEntries(d.delta)).toEqual({ [A]: { skeets: 3, ck: 0 }, [B]: { ck: 3 } });
    expect(d.shrunk).toEqual([`${A} ck: 40 after, 41 in the baseline`, `${C} ck: absent after, 9 in the baseline`]);
  });
});

describe('the key table', () => {
  it('classes every legacy stat key, and nothing twice', () => {
    const keys = PARITY_KEYS.map((k) => k.key);
    expect(new Set(keys).size).toBe(keys.length);
    for (const d of STAT_DEFS) expect(keys, d.key).toContain(d.key);
    for (const core of ['sidmg', 'sikill', 'ck', 'ff', 'rev']) expect(keys).toContain(core);
    expect(PARITY_KEYS.filter((k) => k.cls !== 'exact').every((k) => !!k.note)).toBe(true);
    for (const k of PARITY_RECORD_ONLY_KEYS) expect(keys).not.toContain(k);
  });
});

describe('compareStage5Parity: an exact match', () => {
  it('the projection of each half has no problem of its own', () => {
    expect(R1.problems).toEqual([]);
    expect(R2.problems).toEqual([]);
    expect(R1.whole && R2.whole).toBe(true);
  });

  it('one half against its ROUND_STAT block is parity, 100%', () => {
    const legacy = parseLegacyStatLines(ROUND1).rounds[0].players;
    const r = compareStage5Parity({ records: [R1], legacy });
    expect(r.mismatched).toEqual([]);
    expect(r.knownDifferences).toEqual([]);
    expect(r.verdict).toBe('parity');
    expect(r.scope).toBe('live');
    expect(r.parityPercent).toBe(100);
    expect(r.recordProblems).toEqual([]);
    expect(r.matched.length).toBe(r.compared);
    // every skill key of the block was compared, each with its player
    expect(r.matched.filter((i) => i.steamid === B).map((i) => i.key).sort())
      .toEqual(['boomer_pops', 'ck', 'rock_skeets', 'sidmg', 'sikill', 'skeets', 'skeets_hurt', 'skeets_melee', 'skeets_sniper', 'tank_damage', 'team_skeets']);
    expect(r.matched.find((i) => i.steamid === A && i.key === 'skeets')).toEqual({ steamid: A, name: 'Alice', key: 'skeets', legacy: 1, record: 1, source: 'skill_frames' });
    expect(r.matched.find((i) => i.steamid === A && i.key === 'ck')).toMatchObject({ legacy: 25, record: 25, source: 'round_rows' });
    expect(r.players).toEqual([A, B, C, D].map((steamid, i) => ({ steamid, name: ['Alice', 'Bob', 'Carol', 'Dave'][i], inLegacy: true, inRecord: true })));
  });

  it('the whole match (both halves) against the dump totals is parity', () => {
    const r = compareStage5Parity({ records: [R1, R2], legacy: parseLegacyStatLines(DUMP).totals });
    expect(r.mismatched).toEqual([]);
    expect(r.knownDifferences).toEqual([]);
    expect(r.verdict).toBe('parity');
    expect(r.records).toBe(2);
    expect(r.parityPercent).toBe(100);
    // counts of the two halves add up per person: Carol's skeeted in half 1 and deadstop in half 2
    expect(r.matched.find((i) => i.steamid === C && i.key === 'deadstops')).toMatchObject({ legacy: 1, record: 1 });
    expect(r.matched.find((i) => i.steamid === C && i.key === 'tongue_clears')).toMatchObject({ legacy: 1, record: 1 });
    expect(r.matched.find((i) => i.steamid === A && i.key === 'ck')).toMatchObject({ legacy: 25, record: 25, source: 'round_rows' });
    expect(r.matched.find((i) => i.steamid === A && i.key === 'damage_as_si')).toMatchObject({ legacy: 30, record: 30 });
    // not comparable, but the sums can be said to agree; record-only counts and the bot's credit are listed
    expect(r.notComparable).toEqual([{ key: 'boomed_vomit', legacy: 3, record: 3, note: expect.stringMatching(/only the sum over all players is comparable \(the sums agree\)$/) }]);
    expect(r.recordOnly).toEqual([{ key: 'special_shoves', record: 1 }]);
    expect(r.unattributed).toEqual([{ player: 'bot:0x00100005', key: 'times_skeeted', record: 1 }]);
  });

  it('the second half alone against the match totals minus a baseline taken at its start', () => {
    const atHalf = parseLegacyStatLines(`${DUMP.split('\n').filter((l) => l.startsWith('STAT')).slice(0, 2).join('\n')}
STAT steamid=${C} team=b sidmg=0 sikill=0 ck=0 ff=0 rev=0
STAT steamid=${D} team=b sidmg=0 sikill=0 ck=0 ff=0 rev=0
SKILL steamid=${A} skeets=1 skeets_shotgun=1 skeet_assists=1 deadstops=1 clears=1 insta_clears=1 crowns=1 tank_damage=1500
SKILL steamid=${B} team_skeets=1 skeets_sniper=1 skeets_hurt=1 boomer_pops=1 rock_skeets=1 skeets=1 skeets_melee=1 tank_damage=800
SKILL steamid=${C} times_skeeted=1 dps_landed=1 pounce_damage_high=20 damage_as_si=75
SKILL steamid=${D} times_skeeted=1 times_deadstopped=1 biles_landed=1 survivors_biled=3 tank_rocks_landed=1 damage_as_si=140 boom_successes=1 boomed_vomit=3`).totals;
    const { delta, shrunk } = legacyDelta(parseLegacyStatLines(DUMP).totals, atHalf);
    expect(shrunk).toEqual([]);
    const r = compareStage5Parity({ records: [R2], legacy: delta });
    expect(r.mismatched).toEqual([]);
    expect(r.verdict).toBe('parity');
    expect(r.matched.map((i) => `${i.name} ${i.key}=${i.record}`).sort()).toEqual([
      'Alice damage_as_si=30', 'Alice times_deadstopped=1', 'Bob damage_as_si=10', 'Carol ck=12', 'Carol clears=1', 'Carol deadstops=1',
      'Carol sidmg=300', 'Carol sikill=1', 'Carol tongue_clears=1', 'Dave ck=5', 'Dave rev=2', 'Dave tongue_cuts=1',
    ]);
  });
});

describe('compareStage5Parity: injected discrepancies', () => {
  const base = () => parseLegacyStatLines(DUMP).totals;
  const bump = (id: string, key: string, by: number) => { const m = base(); m.set(id, { ...m.get(id), [key]: (m.get(id)?.[key] ?? 0) + by }); return m; };
  const run = (legacy: LegacyCounters, o: Partial<Parameters<typeof compareStage5Parity>[0]> = {}) => compareStage5Parity({ records: [R1, R2], legacy, ...o });

  it('one skeet too many on the legacy side: the player and the key are named', () => {
    const r = run(bump(A, 'skeets', 1));
    expect(r.verdict).toBe('mismatch');
    expect(r.mismatched).toEqual([{ steamid: A, name: 'Alice', key: 'skeets', legacy: 2, record: 1, source: 'skill_frames', note: expect.stringMatching(/scope round and all is 2/) }]);
    expect(r.parityPercent).toBeLessThan(100);
    expect(r.parityPercent).toBeGreaterThan(90);
  });

  it('every exact key is caught in both directions, for every player', () => {
    const exact = PARITY_KEYS.filter((k) => k.cls === 'exact');
    expect(exact.length).toBeGreaterThanOrEqual(28);
    for (const k of exact) {
      for (const id of [A, D]) {
        const up = run(bump(id, k.key, 1));
        expect(up.verdict, `${k.key} +1`).toBe('mismatch');
        expect(up.mismatched.map((i) => [i.steamid, i.key]), `${k.key} +1`).toEqual([[id, k.key]]);
      }
    }
    // the record side larger: a legacy count lost
    for (const [id, key] of [[A, 'deadstops'], [B, 'boomer_pops'], [C, 'pounce_damage_high'], [D, 'survivors_biled'], [A, 'ck'], [D, 'rev']] as const) {
      const down = run(bump(id, key, -1));
      expect(down.mismatched.map((i) => [i.steamid, i.key, i.record - i.legacy]), key).toEqual([[id, key, 1]]);
    }
  });

  it('a skill credited to the wrong player is two mismatches', () => {
    const m = bump(A, 'deadstops', -1);
    m.set(B, { ...m.get(B), deadstops: 1 });
    expect(run(m).mismatched.map((i) => `${i.name} ${i.key} legacy ${i.legacy} record ${i.record}`)).toEqual(['Alice deadstops legacy 0 record 1', 'Bob deadstops legacy 1 record 0']);
  });

  it('a player missing from one side is found', () => {
    const noDave = base();
    noDave.delete(D);
    const r = run(noDave);
    expect(r.verdict).toBe('mismatch');
    expect(r.mismatched.every((i) => i.steamid === D && /no legacy line names this player/.test(i.note ?? ''))).toBe(true);
    expect(r.mismatched.map((i) => i.key)).toContain('survivors_biled');
    expect(r.players.find((p) => p.steamid === D)).toEqual({ steamid: D, name: 'Dave', inLegacy: false, inRecord: true });
    const ghost = base();
    ghost.set('76561198000000009', { skeets: 2 });
    const g = run(ghost);
    expect(g.mismatched).toEqual([{ steamid: '76561198000000009', name: null, key: 'skeets', legacy: 2, record: 0, source: 'skill_frames', note: 'the record names no such player' }]);
    expect(formatStage5Parity(g)).toContain('76561198000000009: legacy only');
  });

  it('bounded keys: legacy larger is a known difference with its rule, record larger is a mismatch', () => {
    const more = run(bump(A, 'ff', 5)); // self damage, which only the legacy count includes
    expect(more.verdict).toBe('parity');
    expect(more.knownDifferences).toEqual([{ steamid: A, name: 'Alice', key: 'ff', legacy: 17, record: 12, source: 'round_rows', note: expect.stringMatching(/^legacy counts damage a survivor deals to themselves/) }]);
    expect(more.parityPercent).toBe(100);
    const less = run(bump(A, 'ff', -5));
    expect(less.verdict).toBe('mismatch');
    expect(less.mismatched[0]).toMatchObject({ key: 'ff', legacy: 7, record: 12, note: expect.stringMatching(/^the record is larger, which the known rule cannot explain/) });
    for (const key of ['sidmg', 'damage_as_si']) {
      expect(run(bump(A, key, 3)).knownDifferences.map((i) => i.key), key).toEqual([key]);
      expect(run(bump(A, key, -3)).mismatched.map((i) => i.key), key).toEqual([key]);
    }
    // loose: either direction is listed, never a mismatch
    for (const by of [1, -1]) {
      const r = run(bump(D, 'boom_successes', by));
      expect(r.verdict).toBe('parity');
      expect(r.knownDifferences.map((i) => i.key)).toEqual(['boom_successes']);
    }
  });

  it('scope: the ready-up skeet is in a round but not live', () => {
    // counted in scope round, Alice has 2 skeets and Carol was skeeted twice: against the live legacy numbers that is two mismatches
    const round = run(base(), { scope: 'round' });
    expect(round.scope).toBe('round');
    expect(round.verdict).toBe('mismatch');
    expect(round.mismatched.map((i) => [i.name, i.key, i.legacy, i.record])).toEqual([['Alice', 'skeets', 1, 2], ['Alice', 'skeets_shotgun', 1, 2], ['Carol', 'times_skeeted', 1, 2]]);
    expect(round.mismatched[0].note).toMatch(/the record's count in scope live is 1: a difference of when the count is open, not of the detector/);
    // scope all also takes what lies between the rounds
    const tail = project(half1({ tail: [s5('record.skill_deadstop', 3100, { survivor: BOB, hunter: CAROL })] }));
    expect(compareStage5Parity({ records: [tail, R2], legacy: base() }).verdict).toBe('parity');
    expect(compareStage5Parity({ records: [tail, R2], legacy: base(), scope: 'all' }).mismatched.map((i) => `${i.name} ${i.key}`))
      .toEqual(['Alice skeets', 'Alice skeets_shotgun', 'Bob deadstops', 'Carol times_skeeted', 'Carol times_deadstopped']);
  });

  it('a record without phase frames is counted in scope round, and says so when live was asked for', () => {
    const noPhase = project(buildStage5Record({
      frames: [who(ALICE, A, 2, 'Alice'), who(CAROL, C, 3, 'Carol'), roundStart(1000, 0), s5('record.skill_deadstop', 1500, { survivor: ALICE, hunter: CAROL }),
        row(3000, ALICE, 2, { deadstops: 1 }), row(3000, CAROL, 3, { deadstopped: 1 }), s5('record.round_stats', 3000, { cause: STATS_CAUSE.round_end, players: 2, round_ticks: 1 }), roundEnd(3000)],
    }));
    const legacy: LegacyCounters = new Map<string, Record<string, number>>([[A, { deadstops: 1 }], [C, { times_deadstopped: 1 }]]);
    expect(compareStage5Parity({ records: [noPhase], legacy })).toMatchObject({ verdict: 'parity', scope: 'round', warnings: [] });
    const asked = compareStage5Parity({ records: [noPhase], legacy, scope: 'live' });
    expect(asked.scope).toBe('round');
    expect(asked.warnings).toEqual(['scope live was asked for but a record has no record.match_phase_change frame: using scope round']);
  });

  it('a legacy source with skill detect off: the keys that need it are absent and are not compared', () => {
    // what pug-match still writes without l4d2_skill_detect: the core counters and its own keys
    const without = new Map<string, Record<string, number>>();
    for (const [id, c] of base()) without.set(id, Object.fromEntries(Object.entries(c).filter(([k]) => statDef(k)?.needsSkillDetect !== true)));
    expect(without.get(A)).toEqual({ sidmg: 700, sikill: 3, ck: 25, ff: 12, rev: 1, tank_damage: 1500, damage_as_si: 30 });
    const strict = run(without);
    expect(strict.verdict).toBe('mismatch'); // every missing skill key reads as a lost count
    expect(strict.mismatched.every((i) => statDef(i.key)?.needsSkillDetect === true)).toBe(true);
    const off = run(without, { skillDetect: false });
    expect(off.mismatched).toEqual([]);
    expect(off.verdict).toBe('parity');
    expect(off.matched.some((i) => statDef(i.key)?.needsSkillDetect === true)).toBe(false);
    // pug-match's own tongue_clears needs no skill detect and is still compared, from the skill frames
    expect(off.matched.find((i) => i.key === 'tongue_clears')).toMatchObject({ steamid: C, legacy: 1, record: 1, source: 'skill_frames' });
    expect(off.warnings).toContain('the legacy source was written with skill detect off: the keys that need it are absent and were not compared');
  });

  it('keys the stream does not carry are listed, never compared; an unknown key is named', () => {
    const m = bump(D, 'tank_punches', 4);
    m.set(A, { ...m.get(A), boomed_proxy: 1, future_stat: 9 });
    const r = run(m);
    expect(r.verdict).toBe('parity');
    expect(r.notComparable.map((n) => [n.key, n.legacy, n.record])).toEqual([['boomed_vomit', 3, 3], ['boomed_proxy', 1, 0], ['tank_punches', 4, null], ['future_stat', 9, null]]);
    expect(r.notComparable[1].note).toMatch(/\(the sums differ\)$/);
  });
});

describe('compareStage5Parity: a record that proves nothing', () => {
  const legacy = () => parseLegacyStatLines(ROUND1).rounds[0].players;

  it('a partial record that agrees is incomplete, not parity', () => {
    const partial = project(half1({ end: false }));
    const r = compareStage5Parity({ records: [partial], legacy: legacy() });
    expect(r.mismatched).toEqual([]);
    expect(r.verdict).toBe('incomplete');
    expect(r.warnings).toEqual(['the record is partial, not whole']);
  });

  it('a record cut by record.overflow is incomplete; what it lost shows as mismatches', () => {
    const cut = project(buildStage5Record({
      frames: [who(ALICE, A, 2, 'Alice'), who(CAROL, C, 3, 'Carol'), roundStart(1000, 0), phase(1000, 4),
        s5('record.skill_deadstop', 1500, { survivor: ALICE, hunter: CAROL }), overflow(1600), overflow(3000, { frames: 12, bytes: 400, final: true })],
    }));
    const agree = compareStage5Parity({ records: [cut], legacy: new Map<string, Record<string, number>>([[A, { deadstops: 1 }], [C, { times_deadstopped: 1 }]]) });
    expect(agree.verdict).toBe('incomplete');
    expect(agree.warnings).toEqual(['the record was cut at its size limit (record.overflow, 12 frames dropped)']);
    const lost = compareStage5Parity({ records: [cut], legacy: new Map<string, Record<string, number>>([[A, { deadstops: 2 }], [C, { times_deadstopped: 2 }]]) });
    expect(lost.verdict).toBe('mismatch');
    expect(lost.warnings).toHaveLength(1);
  });

  it('nothing to compare is empty, not parity; a record from before API 1.1 says so', () => {
    expect(compareStage5Parity({ records: [], legacy: new Map() }).verdict).toBe('empty');
    expect(compareStage5Parity({ records: [R1], legacy: new Map() }).verdict).toBe('mismatch');
    const old = project(buildStage5Record({ frames: [], schema: 'record 0x0C01 record.schema text:str\nrecord 0x0C02 record.header format:u32\nrecord 0x0C27 record.end tick:u32 seq:u32 reason:u8 frames:u32' }));
    const r = compareStage5Parity({ records: [old], legacy: new Map() });
    expect(r.verdict).toBe('empty');
    expect(r.warnings).toContain('the record has no Stage 5 rows (written before API 1.1)');
  });

  it('the stream\'s own findings are passed on beside the verdict', () => {
    const bad = project(buildStage5Record({
      frames: [who(ALICE, A, 2, 'Alice'), roundStart(1000, 0), phase(1000, 4), row(3000, ALICE, 2, { common_kills: 4 }),
        s5('record.round_stats', 3000, { cause: STATS_CAUSE.round_end, players: 1, round_ticks: 1, common_kills: 9 }), roundEnd(3000)],
    }));
    const r = compareStage5Parity({ records: [bad], legacy: new Map([[A, { ck: 4 }]]) });
    expect(r.verdict).toBe('parity');
    expect(r.recordProblems).toHaveLength(1);
    expect(r.recordProblems[0]).toMatch(/common_kills is 9, the rows in force sum to 4/);
    expect(formatStage5Parity(r)).toContain('record problems (the stream against itself):');
  });
});

describe('the report as text, and scripts/mapi-stage5-parity.ts', () => {
  let dir = '';
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'mapi-parity-'));
    writeFileSync(join(dir, 'h1.mapirec'), half1());
    writeFileSync(join(dir, 'h2.mapirec'), half2());
    writeFileSync(join(dir, 'dump.txt'), DUMP);
    writeFileSync(join(dir, 'bad.txt'), DUMP.replace('deadstops=1 clears=1 insta_clears=1', 'deadstops=3 clears=1 insta_clears=1'));
    writeFileSync(join(dir, 'round1.txt'), ROUND1);
  });
  afterAll(() => { rmSync(dir, { recursive: true, force: true }); });
  const run = (...a: string[]) => spawnSync('npx', ['tsx', 'scripts/mapi-stage5-parity.ts', ...a], { encoding: 'utf8', cwd: join(__dirname, '..') });

  it('formats a mismatch one finding a line', () => {
    const m = parseLegacyStatLines(DUMP).totals;
    m.set(A, { ...m.get(A), deadstops: 3, ff: 20 });
    const text = formatStage5Parity(compareStage5Parity({ records: [R1, R2], legacy: m }));
    expect(text.split('\n').slice(0, 3)).toEqual([
      'verdict: mismatch',
      'scope: live   records: 2   players: 4   compared: 47',
      'matched: 45   mismatched: 1   known differences: 1   parity: 97.83%',
    ]);
    expect(text).toContain(`MISMATCHED:\n  ${A} (Alice) deadstops: legacy 3, record 1 (skill_frames)`);
    expect(text).toContain(`  ${A} (Alice) ff: legacy 20, record 12 (round_rows)  [legacy counts damage a survivor deals to themselves`);
    expect(text).toContain('record only: special_shoves=1');
    expect(text).toContain('record credit with no SteamID: bot:0x00100005 times_skeeted=1');
  });

  it('the script: parity exits 0, a mismatch exits 1, bad usage exits 64', () => {
    const ok = run('--record', join(dir, 'h1.mapirec'), '--record', join(dir, 'h2.mapirec'), '--legacy', join(dir, 'dump.txt'));
    expect(ok.stderr).toBe('');
    expect(ok.stdout).toContain('legacy lines: SKILL 4, STAT 4, LIVESTAT 0, ROUND_STAT 0 in 0 block(s)\nverdict: parity\n');
    expect(ok.status).toBe(0);
    const bad = run('--record', join(dir, 'h1.mapirec'), '--record', join(dir, 'h2.mapirec'), '--legacy', join(dir, 'bad.txt'), '--json');
    expect(bad.status).toBe(1);
    expect(JSON.parse(bad.stdout)).toMatchObject({ verdict: 'mismatch', mismatched: [{ steamid: A, key: 'deadstops', legacy: 3, record: 1 }] });
    const half = run('--record', join(dir, 'h1.mapirec'), '--legacy', join(dir, 'round1.txt'), '--round-stat', '1');
    expect(half.stdout).toContain('verdict: parity');
    expect(half.status).toBe(0);
    expect(run('--legacy', join(dir, 'dump.txt')).status).toBe(64);
    expect(run('--record', join(dir, 'h1.mapirec'), '--legacy', join(dir, 'round1.txt'), '--round-stat', '2').status).toBe(64);
  }, 60_000);
});
