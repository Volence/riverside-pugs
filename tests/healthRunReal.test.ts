import { describe, it, expect, beforeEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb, type DB } from '../src/db.js';
import { parseLogDatagram } from '../src/logParse.js';
import { parseDump } from '../src/dumpParse.js';
import { isStockScored, healthRunScored, stockScored } from '../src/matchKinds.js';
import {
  checkScores, recordScoreNote, recordScoringSeen, scoringSeenFinding, type ScoreCheckInput, type Team,
} from '../src/scoreCheck.js';
import {
  HEALTH_RUN_SETTING, healthRunRealMode, pugVersionOf, pushScoreMode, scoreModeLine,
  scoringRuleForNewQueuePug, setHealthRunRealMode, versionAtLeast,
} from '../src/healthRunMode.js';
import { setSetting } from '../src/settings.js';
import { resumeLines, type RestoreSnapshot } from '../src/bookings/restore.js';
import { CLEAR_LINES } from '../src/bookings/runner.js';
import { trainingHalves, matchWinLine } from '../src/winProb.js';
import { defs as outcomeDefs } from '../src/metrics/defs/outcomes.js';
import { recordMapResult } from '../src/liveView.js';
import type { AdminEvent } from '../src/adminFeed.js';

const T = '0123456789abcdef0123456789abcdef';
const parse = (s: string) => parseLogDatagram(Buffer.from(`PUG ${T} ${s}`));

