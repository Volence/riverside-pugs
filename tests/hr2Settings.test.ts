// pug-match 0.3.54: ALT_ROUND hold= (hold finales) and cfg= (hr2's rule
// numbers as l4dscores settings). Parse, validate, store, and every check
// that used the built-in numbers for a server-computed half.
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { openDb, type DB } from '../src/db.js';
import { parseAltFields, parseLogDatagram, type AltRoundFields } from '../src/logParse.js';
import { upsertAltRound } from '../src/altRoundStore.js';
import {
  HR2, HR_CONFIG_DEFAULT, HR_CONFIG_DEFAULT_TOKEN, halfMaximaHr2, halfPartsHr2, holdPointsOf, hrConfigToken,
  parseHrConfig, walkPoolHr2,
} from '../src/altScore.js';
import { buildAltReportHr2, latestReportedLengths, publicHealthRun, siteHrRules } from '../src/altScoringReport.js';
import { scoringRecent } from '../src/routes/scoringRecent.js';
import { loadConfig } from '../src/config.js';
import { buildServer } from '../src/server.js';
import { stubOrchestrator } from './helpers.js';
import { seedMatch, seedPlayers } from './weeklyFixtures.js';

const TOKEN = '0123456789abcdef0123456789abcdef';
const ALT_CFG = '40,1100,700,150,250,400,0.5,0.5,50,250,75';
const HOSPITAL1 = 'l4d_vs_hospital01_apartment';
const DIESCRAPER4 = 'l4d2_diescraper4_top_361';
const PLANTATION = 'c3m4_plantation';

function framed(body: string): Buffer {
  return Buffer.concat([Buffer.from([0xff, 0xff, 0xff, 0xff, 0x52]), Buffer.from(`L 12/03/2026 - 20:00:00: ${body}\n`, 'utf8')]);
}

/** A clean full-health half: everyone up, pills in hand, both revives unused, from start to door. */
const CLEAN = 'ws=400.00 wt=200.00 wr=240.00 ts=400.00 tt=200.00 tr=240.00 ds=400.00 dt=200.00 dr=240.00';
const CLEAN_RAW = { ws: 400, wt: 200, wr: 240, ts: 400, tt: 200, tr: 240, ds: 400, dt: 200, dr: 240 };

/** An ALT_ROUND line as pug-match 0.3.54 formats it (pug-altscore.inc). */
function line(o: { map: string; half: 1 | 2; walk: number; tank: number; door: number; tail: string }): string {
  return `ALT_ROUND map=${o.map} half=${o.half} surv=${o.half === 1 ? 'a' : 'b'} rule=hr2 walk=${o.walk} tank=${o.tank} door=${o.door} `
    + `wm=100 dm=100 ${CLEAN} tankpct=100 tankby=surv tanks=1 in=4 ${o.tail}`;
}

const HOSPITAL_ALT = (half: 1 | 2 = 1) => line({
  map: HOSPITAL1, half, walk: 611, tank: 400, door: 400, tail: `len=15283.0 wp=611.32 td=1.000 tdp=150 hold=0.0 cfg=${ALT_CFG}`,
});
const DIESCRAPER_DEFAULT = (half: 1 | 2 = 1) => line({
  map: DIESCRAPER4, half, walk: 578, tank: 300, door: 500,
  tail: `len=15198.0 wp=577.52 td=1.000 tdp=100 hold=6579.0 cfg=${HR_CONFIG_DEFAULT_TOKEN}`,
});

function alt(text: string): AltRoundFields {
  const ev = parseLogDatagram(framed(`PUG ${TOKEN} ${text}`));
  if (!ev || ev.kind !== 'alt_round') throw new Error(`not an alt_round: ${text}`);
  const { kind: _k, token: _t, ...f } = ev;
  return f;
}

