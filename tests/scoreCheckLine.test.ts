import { describe, it, expect, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { parseLogDatagram } from '../src/logParse.js';
import { openDb, type DB } from '../src/db.js';
import { upsertPlayer } from '../src/players.js';
import { recordMapResult } from '../src/liveView.js';
import { recordScoreCheckLine } from '../src/scoreCheck.js';
import type { AdminEvent } from '../src/adminFeed.js';

const T = '0123456789abcdef0123456789abcdef';
const parse = (s: string) => parseLogDatagram(Buffer.from(`PUG ${T} ${s}`));

describe('SCORE_CHECK and SCORE_SEED parsing (pug-match 0.3.50)', () => {
  it('parses a SCORE_CHECK with the engine mapped to pug teams', () => {
    expect(parse('SCORE_CHECK map=l4d_vs_airport02_offices pug=616,378 l4dscores=616,378 engine=616,378 engine_map=pug carry=0,0 first=a'))
      .toEqual({
        kind: 'score_check', token: T, map: 'l4d_vs_airport02_offices',
        pug: [616, 378], l4dscores: [616, 378], engine: [616, 378], engineMap: 'pug', carry: [0, 0], first: 'a',
      });
  });

  it('parses an engine pair that could not be mapped, and tolerates missing optional keys', () => {
    expect(parse('SCORE_CHECK map=m pug=1,2 l4dscores=1,2 engine=2,1 engine_map=slot')).toMatchObject({
      kind: 'score_check', engine: [2, 1], engineMap: 'slot', carry: [0, 0], first: null,
    });
    // A bad engine pair costs the engine pair, never the line.
    expect(parse('SCORE_CHECK map=m pug=1,2 l4dscores=1,2 engine=x')).toMatchObject({ kind: 'score_check', engine: null });
  });

  it('refuses a SCORE_CHECK without the two pairs it is for', () => {
    expect(parse('SCORE_CHECK map=m pug=1,2')).toBeNull();
    expect(parse('SCORE_CHECK map=m l4dscores=1,2')).toBeNull();
    expect(parse('SCORE_CHECK pug=1,2 l4dscores=1,2')).toBeNull();
    expect(parse('SCORE_CHECK map=m pug=1 l4dscores=1,2')).toBeNull();
    expect(parse('SCORE_CHECK map=m pug=-1,2 l4dscores=1,2')).toBeNull();
  });

  it('parses SCORE_SEED', () => {
    expect(parse('SCORE_SEED map=l4d_vs_airport03_garage l4dscores=b pug=a totals=700,650')).toEqual({
      kind: 'score_seed', token: T, map: 'l4d_vs_airport03_garage', l4dscores: 'b', pug: 'a', totals: [700, 650],
    });
    expect(parse('SCORE_SEED map=m l4dscores=a pug=none totals=5,5')).toMatchObject({ pug: null });
    expect(parse('SCORE_SEED map=m l4dscores=x pug=a totals=5,5')).toBeNull();
  });

  it('the plugin emits both lines with every key the parser reads', () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const src = readFileSync(join(here, '../plugin/pug-match.sp'), 'utf8');
    const fmts = [...src.matchAll(/EmitPug\(\s*"(SCORE_CHECK[^"]*)"/g)].map((m) => m[1]);
    expect(fmts.length).toBeGreaterThan(0);
    for (const f of fmts) {
      for (const key of ['map', 'pug', 'l4dscores', 'engine', 'engine_map', 'carry', 'first']) expect(f).toContain(`${key}=`);
    }
    const seed = /EmitPug\(\s*"(SCORE_SEED[^"]*)"/.exec(src);
    expect(seed).not.toBeNull();
    for (const key of ['map', 'l4dscores', 'pug', 'totals']) expect(seed![1]).toContain(`${key}=`);
  });
});

