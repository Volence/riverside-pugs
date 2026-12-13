import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { HANDLE_NONE, parseMapiSchema, readMapiRecord } from '../src/mapiRecord.js';
import {
  CLASS_KIND, PIN_END_REASON, PIN_KIND, SKILL_WEAPON, STATS_CAUSE, USERCMD_FLAG, checkStage5Schema, type Stage5AnyFrame, type Stage5Fields,
} from '../src/mapiStage5.js';
import { compareRecordWithPug } from '../src/mapiShadowCompare.js';
import { MemoryShadowStore, SHADOW_ROUTE, mapiShadowRoutes } from '../src/mapiShadowIngest.js';
import { SqliteShadowStore } from '../src/mapiShadowStore.js';
import {
  STAGE5_INSTA_CLEAR_SECONDS, STAGE5_POPS_BESIDE_BILE, STAGE5_RAW_FAKE_LOSS_BUILDS, STAGE5_ROUND_RULE_BUILDS, projectStage5, stage5BuildRule,
  stage5FakeLossRule, stage5LegacyInstaClear, stage5LegacyPounceDamage, stage5LegacyTongueClear, stage5PopBesideBile, stage5ReportSection,
  stage5RoundSlice, stage5RowCounters, stage5SkillCredits, stage5TicksToSeconds,
  type Stage5Options, type Stage5Summary,
} from '../src/mapiStage5Shadow.js';
import { RecBytes, frame, playerIdentity, roundEnd, roundStart } from './helpers/mapiRecordBuild.js';
import { STAGE5_TEST_SCHEMA, buildStage5Record, overflow, phase, s5 } from './helpers/mapiStage5Build.js';

/**
 * The shadow projection of the Stage 5 stat stream: stat rounds, the rows of
 * departed players, pin intervals, usercmd window summaries. The frame order
 * in every scenario is the writer's (stage5_round_rules.h): player rows, then
 * record.round_stats, then the record's own round_end frame.
 */

const DIR = join(__dirname, 'fixtures/mapiRecord/stage5');

// entity handles (slot in the low bits, as the game's are) and SteamID64s
const ALICE = 0x00100001, BOB = 0x00100002, CAROL = 0x00100003, DAVE = 0x00100004, BOT = 0x00100005;
const ERIN = 0x00200002, FRANK = 0x00300002, BOB2 = 0x00400002;
const SID = { alice: '76561198000000001', bob: '76561198000000002', carol: '76561198000000003', dave: '76561198000000004', erin: '76561198000000005', frank: '76561198000000006' };
const who = (tick: number, player: number, steam: string | null, team: number, name: string, cause = 2) =>
  playerIdentity(tick, { player, steamId64: steam ? BigInt(steam) : 0n, bot: steam === null, team, name, cause });
const ROSTER = [who(900, ALICE, SID.alice, 2, 'Alice', 1), who(900, BOB, SID.bob, 2, 'Bob', 1), who(900, CAROL, SID.carol, 3, 'Carol', 1), who(900, DAVE, SID.dave, 3, 'Dave', 1), who(900, BOT, null, 3, 'Hunter', 1)];

type Row = Partial<Stage5Fields<'record.player_round_stats'>>;
const row = (tick: number, player: number, cause: number, f: Row = {}) =>
  s5('record.player_round_stats', tick, { player, slot: player & 0xff, team: player === CAROL || player === DAVE || player === BOT ? 3 : 2, cause, ...f });
const totals = (tick: number, cause: number, players: number, f: Partial<Stage5Fields<'record.round_stats'>> = {}) =>
  s5('record.round_stats', tick, { cause, players, round_ticks: 1, ...f });
const pinStart = (tick: number, kind: number, attacker: number, victim: number, cls: number = CLASS_KIND.hunter) =>
  s5('record.pin_start', tick, { kind, attacker, victim, attacker_class: cls });
const pinEnd = (tick: number, kind: number, attacker: number, victim: number, start: number, reason: number, by = HANDLE_NONE, f: Partial<Stage5Fields<'record.pin_end'>> = {}) =>
  s5('record.pin_end', tick, { kind, attacker, victim, attacker_class: CLASS_KIND.hunter, reason, by, start_tick: start, length_ticks: tick - start, ...f });
const project = (frames: Buffer[], end: boolean | number = true): Stage5Summary => projectStage5(readMapiRecord(buildStage5Record({ frames: [...ROSTER, ...frames], end })));
const counters = (m: Map<string, Record<string, number>>) => Object.fromEntries([...m].sort(([a], [b]) => a.localeCompare(b)));

/** One whole map half with every kind of fact, rows that agree with the frames, and a stretch after the round. */
function storyFrames(): Buffer[] {
  return [
    roundStart(1000, 0), phase(1000, 2),
    // ready-up: counted by the stat round, not live
    s5('record.skill_skeet', 1100, { shooter: ALICE, hunter: CAROL, weapon: SKILL_WEAPON.shotgun, shots: 1, damage: 250 }),
    phase(1200, 4, 2),
    s5('record.skill_skeet', 1300, { shooter: ALICE, hunter: CAROL, weapon: SKILL_WEAPON.shotgun, shots: 1, damage: 250 }),
    s5('record.skill_skeet_hurt', 1400, { shooter: BOB, hunter: DAVE, weapon: SKILL_WEAPON.sniper, shots: 1, damage: 90, team: 1 }),
    s5('record.skill_skeet_assist', 1400, { hunter: DAVE, helper: ALICE, shooter: BOB, shots: 2, damage: 60 }),
    s5('record.skill_deadstop', 1500, { survivor: ALICE, hunter: DAVE }),
    s5('record.skill_special_shoved', 1500, { survivor: ALICE, special: DAVE, special_class: CLASS_KIND.hunter }),
    pinStart(1600, PIN_KIND.pounce, CAROL, BOB),
    s5('record.skill_hunter_high_pounce', 1600, { hunter: CAROL, survivor: BOB, damage: 20, calc_damage: 20.6, distance: 900, height: 450, high: 1 }),
    pinEnd(1700, PIN_KIND.pounce, CAROL, BOB, 1600, PIN_END_REASON.cleared_by_shove, ALICE),
    s5('record.skill_special_clear', 1700, { clearer: ALICE, pinner: CAROL, victim: BOB, pinner_class: CLASS_KIND.hunter, since_pin_ticks: 100, since_grab_ticks: -1, shove: 1, instant: 0 }),
    s5('record.skill_boomer_pop', 1800, { survivor: BOB, boomer: DAVE, shoves: 1, alive_ticks: 400 }),
    s5('record.skill_vomit_landed', 1900, { boomer: DAVE, survivors: 3, start_tick: 1600 }),
    s5('record.skill_witch_crown', 1950, { survivor: ALICE, witch: 0x00000300, damage: 1000 }),
    // the 30 s checkpoint: running totals, replaced by the closing rows
    row(2000, ALICE, STATS_CAUSE.checkpoint, { common_kills: 10, special_damage: 500, special_kills: 2, skeets: 2, deadstops: 1, clears: 1, skeet_assists: 1 }),
    row(2000, BOB, STATS_CAUSE.checkpoint, { common_kills: 4, special_damage: 90, special_kills: 1, boomer_pops: 1, pounces_eaten: 1, dps_eaten: 1, pinned_ticks: 100 }),
    row(2000, CAROL, STATS_CAUSE.checkpoint, { damage_as_infected: 20, skeeted: 2, pounces_landed: 1, dps_landed: 1, pin_ticks: 100 }),
    row(2000, DAVE, STATS_CAUSE.checkpoint, { deadstopped: 1, boom_successes: 1, boom_attempts: 1 }),
    totals(2000, STATS_CAUSE.checkpoint, 4, { common_kills: 14, special_damage: 590, special_kills: 3, damage_as_infected: 20, pins: 1 }),
    s5('record.skill_rock_eaten', 2500, { tank: DAVE, survivor: ALICE }),
    s5('record.skill_rock_skeeted', 2600, { attacker: BOB, tank: DAVE, melee: 0, fold: 1 }),
    // round end: rows, totals, then the record's round_end frame
    row(3000, ALICE, STATS_CAUSE.round_end, { common_kills: 25, special_damage: 700, special_kills: 3, ff_damage: 12, revives_given: 1, tank_damage: 1500, skeets: 2, deadstops: 1, clears: 1, skeet_assists: 1 }),
    row(3000, BOB, STATS_CAUSE.round_end, { common_kills: 9, special_damage: 190, special_kills: 2, tank_damage: 800, incaps: 1, boomer_pops: 1, pounces_eaten: 1, dps_eaten: 1, pinned_ticks: 100 }),
    row(3000, CAROL, STATS_CAUSE.round_end, { damage_as_infected: 75, skeeted: 2, pounces_landed: 1, dps_landed: 1, pin_ticks: 100 }),
    row(3000, DAVE, STATS_CAUSE.round_end, { damage_as_infected: 140, deadstopped: 1, boom_successes: 1, boom_attempts: 2, rocks_landed: 1 }),
    totals(3000, STATS_CAUSE.round_end, 4, { round_ticks: 2001, common_kills: 34, special_damage: 890, special_kills: 5, ff_damage: 12, tank_damage: 2300, damage_as_infected: 215, incaps: 1, pins: 1 }),
    roundEnd(3000), phase(3000, 7, 4),
    // between the rounds: written, counted nowhere
    s5('record.skill_deadstop', 3100, { survivor: BOB, hunter: CAROL }),
  ];
}

describe('a whole half: skill counts, rows and totals', () => {
  const p = project(storyFrames());

  it('finds one counted round, closed at the round end, and the stretch after it', () => {
    expect(p.present).toBe(true);
    expect(p.whole).toBe(true);
    expect(p.problems).toEqual([]);
    expect(p.rounds.map((r) => [r.index, r.half, r.round, r.startTick, r.counted, r.closed, r.closeTick])).toEqual([
      [0, 0, 1, 1000, true, 'round_end', 3000],
      [1, null, null, null, false, 'quiet', null],
    ]);
    expect(p.rounds[0].totalsCause).toBe('round_end');
    expect(p.rounds[0].totals?.common_kills).toBe(34);
    expect(p.rounds[0].pinsBegun).toBe(1);
  });

  it('the closing rows replace the checkpoint rows: one row a player, the final numbers', () => {
    const r = p.rounds[0];
    expect(r.rows.map((x) => [x.player.name, x.causeName, x.fields.common_kills, x.fields.special_damage])).toEqual([
      ['Alice', 'round_end', 25, 700], ['Bob', 'round_end', 9, 190], ['Carol', 'round_end', 0, 0], ['Dave', 'round_end', 0, 0],
    ]);
    expect(r.rows.every((x) => !x.departed)).toBe(true);
    expect(r.byPlayer.get(SID.alice)?.fields.tank_damage).toBe(1500);
    expect(counters(p.rowTotals)).toEqual({
      [SID.alice]: { sidmg: 700, sikill: 3, ck: 25, ff: 12, rev: 1, tank_damage: 1500, damage_as_si: 0, boom_successes: 0 },
      [SID.bob]: { sidmg: 190, sikill: 2, ck: 9, ff: 0, rev: 0, tank_damage: 800, damage_as_si: 0, boom_successes: 0 },
      [SID.carol]: { sidmg: 0, sikill: 0, ck: 0, ff: 0, rev: 0, tank_damage: 0, damage_as_si: 75, boom_successes: 0 },
      [SID.dave]: { sidmg: 0, sikill: 0, ck: 0, ff: 0, rev: 0, tank_damage: 0, damage_as_si: 140, boom_successes: 1 },
    });
  });

  it('counts skills per player in the legacy keys, the way pug-stats.inc counts the forwards', () => {
    expect(counters(p.skill.round)).toEqual({
      [SID.alice]: { skeets: 2, skeets_shotgun: 2, skeet_assists: 1, deadstops: 1, special_shoves: 1, clears: 1, crowns: 1 },
      // a hurt skeet is a skeet (team here), with its weapon column and skeets_hurt
      [SID.bob]: { team_skeets: 1, skeets_sniper: 1, skeets_hurt: 1, boomer_pops: 1, rock_skeets: 1 },
      [SID.carol]: { times_skeeted: 2, dps_landed: 1, pounce_damage_high: 20 },
      [SID.dave]: { times_skeeted: 1, times_deadstopped: 1, biles_landed: 1, survivors_biled: 3, tank_rocks_landed: 1 },
    });
    expect(p.rounds[0].skill.get(SID.alice)).toEqual(p.skill.round.get(SID.alice));
  });

  it('keeps the three scopes apart: every frame, frames in a stat round, frames while live', () => {
    expect(p.phaseKnown).toBe(true);
    // the ready-up skeet is in the round, not live
    expect(p.skill.live.get(SID.alice)?.skeets).toBe(1);
    expect(p.skill.round.get(SID.alice)?.skeets).toBe(2);
    // the deadstop after the round end is in neither
    expect(p.skill.all.get(SID.bob)?.deadstops).toBe(1);
    expect(p.skill.round.get(SID.bob)?.deadstops).toBeUndefined();
    expect(p.skill.all.get(SID.carol)?.times_deadstopped).toBe(1);
    const events = p.skillEvents.map((e) => [e.frame.name.replace('record.skill_', ''), e.tick, e.round, e.inRound, e.live]);
    expect(events[0]).toEqual(['skeet', 1100, 0, true, false]);
    expect(events[1]).toEqual(['skeet', 1300, 0, true, true]);
    expect(events[events.length - 1]).toEqual(['deadstop', 3100, 1, false, false]);
    expect(p.skillEvents).toHaveLength(14);
  });

  it('a record with no phase frames has no live scope', () => {
    const q = project(storyFrames().filter((_, i) => ![1, 3, 29].includes(i)));
    expect(q.phaseKnown).toBe(false);
    expect(q.skill.live.size).toBe(0);
    expect(q.skillEvents.every((e) => e.live === null)).toBe(true);
    expect(counters(q.skill.round)).toEqual(counters(p.skill.round));
  });

  it('the tongue cases: a kill before the choke is a tongue clear, a choke cleared at once an insta clear, a self clear', () => {
    const tongue = (start: number, end: number, reason: number, by: number) => [
      pinStart(start, PIN_KIND.tongue, DAVE, BOB, CLASS_KIND.smoker),
      pinEnd(end, PIN_KIND.tongue, DAVE, BOB, start, reason, by, { attacker_class: CLASS_KIND.smoker }),
    ];
    const q = project([
      roundStart(1000, 0),
      // killed before the choke, 0.4 s after the grab: a tongue clear; the writer's instant (from the grab) is no insta clear
      ...tongue(1088, 1100, PIN_END_REASON.cleared_by_kill, ALICE),
      s5('record.skill_special_clear', 1100, { clearer: ALICE, pinner: DAVE, victim: BOB, pinner_class: CLASS_KIND.smoker, since_pin_ticks: -1, since_grab_ticks: 12, shove: 0, instant: 1 }),
      // shoved off 10 ticks (0.33 s) into the choke after a 3 s drag: an insta clear though instant is 0, and no tongue clear
      ...tongue(1110, 1200, PIN_END_REASON.cleared_by_shove, ALICE),
      s5('record.skill_special_clear', 1200, { clearer: ALICE, pinner: DAVE, victim: BOB, pinner_class: CLASS_KIND.smoker, since_pin_ticks: 10, since_grab_ticks: 90, shove: 1, instant: 0 }),
      // the tongue broke from damage before the choke and the smoker lived: a clear, no tongue clear
      ...tongue(1210, 1250, PIN_END_REASON.cleared_by_damage, ALICE),
      s5('record.skill_special_clear', 1250, { clearer: ALICE, pinner: DAVE, victim: BOB, pinner_class: CLASS_KIND.smoker, since_pin_ticks: -1, since_grab_ticks: 40, shove: 0, instant: 0 }),
      s5('record.skill_smoker_self_clear', 1300, { survivor: BOB, smoker: DAVE, shove: 1, damage: 0 }),
      s5('record.skill_tongue_cut', 1400, { survivor: BOB, smoker: DAVE }),
      s5('record.skill_witch_draw_crown', 1500, { survivor: BOB, witch: 0x300, final_damage: 600, chip: 400 }),
      s5('record.skill_hunter_high_pounce', 1600, { hunter: CAROL, survivor: BOB, damage: 3, calc_damage: 3.4, distance: 370, height: 20, high: 0 }),
      s5('record.skill_vomit_landed', 1700, { boomer: DAVE, survivors: 0 }),
      s5('record.skill_boomer_pop_stop', 1800, { survivor: ALICE, boomer: DAVE, already_hit: 1, vomit_ticks: 20 }),
      s5('record.skill_bhop_streak', 1900, { survivor: ALICE, streak: 4, top_speed: 310.5, start_tick: 1850 }),
      s5('record.skill_car_alarm', 2000, { survivor: BOB, infected: HANDLE_NONE, reason: 1, car: 0x400 }),
      s5('record.skill_car_alarm', 2001, { survivor: HANDLE_NONE, infected: DAVE, reason: 4, car: 0x401 }),
      s5('record.skill_skeet', 2100, { shooter: BOB, hunter: BOT, weapon: SKILL_WEAPON.melee }),
      s5('record.skill_skeet', 2200, { shooter: BOB, hunter: BOT, weapon: SKILL_WEAPON.other }),
    ], false);
    expect(counters(q.skill.all)).toEqual({
      [SID.alice]: { clears: 3, tongue_clears: 1, insta_clears: 1, boomer_pop_stops: 1, bhop_streaks: 1 },
      [SID.bob]: { self_clears: 1, tongue_cuts: 1, draw_crowns: 1, car_alarms: 1, skeets: 2, skeets_melee: 1 },
      // a low pounce from inside the damage range still adds its formula damage, a vomit that hit nobody adds nothing
      [SID.carol]: { pounce_damage_high: 3 },
      'bot:0x00100005': { times_skeeted: 2 },
    });
    expect(q.players.get('bot:0x00100005')).toEqual({ key: 'bot:0x00100005', steamId64: null, bot: true, name: 'Hunter' });
  });

  it('every skill row has a credit rule, and the none handle is credited to nobody', () => {
    expect(stage5SkillCredits({ id: 0x2b04, name: 'record.skill_deadstop', index: 1, v: { tick: 1, seq: 1, survivor: HANDLE_NONE, hunter: 7 } })).toEqual([{ handle: 7, key: 'times_deadstopped', n: 1 }]);
    expect(stage5SkillCredits({ id: 0x2c10, name: 'record.pin_start', index: 1, v: { tick: 1, seq: 1, kind: 1, attacker: 1, victim: 2, attacker_class: 3 } })).toEqual([]);
    expect(Object.keys(stage5RowCounters({} as never)).sort()).toEqual(['boom_successes', 'ck', 'damage_as_si', 'ff', 'rev', 'sidmg', 'sikill', 'tank_damage']);
  });
});

