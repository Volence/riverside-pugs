import { HR2, halfPartsHr2, walkPoolHr2, type AltRaw } from '../../../../src/altScore';
import { FULL } from './healthModel';
import { MAP_LENGTH, SCENARIOS, healthPath, simulate, type Scenario } from './halfModel';

/** The numbers behind the three small "one part each" visuals (walking,
 *  tank, saferoom) on the page and the Discord cards. Same map as the rest
 *  of the page (Dead Air 3, 987 walking points) and the same stories, all
 *  through the rule's own halfPartsHr2. */

const ROUGH = SCENARIOS.find((s) => s.id === 'rough')!;
const WIPE = SCENARIOS.find((s) => s.id === 'wipe')!;
const zero: AltRaw = { ws: 0, wt: 0, wr: 0, ts: 0, tt: 0, tr: 0, ds: 0, dt: 0, dr: 0 };

/** The first play time at which the team has covered `pos` of the map. */
function timeAt(sc: Scenario, pos: number): number {
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 40; i++) {
    const mid = (lo + hi) / 2;
    if (simulate(sc, mid).pos >= pos - 1e-9) hi = mid; else lo = mid;
  }
  return hi;
}

export interface WalkMark {
  /** 0.25, 0.5, 0.75, 1. */
  at: number;
  earned: number;
  /** What the same ground pays at full health. */
  possible: number;
}

export interface WalkingPart {
  /** [map covered, team health] along the rough run. */
  line: [number, number][];
  marks: WalkMark[];
  pool: number;
  /** Where on the map the tank fight was (no walking paid while it is alive). */
  tank: [from: number, to: number];
}

/** Walking on the rough run: earned against possible at each quarter of the map. */
export function walkingPart(): WalkingPart {
  const pool = walkPoolHr2(MAP_LENGTH);
  const marks = [0.25, 0.5, 0.75, 1].map((at) => ({
    at,
    earned: simulate(ROUGH, timeAt(ROUGH, at)).walk,
    possible: Math.round(pool * at),
  }));
  // The line stops at the saferoom (the story's last frames hold still there).
  const line = healthPath(ROUGH, 1).filter(([p], i, all) => i === 0 || p !== all[i - 1][0] || p < 1);
  return { line, marks, pool: Math.round(pool), tank: [ROUGH.frames[ROUGH.tank.from].pos, ROUGH.frames[ROUGH.tank.to].pos] };
}

export interface TankCase {
  id: 'killed' | 'wiped' | 'untouched';
  label: string;
  /** Tank health left at the end, 0..1. */
  tankLeft: number;
  /** Team health when it died, 0..1, or null when it did not die. */
  teamHealth: number | null;
  dmg: number;
  health: number;
  total: number;
}

/** The tank on the rough run (killed) and the wipe story (a quarter left), and a tank never touched. */
export function tankCases(): TankCase[] {
  const killed = simulate(ROUGH, 1);
  const killedAt = simulate(ROUGH, ROUGH.frames[ROUGH.tank.to].t);
  const wiped = simulate(WIPE, 1);
  const untouched = halfPartsHr2(zero, MAP_LENGTH, 0);
  return [
    { id: 'killed', label: 'Tank killed', tankLeft: 0, teamHealth: killedAt.health,
      dmg: killed.tankDmg, health: killed.tankHealth, total: killed.tankDmg + killed.tankHealth },
    { id: 'wiped', label: 'Wiped, tank at a quarter health', tankLeft: wiped.tank ?? 0, teamHealth: null,
      dmg: wiped.tankDmg, health: wiped.tankHealth, total: wiped.tankDmg + wiped.tankHealth },
    { id: 'untouched', label: 'Tank never touched', tankLeft: 1, teamHealth: null,
      dmg: untouched.tankDmg, health: untouched.tankHealth, total: untouched.tank },
  ];
}

export interface SaferoomSlot {
  /** The survivor's health 0..1, or null when dead (not inside). */
  health: number | null;
  points: number;
}

/** Healths for the saferoom example: three in at 88%, 56% and 32%, one dead.
 *  Chosen so each share is a whole number (125 x health), so the slots add
 *  up to the rule's rounded total. */
export const SAFEROOM_HEALTHS: readonly (number | null)[] = [0.88, 0.56, 0.32, null];

export function saferoomPart(): { slots: SaferoomSlot[]; total: number; perSurvivor: number } {
  const perSurvivor = HR2.doorPool / HR2.teamSize;
  const slots = SAFEROOM_HEALTHS.map((h) => ({
    health: h,
    points: h === null ? 0 : Math.round(perSurvivor * h),
  }));
  // The rule's own number: the inside survivors' points through halfPartsHr2.
  const ds = SAFEROOM_HEALTHS.reduce<number>((acc, h) => acc + (h ?? 0) * FULL, 0);
  const total = halfPartsHr2({ ...zero, ds }, MAP_LENGTH, 0).door;
  return { slots, total, perSurvivor };
}
