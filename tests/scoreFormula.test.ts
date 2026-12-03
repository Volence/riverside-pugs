import { describe, it, expect, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { parseLogDatagram } from '../src/logParse.js';
import { openDb, type DB } from '../src/db.js';
import { upsertPlayer } from '../src/players.js';
import { recordRoundEnd } from '../src/liveView.js';
import {
  checkScores, floatFromBits, recordRoundParts, versusRoundScore,
  type ScParts, type ScRound, type ScoreCheckInput, type Team,
} from '../src/scoreCheck.js';
import type { AdminEvent } from '../src/adminFeed.js';

const T = '0123456789abcdef0123456789abcdef';
const parse = (s: string) => parseLogDatagram(Buffer.from(`PUG ${T} ${s}`));

/** float32 bit pattern of a decimal, as KeyValues::GetFloat stores it. */
function bitsOf(x: number): number {
  const dv = new DataView(new ArrayBuffer(4));
  dv.setFloat32(0, x);
  return dv.getInt32(0);
}

/** Independent reference: exact integer arithmetic on the float's mantissa
 *  and exponent, rounded to float32 nearest-even, then ceil. No floating
 *  point anywhere, so it cannot share a rounding mistake with the code. */
function reference(score: number, bits: number): number {
  const exp = (bits >>> 23) & 0xff;
  const frac = bits & 0x7fffff;
  const m = BigInt(exp === 0 ? frac : frac | 0x800000);
  let e = (exp === 0 ? 1 : exp) - 127 - 23;
  let p = BigInt(score) * m; // value = p * 2^e, exactly
  if (p === 0n) return 0;
  const len = p.toString(2).length;
  if (len > 24) {
    const shift = BigInt(len - 24);
    let q = p >> shift;
    const r = p - (q << shift);
    const half = 1n << (shift - 1n);
    if (r > half || (r === half && (q & 1n) === 1n)) q += 1n;
    p = q;
    e += Number(shift);
  }
  if (e >= 0) return Number(p << BigInt(e));
  const k = BigInt(-e);
  return Number((p + (1n << k) - 1n) >> k);
}

describe('versusRoundScore (CTerrorGameRules::RecomputeTeamScores)', () => {
  it('matches the exact reference for every score 0..12000 at 0.80, 1.35, 1.75 and other shipped multipliers', () => {
    for (const mm of [0.8, 1.35, 1.75, 1.0, 1.1, 1.2, 1.25, 1.4, 1.5, 0.9, 0.75, 1.3, 1.6]) {
      const bits = bitsOf(mm);
      const f = floatFromBits(bits);
      for (let s = 0; s <= 12000; s++) {
        // mult 0 leaves the sum alone, so comp + hb = s covers every product.
        expect(versusRoundScore(s, 0, 0, f)).toBe(reference(s, bits));
      }
    }
  });

  it('the float rounding is load-bearing: a plain double ceil would be off by one', () => {
    const f135 = floatFromBits(bitsOf(1.35));
    const f080 = floatFromBits(bitsOf(0.8));
    expect(versusRoundScore(20, 0, 0, f135)).toBe(27);
    expect(Math.ceil(20 * f135)).toBe(28);
    expect(versusRoundScore(5, 0, 0, f080)).toBe(4);
    expect(Math.ceil(5 * f080)).toBe(5);
    // How often the naive version would be wrong over a realistic range.
    let off = 0;
    for (let s = 0; s <= 3000; s++) if (Math.ceil(s * f135) !== versusRoundScore(s, 0, 0, f135)) off++;
    expect(off).toBeGreaterThan(0);
  });

  it('a wipe: multiplier 0 means no multiply, and no health bonus survives', () => {
    expect(versusRoundScore(13, 0, 0, 1)).toBe(13);
    expect(versusRoundScore(62, 0, 0, floatFromBits(bitsOf(1.35)))).toBe(reference(62, bitsOf(1.35)));
  });

  it('a make multiplies the sum by the survivors, then the map multiplier', () => {
    expect(versusRoundScore(100, 210, 4, 1)).toBe(1240);
    expect(versusRoundScore(100, 210, 4, floatFromBits(bitsOf(1.75)))).toBe(2170);
    expect(versusRoundScore(87, 95, 3, floatFromBits(bitsOf(0.8)))).toBe(reference((87 + 95) * 3, bitsOf(0.8)));
  });

  it('a finale: completion arrives already forced to 100 by the engine', () => {
    expect(versusRoundScore(100, 0, 0, 1)).toBe(100);
    expect(versusRoundScore(100, 300, 4, floatFromBits(bitsOf(1.2)))).toBe(reference(1600, bitsOf(1.2)));
  });
});

describe('ROUND_PARTS parsing (pug-match 0.3.51)', () => {
  it('parses the full line', () => {
    expect(parse(`ROUND_PARTS map=l4d_vs_airport02_offices half=1 score=13 comp=13 dist=13 hb=0 mult=0 mapmult=1.3500 mapbits=${bitsOf(1.35)} rule=std`))
      .toEqual({
        kind: 'round_parts', token: T, map: 'l4d_vs_airport02_offices', half: 1, score: 13,
        comp: 13, dist: 13, hb: 0, mult: 0, mapMult: 1.35, mapBits: bitsOf(1.35), rule: 'std',
      });
  });

  it('an unknown map multiplier costs only the multiplier', () => {
    expect(parse('ROUND_PARTS map=m half=2 score=5 comp=5 dist=5 hb=0 mult=0 mapmult=unknown rule=std'))
      .toMatchObject({ kind: 'round_parts', mapMult: null, mapBits: null });
  });

  it('refuses a line missing a part, or with a bad half or rule', () => {
    expect(parse('ROUND_PARTS map=m half=1 score=5 comp=5 dist=5 hb=0 rule=std')).toBeNull();
    expect(parse('ROUND_PARTS map=m half=3 score=5 comp=5 dist=5 hb=0 mult=0 rule=std')).toBeNull();
    expect(parse('ROUND_PARTS map=m half=1 score=-1 comp=5 dist=5 hb=0 mult=0 rule=std')).toBeNull();
    expect(parse('ROUND_PARTS map=m half=1 score=5 comp=5 dist=5 hb=0 mult=0')).toBeNull();
  });

  it('the plugin emits it with every key the parser reads, right after ROUND_END', () => {
    const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../plugin/pug-match.sp'), 'utf8');
    const fmt = /EmitPug\(\s*"(ROUND_PARTS[^"]*)"/.exec(src);
    expect(fmt).not.toBeNull();
    for (const key of ['map', 'half', 'score', 'comp', 'dist', 'hb', 'mult']) expect(fmt![1]).toContain(`${key}=`);
    expect(src).toContain('mapmult=%.4f mapbits=%d');
    // 0.3.53: the rule (and in health-run mode stock=) comes from pug-realscore.inc.
    const real = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../plugin/pug-realscore.inc'), 'utf8');
    expect(real).toContain('" rule=std"');
    expect(real).toContain('" rule=hr2 stock=%d"');
    // Both score-read success paths send it straight after their ROUND_END.
    expect(src.match(/EmitRoundEnd\(half, survEnd, mine, alive\);\n\s*EmitRoundParts\(half, score\);/g)).toHaveLength(2);
  });
});