describe('recordScoreCheckLine', () => {
  let db: DB;
  let id: number;
  let events: AdminEvent[];
  const publish = (e: AdminEvent) => { events.push(e); };
  beforeEach(() => {
    db = openDb(':memory:');
    events = [];
    upsertPlayer(db, { steamid: '76561198000000001', name: 'p1', avatar: null }, []);
    id = Number(db.prepare("INSERT INTO matches (season_id, state, campaign, token) VALUES (1, 'live', 'dead_air', ?)")
      .run(T).lastInsertRowid);
    recordMapResult(db, T, 'l4d_vs_airport01_greenhouse', 616, 378);
  });
  const check = (s: string) => {
    const ev = parse(s);
    if (!ev || ev.kind !== 'score_check') throw new Error('not a score_check');
    return recordScoreCheckLine(db, ev, publish);
  };

  it('says nothing when l4dscores agrees, even if the engine does not', () => {
    // The engine's campaign score is known to differ after sm_setscores or a
    // seed until the l4dscores fix ships: recorded, never alerted on alone.
    check('SCORE_CHECK map=l4d_vs_airport01_greenhouse pug=616,378 l4dscores=616,378 engine=378,616 engine_map=pug carry=0,0 first=a');
    expect(events).toEqual([]);
  });

  it('alerts once per match and map when l4dscores disagrees, naming the engine pair', () => {
    const line = 'SCORE_CHECK map=l4d_vs_airport01_greenhouse pug=616,378 l4dscores=378,616 engine=378,616 engine_map=pug carry=0,0 first=b';
    check(line);
    check(line);
    expect(events).toHaveLength(1);
    expect(events[0]).toEqual({
      kind: 'problem', matchId: id, link: { label: 'Match page', path: `/match/${id}` },
      text: `Match ${id}, Dead Air 1 (l4d_vs_airport01_greenhouse): the game server's score keepers disagree. After this map pug-match has A 616 to B 378 in total, but l4dscores has A 378 to B 616, and l4dscores decides who survives first on the next map (it will send team B). The engine's campaign score says A 378 to B 616. The site records pug-match's numbers; check the demo and whether someone used !setscores.`,
    });
  });

  it('an engine pair it could not match to teams is shown as such', () => {
    check('SCORE_CHECK map=l4d_vs_airport01_greenhouse pug=616,378 l4dscores=600,378 engine=378,616 engine_map=slot carry=0,0 first=a');
    expect((events[0] as { text: string }).text).toContain("The engine's campaign scores, not matched to teams, are 378 and 616.");
  });

  it('a carried game says the totals include the carry', () => {
    check('SCORE_CHECK map=l4d_vs_airport01_greenhouse pug=1616,1378 l4dscores=616,378 engine=616,378 engine_map=pug carry=1000,1000 first=a');
    expect((events[0] as { text: string }).text).toContain('(including A 1000 to B 1000 carried from game 1)');
  });

  it('SCORE_SEED alerts once for the map it seeded', () => {
    const ev = parse('SCORE_SEED map=l4d_vs_airport02_offices l4dscores=b pug=a totals=616,378');
    if (!ev || ev.kind !== 'score_seed') throw new Error('not a score_seed');
    recordScoreCheckLine(db, ev, publish);
    recordScoreCheckLine(db, ev, publish);
    expect(events).toHaveLength(1);
    expect((events[0] as { text: string }).text).toBe(
      `Match ${id}, Dead Air 2 (l4d_vs_airport02_offices): l4dscores sent team B out as survivors first, but pug-match's totals (A 616 to B 378) say team A should have gone first. The game followed l4dscores. The site records pug-match's numbers; check the demo and whether someone used !setscores.`,
    );
  });

  it('a line for an aborted match is ignored', () => {
    db.prepare("UPDATE matches SET state = 'aborted' WHERE id = ?").run(id);
    check('SCORE_CHECK map=l4d_vs_airport01_greenhouse pug=616,378 l4dscores=1,2 engine=1,2 engine_map=pug carry=0,0 first=a');
    expect(events).toEqual([]);
  });
});