describe('departed players and a reused client slot', () => {
  const upTo = (extra: Buffer[], end: boolean | number = true) => project([
    roundStart(1000, 0),
    row(2000, ALICE, STATS_CAUSE.checkpoint, { common_kills: 10 }),
    row(2000, BOB, STATS_CAUSE.checkpoint, { common_kills: 5, special_damage: 100 }),
    totals(2000, STATS_CAUSE.checkpoint, 2, { common_kills: 15, special_damage: 100 }),
    ...extra,
  ], end);

  it('the player_left row replaces the checkpoint row of the same handle and is counted once, beside the slot\'s new player', () => {
    const p = upTo([
      who(2400, BOB, SID.bob, 0, 'Bob', 3), // Bob's disconnect
      who(2500, ERIN, SID.erin, 2, 'Erin'),
      // written when Erin is first counted: Bob's row at the moment of leaving (one more kill since the checkpoint)
      row(2600, BOB, STATS_CAUSE.player_left, { common_kills: 6, special_damage: 100 }),
      row(3000, ALICE, STATS_CAUSE.round_end, { common_kills: 20 }),
      row(3000, ERIN, STATS_CAUSE.round_end, { common_kills: 3, special_damage: 40 }),
      totals(3000, STATS_CAUSE.round_end, 2, { common_kills: 29, special_damage: 140 }),
      roundEnd(3000),
    ]);
    expect(p.problems).toEqual([]);
    const r = p.rounds[0];
    expect(r.rows.map((x) => [x.player.name, x.handle, x.slot, x.causeName, x.departed, x.fields.common_kills])).toEqual([
      ['Bob', BOB, 2, 'player_left', true, 6],
      ['Alice', ALICE, 1, 'round_end', false, 20],
      ['Erin', ERIN, 2, 'round_end', false, 3],
    ]);
    // 6, not 5 + 6: the checkpoint row of the same handle was replaced, never added
    expect(r.byPlayer.get(SID.bob)).toMatchObject({ rows: 1, fields: { common_kills: 6, special_damage: 100 } });
    expect(r.byPlayer.get(SID.erin)?.fields.common_kills).toBe(3);
    expect([...r.byPlayer.values()].reduce((n, e) => n + e.fields.common_kills, 0)).toBe(29);
    expect(r.totals?.players).toBe(2);
    expect(p.rowTotals.get(SID.bob)?.ck).toBe(6);
    expect(p.rowTotals.get(SID.erin)?.ck).toBe(3);
  });

  it('three players through one slot in one round: two player_left rows, each once', () => {
    const p = upTo([
      who(2500, ERIN, SID.erin, 2, 'Erin'),
      row(2600, BOB, STATS_CAUSE.player_left, { common_kills: 6, special_damage: 100 }),
      row(2700, ALICE, STATS_CAUSE.checkpoint, { common_kills: 14 }),
      row(2700, ERIN, STATS_CAUSE.checkpoint, { common_kills: 2 }),
      totals(2700, STATS_CAUSE.checkpoint, 2, { common_kills: 22, special_damage: 100 }),
      who(2800, FRANK, SID.frank, 2, 'Frank'),
      row(2900, ERIN, STATS_CAUSE.player_left, { common_kills: 4 }),
      row(3000, ALICE, STATS_CAUSE.round_end, { common_kills: 20 }),
      row(3000, FRANK, STATS_CAUSE.round_end, { common_kills: 1 }),
      totals(3000, STATS_CAUSE.round_end, 2, { common_kills: 31, special_damage: 100 }),
      roundEnd(3000),
    ]);
    expect(p.problems).toEqual([]);
    expect(p.rounds[0].rows.map((x) => [x.player.name, x.causeName, x.fields.common_kills])).toEqual([
      ['Bob', 'player_left', 6], ['Erin', 'player_left', 4], ['Alice', 'round_end', 20], ['Frank', 'round_end', 1],
    ]);
    expect(counters(p.rowTotals)[SID.erin].ck).toBe(4);
  });

  it('a person who reconnects into the slot has two handles: the two rows are summed, each read once', () => {
    const p = upTo([
      who(2500, BOB2, SID.bob, 2, 'Bob'),
      row(2600, BOB, STATS_CAUSE.player_left, { common_kills: 6, special_damage: 100 }),
      row(3000, ALICE, STATS_CAUSE.round_end, { common_kills: 20 }),
      row(3000, BOB2, STATS_CAUSE.round_end, { common_kills: 7, special_damage: 30 }),
      totals(3000, STATS_CAUSE.round_end, 2, { common_kills: 33, special_damage: 130 }),
      roundEnd(3000),
    ]);
    expect(p.problems).toEqual([]);
    expect(p.rounds[0].rows).toHaveLength(3);
    expect(p.rounds[0].byPlayer.get(SID.bob)).toMatchObject({ rows: 2, fields: { common_kills: 13, special_damage: 130 } });
    expect(p.rowTotals.get(SID.bob)).toMatchObject({ ck: 13, sidmg: 130 });
  });

  it('a departed player whose slot stayed free is written with the round\'s rows, and the id survives the disconnect frame', () => {
    const p = upTo([
      playerIdentity(2400, { player: BOB, steamId64: 0n, team: 0, cause: 3, name: '' }), // a disconnect frame without the id
      row(3000, ALICE, STATS_CAUSE.round_end, { common_kills: 20 }),
      row(3000, BOB, STATS_CAUSE.round_end, { common_kills: 6, special_damage: 100 }),
      totals(3000, STATS_CAUSE.round_end, 2, { common_kills: 26, special_damage: 100 }),
      roundEnd(3000),
    ]);
    expect(p.problems).toEqual([]);
    expect(p.rounds[0].rows.map((x) => [x.player.key, x.departed])).toEqual([[SID.alice, false], [SID.bob, false]]);
  });

  it('the next round starts from nothing: nothing of the departed player carries over', () => {
    const p = upTo([
      who(2500, ERIN, SID.erin, 2, 'Erin'),
      row(2600, BOB, STATS_CAUSE.player_left, { common_kills: 6, special_damage: 100 }),
      row(3000, ALICE, STATS_CAUSE.round_end, { common_kills: 20 }),
      row(3000, ERIN, STATS_CAUSE.round_end, { common_kills: 3 }),
      totals(3000, STATS_CAUSE.round_end, 2, { common_kills: 29, special_damage: 100 }),
      roundEnd(3000),
      roundStart(4000, 1),
      row(5000, ERIN, STATS_CAUSE.round_end, { common_kills: 8 }),
      totals(5000, STATS_CAUSE.round_end, 1, { common_kills: 8 }),
      roundEnd(5000),
    ]);
    expect(p.problems).toEqual([]);
    expect(p.rounds.map((r) => [r.half, r.closed, r.rows.length])).toEqual([[0, 'round_end', 3], [1, 'round_end', 1]]);
    expect(p.rounds[1].byPlayer.has(SID.bob)).toBe(false);
    expect(counters(p.rowTotals)[SID.erin].ck).toBe(11);
    expect(counters(p.rowTotals)[SID.bob].ck).toBe(6);
  });

  it('totals that count a player twice, or leave the departed one out, are reported', () => {
    const tail = (ck: number, players = 2) => [
      who(2500, ERIN, SID.erin, 2, 'Erin'),
      row(2600, BOB, STATS_CAUSE.player_left, { common_kills: 6, special_damage: 100 }),
      row(3000, ALICE, STATS_CAUSE.round_end, { common_kills: 20 }),
      row(3000, ERIN, STATS_CAUSE.round_end, { common_kills: 3 }),
      totals(3000, STATS_CAUSE.round_end, players, { common_kills: ck, special_damage: 100 }),
      roundEnd(3000),
    ];
    expect(upTo(tail(29)).problems).toEqual([]);
    // Bob's checkpoint 5 added on top of the final 6
    expect(upTo(tail(34)).problems).toEqual(['round 0 (half 1): record.round_stats (round_end, tick 3000) common_kills is 34, the rows in force sum to 29']);
    // Bob dropped from the totals
    expect(upTo(tail(23)).problems[0]).toMatch(/common_kills is 23, the rows in force sum to 29/);
    expect(upTo(tail(29, 3)).problems).toEqual(['round 0 (half 1): record.round_stats (round_end, tick 3000) says 3 player rows came before it, the file has 2']);
  });

  it('a row after the same handle\'s player_left row is reported and still read once', () => {
    const p = upTo([
      row(2600, BOB, STATS_CAUSE.player_left, { common_kills: 6, special_damage: 100 }),
      row(3000, ALICE, STATS_CAUSE.round_end, { common_kills: 20 }),
      row(3000, BOB, STATS_CAUSE.round_end, { common_kills: 7, special_damage: 100 }),
      totals(3000, STATS_CAUSE.round_end, 2, { common_kills: 27, special_damage: 100 }),
      roundEnd(3000),
    ]);
    expect(p.problems).toHaveLength(1);
    expect(p.problems[0]).toMatch(/a row of handle 0x00100002 follows its player_left row/);
    expect(p.rounds[0].byPlayer.get(SID.bob)).toMatchObject({ rows: 1, fields: { common_kills: 7 } });
  });

  it('saturated sums: a total stops at its field\'s largest value', () => {
    const p = project([
      roundStart(1000, 0),
      row(3000, ALICE, STATS_CAUSE.round_end, { common_kills: 40000 }),
      row(3000, BOB, STATS_CAUSE.round_end, { common_kills: 40000 }),
      totals(3000, STATS_CAUSE.round_end, 2, { common_kills: 65535 }),
      roundEnd(3000),
    ]);
    expect(p.problems).toEqual([]);
  });
});

