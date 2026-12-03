import { describe, it, expect } from 'vitest';
import { parseLogDatagram } from '../src/logParse.js';

const TOKEN = '0123456789abcdef0123456789abcdef';

function framed(body: string): Buffer {
  const head = Buffer.from([0xff, 0xff, 0xff, 0xff, 0x52]);
  const text = Buffer.from(`L 07/30/2026 - 14:23:01: ${body}\n`, 'utf8');
  return Buffer.concat([head, text]);
}

describe('parseLogDatagram', () => {
  it('parses MATCH_START', () => {
    const ev = parseLogDatagram(framed(`PUG ${TOKEN} MATCH_START map=l4d_hospital01_apartment`));
    expect(ev).toEqual({ kind: 'match_start', token: TOKEN, map: 'l4d_hospital01_apartment' });
  });

  it('parses MAP_RESULT with numeric scores', () => {
    const ev = parseLogDatagram(framed(`PUG ${TOKEN} MAP_RESULT map=l4d_garage b=310 a=245`));
    expect(ev).toEqual({ kind: 'map_result', token: TOKEN, map: 'l4d_garage', a: 245, b: 310 });
  });

  it('parses HEARTBEAT', () => {
    const ev = parseLogDatagram(framed(`PUG ${TOKEN} HEARTBEAT`));
    expect(ev).toEqual({ kind: 'heartbeat', token: TOKEN });
  });

  // The plugin's one-second phase tracker: what the game is doing between
  // frames, so the live page can say "paused" or "readying up" instead of
  // sitting on a frozen frame. team is the plugin's 1/2 for pug a/b, 0 for a
  // pause nobody is charged for (a disconnect pause, an admin).
  it('parses PHASE with the pause fields', () => {
    const ev = parseLogDatagram(framed(`PUG ${TOKEN} PHASE state=paused team=2 limit=120 leave=0`));
    expect(ev).toEqual({
      kind: 'phase', token: TOKEN,
      phase: { state: 'paused', team: 'b', limit: 120, leave: false, unready: [] },
    });
  });

  it('parses who called a pause, and drops a caller that is not a SteamID64', () => {
    const ev = parseLogDatagram(framed(`PUG ${TOKEN} PHASE state=paused team=1 limit=120 leave=0 by=76561198000000042`));
    expect(ev).toMatchObject({ kind: 'phase', phase: { state: 'paused', team: 'a', by: '76561198000000042' } });
    const bad = parseLogDatagram(framed(`PUG ${TOKEN} PHASE state=paused team=1 limit=120 leave=0 by=BOT`));
    expect(bad && bad.kind === 'phase' ? bad.phase.by : 'x').toBeUndefined();
  });

  it('parses a PHASE with no team or limit as an unattributed, uncapped state', () => {
    const ev = parseLogDatagram(framed(`PUG ${TOKEN} PHASE state=readyup`));
    expect(ev).toEqual({
      kind: 'phase', token: TOKEN,
      phase: { state: 'readyup', team: null, limit: 0, leave: false, unready: [] },
    });
  });

  // Who has not readied yet, so the page can say who everyone is waiting on
  // and the ready-up ledger can charge the seconds to the right players.
  it('parses the not-ready roster on a ready-up PHASE', () => {
    const ev = parseLogDatagram(framed(`PUG ${TOKEN} PHASE state=readyup unready=76561198000000001,76561198000000004`));
    expect(ev).toEqual({
      kind: 'phase', token: TOKEN,
      phase: { state: 'readyup', team: null, limit: 0, leave: false, unready: ['76561198000000001', '76561198000000004'] },
    });
  });

  it('drops malformed ids from the not-ready roster rather than the whole line', () => {
    const ev = parseLogDatagram(framed(`PUG ${TOKEN} PHASE state=readyup unready=76561198000000001,bogus,`));
    expect(ev).toMatchObject({ phase: { unready: ['76561198000000001'] } });
  });

  it('drops a PHASE whose state it does not know rather than storing a word it cannot render', () => {
    expect(parseLogDatagram(framed(`PUG ${TOKEN} PHASE state=teleporting`))).toBeNull();
  });

  // The heartbeat carries the phase too, so a lost PHASE datagram is corrected
  // within thirty seconds. A heartbeat from an older plugin has no phase and
  // parses exactly as before.
  it('parses the phase riding on a HEARTBEAT', () => {
    const ev = parseLogDatagram(framed(`PUG ${TOKEN} HEARTBEAT phase=paused team=0 limit=0 leave=1`));
    expect(ev).toEqual({
      kind: 'heartbeat', token: TOKEN,
      phase: { state: 'paused', team: null, limit: 0, leave: true, unready: [] },
    });
  });

  it('parses PLAYER connect/disconnect', () => {
    const ev = parseLogDatagram(framed(`PUG ${TOKEN} PLAYER steamid=76561198000000001 event=disconnect`));
    expect(ev).toEqual({ kind: 'player', token: TOKEN, steamid: '76561198000000001', event: 'disconnect' });
  });

  it('parses MATCH_END', () => {
    const ev = parseLogDatagram(framed(`PUG ${TOKEN} MATCH_END a=812 b=1044 winner=b`));
    expect(ev).toEqual({ kind: 'match_end', token: TOKEN, a: 812, b: 1044, winner: 'b' });
  });

  it('parses an unframed body (raw text without engine header)', () => {
    const ev = parseLogDatagram(Buffer.from(`PUG ${TOKEN} HEARTBEAT`, 'utf8'));
    expect(ev).toEqual({ kind: 'heartbeat', token: TOKEN });
  });

  it('returns null for a non-PUG log line', () => {
    expect(parseLogDatagram(framed('"Alice<2><STEAM_1:0:1><Survivor>" say "hi"'))).toBeNull();
  });

  it('returns null for a bad token', () => {
    expect(parseLogDatagram(framed('PUG not-a-token HEARTBEAT'))).toBeNull();
  });

  it('returns null for an unknown verb', () => {
    expect(parseLogDatagram(framed(`PUG ${TOKEN} FROBNICATE x=1`))).toBeNull();
  });

  it('returns null for a MATCH_END with a bad winner', () => {
    expect(parseLogDatagram(framed(`PUG ${TOKEN} MATCH_END a=1 b=2 winner=x`))).toBeNull();
  });

  it('parses PROBLEM with a code', () => {
    const ev = parseLogDatagram(framed(`PUG ${TOKEN} PROBLEM code=unpause_timeout`));
    expect(ev).toEqual({ kind: 'problem', token: TOKEN, code: 'unpause_timeout' });
  });

  it('rejects PROBLEM without a well-formed code', () => {
    expect(parseLogDatagram(framed(`PUG ${TOKEN} PROBLEM`))).toBeNull();
    expect(parseLogDatagram(framed(`PUG ${TOKEN} PROBLEM code=Bad Code`))).toBeNull();
  });

  /* Byte-for-byte framing captured from the live L4D1 box on 2026-08-29 via
   * `logaddress_add` + a UDP sink:
   *   b'\xff\xff\xff\xffRL 08/29/2026 - 15:29:00: PUG <token> HEARTBEAT\n\x00'
   * The synthetic `framed()` above matched reality except for the trailing NUL
   * terminator, which these cases pin explicitly. */
  const liveFramed = (body: string): Buffer =>
    Buffer.concat([
      Buffer.from([0xff, 0xff, 0xff, 0xff, 0x52]),
      Buffer.from(`L 08/29/2026 - 15:29:00: ${body}\n`, 'utf8'),
      Buffer.from([0x00]),
    ]);

  it('parses a heartbeat in the exact live wire framing (trailing NUL)', () => {
    expect(parseLogDatagram(liveFramed(`PUG ${TOKEN} HEARTBEAT`)))
      .toEqual({ kind: 'heartbeat', token: TOKEN });
  });

  it('parses every verb in the live framing', () => {
    expect(parseLogDatagram(liveFramed(`PUG ${TOKEN} MATCH_START map=l4d_hospital01_apartment`)))
      .toEqual({ kind: 'match_start', token: TOKEN, map: 'l4d_hospital01_apartment' });
    expect(parseLogDatagram(liveFramed(`PUG ${TOKEN} MAP_RESULT map=l4d_hospital01_apartment a=412 b=380`)))
      .toEqual({ kind: 'map_result', token: TOKEN, map: 'l4d_hospital01_apartment', a: 412, b: 380 });
    expect(parseLogDatagram(liveFramed(`PUG ${TOKEN} PLAYER steamid=76561198000000001 event=connect`)))
      .toEqual({ kind: 'player', token: TOKEN, steamid: '76561198000000001', event: 'connect' });
    expect(parseLogDatagram(liveFramed(`PUG ${TOKEN} MATCH_END a=412 b=380 winner=a`)))
      .toEqual({ kind: 'match_end', token: TOKEN, a: 412, b: 380, winner: 'a' });
  });

  it('ignores the engine\'s own rcon echo lines', () => {
    // Real capture: the server echoes every rcon command back over the same
    // stream, including our own sm_pug_* commands. Those must not parse as events.
    expect(parseLogDatagram(liveFramed(
      `rcon from "45.32.199.85:46706": command "sm_pug_roster "76561198000000001:a""`,
    ))).toBeNull();
  });
});

