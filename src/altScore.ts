// Health-run scoring, rules hr1 and hr2 (shadow mode). Pure functions only; see
// docs/superpowers/specs/2026-11-18-health-run-scoring-design.md (hr1) and
// docs/superpowers/specs/2026-12-02-health-run-scoring-hr2-design.md (hr2).
//
// A survivor's points are solid health plus a weighted temp term:
//   solid + pills x (temp + pillStore if holding pills) + revives x (unused revive health)
// With pills and revives weighted equally, eaten-pill temp and revive temp need no telling apart, so the
// caller passes the survivor's current temp health once. A fresh survivor is fullPoints() (127.5 under hr1).
//
// A half's raw components are sums over the team, unweighted and unmultiplied:
//   ws/wt/wr walking (solid, temp+pills, revive), ts/tt/tr tank, ds/dt/dr door.

export const ALT_RULE = 'hr1';

export interface AltWeights {
  pills: number;
  revives: number;
  walkPool: number;
  tankPool: number;
  doorPool: number;
  pillStore: number;
  reviveStore: number;
  teamSize: number;
}

export const HR1: AltWeights = {
  pills: 0.25,
  revives: 0.25,
  walkPool: 700,
  tankPool: 300,
  doorPool: 500,
  pillStore: 50,
  reviveStore: 60,
  teamSize: 4,
};

const SOLID_MAX = 100;

export interface AltRaw {
  ws: number;
  wt: number;
  wr: number;
  ts: number;
  tt: number;
  tr: number;
  ds: number;
  dt: number;
  dr: number;
}

export interface SurvivorState {
  state: 'up' | 'down' | 'hanging' | 'dead';
  solid: number;
  temp: number;
  pillsHeld: boolean;
  reviveStore: number;
}

/** Points of a fresh survivor: full solid, a held bottle, and a full revive store. */
export function fullPoints(w: Pick<AltWeights, 'pills' | 'revives' | 'pillStore' | 'reviveStore'> = HR1): number {
  return SOLID_MAX + w.pillStore * w.pills + w.reviveStore * w.revives;
}

/** One survivor's points now. Dead is 0; a downed survivor's solid health counts 0. */
export function survivorPoints(s: SurvivorState, w: AltWeights = HR1): number {
  if (s.state === 'dead') return 0;
  const solid = s.state === 'down' ? 0 : s.solid;
  const pills = s.temp + (s.pillsHeld ? w.pillStore : 0);
  return solid + w.pills * pills + w.revives * s.reviveStore;
}

export interface AltParts {
  walk: number;
  tank: number;
  door: number;
  total: number;
}

/** A half's walk, tank and door points; each is rounded after its multiplier, total is their sum. */
export function halfParts(raw: AltRaw, walkMult: number, doorMult: number, w: AltWeights = HR1): AltParts {
  const full = fullPoints(w);
  const walk = Math.round(
    (walkMult * (w.walkPool / w.teamSize) * (raw.ws + w.pills * raw.wt + w.revives * raw.wr)) / full,
  );
  const tank = Math.round((w.tankPool * (raw.ts + w.pills * raw.tt + w.revives * raw.tr)) / (w.teamSize * full));
  const door = Math.round(
    (doorMult * (w.doorPool / w.teamSize) * (raw.ds + w.pills * raw.dt + w.revives * raw.dr)) / full,
  );
  return { walk, tank, door, total: walk + tank + door };
}

/** Rule hr2: walking by map length instead of a per-map multiplier, a tank
 *  pool split into damage and health, and no door multiplier. The health
 *  stores and weights are hr1's, so a fresh survivor is still 127.5. */
export const HR2_RULE = 'hr2';

export const HR2 = {
  pills: 0.25,
  revives: 0.25,
  pillStore: 50,
  reviveStore: 60,
  teamSize: 4,
  /** Walking points per 1000 units of map length, the same on every map. */
  walkRate: 38,
  walkCap: 1100,
  /** The walking pool when the map length is unknown (reported as 0). */
  walkFallback: 700,
  tankDmgPool: 100,
  tankHealthPool: 200,
  doorPool: 500,
} as const;

/** The walking pool for a map length, unrounded as the plugin keeps it.
 *  0, a negative or a missing length means no valid reading: the fallback. */
export function walkPoolHr2(mapLen: number | null | undefined): number {
  if (mapLen === null || mapLen === undefined || !(mapLen > 0)) return HR2.walkFallback;
  return Math.min(HR2.walkCap, (HR2.walkRate * mapLen) / 1000);
}

export interface AltPartsHr2 {
  walk: number;
  tankDmg: number;
  tankHealth: number;
  tank: number;
  door: number;
  total: number;
  walkPool: number;
}

/** A half's parts under hr2. Each of walk, tankDmg, tankHealth and door is
 *  rounded on its own (as the plugin prints them, so they add up), tank is
 *  tankDmg + tankHealth and total the sum of the three parts. damageShare is
 *  clamped to 0..1; a missing one counts 0. No map multiplier is taken. */
