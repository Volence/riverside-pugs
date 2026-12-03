import { HR2, fullPoints, survivorPoints } from '../../../../src/altScore';

/** One survivor as the "Your health" builder sets them up. Health-run scoring
 *  counts a standing survivor as green health + a quarter of their pills
 *  (temp health once taken, 50 while held) + a quarter of their unused
 *  revive health (30 per revive). The numbers come from the rule module
 *  (src/altScore.ts), so the builder can never drift from the scoring. */
export type Pills = 'none' | 'held' | 'taken';

export interface HealthState {
  /** Green (solid) health, 0 to 100. */
  green: number;
  pills: Pills;
  /** Temp health now (from pills taken, or the 30 a revive gives). Ignored
   *  while pills are held or nothing gave any. */
  temp: number;
  /** Revives used this map: 0, 1 or 2 (two means black and white). */
  revivesUsed: 0 | 1 | 2;
}

export const GREEN_MAX = 100;
/** Each revive left is worth this much revive health (the store is 60 for two). */
export const REVIVE_HEALTH = HR2.reviveStore / 2;
/** What a fresh survivor counts as: 127.5. */
export const FULL = fullPoints(HR2);

/** The temp health slider's upper end: the game keeps green + temp at 100 at
 *  most, and pills give 50. */
export function tempMax(green: number): number {
  return Math.max(0, Math.min(HR2.pillStore, GREEN_MAX - green));
}

/** Whether the state has any temp health to set: pills taken, or a revive
 *  used (a revive gets you up with temp health). */
export function hasTemp(s: HealthState): boolean {
  return s.pills === 'taken' || s.revivesUsed > 0;
}

/** The state with its numbers kept in range (a temp health above what green
 *  leaves room for is cut down to it). */
export function normalise(s: HealthState): HealthState {
  const green = Math.round(Math.min(GREEN_MAX, Math.max(0, s.green)));
  const temp = hasTemp(s) ? Math.round(Math.min(tempMax(green), Math.max(0, s.temp))) : 0;
  return { ...s, green, temp };
}

export interface HealthParts {
  /** Real sizes, the way the game holds them. */
  green: number;
  /** Temp health (pills taken, or a revive). */
  temp: number;
  /** Pills in hand: 50 while held, else 0. */
  held: number;
  /** Revive health left: 30 per unused revive. */
  revives: number;
  /** What each counts for in the score (green in full, the others a quarter). */
  greenCounts: number;
  tempCounts: number;
  heldCounts: number;
  revivesCounts: number;
  points: number;
  /** points / 127.5, 0 to 1. */
  share: number;
}

export function healthParts(input: HealthState): HealthParts {
  const s = normalise(input);
  const pillsHeld = s.pills === 'held';
  const held = pillsHeld ? HR2.pillStore : 0;
  const revives = HR2.reviveStore - REVIVE_HEALTH * s.revivesUsed;
  const points = survivorPoints({ state: 'up', solid: s.green, temp: s.temp, pillsHeld, reviveStore: revives }, { ...HR2_WEIGHTS });
  return {
    green: s.green,
    temp: s.temp,
    held,
    revives,
    greenCounts: s.green,
    tempCounts: HR2.pills * s.temp,
    heldCounts: HR2.pills * held,
    revivesCounts: HR2.revives * revives,
    points,
    share: points / FULL,
  };
}

// survivorPoints takes the full weights shape; hr2 keeps hr1's health weights.
const HR2_WEIGHTS = {
  pills: HR2.pills, revives: HR2.revives, pillStore: HR2.pillStore, reviveStore: HR2.reviveStore,
  teamSize: HR2.teamSize, walkPool: 0, tankPool: 0, doorPool: 0,
};

/** A share as the page prints it: a whole percent. */
export function pct(share: number): number {
  return Math.round(share * 100);
}

/** The one plain sentence under the builder. */
export function healthSentence(input: HealthState): string {
  const p = pct(healthParts(input).share);
  if (p >= 100) return 'Fresh. You earn all of your share of every point from here.';
  if (p <= 0) return 'You earn nothing from here until you get health back.';
  return `You earn ${p}% of your share of every point from here.`;
}

/** What each thing is worth to a fresh survivor, as a percent of 100%: the
 *  line that says green health is what matters. */
export const WORTH = {
  /** 10 green health. */
  green10: pct(10 / FULL),
  /** Pills in hand. */
  pills: pct((HR2.pills * HR2.pillStore) / FULL),
  /** One revive left. */
  revive: pct((HR2.revives * REVIVE_HEALTH) / FULL),
} as const;

/** How a fresh survivor's 100% splits: green health 100 of 127.5 (78.4%),
 *  pills in hand and both revives 27.5 of 127.5 (21.6%). */
export const FRESH_SPLIT = {
  green: GREEN_MAX / FULL,
  extras: (FULL - GREEN_MAX) / FULL,
} as const;

/** A share to the nearest 10%, for "about 80%". */
export function aboutPct(share: number): number {
  return Math.round(share * 10) * 10;
}

/** The share view players care about, from the fresh split. */
export function splitSentence(): string {
  return `Green health is about ${aboutPct(FRESH_SPLIT.green)}% of your health. Pills and both revives together are the other ${aboutPct(FRESH_SPLIT.extras)}%.`;
}

/** What "a quarter" is a quarter of, said once. */
export const QUARTER_RULE = 'Temp health is worth a quarter of green health, point for point.';
export const REVIVE_RULE = 'Unused revives count the same way: a quarter.';
/** The caption on a segment worth a quarter. */
export const QUARTER_CAPTION = 'worth a quarter as much as green';

export interface Preset {
  id: string;
  label: string;
  state: HealthState;
}

/** The one-tap presets. */
export const PRESETS: readonly Preset[] = [
  { id: 'fresh', label: 'Fresh', state: { green: 100, pills: 'held', temp: 0, revivesUsed: 0 } },
  { id: 'hit', label: 'Took a hit', state: { green: 70, pills: 'held', temp: 0, revivesUsed: 0 } },
  { id: 'pills40', label: 'Popped pills at 40', state: { green: 40, pills: 'taken', temp: 50, revivesUsed: 0 } },
  // Black and white: both revives used, just got up on 1 green and 30 temp.
  { id: 'bw', label: 'Black and white', state: { green: 1, pills: 'none', temp: 30, revivesUsed: 2 } },
];

export function samePreset(a: HealthState, b: HealthState): boolean {
  const x = normalise(a);
  const y = normalise(b);
  return x.green === y.green && x.pills === y.pills && x.temp === y.temp && x.revivesUsed === y.revivesUsed;
}