describe('parseLogDatagram: self-started match lines', () => {
  it('parses MATCH_CREATE', () => {
    const ev = parseLogDatagram(framed(`PUG ${TOKEN} MATCH_CREATE map=l4d_vs_hospital01_apartment players=8`));
    expect(ev).toEqual({
      kind: 'match_create',
      token: TOKEN,
      map: 'l4d_vs_hospital01_apartment',
      players: 8,
    });
  });

  it('parses MATCH_ROSTER', () => {
    const ev = parseLogDatagram(framed(`PUG ${TOKEN} MATCH_ROSTER steamid=76561198030413993 team=a name=volence`));
    expect(ev).toEqual({
      kind: 'match_roster',
      token: TOKEN,
      steamid: '76561198030413993',
      team: 'a',
      name: 'volence',
      joinedMap: 0,
    });
  });

  it('reads joined_map on a MATCH_ROSTER line, before the name', () => {
    const ev = parseLogDatagram(framed(`PUG ${TOKEN} MATCH_ROSTER steamid=76561198005192652 team=b joined_map=2 name=mayhem`));
    expect(ev).toMatchObject({ kind: 'match_roster', team: 'b', name: 'mayhem', joinedMap: 2 });
  });

  // name= is emitted last precisely so that spaces are safe. If this ever
  // regresses, names get silently truncated at the first space.
  it('keeps everything after name= including spaces', () => {
    const ev = parseLogDatagram(
      framed(`PUG ${TOKEN} MATCH_ROSTER steamid=76561198030413993 team=b name=Big Bill  Overbeck`),
    );
    expect(ev).toMatchObject({ kind: 'match_roster', name: 'Big Bill  Overbeck' });
  });

  it('does not let an = inside a name break parsing', () => {
    const ev = parseLogDatagram(
      framed(`PUG ${TOKEN} MATCH_ROSTER steamid=76561198030413993 team=a name=x=y z`),
    );
    expect(ev).toMatchObject({ kind: 'match_roster', name: 'x=y z', team: 'a' });
  });

  // name= is the player's own text. Everything structured is read from the
  // part of the line before it, so nothing in a name can stand in for a field.
  describe('a name cannot forge a roster field', () => {
    const REAL = '76561198030413993';
    const VICTIM = '76561198000000009';
    const roster = (name: string, head = `steamid=${REAL} team=a joined_map=0`) =>
      parseLogDatagram(framed(`PUG ${TOKEN} MATCH_ROSTER ${head} name=${name}`));

    it('not the steamid', () => {
      const name = `x steamid=${VICTIM}`;
      expect(roster(name)).toEqual({
        kind: 'match_roster', token: TOKEN, steamid: REAL, team: 'a', name, joinedMap: 0,
      });
    });

    it('not the team', () => {
      expect(roster('x team=b')).toMatchObject({ steamid: REAL, team: 'a', name: 'x team=b' });
    });

    it('not joined_map', () => {
      expect(roster('x joined_map=9')).toMatchObject({ steamid: REAL, joinedMap: 0, name: 'x joined_map=9' });
    });

    it('not all three at once', () => {
      const name = `x steamid=${VICTIM} team=b joined_map=9`;
      expect(roster(name)).toEqual({
        kind: 'match_roster', token: TOKEN, steamid: REAL, team: 'a', name, joinedMap: 0,
      });
    });

    it('not a field the real line left out', () => {
      // An older plugin sends no joined_map; the name must not supply one.
      expect(roster('x joined_map=9', `steamid=${REAL} team=a`)).toMatchObject({ joinedMap: 0 });
      // And a line with no real steamid is malformed, whatever the name says.
      expect(roster(`x steamid=${VICTIM}`, 'team=a')).toBeNull();
    });

    it('not with a second name= either', () => {
      const name = `x name=y steamid=${VICTIM}`;
      expect(roster(name)).toMatchObject({ steamid: REAL, name });
    });
  });

  it('rejects MATCH_ROSTER with a bad team letter', () => {
    expect(
      parseLogDatagram(framed(`PUG ${TOKEN} MATCH_ROSTER steamid=76561198030413993 team=c name=x`)),
    ).toBeNull();
  });

  it('rejects MATCH_ROSTER with a malformed steamid', () => {
    expect(
      parseLogDatagram(framed(`PUG ${TOKEN} MATCH_ROSTER steamid=123 team=a name=x`)),
    ).toBeNull();
  });

  it('rejects MATCH_ROSTER with an empty name', () => {
    expect(
      parseLogDatagram(framed(`PUG ${TOKEN} MATCH_ROSTER steamid=76561198030413993 team=a name=`)),
    ).toBeNull();
  });

  it('parses MATCH_CREATE_END', () => {
    const ev = parseLogDatagram(framed(`PUG ${TOKEN} MATCH_CREATE_END players=8`));
    expect(ev).toEqual({ kind: 'match_create_end', token: TOKEN, players: 8 });
  });

  it('rejects MATCH_CREATE without a map', () => {
    expect(parseLogDatagram(framed(`PUG ${TOKEN} MATCH_CREATE players=8`))).toBeNull();
  });
});

describe('parseLogDatagram: LIVEHUD', () => {
  it('parses progress, boss % and the per-player list', () => {
    const ev = parseLogDatagram(framed(
      `PUG ${TOKEN} LIVEHUD prog=62 tank=74 witch=-2 p=76561198030413993:62:11:212,76561198030413994:-1:0:157`,
    ));
    expect(ev).toEqual({
      kind: 'live_hud', token: TOKEN,
      line: {
        prog: 62, tank: 74, witch: -2,
        players: [
          { steamid: '76561198030413993', flow: 62, items: 11, dmg: 212 },
          { steamid: '76561198030413994', flow: -1, items: 0, dmg: 157 },
        ],
        scores: null,
      },
    });
  });

  it('parses the !health numbers (sc=, pug-match 0.3.43) and keeps the gap only in round 2', () => {
    const r2 = parseLogDatagram(framed(`PUG ${TOKEN} LIVEHUD prog=62 tank=74 witch=31 p= sc=2:58:131:4:125:47:50:73:1155:-40`));
    expect(r2).toMatchObject({ line: { scores: { round: 2, distance: 58, bonus: 131, alive: 4, mult: 1.25, hbPct: 47, pillsPct: 50, wiped: 73, made: 1155, gap: -40 } } });
    const r1 = parseLogDatagram(framed(`PUG ${TOKEN} LIVEHUD prog=62 tank=74 witch=31 p= sc=1:58:131:4:125:47:50:73:1155:0`));
    expect(r1).toMatchObject({ line: { scores: { round: 1, gap: null } } });
    // A malformed sc drops the numbers, never the line.
    const bad = parseLogDatagram(framed(`PUG ${TOKEN} LIVEHUD prog=62 tank=74 witch=31 p= sc=3:x`));
    expect(bad).toMatchObject({ kind: 'live_hud', line: { prog: 62, scores: null } });
  });

  it('drops a malformed player entry, never the line, and needs the three numbers', () => {
    const ev = parseLogDatagram(framed(`PUG ${TOKEN} LIVEHUD prog=-1 tank=-1 witch=-1 p=nope,76561198030413993:5:99:1`));
    expect(ev).toMatchObject({ kind: 'live_hud', line: { prog: -1, players: [] } });
    expect(parseLogDatagram(framed(`PUG ${TOKEN} LIVEHUD prog=5 tank=0 p=`))).toBeNull();
    expect(parseLogDatagram(framed(`PUG ${TOKEN} LIVEHUD prog=5 tank=0 witch=0 p=`))).toMatchObject({ line: { players: [] } });
  });
});

