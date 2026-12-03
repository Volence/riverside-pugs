import { describe, it, expect } from 'vitest';
import { ALT_MAP_LENGTHS, altMapLength } from '../src/altMapLengths.js';
import {
  ALT_RULE,
  HR1,
  HR2,
  HR2_RULE,
  fullPoints,
  halfPartsHr2,
  walkPoolHr2,
  recalcHr2FromHr1,
  TANK_HEALTH_VS,
  survivorPoints,
  halfParts,
  compareMatch,
  type AltRaw,
  type AltHalf,
  type SurvivorState,
} from '../src/altScore.js';

const ZERO: AltRaw = { ws: 0, wt: 0, wr: 0, ts: 0, tt: 0, tr: 0, ds: 0, dt: 0, dr: 0 };
const PERFECT: AltRaw = { ws: 400, wt: 200, wr: 240, ts: 400, tt: 200, tr: 240, ds: 400, dt: 200, dr: 240 };

function up(solid: number, temp: number, pillsHeld: boolean, reviveStore: number): SurvivorState {
  return { state: 'up', solid, temp, pillsHeld, reviveStore };
}

describe('hr1 constants', () => {
  it('has the rule id and weights', () => {
    expect(ALT_RULE).toBe('hr1');
    expect(HR1).toEqual({
      pills: 0.25, revives: 0.25, walkPool: 700, tankPool: 300, doorPool: 500,
      pillStore: 50, reviveStore: 60, teamSize: 4,
    });
  });
});

describe('fullPoints', () => {
  it('is 127.5 for a fresh survivor under hr1', () => {
    expect(fullPoints()).toBe(127.5);
  });
});

describe('survivorPoints', () => {
  it('scores standing survivors as solid + 0.25 x (temp + held pills + revive store)', () => {
    expect(survivorPoints(up(100, 0, true, 60))).toBe(127.5);
    expect(survivorPoints(up(100, 0, false, 60))).toBe(115);
    expect(survivorPoints(up(50, 50, false, 60))).toBe(77.5);
    expect(survivorPoints(up(1, 0, false, 60))).toBe(16);
    expect(survivorPoints(up(1, 30, false, 0))).toBe(8.5);
    expect(survivorPoints(up(1, 0, false, 0))).toBe(1);
  });

  it('pays nothing for the get-downed trick (revive spent, temp gained)', () => {
    expect(survivorPoints(up(1, 0, false, 60))).toBe(16);
    expect(survivorPoints(up(1, 30, false, 30))).toBe(16);
  });

  it('counts no solid health while down', () => {
    expect(survivorPoints({ state: 'down', solid: 0, temp: 0, pillsHeld: false, reviveStore: 60 })).toBe(15);
    expect(survivorPoints({ state: 'down', solid: 80, temp: 0, pillsHeld: false, reviveStore: 60 })).toBe(15);
  });

  it('is 0 when dead', () => {
    expect(survivorPoints({ state: 'dead', solid: 100, temp: 20, pillsHeld: true, reviveStore: 60 })).toBe(0);
  });
});

describe('halfParts', () => {
  it('gives the full pools for a perfect half', () => {
    expect(halfParts(PERFECT, 1, 1)).toEqual({ walk: 700, tank: 300, door: 500, total: 1500 });
  });

  it('applies the walk and door multipliers', () => {
    expect(halfParts(PERFECT, 1.15, 1.75)).toEqual({ walk: 805, tank: 300, door: 875, total: 1980 });
  });

  it('is all zeros for an all-zero raw', () => {
    expect(halfParts(ZERO, 1, 1)).toEqual({ walk: 0, tank: 0, door: 0, total: 0 });
  });

  it('follows the weight set it is given', () => {
    const w = { ...HR1, pills: 0.5 };
    const perfectForW: AltRaw = { ...PERFECT };
    expect(halfParts(perfectForW, 1, 1, w)).toEqual({ walk: 700, tank: 300, door: 500, total: 1500 });

    const partial: AltRaw = { ws: 200, wt: 100, wr: 0, ts: 200, tt: 100, tr: 0, ds: 200, dt: 100, dr: 0 };
    expect(halfParts(partial, 1, 1, w)).not.toEqual(halfParts(partial, 1, 1));
  });
});

