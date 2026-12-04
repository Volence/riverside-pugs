import { halfMaximaHr2, halfPartsHr2, type AltRaw } from '../../../../src/altScore';
import { ALT_MAP_LENGTHS } from '../../../../src/altMapLengthTable';
import { BUILT_IN_HR_RULES, type HrRules } from '../../hooks/useHrRules';

/** "A half, played out": three made-up halves on Dead Air 3, run through the
 *  real rule. A scenario is a list of keyframes (time, how far along the map
 *  the team is, and the four survivors); between two keyframes everything
 *  moves in a straight line. The running numbers are built the way the
 *  plugin builds them (raw sums of health x ground, a tank paid when it goes)
 *  and turned into points by halfPartsHr2 from src/altScore.ts, so every
 *  number the strip shows is the rule's own. Every function takes the rule
 *  numbers in force (hooks/useHrRules.ts), the built-in ones by default. */

export const MAP_LENGTH = ALT_MAP_LENGTHS.l4d_vs_airport03_garage;
/** The most a half can score here: walking + tank + saferoom (987 + 300 +
 *  500 with the built-in numbers). */
export function maximaOf(r: HrRules = BUILT_IN_HR_RULES): { walk: number; tank: number; door: number; total: number } {
  return halfMaximaHr2(MAP_LENGTH, r);
}
const BUILT_IN_MAX = maximaOf();
export const MAX_WALK = BUILT_IN_MAX.walk;
export const MAX_TANK = BUILT_IN_MAX.tank;
export const MAX_DOOR = BUILT_IN_MAX.door;
export const MAX_TOTAL = BUILT_IN_MAX.total;

export interface Surv {
  state: 'up' | 'down' | 'dead';
  green: number;
  temp: number;
  /** Pills in hand: 50, or 0 (SCENARIO_PILLS; counted at the rule's pill value). */
  held: number;
  /** Revive health left: 60, 30 or 0. */
  revive: number;
}

export interface Frame {
  /** 0..1 of the play time. */
  t: number;
  /** 0..1 of the map covered. */
  pos: number;
  team: readonly Surv[];
  /** The tank's health left, 0..1, while one is on the map. */
  tank?: number;
  /** The survivors who are up made it into the end saferoom here. */
  inside?: boolean;
}

export interface Scenario {
  id: 'clean' | 'rough' | 'wipe';
  label: string;
  frames: readonly Frame[];
  /** The tank fight: from this frame index to this one. `killed` false means
   *  the team wiped at frame `to` with the tank still up. */
  tank: { from: number; to: number; killed: boolean };
}

/** What `held` says for pills in hand in the stories below. They are scaled to
 *  the rule's pill value when counted (50 with the built-in numbers). */
const SCENARIO_PILLS = 50;
const s = (green: number, held = SCENARIO_PILLS, temp = 0, revive = 60, state: Surv['state'] = 'up'): Surv => ({ state, green, temp, held, revive });
const four = (x: Surv): Surv[] => [x, x, x, x];
const FRESH = s(100);

export const SCENARIOS: readonly Scenario[] = [
  {
    id: 'clean',
    label: 'Clean run',
    frames: [
      { t: 0, pos: 0, team: four(FRESH) },
      { t: 0.36, pos: 0.4, team: four(s(90)), tank: 1 },
      { t: 0.56, pos: 0.45, team: four(s(85)), tank: 0 },
      { t: 0.92, pos: 1, team: four(s(80)), inside: true },
      { t: 1, pos: 1, team: four(s(80)), inside: true },
    ],
    tank: { from: 1, to: 2, killed: true },
  },
  {
    id: 'rough',
    label: 'Rough run, still made it',
    frames: [
      { t: 0, pos: 0, team: four(FRESH) },
      { t: 0.18, pos: 0.2, team: four(s(60)) },
      { t: 0.34, pos: 0.4, team: four(s(45)), tank: 1 },
      // One survivor goes down in the fight.
      { t: 0.45, pos: 0.42, team: [s(35), s(35), s(35), s(0, 50, 0, 60, 'down')], tank: 0.5 },
      // Tank dead: three took their pills, the fourth is back up on a revive.
      { t: 0.56, pos: 0.45, team: [s(25, 0, 40), s(25, 0, 40), s(25, 0, 40), s(1, 50, 30, 30)], tank: 0 },
      { t: 0.92, pos: 1, team: [s(20, 0, 10), s(20, 0, 10), s(20, 0, 10), s(1, 0, 20, 30)], inside: true },
      { t: 1, pos: 1, team: [s(20, 0, 10), s(20, 0, 10), s(20, 0, 10), s(1, 0, 20, 30)], inside: true },
    ],
    tank: { from: 2, to: 4, killed: true },
  },
  {
    id: 'wipe',
    label: 'Wiped at the tank',
    frames: [
      { t: 0, pos: 0, team: four(FRESH) },
      { t: 0.3, pos: 0.35, team: four(s(70)) },
      { t: 0.42, pos: 0.45, team: four(s(60)), tank: 1 },
      { t: 0.62, pos: 0.46, team: [s(30), s(30), s(0, 50, 0, 60, 'down'), s(0, 50, 0, 60, 'down')], tank: 0.55 },
      { t: 0.8, pos: 0.46, team: [s(0, 0, 0, 0, 'dead'), s(0, 0, 0, 0, 'dead'), s(0, 50, 0, 60, 'down'), s(0, 50, 0, 60, 'down')], tank: 0.25 },
      { t: 1, pos: 0.46, team: [s(0, 0, 0, 0, 'dead'), s(0, 0, 0, 0, 'dead'), s(0, 50, 0, 60, 'down'), s(0, 50, 0, 60, 'down')], tank: 0.25 },
    ],
    tank: { from: 2, to: 4, killed: false },
  },
];