describe('round edges', () => {
  it('a record that starts in mid round: the stretch before the first round start is a round of its own, closed after that frame', () => {
    const p = project([
      s5('record.skill_deadstop', 950, { survivor: ALICE, hunter: CAROL }),
      // the round start frame comes first, then the writer closes what was open, on the same tick
      roundStart(1000, 0),
      row(1000, ALICE, STATS_CAUSE.round_end, { deadstops: 1 }),
      row(1000, CAROL, STATS_CAUSE.round_end, { deadstopped: 1 }),
      totals(1000, STATS_CAUSE.round_end, 2),
      s5('record.skill_deadstop', 1500, { survivor: BOB, hunter: CAROL }),
      row(3000, BOB, STATS_CAUSE.round_end, { deadstops: 1 }),
      row(3000, CAROL, STATS_CAUSE.round_end, { deadstopped: 1 }),
      totals(3000, STATS_CAUSE.round_end, 2),
      roundEnd(3000),
    ]);
    expect(p.problems).toEqual([]);
    expect(p.rounds.map((r) => [r.half, r.startTick, r.counted, r.closed, r.closeTick, r.rows.length])).toEqual([
      [null, null, true, 'round_end', 1000, 2],
      [0, 1000, true, 'round_end', 3000, 2],
    ]);
    expect(p.rounds[0].skill.get(SID.alice)).toEqual({ deadstops: 1 });
    expect(p.rounds[1].skill.get(SID.bob)).toEqual({ deadstops: 1 });
  });

  it('a round the game restarts without ending is closed, then the new one begins', () => {
    const p = project([
      roundStart(1000, 0),
      s5('record.skill_deadstop', 1500, { survivor: ALICE, hunter: CAROL }),
      roundStart(2000, 0),
      row(2000, ALICE, STATS_CAUSE.round_end, { deadstops: 1 }),
      row(2000, CAROL, STATS_CAUSE.round_end, { deadstopped: 1 }),
      totals(2000, STATS_CAUSE.round_end, 2),
      s5('record.skill_deadstop', 2500, { survivor: BOB, hunter: CAROL }),
      row(3000, BOB, STATS_CAUSE.round_end, { deadstops: 1 }),
      row(3000, CAROL, STATS_CAUSE.round_end, { deadstopped: 1 }),
      totals(3000, STATS_CAUSE.round_end, 2),
      roundEnd(3000),
    ]);
    expect(p.problems).toEqual([]);
    expect(p.rounds.map((r) => [r.startTick, r.closed, r.closeTick])).toEqual([[1000, 'round_end', 2000], [2000, 'round_end', 3000]]);
  });

  it('a quiet stretch writes no totals: the round after it still begins at its round start', () => {
    const p = project([
      s5('record.skill_special_shoved', 950, { survivor: ALICE, special: CAROL, special_class: 3 }), // counts in no row
      roundStart(1000, 0),
      s5('record.skill_deadstop', 1500, { survivor: BOB, hunter: CAROL }),
      row(3000, BOB, STATS_CAUSE.round_end, { deadstops: 1 }),
      row(3000, CAROL, STATS_CAUSE.round_end, { deadstopped: 1 }),
      totals(3000, STATS_CAUSE.round_end, 2),
      roundEnd(3000),
      roundStart(4000, 1), // the second half, with nothing in it yet
    ], false);
    expect(p.problems).toEqual([]);
    expect(p.rounds.map((r) => [r.half, r.startTick, r.closed, r.rows.length])).toEqual([
      [null, null, 'quiet', 0], [0, 1000, 'round_end', 2], [1, 4000, 'open', 0],
    ]);
  });

  it('a record stopped in mid round closes with cause record_stop', () => {
    const p = project([
      roundStart(1000, 0),
      row(2500, ALICE, STATS_CAUSE.record_stop, { common_kills: 4 }),
      totals(2500, STATS_CAUSE.record_stop, 1, { common_kills: 4 }),
    ], 3);
    expect(p.problems).toEqual([]);
    expect(p.end).toEqual({ reason: 3, reasonName: 'record_stop' });
    expect(p.rounds.map((r) => [r.closed, r.totalsCause, r.closeTick])).toEqual([['record_stop', 'record_stop', 2500]]);
  });

  it('a partial file (a live feed, a crash): the round is open and its last checkpoint stands', () => {
    const p = project([
      roundStart(1000, 0),
      row(2000, ALICE, STATS_CAUSE.checkpoint, { common_kills: 10 }),
      totals(2000, STATS_CAUSE.checkpoint, 1, { common_kills: 10 }),
      row(2500, ALICE, STATS_CAUSE.checkpoint, { common_kills: 14 }),
      totals(2500, STATS_CAUSE.checkpoint, 1, { common_kills: 14 }),
    ], false);
    expect(p.status).toBe('partial');
    expect(p.whole).toBe(false);
    expect(p.problems).toEqual([]);
    expect(p.rounds).toHaveLength(1);
    expect(p.rounds[0]).toMatchObject({ closed: 'open', closeTick: null, totalsCause: 'checkpoint' });
    expect(p.rounds[0].rows.map((x) => x.fields.common_kills)).toEqual([14]);
    expect(p.rowTotals.get(SID.alice)?.ck).toBe(14);
  });

  it('an empty round writes its totals with no rows; totals between two rounds are reported', () => {
    const empty = project([roundStart(1000, 0), totals(3000, STATS_CAUSE.round_end, 0), roundEnd(3000)]);
    expect(empty.problems).toEqual([]);
    expect(empty.rounds.map((r) => [r.closed, r.rows.length])).toEqual([['round_end', 0]]);
    const stray = project([roundStart(1000, 0), totals(3000, STATS_CAUSE.round_end, 0), roundEnd(3000), totals(3100, STATS_CAUSE.checkpoint, 0)]);
    expect(stray.problems).toHaveLength(1);
    expect(stray.problems[0]).toMatch(/lies between two rounds/);
  });
});

describe('pin intervals', () => {
  it('pairs each pin_start with its pin_end and keeps the duration, the reason and who ended it', () => {
    const p = project([
      roundStart(1000, 0),
      pinStart(1100, PIN_KIND.pounce, CAROL, ALICE),
      pinStart(1150, PIN_KIND.tongue, DAVE, BOB, CLASS_KIND.smoker),
      pinEnd(1300, PIN_KIND.pounce, CAROL, ALICE, 1100, PIN_END_REASON.cleared_by_kill, BOB),
      pinEnd(1400, PIN_KIND.tongue, DAVE, BOB, 1150, PIN_END_REASON.self_clear, BOB, { choke_ticks: 90 }),
      pinStart(1500, PIN_KIND.incap, CAROL, ALICE),
      pinEnd(1900, PIN_KIND.incap, CAROL, ALICE, 1500, PIN_END_REASON.revived, BOB),
      pinStart(2000, PIN_KIND.ledge, HANDLE_NONE, BOB, 0),
      pinEnd(2100, PIN_KIND.ledge, HANDLE_NONE, BOB, 2000, PIN_END_REASON.victim_died),
      row(3000, ALICE, STATS_CAUSE.round_end, { pinned_ticks: 200, incaps: 1 }),
      row(3000, BOB, STATS_CAUSE.round_end, { pinned_ticks: 250, revives_given: 1, deaths: 1 }),
      row(3000, CAROL, STATS_CAUSE.round_end, { pin_ticks: 200 }),
      row(3000, DAVE, STATS_CAUSE.round_end, { pin_ticks: 250 }),
      totals(3000, STATS_CAUSE.round_end, 4, { incaps: 1, deaths: 1, pins: 2 }),
      roundEnd(3000),
    ]);
    expect(p.problems).toEqual([]);
    expect(p.pinFaults).toEqual([]);
    expect(p.pins.map((x) => [x.kindName, x.attacker?.name ?? null, x.victim?.name, x.startTick, x.endTick, x.lengthTicks, x.chokeTicks, x.reasonName, x.by?.name ?? null])).toEqual([
      ['pounce', 'Carol', 'Alice', 1100, 1300, 200, 0, 'cleared_by_kill', 'Bob'],
      ['tongue', 'Dave', 'Bob', 1150, 1400, 250, 90, 'self_clear', 'Bob'],
      ['incap', 'Carol', 'Alice', 1500, 1900, 400, 0, 'revived', 'Bob'],
      ['ledge', null, 'Bob', 2000, 2100, 100, 0, 'victim_died', null],
    ]);
    // the round's pin count is pounces and tongues only
    expect(p.rounds[0].pinsBegun).toBe(2);
    expect(p.pins.every((x) => !x.continued && x.round === 0)).toBe(true);
  });

  it('a body that changes hands: one hold, two intervals, counted once', () => {
    const p = project([
      roundStart(1000, 0),
      pinStart(1100, PIN_KIND.pounce, CAROL, BOB),
      // a bot takes Bob's place: the interval ends for Bob (reason other) and begins for the bot on the same tick
      pinEnd(1200, PIN_KIND.pounce, CAROL, BOB, 1100, PIN_END_REASON.other),
      pinStart(1200, PIN_KIND.pounce, CAROL, BOT),
      pinEnd(1350, PIN_KIND.pounce, CAROL, BOT, 1200, PIN_END_REASON.cleared_by_shove, ALICE),
      row(3000, BOB, STATS_CAUSE.round_end, { pinned_ticks: 100 }),
      row(3000, CAROL, STATS_CAUSE.round_end, { pin_ticks: 250 }),
      row(3000, BOT, STATS_CAUSE.round_end, { pinned_ticks: 150 }),
      totals(3000, STATS_CAUSE.round_end, 3, { pins: 1 }),
      roundEnd(3000),
    ]);
    expect(p.problems).toEqual([]);
    expect(p.pins.map((x) => [x.victim?.name, x.startTick, x.endTick, x.reasonName, x.continued])).toEqual([
      ['Bob', 1100, 1200, 'other', false], ['Hunter', 1200, 1350, 'cleared_by_shove', true],
    ]);
    expect(p.rounds[0].pinsBegun).toBe(1);
  });

  it('a new hold on the same tick as another hold\'s end is not a hand over when both ends differ, or the reason is not other', () => {
    const p = project([
      roundStart(1000, 0),
      pinStart(1100, PIN_KIND.pounce, CAROL, BOB),
      pinEnd(1200, PIN_KIND.pounce, CAROL, BOB, 1100, PIN_END_REASON.other),
      pinStart(1200, PIN_KIND.pounce, DAVE, ALICE), // another hunter, another victim
      pinEnd(1300, PIN_KIND.pounce, DAVE, ALICE, 1200, PIN_END_REASON.cleared_by_kill, BOB),
      pinStart(1300, PIN_KIND.pounce, DAVE, BOB), // the same tick, after a kill
      pinEnd(1400, PIN_KIND.pounce, DAVE, BOB, 1300, PIN_END_REASON.round_end),
    ], false);
    expect(p.pins.map((x) => x.continued)).toEqual([false, false, false]);
    expect(p.rounds[0].pinsBegun).toBe(3);
  });

  it('holds cut at the round end count in their round; a hold between two rounds counts nowhere', () => {
    const p = project([
      roundStart(1000, 0),
      pinStart(2900, PIN_KIND.tongue, DAVE, BOB, CLASS_KIND.smoker),
      pinEnd(3000, PIN_KIND.tongue, DAVE, BOB, 2900, PIN_END_REASON.round_end),
      row(3000, BOB, STATS_CAUSE.round_end, { pinned_ticks: 100 }),
      row(3000, DAVE, STATS_CAUSE.round_end, { pin_ticks: 100 }),
      totals(3000, STATS_CAUSE.round_end, 2, { pins: 1 }),
      roundEnd(3000),
      // between the rounds: both frames are written, cut at the next round start, nothing is counted
      pinStart(3500, PIN_KIND.pounce, CAROL, ALICE),
      roundStart(4000, 1),
      pinEnd(4000, PIN_KIND.pounce, CAROL, ALICE, 3500, PIN_END_REASON.round_end),
      row(5000, ALICE, STATS_CAUSE.round_end, { common_kills: 1 }),
      totals(5000, STATS_CAUSE.round_end, 1, { common_kills: 1, pins: 0 }),
      roundEnd(5000),
    ]);
    expect(p.problems).toEqual([]);
    expect(p.pins.map((x) => [x.reasonName, x.round, x.lengthTicks])).toEqual([['round_end', 0, 100], ['round_end', 1, 500]]);
    expect(p.rounds.map((r) => [r.counted, r.pinsBegun])).toEqual([[true, 1], [false, 0], [true, 0]]);
  });

  it('reports what breaks the pairing', () => {
    const faults = (frames: Buffer[], end: boolean | number = false) => project([roundStart(1000, 0), ...frames], end).pinFaults;
    expect(faults([pinEnd(1300, PIN_KIND.pounce, CAROL, ALICE, 1100, PIN_END_REASON.other)]))
      .toEqual(['pin_end at tick 1300 (frame 8): no open pounce hold on victim 0x00100001']);
    expect(faults([pinStart(1100, PIN_KIND.pounce, CAROL, ALICE), pinEnd(1300, PIN_KIND.pounce, CAROL, ALICE, 1101, PIN_END_REASON.other)]))
      .toEqual(['pin_end at tick 1300 (frame 9): start_tick 1101, its pin_start is at tick 1100']);
    expect(faults([pinStart(1100, PIN_KIND.pounce, CAROL, ALICE), pinEnd(1300, PIN_KIND.pounce, CAROL, ALICE, 1100, PIN_END_REASON.other, HANDLE_NONE, { length_ticks: 150 })]))
      .toEqual(['pin_end at tick 1300 (frame 9): length_ticks 150, tick minus start_tick is 200']);
    expect(faults([pinStart(1100, PIN_KIND.pounce, CAROL, ALICE), pinEnd(1300, PIN_KIND.pounce, DAVE, ALICE, 1100, PIN_END_REASON.other)]))
      .toEqual(['pin_end at tick 1300 (frame 9): attacker 0x00100004, its pin_start names 0x00100003']);
    expect(faults([pinStart(1100, PIN_KIND.pounce, CAROL, ALICE), pinStart(1200, PIN_KIND.pounce, DAVE, ALICE)]))
      .toEqual(['pin_start at tick 1200 (frame 9): a pounce hold on victim 0x00100001 is still open since tick 1100']);
    // two kinds on one victim, and one kind on two victims, are fine
    expect(faults([pinStart(1100, PIN_KIND.pounce, CAROL, ALICE), pinStart(1100, PIN_KIND.incap, CAROL, ALICE), pinStart(1100, PIN_KIND.pounce, DAVE, BOB)])).toEqual([]);
  });

  it('a hold with no end is open in a partial file and a fault in a whole one', () => {
    const frames = [roundStart(1000, 0), pinStart(1100, PIN_KIND.pounce, CAROL, ALICE)];
    const live = project(frames, false);
    expect(live.pinFaults).toEqual([]);
    expect(live.pins[0]).toMatchObject({ startTick: 1100, endTick: null, lengthTicks: null, reason: null, reasonName: null, by: null });
    const closed = project(frames, true);
    expect(closed.pinFaults).toEqual(['pin_start at tick 1100 (frame 8): the file is whole and has no pin_end for it']);
    expect(closed.problems).toContain('pins: pin_start at tick 1100 (frame 8): the file is whole and has no pin_end for it');
    // cut at the size limit: the end was dropped, not missing
    expect(project([...frames, overflow(1200), overflow(2000, { frames: 9, bytes: 300, final: true })], true).pinFaults).toEqual([]);
  });

  it('rows that disagree with the intervals are reported', () => {
    const p = project([
      roundStart(1000, 0),
      pinStart(1100, PIN_KIND.pounce, CAROL, ALICE),
      pinEnd(1300, PIN_KIND.pounce, CAROL, ALICE, 1100, PIN_END_REASON.other),
      row(3000, ALICE, STATS_CAUSE.round_end, { pinned_ticks: 150 }),
      row(3000, CAROL, STATS_CAUSE.round_end, { pin_ticks: 200 }),
      totals(3000, STATS_CAUSE.round_end, 2, { pins: 2 }),
      roundEnd(3000),
    ]);
    expect(p.problems).toEqual([
      'round 0 (half 1): record.round_stats pins is 2, the round has 1 pounce and tongue holds begun in it',
      'round 0 (half 1): 0x00100001 pinned_ticks is 150, the pounce and tongue intervals on that player ended in the round sum to 200',
    ]);
  });
});