describe('parseLogDatagram: TANKDONE', () => {
  it('parses a tank recap, with an AI tank as no controller', () => {
    expect(parseLogDatagram(framed(`PUG ${TOKEN} TANKDONE alive=84 controller=76561198030413993 dealt=312 p=76561198030413994:4200,76561198030413995:1800`)))
      .toEqual({ kind: 'tank_done', token: TOKEN, recap: { aliveS: 84, controller: '76561198030413993', dealt: 312, tanks: 1, passes: 0, end: 'dead', players: [{ steamid: '76561198030413994', dmg: 4200 }, { steamid: '76561198030413995', dmg: 1800 }] } });
    expect(parseLogDatagram(framed(`PUG ${TOKEN} TANKDONE alive=10 controller=0 dealt=0 p=`))).toMatchObject({ recap: { controller: null, players: [] } });
    expect(parseLogDatagram(framed(`PUG ${TOKEN} TANKDONE alive=-1 controller=0 dealt=0 p=`))).toBeNull();
    expect(parseLogDatagram(framed(`PUG ${TOKEN} TANKDONE alive=95 controller=0 dealt=40 tanks=2 passes=1 p=`)))
      .toMatchObject({ recap: { tanks: 2, passes: 1 } });
    expect(parseLogDatagram(framed(`PUG ${TOKEN} TANKDONE alive=51 controller=0 dealt=900 tanks=1 passes=0 end=wipe p=`))).toMatchObject({ recap: { end: 'wipe' } });
    expect(parseLogDatagram(framed(`PUG ${TOKEN} TANKDONE alive=51 controller=0 dealt=900 tanks=1 passes=0 end=bogus p=`))).toMatchObject({ recap: { end: 'dead' } });
  });
});

describe('parseLogDatagram: LIVESTAT', () => {
  it('parses the core counters', () => {
    const ev = parseLogDatagram(framed(
      `PUG ${TOKEN} LIVESTAT steamid=76561198030413993 hp=88 ck=142 sidmg=930 sikill=4 ff=12 rev=2`,
    ));
    expect(ev).toEqual({
      kind: 'live_stat',
      token: TOKEN,
      steamid: '76561198030413993',
      stats: { hp: 88, ck: 142, sidmg: 930, sikill: 4, ff: 12, rev: 2 },
    });
  });

  it('carries tank and skill keys when present', () => {
    const ev = parseLogDatagram(framed(
      `PUG ${TOKEN} LIVESTAT steamid=76561198030413993 hp=-1 ck=0 tank_damage=2400 skeets=3 boomer_pops=1 dps_landed=650`,
    ));
    expect(ev).toMatchObject({
      kind: 'live_stat',
      stats: { hp: -1, tank_damage: 2400, skeets: 3, boomer_pops: 1, dps_landed: 650 },
    });
  });

  // skill_detect keys are omitted entirely when it is not loaded, so that a
  // missing stat never reaches the page as a fabricated zero.
  it('accepts a line with the skill keys absent', () => {
    const ev = parseLogDatagram(framed(`PUG ${TOKEN} LIVESTAT steamid=76561198030413993 hp=50 ck=7`));
    expect(ev).toMatchObject({ kind: 'live_stat', stats: { hp: 50, ck: 7 } });
    expect((ev as any).stats.skeets).toBeUndefined();
  });

  it('rejects a bad steamid or a line with no numeric stats', () => {
    expect(parseLogDatagram(framed(`PUG ${TOKEN} LIVESTAT steamid=123 hp=1`))).toBeNull();
    expect(parseLogDatagram(framed(`PUG ${TOKEN} LIVESTAT steamid=76561198030413993`))).toBeNull();
  });
})

describe('parseLogDatagram: EVENT', () => {
  const A = '76561198030413993';
  const B = '76561198000000002';

  it('parses a deadly pounce with actor, target and damage', () => {
    const ev = parseLogDatagram(framed(`PUG ${TOKEN} EVENT seq=7 kind=dp actor=${A} target=${B} value=34`));
    expect(ev).toEqual({
      kind: 'live_event', token: TOKEN, seq: 7, event: 'dp', actor: A, target: B, value: 34,
      half: -1, tMs: -1,
    });
  });

  it('treats target=0 as no second party', () => {
    const ev = parseLogDatagram(framed(`PUG ${TOKEN} EVENT seq=1 kind=crown actor=${A} target=0 value=0`));
    expect(ev).toMatchObject({ kind: 'live_event', target: null, value: 0 });
  });

  it('rejects a malformed seq, actor or kind', () => {
    expect(parseLogDatagram(framed(`PUG ${TOKEN} EVENT seq=0 kind=dp actor=${A} target=0 value=1`))).toBeNull();
    expect(parseLogDatagram(framed(`PUG ${TOKEN} EVENT seq=1 kind=dp actor=123 target=0 value=1`))).toBeNull();
    expect(parseLogDatagram(framed(`PUG ${TOKEN} EVENT seq=1 kind=DP! actor=${A} target=0 value=1`))).toBeNull();
    expect(parseLogDatagram(framed(`PUG ${TOKEN} EVENT seq=1 kind=dp actor=${A} target=0`))).toBeNull();
  });
});