describe('compareMatch', () => {
  function halves(count: number, aTotal: AltRaw, bTotal: AltRaw): AltHalf[] {
    const out: AltHalf[] = [];
    for (let i = 0; i < count; i++) {
      const survTeam = i % 2 === 0 ? 'a' : 'b';
      out.push({
        ordinal: Math.floor(i / 2) + 1,
        half: (i % 2) + 1,
        survTeam,
        raw: survTeam === 'a' ? aTotal : bTotal,
        walkMult: 1,
        doorMult: 1,
      });
    }
    return out;
  }

  it('flags a match whose alt winner differs from the real winner', () => {
    const m = compareMatch(halves(8, ZERO, PERFECT), 8, 'a');
    expect(m).toEqual({ altA: 0, altB: 6000, altWinner: 'b', complete: true, differs: true });
  });

  it('agrees when the real winner matches', () => {
    const m = compareMatch(halves(8, ZERO, PERFECT), 8, 'b');
    expect(m.differs).toBe(false);
  });

  it('is incomplete with differs null when halves are missing', () => {
    const m = compareMatch(halves(7, ZERO, PERFECT), 8, 'a');
    expect(m.complete).toBe(false);
    expect(m.differs).toBeNull();
  });

  it('has differs null when the real winner is unknown', () => {
    const m = compareMatch(halves(8, ZERO, PERFECT), 8, null);
    expect(m.complete).toBe(true);
    expect(m.differs).toBeNull();
  });

  it('is incomplete for a match with no real halves', () => {
    expect(compareMatch([], 0, 'a').complete).toBe(false);
  });

  it('calls equal totals a draw', () => {
    const m = compareMatch(halves(8, PERFECT, PERFECT), 8, 'draw');
    expect(m.altA).toBe(6000);
    expect(m.altB).toBe(6000);
    expect(m.altWinner).toBe('draw');
    expect(m.differs).toBe(false);
  });

  it('applies each half multiplier', () => {
    const hs: AltHalf[] = [
      { ordinal: 1, half: 1, survTeam: 'a', raw: PERFECT, walkMult: 1.15, doorMult: 1.75 },
      { ordinal: 1, half: 2, survTeam: 'b', raw: PERFECT, walkMult: 1, doorMult: 1 },
    ];
    const m = compareMatch(hs, 2, 'b');
    expect(m).toMatchObject({ altA: 1980, altB: 1500, altWinner: 'a', complete: true, differs: true });
  });
});