describe('usercmd windows', () => {
  type Win = Partial<Stage5Fields<'record.usercmd_window'>>;
  const win = (tick: number, player: number, f: Win = {}) => s5('record.usercmd_window', tick, {
    player, window_ticks: 128, packets: 128, cmds: 128, max_burst: 1, longest_stall_ticks: 1, ping_ms: 40, lerp_ms: 15.625, jitter_ms: 0.5, ...f,
  });

  it('sums the windows of a player and keeps the worst of each limit', () => {
    const p = project([
      roundStart(1000, 0),
      win(1128, ALICE, { attack_presses: 4, jump_presses: 2, tickcount_off_min: -2, tickcount_off_max: 1, angle_delta_max: 12.5 }),
      win(1256, ALICE, { cmds: 140, cmds_over_budget: 4, max_burst: 9, dropped: 3, fake_loss: 2, missed_cmdnums: 1, tickcount_off_min: -9, tickcount_off_max: 0, tickcount_repeats: 2, angle_delta_max: 170.25, angle_snaps: 1, pitch_out_of_range: 1, attack_presses: 6, ping_ms: 60, loss: 0.25, choke: 0.5, jitter_ms: 2.5, flags: USERCMD_FLAG.burst | USERCMD_FLAG.over_budget | USERCMD_FLAG.angle_snap }),
      win(1384, ALICE, { longest_stall_ticks: 40, tickcount_off_min: -1, tickcount_off_max: 7, flags: USERCMD_FLAG.stall }),
      win(1128, BOB, { ping_ms: 90 }),
    ], false);
    const a = p.usercmd.get(SID.alice)!;
    expect(a).toMatchObject({
      windows: 3, partialWindows: 0, ticks: 384, packets: 384, cmds: 396, cmdsOverBudget: 4, maxBurst: 9, longestStallTicks: 40,
      dropped: 3, fakeLoss: 2, missedCmdnums: 1, tickcountOffMin: -9, tickcountOffMax: 7, tickcountRepeats: 2, angleDeltaMax: 170.25,
      angleSnaps: 1, pitchOutOfRange: 1, attackPresses: 10, jumpPresses: 2, netSamples: 3, pingMsMax: 60, lossMax: 0.25, chokeMax: 0.5,
      lerpMs: 15.625, jitterMsMax: 2.5, firstTick: 1128, lastTick: 1384,
      flags: USERCMD_FLAG.burst | USERCMD_FLAG.over_budget | USERCMD_FLAG.angle_snap | USERCMD_FLAG.stall,
      flagWindows: { burst: 1, over_budget: 1, angle_snap: 1, stall: 1 },
    });
    expect(a.pingMsAvg).toBeCloseTo((40 + 60 + 40) / 3, 10);
    expect(a.lossAvg).toBeCloseTo(0.25 / 3, 10);
    expect(a.jitterMsAvg).toBeCloseTo(3.5 / 3, 10);
    expect(p.usercmd.get(SID.bob)).toMatchObject({ windows: 1, pingMsAvg: 90, flags: 0, flagWindows: {} });
    expect([...p.usercmd.keys()].sort()).toEqual([SID.alice, SID.bob]);
    // telemetry is no part of a round
    expect(p.rounds[0].rows).toEqual([]);
    expect(p.problems).toEqual([]);
  });

  it('takes the partial windows flushed at the record\'s stop and at a break of the stream', () => {
    const p = project([
      roundStart(1000, 0),
      win(1128, BOB),
      // Bob left, Erin has the slot: Bob's cut window names Bob, ends after Bob's last packet, and has no net sample
      who(1200, ERIN, SID.erin, 2, 'Erin'),
      win(1201, BOB, { window_ticks: 57, packets: 57, cmds: 57, ping_ms: 0, lerp_ms: 0, flags: USERCMD_FLAG.rebased }),
      win(1329, ERIN, { flags: USERCMD_FLAG.rebased }),
      win(1457, ERIN),
      // the record stops: every slot's pending window is written, short
      row(1500, ERIN, STATS_CAUSE.record_stop, { common_kills: 1 }),
      totals(1500, STATS_CAUSE.record_stop, 1, { common_kills: 1 }),
      win(1500, ERIN, { window_ticks: 43, packets: 40, cmds: 41 }),
      win(1500, ALICE, { window_ticks: 100, packets: 99, cmds: 99 }),
    ], 3);
    expect(p.problems).toEqual([]);
    expect(p.frameCounts['record.usercmd_window']).toBe(6);
    expect(p.usercmd.get(SID.bob)).toMatchObject({
      windows: 2, partialWindows: 1, ticks: 185, packets: 185, cmds: 185, netSamples: 1, pingMsAvg: 40, lerpMs: 15.625,
      flagWindows: { rebased: 1 }, lastTick: 1201,
    });
    expect(p.usercmd.get(SID.erin)).toMatchObject({ windows: 3, partialWindows: 1, ticks: 299, packets: 296, cmds: 297, netSamples: 3, flagWindows: { rebased: 1 } });
    expect(p.usercmd.get(SID.alice)).toMatchObject({ windows: 1, partialWindows: 1, ticks: 100, cmds: 99 });
    // every packet and every command is in exactly one player's sum
    expect([...p.usercmd.values()].reduce((n, u) => n + u.cmds, 0)).toBe(128 + 57 + 128 + 128 + 41 + 99);
  });

  it('a window of a handle the record names nobody for is kept under the handle', () => {
    const p = project([win(1128, 0x00700009)], false);
    expect([...p.usercmd.keys()]).toEqual(['handle:0x00700009']);
    expect(project([win(1128, HANDLE_NONE)], false).usercmd.size).toBe(0);
  });
});

describe('record.overflow and record.end in the projection', () => {
  const ALL = readFileSync(join(DIR, 'stage5-all.mapirec'));
  const OVERFLOW = readFileSync(join(DIR, 'stage5-overflow.mapirec'));

  it('a record cut at its size limit reads complete, says so, and leaves what was open open', () => {
    const rec = readMapiRecord(OVERFLOW);
    expect(rec.completeness.status).toBe('complete');
    expect(rec.completeness.endReasonName).toBe('record_stop');
    expect(rec.completeness.notes).toContain('the size limit dropped 37 frames (record.overflow)');
    expect(rec.undecoded).toBe(0);
    const p = projectStage5(rec);
    expect(p.cutoff).toEqual({ tick: 1401, limit: 4096, droppedFrames: 37, droppedBytes: 1554, final: true });
    expect(p.whole).toBe(false);
    expect(p.end).toEqual({ reason: 3, reasonName: 'record_stop' });
    expect(p.frames).toBe(4);
    // the round's closing rows were among the dropped frames: the round is open, its checkpoint stands
    expect(p.rounds).toHaveLength(1);
    expect(p.rounds[0].closed).toBe('open');
    expect(p.rounds[0].totalsCause).toBe('checkpoint');
    expect(p.rounds[0].rows.map((r) => [r.player.key, r.fields.common_kills, r.causeName])).toEqual([['76561198000000001', 7, 'checkpoint']]);
    // the hold that was open at the cut has no end in the file, and that is no fault
    expect(p.pins).toHaveLength(1);
    expect(p.pins[0].endTick).toBeNull();
    expect(p.pinFaults).toEqual([]);
    expect(p.problems).toEqual([]);
    expect(p.skill.all.get('76561198000000001')).toEqual({ deadstops: 1 });
    expect(p.skill.all.get('76561198000000002')).toEqual({ times_deadstopped: 1 });
  });

  it('a whole file is whole: record.end last with the right count, no overflow', () => {
    const p = projectStage5(readMapiRecord(ALL));
    expect(p.whole).toBe(true);
    expect(p.cutoff).toBeNull();
    expect(p.end).toEqual({ reason: 1, reasonName: 'map_end' });
    expect(p.frames).toBe(46);
    expect(Object.values(p.frameCounts).every((n) => n === 2)).toBe(true);
    expect(Object.keys(p.frameCounts)).toHaveLength(23);
  });

  it('the same bytes without record.end, or cut inside a frame, are partial and nothing is guessed closed', () => {
    const rec = readMapiRecord(OVERFLOW);
    const endAt = rec.frames[rec.frames.length - 1].offset - 6;
    const noEnd = readMapiRecord(OVERFLOW.subarray(0, endAt));
    expect(noEnd.completeness.status).toBe('partial');
    expect(projectStage5(noEnd).whole).toBe(false);
    expect(projectStage5(noEnd).end).toBeNull();
    const cut = readMapiRecord(OVERFLOW.subarray(0, endAt - 3));
    expect(cut.truncated).toBe(true);
    expect(projectStage5(cut).cutoff).toEqual({ tick: 1401, limit: 4096, droppedFrames: 0, droppedBytes: 0, final: false });
    // frames after record.end, and a record.end with the wrong count
    const extra = readMapiRecord(Buffer.concat([ALL, s5('record.skill_deadstop', 4000, { survivor: 1, hunter: 2 })]));
    expect(extra.completeness.status).toBe('partial');
    expect(extra.completeness.reasons[0]).toMatch(/follow record\.end/);
    expect(projectStage5(extra).whole).toBe(false);
    const wrong = Buffer.from(ALL);
    wrong.writeUInt32LE(wrong.readUInt32LE(wrong.length - 4) + 1, wrong.length - 4);
    expect(readMapiRecord(wrong).completeness.reasons[0]).toMatch(/record\.end counts/);
  });

  it('a file from before API 1.1 has no stat stream, and a row in conflict is named in the problems', () => {
    const lines = STAGE5_TEST_SCHEMA.split('\n');
    const old = projectStage5(readMapiRecord(buildStage5Record({ frames: [], schema: lines.filter((l) => !/ 0x2[BC]/.test(l)).join('\n') })));
    expect(old.present).toBe(false);
    expect(old.frames).toBe(0);
    expect(old.rounds).toEqual([]);
    const schema = lines.map((l) => l.replace('shooter:handle hunter:handle weapon:u8', 'hunter:handle shooter:handle weapon:u8')).join('\n');
    expect(checkStage5Schema(parseMapiSchema(schema)).ok).toBe(false);
    const p = projectStage5(readMapiRecord(buildStage5Record({ frames: [s5('record.skill_skeet', 300, { shooter: 1, hunter: 2 })], schema })));
    expect(p.problems.some((x) => x.startsWith('schema: record.skill_skeet'))).toBe(true);
    expect(p.skillEvents).toEqual([]);
  });
});

describe('the shadow ingest keeps the projection with the upload', () => {
  const body = buildStage5Record({ header: { matchId: '4242' }, frames: [...ROSTER, ...storyFrames()] });
  const ctx = { matchId: 4242, attempt: 1, mapOrdinal: 0, half: 1 as const, expectedMap: 'l4d_vs_hospital01_apartment', inventory: null };

  it('the report of a record with Stage 5 rows has a stage5 section, in plain JSON', () => {
    const report = compareRecordWithPug(readMapiRecord(body), ctx);
    const s = report.stage5!;
    expect(s).toEqual(stage5ReportSection(projectStage5(readMapiRecord(body))));
    expect(JSON.parse(JSON.stringify(s))).toEqual(s);
    expect(s).toMatchObject({ whole: true, cutoff: null, frames: 26, phaseKnown: true, problems: [] });
    expect(s.frameCounts['record.player_round_stats']).toBe(8);
    expect(s.rounds).toEqual([
      { index: 0, half: 0, startTick: 1000, closeTick: 3000, counted: true, closed: 'round_end', totalsCause: 'round_end', rows: 4, departedRows: 0, pinsBegun: 1, pinsCounted: 1, liveTick: 1200, totals: expect.objectContaining({ common_kills: 34, players: 4 }) },
      { index: 1, half: null, startTick: null, closeTick: null, counted: false, closed: 'quiet', totalsCause: null, rows: 0, departedRows: 0, pinsBegun: 0, pinsCounted: 0, liveTick: null, totals: null },
    ]);
    // the story's rows count the skeet of the ready-up: a capture of the writer before the live boundary, told by its rows
    expect(s.scope).toEqual({ rule: 'round', by: 'rows' });
    expect(s.players[SID.alice]).toEqual({ name: 'Alice', bot: false });
    expect(s.skill.live[SID.alice]).toMatchObject({ skeets: 1, deadstops: 1 });
    expect(s.skill.round[SID.alice].skeets).toBe(2);
    expect(s.rowTotals[SID.bob]).toMatchObject({ ck: 9, sidmg: 190 });
    expect(s.pins).toEqual({ intervals: 1, open: 0, byKind: { pounce: { count: 1, ticks: 100 } }, faults: [] });
    // the section is beside the comparison: it does not move the verdict
    expect(report.verdict).toBe('agree');
  });

  it('a record from before API 1.1 has no such section', () => {
    const old = buildStage5Record({ header: { matchId: '4242' }, frames: [], schema: STAGE5_TEST_SCHEMA.split('\n').filter((l) => !/ 0x2[BC]/.test(l)).join('\n') });
    expect('stage5' in compareRecordWithPug(readMapiRecord(old), ctx)).toBe(false);
  });

  it('an upload stores it, in memory and in the SQLite store', async () => {
    for (const store of [new MemoryShadowStore(), new SqliteShadowStore(':memory:')]) {
      const app = Fastify();
      await app.register(mapiShadowRoutes, { enabled: true, token: 't', store, pugContext: () => ({ expectedMap: 'l4d_vs_hospital01_apartment', inventory: null }) });
      const res = await app.inject({
        method: 'POST', url: SHADOW_ROUTE, payload: body,
        headers: {
          'content-type': 'application/octet-stream', 'x-mapi-shadow-token': 't', 'x-mapi-match': '4242', 'x-mapi-attempt': '1', 'x-mapi-map': '0',
          'x-mapi-half': '1', 'x-mapi-final': 'complete', 'x-mapi-sha256': createHash('sha256').update(body).digest('hex'),
        },
      });
      expect(res.statusCode).toBe(200);
      const kept = store.get({ matchId: 4242, attempt: 1, mapOrdinal: 0, half: 1 })!.report.stage5!;
      expect(kept.rounds[0]).toMatchObject({ closed: 'round_end', rows: 4 });
      expect(kept.skill.all[SID.bob].deadstops).toBe(1);
      expect(kept.usercmd).toEqual({});
      await app.close();
      if (store instanceof SqliteShadowStore) store.close();
    }
  });
});

/**
 * Canary hotfix (matches 1479 and 1480 on Riverside #5, 2026-12-13): the
 * keys the first real 8 player records showed to be read by another rule
 * than pug-match's, and the cut of a record to some of its rounds.
 */
