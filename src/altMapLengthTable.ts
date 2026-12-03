// Map lengths for health-run scoring hr2: each map's max flow distance as the
// game reports it in a live round, the number hr2's walking pool is built from.
// The server-sent length (`len=`) is authoritative for a new match; this table
// serves recalculation (src/altScore.ts recalcHr2FromHr1), the admin check of
// the sent length, and the public /scoring page (which imports it).
//
// Source: the live servers' `[realflow] <map> maxflow N` log lines, collected
// from all five servers on 2026-12-02 (470 readings; the modal reading per map).
// Maps never seen live keep the September deploy tools/boss-realflow-test/
// maxflow-final.txt value (marked). To refresh: grep the servers' logs for
// `[realflow]`, take each map's most common maxflow, regenerate this table,
// and add a dated entry to ALT_MAP_LENGTH_BEFORE for any map whose nav changed.
// Dependency free so the web build can import it.

/** The 16 stock versus maps by campaign in play order: the /scoring page's
 *  table, and the maps /api/scoring/recent reports live lengths for. */
export const STOCK_VERSUS_MAPS: readonly { campaign: string; maps: readonly string[] }[] = [
  { campaign: 'dead_air', maps: ['l4d_vs_airport01_greenhouse', 'l4d_vs_airport02_offices', 'l4d_vs_airport03_garage', 'l4d_vs_airport04_terminal'] },
  { campaign: 'death_toll', maps: ['l4d_vs_smalltown01_caves', 'l4d_vs_smalltown02_drainage', 'l4d_vs_smalltown03_ranchhouse', 'l4d_vs_smalltown04_mainstreet'] },
  { campaign: 'no_mercy', maps: ['l4d_vs_hospital01_apartment', 'l4d_vs_hospital02_subway', 'l4d_vs_hospital03_sewers', 'l4d_vs_hospital04_interior'] },
  { campaign: 'blood_harvest', maps: ['l4d_vs_farm01_hilltop', 'l4d_vs_farm02_traintunnel', 'l4d_vs_farm03_bridge', 'l4d_vs_farm04_barn'] },
];