describe('cfg= tokens', () => {
  it('the default token is the eleven built-in numbers in wire order', () => {
    expect(HR_CONFIG_DEFAULT_TOKEN).toBe('38,1100,700,100,200,500,0.25,0.25,50,250,75');
    expect(parseHrConfig(HR_CONFIG_DEFAULT_TOKEN)).toEqual(HR_CONFIG_DEFAULT);
    for (const k of Object.keys(HR_CONFIG_DEFAULT) as (keyof typeof HR_CONFIG_DEFAULT)[]) expect(HR_CONFIG_DEFAULT[k]).toBe(HR2[k]);
  });

  it('reads a non-default set and writes it back the same way', () => {
    const cfg = parseHrConfig(ALT_CFG)!;
    expect(cfg).toEqual({
      walkRate: 40, walkCap: 1100, walkFallback: 700, tankDmgPool: 150, tankHealthPool: 250, doorPool: 400,
      pills: 0.5, revives: 0.5, pillStore: 50, holdPoints: 250, holdSecs: 75,
    });
    expect(hrConfigToken(cfg)).toBe(ALT_CFG);
    // Trailing zeros, as a hand-typed token might carry them, normalize away.
    expect(hrConfigToken(parseHrConfig('38.000,1100,700,100,200,500,0.250,0.25,50,250,75')!)).toBe(HR_CONFIG_DEFAULT_TOKEN);
  });

  it('refuses anything but 11 finite numbers inside the settings bounds', () => {
    for (const bad of [
      '', '38,1100,700,100,200,500,0.25,0.25,50,250', '38,1100,700,100,200,500,0.25,0.25,50,250,75,1',
      '0,1100,700,100,200,500,0.25,0.25,50,250,75', // walk rate 0 divides
      '38,1100,700,100,200,500,1.5,0.25,50,250,75', // temp weight above 1
      '38,1100,700,100,200,500,0.25,0.25,50,250,0', // hold secs 0
      '38,9999,700,100,200,500,0.25,0.25,50,250,75', // cap above 5000
      '38,1100,700,-1,200,500,0.25,0.25,50,250,75',
      'NaN,1100,700,100,200,500,0.25,0.25,50,250,75', 'Infinity,1100,700,100,200,500,0.25,0.25,50,250,75',
      '1e1,1100,700,100,200,500,0.25,0.25,50,250,75', '38,,700,100,200,500,0.25,0.25,50,250,75',
      '38,1100,700,100,200,500,0.25,0.25,50,250,75 ', 'abc', `${'1'.repeat(200)}`,
    ]) expect(parseHrConfig(bad), bad).toBeNull();
    expect(parseHrConfig(undefined)).toBeNull();
    expect(parseHrConfig(null)).toBeNull();
  });
});

