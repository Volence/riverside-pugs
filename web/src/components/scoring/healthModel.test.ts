import { describe, it, expect } from 'vitest';
import { HR1, survivorPoints } from '../../../../src/altScore';
import { FRESH_SPLIT, FULL, PRESETS, aboutPct, splitSentence, WORTH, healthParts, healthSentence, normalise, pct, samePreset, tempMax, type HealthState } from './healthModel';

const preset = (id: string) => PRESETS.find((p) => p.id === id)!.state;

describe('Your health: state to numbers', () => {
  it('a fresh survivor is 127.5 = 100%', () => {
    expect(FULL).toBe(127.5);
    const p = healthParts(preset('fresh'));
    expect([p.points, pct(p.share)]).toEqual([127.5, 100]);
    expect([p.greenCounts, p.heldCounts, p.revivesCounts, p.tempCounts]).toEqual([100, 12.5, 15, 0]);
  });

  it('gives each preset its number', () => {
    const got = PRESETS.map((p) => [p.label, healthParts(p.state).points, pct(healthParts(p.state).share)]);
    expect(got).toEqual([
      ['Fresh', 127.5, 100],
      ['Took a hit', 97.5, 76], // 70 + 12.5 + 15
      ['Popped pills at 40', 67.5, 53], // 40 + 50/4 + 15
      ['Black and white', 8.5, 7], // 1 + 30/4, no revives left
    ]);
  });

  it('matches the rule module for any state', () => {
    const states: HealthState[] = [
      { green: 55, pills: 'held', temp: 20, revivesUsed: 1 },
      { green: 10, pills: 'taken', temp: 33, revivesUsed: 0 },
      { green: 0, pills: 'none', temp: 0, revivesUsed: 2 },
    ];
    for (const s of states) {
      const n = normalise(s);
      const p = healthParts(s);
      expect(p.points).toBe(survivorPoints({
        state: 'up', solid: n.green, temp: n.temp, pillsHeld: n.pills === 'held', reviveStore: 60 - 30 * n.revivesUsed,
      }, HR1));
    }
  });

  it('green health counts in full; pills and revives a quarter', () => {
    const a = healthParts({ green: 50, pills: 'none', temp: 0, revivesUsed: 2 }).points;
    const b = healthParts({ green: 60, pills: 'none', temp: 0, revivesUsed: 2 }).points;
    expect(b - a).toBe(10);
    const held = healthParts({ green: 50, pills: 'held', temp: 0, revivesUsed: 2 }).points;
    expect(held - a).toBe(12.5);
    const oneLeft = healthParts({ green: 50, pills: 'none', temp: 30, revivesUsed: 1 });
    expect(oneLeft.revivesCounts).toBe(7.5);
    expect(WORTH).toEqual({ green10: 8, pills: 10, revive: 6 });
  });

  it('splits a fresh survivor into about 80% green and about 20% pills and revives', () => {
    expect(FRESH_SPLIT.green).toBeCloseTo(100 / 127.5);
    expect(FRESH_SPLIT.extras).toBeCloseTo(27.5 / 127.5);
    expect([aboutPct(FRESH_SPLIT.green), aboutPct(FRESH_SPLIT.extras)]).toEqual([80, 20]);
    expect(splitSentence()).toBe('Green health is about 80% of your health. Pills and both revives together are the other 20%.');
  });

  it('keeps temp health inside what green leaves room for (at most 50)', () => {
    expect(tempMax(40)).toBe(50);
    expect(tempMax(80)).toBe(20);
    expect(tempMax(100)).toBe(0);
    expect(normalise({ green: 80, pills: 'taken', temp: 50, revivesUsed: 0 }).temp).toBe(20);
    // No pills taken and no revive used: no temp health to have.
    expect(normalise({ green: 80, pills: 'held', temp: 20, revivesUsed: 0 }).temp).toBe(0);
    expect(normalise({ green: 140, pills: 'none', temp: 0, revivesUsed: 0 }).green).toBe(100);
  });

  it('says what you earn in one plain sentence', () => {
    expect(healthSentence(preset('fresh'))).toBe('Fresh. You earn all of your share of every point from here.');
    expect(healthSentence(preset('hit'))).toBe('You earn 76% of your share of every point from here.');
    expect(healthSentence({ green: 0, pills: 'none', temp: 0, revivesUsed: 2 })).toBe('You earn nothing from here until you get health back.');
    for (const p of PRESETS) expect(healthSentence(p.state)).not.toMatch(/—/);
  });

  it('knows when the state is a preset', () => {
    expect(samePreset(preset('hit'), { green: 70, pills: 'held', temp: 0, revivesUsed: 0 })).toBe(true);
    expect(samePreset(preset('hit'), { green: 71, pills: 'held', temp: 0, revivesUsed: 0 })).toBe(false);
  });
});