// --- the cross-check ---------------------------------------------------------

const A = ['76561198000000001', '76561198000000002', '76561198000000003', '76561198000000004'];
const B = ['76561198000000005', '76561198000000006', '76561198000000007', '76561198000000008'];
const roster = new Map<string, Team>([...A.map((s) => [s, 'a'] as const), ...B.map((s) => [s, 'b'] as const)]);
const M1 = 'l4d_vs_airport01_greenhouse';
const ONE = bitsOf(1);
const round = (ordinal: number, half: number, survTeam: Team, score: number): ScRound =>
  ({ ordinal, half, survTeam, score, reliable: true, ended: true });
const part = (half: number, score: number, comp: number, hb: number, mult: number, extra: Partial<ScParts> = {}): ScParts =>
  ({ ordinal: 0, half, map: M1, score, comp, dist: comp, hb, mult, mapBits: ONE, rule: 'std', ...extra });

function input(over: Partial<ScoreCheckInput> = {}): ScoreCheckInput {
  return {
    matchId: 1234, roster,
    rounds: [round(0, 1, 'a', 13), round(0, 2, 'b', 1240)],
    flows: [{ ordinal: 0, half: 1, steamids: A }, { ordinal: 0, half: 2, steamids: B }],
    infected: [],
    mapResults: [{ ordinal: 0, map: M1, a: 13, b: 1240 }],
    parts: [part(1, 13, 13, 0, 0), part(2, 1240, 100, 210, 4)],
    final: false, dump: null,
    label: (o) => `Dead Air ${o + 1}`,
    ...over,
  };
}
const kinds = (i: ScoreCheckInput) => checkScores(i).map((f) => `${f.kind}@${f.ordinal}/${f.half ?? '-'}`);

