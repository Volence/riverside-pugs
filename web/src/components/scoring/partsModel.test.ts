import { describe, it, expect } from 'vitest';
import { halfPartsHr2, walkPoolHr2 } from '../../../../src/altScore';
import { MAP_LENGTH } from './halfModel';
import { SAFEROOM_HEALTHS, saferoomPart, tankCases, walkingPart } from './partsModel';

const zero = { ws: 0, wt: 0, wr: 0, ts: 0, tt: 0, tr: 0, ds: 0, dt: 0, dr: 0 };

describe('one picture per part: the numbers', () => {
  it('walking on the rough run: earned against possible at each quarter of Dead Air 3', () => {
    const w = walkingPart();
    expect(w.pool).toBe(987);
    expect(w.marks.map((m) => [m.at, m.earned, m.possible])).toEqual([
      [0.25, 200, 247], [0.5, 325, 494], [0.75, 403, 741], [1, 470, 987],
    ]);
    // Possible is the same ground at full health; at the saferoom earned is the rough run's walking.
    for (const m of w.marks) expect(m.possible).toBe(Math.round(walkPoolHr2(MAP_LENGTH) * m.at));
    // 25%: four alike, green 100 to 60 over the first 20%, then 60 to 56.25 by 25%, pills and revives full.
    const at25 = halfPartsHr2({ ...zero, ws: 0.2 * 4 * (100 + 60) / 2 + 0.05 * 4 * (60 + 56.25) / 2, wt: 0.25 * 200, wr: 0.25 * 240 }, MAP_LENGTH, 0);
    expect(at25.walk).toBe(200);
    expect(w.line[0]).toEqual([0, 1]);
    expect(w.line[w.line.length - 1][0]).toBe(1);
  });

  it('tank: killed at 35% team health = 170, wiped with a quarter left = 75, untouched = 0', () => {
    const [killed, wiped, untouched] = tankCases();
    expect([killed.dmg, killed.health, killed.total]).toEqual([100, 70, 170]);
    expect(killed.teamHealth).toBeCloseTo(0.35);
    expect(killed.health).toBe(halfPartsHr2({ ...zero, ts: 76, tt: 200, tr: 210 }, MAP_LENGTH, 1).tankHealth);
    expect([wiped.dmg, wiped.health, wiped.total, wiped.tankLeft]).toEqual([75, 0, 75, 0.25]);
    expect([untouched.dmg, untouched.health, untouched.total]).toEqual([0, 0, 0]);
  });

  it('saferoom: 88%, 56%, 32% and one dead = 110 + 70 + 40 + 0 = 220 of 500, the rule\'s own total', () => {
    const d = saferoomPart();
    expect(SAFEROOM_HEALTHS).toEqual([0.88, 0.56, 0.32, null]);
    expect(d.slots.map((s) => s.points)).toEqual([110, 70, 40, 0]);
    expect(d.total).toBe(220);
    expect(d.slots.reduce((a, s) => a + s.points, 0)).toBe(d.total);
    expect(d.perSurvivor).toBe(125);
  });
});