describe('canary hotfix: the legacy rules of pounce_damage_high, insta_clears and tongue_clears', () => {
  const pounce = (tick: number, f: Partial<Stage5Fields<'record.skill_hunter_high_pounce'>>) => s5('record.skill_hunter_high_pounce', tick, { hunter: CAROL, survivor: BOB, ...f });
  const frameOf = <N extends Stage5AnyFrame['name']>(name: N, v: Partial<Extract<Stage5AnyFrame, { name: N }>['v']>) => ({ id: 0, name, index: 1, v: { tick: 100, seq: 1, ...v } }) as unknown as Stage5AnyFrame;

  it('the legacy pounce damage is the floor of calc_damage, never under 0', () => {
    expect([0, 0.31, 0.999, 1, 1.5, 23.629, 25, -3, Number.NaN, Number.POSITIVE_INFINITY].map(stage5LegacyPounceDamage)).toEqual([0, 0, 0, 1, 1, 23, 25, 0, 0, 0]);
  });

  it('high 0 with damage 1 adds nothing (match 1479: two hunters, three point blank pounces, legacy 0)', () => {
    const q = project([
      roundStart(1000, 0),
      // the three frames of match 1479, as the record has them
      pounce(1100, { hunter: DAVE, damage: 1, calc_damage: 0, distance: 121.10407257080078, height: -63.1871337890625, high: 0 }),
      pounce(1200, { damage: 1, calc_damage: 0, distance: 52.94593048095703, height: -27.0496826171875, high: 0 }),
      pounce(1300, { hunter: DAVE, damage: 1, calc_damage: 0, distance: 22.970836639404297, height: -21.318603515625, high: 0 }),
    ], false);
    expect(q.skill.all.get(SID.carol)).toBeUndefined();
    expect(q.skill.all.get(SID.dave)).toBeUndefined();
    // the frames are still events, with no credit
    expect(q.skillEvents.map((e) => e.credits)).toEqual([[], [], []]);
  });

  it('high 1 adds its damage and a damage pounce; with five point blank ones the sum is 23, not 28 (match 1480 round 1)', () => {
    const q = project([
      roundStart(1000, 0),
      pounce(1100, { damage: 1, calc_damage: 0, distance: 40.3, height: -6.1, high: 0 }),
      pounce(1200, { damage: 1, calc_damage: 0, distance: 95.3, height: -29.6, high: 0 }),
      pounce(1300, { damage: 1, calc_damage: 0, distance: 67, height: -20.7, high: 0 }),
      pounce(1400, { damage: 1, calc_damage: 0, distance: 180.3, height: -29.1, high: 0 }),
      pounce(1500, { damage: 1, calc_damage: 0, distance: 27.4, height: -14.8, high: 0 }),
      pounce(1600, { damage: 23, calc_damage: 23.62929344177246, distance: 1085.36962890625, height: 778.7232666015625, high: 1 }),
    ], false);
    expect(q.skill.all.get(SID.carol)).toEqual({ dps_landed: 1, pounce_damage_high: 23 });
  });

  it('the height does not gate the damage: a long low pounce adds its formula damage and no damage pounce', () => {
    // OnHunterHighPounce: AddStat(PS_PounceDamageHigh, actualDamage) runs for every forward, bReportedHigh or not
    expect(stage5SkillCredits(frameOf('record.skill_hunter_high_pounce', { hunter: 7, survivor: 8, damage: 11, calc_damage: 11.97, distance: 620, height: 120, high: 0 })))
      .toEqual([{ handle: 7, key: 'pounce_damage_high', n: 11 }]);
    expect(stage5SkillCredits(frameOf('record.skill_hunter_high_pounce', { hunter: 7, survivor: 8, damage: 25, calc_damage: 25, distance: 1400, height: 500, high: 1 })))
      .toEqual([{ handle: 7, key: 'dps_landed', n: 1 }, { handle: 7, key: 'pounce_damage_high', n: 25 }]);
    // a high pounce from inside the minimum range: a damage pounce that adds 0
    expect(stage5SkillCredits(frameOf('record.skill_hunter_high_pounce', { hunter: 7, survivor: 8, damage: 1, calc_damage: 0.4, distance: 280, height: 410, high: 1 })))
      .toEqual([{ handle: 7, key: 'dps_landed', n: 1 }]);
  });

  const clear = (f: Partial<Stage5Fields<'record.skill_special_clear'>>) =>
    ({ tick: 100, seq: 1, clearer: 1, pinner: 2, victim: 3, pinner_class: CLASS_KIND.hunter, since_pin_ticks: 0, since_grab_ticks: -1, shove: 0, instant: 0, ...f });
  const T = 1 / 128;

  it('insta_clears: under 0.75 s since the landing or since the choke, whatever the frame says is instant', () => {
    expect(STAGE5_INSTA_CLEAR_SECONDS).toBe(0.75);
    // a hunter cleared 66 ticks (0.52 s) after the landing (match 1480, tick 44577)
    expect(stage5LegacyInstaClear(clear({ since_pin_ticks: 66, instant: 1 }), T)).toBe(true);
    // 96 ticks is 0.75 s: the writer says instant (at most 0.75), pug-match wants under 0.75
    expect(stage5LegacyInstaClear(clear({ since_pin_ticks: 96, instant: 1 }), T)).toBe(false);
    expect(stage5LegacyInstaClear(clear({ since_pin_ticks: 95, instant: 1 }), T)).toBe(true);
    expect(stage5LegacyInstaClear(clear({ since_pin_ticks: 0, instant: 1 }), T)).toBe(false);
    // a tongue cleared 70 ticks after the grab, before any choke: instant 1 from the grab, no insta clear (match 1480, tick 84984)
    expect(stage5LegacyInstaClear(clear({ pinner_class: CLASS_KIND.smoker, since_pin_ticks: -1, since_grab_ticks: 70, instant: 1 }), T)).toBe(false);
    // a choke cleared 0.3 s after it began, 3 s after the grab: instant 0 from the grab, an insta clear
    expect(stage5LegacyInstaClear(clear({ pinner_class: CLASS_KIND.smoker, since_pin_ticks: 38, since_grab_ticks: 384, instant: 0 }), T)).toBe(true);
    // no tick interval: the frame's flag, for a pin that had begun
    expect(stage5LegacyInstaClear(clear({ since_pin_ticks: 66, instant: 1 }))).toBe(true);
    expect(stage5LegacyInstaClear(clear({ since_pin_ticks: 66, instant: 0 }), null)).toBe(false);
    expect(stage5LegacyInstaClear(clear({ pinner_class: CLASS_KIND.smoker, since_pin_ticks: -1, instant: 1 }))).toBe(false);
  });

  it('the 0.75 s line is strict in binary32, as the game holds the time: 74, 75, 76 ticks at 100 Hz and 95, 96, 97 at 128 Hz', () => {
    // the record's tick_interval is a float: the header of a 100 Hz server holds the float nearest to 0.01
    const hz100 = Math.fround(0.01), hz128 = Math.fround(1 / 128);
    expect(hz100).toBe(0.009999999776482582);
    // 75 ticks are 0.75 s. The double product is under the line, the float product is on it
    expect(75 * hz100).toBe(0.7499999832361937);
    expect(75 * hz100 < STAGE5_INSTA_CLEAR_SECONDS).toBe(true);
    expect(stage5TicksToSeconds(75, hz100)).toBe(0.75);
    const at = (ticks: number, interval: number) => stage5LegacyInstaClear(clear({ since_pin_ticks: ticks }), interval);
    expect([74, 75, 76].map((n) => at(n, hz100))).toEqual([true, false, false]);
    expect([95, 96, 97].map((n) => at(n, hz128))).toEqual([true, false, false]);
    expect(stage5TicksToSeconds(96, hz128)).toBe(0.75);
    // an interval handed over as a double is the float the game holds
    expect([74, 75, 76].map((n) => at(n, 0.01))).toEqual([true, false, false]);
    expect([95, 96, 97].map((n) => at(n, 1 / 128))).toEqual([true, false, false]);
    // 66.67 Hz (0.015): 49 ticks are 0.735 s, 50 are 0.75 s
    expect([49, 50, 51].map((n) => at(n, Math.fround(0.015)))).toEqual([true, false, false]);
    // the credit of the frame follows
    const credit = (ticks: number) => stage5SkillCredits(frameOf('record.skill_special_clear', clear({ since_pin_ticks: ticks })), { tickInterval: hz100 }).map((c) => c.key);
    expect([credit(74), credit(75), credit(76)]).toEqual([['clears', 'insta_clears'], ['clears'], ['clears']]);
  });

  it('the projection reads the 0.75 s line with the header tick interval of a 100 Hz and of a 128 Hz record', () => {
    const cleared = (tickInterval: number, ticks: number[]) => {
      const frames = ticks.flatMap((n, i) => {
        const t = 2000 + i * 500;
        return [
          pinStart(t, PIN_KIND.pounce, CAROL, BOB),
          pinEnd(t + n, PIN_KIND.pounce, CAROL, BOB, t, PIN_END_REASON.cleared_by_shove, ALICE),
          s5('record.skill_special_clear', t + n, { clearer: ALICE, pinner: CAROL, victim: BOB, pinner_class: CLASS_KIND.hunter, since_pin_ticks: n, since_grab_ticks: -1, shove: 1, instant: 1 }),
        ];
      });
      const q = projectStage5(readMapiRecord(buildStage5Record({ header: { matchId: '5150', tickInterval }, frames: [...ROSTER, roundStart(1000, 0), ...frames], end: false })));
      expect(q.tickInterval).toBe(Math.fround(tickInterval));
      return q.skill.all.get(SID.alice);
    };
    expect(cleared(0.01, [74, 75, 76])).toEqual({ clears: 3, insta_clears: 1 });
    expect(cleared(0.01, [75])).toEqual({ clears: 1 });
    expect(cleared(1 / 128, [95, 96, 97])).toEqual({ clears: 3, insta_clears: 1 });
    expect(cleared(1 / 128, [96])).toEqual({ clears: 1 });
  });

  it('tongue_clears: the kill of the smoker before the choke, told by the pin_end before the clear', () => {
    const smoker = clear({ pinner_class: CLASS_KIND.smoker, since_pin_ticks: -1, since_grab_ticks: 70 });
    const end = (f: Partial<Stage5Fields<'record.pin_end'>> = {}) =>
      ({ tick: 100, seq: 1, kind: PIN_KIND.tongue, attacker: 2, victim: 3, attacker_class: CLASS_KIND.smoker, reason: PIN_END_REASON.cleared_by_kill, by: 1, start_tick: 30, length_ticks: 70, choke_ticks: 0, ...f });
    expect(stage5LegacyTongueClear(smoker, end())).toBe(true);
    // broken by damage or by a shove: the smoker lived, pug-match's death hook gave nothing
    expect(stage5LegacyTongueClear(smoker, end({ reason: PIN_END_REASON.cleared_by_damage }))).toBe(false);
    expect(stage5LegacyTongueClear(smoker, end({ reason: PIN_END_REASON.cleared_by_shove }))).toBe(false);
    // the choke had begun
    expect(stage5LegacyTongueClear({ ...smoker, since_pin_ticks: 12 }, end({ choke_ticks: 12 }))).toBe(false);
    // not the end of this hold: another victim, another smoker, another tick, a pounce
    expect(stage5LegacyTongueClear(smoker, end({ victim: 9 }))).toBe(false);
    expect(stage5LegacyTongueClear(smoker, end({ attacker: 9 }))).toBe(false);
    expect(stage5LegacyTongueClear(smoker, end({ tick: 99 }))).toBe(false);
    expect(stage5LegacyTongueClear(smoker, end({ kind: PIN_KIND.pounce }))).toBe(false);
    expect(stage5LegacyTongueClear({ ...smoker, pinner_class: CLASS_KIND.hunter }, end())).toBe(false);
    // no pin_end known: nothing is guessed
    expect(stage5LegacyTongueClear(smoker)).toBe(false);
    expect(stage5LegacyTongueClear(smoker, null)).toBe(false);
    expect(stage5SkillCredits(frameOf('record.skill_special_clear', smoker))).toEqual([{ handle: 1, key: 'clears', n: 1 }]);
    expect(stage5SkillCredits(frameOf('record.skill_special_clear', smoker), { tickInterval: T, pinEnd: end() }))
      .toEqual([{ handle: 1, key: 'clears', n: 1 }, { handle: 1, key: 'tongue_clears', n: 1 }]);
  });

  it('the projection hands each clear the pin_end before it and the record tick interval', () => {
    // the three smoker clears of match 1480 map 1 round 2 and the last of round 1, at the fixture's 30 ticks a second
    const q = project([
      roundStart(1000, 0),
      pinStart(1100, PIN_KIND.tongue, DAVE, BOB, CLASS_KIND.smoker),
      pinEnd(1116, PIN_KIND.tongue, DAVE, BOB, 1100, PIN_END_REASON.cleared_by_kill, ALICE, { attacker_class: CLASS_KIND.smoker }),
      s5('record.skill_special_clear', 1116, { clearer: ALICE, pinner: DAVE, victim: BOB, pinner_class: CLASS_KIND.smoker, since_pin_ticks: -1, since_grab_ticks: 16, shove: 0, instant: 1 }),
      pinStart(1200, PIN_KIND.tongue, DAVE, ALICE, CLASS_KIND.smoker),
      pinEnd(1219, PIN_KIND.tongue, DAVE, ALICE, 1200, PIN_END_REASON.cleared_by_damage, BOB, { attacker_class: CLASS_KIND.smoker }),
      s5('record.skill_special_clear', 1219, { clearer: BOB, pinner: DAVE, victim: ALICE, pinner_class: CLASS_KIND.smoker, since_pin_ticks: -1, since_grab_ticks: 19, shove: 0, instant: 1 }),
      // a hunter hold ended by a kill right before: its pin_end is no tongue end
      pinStart(1300, PIN_KIND.pounce, CAROL, BOB),
      pinEnd(1310, PIN_KIND.pounce, CAROL, BOB, 1300, PIN_END_REASON.cleared_by_kill, ALICE),
      s5('record.skill_special_clear', 1310, { clearer: ALICE, pinner: CAROL, victim: BOB, pinner_class: CLASS_KIND.hunter, since_pin_ticks: 10, since_grab_ticks: -1, shove: 0, instant: 1 }),
    ], false);
    expect(counters(q.skill.all)).toEqual({
      [SID.alice]: { clears: 2, tongue_clears: 1, insta_clears: 1 },
      [SID.bob]: { clears: 1 },
    });
    expect(q.pinFaults).toEqual([]);
  });
});