describe('hr2', () => {
  // Stock lengths (deploy tools/boss-realflow-test/maxflow-final.txt): Greenhouse and Garage.
  const GREENHOUSE = 10362;
  const GARAGE = 25983;

  it('has the rule id and the fixed numbers', () => {
    expect(HR2_RULE).toBe('hr2');
    expect(HR2).toMatchObject({
      pills: 0.25, revives: 0.25, pillStore: 50, reviveStore: 60, teamSize: 4,
      walkRate: 38, walkCap: 1100, walkFallback: 700, tankDmgPool: 100, tankHealthPool: 200, doorPool: 500,
    });
    expect(fullPoints(HR2)).toBe(127.5);
  });

  it('pays 38 walking points per 1000 units, capped at 1100, 700 with no length', () => {
    expect(walkPoolHr2(GARAGE)).toBeCloseTo(987.354, 9);
    expect(walkPoolHr2(GREENHOUSE)).toBeCloseTo(393.756, 9);
    expect(walkPoolHr2(28947)).toBeLessThan(1100);
    expect(walkPoolHr2(28948)).toBe(1100);
    expect(walkPoolHr2(40000)).toBe(1100);
    for (const none of [0, -5, null, undefined, Number.NaN]) expect(walkPoolHr2(none)).toBe(700);
  });

  it('a perfect half is exactly round(walkPool) + 300 + 500', () => {
    for (const len of [GARAGE, GREENHOUSE, 18408, 0, 40000, 12345.6]) {
      const p = halfPartsHr2(PERFECT, len, 1);
      expect(p).toMatchObject({ tankDmg: 100, tankHealth: 200, tank: 300, door: 500 });
      expect(p.walk).toBe(Math.round(walkPoolHr2(len)));
      expect(p.total).toBe(Math.round(walkPoolHr2(len)) + 800);
    }
    expect(halfPartsHr2(PERFECT, GARAGE, 1)).toEqual({
      walk: 987, tankDmg: 100, tankHealth: 200, tank: 300, door: 500, total: 1787, walkPool: walkPoolHr2(GARAGE),
    });
  });

  it('is all zeros for an all-zero raw and no tank', () => {
    expect(halfPartsHr2(ZERO, GARAGE, 0)).toMatchObject({ walk: 0, tankDmg: 0, tankHealth: 0, tank: 0, door: 0, total: 0 });
  });

  it('pays tank damage on its own: untouched 0, a quarter left 75, a paid tank 100', () => {
    const wipe: AltRaw = { ...ZERO, ws: 255 };
    expect(halfPartsHr2(wipe, GARAGE, 0)).toMatchObject({ tankDmg: 0, tankHealth: 0, tank: 0 });
    expect(halfPartsHr2(wipe, GARAGE, 0.75)).toMatchObject({ tankDmg: 75, tankHealth: 0, tank: 75 });
    // A paid tank: share 1, the health part from the team health when it went.
    const paid: AltRaw = { ...ZERO, ts: 219.3 };
    expect(halfPartsHr2(paid, GARAGE, 1)).toMatchObject({ tankDmg: 100, tankHealth: 86, tank: 186 });
  });

  it('rounds tank damage and tank health on their own, so the printed parts add up', () => {
    // 200 x 1.25 / 510 = 0.49 -> 0 and 100 x 0.005 = 0.5 -> 1: tank is 1, not round(1.49 + ...) of a sum.
    const p = halfPartsHr2({ ...ZERO, ts: 1.25 }, GARAGE, 0.005);
    expect(p).toMatchObject({ tankDmg: 1, tankHealth: 0, tank: 1 });
    expect(p.total).toBe(p.walk + p.tank + p.door);
  });

  it('clamps the damage share to 0..1', () => {
    expect(halfPartsHr2(ZERO, GARAGE, 1.7).tankDmg).toBe(100);
    expect(halfPartsHr2(ZERO, GARAGE, -0.3).tankDmg).toBe(0);
    expect(halfPartsHr2(ZERO, GARAGE, null).tankDmg).toBe(0);
  });

  it('walks half of Garage at full health for 494, at half health for 247', () => {
    expect(halfPartsHr2({ ...ZERO, ws: 255 }, GARAGE, 0).walk).toBe(494);
    expect(halfPartsHr2({ ...ZERO, ws: 127.5 }, GARAGE, 0).walk).toBe(247);
  });

  it('the same ground pays by length: Greenhouse less than Garage for the same raw', () => {
    const raw: AltRaw = { ...ZERO, ws: 255 };
    expect(halfPartsHr2(raw, GREENHOUSE, 0).walk).toBe(197);
    expect(halfPartsHr2(raw, GARAGE, 0).walk).toBe(494);
  });

  it('takes no map multiplier: the door is 500 x health on every map', () => {
    // Four inside at 30% health is 150.
    const door: AltRaw = { ...ZERO, ds: 4 * 0.3 * 127.5 };
    expect(halfPartsHr2(door, GARAGE, 0).door).toBe(150);
    expect(halfPartsHr2(door, GREENHOUSE, 0).door).toBe(150);
    // Under hr1 the same raw moves with the door multiplier.
    expect(halfParts(door, 1, 1.75).door).not.toBe(halfParts(door, 1, 0.8).door);
  });

  it('recomputed from the 3-decimal wire share, the damage part can land 1 off the plugin\'s', () => {
    // Tank at 2043/8000: the plugin's share 0.744625 scores 74; the wire says td=0.745, which recomputes 75.
    expect(halfPartsHr2(ZERO, GARAGE, 0.744625).tankDmg).toBe(74);
    expect(halfPartsHr2(ZERO, GARAGE, 0.745).tankDmg).toBe(75);
  });

  it('compareMatch is hr1 only, multipliers applied', () => {
    const hs: AltHalf[] = [
      { ordinal: 1, half: 1, survTeam: 'a', raw: PERFECT, walkMult: 1.15, doorMult: 1.75 },
      { ordinal: 1, half: 2, survTeam: 'b', raw: PERFECT, walkMult: 1, doorMult: 1 },
    ];
    expect(compareMatch(hs, 2, 'b')).toMatchObject({ altA: 1980, altB: 1500 });
  });
});