describe('wire lines (pug-match 0.3.53)', () => {
  it('MATCH_END: old line unchanged, scoring= read when present, junk dropped', () => {
    expect(parse('MATCH_END a=812 b=1044 winner=b')).toEqual({ kind: 'match_end', token: T, a: 812, b: 1044, winner: 'b' });
    expect(parse('MATCH_END a=812 b=1044 winner=b scoring=hr2')).toEqual({ kind: 'match_end', token: T, a: 812, b: 1044, winner: 'b', scoring: 'hr2' });
    expect(parse('MATCH_END a=812 b=1044 winner=b forfeit=a scoring=mixed')).toMatchObject({ scoring: 'mixed' });
    expect(parse('MATCH_END a=812 b=1044 winner=b scoring=std')).toMatchObject({ scoring: 'std' });
    const junk = parse('MATCH_END a=812 b=1044 winner=b scoring=banana');
    expect(junk).toEqual({ kind: 'match_end', token: T, a: 812, b: 1044, winner: 'b' });
  });

  it('dump END: scoring= read, absent is null, the result untouched', () => {
    const base = ['DUMP match=42', 'MAP map=m1 a=245 b=310', 'END winner=b a=245 b=310'];
    expect(parseDump(base.join('\n'))!.scoring).toBeNull();
    const d = parseDump([...base.slice(0, 2), 'END winner=b a=245 b=310 scoring=hr2'].join('\n'))!;
    expect(d).toMatchObject({ winner: 'b', totalA: 245, totalB: 310, scoring: 'hr2' });
    expect(parseDump([...base.slice(0, 2), 'END winner=b a=245 b=310 scoring=what'].join('\n'))!.scoring).toBeNull();
  });

  it('ROUND_PARTS: stock= on rule=hr2, absent on std, a bad one costs only the field', () => {
    const line = 'ROUND_PARTS map=m1 half=1 score=1081 comp=100 dist=400 hb=50 mult=4 mapmult=1.000000 mapbits=1065353216';
    expect(parse(`${line} rule=std`)).not.toHaveProperty('stock');
    expect(parse(`${line} rule=hr2 stock=560`)).toMatchObject({ kind: 'round_parts', rule: 'hr2', stock: 560, score: 1081 });
    const bad = parse(`${line} rule=hr2 stock=x`);
    expect(bad).toMatchObject({ kind: 'round_parts', rule: 'hr2' });
    expect(bad).not.toHaveProperty('stock');
  });

  it('SCORE_NOTE parses both kinds and refuses a malformed one', () => {
    expect(parse('SCORE_NOTE kind=board_lost map=m1 half=2 engine=700 hr2=1081')).toEqual({
      kind: 'score_note', token: T, note: 'board_lost', map: 'm1', half: 2, engine: 700, hr2: 1081,
    });
    expect(parse('SCORE_NOTE kind=hr2_missing map=m1 half=1 engine=560')).toMatchObject({ note: 'hr2_missing', hr2: null, engine: 560 });
    expect(parse('SCORE_NOTE kind=board_lost half=1')).toBeNull();
    expect(parse('SCORE_NOTE kind=Bad! map=m1 half=1')).toBeNull();
  });

  it('LIVEHUD sc=hr2: becomes healthRun, scores null', () => {
    const ev = parse('LIVEHUD prog=62 tank=74 witch=31 p=76561198030413993:62:3:212 sc=hr2:581,0,0,581,1081,1200');
    expect(ev).toMatchObject({
      kind: 'live_hud',
      line: { scores: null, healthRun: { walk: 581, tank: 0, door: 0, banked: 581, ifFinish: 1081, toBeat: 1200 } },
    });
  });

  it('the plugin formats every line the parser reads', () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const inc = readFileSync(join(here, '../plugin/pug-realscore.inc'), 'utf8');
    const sp = readFileSync(join(here, '../plugin/pug-match.sp'), 'utf8');
    expect(inc).toContain('"SCORE_NOTE kind=board_lost map=%s half=%d engine=%d hr2=%d"');
    expect(inc).toContain('"SCORE_NOTE kind=hr2_missing map=%s half=%d engine=%d"');
    expect(inc).toContain('" sc=hr2:%d,%d,%d,%d,%d,%d"');
    for (const w of ['std', 'hr2', 'mixed']) expect(inc).toContain(`" scoring=${w}"`);
    expect(sp).toContain('"MATCH_END a=%d b=%d winner=%s%s%s%s"');
    expect(sp).toMatch(/CreateConVar\("sm_pug_version", PLUGIN_VERSION/);
    // Read over rcon, kept out of the public server rules.
    expect(sp).toMatch(/CreateConVar\("sm_pug_version", PLUGIN_VERSION, "[^"]*",\s*FCVAR_DONTRECORD\)/);
    // hr2_missing is not sent for a half that never went live with a 0 score.
    expect(inc).toMatch(/if \(engine == 0 && !g_bRealHalfLive\) return engine;\s*EmitPug\("SCORE_NOTE kind=hr2_missing/);
    // !gg / abandon: the match counts as health-run if any map ran it or the cvar reads 1,
    // and every remaining half (the current map's too) counts max(stock, health-run).
    expect(inc).toMatch(/g_iRealModesSeen & 2/);
    expect(inc).toMatch(/FindConVar\("l4d_score_mode"\)/);
    const gg = readFileSync(join(here, '../plugin/pug-gg.inc'), 'utf8');
    expect(gg).toMatch(/bool healthRun = RealScore_MatchMayBeHealthRun\(\);/);
    expect(gg).toMatch(/float hr = float\(RealScore_CurrentMapHalfCeiling\(\)\);\s*total \+= \(healthRun && hr > stockMax\) \? hr : stockMax;/);
    expect(gg).toMatch(/float hrLater = float\(RealScore_LaterMapHalfCeiling\(\)\);/);
    expect(gg).toMatch(/total \+= \(healthRun && hrLater > stockMax\) \? hrLater : stockMax;/);
    // 0.3.54: later maps take the settings' ceiling when larger, never below 1900.
    expect(inc).toMatch(/return c > REAL_HR2_HALF_MAX \? c : REAL_HR2_HALF_MAX;/);
    expect(gg).toContain('1100 + 1900 = 3000 is reachable');
    expect(sp).toMatch(/#define PLUGIN_VERSION "0\.3\.54"/);
  });
});

describe('stockScored', () => {
  let db: DB;
  beforeEach(() => { db = openDb(':memory:'); });
  const add = (rule: string, seen: string | null) => Number(db.prepare(
    "INSERT INTO matches (season_id, state, campaign, scoring_rule, scoring_seen) VALUES (1, 'completed', 'x', ?, ?)",
  ).run(rule, seen).lastInsertRowid);

  it('a new match defaults to std with nothing seen', () => {
    const id = Number(db.prepare("INSERT INTO matches (season_id, state, campaign) VALUES (1, 'completed', 'x')").run().lastInsertRowid);
    expect(db.prepare('SELECT scoring_rule, scoring_seen FROM matches WHERE id = ?').get(id)).toEqual({ scoring_rule: 'std', scoring_seen: null });
  });

  it('a match whose report disagrees is on neither scale', () => {
    const ids = { std: add('std', null), stdSeen: add('std', 'std'), hr2: add('hr2', 'hr2'), hr2Unseen: add('hr2', null), lie: add('std', 'hr2'), mixed: add('hr2', 'mixed') };
    const on = (sql: string) => (db.prepare(`SELECT id FROM matches m WHERE ${sql} ORDER BY id`).all() as { id: number }[]).map((r) => r.id);
    expect(on(stockScored('m'))).toEqual([ids.std, ids.stdSeen]);
    expect(on(healthRunScored('m'))).toEqual([ids.hr2, ids.hr2Unseen]);
    expect(isStockScored({ scoring_rule: 'std', scoring_seen: null })).toBe(true);
    expect(isStockScored({ scoring_rule: 'std', scoring_seen: 'mixed' })).toBe(false);
    expect(isStockScored({})).toBe(true);
  });
});

describe('alerts', () => {
  let db: DB;
  let events: AdminEvent[];
  const publish = (e: AdminEvent) => { events.push(e); };
  beforeEach(() => { db = openDb(':memory:'); events = []; });

  it('scoring_seen: stored, silent when it agrees, one alert when it does not', () => {
    const ok = Number(db.prepare("INSERT INTO matches (season_id, state, campaign, scoring_rule) VALUES (1, 'live', 'x', 'hr2')").run().lastInsertRowid);
    recordScoringSeen(db, ok, 'hr2', publish);
    expect(events).toEqual([]);
    const bad = Number(db.prepare("INSERT INTO matches (season_id, state, campaign) VALUES (1, 'live', 'x')").run().lastInsertRowid);
    recordScoringSeen(db, bad, 'hr2', publish);
    recordScoringSeen(db, bad, 'hr2', publish);
    expect(events).toHaveLength(1);
    expect((events[0] as { text: string }).text).toContain('set up for the stock scoring, but the server reports it was scored with health-run scoring');
    expect((db.prepare('SELECT scoring_seen FROM matches WHERE id = ?').get(bad) as { scoring_seen: string }).scoring_seen).toBe('hr2');
    // Nothing reported (a dump without the field): stored as NULL, overwriting, nothing raised.
    recordScoringSeen(db, ok, null, publish);
    expect(events).toHaveLength(1);
    expect(db.prepare('SELECT scoring_seen FROM matches WHERE id = ?').get(ok)).toEqual({ scoring_seen: null });
    expect(scoringSeenFinding(1, 'hr2', 'mixed')!.text).toContain('some maps with health-run scoring and some with the stock scoring');
    for (const f of [scoringSeenFinding(1, 'std', 'hr2')!, scoringSeenFinding(1, 'hr2', 'mixed')!]) expect(f.text).not.toMatch(/\u2014|\u2013/);
  });

  it('scoring_seen comes only from the verified dump, never the UDP MATCH_END', () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const server = readFileSync(join(here, '../src/server.ts'), 'utf8');
    expect(server).not.toMatch(/recordScoringSeen/);
    expect(readFileSync(join(here, '../src/matchResult.ts'), 'utf8')).toMatch(/recordScoringSeen\(db, matchId, rawDump\.scoring\)/);
  });

  it('SCORE_NOTE board_lost raises once per map and half', () => {
    const id = Number(db.prepare("INSERT INTO matches (season_id, state, campaign, token, scoring_rule) VALUES (1, 'live', 'dead_air', ?, 'hr2')").run(T).lastInsertRowid);
    recordMapResult(db, T, 'l4d_vs_airport01_greenhouse', 1081, 900);
    const ev = parse('SCORE_NOTE kind=board_lost map=l4d_vs_airport01_greenhouse half=2 engine=700 hr2=1081');
    if (!ev || ev.kind !== 'score_note') throw new Error('not a score_note');
    recordScoreNote(db, ev, publish);
    recordScoreNote(db, ev, publish);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ kind: 'problem', matchId: id });
    expect((events[0] as { text: string }).text).toContain('the engine had 700, the health-run total was 1081, and pug-match recorded the health-run total');
  });

  it('SCORE_NOTE hr2_missing with engine 0 (a half that never went live) raises nothing', () => {
    db.prepare("INSERT INTO matches (season_id, state, campaign, token, scoring_rule) VALUES (1, 'live', 'dead_air', ?, 'hr2')").run(T);
    recordMapResult(db, T, 'l4d_vs_airport01_greenhouse', 0, 0);
    const zero = parse('SCORE_NOTE kind=hr2_missing map=l4d_vs_airport01_greenhouse half=1 engine=0');
    if (!zero || zero.kind !== 'score_note') throw new Error('not a score_note');
    expect(recordScoreNote(db, zero, publish)).toEqual([]);
    expect(events).toEqual([]);
    const real = parse('SCORE_NOTE kind=hr2_missing map=l4d_vs_airport01_greenhouse half=1 engine=560');
    if (!real || real.kind !== 'score_note') throw new Error('not a score_note');
    expect(recordScoreNote(db, real, publish)).toHaveLength(1);
  });

  it('score_healthrun: a rule=hr2 half must equal its ALT walk + tank + door', () => {
    const A = ['76561198000000001', '76561198000000002', '76561198000000003', '76561198000000004'];
    const B = ['76561198000000005', '76561198000000006', '76561198000000007', '76561198000000008'];
    const roster = new Map<string, Team>([...A.map((s) => [s, 'a'] as const), ...B.map((s) => [s, 'b'] as const)]);
    const part = (half: number, score: number, rule: string) => ({ ordinal: 0, half, map: 'm1', score, comp: 0, dist: 0, hb: 0, mult: 4, mapBits: null, rule });
    const inp = (healthRun: { ordinal: number; half: number; total: number }[]): ScoreCheckInput => ({
      matchId: 7, roster,
      rounds: [{ ordinal: 0, half: 1, survTeam: 'a', score: 1081, reliable: true, ended: true }, { ordinal: 0, half: 2, survTeam: 'b', score: 900, reliable: true, ended: true }],
      flows: [{ ordinal: 0, half: 1, steamids: A }, { ordinal: 0, half: 2, steamids: B }],
      infected: [{ ordinal: 0, half: 1, steamids: B }, { ordinal: 0, half: 2, steamids: A }],
      mapResults: [{ ordinal: 0, map: 'm1', a: 1081, b: 900 }],
      parts: [part(1, 1081, 'hr2'), part(2, 900, 'hr2')],
      healthRun, final: false, label: () => 'Dead Air 1',
    });
    const hr = checkScores(inp([{ ordinal: 0, half: 1, total: 1081 }, { ordinal: 0, half: 2, total: 905 }])).filter((f) => f.kind === 'score_healthrun');
    expect(hr).toHaveLength(1);
    expect(hr[0]).toMatchObject({ ordinal: 0, half: 2 });
    expect(hr[0].text).toContain('The server recorded 900, but the half\'s walking, tank and saferoom points add up to 905.');
    // No ALT yet: nothing to say. And hr2 halves never reach the stock formula check.
    expect(checkScores(inp([])).filter((f) => f.kind === 'score_healthrun' || f.kind === 'score_formula')).toEqual([]);
  });
});

describe('the setting and what the orchestrator sends', () => {
  let db: DB;
  let events: AdminEvent[];
  const publish = (e: AdminEvent) => { events.push(e); };
  beforeEach(() => { db = openDb(':memory:'); events = []; });

  it('off unless set to all_pugs exactly', () => {
    expect(healthRunRealMode(db)).toBe('off');
    expect(scoringRuleForNewQueuePug(db)).toBe('std');
    setSetting(db, HEALTH_RUN_SETTING, 'All_Pugs');
    expect(healthRunRealMode(db)).toBe('off');
    setHealthRunRealMode(db, 'all_pugs');
    expect(scoringRuleForNewQueuePug(db)).toBe('hr2');
  });

  it('versions', () => {
    expect(pugVersionOf('"sm_pug_version" = "0.3.53" ( def. "0.3.53" )\n - pug-match version')).toBe('0.3.53');
    expect(pugVersionOf('Unknown command "sm_pug_version"')).toBeNull();
    expect(versionAtLeast('0.3.53', '0.3.53')).toBe(true);
    expect(versionAtLeast('0.3.100', '0.3.53')).toBe(true);
    expect(versionAtLeast('0.3.9', '0.3.53')).toBe(false);
    expect(versionAtLeast('0.4', '0.3.53')).toBe(true);
    expect(scoreModeLine('std')).toBe('l4d_score_mode 0');
    expect(scoreModeLine('hr2')).toBe('l4d_score_mode 1');
  });

  /** exec answers from `answers` (a value of 'TIMEOUT' rejects as a timeout);
   *  send is logged as 'send <cmd>'. */
  const rconWith = (answers: Record<string, string>) => {
    const sent: string[] = [];
    const timeouts: (number | undefined)[] = [];
    return {
      sent, timeouts,
      exec: async (cmd: string, ms?: number) => {
        sent.push(cmd); timeouts.push(ms);
        const a = answers[cmd.split(' ')[0]!] ?? '';
        if (a === 'TIMEOUT') throw new Error(`rcon exec timeout: ${cmd}`);
        return a;
      },
      send: async (cmd: string) => { sent.push(`send ${cmd}`); },
    };
  };
  const match = (rule: string) => Number(db.prepare("INSERT INTO matches (season_id, state, campaign, scoring_rule) VALUES (1, 'configuring', 'x', ?)").run(rule).lastInsertRowid);
  const ruleOf = (id: number) => (db.prepare('SELECT scoring_rule FROM matches WHERE id = ?').get(id) as { scoring_rule: string }).scoring_rule;

  it('a stock match: one fire-and-forget l4d_score_mode 0, no probe, nothing waited on', async () => {
    const id = match('std');
    const rcon = rconWith({});
    expect(await pushScoreMode(db, rcon, id, publish)).toBe('std');
    expect(rcon.sent).toEqual(['send l4d_score_mode 0']);
    expect(events).toEqual([]);
  });

  it('a health-run match on a ready server sends 1', async () => {
    const id = match('hr2');
    const rcon = rconWith({ sm_pug_version: '"sm_pug_version" = "0.3.53" ( def. "0.3.53" )' });
    expect(await pushScoreMode(db, rcon, id, publish)).toBe('hr2');
    expect(rcon.sent).toEqual(['sm_pug_version', 'l4d_score_mode 1']);
    expect(rcon.timeouts).toEqual([3000, 3000]);
    expect(ruleOf(id)).toBe('hr2');
  });

  it('an older pug-match is never sent 1: the match becomes std and staff are told', async () => {
    const id = match('hr2');
    const rcon = rconWith({ sm_pug_version: 'Unknown command "sm_pug_version"' });
    expect(await pushScoreMode(db, rcon, id, publish)).toBe('std');
    expect(rcon.sent).toEqual(['sm_pug_version', 'send l4d_score_mode 0']);
    expect(ruleOf(id)).toBe('std');
    expect(events).toHaveLength(1);
    expect((events[0] as { text: string }).text).toContain('so it is played and scored with the stock scoring');
  });

  it('an l4dscores without the cvar: the match becomes std', async () => {
    const id = match('hr2');
    const rcon = rconWith({ sm_pug_version: '"sm_pug_version" = "0.3.53"', l4d_score_mode: 'Unknown command "l4d_score_mode"' });
    expect(await pushScoreMode(db, rcon, id, publish)).toBe('std');
    expect(ruleOf(id)).toBe('std');
    expect(rcon.sent.at(-1)).toBe('send l4d_score_mode 0');
  });

  it('a probe that times out moves the match to std with an alert and never throws', async () => {
    for (const answers of [{ sm_pug_version: 'TIMEOUT' } as Record<string, string>, { sm_pug_version: '"sm_pug_version" = "0.3.53"', l4d_score_mode: 'TIMEOUT' }]) {
      events.length = 0;
      const id = match('hr2');
      const rcon = rconWith(answers);
      await expect(pushScoreMode(db, rcon, id, publish)).resolves.toBe('std');
      expect(ruleOf(id)).toBe('std');
      expect(rcon.sent.at(-1)).toBe('send l4d_score_mode 0');
      expect((events[0] as { text: string }).text).toMatch(/did not answer/);
    }
  });

  it('a send that fails is logged, never thrown', async () => {
    const id = match('std');
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const rcon = { ...rconWith({}), send: async () => { throw new Error('rcon not connected'); } };
    await expect(pushScoreMode(db, rcon, id, publish)).resolves.toBe('std');
    expect(err).toHaveBeenCalled();
    err.mockRestore();
  });

  it('crash restore re-sends the mode; CLEAR_LINES resets it', () => {
    const snap: RestoreSnapshot = {
      matchId: 9, token: 'abc123', campaign: 'x', firstMap: 'm1', maps: [], map: 'm1', firstSurv: 'a', carry: null,
      roster: [], nextSeq: 1, stopMap: null,
    };
    const lines = resumeLines(snap);
    expect(lines.slice(-2)).toEqual(['l4d_score_mode 0', 'sm_pug_resume_commit']);
    expect(resumeLines({ ...snap, scoringRule: 'hr2' }).slice(-2)).toEqual(['l4d_score_mode 1', 'sm_pug_resume_commit']);
    expect(CLEAR_LINES).toContain('l4d_score_mode 0');
  });
});

describe('stats keep to the stock scale', () => {
  let db: DB;
  beforeEach(() => { db = openDb(':memory:'); });
  function seed(rule: string, seen: string | null): number {
    const id = Number(db.prepare(
      "INSERT INTO matches (season_id, state, campaign, winner, team_a_score, team_b_score, scoring_rule, scoring_seen) VALUES (1, 'completed', 'no_mercy', 'a', 1000, 900, ?, ?)",
    ).run(rule, seen).lastInsertRowid);
    db.prepare('INSERT INTO match_maps (match_id, ordinal, map, team_a_score, team_b_score) VALUES (?, 0, ?, 1000, 900)').run(id, 'm1');
    const ins = db.prepare("INSERT INTO match_rounds (match_id, ordinal, half, surv_team, score, survivors_alive, ended_at) VALUES (?, 0, ?, ?, ?, 4, datetime('now'))");
    ins.run(id, 1, 'a', 1000);
    ins.run(id, 2, 'b', 900);
    return id;
  }

  it('win chance trains on stock matches only and draws no line for a health-run match', () => {
    const std = seed('std', 'std');
    const hr2 = seed('hr2', 'hr2');
    seed('std', 'mixed');
    expect(trainingHalves(db)).toHaveLength(2);
    expect(matchWinLine(db, std)).not.toBeNull();
    expect(matchWinLine(db, hr2)).toBeNull();
  });

  it('round.score skips a round off the stock scale; saferoom keeps it', () => {
    const def = (id: string) => outcomeDefs.find((d) => d.id === id)!;
    const ctx = { reliable: true, ended: true, score: 900, survivorsAlive: 4 } as Parameters<ReturnType<typeof def>['compute']>[0];
    expect(def('round.score').compute(ctx)).not.toBeNull();
    expect(def('round.score').compute({ ...ctx, stockScale: false })).toBeNull();
    expect(def('round.saferoom').compute({ ...ctx, stockScale: false })).not.toBeNull();
  });
});