export function halfPartsHr2(raw: AltRaw, mapLen: number | null | undefined, damageShare: number | null | undefined): AltPartsHr2 {
  const full = fullPoints(HR2);
  const walkPool = walkPoolHr2(mapLen);
  const walk = Math.round(((walkPool / HR2.teamSize) * (raw.ws + HR2.pills * raw.wt + HR2.revives * raw.wr)) / full);
  const share = damageShare === null || damageShare === undefined || !(damageShare > 0) ? 0 : Math.min(1, damageShare);
  const tankDmg = Math.round(HR2.tankDmgPool * share);
  const tankHealth = Math.round(
    (HR2.tankHealthPool * (raw.ts + HR2.pills * raw.tt + HR2.revives * raw.tr)) / (HR2.teamSize * full),
  );
  const door = Math.round(((HR2.doorPool / HR2.teamSize) * (raw.ds + HR2.pills * raw.dt + HR2.revives * raw.dr)) / full);
  const tank = tankDmg + tankHealth;
  return { walk, tankDmg, tankHealth, tank, door, total: walk + tank + door, walkPool };
}

export interface AltHalf {
  ordinal: number;
  half: number;
  survTeam: 'a' | 'b';
  raw: AltRaw;
  walkMult: number;
  doorMult: number;
  /** hr2 only: the map length and the tank damage share the half was sent with. */
  mapLen?: number | null;
  damageShare?: number | null;
}

export interface AltMatch {
  altA: number;
  altB: number;
  altWinner: 'a' | 'b' | 'draw';
  complete: boolean;
  differs: boolean | null;
}

/**
 * Totals each team's halves under the rule and compares the alt winner with the real one.
 * `differs` is null unless every real half has an alt half and the real winner is known.
 * Under hr2 the weights `w` are not used (hr2 has its own fixed numbers).
 */
export function compareMatch(
  halves: AltHalf[],
  realHalfCount: number,
  realWinner: 'a' | 'b' | 'draw' | null,
  w: AltWeights = HR1,
  rule: typeof ALT_RULE | typeof HR2_RULE = ALT_RULE,
): AltMatch {
  let altA = 0;
  let altB = 0;
  for (const h of halves) {
    const { total } = rule === HR2_RULE
      ? halfPartsHr2(h.raw, h.mapLen, h.damageShare)
      : halfParts(h.raw, h.walkMult, h.doorMult, w);
    if (h.survTeam === 'a') altA += total;
    else altB += total;
  }
  const altWinner = altA > altB ? 'a' : altB > altA ? 'b' : 'draw';
  const complete = halves.length === realHalfCount && realHalfCount > 0;
  const differs = complete && realWinner !== null ? altWinner !== realWinner : null;
  return { altA, altB, altWinner, complete, differs };
}

/** A versus tank's health on our servers: `sm_cvar z_tank_health 8000` in the
 *  deploy repo's overrides/left4dead/cfg/riverside/shared.cfg (line 477), and
 *  the survivors' recorded damage on 430 killed tanks is 7995 to 8009
 *  (quartiles), median 8001. Used only to work out hr2's tank damage share for
 *  halves recorded under hr1, which never sent it. */
export const TANK_HEALTH_VS = 8000;

export interface AltPartsHr2Recalc extends AltPartsHr2 {
  damageShare: number;
  recalculated: true;
}

/**
 * hr2 recalculated for a half recorded under hr1 (2026-11-18 until the hr2 plugins), which
 * carried the raw components but no map length and no tank damage share.
 * Walking and door are exact once the length is known; null without one
 * (never the 700 fallback, which would pass a guess off as the rule). The
 * tank health part is exact from the raw snapshot. The damage part is 100 when
 * hr1 paid the tank (its stored tank above 0); otherwise the survivors' summed
 * tank_damage over TANK_HEALTH_VS per tank, at most 1, and 0 with no tank.
 * `survivorTankDamage` is null when the half has no tank_damage rows at all
 * (a lost ROUND_STAT datagram); with an unpaid tank that makes the half null.
 */
export function recalcHr2FromHr1(
  raw: AltRaw,
  mapLen: number | null,
  hr1Tank: number,
  tanks: number,
  survivorTankDamage: number | null,
): AltPartsHr2Recalc | null {
  if (mapLen === null || !(mapLen > 0)) return null;
  // Paid means hr1's stored tank above 0. A tank paid at near-zero team health
  // rounds to 0 and is read as unpaid, so it falls back to the damage stats.
  const paid = hr1Tank > 0;
  // An unpaid tank with no damage reading at all is unknown, not 0.
  if (!paid && tanks > 0 && survivorTankDamage === null) return null;
  const damageShare = paid
    ? 1
    : tanks <= 0 ? 0 : Math.min(1, Math.max(0, survivorTankDamage ?? 0) / (TANK_HEALTH_VS * Math.max(1, tanks)));
  return { ...halfPartsHr2(raw, mapLen, damageShare), damageShare, recalculated: true };
}