describe('altMapLength', () => {
  it('is the live servers\' lengths, a missing mirror falling back to its original', () => {
    expect(Object.keys(ALT_MAP_LENGTHS)).toHaveLength(104);
    expect(altMapLength('l4d_vs_airport03_garage')).toBe(25983);
    expect(altMapLength('L4D_VS_AIRPORT01_GREENHOUSE')).toBe(10362);
    // Corrected from the September table.
    expect(altMapLength('l4d_vs_hospital01_apartment')).toBe(14148);
    expect(altMapLength('l4d_vs_farm04_barn')).toBe(16414);
    expect(altMapLength('l4d_vs_smalltown03_ranchhouse')).toBe(19567);
    expect(altMapLength('l4d_vs_hospital02_subway')).toBe(20355);
    // Mirrors with their own navs have their own readings.
    expect(altMapLength('l4d_vs_mfarm04_barn')).toBe(16774);
    expect(altMapLength('mc4m1_milltown_a')).toBe(17842);
    // A mirror not seen live takes its original's.
    expect(altMapLength('l4d_vs_mhospital05_rooftop')).toBe(6227);
    // Not seen live: kept from the September table.
    expect(altMapLength('c1m1_hotel')).toBe(16991.6);
    expect(altMapLength('c2m3_coaster')).toBe(34412);
    expect(altMapLength('l4d_vs_madeup01')).toBeNull();
    expect(altMapLength('')).toBeNull();
  });

  it('traintunnel: 19240 for a match that ended before the 2026-11-29 nav change, 20568 from then', () => {
    expect(altMapLength('l4d_vs_farm02_traintunnel')).toBe(20568);
    expect(altMapLength('l4d_vs_farm02_traintunnel', '2026-11-28 23:59:59')).toBe(19240);
    expect(altMapLength('l4d_vs_farm02_traintunnel', '2026-11-29 00:00:00')).toBe(20568);
    expect(altMapLength('l4d_vs_farm02_traintunnel', null)).toBe(20568);
    // The mirror has its own nav and reading, not dated.
    expect(altMapLength('l4d_vs_mfarm02_traintunnel', '2026-11-01 00:00:00')).toBe(19238);
    expect(altMapLength('l4d_vs_airport03_garage', '2026-11-01 00:00:00')).toBe(25983);
  });
});

describe('recalcHr2FromHr1', () => {
  const GARAGE = 25983;

  it('is null without a known length, never the 700 fallback', () => {
    expect(recalcHr2FromHr1(PERFECT, null, 300, 1, 0)).toBeNull();
    expect(recalcHr2FromHr1(PERFECT, 0, 300, 1, 0)).toBeNull();
  });

  it('a paid tank (hr1 tank above 0): damage 100, health exact from the snapshot', () => {
    const raw: AltRaw = { ...ZERO, ws: 255, ts: 219.3 };
    expect(recalcHr2FromHr1(raw, GARAGE, 129, 1, 0)).toEqual({
      ...halfPartsHr2(raw, GARAGE, 1), damageShare: 1, recalculated: true,
    });
    expect(recalcHr2FromHr1(raw, GARAGE, 129, 1, 0)).toMatchObject({ walk: 494, tankDmg: 100, tankHealth: 86, tank: 186 });
  });

  it('an unpaid tank: the survivors\' tank damage over 8000 per tank, at most 1', () => {
    expect(TANK_HEALTH_VS).toBe(8000);
    const wipe: AltRaw = { ...ZERO, ws: 255 };
    expect(recalcHr2FromHr1(wipe, GARAGE, 0, 1, 6000)).toMatchObject({ damageShare: 0.75, tankDmg: 75, tankHealth: 0, tank: 75 });
    expect(recalcHr2FromHr1(wipe, GARAGE, 0, 2, 6000)).toMatchObject({ damageShare: 0.375, tankDmg: 38 });
    expect(recalcHr2FromHr1(wipe, GARAGE, 0, 1, 9500)).toMatchObject({ damageShare: 1, tankDmg: 100 });
    expect(recalcHr2FromHr1(wipe, GARAGE, 0, 1, 0)).toMatchObject({ damageShare: 0, tankDmg: 0 });
  });

  it('an unpaid tank with no damage reading at all is unknown (null); a paid tank or no tank needs none', () => {
    const wipe: AltRaw = { ...ZERO, ws: 255 };
    expect(recalcHr2FromHr1(wipe, GARAGE, 0, 1, null)).toBeNull();
    expect(recalcHr2FromHr1(wipe, GARAGE, 0, 1, 0)).toMatchObject({ tankDmg: 0, walk: 494 });
    expect(recalcHr2FromHr1({ ...wipe, ts: 219.3 }, GARAGE, 129, 1, null)).toMatchObject({ tankDmg: 100, tankHealth: 86 });
    expect(recalcHr2FromHr1(wipe, GARAGE, 0, 0, null)).toMatchObject({ tankDmg: 0, walk: 494 });
  });

  it('no tank: 0 for damage whatever the stats say', () => {
    expect(recalcHr2FromHr1({ ...ZERO, ws: 255 }, GARAGE, 0, 0, 3000)).toMatchObject({ damageShare: 0, tank: 0, walk: 494 });
  });

  it('door and walking are the rule\'s own, no multiplier', () => {
    const raw: AltRaw = { ...ZERO, ws: 510, ds: 510 };
    const e = recalcHr2FromHr1(raw, 10362, 0, 0, 0)!;
    expect(e).toMatchObject({ walk: 394, door: 500, total: 894, recalculated: true });
  });
});
