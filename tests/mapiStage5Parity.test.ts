import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readMapiRecord } from '../src/mapiRecord.js';
import { CLASS_KIND, PIN_END_REASON, PIN_KIND, SKILL_WEAPON, STATS_CAUSE, type Stage5Fields } from '../src/mapiStage5.js';
import {
  PARITY_KEYS, PARITY_RECORD_ONLY_KEYS, compareStage5Parity, formatStage5Parity, legacyBlockSum, legacyDelta, parseLegacyStatLines,
  selectRoundStat, stage5CountedRounds, type LegacyCounters, type RoundStatSelection,
} from '../src/mapiStage5Parity.js';
import { projectStage5, type Stage5Summary } from '../src/mapiStage5Shadow.js';
import { STAT_DEFS, statDef } from '../src/statKeys.js';
import { RecBytes, frame, playerIdentity, roundEnd, roundStart } from './helpers/mapiRecordBuild.js';
import { STAGE5_TEST_SCHEMA, buildStage5Record, overflow, phase, s5 } from './helpers/mapiStage5Build.js';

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
      s5('record.skill_hunter_high_pounce', 1600, { hunter: CAROL, survivor: BOB, damage: 20, calc_damage: 20.6, distance: 900, height: 450, high: 1 }),
      // 12 ticks at the fixture's 30 ticks a second: 0.4 s after the landing, an insta clear
      s5('record.skill_special_clear', 1612, { clearer: ALICE, pinner: CAROL, victim: BOB, pinner_class: CLASS_KIND.hunter, since_pin_ticks: 12, since_grab_ticks: -1, shove: 1, instant: 1 }),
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
      // Carol kills the smoker before the choke: the tongue clear pug-match counts for the killer
      s5('record.pin_start', 1670, { kind: PIN_KIND.tongue, attacker: BOB, victim: DAVE, attacker_class: CLASS_KIND.smoker }),
      s5('record.pin_end', 1700, { kind: PIN_KIND.tongue, attacker: BOB, victim: DAVE, attacker_class: CLASS_KIND.smoker, reason: PIN_END_REASON.cleared_by_kill, by: CAROL, start_tick: 1670, length_ticks: 30 }),
      s5('record.skill_special_clear', 1700, { clearer: CAROL, pinner: BOB, victim: DAVE, pinner_class: CLASS_KIND.smoker, since_pin_ticks: -1, since_grab_ticks: 30, shove: 0, instant: 0 }),
      row(3000, CAROL, 2, { common_kills: 12, special_damage: 300, special_kills: 1, deadstops: 1, clears: 1 }),
      row(3000, DAVE, 2, { common_kills: 5, revives_given: 2, pinned_ticks: 30 }),
      row(3000, ALICE, 3, { damage_as_infected: 30, deadstopped: 1 }),
      row(3000, BOB, 3, { damage_as_infected: 10, pin_ticks: 30 }),
      s5('record.round_stats', 3000, { cause: STATS_CAUSE.round_end, players: 4, round_ticks: 2001, common_kills: 17, special_damage: 300, special_kills: 1, damage_as_infected: 40, pins: 1 }),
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
    expect(exact.length).toBeGreaterThanOrEqual(26);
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
    // tank_damage: legacy adds reported damage (the overkill on the tank's last hit), the row applied damage
    for (const key of ['sidmg', 'damage_as_si', 'tank_damage']) {
      expect(run(bump(A, key, 3)).knownDifferences.map((i) => i.key), key).toEqual([key]);
      expect(run(bump(A, key, -3)).mismatched.map((i) => i.key), key).toEqual([key]);
    }
    expect(PARITY_KEYS.filter((k) => k.cls === 'bounded').map((k) => k.key).sort()).toEqual(['damage_as_si', 'ff', 'sidmg', 'tank_damage', 'tongue_clears']);
    expect(PARITY_KEYS.filter((k) => k.cls === 'bounded').every((k) => (k.note ?? '').length > 20)).toBe(true);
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

/**
 * Canary hotfix (matches 1479 and 1480 on Riverside #5, 2026-12-13). A map's
 * record holds BOTH halves, the legacy ROUND_STAT block one: the block is set
 * against the round of its half only. And the keys the first real 8 player
 * records showed to be read by another rule than pug-match's.
 */
