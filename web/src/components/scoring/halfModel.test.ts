import { describe, it, expect } from 'vitest';
import { halfPartsHr2, walkPoolHr2, type AltRaw } from '../../../../src/altScore';
import { MAP_LENGTH, MAX_DOOR, MAX_TANK, MAX_TOTAL, MAX_WALK, SCENARIOS, caption, healthPath, simulate, takeaway } from './halfModel';

const byId = (id: string) => SCENARIOS.find((s) => s.id === id)!;
const raw = (r: Partial<AltRaw>): AltRaw => ({ ws: 0, wt: 0, wr: 0, ts: 0, tt: 0, tr: 0, ds: 0, dt: 0, dr: 0, ...r });

describe('A half, played out: the numbers', () => {
  it('plays on Dead Air 3: 987 walking points, 1,787 for a perfect half', () => {
    expect(MAP_LENGTH).toBe(25983);
    expect(MAX_WALK).toBe(Math.round(walkPoolHr2(MAP_LENGTH)));
    expect(MAX_WALK).toBe(987);
    expect(MAX_TANK).toBe(300);
    expect(MAX_DOOR).toBe(500);
    expect(MAX_TOTAL).toBe(1787);
  });

  // Each scenario's raw sums worked out by hand from its keyframes (health
  // moves in a straight line, so a stretch of ground pays at the average of
  // its ends; ground walked while the tank is up is paid at the health when
  // it dies), then put through the rule's own halfPartsHr2.
  it('Clean run: 892 walking + 276 tank + 422 saferoom = 1,590', () => {
    // Four alike: green 100 -> 90 over 40%, tank to 85 (5% walked meanwhile), 85 -> 80 over the last 55%.
    // Pills in hand (50) and both revives (60) all the way.
    const expected = halfPartsHr2(raw({
      ws: 0.4 * 4 * (100 + 90) / 2 + 0.05 * 4 * 85 + 0.55 * 4 * (85 + 80) / 2,
      wt: 4 * 50, wr: 4 * 60,
      ts: 4 * 85, tt: 4 * 50, tr: 4 * 60,
      ds: 4 * 80, dt: 4 * 50, dr: 4 * 60,
    }), MAP_LENGTH, 1);
    const end = simulate(byId('clean'), 1);
    expect({ walk: end.walk, tankDmg: end.tankDmg, tankHealth: end.tankHealth, door: end.door, total: end.total })
      .toEqual({ walk: expected.walk, tankDmg: expected.tankDmg, tankHealth: expected.tankHealth, door: expected.door, total: expected.total });
    expect([end.walk, end.tankDmg, end.tankHealth, end.door, end.total]).toEqual([892, 100, 176, 422, 1590]);
  });

  it('Rough run, still made it: 470 + 170 + 124 = 764', () => {
    // At the tank's death three are on 25 green + 40 temp with both revives;
    // the fourth was revived (1 green, 30 temp, pills still in hand, one revive left).
    const tankS = 3 * 25 + 1; const tankT = 3 * 40 + (30 + 50); const tankR = 3 * 60 + 30;
    // In the saferoom: three on 20 green + 10 temp, the fourth on 1 green + 20 temp.
    const endS = 3 * 20 + 1; const endT = 3 * 10 + 20; const endR = tankR;
    const expected = halfPartsHr2(raw({
      ws: 0.2 * 4 * (100 + 60) / 2 + 0.2 * 4 * (60 + 45) / 2 + 0.05 * tankS + 0.55 * (tankS + endS) / 2,
      wt: 0.4 * 4 * 50 + 0.05 * tankT + 0.55 * (tankT + endT) / 2,
      wr: 0.4 * 4 * 60 + 0.05 * tankR + 0.55 * (tankR + endR) / 2,
      ts: tankS, tt: tankT, tr: tankR,
      ds: endS, dt: endT, dr: endR,
    }), MAP_LENGTH, 1);
    const end = simulate(byId('rough'), 1);
    expect([end.walk, end.tankDmg, end.tankHealth, end.door, end.total])
      .toEqual([expected.walk, expected.tankDmg, expected.tankHealth, expected.door, expected.total]);
    expect([end.walk, end.tankDmg, end.tankHealth, end.door, end.total]).toEqual([470, 100, 70, 124, 764]);
    expect(end.up).toBe(4);
  });

  it('Wiped at the tank: 377 walking + 75 for damage, no tank health and no saferoom', () => {
    // Green 100 -> 70 over 35%, 70 -> 60 to the tank at 45%; nothing after is paid.
    const expected = halfPartsHr2(raw({
      ws: 0.35 * 4 * (100 + 70) / 2 + 0.1 * 4 * (70 + 60) / 2,
      wt: 0.45 * 4 * 50, wr: 0.45 * 4 * 60,
    }), MAP_LENGTH, 0.75);
    const end = simulate(byId('wipe'), 1);
    expect([end.walk, end.tankDmg, end.tankHealth, end.door, end.total])
      .toEqual([expected.walk, expected.tankDmg, expected.tankHealth, expected.door, expected.total]);
    expect([end.walk, end.tankDmg, end.tankHealth, end.door, end.total]).toEqual([377, 75, 0, 0, 452]);
    expect(end.tank).toBeCloseTo(0.25);
    expect(end.up).toBe(0);
    expect(end.phase).toBe('wipe');
  });

  it('starts every scenario at 0 points and full health', () => {
    for (const sc of SCENARIOS) {
      const s = simulate(sc, 0);
      expect([s.total, s.pos, s.health, s.alive]).toEqual([0, 0, 1, 4]);
    }
  });

  it('walking stops while the tank is up, and nothing ever goes down', () => {
    for (const sc of SCENARIOS) {
      let prev = simulate(sc, 0);
      const from = sc.frames[sc.tank.from].t;
      const to = sc.frames[sc.tank.to].t;
      for (let i = 1; i <= 200; i++) {
        const s = simulate(sc, i / 200);
        expect(s.walk).toBeGreaterThanOrEqual(prev.walk);
        expect(s.tankDmg).toBeGreaterThanOrEqual(prev.tankDmg);
        expect(s.total).toBeGreaterThanOrEqual(prev.total);
        expect(s.tankDmg).toBeLessThanOrEqual(100);
        if (i / 200 > from && i / 200 < to) {
          expect(s.walk).toBe(simulate(sc, from).walk);
          expect(s.phase).toBe('tank');
        }
        prev = s;
      }
    }
  });

  it('pays no tank points before the tank, and the saferoom only at the end', () => {
    const sc = byId('clean');
    const before = simulate(sc, sc.frames[sc.tank.from].t - 0.01);
    expect([before.tankDmg, before.tankHealth, before.door]).toEqual([0, 0, 0]);
    expect(simulate(sc, 0.9).door).toBe(0);
    expect(simulate(sc, 0.92).door).toBe(422);
  });

  it('draws the health line through every keyframe passed', () => {
    const sc = byId('clean');
    expect(healthPath(sc, 0)).toEqual([[0, 1]]);
    const end = healthPath(sc, 1);
    expect(end[0]).toEqual([0, 1]);
    expect(end[end.length - 1][0]).toBe(1);
    expect(end[end.length - 1][1]).toBeCloseTo((80 + 12.5 + 15) / 127.5);
  });

  it('captions and takeaways carry the computed numbers, in plain words', () => {
    const clean = byId('clean');
    expect(caption(clean, simulate(clean, 0))).toContain('full health');
    expect(caption(clean, simulate(clean, 0.45))).toMatch(/^Tank! Walking is paused/);
    expect(caption(clean, simulate(clean, 0.57))).toBe('Tank down at 88% team health: 100 for damage + 176 for health.');
    expect(takeaway(clean, simulate(clean, 1))).toBe('Clean run: 1,590 of a possible 1,787. Healthy all the way, so every part paid close to full.');
    const rough = byId('rough');
    expect(takeaway(rough, simulate(rough, 1))).toContain('Rough run: 764.');
    expect(takeaway(rough, simulate(rough, 1))).toContain('all four survivors at 25% bank 124 of 500 in the saferoom');
    const wipe = byId('wipe');
    expect(caption(wipe, simulate(wipe, 1))).toBe('Wiped at the tank: 452. No saferoom points, but the 377 walking points and 75 for the damage they did to the tank still count.');
    for (const sc of SCENARIOS) {
      for (let i = 0; i <= 20; i++) {
        const text = caption(sc, simulate(sc, i / 20));
        expect(text).not.toMatch(/—|\bhr[12]\b|shadow|\bflow\b|\braw\b|\bdoor\b/i);
      }
    }
  });
});