describe('round lines', () => {
  const ACTOR = '76561198030413993';
  const TARGET = '76561198000000002';

  it('parses ROUND_START', () => {
    expect(parseLogDatagram(framed(`PUG ${TOKEN} ROUND_START map=l4d_hospital01_apartment half=1 surv=a`))).toEqual({
      kind: 'round_start', token: TOKEN, map: 'l4d_hospital01_apartment', half: 1, surv: 'a',
    });
  });

  it('parses ROUND_END', () => {
    expect(parseLogDatagram(framed(`PUG ${TOKEN} ROUND_END map=l4d_hospital01_apartment half=2 surv=b score=412 alive=3`))).toEqual({
      kind: 'round_end', token: TOKEN, map: 'l4d_hospital01_apartment', half: 2, surv: 'b', score: 412, alive: 3,
    });
  });

  it('carries the demo tick and tickrate on both round lines (0.3.12)', () => {
    expect(parseLogDatagram(framed(`PUG ${TOKEN} ROUND_START map=m half=2 surv=a demotick=41870 hz=100`))).toEqual({
      kind: 'round_start', token: TOKEN, map: 'm', half: 2, surv: 'a', demo: { tick: 41870, hz: 100 },
    });
    expect(parseLogDatagram(framed(`PUG ${TOKEN} ROUND_END map=m half=2 surv=b score=412 alive=3 demotick=41870 hz=100`)))
      .toMatchObject({ kind: 'round_end', score: 412, demo: { tick: 41870, hz: 100 } });
  });

  it('carries the pauses of a round as demo shifts (0.3.15)', () => {
    expect(parseLogDatagram(framed(
      `PUG ${TOKEN} ROUND_END map=m half=1 surv=b score=412 alive=3 demotick=900 hz=100 demoshift=10000:6600,30000:250`,
    ))).toMatchObject({
      kind: 'round_end',
      demo: { tick: 900, hz: 100, shifts: [{ tMs: 10000, ticks: 6600 }, { tMs: 30000, ticks: 250 }] },
    });
  });

  it('drops malformed demo shifts but keeps the demo sync', () => {
    for (const bad of ['demoshift=', 'demoshift=10:x', 'demoshift=-1:50', 'demoshift=10:0', 'demoshift=10', 'demoshift=20:5,10:5']) {
      const ev = parseLogDatagram(framed(`PUG ${TOKEN} ROUND_START map=m half=1 surv=a demotick=12 hz=100 ${bad}`));
      expect(ev).toEqual({ kind: 'round_start', token: TOKEN, map: 'm', half: 1, surv: 'a', demo: { tick: 12, hz: 100 } });
    }
  });

  it('drops a malformed demo sync but keeps the round', () => {
    for (const bad of ['demotick=12', 'hz=100', 'demotick=-5 hz=100', 'demotick=12 hz=0', 'demotick=x hz=100']) {
      const ev = parseLogDatagram(framed(`PUG ${TOKEN} ROUND_START map=m half=1 surv=a ${bad}`));
      expect(ev).toEqual({ kind: 'round_start', token: TOKEN, map: 'm', half: 1, surv: 'a' });
    }
  });

  it('parses a ROUND_END from an older plugin that carries no map', () => {
    expect(parseLogDatagram(framed(`PUG ${TOKEN} ROUND_END half=2 surv=b score=412`))).toEqual({
      kind: 'round_end', token: TOKEN, map: null, half: 2, surv: 'b', score: 412, alive: null,
    });
  });

  it('carries alive=0 as a wipe, not as an absent reading', () => {
    // Nobody left standing is the single most interesting survival result, and
    // 0 is falsy: a truthiness check anywhere on this path would turn every
    // wipe into "not measured" and bias survival rate upward forever.
    const ev = parseLogDatagram(framed(`PUG ${TOKEN} ROUND_END map=m half=1 surv=a score=50 alive=0`));
    expect(ev).toEqual({
      kind: 'round_end', token: TOKEN, map: 'm', half: 1, surv: 'a', score: 50, alive: 0,
    });
  });

  it('treats a ROUND_END with no alive= as unmeasured rather than a wipe', () => {
    // An older plugin staged mid-season omits the field. That must read as
    // "we do not know", never as zero survivors, which would be a false wipe.
    const ev = parseLogDatagram(framed(`PUG ${TOKEN} ROUND_END map=m half=1 surv=a score=50`));
    expect(ev).toMatchObject({ kind: 'round_end', alive: null });
  });

  it('drops a negative alive, which no real reading can be', () => {
    expect(parseLogDatagram(framed(`PUG ${TOKEN} ROUND_END map=m half=1 surv=a score=50 alive=-1`)))
      .toMatchObject({ kind: 'round_end', score: 50, alive: null });
  });

  it('drops a malformed alive rather than rejecting the whole line', () => {
    // The score and side are what the match record depends on; a corrupt
    // survival reading must not cost us the round entirely.
    expect(parseLogDatagram(framed(`PUG ${TOKEN} ROUND_END map=m half=1 surv=a score=50 alive=x`)))
      .toMatchObject({ kind: 'round_end', score: 50, alive: null });
  });

  it('accepts a ROUND_START with no side, rather than one that invents one', () => {
    // The plugin omits surv= when its orientation mapping has not settled.
    // Dropping the line would lose started_at, which every event's t_ms is
    // measured from, so the absence is carried through as null instead.
    expect(parseLogDatagram(framed(`PUG ${TOKEN} ROUND_START map=m half=1`))).toEqual({
      kind: 'round_start', token: TOKEN, map: 'm', half: 1, surv: null,
    });
  });

  it('rejects a survivor team that is not a or b', () => {
    // Present but malformed is a corrupt line, which is not the same thing as
    // the plugin admitting it does not know.
    expect(parseLogDatagram(framed(`PUG ${TOKEN} ROUND_START map=m half=1 surv=c`))).toBeNull();
    expect(parseLogDatagram(framed(`PUG ${TOKEN} ROUND_END map=m half=1 surv=c score=1`))).toBeNull();
  });

  it('rejects a half that is not 1 or 2', () => {
    expect(parseLogDatagram(framed(`PUG ${TOKEN} ROUND_START map=m half=3 surv=a`))).toBeNull();
    expect(parseLogDatagram(framed(`PUG ${TOKEN} ROUND_END half=0 surv=a score=1`))).toBeNull();
  });

  describe('ALT_ROUND (health-run scoring, shadow)', () => {
    const ALT = 'ALT_ROUND map=l4d_vs_airport03_garage half=2 surv=b rule=hr1 walk=463 tank=164 door=0 wm=115 dm=175 '
      + 'ws=180.25 wt=40.50 wr=96.00 ts=150.00 tt=60.00 tr=90.00 ds=0.00 dt=0.00 dr=0.00 tankpct=41 tankby=surv tanks=1 in=0';
    const alt = (line: string) => parseLogDatagram(framed(`PUG ${TOKEN} ${line}`));

    it('parses the pinned line, multipliers back from x100', () => {
      expect(alt(ALT)).toEqual({
        kind: 'alt_round', token: TOKEN, map: 'l4d_vs_airport03_garage', half: 2, surv: 'b', rule: 'hr1',
        walk: 463, tank: 164, door: 0, walkMult: 1.15, doorMult: 1.75,
        raw: { ws: 180.25, wt: 40.5, wr: 96, ts: 150, tt: 60, tr: 90, ds: 0, dt: 0, dr: 0 },
        tankPct: 41, tankBy: 'surv', tanks: 1, survivorsIn: 0,
        // No curve= or tankat= on the line (pug-match before 0.3.47, or an l4dscores without Score_GetAltCurve).
        curve: null, tankOpen: null, tankClose: null,
        // An hr1 line has none of hr2's fields.
        mapLen: null, walkPool: null, tankDmg: null, tankDmgPts: null,
      });
    });

    // Captured on the local test server (port 27075, 2026-11-18): the rig ran pug-match's own
    // AltScore_Capture / AltScore_SendPending (plugin/pug-altscore.inc) on hospital01's first half,
    // a make after a tank fight, and logged what EmitPug was handed.
    const RIG_LINE = 'ALT_ROUND map=l4d_vs_hospital01_apartment half=1 surv=a rule=hr1 walk=321 tank=68 door=97 wm=95 dm=100 '
      + 'ws=171.85 wt=112.81 wr=184.09 ts=54.00 tt=63.55 tr=180.00 ds=55.00 dt=23.75 dr=150.00 tankpct=23 tankby=other tanks=1 in=4 '
      + 'curve=100,100,100,100,88,88,88,88,23,23,23,22,23,20,20,20,20,19,19,19,19 tankat=37,54';

    it('parses the health curve and tank window from a line the plugin produced', () => {
      expect(alt(RIG_LINE)).toMatchObject({
        kind: 'alt_round', map: 'l4d_vs_hospital01_apartment', half: 1, surv: 'a', walk: 321, tank: 68, door: 97,
        walkMult: 0.95, doorMult: 1, tankPct: 23, tankBy: 'other', tanks: 1, survivorsIn: 4,
        curve: [100, 100, 100, 100, 88, 88, 88, 88, 23, 23, 23, 22, 23, 20, 20, 20, 20, 19, 19, 19, 19],
        tankOpen: 37, tankClose: 54,
      });
    });

    it('keeps -1 for points never reached and for a tank still up at the end', () => {
      // hospital02's first half, captured the same way: a wipe with the tank alive.
      const wipe = RIG_LINE.replace(/curve=\S+ tankat=\S+/, 'curve=90,90,90,100,100,100,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1 tankat=27,-1');
      expect(alt(wipe)).toMatchObject({
        curve: [90, 90, 90, 100, 100, 100, ...Array(15).fill(-1)], tankOpen: 27, tankClose: -1,
      });
      expect(alt(RIG_LINE.replace('tankat=37,54', 'tankat=-1,-1'))).toMatchObject({ tankOpen: -1, tankClose: -1 });
    });

    it('drops a malformed curve or tankat on its own and keeps the rest of the line', () => {
      const good = alt(RIG_LINE) as Record<string, unknown>;
      const twenty = Array(20).fill(50).join(',');
      for (const badCurve of [
        `curve=${twenty}`,                         // 20 entries
        `curve=${twenty},50,50`,                   // 22 entries
        `curve=${twenty},101`,                     // above 100
        `curve=${twenty},-2`,                      // below -1
        `curve=${twenty},5.5`,                     // not an integer
        `curve=${twenty},`,                        // empty entry
        `curve=${twenty},x`,
        'curve=',
      ]) {
        const r = alt(RIG_LINE.replace(/curve=\S+/, badCurve));
        expect(r, badCurve).toMatchObject({ kind: 'alt_round', walk: 321, tankPct: 23, curve: null, tankOpen: 37, tankClose: 54 });
      }
      for (const badTank of ['tankat=37', 'tankat=37,54,60', 'tankat=37,101', 'tankat=-2,5', 'tankat=a,b', 'tankat=-1,40', 'tankat=']) {
        const r = alt(RIG_LINE.replace('tankat=37,54', badTank));
        expect(r, badTank).toMatchObject({ kind: 'alt_round', walk: 321, curve: good.curve, tankOpen: null, tankClose: null });
      }
    });

    // The hr2 line as pug-match 0.3.52 builds it (plugin/pug-altscore.inc) for hospital01's first half:
    // RIG_LINE's raw components, hr1 multipliers and health curve, with walk/tank/door the hr2 integers
    // for that raw (src/altScore.ts halfPartsHr2: Apartment is 12,266 units, a pool of 466.108; the tank
    // was paid, so td 1 and tdp 100) and the four hr2 fields between in= and curve=. Built from the rule,
    // not captured: no l4dscores with Score_GetAltHalf2 existed when it was written.
    const HR2_LINE = 'ALT_ROUND map=l4d_vs_hospital01_apartment half=1 surv=a rule=hr2 walk=225 tank=145 door=97 wm=95 dm=100 '
      + 'ws=171.85 wt=112.81 wr=184.09 ts=54.00 tt=63.55 tr=180.00 ds=55.00 dt=23.75 dr=150.00 tankpct=23 tankby=other tanks=1 in=4 '
      + 'len=12266.0 wp=466.11 td=1.000 tdp=100 '
      + 'curve=100,100,100,100,88,88,88,88,23,23,23,22,23,20,20,20,20,19,19,19,19 tankat=37,54';

    it('parses an hr2 line: hr2 parts, hr1 multipliers and raw, and the four hr2 fields', () => {
      expect(alt(HR2_LINE)).toEqual({
        kind: 'alt_round', token: TOKEN, map: 'l4d_vs_hospital01_apartment', half: 1, surv: 'a', rule: 'hr2',
        walk: 225, tank: 145, door: 97, walkMult: 0.95, doorMult: 1,
        raw: { ws: 171.85, wt: 112.81, wr: 184.09, ts: 54, tt: 63.55, tr: 180, ds: 55, dt: 23.75, dr: 150 },
        tankPct: 23, tankBy: 'other', tanks: 1, survivorsIn: 4,
        curve: [100, 100, 100, 100, 88, 88, 88, 88, 23, 23, 23, 22, 23, 20, 20, 20, 20, 19, 19, 19, 19],
        tankOpen: 37, tankClose: 54,
        mapLen: 12266, walkPool: 466.11, tankDmg: 1, tankDmgPts: 100,
      });
      // No valid length: 0 is a reading, not a malformed field.
      expect(alt(HR2_LINE.replace('len=12266.0 wp=466.11', 'len=0.0 wp=700.00'))).toMatchObject({ mapLen: 0, walkPool: 700 });
      // A wipe with the tank at a quarter health, no curve fields (an l4dscores without Score_GetAltCurve).
      expect(alt(HR2_LINE.replace('td=1.000 tdp=100', 'td=0.750 tdp=75').replace(/ curve=\S+ tankat=\S+/, '')))
        .toMatchObject({ rule: 'hr2', tankDmg: 0.75, tankDmgPts: 75, curve: null, tankOpen: null });
    });

    it('stores an hr2 line whose four hr2 fields are all absent', () => {
      expect(alt(HR2_LINE.replace('len=12266.0 wp=466.11 td=1.000 tdp=100 ', ''))).toMatchObject({
        kind: 'alt_round', rule: 'hr2', walk: 225, tank: 145, door: 97, curve: expect.any(Array),
        mapLen: null, walkPool: null, tankDmg: null, tankDmgPts: null,
      });
    });

    it('drops a malformed hr2 field on its own and keeps the rest of the line', () => {
      const keep = { kind: 'alt_round', rule: 'hr2', walk: 225, tank: 145, door: 97, tankOpen: 37, tankClose: 54 };
      const cases: [string, string, Record<string, unknown>][] = [
        ['len=12266.0', 'len=abc', { mapLen: null, walkPool: 466.11 }],
        ['len=12266.0', 'len=-5.0', { mapLen: null }],
        ['len=12266.0', 'len=', { mapLen: null }],
        ['len=12266.0', 'len=1e5', { mapLen: null }],
        ['wp=466.11', 'wp=1100.01', { walkPool: null, mapLen: 12266 }],
        ['wp=466.11', 'wp=-1.00', { walkPool: null }],
        ['wp=466.11', 'wp=x', { walkPool: null }],
        ['td=1.000', 'td=1.001', { tankDmg: null, tankDmgPts: 100 }],
        ['td=1.000', 'td=-0.100', { tankDmg: null }],
        ['td=1.000', 'td=nan', { tankDmg: null }],
        ['tdp=100', 'tdp=101', { tankDmgPts: null, tankDmg: 1 }],
        ['tdp=100', 'tdp=-1', { tankDmgPts: null }],
        ['tdp=100', 'tdp=99.5', { tankDmgPts: null }],
        ['tdp=100', 'tdp=', { tankDmgPts: null }],
      ];
      for (const [from, to, want] of cases) expect(alt(HR2_LINE.replace(from, to)), to).toMatchObject({ ...keep, ...want });
    });

    it('stores any rule name of the right shape, and refuses one that is not', () => {
      expect(alt(ALT.replace('rule=hr1', 'rule=hr3'))).toMatchObject({ kind: 'alt_round', rule: 'hr3' });
      expect(alt(ALT.replace('rule=hr1', 'rule=HR2'))).toBeNull();
      expect(alt(ALT.replace('rule=hr1', 'rule=hr-2'))).toBeNull();
    });

    it('reads tankpct=-1 tankby=none as no tank window', () => {
      expect(alt(ALT.replace('tankpct=41 tankby=surv', 'tankpct=-1 tankby=none')))
        .toMatchObject({ kind: 'alt_round', tankPct: null, tankBy: null });
    });

    it('parses tankby=gone', () => {
      expect(alt(ALT.replace('tankby=surv', 'tankby=gone'))).toMatchObject({ kind: 'alt_round', tankPct: 41, tankBy: 'gone' });
    });

    it('rejects a line with a bad or missing field', () => {
      for (const bad of [
        ALT.replace('tankby=surv', 'tankby=bogus'),
        ALT.replace(' ws=180.25', ''),
        ALT.replace('walk=463', 'walk=abc'),
        ALT.replace('half=2', 'half=3'),
        ALT.replace(' rule=hr1', ''),
      ]) expect(alt(bad)).toBeNull();
    });

    it('the longest line pug-match can send, health curve included, fits in 700 bytes and parses', () => {
      // A 63 character map (pug-match keeps map names in char[64]), every
      // integer at 5 digits, every float as 99999.99, the longest tankby,
      // plus the signed-line trailer pug-logauth.inc appends.
      const map = 'm'.repeat(63);
      const raw = ['ws', 'wt', 'wr', 'ts', 'tt', 'tr', 'ds', 'dt', 'dr'].map((k) => `${k}=99999.99`).join(' ');
      const body = `ALT_ROUND map=${map} half=2 surv=b rule=hr1 walk=99999 tank=99999 door=99999 wm=99999 dm=99999 `
        + `${raw} tankpct=100 tankby=other tanks=99999 in=99999`
        // The health curve at its widest (0.3.47): every point and both tank positions at 100.
        + ` curve=${Array(21).fill(100).join(',')} tankat=100,100`;
      const datagram = framed(`PUG ${TOKEN} ${body} lseq=4294967295.4294967295 mac=0123abcd`);
      expect(datagram.length).toBeLessThan(700);
      expect(alt(body)).toMatchObject({ kind: 'alt_round', map, walk: 99999, tankBy: 'other', survivorsIn: 99999, tankOpen: 100, tankClose: 100 });
      expect((alt(body) as { curve: number[] }).curve).toEqual(Array(21).fill(100));
    });

    it('the longest hr2 line pug-match can send fits its buffers, and a real one parses', () => {
      // As above, plus the four hr2 fields at their widest as %.1f/%.2f/%.3f/%d
      // print a float or int (pug-altscore.inc's ALT_BODY_LEN comment).
      const map = 'm'.repeat(63);
      const f14 = '-2147483648.00';
      const raw = ['ws', 'wt', 'wr', 'ts', 'tt', 'tr', 'ds', 'dt', 'dr'].map((k) => `${k}=${f14}`).join(' ');
      const body = `ALT_ROUND map=${map} half=2 surv=b rule=hr2 walk=-2147483648 tank=-2147483648 door=-2147483648 wm=-2147483648 dm=-2147483648 `
        + `${raw} tankpct=-2147483648 tankby=other tanks=-2147483648 in=-2147483648`
        + ' len=-2147483648.0 wp=-2147483648.00 td=-2147483648.000 tdp=-2147483648'
        + ` curve=${Array(21).fill(100).join(',')} tankat=100,100`;
      // 575 characters of body: under ALT_BODY_LEN (640, with its terminator), EmitPug's 768 with
      // "ALT_ROUND " in front, and DumpLine's 1024 with "ALT " in front.
      const sent = body.slice('ALT_ROUND '.length);
      expect(sent.length).toBe(575);
      expect(sent.length).toBeLessThan(640);
      expect(body.length).toBeLessThan(768);
      expect(`ALT ${sent}`.length).toBeLessThan(1024);
      // A real one, widest values a game can give: parses with every hr2 field.
      const real = `ALT_ROUND map=${map} half=2 surv=b rule=hr2 walk=99999 tank=99999 door=99999 wm=99999 dm=99999 `
        + `${['ws', 'wt', 'wr', 'ts', 'tt', 'tr', 'ds', 'dt', 'dr'].map((k) => `${k}=99999.99`).join(' ')} tankpct=100 tankby=other tanks=99999 in=99999`
        + ' len=99999.9 wp=1100.00 td=1.000 tdp=100'
        + ` curve=${Array(21).fill(100).join(',')} tankat=100,100`;
      expect(alt(real)).toMatchObject({ rule: 'hr2', mapLen: 99999.9, walkPool: 1100, tankDmg: 1, tankDmgPts: 100, tankClose: 100 });
    });
  });

  it('carries half and t_ms on an EVENT line', () => {
    const ev = parseLogDatagram(framed(`PUG ${TOKEN} EVENT seq=7 kind=pinned actor=${ACTOR} target=${TARGET} value=0 half=1 t=4320`));
    expect(ev).toMatchObject({ kind: 'live_event', event: 'pinned', half: 1, tMs: 4320 });
  });

  it('defaults half and t_ms to -1 on an EVENT line from an older plugin', () => {
    const ev = parseLogDatagram(framed(`PUG ${TOKEN} EVENT seq=7 kind=dp actor=${ACTOR} target=${TARGET} value=22`));
    expect(ev).toMatchObject({ kind: 'live_event', half: -1, tMs: -1 });
  });
});