/** What a survivor counts for in each raw part: dead counts nothing and a
 *  survivor who is down counts no green health. */
function parts(x: Surv, r: HrRules): { ws: number; wt: number; wr: number } {
  if (x.state === 'dead') return { ws: 0, wt: 0, wr: 0 };
  return { ws: x.state === 'down' ? 0 : x.green, wt: x.temp + x.held * (r.pillStore / SCENARIO_PILLS), wr: x.revive };
}

/** A survivor's points: green in full, temp, pills in hand and revive
 *  health a quarter each (survivorPoints in src/altScore.ts, with the pill
 *  store taken as a number so it can move in a straight line). */
function points(x: Surv, r: HrRules): number {
  const p = parts(x, r);
  return p.ws + r.pills * p.wt + r.revives * p.wr;
}

/** Team health, 0..1: the survivors' points over 4 x a fresh survivor. */
function teamHealth(team: readonly Surv[], r: HrRules): number {
  return team.reduce((acc, x) => acc + points(x, r), 0) / (r.teamSize * r.full);
}

const lerp = (a: number, b: number, f: number) => a + (b - a) * f;

/** The team at a point inside a segment: numbers in a straight line, the
 *  state of the segment's end once it is reached, its start before. */
function teamAt(a: Frame, b: Frame, f: number): Surv[] {
  return a.team.map((x, i) => {
    const y = b.team[i];
    return {
      state: f >= 1 ? y.state : x.state,
      green: lerp(x.green, y.green, f),
      temp: lerp(x.temp, y.temp, f),
      held: lerp(x.held, y.held, f),
      revive: lerp(x.revive, y.revive, f),
    };
  });
}

/** Team sums of the three raw parts. */
function teamParts(team: readonly Surv[], rules: HrRules): { s: number; t: number; r: number } {
  return team.reduce((acc, x) => {
    const p = parts(x, rules);
    return { s: acc.s + p.ws, t: acc.t + p.wt, r: acc.r + p.wr };
  }, { s: 0, t: 0, r: 0 });
}

export type Phase = 'walk' | 'tank' | 'tankDown' | 'saferoom' | 'wipe';

export interface Snapshot {
  t: number;
  pos: number;
  /** Team health, 0..1: the four survivors' points over 4 x 127.5. */
  health: number;
  alive: number;
  up: number;
  /** Tank health left 0..1 while one is on the map, else null. */
  tank: number | null;
  phase: Phase;
  walk: number;
  tankDmg: number;
  tankHealth: number;
  door: number;
  total: number;
  /** Walking ground covered while the tank is up, waiting to be paid. */
  waiting: number;
}

