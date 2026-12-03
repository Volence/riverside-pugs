// Map lengths for recalculating health-run scoring hr2 (src/altScore.ts
// recalcHr2FromHr1): each map's max flow distance as the game reports it in
// a live round, the number hr2's walking pool is built from. Generated from the
// deploy repo's tools/boss-realflow-test/maxflow-final.txt (2026-12-02); keep
// it in step with that file. hr1 rows never carried a length, so a map missing
// here cannot be recalculated.
import { mirrorOriginal } from './mapMultipliers.js';

export const ALT_MAP_LENGTHS: Readonly<Record<string, number>> = {
  c13m1_alpinecreek: 12801.2,
  c13m2_southpinestream: 25656.8,
  c13m3_memorialbridge: 24146.1,
  c13m4_cutthroatcreek: 17973.6,
  c14m2_lighthouse: 10346.2,
  c1m1_hotel: 16991.6,
  c1m2_streets: 27114.2,
  c1m3_mall: 27358.8,
  c1m4_atrium: 4789.4,
  c2m1_highway: 22552,
  c2m2_fairgrounds: 30254.8,
  c2m3_coaster: 34412.1,
  c2m4_barns: 13634,
  c3m1_plankcountry: 21546.3,
  c3m2_swamp: 22958.4,
  c3m3_shantytown: 21520.1,
  c4m1_milltown_a: 17842.1,
  c4m2_sugarmill_a: 24561.6,
  c4m3_sugarmill_b: 21229.4,
  c5m1_waterfront: 9797.1,
  c5m2_park: 22090.9,
  c5m3_cemetery: 30029.4,
  c5m4_quarter: 27424.4,
  c5m5_bridge: 23506,
  c6m1_riverbank: 25258.9,
  c6m2_bedlam: 32219.3,
  c6m3_port: 4043.3,
  l4d_river02_barge: 33386.3,
  l4d_vs_airport01_greenhouse: 10362,
  l4d_vs_airport02_offices: 21818,
  l4d_vs_airport03_garage: 25983,
  l4d_vs_airport04_terminal: 23851,
  l4d_vs_farm01_hilltop: 14109,
  l4d_vs_farm02_traintunnel: 19240,
  l4d_vs_farm03_bridge: 17819,
  l4d_vs_farm04_barn: 13862.2,
  l4d_vs_hospital01_apartment: 12266,
  l4d_vs_hospital02_subway: 20226.6,
  l4d_vs_hospital03_sewers: 18153,
  l4d_vs_hospital04_interior: 21884,
  l4d_vs_smalltown01_caves: 16144,
  l4d_vs_smalltown02_drainage: 15105,
  l4d_vs_smalltown03_ranchhouse: 19704.9,
  l4d_vs_smalltown04_mainstreet: 24002,
};

const KNOWN: ReadonlySet<string> = new Set(Object.keys(ALT_MAP_LENGTHS));

/** The length of a map, a mirror (`l4d_vs_mX`) taking its original's, or
 *  null for a map not in the table. */
export function altMapLength(map: string): number | null {
  const key = map.toLowerCase();
  const own = ALT_MAP_LENGTHS[key];
  if (own !== undefined) return own;
  const original = mirrorOriginal(key, KNOWN);
  return original === null ? null : ALT_MAP_LENGTHS[original];
}