describe('canary hotfix: stage5RoundSlice, a record cut to some of its rounds', () => {
  /** One record, both halves (as a map's record is), a shove in the stretch between them, a row fault in half 2. */
  const both = project([
    roundStart(1000, 0), phase(1000, 2),
    s5('record.skill_deadstop', 1100, { survivor: ALICE, hunter: CAROL }), // ready-up: in the round, not live
    phase(1200, 4, 2),
    s5('record.skill_boomer_pop', 1300, { survivor: ALICE, boomer: DAVE, shoves: 0, alive_ticks: 90 }),
    pinStart(1400, PIN_KIND.pounce, CAROL, BOB),
    pinEnd(1500, PIN_KIND.pounce, CAROL, BOB, 1400, PIN_END_REASON.other),
    row(3000, ALICE, STATS_CAUSE.round_end, { common_kills: 25, special_damage: 700, deadstops: 1, boomer_pops: 1 }),
    row(3000, BOB, STATS_CAUSE.round_end, { common_kills: 9, pinned_ticks: 100 }),
    row(3000, CAROL, STATS_CAUSE.round_end, { damage_as_infected: 75, deadstopped: 1, pin_ticks: 100 }),
    totals(3000, STATS_CAUSE.round_end, 3, { common_kills: 34, special_damage: 700, damage_as_infected: 75, pins: 1 }),
    roundEnd(3000), phase(3000, 7, 4),
    s5('record.skill_special_shoved', 3500, { survivor: BOB, special: CAROL, special_class: CLASS_KIND.hunter }),
    roundStart(5000, 1), phase(5000, 4, 7),
    s5('record.skill_boomer_pop', 5300, { survivor: CAROL, boomer: ALICE, shoves: 0, alive_ticks: 90 }),
    s5('record.skill_boomer_pop', 5400, { survivor: CAROL, boomer: ALICE, shoves: 0, alive_ticks: 90 }),
    pinStart(5500, PIN_KIND.tongue, BOB, DAVE, CLASS_KIND.smoker),
    pinEnd(5530, PIN_KIND.tongue, BOB, DAVE, 5500, PIN_END_REASON.other, HANDLE_NONE, { attacker_class: CLASS_KIND.smoker }),
    row(7000, CAROL, STATS_CAUSE.round_end, { common_kills: 12, special_damage: 300, boomer_pops: 2 }),
    row(7000, DAVE, STATS_CAUSE.round_end, { common_kills: 5, pinned_ticks: 30 }),
    row(7000, ALICE, STATS_CAUSE.round_end, { damage_as_infected: 30 }),
    row(7000, BOB, STATS_CAUSE.round_end, { damage_as_infected: 10, pin_ticks: 30 }),
    // the totals say 18 commons, the rows 17: a fault of half 2 alone
    totals(7000, STATS_CAUSE.round_end, 4, { common_kills: 18, special_damage: 300, damage_as_infected: 40, pins: 1 }),
    roundEnd(7000), phase(7000, 7, 4),
  ]);

  it('the whole record: two counted rounds, the stretch between, every half added together', () => {
    expect(both.rounds.map((r) => [r.index, r.half, r.counted, r.closed])).toEqual([[0, 0, true, 'round_end'], [1, null, false, 'quiet'], [2, 1, true, 'round_end']]);
    expect(both.problems).toEqual(['round 2 (half 2): record.round_stats (round_end, tick 7000) common_kills is 18, the rows in force sum to 17']);
    expect(both.rowTotals.get(SID.carol)).toMatchObject({ ck: 12, sidmg: 300, damage_as_si: 75 });
    expect(both.skill.round.get(SID.alice)).toEqual({ deadstops: 1, boomer_pops: 1 });
    expect(both.skill.round.get(SID.carol)).toEqual({ times_deadstopped: 1, boomer_pops: 2 });
  });

  it('half 1 alone: its rows, its skill frames in each scope, its pin, and none of half 2', () => {
    const h1 = stage5RoundSlice(both, [0]);
    expect(h1.rounds.map((r) => [r.index, r.half])).toEqual([[0, 0]]);
    expect(counters(h1.rowTotals)).toEqual({
      [SID.alice]: { sidmg: 700, sikill: 0, ck: 25, ff: 0, rev: 0, tank_damage: 0, damage_as_si: 0, boom_successes: 0 },
      [SID.bob]: { sidmg: 0, sikill: 0, ck: 9, ff: 0, rev: 0, tank_damage: 0, damage_as_si: 0, boom_successes: 0 },
      [SID.carol]: { sidmg: 0, sikill: 0, ck: 0, ff: 0, rev: 0, tank_damage: 0, damage_as_si: 75, boom_successes: 0 },
    });
    expect(counters(h1.skill.round)).toEqual({ [SID.alice]: { deadstops: 1, boomer_pops: 1 }, [SID.carol]: { times_deadstopped: 1 } });
    expect(counters(h1.skill.live)).toEqual({ [SID.alice]: { boomer_pops: 1 } });
    expect(counters(h1.skill.all)).toEqual(counters(h1.skill.round));
    expect(h1.skillEvents.map((e) => e.tick)).toEqual([1100, 1300]);
    expect(h1.pins.map((x) => [x.kindName, x.startTick])).toEqual([['pounce', 1400]]);
    // the fault of half 2 is not half 1's
    expect(h1.problems).toEqual([]);
    // what belongs to the record and not to a round is kept
    expect(h1.players).toBe(both.players);
    expect(h1.usercmd).toBe(both.usercmd);
    expect(h1.whole).toBe(true);
    expect(h1.frames).toBe(both.frames);
  });

  it('half 2 alone, and the stretch between the halves is in neither', () => {
    const h2 = stage5RoundSlice(both, [2]);
    expect(h2.rounds.map((r) => [r.index, r.half])).toEqual([[2, 1]]);
    expect(h2.rowTotals.get(SID.carol)).toMatchObject({ ck: 12, sidmg: 300, damage_as_si: 0 });
    expect(h2.rowTotals.has(SID.dave)).toBe(true);
    expect(counters(h2.skill.live)).toEqual({ [SID.carol]: { boomer_pops: 2 } });
    expect(h2.pins.map((x) => [x.kindName, x.startTick])).toEqual([['tongue', 5500]]);
    expect(h2.problems).toEqual(both.problems);
    // the shove at tick 3500 is in the uncounted stretch: only a slice that names it has it, and only in scope all
    const all = (p: Stage5Summary) => [...p.skill.all.values()].reduce((n, c) => n + (c.special_shoves ?? 0), 0);
    expect([all(stage5RoundSlice(both, [0])), all(h2), all(stage5RoundSlice(both, [1])), all(both)]).toEqual([0, 0, 1, 1]);
    expect(stage5RoundSlice(both, [1]).skill.round.size).toBe(0);
    expect(stage5RoundSlice(both, [1]).rowTotals.size).toBe(0);
  });

  it('both counted rounds together are the whole record less the stretch; no round is an empty summary', () => {
    const halves = stage5RoundSlice(both, [0, 2]);
    expect(counters(halves.rowTotals)).toEqual(counters(both.rowTotals));
    expect(counters(halves.skill.round)).toEqual(counters(both.skill.round));
    expect(counters(halves.skill.live)).toEqual(counters(both.skill.live));
    expect(halves.problems).toEqual(both.problems);
    const none = stage5RoundSlice(both, []);
    expect([none.rounds.length, none.skillEvents.length, none.pins.length, none.rowTotals.size, none.skill.all.size, none.problems.length]).toEqual([0, 0, 0, 0, 0, 0]);
    // the cut does not touch the summary it was made from
    expect(both.rounds).toHaveLength(3);
    expect(stage5ReportSection(both).rounds).toHaveLength(3);
  });
});

/**
 * The hotfixed writer's live boundary (soak-2026-12-13 hotfix review, finding 4; stage5_round_rules.h promises 4
 * and 5). The frames keep a hold whole. The round's rows count from the moment it went live: a hold open then is
 * one pin and gives max(start, live tick) to its end; a hold over before it gives nothing. The writer of the
 * first canary (matches 1479 and 1480) counted a round from its start, and its captures must still read clean.
 */