/** Where scenario `sc` stands at play time `t` (0..1). */
export function simulate(sc: Scenario, t: number, rules: HrRules = BUILT_IN_HR_RULES): Snapshot {
  const T = Math.min(1, Math.max(0, t));
  const f = sc.frames;
  const raw: AltRaw = { ws: 0, wt: 0, wr: 0, ts: 0, tt: 0, tr: 0, ds: 0, dt: 0, dr: 0 };
  let pending = 0;
  let share = 0;
  let team: Surv[] = f[0].team.map((x) => ({ ...x }));
  let pos = f[0].pos;
  let tank: number | null = f[0].tank ?? null;
  let doorPaid = false;
  for (let i = 0; i + 1 < f.length; i++) {
    const a = f[i];
    const b = f[i + 1];
    if (T < a.t) break;
    const frac = b.t === a.t ? 1 : Math.min(1, (T - a.t) / (b.t - a.t));
    const end = teamAt(a, b, frac);
    const endPos = lerp(a.pos, b.pos, frac);
    const dpos = endPos - a.pos;
    const inTank = i >= sc.tank.from && i < sc.tank.to;
    if (inTank) {
      pending += dpos;
    } else if (dpos > 0) {
      // Health moves in a straight line, so the ground pays at the average.
      const p0 = teamParts(a.team, rules);
      const p1 = teamParts(end, rules);
      raw.ws += dpos * (p0.s + p1.s) / 2;
      raw.wt += dpos * (p0.t + p1.t) / 2;
      raw.wr += dpos * (p0.r + p1.r) / 2;
    }
    if (a.tank !== undefined && b.tank !== undefined) {
      const left = lerp(a.tank, b.tank, frac);
      tank = left;
      share = Math.max(share, 1 - left);
    } else if (b.tank !== undefined && frac >= 1) {
      tank = b.tank;
    } else if (a.tank !== undefined && b.tank === undefined) {
      tank = null;
    }
    // The tank dies: its two parts, and the ground walked meanwhile paid at the health now.
    if (sc.tank.killed && i + 1 === sc.tank.to && frac >= 1) {
      share = 1;
      tank = null;
      const p = teamParts(b.team, rules);
      raw.ts = p.s; raw.tt = p.t; raw.tr = p.r;
      raw.ws += pending * p.s; raw.wt += pending * p.t; raw.wr += pending * p.r;
      pending = 0;
    }
    if (b.inside && frac >= 1 && !doorPaid) {
      doorPaid = true;
      const inside = b.team.filter((x) => x.state === 'up');
      const p = teamParts(inside, rules);
      raw.ds = p.s; raw.dt = p.t; raw.dr = p.r;
    }
    team = end;
    pos = endPos;
    if (frac < 1) break;
  }
  const res = halfPartsHr2(raw, MAP_LENGTH, share, rules);
  const health = teamHealth(team, rules);
  const alive = team.filter((x) => x.state !== 'dead').length;
  const up = team.filter((x) => x.state === 'up').length;
  const tankFrom = f[sc.tank.from].t;
  const tankTo = f[sc.tank.to].t;
  const phase: Phase = doorPaid ? 'saferoom'
    : !sc.tank.killed && T >= tankTo ? 'wipe'
    : T >= tankFrom && T < tankTo ? 'tank'
    : sc.tank.killed && T >= tankTo && T < tankTo + 0.12 ? 'tankDown'
    : 'walk';
  return {
    t: T, pos, health, alive, up, tank, phase,
    walk: res.walk, tankDmg: res.tankDmg, tankHealth: res.tankHealth, door: res.door, total: res.total,
    waiting: pending,
  };
}

/** The team health line for the chart: [map covered, team health] at every
 *  keyframe up to play time t, plus where the team is now. */
export function healthPath(sc: Scenario, t: number, r: HrRules = BUILT_IN_HR_RULES): [number, number][] {
  const out: [number, number][] = [];
  for (const fr of sc.frames) {
    if (fr.t > t) break;
    out.push([fr.pos, teamHealth(fr.team, r)]);
  }
  const now = simulate(sc, t, r);
  const last = out[out.length - 1];
  if (!last || last[0] !== now.pos || last[1] !== now.health) out.push([now.pos, now.health]);
  return out;
}

const n = (v: number) => v.toLocaleString('en-US');
const pctOf = (share: number) => Math.round(share * 100);
const WORDS = ['no', 'one', 'two', 'three', 'all four'];

/** The one line under the strip while it plays. */
export function caption(sc: Scenario, snap: Snapshot, r: HrRules = BUILT_IN_HR_RULES): string {
  const h = pctOf(snap.health);
  switch (snap.phase) {
    case 'walk':
      if (snap.t === 0) return 'Leaving the saferoom at full health. Every step pays the most it can.';
      return `Walking at ${h}% team health: every step pays ${h}% of what it could.`;
    case 'tank':
      return `Tank! Walking is paused while it is alive. ${snap.tankDmg} of ${n(r.tankDmgPool)} earned for damage so far.`;
    case 'tankDown':
      return `Tank down at ${h}% team health: ${snap.tankDmg} for damage + ${snap.tankHealth} for health.`;
    case 'saferoom':
      return takeaway(sc, simulate(sc, 1, r), r);
    case 'wipe':
      return takeaway(sc, simulate(sc, 1, r), r);
  }
}

/** The line each scenario ends on. */
export function takeaway(sc: Scenario, end: Snapshot, r: HrRules = BUILT_IN_HR_RULES): string {
  switch (sc.id) {
    case 'clean':
      return `Clean run: ${n(end.total)} of a possible ${n(maximaOf(r).total)}. Healthy all the way, so every part paid close to full.`;
    case 'rough':
      return `Rough run: ${n(end.total)}. They made it, but every step after the damage paid less, and ${WORDS[end.up]} survivors at ${pctOf(end.health)}% bank ${n(end.door)} of ${n(r.doorPool)} in the saferoom.`;
    case 'wipe':
      return `Wiped at the tank: ${n(end.total)}. No saferoom points, but the ${n(end.walk)} walking points and ${end.tankDmg} for the damage they did to the tank still count.`;
  }
}