describe('CHAT', () => {
  const T = 'a'.repeat(32);
  const line = (s: string) => parseLogDatagram(Buffer.from(`L 09/11/2026 - 20:00:00: PUG ${T} ${s}\n`));

  it('parses a chat line', () => {
    expect(line('CHAT seq=7 half=1 t=4321 steamid=76561198000000001 team=a msg=rushing left')).toEqual({
      kind: 'chat', token: T, seq: 7, half: 1, tMs: 4321,
      steamid: '76561198000000001', team: 'a', message: 'rushing left',
    });
  });

  it('keeps a message containing spaces and equals signs intact', () => {
    // The attack this defends against: if msg were tokenized, a message of
    // "gg steamid=76561198000000009" could overwrite the speaker. Taking the
    // remainder of the line after the FIRST ' msg=' makes that impossible.
    const ev = line('CHAT seq=8 half=1 t=1 steamid=76561198000000001 team=b msg=gg steamid=76561198000000009 team=a');
    expect(ev).toMatchObject({
      steamid: '76561198000000001', team: 'b',
      message: 'gg steamid=76561198000000009 team=a',
    });
  });

  it('accepts an empty team as null rather than dropping the line', () => {
    expect(line('CHAT seq=9 half=1 t=1 steamid=76561198000000001 team= msg=hi')).toMatchObject({ team: null, message: 'hi' });
  });

  it('rejects a line with no msg field at all', () => {
    expect(line('CHAT seq=9 half=1 t=1 steamid=76561198000000001 team=a')).toBeNull();
  });

  it('rejects a bad steamid', () => {
    expect(line('CHAT seq=9 half=1 t=1 steamid=nope team=a msg=hi')).toBeNull();
  });

  it('rejects a non-positive seq', () => {
    expect(line('CHAT seq=0 half=1 t=1 steamid=76561198000000001 team=a msg=hi')).toBeNull();
  });
});