describe('the live boundary: a round counts from the moment it went live', () => {
  const tongue = (start: number, end: number, o: { victim?: number; attacker?: number; reason?: number } = {}) => [
    pinStart(start, PIN_KIND.tongue, o.attacker ?? DAVE, o.victim ?? BOB, CLASS_KIND.smoker),
    pinEnd(end, PIN_KIND.tongue, o.attacker ?? DAVE, o.victim ?? BOB, start, o.reason ?? PIN_END_REASON.other, HANDLE_NONE, { attacker_class: CLASS_KIND.smoker }),
  ];
  const LIVE = phase(1200, 4, 2);
  /** The round's close: Bob's row as the victim, Dave's as the pinner, and the round's pin count. */
  const close = (ticks: number, pins: number) => [
    row(3000, BOB, STATS_CAUSE.round_end, { common_kills: 3, pinned_ticks: ticks }),
    row(3000, DAVE, STATS_CAUSE.round_end, { damage_as_infected: 7, pin_ticks: ticks }),
    totals(3000, STATS_CAUSE.round_end, 2, { common_kills: 3, damage_as_infected: 7, pins }),
    roundEnd(3000),
  ];
  /** A round that opens at tick 1000 in ready-up; the frames say when it goes live. */
  const run = (frames: Buffer[], opts?: Stage5Options, buildId?: string) =>
    projectStage5(readMapiRecord(buildStage5Record({ header: { matchId: '5150', buildId }, frames: [...ROSTER, roundStart(1000, 0), phase(1001, 2), ...frames] })), opts);
  const CANARY_BUILD = `l4dsrc server.so standalone ${STAGE5_ROUND_RULE_BUILDS[0]}`;

  it('a hold wholly before live: both frames, no pin, no ticks', () => {
    const p = run([...tongue(1100, 1150), LIVE, ...close(0, 0)]);
    expect(p.problems).toEqual([]);
    expect(p.scope).toEqual({ rule: 'live', by: 'rows' });
    expect(p.rounds[0]).toMatchObject({ liveTick: 1200, pinsBegun: 1, pinsCounted: 0 });
    // the raw timeline is the hold as it was
    expect(p.pinFaults).toEqual([]);
    expect(p.pins.map((x) => [x.kindName, x.startTick, x.endTick, x.lengthTicks, x.round])).toEqual([['tongue', 1100, 1150, 50, 0]]);
    expect(stage5ReportSection(p).pins.byKind).toEqual({ tongue: { count: 1, ticks: 50 } });
  });

  it('a hold that straddles go-live, 1100 to 1220 with live at 1200: one pin, 20 ticks for both ends', () => {
    const p = run([...tongue(1100, 1220).slice(0, 1), LIVE, ...tongue(1100, 1220).slice(1), ...close(20, 1)]);
    expect(p.problems).toEqual([]);
    expect(p.scope).toEqual({ rule: 'live', by: 'rows' });
    expect(p.rounds[0]).toMatchObject({ liveTick: 1200, pinsBegun: 1, pinsCounted: 1 });
    expect(p.pins.map((x) => [x.startTick, x.endTick, x.lengthTicks])).toEqual([[1100, 1220, 120]]);
    // one tick off is named, with the boundary it was held to
    const off = run([...tongue(1100, 1220).slice(0, 1), LIVE, ...tongue(1100, 1220).slice(1), ...close(19, 1)], { statRule: 'live' });
    expect(off.problems).toEqual([
      'round 0 (half 1): 0x00100002 pinned_ticks is 19, the live part of the pounce and tongue intervals on that player ended in the round sums to 20 (live from tick 1200)',
      'round 0 (half 1): 0x00100004 pin_ticks is 19, the live part of the intervals that player held that ended in the round sums to 20 (live from tick 1200)',
    ]);
  });

  it('a hold wholly live counts as before, and fits both writers', () => {
    const p = run([LIVE, ...tongue(1210, 1230), ...close(20, 1)]);
    expect(p.problems).toEqual([]);
    expect(p.scope).toEqual({ rule: 'live', by: 'default' });
    expect(p.rounds[0]).toMatchObject({ liveTick: 1200, pinsBegun: 1, pinsCounted: 1 });
    expect(run([LIVE, ...tongue(1210, 1230), ...close(20, 1)], { statRule: 'round' }).problems).toEqual([]);
  });

  it('several holds: before, across and after live, on two victims', () => {
    const p = run([
      ...tongue(1050, 1090),                                   // over before live
      pinStart(1150, PIN_KIND.pounce, CAROL, ALICE),           // open at live
      pinStart(1190, PIN_KIND.tongue, DAVE, BOB, CLASS_KIND.smoker),
      LIVE,
      pinEnd(1260, PIN_KIND.pounce, CAROL, ALICE, 1150, PIN_END_REASON.cleared_by_shove, BOB),
      pinEnd(1300, PIN_KIND.tongue, DAVE, BOB, 1190, PIN_END_REASON.cleared_by_kill, ALICE, { attacker_class: CLASS_KIND.smoker }),
      ...tongue(1500, 1530),                                   // wholly live
      row(3000, ALICE, STATS_CAUSE.round_end, { pinned_ticks: 60 }),
      row(3000, BOB, STATS_CAUSE.round_end, { pinned_ticks: 130 }),
      row(3000, CAROL, STATS_CAUSE.round_end, { pin_ticks: 60 }),
      row(3000, DAVE, STATS_CAUSE.round_end, { pin_ticks: 130 }),
      totals(3000, STATS_CAUSE.round_end, 4, { pins: 3 }),
      roundEnd(3000),
    ]);
    expect(p.problems).toEqual([]);
    expect(p.rounds[0]).toMatchObject({ liveTick: 1200, pinsBegun: 4, pinsCounted: 3 });
  });

  it('the same tick: a frame before the phase frame is before live, one after it is live', () => {
    // the hold ends on the live tick, before the phase frame: it was over when the round went live
    expect(run([...tongue(1100, 1200), LIVE, ...close(0, 0)], { statRule: 'live' }).problems).toEqual([]);
    // it ends on the live tick, after the phase frame: open at the live moment, one pin with 0 ticks
    const after = run([...tongue(1100, 1200).slice(0, 1), LIVE, ...tongue(1100, 1200).slice(1), ...close(0, 1)], { statRule: 'live' });
    expect(after.problems).toEqual([]);
    expect(after.rounds[0]).toMatchObject({ liveTick: 1200, pinsCounted: 1 });
    expect(run([...tongue(1100, 1200).slice(0, 1), LIVE, ...tongue(1100, 1200).slice(1), ...close(0, 0)], { statRule: 'live' }).problems).toEqual([
      'round 0 (half 1): record.round_stats pins is 0, the live round counts 1 of the 1 pounce and tongue holds begun in the round (live from tick 1200)',
    ]);
    // it begins on the live tick, before the phase frame, and is open at the live moment: all of it is live
    expect(run([...tongue(1200, 1240).slice(0, 1), LIVE, ...tongue(1200, 1240).slice(1), ...close(40, 1)], { statRule: 'live' }).problems).toEqual([]);
    // begun and over on the live tick, before the phase frame: no pin
    expect(run([...tongue(1200, 1200), LIVE, ...close(0, 0)], { statRule: 'live' }).problems).toEqual([]);
  });

  it('the first counted fact can find the round live before the poll writes its frame: the frame tick or the one before', () => {
    const across = (ticks: number) => run([...tongue(1100, 1220).slice(0, 1), LIVE, ...tongue(1100, 1220).slice(1), ...close(ticks, 1)], { statRule: 'live' });
    // found live on tick 1199 by a fact that wrote no frame (a hit): 21 ticks
    expect(across(21).problems).toEqual([]);
    expect(across(21).rounds[0].liveTick).toBe(1199);
    expect(across(20).rounds[0].liveTick).toBe(1200);
    // two ticks before the frame is no boundary of the writer's
    expect(across(22).problems).toHaveLength(2);
    expect(across(22).rounds[0].liveTick).toBe(1200);
    // a hold that ended on the frame's tick, before the frame: over before live (the poll), or open when a fact
    // found the round live on that tick (one pin, 0 ticks) or on the tick before (one pin, 1 tick)
    const ended = (ticks: number, pins: number) => run([...tongue(1100, 1200), LIVE, ...close(ticks, pins)], { statRule: 'live' }).problems;
    expect([ended(0, 0), ended(0, 1), ended(1, 1)]).toEqual([[], [], []]);
    expect(ended(1, 0)).toHaveLength(2); // ticks with no pin
    expect(ended(100, 1)).toHaveLength(3); // the whole hold: against the frame's own moment a pin and both ends' ticks too many
    // both ends of one moment: a pin with the ticks of another moment is refused
    const two = (bobTicks: number, aliceTicks: number) => run([
      pinStart(1100, PIN_KIND.tongue, DAVE, BOB, CLASS_KIND.smoker), pinStart(1150, PIN_KIND.pounce, CAROL, ALICE), LIVE,
      pinEnd(1220, PIN_KIND.tongue, DAVE, BOB, 1100, PIN_END_REASON.other, HANDLE_NONE, { attacker_class: CLASS_KIND.smoker }),
      pinEnd(1230, PIN_KIND.pounce, CAROL, ALICE, 1150, PIN_END_REASON.other),
      row(3000, ALICE, STATS_CAUSE.round_end, { pinned_ticks: aliceTicks }), row(3000, BOB, STATS_CAUSE.round_end, { pinned_ticks: bobTicks }),
      row(3000, CAROL, STATS_CAUSE.round_end, { pin_ticks: aliceTicks }), row(3000, DAVE, STATS_CAUSE.round_end, { pin_ticks: bobTicks }),
      totals(3000, STATS_CAUSE.round_end, 4, { pins: 2 }), roundEnd(3000),
    ], { statRule: 'live' }).problems;
    expect([two(20, 30), two(21, 31)]).toEqual([[], []]);
    expect(two(20, 31)).toHaveLength(2);
    expect(two(21, 30)).toHaveLength(2);
  });

  it('a skill frame before live is written and counts in no row', () => {
    const clear = s5('record.skill_special_clear', 1150, { clearer: ALICE, pinner: DAVE, victim: BOB, pinner_class: CLASS_KIND.smoker, since_pin_ticks: -1, since_grab_ticks: 50, shove: 1, instant: 1 });
    const shove = (tick: number) => s5('record.skill_deadstop', tick, { survivor: ALICE, hunter: CAROL });
    const rows = (clears: number, deadstops: number, ticks: number, pins: number) => [
      row(3000, ALICE, STATS_CAUSE.round_end, { clears, deadstops }),
      row(3000, BOB, STATS_CAUSE.round_end, { pinned_ticks: ticks }),
      row(3000, CAROL, STATS_CAUSE.round_end, { deadstopped: deadstops }),
      row(3000, DAVE, STATS_CAUSE.round_end, { pin_ticks: ticks }),
      totals(3000, STATS_CAUSE.round_end, 4, { pins }), roundEnd(3000),
    ];
    // the hotfixed writer: the clear of the ready-up is in the file and in no row; the deadstop after live is in both
    const p = run([...tongue(1100, 1150, { reason: PIN_END_REASON.cleared_by_shove }), clear, shove(1180), LIVE, shove(1300), ...rows(0, 1, 0, 0)]);
    expect(p.problems).toEqual([]);
    expect(p.scope).toEqual({ rule: 'live', by: 'rows' });
    // the frames are all there for the skill scopes: two deadstops in the round, one of them live
    expect(p.skill.round.get(SID.alice)).toMatchObject({ clears: 1, deadstops: 2 });
    expect(p.skill.live.get(SID.alice)).toEqual({ deadstops: 1 });
    // the writer before the hotfix counted them all
    const old = run([...tongue(1100, 1150, { reason: PIN_END_REASON.cleared_by_shove }), clear, shove(1180), LIVE, shove(1300), ...rows(1, 2, 50, 1)]);
    expect(old.problems).toEqual([]);
    expect(old.scope).toEqual({ rule: 'round', by: 'rows' });
    // half of each is neither writer's
    const mixed = run([...tongue(1100, 1150, { reason: PIN_END_REASON.cleared_by_shove }), clear, shove(1180), LIVE, shove(1300), ...rows(1, 1, 0, 0)]);
    expect(mixed.scope).toEqual({ rule: 'live', by: 'default' });
    expect(mixed.problems).toEqual([`round 0 (half 1): ${SID.alice} clears: the row says 1, the round's skill frames (live from tick 1200) 0`]);
  });

  it('a pause does not move the boundary: after live, in the ready-up, and on the tick the round went live', () => {
    // paused and resumed in the live round: the second frame into live is no new boundary
    const later = run([...tongue(1100, 1400).slice(0, 1), LIVE, phase(1300, 5, 4), phase(1301, 4, 5), ...tongue(1100, 1400).slice(1), ...tongue(1500, 1520), ...close(220, 2)]);
    expect(later.problems).toEqual([]);
    expect(later.rounds[0]).toMatchObject({ liveTick: 1200, pinsCounted: 2 });
    // paused in the ready-up: the frame out of the pause goes back to ready-up, live is the first frame into live
    const early = run([...tongue(1100, 1220).slice(0, 1), phase(1150, 5, 2), phase(1151, 2, 5), LIVE, ...tongue(1100, 1220).slice(1), ...close(20, 1)]);
    expect(early.problems).toEqual([]);
    expect(early.rounds[0].liveTick).toBe(1200);
    // paused in the tick the round went live, before the poll wrote live: the pause's frame leaves live and marks it
    const race = (ticks: number) => run([...tongue(1100, 1220).slice(0, 1), phase(1200, 5, 4), phase(1201, 4, 5), ...tongue(1100, 1220).slice(1), ...close(ticks, 1)], { statRule: 'live' });
    expect(race(20).problems).toEqual([]);
    expect(race(20).rounds[0].liveTick).toBe(1200);
    expect(race(21).problems).toEqual([]);
    expect(race(19).problems).toHaveLength(2);
    expect(race(120).problems).toHaveLength(2);
  });

  it('a hand over before live: the hold is one pin of the live round, for whoever holds the body then', () => {
    // a bot takes Bob's place on tick 1150; the round goes live on 1200; the hold ends on 1220
    const p = run([
      pinStart(1100, PIN_KIND.tongue, DAVE, BOB, CLASS_KIND.smoker),
      pinEnd(1150, PIN_KIND.tongue, DAVE, BOB, 1100, PIN_END_REASON.other, HANDLE_NONE, { attacker_class: CLASS_KIND.smoker }),
      pinStart(1150, PIN_KIND.tongue, DAVE, BOT, CLASS_KIND.smoker),
      LIVE,
      pinEnd(1220, PIN_KIND.tongue, DAVE, BOT, 1150, PIN_END_REASON.cleared_by_kill, ALICE, { attacker_class: CLASS_KIND.smoker }),
      row(3000, BOB, STATS_CAUSE.round_end, { common_kills: 2 }),
      row(3000, DAVE, STATS_CAUSE.round_end, { pin_ticks: 20 }),
      row(3000, BOT, STATS_CAUSE.round_end, { pinned_ticks: 20 }),
      totals(3000, STATS_CAUSE.round_end, 3, { common_kills: 2, pins: 1 }),
      roundEnd(3000),
    ]);
    expect(p.problems).toEqual([]);
    expect(p.scope).toEqual({ rule: 'live', by: 'rows' });
    expect(p.rounds[0]).toMatchObject({ liveTick: 1200, pinsBegun: 1, pinsCounted: 1 });
    expect(p.pins.map((x) => [x.victim?.name, x.startTick, x.endTick, x.lengthTicks, x.continued])).toEqual([['Bob', 1100, 1150, 50, false], ['Hunter', 1150, 1220, 70, true]]);
  });

  it('a hand over after live: each body gets its own live part, the pinner all of it, one pin', () => {
    const frames = (bob: number, bot: number, dave: number, pins: number) => [
      pinStart(1100, PIN_KIND.tongue, DAVE, BOB, CLASS_KIND.smoker),
      LIVE,
      pinEnd(1210, PIN_KIND.tongue, DAVE, BOB, 1100, PIN_END_REASON.other, HANDLE_NONE, { attacker_class: CLASS_KIND.smoker }),
      pinStart(1210, PIN_KIND.tongue, DAVE, BOT, CLASS_KIND.smoker),
      pinEnd(1220, PIN_KIND.tongue, DAVE, BOT, 1210, PIN_END_REASON.cleared_by_kill, ALICE, { attacker_class: CLASS_KIND.smoker }),
      row(3000, BOB, STATS_CAUSE.round_end, { pinned_ticks: bob }),
      row(3000, DAVE, STATS_CAUSE.round_end, { pin_ticks: dave }),
      row(3000, BOT, STATS_CAUSE.round_end, { pinned_ticks: bot }),
      totals(3000, STATS_CAUSE.round_end, 3, { pins }),
      roundEnd(3000),
    ];
    const p = run(frames(10, 10, 20, 1));
    expect(p.problems).toEqual([]);
    expect(p.rounds[0]).toMatchObject({ liveTick: 1200, pinsBegun: 1, pinsCounted: 1 });
    // the second interval is not a second pin
    expect(run(frames(10, 10, 20, 2), { statRule: 'live' }).problems).toEqual([
      'round 0 (half 1): record.round_stats pins is 2, the live round counts 1 of the 1 pounce and tongue holds begun in the round (live from tick 1200)',
    ]);
  });

  it('the pinner hands his body over before live: the new pinner has the live part', () => {
    // Carol takes the smoker over from Dave on tick 1150
    const p = run([
      pinStart(1100, PIN_KIND.tongue, DAVE, BOB, CLASS_KIND.smoker),
      pinEnd(1150, PIN_KIND.tongue, DAVE, BOB, 1100, PIN_END_REASON.other, HANDLE_NONE, { attacker_class: CLASS_KIND.smoker }),
      pinStart(1150, PIN_KIND.tongue, CAROL, BOB, CLASS_KIND.smoker),
      LIVE,
      pinEnd(1220, PIN_KIND.tongue, CAROL, BOB, 1150, PIN_END_REASON.other, HANDLE_NONE, { attacker_class: CLASS_KIND.smoker }),
      row(3000, BOB, STATS_CAUSE.round_end, { pinned_ticks: 20 }),
      row(3000, CAROL, STATS_CAUSE.round_end, { pin_ticks: 20 }),
      row(3000, DAVE, STATS_CAUSE.round_end, { damage_as_infected: 4 }),
      totals(3000, STATS_CAUSE.round_end, 3, { damage_as_infected: 4, pins: 1 }),
      roundEnd(3000),
    ]);
    expect(p.problems).toEqual([]);
    expect(p.rounds[0]).toMatchObject({ liveTick: 1200, pinsBegun: 1, pinsCounted: 1 });
  });

  it('a round that never went live counts nothing; a restarted round is live from its own frame, not from the round before', () => {
    const p = run([
      LIVE,
      ...tongue(1300, 1340),
      ...close(40, 1),
      phase(3001, 6, 4),
      // the round is started again while the phase still reads round end; it never leaves the ready-up
      roundStart(4000, 0), phase(4001, 2, 6),
      pinStart(4100, PIN_KIND.pounce, CAROL, ALICE),
      pinEnd(4150, PIN_KIND.pounce, CAROL, ALICE, 4100, PIN_END_REASON.other),
      totals(5000, STATS_CAUSE.round_end, 0, { pins: 0 }),
      roundEnd(5000),
    ]);
    expect(p.problems).toEqual([]);
    expect(p.rounds.filter((r) => r.counted).map((r) => [r.startTick, r.liveTick, r.pinsBegun, r.pinsCounted])).toEqual([[1000, 1200, 1, 1], [4000, null, 1, 0]]);
    // a restart in the live round: the frame that leaves live comes a tick after the round start and marks nothing
    const again = run([
      LIVE,
      ...tongue(1300, 1340),
      // the writer closes the old round right after the new round start, on its tick
      roundStart(4000, 0),
      row(4000, BOB, STATS_CAUSE.round_end, { pinned_ticks: 40 }), row(4000, DAVE, STATS_CAUSE.round_end, { pin_ticks: 40 }),
      totals(4000, STATS_CAUSE.round_end, 2, { pins: 1 }),
      phase(4001, 2, 4),
      ...tongue(4100, 4150),
      phase(4200, 4, 2),
      ...tongue(4300, 4330),
      row(5000, BOB, STATS_CAUSE.round_end, { pinned_ticks: 30 }), row(5000, DAVE, STATS_CAUSE.round_end, { pin_ticks: 30 }),
      totals(5000, STATS_CAUSE.round_end, 2, { pins: 1 }), roundEnd(5000),
    ]);
    expect(again.problems).toEqual([]);
    expect(again.scope).toEqual({ rule: 'live', by: 'rows' });
    expect(again.rounds.filter((r) => r.counted).map((r) => [r.startTick, r.liveTick, r.pinsBegun, r.pinsCounted])).toEqual([[1000, 1200, 1, 1], [4000, 4200, 2, 1]]);
  });

  it('a capture from before the hotfix is told by its rows: the whole hold and every pin of the round, no problem', () => {
    // the review's fixture: the old totals of the hold 1100 to 1220
    const across = run([...tongue(1100, 1220).slice(0, 1), LIVE, ...tongue(1100, 1220).slice(1), ...close(120, 1)]);
    expect(across.problems).toEqual([]);
    expect(across.scope).toEqual({ rule: 'round', by: 'rows' });
    expect(across.rounds[0]).toMatchObject({ liveTick: 1200, pinsBegun: 1, pinsCounted: 1 });
    const before = run([...tongue(1100, 1150), LIVE, ...close(50, 1)]);
    expect(before.problems).toEqual([]);
    expect(before.scope).toEqual({ rule: 'round', by: 'rows' });
    // held to the live rule alone they are what the review saw the other way round
    expect(run([...tongue(1100, 1220).slice(0, 1), LIVE, ...tongue(1100, 1220).slice(1), ...close(120, 1)], { statRule: 'live' }).problems).toEqual([
      'round 0 (half 1): 0x00100002 pinned_ticks is 120, the live part of the pounce and tongue intervals on that player ended in the round sums to 20 (live from tick 1200)',
      'round 0 (half 1): 0x00100004 pin_ticks is 120, the live part of the intervals that player held that ended in the round sums to 20 (live from tick 1200)',
    ]);
    expect(run([...tongue(1100, 1150), LIVE, ...close(50, 1)], { statRule: 'live' }).problems).toEqual([
      'round 0 (half 1): record.round_stats pins is 1, the live round counts 0 of the 1 pounce and tongue holds begun in the round (live from tick 1200)',
      'round 0 (half 1): 0x00100002 pinned_ticks is 50, the live part of the pounce and tongue intervals on that player ended in the round sums to 0 (live from tick 1200)',
      'round 0 (half 1): 0x00100004 pin_ticks is 50, the live part of the intervals that player held that ended in the round sums to 0 (live from tick 1200)',
    ]);
    // and the hotfixed numbers held to the old rule alone are the review's two and three errors
    expect(run([...tongue(1100, 1220).slice(0, 1), LIVE, ...tongue(1100, 1220).slice(1), ...close(20, 1)], { statRule: 'round' }).problems).toEqual([
      'round 0 (half 1): 0x00100002 pinned_ticks is 20, the pounce and tongue intervals on that player ended in the round sum to 120',
      'round 0 (half 1): 0x00100004 pin_ticks is 20, the intervals that player held that ended in the round sum to 120',
    ]);
    expect(run([...tongue(1100, 1150), LIVE, ...close(0, 0)], { statRule: 'round' }).problems).toHaveLength(3);
    // rows that fit neither writer are held to the live rule
    const neither = run([...tongue(1100, 1220).slice(0, 1), LIVE, ...tongue(1100, 1220).slice(1), ...close(77, 1)]);
    expect(neither.scope).toEqual({ rule: 'live', by: 'default' });
    expect(neither.problems).toHaveLength(2);
    expect(neither.problems[0]).toContain('sums to 20 (live from tick 1200)');
  });

  it('the build of the first canary (matches 1479 and 1480) is read with the whole round rule, whatever its rows say', () => {
    expect(STAGE5_ROUND_RULE_BUILDS).toEqual(['73d5728b3a38c807155a5cf2390d3c90613f5017']);
    expect(stage5BuildRule(CANARY_BUILD)).toBe('round');
    expect(stage5BuildRule(`l4dsrc server.so standalone ${STAGE5_ROUND_RULE_BUILDS[0]}+dirty`)).toBe('round');
    expect(stage5BuildRule('l4dsrc server.so standalone 0aa0c21e2f6a4c2b9d3e5f60718293a4b5c6d7e8')).toBeNull();
    expect(stage5BuildRule('l4dsrc server.so standalone')).toBeNull();
    expect(stage5BuildRule('commit unknown (no build stamp)')).toBeNull();
    expect(stage5BuildRule(undefined)).toBeNull();
    const old = run([...tongue(1100, 1220).slice(0, 1), LIVE, ...tongue(1100, 1220).slice(1), ...close(120, 1)], undefined, CANARY_BUILD);
    expect(old.problems).toEqual([]);
    expect(old.scope).toEqual({ rule: 'round', by: 'build' });
    expect(old.rounds[0]).toMatchObject({ liveTick: 1200, pinsBegun: 1, pinsCounted: 1 });
    // that build never wrote the live part: such rows are a fault there
    const odd = run([...tongue(1100, 1220).slice(0, 1), LIVE, ...tongue(1100, 1220).slice(1), ...close(20, 1)], undefined, CANARY_BUILD);
    expect(odd.scope).toEqual({ rule: 'round', by: 'build' });
    expect(odd.problems).toHaveLength(2);
    // the caller's rule goes before the build's
    expect(run([...tongue(1100, 1220).slice(0, 1), LIVE, ...tongue(1100, 1220).slice(1), ...close(20, 1)], { statRule: 'live' }, CANARY_BUILD).scope).toEqual({ rule: 'live', by: 'option' });
  });

  it('one writer wrote the whole record: a round that fits only the live rule settles it for a round that fits only the old one', () => {
    const p = run([
      ...tongue(1100, 1220).slice(0, 1), LIVE, ...tongue(1100, 1220).slice(1), ...close(20, 1),
      phase(3001, 7, 4),
      roundStart(5000, 1), phase(5001, 2, 7),
      pinStart(5100, PIN_KIND.pounce, CAROL, ALICE),
      phase(5200, 4, 2),
      pinEnd(5250, PIN_KIND.pounce, CAROL, ALICE, 5100, PIN_END_REASON.other),
      row(7000, ALICE, STATS_CAUSE.round_end, { pinned_ticks: 150 }), row(7000, CAROL, STATS_CAUSE.round_end, { pin_ticks: 150 }),
      totals(7000, STATS_CAUSE.round_end, 2, { pins: 1 }), roundEnd(7000),
    ]);
    expect(p.scope).toEqual({ rule: 'live', by: 'rows' });
    expect(p.problems).toEqual([
      'round 1 (half 2): 0x00100001 pinned_ticks is 150, the live part of the pounce and tongue intervals on that player ended in the round sums to 50 (live from tick 5200)',
      'round 1 (half 2): 0x00100003 pin_ticks is 150, the live part of the intervals that player held that ended in the round sums to 50 (live from tick 5200)',
    ]);
  });

  it('a record with no phase frame has no boundary: the round is read whole, as before', () => {
    const p = projectStage5(readMapiRecord(buildStage5Record({ frames: [...ROSTER, roundStart(1000, 0), ...tongue(1100, 1220), ...close(120, 1)] })));
    expect(p.phaseKnown).toBe(false);
    expect(p.problems).toEqual([]);
    expect(p.scope).toEqual({ rule: 'live', by: 'default' });
    expect(p.rounds[0]).toMatchObject({ liveTick: null, pinsBegun: 1, pinsCounted: 1 });
  });

  it('the stored report carries the rule and each round\'s live tick and counted pins', () => {
    const s = stage5ReportSection(run([...tongue(1100, 1150), ...tongue(1160, 1220).slice(0, 1), LIVE, ...tongue(1160, 1220).slice(1), ...close(20, 1)]));
    expect(s.scope).toEqual({ rule: 'live', by: 'rows' });
    expect(s.rounds[0]).toMatchObject({ liveTick: 1200, pinsBegun: 2, pinsCounted: 1 });
    expect(s.pins).toEqual({ intervals: 2, open: 0, byKind: { tongue: { count: 2, ticks: 110 } }, faults: [] });
    expect(JSON.parse(JSON.stringify(s))).toEqual(s);
    expect(s.problems).toEqual([]);
  });
});