export const ALT_MAP_LENGTHS: Readonly<Record<string, number>> = {
  c13m1_alpinecreek: 12801.2, // Not seen live; September maxflow-final.txt.
  c13m2_southpinestream: 25656.8, // Not seen live; September maxflow-final.txt.
  c13m3_memorialbridge: 24146.1, // Not seen live; September maxflow-final.txt.
  c13m4_cutthroatcreek: 17973.6, // Not seen live; September maxflow-final.txt.
  c14m2_lighthouse: 10346.2, // Not seen live; September maxflow-final.txt.
  c1m1_hotel: 16991.6, // Not seen live; September maxflow-final.txt.
  c1m2_streets: 27114,
  c1m3_mall: 27358.8, // Not seen live; September maxflow-final.txt.
  c1m4_atrium: 4789.4, // Not seen live; September maxflow-final.txt.
  c2m1_highway: 22552,
  c2m2_fairgrounds: 30254,
  c2m3_coaster: 34412,
  c2m4_barns: 13634,
  c3m1_plankcountry: 21546,
  c3m2_swamp: 22958,
  c3m3_shantytown: 21520,
  c3m4_plantation: 13480,
  c4m1_milltown_a: 17842,
  c4m2_sugarmill_a: 24561,
  c4m3_sugarmill_b: 21229,
  c4m4_milltown_b: 13850,
  c4m5_milltown_escape: 3727,
  c5m1_waterfront: 9797,
  c5m2_park: 22090,
  c5m3_cemetery: 30029,
  c5m4_quarter: 27424,
  c5m5_bridge: 23506,
  c6m1_riverbank: 25258,
  c6m2_bedlam: 32219.3, // Not seen live; September maxflow-final.txt.
  c6m3_port: 4043.3, // Not seen live; September maxflow-final.txt.
  l4d2_diescraper1_apartment_361: 15468,
  l4d_149_1: 22677,
  l4d_149_2: 22271,
  l4d_149_3: 20785,
  l4d_149_4: 31746,
  l4d_airport01_greenhouse: 10374,
  l4d_farm02_traintunnel: 14760,
  l4d_farm03_bridge: 17741,
  l4d_garage01_alleys: 25474,
  l4d_hospital04_interior: 20419,
  l4d_mriver01_docks: 28115,
  l4d_mriver02_barge: 33911,
  l4d_river02_barge: 33386.3, // Not seen live; September maxflow-final.txt.
  l4d_river03_port: 4850,
  l4d_smalltown01_caves: 16180,
  l4d_smalltown03_ranchhouse: 19646,
  l4d_vs_airport01_greenhouse: 10362,
  l4d_vs_airport02_offices: 21818,
  l4d_vs_airport03_garage: 25983,
  l4d_vs_airport04_terminal: 23851,
  l4d_vs_airport05_runway: 4047,
  l4d_vs_city17_01: 13719,
  l4d_vs_city17_02: 22102,
  l4d_vs_city17_03: 26448,
  l4d_vs_city17_04: 34413,
  l4d_vs_farm01_hilltop: 14109,
  l4d_vs_farm02_traintunnel: 20568,
  l4d_vs_farm03_bridge: 17819,
  l4d_vs_farm04_barn: 16414,
  l4d_vs_farm05_cornfield: 13331,
  l4d_vs_hospital01_apartment: 14148,
  l4d_vs_hospital02_subway: 20355,
  l4d_vs_hospital03_sewers: 18153,
  l4d_vs_hospital04_interior: 21884,
  l4d_vs_hospital05_rooftop: 6227,
  l4d_vs_mairport01_greenhouse: 10356,
  l4d_vs_mairport02_offices: 21794,
  l4d_vs_mairport03_garage: 25983,
  l4d_vs_mairport04_terminal: 23856,
  l4d_vs_mfarm01_hilltop: 14098,
  l4d_vs_mfarm02_traintunnel: 19238,
  l4d_vs_mfarm03_bridge: 17817,
  l4d_vs_mfarm04_barn: 16774,
  l4d_vs_mhospital01_apartment: 14151,
  l4d_vs_mhospital02_subway: 20350,
  l4d_vs_mhospital03_sewers: 18149,
  l4d_vs_mhospital04_interior: 21885,
  l4d_vs_msmalltown01_caves: 16129,
  l4d_vs_msmalltown02_drainage: 15107,
  l4d_vs_msmalltown03_ranchhouse: 19593,
  l4d_vs_msmalltown04_mainstreet: 24194,
  l4d_vs_smalltown01_caves: 16144,
  l4d_vs_smalltown02_drainage: 15105,
  l4d_vs_smalltown03_ranchhouse: 19567,
  l4d_vs_smalltown04_mainstreet: 24002,
  l4d_vs_smalltown05_houseboat: 11097,
  l4d_vs_stadium1_apartment: 20211,
  l4d_vs_stadium2_underground: 23558,
  l4d_vs_stadium3_city1: 28010,
  l4d_vs_stadium4_city2: 29710,
  mc3m1_plankcountry: 21545,
  mc3m2_swamp: 22955,
  mc3m3_shantytown: 21530,
  mc4m1_milltown_a: 17842,
  mc4m2_sugarmill_a: 24573,
  mc4m3_sugarmill_b: 21225,
  mc4m4_milltown_b: 13848,
  mc5m1_waterfront: 9797,
  mc5m2_park: 22088,
  mc5m3_cemetery: 30030,
  mc5m4_quarter: 27425,
  mc6m1_riverbank: 25259,
  mc6m2_bedlam: 31589,
  x1m1_cliffs: 17428,
};

/** A map whose length changed: a match that ended before `before` (UTC date,
 *  `YYYY-MM-DD`) is recalculated with the old `length`. */
export const ALT_MAP_LENGTH_BEFORE: Readonly<Record<string, { before: string; length: number }>> = {
  // Nav change on 2026-11-29 (19240 before, 20568 since).
  l4d_vs_farm02_traintunnel: { before: '2026-11-29', length: 19240 },
};