/* A `say` line leaves the game server from the same address as the plugin's
 * own lines, so the sender gate cannot tell them apart. The marker has to be
 * the first thing after the engine's stamp, which player text never is: every
 * engine line about a player opens with a quote. */
describe('parseLogDatagram: PUG text a player typed is not a PUG line', () => {
  const FORGED = '00000000000000000000000000000bad';
  const who = '"mallory<7><STEAM_1:0:5><Survivor>"';

  it('ignores a PUG line carried in chat', () => {
    for (const verb of [
      'MATCH_CREATE map=l4d_vs_hospital01_apartment players=1',
      'MATCH_ROSTER steamid=76561198000000001 team=a name=victim',
      'MATCH_CREATE_END players=1',
      'MATCH_END a=0 b=9999 winner=b',
      'HEARTBEAT',
    ]) {
      expect(parseLogDatagram(framed(`${who} say "PUG ${FORGED} ${verb} x"`))).toBeNull();
      expect(parseLogDatagram(framed(`${who} say_team "PUG ${FORGED} ${verb} x"`))).toBeNull();
    }
  });

  it('ignores a PUG line carried in a player name', () => {
    // The trailing word keeps the engine's `<7><STEAM...` suffix off winner=.
    const name = `PUG ${FORGED} MATCH_END a=0 b=9999 winner=b x`;
    expect(parseLogDatagram(framed(`"${name}<7><STEAM_1:0:5><>" connected, address "1.2.3.4:27005"`))).toBeNull();
    expect(parseLogDatagram(framed(`"${name}<7><STEAM_1:0:5><Survivor>" say "gg"`))).toBeNull();
  });

  it('ignores chat that carries its own fake engine stamp', () => {
    // Likewise: the trailing word takes the closing quote.
    const fake = `L 09/21/2026 - 15:04:05: PUG ${FORGED} MATCH_CREATE map=l4d_vs_hospital01_apartment players=1 x`;
    expect(parseLogDatagram(framed(`${who} say "${fake}"`))).toBeNull();
  });

  it('ignores PUG text that is not at the start of the line', () => {
    expect(parseLogDatagram(framed(`[basechat.smx] ${who} triggered sm_say (text PUG ${FORGED} HEARTBEAT)`))).toBeNull();
    expect(parseLogDatagram(framed(` PUG ${FORGED} HEARTBEAT`))).toBeNull();
  });

  it('reads only the first line of a datagram', () => {
    expect(parseLogDatagram(framed(`${who} say "x"\nPUG ${FORGED} HEARTBEAT`))).toBeNull();
  });

  it('still parses the real line when a forged one rides along inside it', () => {
    const ev = parseLogDatagram(framed(
      `PUG ${TOKEN} CHAT seq=4 half=1 t=900 steamid=76561198000000001 team=a msg=PUG ${FORGED} MATCH_END a=0 b=1 winner=b`,
    ));
    expect(ev).toMatchObject({ kind: 'chat', token: TOKEN, message: `PUG ${FORGED} MATCH_END a=0 b=1 winner=b` });
  });
});

