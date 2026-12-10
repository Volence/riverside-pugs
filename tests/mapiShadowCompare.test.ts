import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Dump } from '../src/dumpParse.js';
import { readMapiRecord } from '../src/mapiRecord.js';
import { compareRecordWithPug, halvesSeen, numbersInForce, recordIdentity, sameNumberText, type ShadowContext } from '../src/mapiShadowCompare.js';
import { RecBytes, buildRecord, frame, matchIdentity, roundStart } from './helpers/mapiRecordBuild.js';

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
      'build:build_id', 'config:match_name', 'config:match_sha256', 'half:round_start', 'identity:attempt', 'identity:map_ordinal',
      'identity:match_id', 'map:map', 'map:map (dump)',
      'numbers:hunter.pounce_damage (z_pounce_damage)', 'numbers:tank.health (z_tank_health)',
    ].sort());
    expect(keys(r.mismatched)).toEqual([]);
    expect(keys(r.missingInRecord)).toEqual(['numbers:c:versus_boss_buffer', 'numbers:x:l4d_gone_cvar'].sort());
    expect(r.record).toMatchObject({ status: 'complete', reasons: [], endReason: 'map_end', lastTick: 9999 });
    expect(r.warnings).toEqual([]);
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

  it('compares the 0.8 header attempt and map ordinal with PUG\'s (the record counts maps from 1, PUG from 0)', () => {
    const rec = readMapiRecord(buildRecord({ header: { matchId: '4242', buildId: 'l4dsrc server.so standalone a1b2c3d4e5f6', attempt: 2, mapOrdinal: 3 } }));
    const agree = compareRecordWithPug(rec, ctx({ attempt: 2, mapOrdinal: 2, dump: null }));
    expect(keys(agree.matched)).toContain('identity:attempt');
    expect(keys(agree.matched)).toContain('identity:map_ordinal');
    const other = compareRecordWithPug(rec, ctx({ attempt: 1, mapOrdinal: 0, dump: null }));
    expect(other.verdict).toBe('disagree');
    expect(other.mismatched.find((i) => i.key === 'attempt')).toMatchObject({ record: '2', pug: '1' });
    expect(other.mismatched.find((i) => i.key === 'map_ordinal')).toMatchObject({ record: '3', pug: '1' });
    // Ordinal 0 with a match id: the map was already running when the id was named. Nothing to compare.
    const running = readMapiRecord(buildRecord({ header: { matchId: '4242', buildId: 'l4dsrc server.so standalone a1b2c3d4e5f6', mapOrdinal: 0 } }));
    const r = compareRecordWithPug(running, ctx());
    expect(keys(r.recordOnly)).toContain('identity:map_ordinal');
    expect(r.verdict).toBe('agree');
    // An unbooked 0.8 record: attempt 0 and ordinal 0 say nothing.
    const unbooked = compareRecordWithPug(readMapiRecord(buildRecord()), ctx({ inventory: null }));
    expect(unbooked.missingInRecord.find((i) => i.key === 'attempt')?.note).toMatch(/attempt is 0 with no match id/);
    expect(keys([...unbooked.matched, ...unbooked.mismatched, ...unbooked.recordOnly])).not.toContain('identity:map_ordinal');
  });

  it('a match id named after the map started: the header is empty and record.match_identity names it (Match 1441 map 1)', () => {
    const BUILD = 'l4dsrc server.so standalone a1b2c3d4e5f6';
    const late = readMapiRecord(buildRecord({ header: { buildId: BUILD }, extra: [matchIdentity(14535, '4242', 1, 1)] }));
    expect(late.header?.matchId).toBe('');
    expect(recordIdentity(late)).toEqual({ matchId: '4242', attempt: 1, mapOrdinal: 1, source: 'match_identity', tick: 14535, others: [] });
    const r = compareRecordWithPug(late, ctx({ attempt: 1, mapOrdinal: 0, dump: null }));
    expect(r.verdict).toBe('agree');
    expect(keys(r.matched)).toEqual(expect.arrayContaining(['identity:match_id', 'identity:attempt', 'identity:map_ordinal']));
    expect(r.matched.find((i) => i.key === 'match_id')?.note).toBe('record.match_identity at tick 14535');
    expect(keys(r.missingInRecord)).not.toContain('identity:match_id');
    expect(r.record).toMatchObject({ matchId: '4242', identitySource: 'match_identity' });
    // the frame names another match, attempt or ordinal: a disagreement, not a gap
    const wrong = compareRecordWithPug(readMapiRecord(buildRecord({ header: { buildId: BUILD }, extra: [matchIdentity(14535, '4242', 2, 3)] })), ctx({ attempt: 1, mapOrdinal: 0, dump: null }));
    expect(wrong.verdict).toBe('disagree');
    expect(keys(wrong.mismatched)).toEqual(['identity:attempt', 'identity:map_ordinal']);
    // an empty match_id in the frame names nothing
    const blank = compareRecordWithPug(readMapiRecord(buildRecord({ header: { buildId: BUILD }, extra: [matchIdentity(10, '', 0, 0)] })), ctx({ attempt: 1, dump: null }));
    expect(blank.missingInRecord.find((i) => i.key === 'match_id')?.note).toMatch(/no record.match_identity names one/);
    expect(blank.record).toMatchObject({ matchId: '', identitySource: null });
  });

  it('the header wins over record.match_identity, and a frame naming another identity is a mismatch', () => {
    const BUILD = 'l4dsrc server.so standalone a1b2c3d4e5f6';
    const same = readMapiRecord(buildRecord({ header: { matchId: '4242', attempt: 1, mapOrdinal: 1, buildId: BUILD }, extra: [matchIdentity(500, '4242', 1, 1)] }));
    expect(recordIdentity(same)).toMatchObject({ source: 'header', tick: null, others: [] });
    expect(compareRecordWithPug(same, ctx({ attempt: 1, dump: null })).verdict).toBe('agree');
    const two = readMapiRecord(buildRecord({ header: { matchId: '4242', attempt: 1, mapOrdinal: 1, buildId: BUILD }, extra: [matchIdentity(500, '4243', 1, 1)] }));
    const r = compareRecordWithPug(two, ctx({ attempt: 1, dump: null }));
    expect(r.verdict).toBe('disagree');
    expect(r.mismatched).toEqual([expect.objectContaining({ area: 'identity', key: 'match_identity (tick 500)', record: '4243/1/1', pug: '4242/1/1' })]);
    expect(recordIdentity(readMapiRecord(buildRecord({ header: { buildId: BUILD } })))).toBeNull();
  });

  it('reports the gaps of a pre-0.8 record: no match id, no commit in the build label, no attempt, completeness unknown', () => {
    const rec = readMapiRecord(buildRecord({ api: '0.7' }));
    const r = compareRecordWithPug(rec, ctx({ inventory: null }));
    const missing = Object.fromEntries(r.missingInRecord.map((i) => [`${i.area}:${i.key}`, i.note]));
    expect(missing['identity:match_id']).toMatch(/empty/);
    expect(missing['identity:attempt']).toMatch(/no attempt/);
    expect(missing['build:build_id']).toMatch(/names no commit/);
    expect(r.record.matchId).toBe('');
    expect(r.record.status).toBe('unknown');
    expect(r.verdict).toBe('incomplete'); // unknown is never taken as complete
    expect(r.warnings).toEqual(['completeness unknown: written before API 0.8 (the schema has no record.end row): the file alone cannot say whether it is whole']);
  });

  it('a partial or truncated record is never a disagreement, only incomplete', () => {
    const whole = buildRecord({ header: { matchId: '9999' }, numbers: NUMBERS });
    const cut = readMapiRecord(whole.subarray(0, whole.length - 3));
    const r = compareRecordWithPug(cut, ctx());
    expect(r.record.status).toBe('partial');
    expect(r.record.truncated).toBe(true);
    expect(r.verdict).toBe('incomplete');
    expect(r.mismatched.length).toBeGreaterThan(0); // match id 9999 against 4242: still not a disagreement
    expect(r.warnings).toHaveLength(1);
    expect(r.warnings[0]).toMatch(/^partial file: truncated at byte \d+ of \d+$/);

    // A server still in half 2: no record.end yet.
    const oneHalf = readMapiRecord(buildRecord({ halves: 1, extra: [roundStart(5000, 1)], end: false }));
    const p = compareRecordWithPug(oneHalf, ctx({ half: 2 }));
    expect(p.record).toMatchObject({ status: 'partial', truncated: false, endReason: '', lastTick: 5000 });
    expect(p.verdict).toBe('incomplete');
    expect(p.record.halvesSeen).toEqual([1, 2]);
    expect(p.warnings).toEqual([
      'partial file: no record.end frame: the record was still being written, or the server died while writing it',
      'note: round started at tick 5000 has no record.round_end',
    ]);

    // The same map closed by a level change mid-round: a whole file. The open round is a note, not a verdict.
    const closed = compareRecordWithPug(readMapiRecord(buildRecord({ header: { matchId: '4242', buildId: 'l4dsrc server.so standalone a1b2c3d4e5f6' }, halves: 1, extra: [roundStart(5000, 1)] })), ctx({ half: 2 }));
    expect(closed.record.status).toBe('complete');
    expect(closed.verdict).toBe('agree');
    expect(closed.warnings).toEqual(['note: round started at tick 5000 has no record.round_end']);
  });

  it('a half the record never started is missing, not matched', () => {
    const rec = readMapiRecord(buildRecord({ halves: 1 }));
    const r = compareRecordWithPug(rec, ctx({ half: 2 }));
    expect(r.missingInRecord.find((i) => i.area === 'half')).toMatchObject({ pug: '2', record: '1' });
  });

  it('reads the real 0.8 record: identity present and compared, file complete', () => {
    const rec = readMapiRecord(readFileSync(join(import.meta.dirname, 'fixtures/mapiRecord/rec1/complete-vh.mapirec')));
    const r = compareRecordWithPug(rec, ctx({
      expectedRecordMatchId: 'rec1-b77', attempt: 1, mapOrdinal: 0, half: 1, dump: null, expectedMatchConfig: null, inventory: null,
      expectedBuild: 'a9a46fc2dea1de7fcc705d302e6e0769a4675676',
    }));
    expect(r.verdict).toBe('agree');
    expect(keys(r.matched)).toEqual(['build:build_id', 'half:round_start', 'identity:attempt', 'identity:map_ordinal', 'identity:match_id', 'map:map']);
    expect(r.record).toMatchObject({ status: 'complete', endReason: 'map_end', lastTick: 3931, frames: 140, matchId: 'rec1-b77' });
    expect(r.missingInRecord).toEqual([]);
  });

  it('reads the real pre-0.8 record: provenance present, identity missing, completeness unknown', () => {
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