describe('ALT_ROUND hold= and cfg= (pug-match 0.3.54)', () => {
  it('parses both fields; the rest of the line is unchanged', () => {
    const f = alt(HOSPITAL_ALT());
    expect(f).toMatchObject({ rule: 'hr2', walk: 611, tank: 400, door: 400, mapLen: 15283, walkPool: 611.32, tankDmg: 1, holdUnits: 0, cfg: ALT_CFG, cfgBad: false });
    // tdp=150 is inside this half's own damage part (150), so it is kept.
    expect(f.tankDmgPts).toBe(150);
    const d = alt(DIESCRAPER_DEFAULT());
    expect(d).toMatchObject({ mapLen: 15198, holdUnits: 6579, cfg: HR_CONFIG_DEFAULT_TOKEN, cfgBad: false });
  });

  it('a line without them (older servers) parses exactly as before: no new keys at all', () => {
    const old = alt(line({ map: HOSPITAL1, half: 1, walk: 581, tank: 300, door: 500, tail: 'len=15283.0 wp=580.75 td=1.000 tdp=100' }));
    expect(old).not.toHaveProperty('holdUnits');
    expect(old).not.toHaveProperty('cfg');
    expect(old).not.toHaveProperty('cfgBad');
    expect(old).not.toHaveProperty('holdBad');
    // The default bounds still hold for a line without cfg=: tdp above 100 and wp above 1100 are dropped alone.
    const wide = alt(line({ map: HOSPITAL1, half: 1, walk: 581, tank: 300, door: 500, tail: 'len=15283.0 wp=1200.00 td=1.000 tdp=150' }));
    expect(wide).toMatchObject({ walk: 581, walkPool: null, tankDmgPts: null });
  });

  it('a malformed cfg= is read as absent and flagged; the half itself is kept', () => {
    const f = alt(line({ map: HOSPITAL1, half: 1, walk: 611, tank: 400, door: 400, tail: 'len=15283.0 wp=611.32 td=1.000 tdp=150 cfg=40,1100,700' }));
    expect(f).toMatchObject({ walk: 611, cfg: null, cfgBad: true });
    // Read with the defaults, the damage points above 100 are out of bounds.
    expect(f.tankDmgPts).toBeNull();
  });

  it('a hold= at or above len=, negative or malformed is read as absent and flagged; 0 is fine', () => {
    const at = (tail: string) => alt(line({ map: DIESCRAPER4, half: 1, walk: 1, tank: 0, door: 0, tail }));
    expect(at('len=5000.0 wp=190.00 td=0.000 tdp=0 hold=6579.0')).toMatchObject({ mapLen: 5000, holdUnits: null, holdBad: true });
    // hold == len: the map's own length would be 0.
    expect(at('len=6579.0 wp=250.00 td=0.000 tdp=0 hold=6579.0')).toMatchObject({ mapLen: 6579, holdUnits: null, holdBad: true });
    expect(at('len=15198.0 wp=577.52 td=0.000 tdp=0 hold=-1.0')).toMatchObject({ holdUnits: null, holdBad: true });
    expect(at('len=15198.0 wp=577.52 td=0.000 tdp=0 hold=abc')).toMatchObject({ holdUnits: null, holdBad: true });
    // Off a hold finale, even with no valid length.
    expect(at('len=0.0 wp=700.00 td=0.000 tdp=0 hold=0.0')).toMatchObject({ mapLen: 0, holdUnits: 0, holdBad: false });
    expect(at('len=15198.0 wp=577.52 td=0.000 tdp=0 hold=6579.0')).toMatchObject({ holdUnits: 6579, holdBad: false });
  });

  it('unknown keys are ignored (what lets an older site read a 0.3.54 line)', () => {
    const kv = (t: string) => Object.fromEntries(t.split(' ').slice(1).map((p) => [p.slice(0, p.indexOf('=')), p.slice(p.indexOf('=') + 1)]));
    const base = 'ALT_ROUND map=m1 half=1 surv=a rule=hr2 walk=1 tank=0 door=0 wm=100 dm=100 '
      + 'ws=1.00 wt=0.00 wr=0.00 ts=0.00 tt=0.00 tr=0.00 ds=0.00 dt=0.00 dr=0.00 tankpct=-1 tankby=none tanks=0 in=0 len=1000.0 wp=38.00 td=0.000 tdp=0';
    // The site before this change had no hold or cfg keys: to it they were as unknown as zzz= is to this one.
    expect(parseAltFields(kv(`${base} zzz=1 hold2=3`))).toEqual(parseAltFields(kv(base)));
  });

  it('the dump ALT line carries the same fields', async () => {
    const { parseDump } = await import('../src/dumpParse.js');
    const dump = parseDump(['DUMP match=1', `ALT ${HOSPITAL_ALT().slice('ALT_ROUND '.length)}`, 'END winner=a a=1 b=0'].join('\n'));
    expect(dump?.alt?.[0]).toMatchObject({ holdUnits: 0, cfg: ALT_CFG, cfgBad: false });
  });
});

describe('the rule with a server set', () => {
  it('a clean full-health hospital01 half at len 15283 under 40,1100,700,150,250,400,0.5,0.5,50,250,75: walk 611, tank 400, door 400', () => {
    const cfg = parseHrConfig(ALT_CFG)!;
    expect(halfPartsHr2(CLEAN_RAW, 15283, 1, cfg)).toMatchObject({ walk: 611, tank: 400, door: 400, total: 1411 });
    expect(halfMaximaHr2(15283, cfg)).toEqual({ walk: 611, tank: 400, door: 400, total: 1411 });
    // The same raw under the defaults.
    expect(halfPartsHr2(CLEAN_RAW, 15283, 1)).toMatchObject({ walk: 581, tank: 300, door: 500 });
  });

  it('Diescraper 4: len 15198 with hold 6579 (own length 8619), a default clean escape is 578 + 300 + 500', () => {
    expect(walkPoolHr2(15198)).toBeCloseTo(577.52, 2);
    expect(halfPartsHr2(CLEAN_RAW, 15198, 1)).toMatchObject({ walk: 578, tank: 300, door: 500, total: 1378 });
    expect(Math.round(holdPointsOf(6579))).toBe(250);
    expect(15198 - 6579).toBe(8619);
  });
});

function seedSeason(db: DB): void {
  db.prepare("INSERT INTO seasons (name) VALUES ('t')").run();
}