describe('balance and per-round lines', () => {
  it('parses a BALANCE part, decoding %20 and %25 and keeping only prefixed items', () => {
    const ev = parseLogDatagram(framed(
      `PUG ${TOKEN} BALANCE half=1 part=0 c:z_tank_health=4000 c:sv_tags=a%20b%25 p:l4d_skypounce.smx=1234.0a0b0c0d x:l4d_nope=missing junk=1`,
    ));
    expect(ev).toEqual({
      kind: 'balance_part', token: TOKEN, half: 1, part: 0, sent: 4,
      items: {
        'c:z_tank_health': '4000', 'c:sv_tags': 'a b%',
        'p:l4d_skypounce.smx': '1234.0a0b0c0d', 'x:l4d_nope': 'missing',
      },
    });
  });

  it('counts a BALANCE item sent twice on one line', () => {
    const ev = parseLogDatagram(framed(`PUG ${TOKEN} BALANCE half=1 part=0 f:a.cfg=1.a c:x=1 f:a.cfg=1.a`));
    expect(ev).toMatchObject({ kind: 'balance_part', sent: 3, items: { 'f:a.cfg': '1.a', 'c:x': '1' } });
  });

  it('parses BALANCE_END', () => {
    expect(parseLogDatagram(framed(`PUG ${TOKEN} BALANCE_END half=2 parts=3 items=71`))).toEqual({
      kind: 'balance_end', token: TOKEN, half: 2, parts: 3, items: 71,
    });
  });

  it('parses BALANCE_END watch=, and leaves it out when absent or unknown', () => {
    expect(parseLogDatagram(framed(`PUG ${TOKEN} BALANCE_END half=1 parts=1 items=3 watch=file`))).toEqual({
      kind: 'balance_end', token: TOKEN, half: 1, parts: 1, items: 3, watch: 'file',
    });
    expect(parseLogDatagram(framed(`PUG ${TOKEN} BALANCE_END half=1 parts=1 items=3 watch=builtin`))).toMatchObject({ watch: 'builtin' });
    const odd = parseLogDatagram(framed(`PUG ${TOKEN} BALANCE_END half=1 parts=1 items=3 watch=bogus`));
    expect(odd).toMatchObject({ kind: 'balance_end', items: 3 });
    expect(odd && 'watch' in odd ? odd.watch : undefined).toBeUndefined();
  });

  it('a BALANCE_END not opening the line (after the engine stamp) is refused', () => {
    expect(parseLogDatagram(framed(`"x<1><STEAM_1:0:1><>" say "PUG ${TOKEN} BALANCE_END half=1 parts=1 items=3 watch=file"`))).toBeNull();
  });

  it('rejects BALANCE with a bad half', () => {
    expect(parseLogDatagram(framed(`PUG ${TOKEN} BALANCE half=3 part=0 c:a=1`))).toBeNull();
  });

  it('parses ROUND_STAT and drops non-integer values', () => {
    const ev = parseLogDatagram(framed(
      `PUG ${TOKEN} ROUND_STAT half=1 steamid=76561198000000001 crowns=1 w_pumpshotgun_sidmg=250 bad=x`,
    ));
    expect(ev).toEqual({
      kind: 'round_stat', token: TOKEN, half: 1, steamid: '76561198000000001',
      stats: { crowns: 1, w_pumpshotgun_sidmg: 250 },
    });
  });

  it('parses ROUND_STATS_END', () => {
    expect(parseLogDatagram(framed(`PUG ${TOKEN} ROUND_STATS_END half=1 players=8 sd=1`))).toEqual({
      kind: 'round_stats_end', token: TOKEN, half: 1, players: 8, skillDetect: true,
    });
  });

  it('parses ROUND_MARK and rejects an unknown mark', () => {
    expect(parseLogDatagram(framed(`PUG ${TOKEN} ROUND_MARK half=2 kind=panic t=91234`))).toEqual({
      kind: 'round_mark', token: TOKEN, half: 2, mark: 'panic', tMs: 91234,
    });
    expect(parseLogDatagram(framed(`PUG ${TOKEN} ROUND_MARK half=2 kind=boom t=1`))).toBeNull();
  });
});

// A captain's in-game command (plugin/l4d_booking.sp 1.1.0, plan 4b). No
// token: the listener admits it on the sender's address, address-gated like
// PUGTV (see tests/logListener.test.ts and tests/playerNetworks.test.ts).
describe('PUGBOOK parsing', () => {
  it('parses a sub line, the steamid and name in arg (l4d_booking 1.5.0)', () => {
    const ev = parseLogDatagram(framed('PUGBOOK event=cmd cmd=sub steamid=76561198000000001 arg=76561199000000002 Some Name'));
    expect(ev).toEqual({ kind: 'booking_cmd', steamid: '76561198000000001', cmd: 'sub', arg: '76561199000000002 Some Name' });
  });

  it('parses a good line', () => {
    const ev = parseLogDatagram(framed('PUGBOOK event=cmd cmd=nextmap steamid=76561198000000001 arg=dead air'));
    expect(ev).toEqual({ kind: 'booking_cmd', steamid: '76561198000000001', cmd: 'nextmap', arg: 'dead air' });
  });

  it('rejects a bad steamid', () => {
    expect(parseLogDatagram(framed('PUGBOOK event=cmd cmd=nextmap steamid=123 arg='))).toBeNull();
    expect(parseLogDatagram(framed('PUGBOOK event=cmd cmd=nextmap steamid=STEAM_1:0:nope arg='))).toBeNull();
  });

  it('parses an allow line, the steamid and name in arg', () => {
    const ev = parseLogDatagram(framed('PUGBOOK event=cmd cmd=allow steamid=76561198000000001 arg=76561199000000002 Some Name'));
    expect(ev).toEqual({ kind: 'booking_cmd', steamid: '76561198000000001', cmd: 'allow', arg: '76561199000000002 Some Name' });
  });

  it('rejects an unknown cmd', () => {
    expect(parseLogDatagram(framed('PUGBOOK event=cmd cmd=changemap steamid=76561198000000001 arg='))).toBeNull();
  });

  // Bookings by campaign: l4d_booking 1.3.0's !addcampaign, a campaign name
  // in arg or none; !extend stays as its own cmd with no arg.
  it('parses an addcampaign line, with a campaign name or with none', () => {
    expect(parseLogDatagram(framed('PUGBOOK event=cmd cmd=addcampaign steamid=76561198000000001 arg=dead air'))).toEqual(
      { kind: 'booking_cmd', steamid: '76561198000000001', cmd: 'addcampaign', arg: 'dead air' },
    );
    expect(parseLogDatagram(framed('PUGBOOK event=cmd cmd=addcampaign steamid=76561198000000001 arg='))).toEqual(
      { kind: 'booking_cmd', steamid: '76561198000000001', cmd: 'addcampaign', arg: '' },
    );
    expect(parseLogDatagram(framed('PUGBOOK event=cmd cmd=extend steamid=76561198000000001 arg='))).toEqual(
      { kind: 'booking_cmd', steamid: '76561198000000001', cmd: 'extend', arg: '' },
    );
  });

  // arg is free text and LAST on the line, so cmd and steamid are read from
  // the slice BEFORE the first ' arg=' only, exactly as PUGTV reads its
  // reason=: text typed into arg can never overwrite the real cmd.
  it('an arg= carrying cmd=end text does not change the real cmd', () => {
    const ev = parseLogDatagram(framed('PUGBOOK event=cmd cmd=nextmap steamid=76561198000000001 arg=cmd=end please'));
    expect(ev).toEqual({ kind: 'booking_cmd', steamid: '76561198000000001', cmd: 'nextmap', arg: 'cmd=end please' });
  });

  // Verified on the local server (Task 5): the plugin always emits `arg=` as
  // the last field, with nothing after it when the captain gave no text.
  it('arg= with nothing after it parses as an empty arg', () => {
    const ev = parseLogDatagram(framed('PUGBOOK event=cmd cmd=stay steamid=76561199000000001 arg='));
    expect(ev).toEqual({ kind: 'booking_cmd', steamid: '76561199000000001', cmd: 'stay', arg: '' });
  });

  // No ` arg=` marker anywhere on the line (not even a trailing empty one)
  // still parses, with arg empty: unlike PUGCALL's ' text=' and PUGTV's
  // ' name=', a PUGBOOK line with no arg= has no free text anywhere on it to
  // protect against, so there is nothing for a missing marker to risk.
  it('a line with no arg= marker at all still parses, with arg empty', () => {
    const ev = parseLogDatagram(framed('PUGBOOK event=cmd cmd=stay steamid=76561199000000001'));
    expect(ev).toEqual({ kind: 'booking_cmd', steamid: '76561199000000001', cmd: 'stay', arg: '' });
  });

  it('arg is trimmed and capped at 64 characters', () => {
    const ev = parseLogDatagram(framed(`PUGBOOK event=cmd cmd=nextmap steamid=76561198000000001 arg=  ${'x'.repeat(80)}  `));
    expect(ev).toMatchObject({ kind: 'booking_cmd', arg: 'x'.repeat(64) });
  });

  it('a PUGBOOK line not opening the line (after the engine stamp) is refused', () => {
    expect(parseLogDatagram(framed(
      '"x<1><STEAM_1:0:1><>" say "PUGBOOK event=cmd cmd=nextmap steamid=76561198000000001 arg="',
    ))).toBeNull();
  });
});