describe('checkScores with ROUND_PARTS', () => {
  it('parts that give the recorded score find nothing', () => {
    expect(checkScores(input())).toEqual([]);
  });

  it('a score its parts do not produce is a score_formula finding (match 1193: 13 became 78 after a wipe)', () => {
    const f = checkScores(input({
      rounds: [round(0, 1, 'a', 78), round(0, 2, 'b', 1240)],
      mapResults: [{ ordinal: 0, map: M1, a: 78, b: 1240 }],
      parts: [part(1, 78, 13, 0, 0), part(2, 1240, 100, 210, 4)],
    }));
    expect(f.map((x) => x.kind)).toEqual(['score_formula']);
    expect(f[0]).toMatchObject({ ordinal: 0, half: 1 });
    expect(f[0].text).toBe(
      'Match 1234, Dead Air 1, half 1: the round score does not match its parts. The server recorded 78 for team A, but completion 13%, health bonus 0, no survivor multiplier (nobody made it) and map multiplier 1.00 give 13. Something changed the score after the round ended; check the demo.',
    );
  });

  it('another rule, or an unknown map multiplier, skips the formula', () => {
    const bad = [part(1, 78, 13, 0, 0, { rule: 'hr1' }), part(2, 999, 100, 210, 4, { mapBits: null })];
    expect(kinds(input({ parts: bad, rounds: [round(0, 1, 'a', 78), round(0, 2, 'b', 999)], mapResults: [{ ordinal: 0, map: M1, a: 78, b: 999 }] })))
      .toEqual([]);
  });

  it('no ROUND_PARTS at all raises nothing, not even "could not check"', () => {
    expect(checkScores(input({ parts: undefined }))).toEqual([]);
    expect(checkScores(input({ parts: [], final: true, dump: { maps: [{ map: M1, a: 13, b: 1240 }], totalA: 13, totalB: 1240 } }))).toEqual([]);
  });

  it('a raw score that differs from what ROUND_END credited is its own finding', () => {
    const f = checkScores(input({ parts: [part(1, 13, 13, 0, 0), part(2, 1200, 100, 200, 4)] }));
    expect(f.map((x) => `${x.kind}/${x.half}`)).toEqual(['parts_vs_round/2']);
    expect(f[0].text).toBe(
      'Match 1234, Dead Air 1, half 2: two readings of the round score disagree. The round end line credits team B with 1240 for this half, but the raw round score read for the half was 1200. The map score uses the round end line; check the demo.',
    );
  });

  it('reads ROUND_END as a running total when both halves went to one team', () => {
    // Half 2 credited to A as well: its score= is 13 + 1240.
    const i = input({
      rounds: [round(0, 1, 'a', 13), round(0, 2, 'a', 1253)],
      mapResults: [{ ordinal: 0, map: M1, a: 1253, b: 0 }],
    });
    expect(checkScores(i).map((x) => x.kind)).toEqual(['same_team']);
  });

  it('the formula is checked on a map still being played', () => {
    const i = input({
      rounds: [round(0, 1, 'a', 50)], mapResults: [], parts: [part(1, 50, 13, 0, 0)],
    });
    expect(kinds(i)).toEqual(['score_formula@0/1']);
  });
});

describe('recordRoundParts', () => {
  let db: DB;
  let id: number;
  let events: AdminEvent[];
  beforeEach(() => {
    db = openDb(':memory:');
    events = [];
    for (const s of [...A, ...B]) upsertPlayer(db, { steamid: s, name: s.slice(-1), avatar: null }, []);
    id = Number(db.prepare("INSERT INTO matches (season_id, state, campaign, token) VALUES (1, 'live', 'dead_air', ?)").run(T).lastInsertRowid);
    const ins = db.prepare('INSERT INTO match_players (match_id, player_id, team) VALUES (?, ?, ?)');
    A.forEach((s) => ins.run(id, s, 'a'));
    B.forEach((s) => ins.run(id, s, 'b'));
  });
  const feed = (line: string) => {
    const ev = parse(line);
    if (!ev || ev.kind !== 'round_parts') throw new Error('not round_parts');
    return recordRoundParts(db, ev, (e) => { events.push(e); });
  };

  it('stores the parts on the half and alerts once on a formula mismatch', () => {
    recordRoundEnd(db, T, { kind: 'round_end', token: T, map: M1, half: 1, surv: 'a', score: 78, alive: 0 });
    const line = `ROUND_PARTS map=${M1} half=1 score=78 comp=13 dist=13 hb=0 mult=0 mapmult=1.0000 mapbits=${ONE} rule=std`;
    feed(line);
    feed(line);
    expect(db.prepare('SELECT parts_score, parts_comp, parts_hb, parts_mult, parts_mapbits, parts_rule FROM match_round_feeds WHERE match_id = ? AND ordinal = 0 AND half = 1').get(id))
      .toEqual({ parts_score: 78, parts_comp: 13, parts_hb: 0, parts_mult: 0, parts_mapbits: ONE, parts_rule: 'std' });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ kind: 'problem', matchId: id, link: { label: 'Match page', path: `/match/${id}` } });
    expect((events[0] as { text: string }).text).toContain(`Match ${id}, Dead Air 1 (${M1}), half 1: the round score does not match its parts. The server recorded 78 for team A`);
  });

  it('agreeing parts are stored and say nothing', () => {
    feed(`ROUND_PARTS map=${M1} half=1 score=13 comp=13 dist=13 hb=0 mult=0 mapmult=1.0000 mapbits=${ONE} rule=std`);
    expect(events).toEqual([]);
  });
});
