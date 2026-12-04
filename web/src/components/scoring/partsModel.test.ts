import { describe, it, expect } from 'vitest';
import { halfPartsHr2, walkPoolHr2 } from '../../../../src/altScore';
import { MAP_LENGTH } from './halfModel';
import { SAFEROOM_HEALTHS, holdFinalePart, saferoomPart, tankCases, walkingPart } from './partsModel';
import { BUILT_IN_HR_RULES } from '../../hooks/useHrRules';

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

  it('hold finale: Swamp Fever 4 with the short finale, 512 + 250 + 300 + 500 = 1,562', () => {
    const f = holdFinalePart();
    expect([f.walk, f.horde, f.tank, f.rescue, f.total, f.holdSecs, f.perSurvivor]).toEqual([512, 250, 300, 500, 1562, 75, 125]);
  });

  it('every part follows the rule numbers it is given, and the cap holds walking and the horde together', () => {
    const r = { ...BUILT_IN_HR_RULES, walkRate: 40, tankDmgPool: 150, tankHealthPool: 250, doorPool: 400, holdPoints: 300, holdSecs: 90 };
    expect(walkingPart(r).marks.map((m) => m.possible)).toEqual([260, 520, 779, 1039]);
    expect(tankCases(r)[0].dmg).toBe(150);
    expect(saferoomPart(r).perSurvivor).toBe(100);
    expect(holdFinalePart(r)).toMatchObject({ walk: 539, horde: 300, tank: 400, rescue: 400, total: 1639, holdSecs: 90 });
    // A cap of 700 leaves the horde only what is left above the walk to the button.
    expect(holdFinalePart({ ...BUILT_IN_HR_RULES, walkCap: 700 })).toMatchObject({ walk: 512, horde: 188, total: 1500 });
  });
});