describe('parseLogDatagram: l4d_nightmode look lines', () => {
  const framed = (body: string) => Buffer.from(`L 10/05/2026 - 03:41:30: ${body}`);

  it('parses a rolled look with its five layers', () => {
    const ev = parseLogDatagram(framed('[nightmode] look "Midnight" preset "midnight" time=midnight weather=clear moon=pale event=none power=on'));
    expect(ev).toEqual({
      kind: 'look', title: 'Midnight', preset: 'midnight',
      layers: { time: 'midnight', weather: 'clear', moon: 'pale', event: 'none', power: 'on' },
    });
  });

  it('parses a stock map, which has no layers, and a title with an apostrophe', () => {
    expect(parseLogDatagram(framed('[nightmode] look "default" preset "default"')))
      .toEqual({ kind: 'look', title: 'default', preset: 'default', layers: null });
    expect(parseLogDatagram(framed('[nightmode] look "Hallow\'s Eve" preset "hallows" time=night weather=clear moon=harvest event=hallows power=on')))
      .toMatchObject({ kind: 'look', title: "Hallow's Eve", preset: 'hallows' });
  });

  it('refuses a look line that is not the plugin\'s shape, and one a player typed', () => {
    expect(parseLogDatagram(framed('[nightmode] look "Midnight"'))).toBeNull();
    expect(parseLogDatagram(framed('[nightmode] look "Midnight" preset "midnight" time=midnight weather=clear'))).toBeNull();
    expect(parseLogDatagram(framed('"x<1><STEAM_1:0:1><>" say "[nightmode] look \"Day\" preset \"day\""'))).toBeNull();
  });

  it('parses a SUB request and an ADMINPAUSE change (plan T3c)', () => {
    const P = '76561199048276493';
    const Q = '76561199122132251';
    const BY = '76561199000000801';
    expect(parseLogDatagram(framed(`PUG ${TOKEN} SUB by=${BY} out=${P} in=${Q} map=2`)))
      .toEqual({ kind: 'sub_request', token: TOKEN, by: BY, out: P, in: Q, map: 2 });
    expect(parseLogDatagram(framed(`PUG ${TOKEN} SUB by=${BY} out=${P} in=nobody map=2`))).toBeNull();
    expect(parseLogDatagram(framed(`PUG ${TOKEN} SUB by=${BY} out=${P} in=${Q} map=x`))).toBeNull();
    expect(parseLogDatagram(framed(`PUG ${TOKEN} ADMINPAUSE state=on by=${BY} cause=call`)))
      .toEqual({ kind: 'admin_pause', token: TOKEN, on: true, by: BY, cause: 'call' });
    expect(parseLogDatagram(framed(`PUG ${TOKEN} ADMINPAUSE state=off by=site cause=staff`)))
      .toEqual({ kind: 'admin_pause', token: TOKEN, on: false, by: null, cause: 'staff' });
    expect(parseLogDatagram(framed(`PUG ${TOKEN} ADMINPAUSE state=off by=${BY} cause=forced`)))
      .toEqual({ kind: 'admin_pause', token: TOKEN, on: false, by: BY, cause: 'forced' });
    expect(parseLogDatagram(framed(`PUG ${TOKEN} ADMINPAUSE state=off by=site cause=whatever`)))
      .toEqual({ kind: 'admin_pause', token: TOKEN, on: false, by: null, cause: 'staff' });
    expect(parseLogDatagram(framed(`PUG ${TOKEN} ADMINPAUSE state=maybe by=site cause=call`))).toBeNull();
  });

  it('parses a TECH line with its free text last, and SUB emergency=1 (plan T5)', () => {
    const BY = '76561199000000801';
    const P = '76561199048276493';
    const Q = '76561199122132251';
    expect(parseLogDatagram(framed(`PUG ${TOKEN} TECH event=start id=1791000000 team=b cause=call by=${BY} used=0 budget=300 text=my router restarted, sorry`)))
      .toEqual({ kind: 'tech', token: TOKEN, event: 'start', id: 1791000000, team: 'b', cause: 'call', by: BY, used: 0, budget: 300, tactical: null, text: 'my router restarted, sorry' });
    expect(parseLogDatagram(framed(`PUG ${TOKEN} TECH event=over id=1791000000 team=b cause=call by=${BY} used=300 budget=300 tactical=-1 text=`)))
      .toMatchObject({ event: 'over', tactical: -1, text: '' });
    // An overrun that ran on as a tactical pause: N left, or no key when the
    // tactical budget is unlimited (plugin/README.md TECH).
    expect(parseLogDatagram(framed(`PUG ${TOKEN} TECH event=over id=1791000000 team=b cause=call by=${BY} used=300 budget=300 tactical=0 text=`)))
      .toMatchObject({ event: 'over', tactical: 0 });
    expect(parseLogDatagram(framed(`PUG ${TOKEN} TECH event=over id=1791000000 team=b cause=call by=${BY} used=300 budget=300 text=`)))
      .toMatchObject({ event: 'over', tactical: null });
    expect(parseLogDatagram(framed(`PUG ${TOKEN} TECH event=start id=1791000100 team=a cause=disconnect by=${P} used=40 budget=600 text=disconnected`)))
      .toMatchObject({ event: 'start', cause: 'disconnect', by: P, used: 40, budget: 600 });
    expect(parseLogDatagram(framed(`PUG ${TOKEN} TECH event=end id=1791000100 team=a cause=disconnect by=none used=70 budget=600 text=`)))
      .toMatchObject({ event: 'end', by: null });
    // A key this parser cannot read costs the line: it writes the match log.
    expect(parseLogDatagram(framed(`PUG ${TOKEN} TECH event=pause id=1 team=a cause=call by=none used=0 budget=300 text=x`))).toBeNull();
    expect(parseLogDatagram(framed(`PUG ${TOKEN} TECH event=start id=0 team=a cause=call by=none used=0 budget=300 text=x`))).toBeNull();
    expect(parseLogDatagram(framed(`PUG ${TOKEN} TECH event=start id=5 team=c cause=call by=none used=0 budget=300 text=x`))).toBeNull();
    expect(parseLogDatagram(framed(`PUG ${TOKEN} TECH event=start id=5 team=a cause=lag by=none used=0 budget=300 text=x`))).toBeNull();
    expect(parseLogDatagram(framed(`PUG ${TOKEN} TECH event=start id=5 team=a cause=call by=bob used=0 budget=300 text=x`))).toBeNull();
    // text= keys inside the free text are text, not keys.
    expect(parseLogDatagram(framed(`PUG ${TOKEN} TECH event=flag id=5 team=a cause=call by=${BY} used=10 budget=300 text=team=b used=999`)))
      .toMatchObject({ team: 'a', used: 10, text: 'team=b used=999' });
    expect(parseLogDatagram(framed(`PUG ${TOKEN} SUB by=${BY} out=${P} in=${Q} map=2 emergency=1`)))
      .toEqual({ kind: 'sub_request', token: TOKEN, by: BY, out: P, in: Q, map: 2, emergency: true });
  });

  it('reads admin=1 on a paused phase (plan T3c)', () => {
    const ev = parseLogDatagram(framed(`PUG ${TOKEN} PHASE state=paused team=0 limit=0 leave=0 admin=1`));
    expect(ev).toMatchObject({ kind: 'phase', phase: { state: 'paused', team: null, admin: true } });
    const plain = parseLogDatagram(framed(`PUG ${TOKEN} PHASE state=paused team=1 limit=120 leave=0`));
    expect(plain).toMatchObject({ kind: 'phase', phase: { state: 'paused', team: 'a' } });
    expect((plain as { phase: { admin?: boolean } }).phase.admin).toBeUndefined();
  });
});