function seedRaw(db: DB, id: number, mapsList: string[], o: { state?: string; voided?: boolean } = {}): void {
  db.prepare(`INSERT INTO matches (id, season_id, state, campaign, team_a_score, team_b_score, winner, ended_at, kind, voided_at)
    VALUES (?, 1, ?, 'c_test', 0, 0, 'a', '2026-12-03 20:00:00', 'pug', ?)`).run(id, o.state ?? 'completed', o.voided ? '2026-12-03 21:00:00' : null);
  mapsList.forEach((m, i) => {
    db.prepare('INSERT INTO match_maps (match_id, ordinal, map) VALUES (?, ?, ?)').run(id, i, m);
    db.prepare("INSERT INTO match_rounds (match_id, ordinal, half, surv_team, score) VALUES (?, ?, 1, 'a', 0), (?, ?, 2, 'b', 0)").run(id, i, id, i);
  });
}

describe('storage and the admin report', () => {
  let db: DB;
  beforeEach(() => {
    db = openDb(':memory:');
    seedSeason(db);
  });

  it('stores hold_units, cfg and cfg_bad, NULL for a line without them; the dump replaces a UDP row', () => {
    seedRaw(db, 1, [HOSPITAL1, DIESCRAPER4]);
    upsertAltRound(db, 1, 0, alt(HOSPITAL_ALT()), 'udp');
    upsertAltRound(db, 1, 0, alt(line({ map: HOSPITAL1, half: 2, walk: 581, tank: 300, door: 500, tail: 'len=15283.0 wp=580.75 td=1.000 tdp=100' })), 'udp');
    upsertAltRound(db, 1, 1, alt(line({ map: DIESCRAPER4, half: 1, walk: 578, tank: 300, door: 500, tail: 'len=15198.0 wp=577.52 td=1.000 tdp=100 hold=6579.0 cfg=x' })), 'udp');
    upsertAltRound(db, 1, 1, alt(line({ map: DIESCRAPER4, half: 2, walk: 578, tank: 300, door: 500, tail: 'len=15198.0 wp=577.52 td=1.000 tdp=100 hold=15198.0' })), 'udp');
    const read = () => db.prepare('SELECT ordinal, half, hold_units AS hold, hold_bad AS holdBad, cfg, cfg_bad AS bad FROM match_round_alt ORDER BY ordinal, half').all();
    expect(read()).toEqual([
      { ordinal: 0, half: 1, hold: 0, holdBad: null, cfg: ALT_CFG, bad: null },
      { ordinal: 0, half: 2, hold: null, holdBad: null, cfg: null, bad: null },
      { ordinal: 1, half: 1, hold: 6579, holdBad: null, cfg: null, bad: 1 },
      { ordinal: 1, half: 2, hold: null, holdBad: 1, cfg: null, bad: null },
    ]);
    upsertAltRound(db, 1, 1, alt(DIESCRAPER_DEFAULT()), 'dump');
    expect(read()[2]).toEqual({ ordinal: 1, half: 1, hold: 6579, holdBad: null, cfg: HR_CONFIG_DEFAULT_TOKEN, bad: null });
    const r = buildAltReportHr2(db);
    expect(r.matches[0].halves[3]).toMatchObject({ holdBad: true, holdUnits: null });
    expect(r.summary.holdBadHalves).toBe(1);
  });

  it('checks a half against its own rule numbers: no mismatch under its cfg, a mismatch without it', () => {
    seedRaw(db, 1, [HOSPITAL1]);
    upsertAltRound(db, 1, 0, alt(HOSPITAL_ALT(1)), 'dump');
    upsertAltRound(db, 1, 0, alt(HOSPITAL_ALT(2)), 'dump');
    // Match 2: the same numbers sent by a server whose cfg= was lost: read with the defaults they do not add up.
    seedRaw(db, 2, [HOSPITAL1]);
    const noCfg = line({ map: HOSPITAL1, half: 1, walk: 611, tank: 400, door: 400, tail: 'len=15283.0 wp=611.32 td=1.000 tdp=100' });
    upsertAltRound(db, 2, 0, alt(noCfg), 'dump');
    const r = buildAltReportHr2(db);
    const m1 = r.matches.find((m) => m.id === 1)!;
    const m2 = r.matches.find((m) => m.id === 2)!;
    expect(m1.halves.map((h) => [h.mismatch, h.cfg, h.cfgBad])).toEqual([[false, ALT_CFG, false], [false, ALT_CFG, false]]);
    expect(m1).toMatchObject({ altA: 1411, altB: 1411, cfgMixed: false, cfgOffSite: true });
    expect(m1.halves.every((h) => h.cfgOffSite)).toBe(true);
    expect(m2.halves[0]).toMatchObject({ mismatch: true, cfg: null, cfgOffSite: false });
    expect(m2).toMatchObject({ cfgOffSite: false });
    expect(r.summary).toMatchObject({ cfgOffSiteMatches: 1, cfgMixedMatches: 0, cfgBadHalves: 0 });
  });

  it('flags a completed match whose halves carry different sets, and counts malformed ones', () => {
    seedRaw(db, 1, [HOSPITAL1]);
    upsertAltRound(db, 1, 0, alt(HOSPITAL_ALT(1)), 'dump');
    upsertAltRound(db, 1, 0, alt(line({ map: HOSPITAL1, half: 2, walk: 581, tank: 300, door: 500, tail: `len=15283.0 wp=580.75 td=1.000 tdp=100 cfg=${HR_CONFIG_DEFAULT_TOKEN}` })), 'dump');
    // A live match with the same split is not flagged yet (its later halves may still come).
    seedRaw(db, 2, [HOSPITAL1], { state: 'live' });
    upsertAltRound(db, 2, 0, alt(HOSPITAL_ALT(1)), 'udp');
    upsertAltRound(db, 2, 0, alt(line({ map: HOSPITAL1, half: 2, walk: 581, tank: 300, door: 500, tail: 'len=15283.0 wp=580.75 td=1.000 tdp=100 cfg=1,2' })), 'udp');
    const r = buildAltReportHr2(db);
    expect(r.matches.find((m) => m.id === 1)).toMatchObject({ cfgMixed: true, cfgOffSite: true });
    // The half carrying the site's own set is not off it.
    expect(r.matches.find((m) => m.id === 1)!.halves.map((h) => h.cfgOffSite)).toEqual([true, false]);
    expect(r.matches.find((m) => m.id === 2)).toMatchObject({ cfgMixed: false });
    expect(r.matches.find((m) => m.id === 2)!.halves[1]).toMatchObject({ cfg: null, cfgBad: true, mismatch: false });
    expect(r.summary).toMatchObject({ cfgMixedMatches: 1, cfgOffSiteMatches: 2, cfgBadHalves: 1 });
  });

  it('a hold finale: the length flag and the latest length use the map\'s own length, the pool the effective one', () => {
    // Swamp Fever 4: the table holds 13480, the nav flow. One horde section sent: len 20059 = 13480 + 6579.
    seedRaw(db, 1, [PLANTATION]);
    const plant = (half: 1 | 2) => line({ map: PLANTATION, half, walk: 762, tank: 300, door: 500, tail: 'len=20059.0 wp=762.24 td=1.000 tdp=100 hold=6579.0' });
    upsertAltRound(db, 1, 0, alt(plant(1)), 'dump');
    upsertAltRound(db, 1, 0, alt(plant(2)), 'dump');
    const r = buildAltReportHr2(db);
    expect(r.matches[0].halves.map((h) => [h.lengthDiffers, h.mismatch, h.holdUnits, h.mapLen])).toEqual([
      [false, false, 6579, 20059], [false, false, 6579, 20059],
    ]);
    expect(latestReportedLengths(db, [PLANTATION]).get(PLANTATION)).toBe(13480);
    expect(r.maps[0]).toMatchObject({ map: PLANTATION, mapLen: 13480, holdUnits: 6579, walkPool: walkPoolHr2(20059) });
    // The same half from a server without hold= compares its whole len= with the table: 49% off.
    seedRaw(db, 2, [PLANTATION]);
    upsertAltRound(db, 2, 0, alt(line({ map: PLANTATION, half: 1, walk: 762, tank: 300, door: 500, tail: 'len=20059.0 wp=762.24 td=1.000 tdp=100' })), 'dump');
    expect(buildAltReportHr2(db).matches.find((m) => m.id === 2)!.halves[0].lengthDiffers).toBe(true);
  });

  it('the site\'s rules are the site\'s own set, whatever the servers send', () => {
    expect(siteHrRules(db)).toEqual(HR_CONFIG_DEFAULT);
    seedRaw(db, 1, [HOSPITAL1]);
    upsertAltRound(db, 1, 0, alt(HOSPITAL_ALT()), 'dump');
    expect(siteHrRules(db)).toEqual(HR_CONFIG_DEFAULT);
    expect(HR2.walkRate).toBe(38);
  });

  it('latestReportedLengths needs an own length above 0', () => {
    seedRaw(db, 1, [DIESCRAPER4]);
    // A row stored before hold= was checked against len= (hold == len): own length 0, ignored.
    upsertAltRound(db, 1, 0, alt(DIESCRAPER_DEFAULT()), 'dump');
    db.prepare('UPDATE match_round_alt SET hold_units = map_len').run();
    expect(latestReportedLengths(db, [DIESCRAPER4]).has(DIESCRAPER4)).toBe(false);
  });
});