describe('final review fixes: fake_loss is a part of dropped', () => {
  type Win = Partial<Stage5Fields<'record.usercmd_window'>>;
  const win = (tick: number, player: number, f: Win = {}) => s5('record.usercmd_window', tick, {
    player, window_ticks: 128, packets: 128, cmds: 128, max_burst: 1, longest_stall_ticks: 1, ping_ms: 40, lerp_ms: 15.625, jitter_ms: 0.5, ...f,
  });
  const read = (frames: Buffer[], buildId?: string) =>
    projectStage5(readMapiRecord(buildStage5Record({ header: { matchId: '5150', buildId }, frames: [...ROSTER, roundStart(1000, 0), ...frames], end: false })));
  const build = (commit: string) => `l4dsrc server.so standalone ${commit}`;
  const FIRST_CANARY = '73d5728b3a38c807155a5cf2390d3c90613f5017', HOTFIX = '80bf72f86637c539c4e807c936de042bb88e1eee';
  const FIXED = '595a0db1b180a8d0d8943a0fb4b97669f5788d54';
  // the six windows of the soak of 13 December 2026: fake_loss beside dropped 0
  const SOAK = [win(1128, ALICE, { fake_loss: 11 }), win(1256, ALICE, { fake_loss: 4 }), win(1384, BOB, { fake_loss: 7 })];

  it('the builds that booked the whole sequence disparity are listed; every other header is read as a fixed writer', () => {
    expect(STAGE5_RAW_FAKE_LOSS_BUILDS).toEqual([...STAGE5_ROUND_RULE_BUILDS, HOTFIX]);
    expect(STAGE5_RAW_FAKE_LOSS_BUILDS).toContain(FIRST_CANARY);
    for (const c of STAGE5_RAW_FAKE_LOSS_BUILDS) expect(stage5FakeLossRule(build(c))).toEqual({ rule: 'sequence_disparity', by: 'build' });
    for (const id of [build(FIXED), 'l4dsrc server.so standalone', '', null, undefined, build(HOTFIX.slice(0, 39)), build(`${HOTFIX}0`), HOTFIX.toUpperCase()]) {
      expect(stage5FakeLossRule(id)).toEqual({ rule: 'part_of_dropped', by: 'default' });
    }
  });

  it('a new build: a window with fake_loss above dropped is a problem, one line each', () => {
    for (const id of [build(FIXED), undefined]) {
      const p = read(SOAK, id);
      expect(p.problems).toEqual([
        expect.stringMatching(/^record\.usercmd_window at tick 1128 \(frame \d+\): fake_loss 11 is above dropped 0 \(fake loss is a part of the dropped packets\)$/),
        expect.stringMatching(/^record\.usercmd_window at tick 1256 \(frame \d+\): fake_loss 4 is above dropped 0 /),
        expect.stringMatching(/^record\.usercmd_window at tick 1384 \(frame \d+\): fake_loss 7 is above dropped 0 /),
      ]);
      expect(p.usercmdFakeLoss).toEqual({ rule: 'part_of_dropped', by: 'default', overDropped: 3 });
    }
    // above a dropped count that is not 0 is the same fault
    const more = read([win(1128, ALICE, { dropped: 2, fake_loss: 3 })], build(FIXED));
    expect(more.problems).toEqual([expect.stringMatching(/fake_loss 3 is above dropped 2 /)]);
    expect(more.usercmdFakeLoss.overDropped).toBe(1);
  });

  it('a record of the first canary or of the hotfix image: the same windows are counted, not a problem', () => {
    for (const c of [FIRST_CANARY, HOTFIX]) {
      const p = read(SOAK, build(c));
      expect(p.problems).toEqual([]);
      expect(p.usercmdFakeLoss).toEqual({ rule: 'sequence_disparity', by: 'build', overDropped: 3 });
      // the sums are the file's own numbers, old rule or new
      expect(p.usercmd.get(SID.alice)).toMatchObject({ windows: 2, dropped: 0, fakeLoss: 15 });
      expect(p.usercmd.get(SID.bob)).toMatchObject({ windows: 1, dropped: 0, fakeLoss: 7 });
    }
  });

  it('fake_loss up to dropped is in order on every build', () => {
    const fine = [win(1128, ALICE), win(1256, ALICE, { dropped: 3 }), win(1384, ALICE, { dropped: 3, fake_loss: 2 }), win(1512, ALICE, { dropped: 3, fake_loss: 3 })];
    for (const id of [build(FIXED), build(FIRST_CANARY), build(HOTFIX), undefined]) {
      const p = read(fine, id);
      expect(p.problems).toEqual([]);
      expect(p.usercmdFakeLoss.overDropped).toBe(0);
      expect(p.usercmd.get(SID.alice)).toMatchObject({ windows: 4, dropped: 9, fakeLoss: 5 });
    }
  });

  it('the report section says the rule and the count', () => {
    const old = stage5ReportSection(read(SOAK, build(HOTFIX)));
    expect(old.usercmdFakeLoss).toEqual({ rule: 'sequence_disparity', by: 'build', overDropped: 3 });
    expect(old.problems).toEqual([]);
    const fixed = stage5ReportSection(read(SOAK, build(FIXED)));
    expect(fixed.usercmdFakeLoss).toEqual({ rule: 'part_of_dropped', by: 'default', overDropped: 3 });
    expect(fixed.problems).toHaveLength(3);
    expect(JSON.parse(JSON.stringify(fixed))).toEqual(fixed);
  });
});

describe('final review fixes: a pop beside bile that was not this boomer\'s', () => {
  const EXPLODE_ROW = 'record 0x1709 record.boomer_explode tick:u32 seq:u32 boomer:handle killer:handle splashed:u8 shoved:u8';
  const explode = (tick: number, boomer: number, killer: number, splashed: number) =>
    frame(0x1709, new RecBytes().u32(tick).u32(tick).u32(boomer).u32(killer).u8(splashed).u8(0).bytes());
  const pop = (tick: number, survivor: number, boomer: number) => s5('record.skill_boomer_pop', tick, { survivor, boomer, shoves: 0, alive_ticks: 90 });
  const read = (frames: Buffer[]) => projectStage5(readMapiRecord(buildStage5Record({
    schema: `${STAGE5_TEST_SCHEMA}\n${EXPLODE_ROW}`, frames: [...ROSTER, roundStart(1000, 0), phase(1000, 4), ...frames], end: false,
  })));
  const fields = (tick: number, boomer: number) => ({ tick, seq: 1, survivor: BOB, boomer, shoves: 0, alive_ticks: 90 });

  it('stage5PopBesideBile: the pop\'s own record.boomer_explode says splashed', () => {
    expect(stage5PopBesideBile(fields(1800, DAVE), { tick: 1800, boomer: DAVE, splashed: 1 })).toBe(true);
    expect(stage5PopBesideBile(fields(1800, DAVE), { tick: 1800, boomer: DAVE, splashed: 0 })).toBe(false);
    // another boomer's event, or an event of another tick, says nothing of this pop
    expect(stage5PopBesideBile(fields(1800, DAVE), { tick: 1800, boomer: CAROL, splashed: 1 })).toBe(false);
    expect(stage5PopBesideBile(fields(1800, DAVE), { tick: 1799, boomer: DAVE, splashed: 1 })).toBe(false);
    expect(stage5PopBesideBile(fields(1800, DAVE), null)).toBe(false);
    expect(stage5PopBesideBile(fields(1800, DAVE))).toBe(false);
    expect(STAGE5_POPS_BESIDE_BILE).toBe('boomer_pops_beside_bile');
  });

  it('the projection counts every pop, and marks the ones beside splashed 1', () => {
    const p = read([
      // a clean kill, nobody covered
      explode(1800, DAVE, BOB, 0), pop(1800, BOB, DAVE),
      // a clean kill while another boomer's bile is still on a survivor: the game's count says splashed
      explode(2000, CAROL, ALICE, 1), pop(2000, ALICE, CAROL),
      // a splash by his own blast: no pop is written, and the event marks no later pop
      explode(2200, DAVE, ALICE, 1),
      explode(2400, CAROL, BOB, 0), pop(2400, BOB, CAROL),
    ]);
    expect(p.problems).toEqual([]);
    expect(p.frameCounts['record.skill_boomer_pop']).toBe(3);
    expect(counters(p.skill.all)).toEqual({
      [SID.alice]: { boomer_pops: 1, boomer_pops_beside_bile: 1 },
      [SID.bob]: { boomer_pops: 2 },
    });
    expect(counters(p.skill.live)).toEqual(counters(p.skill.all));
  });

  it('a record without the event row counts its pops as before', () => {
    const p = projectStage5(readMapiRecord(buildStage5Record({ frames: [...ROSTER, roundStart(1000, 0), phase(1000, 4), pop(1800, BOB, DAVE)], end: false })));
    expect(p.problems).toEqual([]);
    expect(counters(p.skill.all)).toEqual({ [SID.bob]: { boomer_pops: 1 } });
  });
});