describe('canary hotfix: one record with both halves against ROUND_STAT blocks', () => {
  const tongue = (start: number, end: number, attacker: number, victim: number, reason: number, by: number) => [
    s5('record.pin_start', start, { kind: PIN_KIND.tongue, attacker, victim, attacker_class: CLASS_KIND.smoker }),
    s5('record.pin_end', end, { kind: PIN_KIND.tongue, attacker, victim, attacker_class: CLASS_KIND.smoker, reason, by, start_tick: start, length_ticks: end - start }),
  ];
  const lowPounce = (tick: number, hunter: number, survivor: number) =>
    s5('record.skill_hunter_high_pounce', tick, { hunter, survivor, damage: 1, calc_damage: 0, distance: 80, height: -14, high: 0 });
  /** Half 1: Alice and Bob survive. Carol lands one high pounce (23) and five point blank ones (1 damage each, as match 1480's hunter did). */
  const firstHalf = (): Buffer[] => [
    roundStart(1000, 0), phase(1000, 4),
    lowPounce(1100, CAROL, BOB), lowPounce(1200, CAROL, ALICE), lowPounce(1300, CAROL, BOB), lowPounce(1400, CAROL, ALICE), lowPounce(1500, CAROL, BOB),
    s5('record.skill_hunter_high_pounce', 1600, { hunter: CAROL, survivor: BOB, damage: 23, calc_damage: 23.629, distance: 1085.4, height: 778.7, high: 1 }),
    lowPounce(1700, DAVE, ALICE), lowPounce(1800, DAVE, BOB),
    s5('record.skill_boomer_pop', 1900, { survivor: ALICE, boomer: DAVE, shoves: 0, alive_ticks: 300 }),
    row(3000, ALICE, 2, { common_kills: 37, special_damage: 1270, special_kills: 5, ff_damage: 8, revives_given: 2, tank_damage: 7356, boomer_pops: 1, pounces_eaten: 3 }),
    row(3000, BOB, 2, { common_kills: 40, special_damage: 1747, special_kills: 9, tank_damage: 671, pounces_eaten: 5, dps_eaten: 1 }),
    row(3000, CAROL, 3, { damage_as_infected: 77, pounces_landed: 6, dps_landed: 1 }),
    row(3000, DAVE, 3, { damage_as_infected: 223, pounces_landed: 2 }),
    s5('record.round_stats', 3000, { cause: STATS_CAUSE.round_end, players: 4, round_ticks: 2001, common_kills: 77, special_damage: 3017, special_kills: 14, ff_damage: 8, tank_damage: 8027, damage_as_infected: 300 }),
    roundEnd(3000), phase(3000, 7, 4),
    // between the halves: written, counted in no half
    s5('record.skill_special_shoved', 3500, { survivor: BOB, special: CAROL, special_class: CLASS_KIND.hunter }),
  ];
  /** Half 2: the sides swap. One tongue killed off before the choke, one broken by damage 0.5 s after the grab. */
  const secondHalf = (): Buffer[] => [
    who(ALICE, A, 3, 'Alice'), who(BOB, B, 3, 'Bob'), who(CAROL, C, 2, 'Carol'), who(DAVE, D, 2, 'Dave'),
    roundStart(5000, 1), phase(5000, 4, 7),
    lowPounce(5100, ALICE, CAROL),
    ...tongue(5200, 5215, BOB, DAVE, PIN_END_REASON.cleared_by_kill, CAROL),
    s5('record.skill_special_clear', 5215, { clearer: CAROL, pinner: BOB, victim: DAVE, pinner_class: CLASS_KIND.smoker, since_pin_ticks: -1, since_grab_ticks: 15, shove: 0, instant: 1 }),
    ...tongue(5300, 5316, BOB, CAROL, PIN_END_REASON.cleared_by_damage, DAVE),
    s5('record.skill_special_clear', 5316, { clearer: DAVE, pinner: BOB, victim: CAROL, pinner_class: CLASS_KIND.smoker, since_pin_ticks: -1, since_grab_ticks: 16, shove: 0, instant: 1 }),
    s5('record.skill_boomer_pop', 5400, { survivor: CAROL, boomer: ALICE, shoves: 0, alive_ticks: 900 }),
    s5('record.skill_boomer_pop', 5500, { survivor: CAROL, boomer: ALICE, shoves: 0, alive_ticks: 400 }),
    s5('record.skill_rock_eaten', 5600, { tank: ALICE, survivor: DAVE }),
    row(7000, CAROL, 2, { common_kills: 15, special_damage: 1231, special_kills: 5, revives_given: 1, tank_damage: 1488, boomer_pops: 2, clears: 1, pounces_eaten: 1, pinned_ticks: 16 }),
    row(7000, DAVE, 2, { common_kills: 41, special_damage: 496, special_kills: 4, ff_damage: 1, tank_damage: 1456, clears: 1, pinned_ticks: 15 }),
    row(7000, ALICE, 3, { damage_as_infected: 193, pounces_landed: 1, rocks_landed: 1 }),
    row(7000, BOB, 3, { damage_as_infected: 35, pin_ticks: 31 }),
    s5('record.round_stats', 7000, { cause: STATS_CAUSE.round_end, players: 4, round_ticks: 2001, common_kills: 56, special_damage: 1727, special_kills: 9, ff_damage: 1, tank_damage: 2944, damage_as_infected: 228, pins: 2 }),
    roundEnd(7000), phase(7000, 7, 4),
  ];
  const roster = () => [who(ALICE, A, 2, 'Alice'), who(BOB, B, 2, 'Bob'), who(CAROL, C, 3, 'Carol'), who(DAVE, D, 3, 'Dave')];
  const mapBuffer = () => buildStage5Record({ frames: [...roster(), ...firstHalf(), ...secondHalf()] });
  const MAP = project(mapBuffer());

  /** What pug-match wrote for the two halves: nonzero keys only, the per weapon keys among them. */
  const BLOCK1 = `
L 12/13/2026 - 06:09:14: PUG 4ec500744248e22bb8015ba25c93409a ROUND_STAT half=1 steamid=${A} ck=37 sidmg=1270 sikill=5 ff=8 rev=2 boomer_pops=1 tank_damage=7426 w_pistol_tankdmg=5101 w_pumpshotgun_sidmg=1270 w_pumpshotgun_tankdmg=2325 w_pumpshotgun_sikill=5 w_pumpshotgun_cikill=37 lseq=1.881 mac=4d62955c
L 12/13/2026 - 06:09:14: PUG 4ec500744248e22bb8015ba25c93409a ROUND_STAT half=1 steamid=${B} ck=40 sidmg=1747 sikill=9 tank_damage=671 w_pistol_sidmg=489 w_pistol_tankdmg=671 w_pumpshotgun_sidmg=1258 w_pumpshotgun_sikill=9 w_pumpshotgun_cikill=40 lseq=1.883 mac=d76a70bb
L 12/13/2026 - 06:09:14: PUG 4ec500744248e22bb8015ba25c93409a ROUND_STAT half=1 steamid=${C} dps_landed=1 pounce_damage_high=23 damage_as_si=77 dmg_as_hunter=4 dmg_to_incapped=73 lseq=1.889 mac=a93e1181
L 12/13/2026 - 06:09:14: PUG 4ec500744248e22bb8015ba25c93409a ROUND_STAT half=1 steamid=${D} damage_as_si=223 tank_punches=9 dmg_as_hunter=7 dmg_as_tank=216 lseq=1.891 mac=6ae099e8
L 12/13/2026 - 06:09:14: PUG 4ec500744248e22bb8015ba25c93409a ROUND_STATS_END half=1 players=4 sd=1 lseq=1.895 mac=6d1a0fe6
`;
  const BLOCK2 = `
ROUND_STAT half=2 steamid=${C} ck=15 sidmg=1231 sikill=5 rev=1 boomer_pops=2 clears=1 tongue_clears=1 tank_damage=1488
ROUND_STAT half=2 steamid=${D} ck=41 sidmg=496 sikill=4 ff=1 clears=1 tank_damage=1456
ROUND_STAT half=2 steamid=${A} tank_rocks_landed=1 damage_as_si=193 tank_punches=7 dmg_as_tank=192 dmg_as_hunter=1
ROUND_STAT half=2 steamid=${B} damage_as_si=35 dmg_as_smoker=35
ROUND_STATS_END half=2 players=4 sd=1
`;
  const LEGACY = parseLegacyStatLines(BLOCK1 + BLOCK2);
  const pick = (block: number | 'all', recordRound?: number, records: Stage5Summary[] = [MAP]): RoundStatSelection => {
    const sel = selectRoundStat(records, LEGACY.rounds, block, recordRound);
    if ('error' in sel) throw new Error(sel.error);
    return sel;
  };
  const cmp = (sel: RoundStatSelection) => compareStage5Parity({ records: sel.records, legacy: sel.legacy, skillDetect: sel.skillDetect ?? true });

  it('the record has two counted rounds, one a half, and the stretch between them', () => {
    expect(MAP.problems).toEqual([]);
    expect(MAP.rounds.map((r) => [r.index, r.half, r.counted, r.closed])).toEqual([[0, 0, true, 'round_end'], [1, null, false, 'quiet'], [2, 1, true, 'round_end']]);
    expect(stage5CountedRounds([MAP])).toEqual([{ record: 0, round: 0, half: 0, closed: 'round_end' }, { record: 0, round: 2, half: 1, closed: 'round_end' }]);
    expect(LEGACY.rounds.map((b) => [b.half, b.players.size, b.closed])).toEqual([[1, 4, true], [2, 4, true]]);
  });

  it('THE BUG: block 1 against the whole record sets one half against two', () => {
    const r = compareStage5Parity({ records: [MAP], legacy: LEGACY.rounds[0].players });
    expect(r.verdict).toBe('mismatch');
    // every half 2 survivor is mismatched from a legacy 0
    expect(r.mismatched.filter((i) => i.legacy === 0).map((i) => `${i.name} ${i.key}=${i.record}`)).toEqual(expect.arrayContaining(['Carol ck=15', 'Carol sidmg=1231', 'Dave ck=41', 'Dave tank_damage=1456', 'Alice damage_as_si=193']));
    expect(r.mismatched.length).toBeGreaterThan(15);
  });

  it('--round-stat 1: block 1 against the round of half 1 only', () => {
    const sel = pick(1);
    expect(sel.rounds).toEqual([{ record: 0, round: 0, half: 0, closed: 'round_end' }]);
    expect(sel.records).toHaveLength(1);
    expect(sel.records[0].rounds.map((r) => r.index)).toEqual([0]);
    expect(sel.notes).toEqual(['compared: ROUND_STAT block 1 (half 1) with round 0 (half 1, round_end)']);
    const r = cmp(sel);
    expect(r.mismatched).toEqual([]);
    expect(r.verdict).toBe('parity');
    expect(r.parityPercent).toBe(100);
    // nobody of half 2 leaks in: Carol and Dave have their infected numbers only
    expect(r.matched.filter((i) => i.steamid === C).map((i) => `${i.key}=${i.record}`).sort()).toEqual(['damage_as_si=77', 'dps_landed=1', 'pounce_damage_high=23']);
    expect(r.matched.filter((i) => i.steamid === D).map((i) => `${i.key}=${i.record}`)).toEqual(['damage_as_si=223']);
    // tank_damage: the killer's overkill is legacy only, a known difference and no mismatch
    expect(r.knownDifferences.map((i) => `${i.name} ${i.key} ${i.legacy}/${i.record}`)).toEqual(['Alice tank_damage 7426/7356']);
    // the per weapon keys are four sums beside the key they split, not nine unknown keys
    expect(r.notComparable.filter((n) => n.key.startsWith('w_'))).toEqual([
      { key: 'w_*_sidmg', legacy: 3017, record: null, note: expect.stringMatching(/per weapon split of legacy sidmg .* Legacy sidmg is 3017 in all: the split adds up to it$/) },
      { key: 'w_*_tankdmg', legacy: 8097, record: null, note: expect.stringMatching(/Legacy tank_damage is 8097 in all: the split adds up to it$/) },
      { key: 'w_*_sikill', legacy: 14, record: null, note: expect.stringMatching(/Legacy sikill is 14 in all: the split adds up to it$/) },
      { key: 'w_*_cikill', legacy: 77, record: null, note: expect.stringMatching(/Legacy ck is 77 in all: the split adds up to it$/) },
    ]);
    expect(r.notComparable.some((n) => /does not know/.test(n.note))).toBe(false);
    // the shove between the halves is in neither half
    expect(r.recordOnly).toEqual([]);
  });

  it('--round-stat 2: block 2 against the round of half 2 only', () => {
    const sel = pick(2);
    expect(sel.rounds).toEqual([{ record: 0, round: 2, half: 1, closed: 'round_end' }]);
    expect(sel.notes).toEqual(['compared: ROUND_STAT block 2 (half 2) with round 2 (half 2, round_end)']);
    const r = cmp(sel);
    expect(r.mismatched).toEqual([]);
    expect(r.knownDifferences).toEqual([]);
    expect(r.verdict).toBe('parity');
    expect(r.matched.filter((i) => i.steamid === C).map((i) => `${i.key}=${i.record}`).sort())
      .toEqual(['boomer_pops=2', 'ck=15', 'clears=1', 'rev=1', 'sidmg=1231', 'sikill=5', 'tank_damage=1488', 'tongue_clears=1']);
    // Dave broke the tongue by damage: a clear, no tongue clear, and no insta clear though the frame says instant
    expect(r.matched.filter((i) => i.steamid === D).map((i) => i.key).sort()).toEqual(['ck', 'clears', 'ff', 'sidmg', 'sikill', 'tank_damage']);
    // half 1's high pounce is not in half 2; the point blank pounce of half 2 adds 0
    expect(r.matched.some((i) => i.key === 'pounce_damage_high' || i.key === 'dps_landed')).toBe(false);
  });

  it('--round-stat all: the blocks added up against every counted round', () => {
    expect(legacyBlockSum(LEGACY.rounds).get(A)).toMatchObject({ ck: 37, tank_damage: 7426, damage_as_si: 193, tank_rocks_landed: 1 });
    const sel = pick('all');
    expect(sel.rounds.map((r) => r.round)).toEqual([0, 2]);
    expect(sel.notes).toEqual(['compared: all 2 ROUND_STAT block(s) added up, with 2 counted round(s)']);
    const r = cmp(sel);
    expect(r.mismatched).toEqual([]);
    expect(r.verdict).toBe('parity');
    expect(r.matched.find((i) => i.steamid === A && i.key === 'damage_as_si')).toMatchObject({ legacy: 193, record: 193 });
    expect(r.matched.find((i) => i.steamid === C && i.key === 'pounce_damage_high')).toMatchObject({ legacy: 23, record: 23 });
    // one block only against both rounds: the halves do not line up, and it is said
    const one = selectRoundStat([MAP], LEGACY.rounds.slice(0, 1), 'all');
    expect('error' in one ? [] : one.notes).toEqual([
      'the 1 ROUND_STAT block(s) name halves 1, the 2 counted round(s) of the record side are halves 1,2: the two sides may not cover the same span',
      'compared: all 1 ROUND_STAT block(s) added up, with 2 counted round(s)',
    ]);
  });

  it('a block with no end is said, sd=0 is carried, and a named record round overrides the half', () => {
    const open = parseLegacyStatLines(`ROUND_STAT half=2 steamid=${C} ck=15\n`);
    const sel = selectRoundStat([MAP], open.rounds, 1);
    expect('error' in sel ? null : sel.notes).toEqual(['ROUND_STAT block 1 has no ROUND_STATS_END: it may be cut short', 'compared: ROUND_STAT block 1 (half 2) with round 2 (half 2, round_end)']);
    const off = selectRoundStat([MAP], parseLegacyStatLines(`ROUND_STAT half=1 steamid=${A} ck=37\nROUND_STATS_END half=1 players=1 sd=0\n`).rounds, 1);
    expect('error' in off ? null : off.skillDetect).toBe(false);
    // block 1 against the second counted round, because it was asked for: compared, with a note, and it mismatches
    const forced = pick(1, 2);
    expect(forced.rounds).toEqual([{ record: 0, round: 2, half: 1, closed: 'round_end' }]);
    expect(forced.notes[0]).toBe('ROUND_STAT block 1 names half 1, the chosen round 2 (half 2, round_end) does not: compared as asked');
    expect(cmp(forced).verdict).toBe('mismatch');
  });

  it('refuses what it cannot pair, and names the rounds there are', () => {
    const err = (...a: Parameters<typeof selectRoundStat>) => { const x = selectRoundStat(...a); return 'error' in x ? x.error : 'no error'; };
    expect(err([MAP], LEGACY.rounds, 3)).toBe('the legacy text has 2 ROUND_STAT block(s), no block 3');
    expect(err([MAP], LEGACY.rounds, 1, 3)).toBe('no counted round 3; counted rounds: 1 = round 0 (half 1, round_end); 2 = round 2 (half 2, round_end)');
    expect(err([MAP], [], 'all')).toBe('the legacy text has no ROUND_STAT block');
    expect(err([MAP], LEGACY.rounds, 'all', 1)).toBe('a record round goes with one block, not with all of them');
    // a record of half 1 only has no round for block 2
    expect(err([R1], LEGACY.rounds, 2)).toBe('ROUND_STAT block 2 is half 2, and no counted round of the record side is that half; counted rounds: 1 = round 0 (half 1, round_end)');
    // two maps' records and one map's blocks: two rounds of half 1, one block of half 1
    expect(err([MAP, MAP], LEGACY.rounds, 1)).toMatch(/^ROUND_STAT block 1 is half 1; 2 counted rounds are that half and the legacy text has 1 block\(s\) of it, so the pairing is not clear: name the round \(record round\); counted rounds: 1 = record 1 round 0 /);
  });

  it('several maps: the blocks of a half pair with the rounds of that half in order', () => {
    const two = parseLegacyStatLines(BLOCK1 + BLOCK2 + BLOCK1 + BLOCK2);
    expect(two.rounds.map((b) => b.half)).toEqual([1, 2, 1, 2]);
    const sel = selectRoundStat([MAP, MAP], two.rounds, 4);
    if ('error' in sel) throw new Error(sel.error);
    expect(sel.rounds).toEqual([{ record: 1, round: 2, half: 1, closed: 'round_end' }]);
    expect(sel.notes).toEqual([
      '2 counted rounds are half 2: block 4 is number 2 among the blocks of that half and was paired with number 2 among those rounds',
      'compared: ROUND_STAT block 4 (half 2) with record 2 round 2 (half 2, round_end)',
    ]);
    expect(sel.records).toHaveLength(1);
    expect(compareStage5Parity({ records: sel.records, legacy: sel.legacy }).verdict).toBe('parity');
  });

  it('pounce_damage_high is the floored distance formula of every pounce: a point blank one adds 0, not its 1 damage', () => {
    const r1 = MAP.rounds[0];
    // one high pounce of 23 and five point blank ones: 23, not 28 (and Dave's two: nothing, not 2)
    expect(r1.skill.get(C)).toEqual({ dps_landed: 1, pounce_damage_high: 23 });
    expect(r1.skill.get(D)).toBeUndefined();
    expect(MAP.rounds[2].skill.get(A)).toEqual({ tank_rocks_landed: 1 });
    // the row still counts every landed pounce
    expect(r1.byPlayer.get(C)?.fields.pounces_landed).toBe(6);
  });

  it('LIVESTAT totals of a map cut short: a key no line carries is not stated, not a zero', () => {
    // the 10 second line's subset: no clears, insta_clears, pounce_damage_high or tongue_clears (match 1479)
    const live = [C, D].map((id) => `L 12/13/2026 - 05:58:40: PUG 6400cd5d65812f501459437c55f346eb LIVESTAT steamid=${id} hp=80 ck=${id === C ? 15 : 41} sidmg=${id === C ? 1231 : 496} sikill=${id === C ? 5 : 4} ff=${id === C ? 0 : 1} rev=${id === C ? 1 : 0} tank_damage=${id === C ? 1488 : 1456} damage_as_si=0 tank_punches=0 boomer_spawns=0 boom_successes=0 boomed_vomit=0 boomed_proxy=0 skeets=0 team_skeets=0 skeets_hurt=0 skeet_assists=0 boomer_pops=${id === C ? 2 : 0} crowns=0 rock_skeets=0 dps_landed=0 biles_landed=0 survivors_biled=0 lseq=1.9 mac=ab12cd34`)
      .concat([A, B].map((id) => `LIVESTAT steamid=${id} hp=-1 ck=0 sidmg=0 sikill=0 ff=0 rev=0 tank_damage=0 damage_as_si=${id === A ? 193 : 35} tank_punches=0 boomer_spawns=0 boom_successes=0 boomed_vomit=0 boomed_proxy=0 skeets=0 team_skeets=0 skeets_hurt=0 skeet_assists=0 boomer_pops=0 crowns=0 rock_skeets=0 dps_landed=0 biles_landed=0 survivors_biled=0`));
    const parsed = parseLegacyStatLines(live);
    expect(parsed.totalsKeys.has('clears')).toBe(false);
    expect(parsed.totalsKeys.has('boomer_pops')).toBe(true);
    const half2 = pick(2).records;
    // read as zeros, the unstated keys are mismatches from 0: the fault this fixes
    const asZero = compareStage5Parity({ records: half2, legacy: parsed.totals });
    expect(asZero.mismatched.map((i) => `${i.name} ${i.key}`).sort()).toEqual(['Alice tank_rocks_landed', 'Carol clears', 'Carol tongue_clears', 'Dave clears']);
    const r = compareStage5Parity({ records: half2, legacy: parsed.totals, stated: parsed.totalsKeys });
    expect(r.mismatched).toEqual([]);
    expect(r.verdict).toBe('parity');
    expect(r.notComparable.filter((n) => /not stated/.test(n.note)).map((n) => [n.key, n.legacy, n.record])).toEqual([['clears', null, 2], ['tank_rocks_landed', null, 1], ['tongue_clears', null, 1]]);
    expect(formatStage5Parity(r)).toContain('  clears: legacy not stated, record total 2  [no legacy line given carries this key');
    // a stated key is still compared, and a difference in it still found
    const wrong = new Map(parsed.totals);
    wrong.set(C, { ...wrong.get(C), boomer_pops: 0 });
    expect(compareStage5Parity({ records: half2, legacy: wrong, stated: parsed.totalsKeys }).mismatched.map((i) => `${i.name} ${i.key}`)).toEqual(['Carol boomer_pops']);
    // ROUND_STAT lines carry nonzero keys only and are never read through `stated`
    expect(parseLegacyStatLines(BLOCK2).totalsKeys.size).toBe(0);
  });

  it('tongue_clears is bounded: a kill within the release grace is a legacy credit the record cannot see', () => {
    const sel = pick(2);
    const more = new Map(sel.legacy);
    more.set(D, { ...more.get(D), tongue_clears: 1 }); // Dave killed the smoker a moment after his damage broke the tongue
    const r = compareStage5Parity({ records: sel.records, legacy: more });
    expect(r.verdict).toBe('parity');
    expect(r.knownDifferences).toEqual([{ steamid: D, name: 'Dave', key: 'tongue_clears', legacy: 1, record: 0, source: 'skill_frames', note: expect.stringMatching(/^legacy also credits whoever kills the smoker within 2 seconds/) }]);
    const less = new Map(sel.legacy);
    less.set(C, { ...less.get(C), tongue_clears: 0 });
    expect(compareStage5Parity({ records: sel.records, legacy: less }).mismatched.map((i) => `${i.name} ${i.key}`)).toEqual(['Carol tongue_clears']);
  });

  describe('scripts/mapi-stage5-parity.ts on the record of both halves', () => {
    let dir = '';
    beforeAll(() => {
      dir = mkdtempSync(join(tmpdir(), 'mapi-parity-map-'));
      writeFileSync(join(dir, 'map.mapirec'), mapBuffer());
      writeFileSync(join(dir, 'log.txt'), BLOCK1 + BLOCK2);
    });
    afterAll(() => { rmSync(dir, { recursive: true, force: true }); });
    const run = (...a: string[]) => spawnSync('npx', ['tsx', 'scripts/mapi-stage5-parity.ts', '--record', join(dir, 'map.mapirec'), '--legacy', join(dir, 'log.txt'), ...a], { encoding: 'utf8', cwd: join(__dirname, '..') });

    it('--round-stat 1, 2 and all are parity; the round compared is named', () => {
      const one = run('--round-stat', '1');
      expect(one.stderr).toBe('');
      expect(one.stdout).toContain('legacy lines: SKILL 0, STAT 0, LIVESTAT 0, ROUND_STAT 8 in 2 block(s)\nverdict: parity\n');
      expect(one.stdout).toContain('  compared: ROUND_STAT block 1 (half 1) with round 0 (half 1, round_end)');
      expect(one.stdout).toContain('known differences: 1');
      expect(one.status).toBe(0);
      const two = run('--round-stat', '2');
      expect(two.stdout).toContain('verdict: parity');
      expect(two.stdout).toContain('  compared: ROUND_STAT block 2 (half 2) with round 2 (half 2, round_end)');
      expect(two.status).toBe(0);
      const all = run('--round-stat', 'all');
      expect(all.stdout).toContain('verdict: parity');
      expect(all.stdout).toContain('  compared: all 2 ROUND_STAT block(s) added up, with 2 counted round(s)');
      expect(all.status).toBe(0);
    }, 60_000);

    it('--record-round forces a round; bad choices are usage errors', () => {
      const forced = run('--round-stat', '1', '--record-round', '2', '--json');
      expect(forced.status).toBe(1);
      expect(JSON.parse(forced.stdout).warnings[0]).toBe('ROUND_STAT block 1 names half 1, the chosen round 2 (half 2, round_end) does not: compared as asked');
      const none = run('--round-stat', '3');
      expect(none.status).toBe(64);
      expect(none.stderr).toContain('the legacy text has 2 ROUND_STAT block(s), no block 3');
      expect(run('--record-round', '1').status).toBe(64);
      expect(run('--round-stat', 'all', '--record-round', '1').status).toBe(64);
      expect(run('--round-stat', '0').status).toBe(64);
      expect(run('--round-stat', '1', '--record-round', '9').stderr).toContain('no counted round 9; counted rounds: 1 = round 0 (half 1, round_end); 2 = round 2 (half 2, round_end)');
    }, 60_000);
  });
});

