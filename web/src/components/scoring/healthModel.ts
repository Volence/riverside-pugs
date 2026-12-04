import { survivorPoints } from '../../../../src/altScore';
import { BUILT_IN_HR_RULES, type HrRules } from '../../hooks/useHrRules';

/** One survivor as the "Your health" builder sets them up. Health-run scoring
 *  counts a standing survivor as green health + a quarter of their pills
 *  (temp health once taken, 50 while held) + a quarter of their unused
 *  revive health (30 per revive). The numbers come from the rule module
 *  (src/altScore.ts) at the rule numbers in force (hooks/useHrRules.ts, the
 *  built-in ones by default), so the builder can never drift from the
 *  scoring. */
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
/** Each revive left is worth this much revive health (the store is 60 for
 *  two; fixed, not a setting). */
export const REVIVE_HEALTH = BUILT_IN_HR_RULES.reviveStore / 2;
/** What a fresh survivor counts as with the built-in numbers: 127.5 (the
 *  rules' `full`). */
export const FULL = BUILT_IN_HR_RULES.full;

/** The temp health slider's upper end: the game keeps green + temp at 100 at
 *  most, and pills give the pill value (50). */
export function tempMax(green: number, r: HrRules = BUILT_IN_HR_RULES): number {
  return Math.max(0, Math.min(r.pillStore, GREEN_MAX - green));
}

/** Whether the state has any temp health to set: pills taken, or a revive
 *  used (a revive gets you up with temp health). */
export function hasTemp(s: HealthState): boolean {
  return s.pills === 'taken' || s.revivesUsed > 0;
}

/** The state with its numbers kept in range (a temp health above what green
 *  leaves room for is cut down to it). */
export function normalise(s: HealthState, r: HrRules = BUILT_IN_HR_RULES): HealthState {
  const green = Math.round(Math.min(GREEN_MAX, Math.max(0, s.green)));
  const temp = hasTemp(s) ? Math.round(Math.min(tempMax(green, r), Math.max(0, s.temp))) : 0;
  return { ...s, green, temp };
}

export interface HealthParts {
  /** Real sizes, the way the game holds them. */
  green: number;
  /** Temp health (pills taken, or a revive). */
  temp: number;
  /** Pills in hand: the pill value (50) while held, else 0. */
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

export function healthParts(input: HealthState, r: HrRules = BUILT_IN_HR_RULES): HealthParts {
  const s = normalise(input, r);
  const pillsHeld = s.pills === 'held';
  const held = pillsHeld ? r.pillStore : 0;
  const revives = r.reviveStore - (r.reviveStore / 2) * s.revivesUsed;
  // survivorPoints takes the full weights shape; only the health weights matter here.
  const weights = {
    pills: r.pills, revives: r.revives, pillStore: r.pillStore, reviveStore: r.reviveStore,
    teamSize: r.teamSize, walkPool: 0, tankPool: 0, doorPool: 0,
  };
  const points = survivorPoints({ state: 'up', solid: s.green, temp: s.temp, pillsHeld, reviveStore: revives }, weights);
  return {
    green: s.green,
    temp: s.temp,
    held,
    revives,
    greenCounts: s.green,
    tempCounts: r.pills * s.temp,
    heldCounts: r.pills * held,
    revivesCounts: r.revives * revives,
    points,
    share: points / r.full,
  };
}

/** A share as the page prints it: a whole percent. */
export function pct(share: number): number {
  return Math.round(share * 100);
}

/** The one plain sentence under the builder. */
export function healthSentence(input: HealthState, r: HrRules = BUILT_IN_HR_RULES): string {
  const p = pct(healthParts(input, r).share);
  if (p >= 100) return 'Fresh. You earn all of your share of every point from here.';
  if (p <= 0) return 'You earn nothing from here until you get health back.';
  return `You earn ${p}% of your share of every point from here.`;
}

/** What each thing is worth to a fresh survivor, as a percent of 100%: the
 *  line that says green health is what matters. */
export function worthOf(r: HrRules = BUILT_IN_HR_RULES) {
  return {
    /** 10 green health. */
    green10: pct(10 / r.full),
    /** Pills in hand. */
    pills: pct((r.pills * r.pillStore) / r.full),
    /** One revive left. */
    revive: pct((r.revives * (r.reviveStore / 2)) / r.full),
  } as const;
}
export const WORTH = worthOf();

/** How a fresh survivor's 100% splits: green health 100 of 127.5 (78.4%),
 *  pills in hand and both revives 27.5 of 127.5 (21.6%). */
export function freshSplitOf(r: HrRules = BUILT_IN_HR_RULES) {
  return {
    green: GREEN_MAX / r.full,
    extras: (r.full - GREEN_MAX) / r.full,
  } as const;
}
export const FRESH_SPLIT = freshSplitOf();

/** A share to the nearest 10%, for "about 80%". */
export function aboutPct(share: number): number {
  return Math.round(share * 10) * 10;
}

/** The share view players care about, from the fresh split. */
export function splitSentence(r: HrRules = BUILT_IN_HR_RULES): string {
  const split = freshSplitOf(r);
  return `Green health is about ${aboutPct(split.green)}% of your health. Pills and both revives together are the other ${aboutPct(split.extras)}%.`;
}

/** A weight in words: 0.25 is "a quarter". */
export function weightWords(w: number): string {
  if (w === 0.25) return 'a quarter';
  if (w === 0.5) return 'half';
  if (w === 0.75) return 'three quarters';
  if (w === 1) return 'all';
  return `${Math.round(w * 1000) / 10}%`;
}

/** What "a quarter" is a quarter of, said once (the temp weight). */
export function quarterRule(r: HrRules = BUILT_IN_HR_RULES): string {
  return `Temp health is worth ${weightWords(r.pills)} of green health, point for point.`;
}
/** The revive weight, said the short way when it is the temp weight. */
export function reviveRule(r: HrRules = BUILT_IN_HR_RULES): string {
  return r.revives === r.pills
    ? `Unused revives count the same way: ${weightWords(r.revives)}.`
    : `Unused revives are worth ${weightWords(r.revives)} of green health, point for point.`;
}
/** The caption on a segment worth the temp (or revive) weight. */
export function quarterCaption(w: number = BUILT_IN_HR_RULES.pills): string {
  return w === 1 ? 'worth as much as green' : `worth ${weightWords(w)} as much as green`;
}
export const QUARTER_RULE = quarterRule();
export const REVIVE_RULE = reviveRule();
export const QUARTER_CAPTION = quarterCaption();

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
