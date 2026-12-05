import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Dump } from '../src/dumpParse.js';
import { readMapiRecord } from '../src/mapiRecord.js';
import { compareRecordWithPug, halvesSeen, numbersInForce, sameNumberText, type ShadowContext } from '../src/mapiShadowCompare.js';
import { RecBytes, buildRecord, frame } from './helpers/mapiRecordBuild.js';

const FIXTURE = join(import.meta.dirname, 'fixtures/mapiRecord/l4d_vs_hospital02_subway-1796441046.mapirec');

const MODS = [
  { mod: 0x10000001, name: 'l4dready', version: '8.6.2-riverside8', host: 1 },
  { mod: 0x10000002, name: 'l4d_boss_percent', version: '1.6.3', host: 1 },
  { mod: 0x20000001, name: 'native_mod', version: '1', host: 0 },
];

const INVENTORY: Record<string, string> = {
  'c:z_pounce_damage': '25',
  'c:z_tank_health': '6000.000000',
  'c:versus_boss_buffer': '2000',
  'x:l4d_gone_cvar': 'missing',
  'p:l4dready.smx': '81234.0badf00d',
  'p:optional/l4d_boss_percent.smx': '20480.12345678',
  'p:pug-match.smx': '99000.deadbeef',
  'f:cfg/riverside/pug_4v4.match.toml': '1200.cafebabe',
};

const NUMBERS = [
  { name: 'hunter.pounce_damage', value: '25', delivery: 'z_pounce_damage' },
  { name: 'tank.health', value: '6000', delivery: 'z_tank_health' },
  { name: 'boss.tank_flow', value: 'off', delivery: 'cell 15' },
  { name: 'common.limit', value: '30', delivery: 'z_common_limit' },
];

const DUMP: Dump = {
  matchId: 4242, maps: [{ map: 'l4d_vs_hospital01_apartment', a: 400, b: 380 }], players: [], skillDetect: true, skills: [],
  winner: 'a', totalA: 400, totalB: 380,
};

const ctx = (o: Partial<ShadowContext> = {}): ShadowContext => ({
  matchId: 4242, attempt: 1, mapOrdinal: 0, half: 1, expectedMap: 'l4d_vs_hospital01_apartment', dump: DUMP,
  inventory: INVENTORY, expectedBuild: 'a1b2c3d4e5', expectedMatchConfig: { name: 'pug_4v4', sha256: 'cd'.repeat(32) }, ...o,
});

function deepFreeze<T>(o: T): T {
  if (o && typeof o === 'object') { Object.values(o).forEach(deepFreeze); Object.freeze(o); }
  return o;
}

const keys = (items: { area: string; key: string }[]) => items.map((i) => `${i.area}:${i.key}`).sort();