describe('boomer_pops beside bile that was not the boomer\'s (final review fixes)', () => {
  const EXPLODE_ROW = 'record 0x1709 record.boomer_explode tick:u32 seq:u32 boomer:handle killer:handle splashed:u8 shoved:u8';
  const explode = (tick: number, boomer: number, killer: number, splashed: number) =>
    frame(0x1709, new RecBytes().u32(tick).u32(tick).u32(boomer).u32(killer).u8(splashed).u8(0).bytes());
  const pop = (tick: number, survivor: number, boomer: number) => s5('record.skill_boomer_pop', tick, { survivor, boomer, shoves: 0, alive_ticks: 90 });
  /** Bob pops Dave with nobody covered. Alice pops Carol while Dave's earlier bile is still on Bob: the game's count
   *  says splashed, the record's writer says pop (it was not Carol's bile), the legacy detector says no pop. */
  const half = (extra: Buffer[] = []) => projectStage5(readMapiRecord(buildStage5Record({
    schema: `${STAGE5_TEST_SCHEMA}\n${EXPLODE_ROW}`,
    frames: [
      who(ALICE, A, 2, 'Alice'), who(BOB, B, 2, 'Bob'), who(CAROL, C, 3, 'Carol'), who(DAVE, D, 3, 'Dave'),
      roundStart(1000, 0), phase(1000, 4, 2),
      explode(1800, DAVE, BOB, 0), pop(1800, BOB, DAVE),
      explode(2000, CAROL, ALICE, 1), pop(2000, ALICE, CAROL),
      ...extra,
      row(3000, ALICE, 2, { common_kills: 4, boomer_pops: 1 + extra.length / 2 }),
      row(3000, BOB, 2, { common_kills: 6, boomer_pops: 1 }),
      row(3000, CAROL, 3, {}),
      row(3000, DAVE, 3, {}),
      s5('record.round_stats', 3000, { cause: STATS_CAUSE.round_end, players: 4, round_ticks: 2001, common_kills: 10 }),
      roundEnd(3000), phase(3000, 7, 4),
    ],
  })));
  const legacy = (alicePops: number, bobPops = 1) => parseLegacyStatLines(`
ROUND_STAT half=1 steamid=${A} ck=4${alicePops ? ` boomer_pops=${alicePops}` : ''}
ROUND_STAT half=1 steamid=${B} ck=6${bobPops ? ` boomer_pops=${bobPops}` : ''}
ROUND_STATS_END half=1 players=2 sd=1
`).rounds[0].players;

  it('the record keeps both pops; the one beside splashed 1 is left out of the compared number', () => {
    const R = half();
    expect(R.problems).toEqual([]);
    expect(R.skill.live.get(A)).toEqual({ boomer_pops: 1, boomer_pops_beside_bile: 1 });
    expect(PARITY_RECORD_ONLY_KEYS).toContain('boomer_pops_beside_bile');
    const r = compareStage5Parity({ records: [R], legacy: legacy(0) });
    expect(r.verdict).toBe('parity');
    expect(r.mismatched).toEqual([]);
    expect(r.knownDifferences).toEqual([]);
    expect(r.matched.find((i) => i.steamid === B && i.key === 'boomer_pops')).toEqual({ steamid: B, name: 'Bob', key: 'boomer_pops', legacy: 1, record: 1, source: 'skill_frames' });
    // Alice: legacy 0, compared record 0. Nothing to list as a pair; the pop is named as record only
    expect(r.matched.find((i) => i.steamid === A && i.key === 'boomer_pops')).toBeUndefined();
    expect(r.recordOnly).toEqual([{ key: 'boomer_pops_beside_bile', record: 1 }]);
    expect(formatStage5Parity(r)).toContain('record only: boomer_pops_beside_bile=1');
  });

  it('a second, clean pop by the same player still compares exactly, with the note', () => {
    const R = half([explode(2400, DAVE, ALICE, 0), pop(2400, ALICE, DAVE)]);
    expect(R.problems).toEqual([]);
    expect(R.skill.live.get(A)).toEqual({ boomer_pops: 2, boomer_pops_beside_bile: 1 });
    const r = compareStage5Parity({ records: [R], legacy: legacy(1) });
    expect(r.verdict).toBe('parity');
    expect(r.matched.find((i) => i.steamid === A && i.key === 'boomer_pops')).toEqual({
      steamid: A, name: 'Alice', key: 'boomer_pops', legacy: 1, record: 1, source: 'skill_frames',
      note: expect.stringMatching(/^1 pop\(s\) beside another source's bile left out: l4d2_skill_detect refuses a pop while boomer_exploded says splashedbile/),
    });
  });

  it('a legacy count the left out pop cannot explain is still a mismatch, and says what was left out', () => {
    // legacy claims a pop for Alice: the detector cannot have given one beside splashedbile, so this is a real difference
    const r = compareStage5Parity({ records: [half()], legacy: legacy(1) });
    expect(r.verdict).toBe('mismatch');
    expect(r.mismatched).toEqual([{
      steamid: A, name: 'Alice', key: 'boomer_pops', legacy: 1, record: 0, source: 'skill_frames',
      note: expect.stringMatching(/^1 pop\(s\) beside another source's bile left out/),
    }]);
  });

  it('the other direction is not hidden: a legacy pop the record does not have is a mismatch', () => {
    // his vomit landed only on survivors who were covered already and whose bile ran out before he died: the record
    // writes no pop, the legacy detector gives one. Nothing in the record marks it.
    const r = compareStage5Parity({ records: [half()], legacy: legacy(0, 2) });
    expect(r.verdict).toBe('mismatch');
    expect(r.mismatched).toEqual([{ steamid: B, name: 'Bob', key: 'boomer_pops', legacy: 2, record: 1, source: 'skill_frames' }]);
  });
});