describe('public views', () => {
  let db: DB;
  let ids: string[];
  beforeEach(() => {
    db = openDb(':memory:');
    ids = seedPlayers(db, 8);
  });

  function publicMatch(map: string, lines: [string, string]): number {
    const roster = ids.map((id, i) => ({ id, team: (i < 4 ? 'a' : 'b') as 'a' | 'b' }));
    const id = seedMatch(db, { endedAt: '2026-12-03 20:00:00', lines: roster, a: 1400, b: 1300, winner: 'a' } as never);
    db.prepare('INSERT INTO match_maps (match_id, ordinal, map, team_a_score, team_b_score) VALUES (?, 0, ?, 1400, 1300)').run(id, map);
    db.prepare("INSERT INTO match_rounds (match_id, ordinal, half, surv_team, score) VALUES (?, 0, 1, 'a', 1400), (?, 0, 2, 'b', 1300)").run(id, id);
    upsertAltRound(db, id, 0, alt(lines[0]), 'dump');
    upsertAltRound(db, id, 0, alt(lines[1]), 'dump');
    return id;
  }

  it('the match page: "of N" maxima from the half\'s own numbers, and the holdout on a hold finale', () => {
    const h = publicMatch(HOSPITAL1, [HOSPITAL_ALT(1), HOSPITAL_ALT(2)]);
    expect(publicHealthRun(db, h)!.maps[0].halves[0]).toMatchObject({ walk: 611, tank: 400, door: 400, max: { walk: 611, tank: 400, door: 400, total: 1411 } });
    expect(publicHealthRun(db, h)!.maps[0].halves[0]).not.toHaveProperty('holdout');
    const d = publicMatch(DIESCRAPER4, [DIESCRAPER_DEFAULT(1), DIESCRAPER_DEFAULT(2)]);
    expect(publicHealthRun(db, d)!.maps[0].halves[1]).toMatchObject({ walk: 578, total: 1378, max: { walk: 578, tank: 300, door: 500, total: 1378 }, holdout: 250 });
  });

  it('the holdout is what it adds to the pool within the cap: own length 25000 with two sections is 150, not 500', () => {
    // 25000 + 2 x 6579 = 38158: pool min(1100, 1450) = 1100; the map alone is 950.
    const capped = (half: 1 | 2) => line({ map: 'l4d_custom_finale', half, walk: 1100, tank: 300, door: 500, tail: 'len=38158.0 wp=1100.00 td=1.000 tdp=100 hold=13158.0' });
    const id = publicMatch('l4d_custom_finale', [capped(1), capped(2)]);
    const half = publicHealthRun(db, id)!.maps[0].halves[0];
    expect(half).toMatchObject({ holdout: 150, max: { walk: 1100, tank: 300, door: 500, total: 1900 } });
    expect(scoringRecent(db).find((r) => r.id === id)).toMatchObject({ holdout: 150 });
    // Under a set with a higher cap the same ground adds its full 500.
    const wide = (half: 1 | 2) => line({ map: 'l4d_custom_finale', half, walk: 1450, tank: 300, door: 500, tail: 'len=38158.0 wp=1450.00 td=1.000 tdp=100 hold=13158.0 cfg=38,2000,700,100,200,500,0.25,0.25,50,250,75' });
    const id2 = publicMatch('l4d_custom_finale', [wide(1), wide(2)]);
    expect(publicHealthRun(db, id2)!.maps[0].halves[0]).toMatchObject({ holdout: 500 });
  });

  it('/scoring recent: the holdout per match where there was one', () => {
    const h = publicMatch(HOSPITAL1, [HOSPITAL_ALT(1), HOSPITAL_ALT(2)]);
    const d = publicMatch(DIESCRAPER4, [DIESCRAPER_DEFAULT(1), DIESCRAPER_DEFAULT(2)]);
    const rows = scoringRecent(db);
    expect(rows.find((r) => r.id === d)).toMatchObject({ holdout: 250, testA: 1378, testB: 1378 });
    expect(rows.find((r) => r.id === h)).not.toHaveProperty('holdout');
  });

  it('GET /api/scoring/recent carries the site\'s rules, never a server\'s cfg line', async () => {
    const app: FastifyInstance = await buildServer({
      config: loadConfig({}), db, orchestrator: stubOrchestrator(), serverCleaner: async () => {}, serverExec: async () => {},
    });
    publicMatch(HOSPITAL1, [HOSPITAL_ALT(1), HOSPITAL_ALT(2)]);
    const body = (await app.inject({ method: 'GET', url: '/api/scoring/recent' })).json();
    expect(body.rules).toEqual(HR_CONFIG_DEFAULT);
    await app.close();
  });
});