describe('compareRecordWithPug', () => {
  it('sorts a complete record into matched, mismatched, missing, record-only and not comparable', () => {
    const rec = readMapiRecord(buildRecord({
      header: { matchId: '4242', buildId: 'l4dsrc server.so a1b2c3d4e5f6', mods: MODS },
      numbers: NUMBERS,
    }));
    const r = compareRecordWithPug(rec, ctx());
    expect(r.authority).toBe('pug-dump');
    expect(r.verdict).toBe('agree'); // gaps and record-only items are findings, not disagreements
    expect(keys(r.matched)).toEqual([
      'build:build_id', 'config:match_name', 'config:match_sha256', 'half:round_start', 'identity:match_id', 'map:map', 'map:map (dump)',
      'numbers:hunter.pounce_damage (z_pounce_damage)', 'numbers:tank.health (z_tank_health)',
    ].sort());
    expect(keys(r.mismatched)).toEqual([]);
    expect(keys(r.missingInRecord)).toEqual(['identity:attempt', 'numbers:c:versus_boss_buffer', 'numbers:x:l4d_gone_cvar'].sort());
    expect(keys(r.recordOnly)).toEqual(['mods:native_mod', 'numbers:boss.tank_flow', 'numbers:common.limit (z_common_limit)'].sort());
    expect(keys(r.notComparable)).toEqual(['config:file cfg/riverside/pug_4v4.match.toml', 'mods:l4d_boss_percent', 'mods:l4dready'].sort());
    expect(r.pugPluginsWithoutMod).toEqual(['pug-match.smx']);
  });

  it('agrees when nothing contradicts, and names the real mismatches', () => {
    const rec = readMapiRecord(buildRecord({
      header: { matchId: '4242', buildId: 'l4dsrc server.so a1b2c3d4e5f6', mods: MODS.slice(0, 2) },
      numbers: NUMBERS.slice(0, 2),
    }));
    expect(compareRecordWithPug(rec, ctx()).verdict).toBe('agree');

    const bad = readMapiRecord(buildRecord({
      header: { matchId: '9999', map: 'l4d_vs_airport01_greenhouse', buildId: 'build 0123456789', matchSha256: 'ee'.repeat(32),
        mods: [...MODS.slice(0, 2), { mod: 0x10000009, name: 'sneaky', version: '1', host: 1 }] },
      numbers: [{ name: 'hunter.pounce_damage', value: '40', delivery: 'z_pounce_damage' }, { name: 'gone', value: '1', delivery: 'l4d_gone_cvar' }],
    }));
    const r = compareRecordWithPug(bad, ctx());
    expect(r.verdict).toBe('disagree');
    expect(keys(r.mismatched)).toEqual([
      'build:build_id', 'config:match_sha256', 'identity:match_id', 'map:map', 'map:map (dump)', 'mods:sneaky',
      'numbers:gone (l4d_gone_cvar)', 'numbers:hunter.pounce_damage (z_pounce_damage)',
    ].sort());
    expect(r.mismatched.find((i) => i.key === 'hunter.pounce_damage (z_pounce_damage)')).toMatchObject({ record: '40', pug: '25' });
  });

  it('reports the gaps of today\'s records: no match id, no commit in the build label, no attempt', () => {
    const rec = readMapiRecord(buildRecord());
    const r = compareRecordWithPug(rec, ctx({ inventory: null }));
    const missing = Object.fromEntries(r.missingInRecord.map((i) => [`${i.area}:${i.key}`, i.note]));
    expect(missing['identity:match_id']).toMatch(/empty/);
    expect(missing['identity:attempt']).toMatch(/no attempt/);
    expect(missing['build:build_id']).toMatch(/names no commit/);
    expect(r.record.matchId).toBe('');
    expect(r.warnings).toContain('the record format has no end-of-file frame: a file cut between frames cannot be told from a whole one');
  });

  it('a partial or truncated record is never a disagreement, only incomplete', () => {
    const whole = buildRecord({ header: { matchId: '9999' }, numbers: NUMBERS });
    const cut = readMapiRecord(whole.subarray(0, whole.length - 3));
    const r = compareRecordWithPug(cut, ctx());
    expect(r.record.status).toBe('truncated');
    expect(r.verdict).toBe('incomplete');
    expect(r.warnings[0]).toMatch(/^partial file: truncated at byte \d+ of \d+$/);

    const oneHalf = readMapiRecord(buildRecord({ halves: 1, extra: [frame(0x0d02, new RecBytes().u32(5000).u32(9).u8(0).u8(1).u16(2).bytes())] }));
    const p = compareRecordWithPug(oneHalf, ctx({ half: 2 }));
    expect(p.record.status).toBe('partial');
    expect(p.verdict).toBe('incomplete');
    expect(p.record.halvesSeen).toEqual([1, 2]);
    expect(p.warnings[0]).toBe('partial file: round started at tick 5000 has no record.round_end');
  });

  it('a half the record never started is missing, not matched', () => {
    const rec = readMapiRecord(buildRecord({ halves: 1 }));
    const r = compareRecordWithPug(rec, ctx({ half: 2 }));
    expect(r.missingInRecord.find((i) => i.area === 'half')).toMatchObject({ pug: '2', record: '1' });
  });

  it('reads the real record: provenance present, identity missing, file partial', () => {
    const rec = readMapiRecord(readFileSync(FIXTURE));
    const r = compareRecordWithPug(rec, ctx({ expectedMap: 'l4d_vs_hospital02_subway', dump: null, expectedMatchConfig: null, expectedBuild: null, inventory: null }));
    expect(r.verdict).toBe('incomplete');
    expect(r.matched.map((i) => i.key)).toEqual(['map', 'round_start']);
    expect(r.recordOnly.find((i) => i.key === 'match_name')?.record).toBe('dir2-plain');
    expect(r.recordOnly.filter((i) => i.area === 'numbers').map((i) => i.key)).toEqual(['boss.tank_flow', 'boss.witch_flow']);
    expect(r.record.halvesSeen).toEqual([1, 2]);
  });

  it('is read only: frozen inputs, same report twice', () => {
    const rec = deepFreeze(readMapiRecord(buildRecord({ header: { mods: MODS }, numbers: NUMBERS })));
    const c = deepFreeze(ctx());
    const a = compareRecordWithPug(rec, c);
    expect(compareRecordWithPug(rec, c)).toEqual(a);
  });
});

describe('helpers', () => {
  it('sameNumberText reads the plugin\'s float text as the record\'s number', () => {
    expect(sameNumberText('6000', '6000.000000')).toBe(true);
    expect(sameNumberText('0.5', '.5')).toBe(true);
    expect(sameNumberText('1', '1.5')).toBe(false);
    expect(sameNumberText('off', 'off')).toBe(true);
    expect(sameNumberText('', '0')).toBe(false);
  });

  it('numbersInForce applies record.number_set after the last snapshot', () => {
    const set = frame(0x1901, new RecBytes().u32(500).u32(50).str('hunter.pounce_damage').str('').str('30').str('25').u8(4)
      .str('mod l4dready').str('z_pounce_damage').str('').u8(1).str('').bytes());
    const rec = readMapiRecord(buildRecord({ numbers: NUMBERS, extra: [set] }));
    expect(numbersInForce(rec).get('hunter.pounce_damage')?.value).toBe('30');
    expect(halvesSeen(rec)).toEqual([1, 2]);
  });
});