describe('pug-match 0.3.54 source', () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const read = (f: string) => readFileSync(join(here, '../plugin', f), 'utf8');

  it('formats hold= and cfg= as the parser reads them, with room in every buffer', () => {
    const inc = read('pug-altscore.inc');
    expect(inc).toContain('" hold=%.1f"');
    expect(inc).toContain('" cfg="');
    expect(inc).toMatch(/#define ALT_BODY_LEN 720/);
    expect(inc).toMatch(/#assert ALT_BODY_LEN \+ 10 <= ALT_EMITPUG_LEN/);
    expect(inc).toMatch(/#assert ALT_BODY_LEN \+ 4 <= ALT_DUMPLINE_LEN/);
    const sp = read('pug-match.sp');
    // The asserts restate the real buffers: keep them in step.
    expect(inc).toMatch(/#define ALT_EMITPUG_LEN 768/);
    expect(sp).toMatch(/void EmitPug\(const char\[\] fmt, any \.\.\.\)\s*\{[^}]*char body\[768\];/);
    expect(inc).toMatch(/#define ALT_DUMPLINE_LEN 1024/);
    expect(sp).toMatch(/void DumpLine\(const char\[\] fmt, any \.\.\.\)\s*\{\s*char line\[1024\];/);
  });

  it('marks every new native optional and feature-checks it before EVERY call', () => {
    const leave = read('pug-leave.inc');
    const real = read('pug-realscore.inc');
    expect(leave).toContain('MarkNativeAsOptional("Score_GetAltHold");');
    expect(leave).toContain('MarkNativeAsOptional("Score_GetHrConfig");');
    expect(real).toContain('MarkNativeAsOptional("Score_GetStockParts");');
    expect(leave).toMatch(/RealScore_MarkOptional\(\);/);
    const files = readdirSync(join(here, '../plugin')).filter((f) => /^pug-.*\.(sp|inc)$/.test(f));
    for (const n of ['Score_GetStockParts', 'Score_GetAltHold', 'Score_GetHrConfig']) {
      let calls = 0;
      for (const f of files) {
        const src = read(f);
        for (const m of src.matchAll(new RegExp(`\\b${n}\\(`, 'g'))) {
          const lineStart = src.lastIndexOf('\n', m.index) + 1;
          // The declaration itself is not a call.
          if (/^native /.test(src.slice(lineStart))) continue;
          calls++;
          // The enclosing function starts at the last line that opens at column 0.
          const fnStart = src.lastIndexOf('\n{', m.index);
          const body = src.slice(fnStart, m.index);
          expect(body, `${f}: ${n} at ${m.index}`).toMatch(new RegExp(`GetFeatureStatus\\(FeatureType_Native, "${n}"\\) != FeatureStatus_Available\\) return`));
        }
      }
      expect(calls, n).toBeGreaterThan(0);
    }
    expect(read('pug-match.sp')).toContain('RealScore_StockParts(comp, dist, hb, mult);');
  });

  it('the later-map ceiling: max(cap, fallback) + each tank part and the door rounded on its own', () => {
    const real = read('pug-realscore.inc');
    expect(real).toContain('float walk = v[1] > v[2] ? v[1] : v[2];');
    expect(real).toContain('int c = RoundToNearest(walk) + RoundToNearest(v[3]) + RoundToNearest(v[4]) + RoundToNearest(v[5]);');
  });
});
