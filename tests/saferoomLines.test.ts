import { describe, it, expect } from 'vitest';
import type { ServerRow } from '../src/serverPool.js';
import type { GameRow, NightRow } from '../src/saferoom/store.js';
import { connectLine, logLines, placementLines, setupLines } from '../src/saferoom/lines.js';

const night = (password = 'abc123xy'): NightRow => ({
  id: 1, started_by: '76561199000000001', started_at: '2026-12-07T20:00:00.000Z', ended_at: null, end_reason: null,
  password, voice_category_id: null, voice_meetup_id: null,
});
const game = (number = 2): GameRow => ({
  id: 5, night_id: 1, number, server_id: 3, wanted_server_id: null, requested_at: '2026-12-07T20:00:00.000Z',
  ready_at: null, ended_at: null, end_reason: null, voice_a_id: null, voice_b_id: null, campaign: null,
  map_requested_at: null, first_side: 'a', scoring_rule: 'std', campaigns_played: 0, empty_since: null, ending_at: null, seen_human_at: null,
});
const server = (over: Partial<ServerRow> = {}): ServerRow => ({
  id: 3, name: 'box3', host: '203.0.113.9', port: 27016, rcon_port: 27016, rcon_password: 'x', status: 'reserved',
  tv_port: null, tv_password: null, tv_enabled: 0, enabled: 1, has_dlc4: 0, restart_after_match: 0,
  log_secret: null, log_auth: 'off', deploy_slug: null, region: 'na', pick_order: null, ...over,
} as ServerRow);
const ids = (n: number, base = 0) => Array.from({ length: n }, (_, i) => `7656119900000${String(base + i).padStart(4, '0')}`);
const noAllow = (lines: string[]) => expect(lines.some((l) => l.includes('sm_booking_allow'))).toBe(false);

describe('setupLines', () => {
  it('sets the password and notice quietly, empties the scrim cvars, then Saferoom mode, auto-track at 8 and pauses off', () => {
    const lines = setupLines(night(), game(2));
    expect(lines).toEqual([
      'sv_rcon_log 0',
      'l4d_booking_password "abc123xy"',
      'sm_cvar sv_password "abc123xy"',
      'l4d_booking_notice "Saferoom Night - Game 2"',
      'sv_rcon_log 1',
      'l4d_booking_title ""',
      'l4d_booking_captains ""',
      'l4d_booking_campaign ""',
      'l4d_booking_ends 0',
      'l4d_booking_next_at 0',
      'l4d_booking_next_name ""',
      'l4d_booking_close_at 0',
      'sm_pug_book_mode saferoom',
      'sm_pug_auto_track 1',
      'sm_pug_auto_min_players 8',
      'sm_pug_pause_limit 0',
      'sm_pug_pause_seconds 0',
      'sm_pug_leave_budget 0',
    ]);
    noAllow(lines);
  });

  it('never gives l4d_booking a title, captains or a clock (no [Booking] scrim lines to players)', () => {
    const lines = setupLines(night(), game(2));
    expect(lines.filter((l) => /^l4d_booking_(title|captains|campaign|next_name) /.test(l)).every((l) => l.endsWith(' ""'))).toBe(true);
    expect(lines.filter((l) => /^l4d_booking_(ends|next_at|close_at) /.test(l)).every((l) => l.endsWith(' 0'))).toBe(true);
    expect(lines.some((l) => /!allow|!sub|sm_booking_/i.test(l))).toBe(false);
  });

  it('refuses a password outside [a-z0-9]', () => {
    for (const pw of ['', 'ABC', 'a"b', 'a;b', 'a b', 'pässwd']) expect(() => setupLines(night(pw), game())).toThrow(/password/);
  });
});

describe('placementLines', () => {
  it('nobody placed: still begin and commit, so the unassigned are held in spec', () => {
    const lines = placementLines({ a: [], b: [], unassigned: [{ steamid: ids(1)[0]!, name: 'x' }] }, 'a');
    expect(lines).toEqual(['sv_rcon_log 0', 'sm_pug_book_begin', 'sm_pug_book_commit a', 'sv_rcon_log 1']);
    noAllow(lines);
  });

  it('three people: one add line per side, commit names the first side', () => {
    const [x, y, z] = ids(3);
    const lines = placementLines({ a: [x!, y!], b: [z!], unassigned: [] }, 'b');
    expect(lines).toEqual([
      'sv_rcon_log 0', 'sm_pug_book_begin', `sm_pug_book_add a ${x} ${y}`, `sm_pug_book_add b ${z}`, 'sm_pug_book_commit b', 'sv_rcon_log 1',
    ]);
    noAllow(lines);
  });

  it('twelve on side a are chunked by BOOK_CHUNK (10), no s lines', () => {
    const a = ids(12);
    const b = ids(4, 100);
    const lines = placementLines({ a, b, unassigned: [{ steamid: ids(1, 200)[0]!, name: 'n' }] }, 'a');
    expect(lines).toEqual([
      'sv_rcon_log 0', 'sm_pug_book_begin',
      `sm_pug_book_add a ${a.slice(0, 10).join(' ')}`,
      `sm_pug_book_add a ${a.slice(10).join(' ')}`,
      `sm_pug_book_add b ${b.join(' ')}`,
      'sm_pug_book_commit a', 'sv_rcon_log 1',
    ]);
    expect(lines.some((l) => l.startsWith('sm_pug_book_add s'))).toBe(false);
    noAllow(lines);
  });

  it('drops anything that is not a SteamID64', () => {
    const [x] = ids(1);
    const lines = placementLines({ a: [x!, 'evil; quit', '123'], b: [], unassigned: [] }, 'a');
    expect(lines).toEqual(['sv_rcon_log 0', 'sm_pug_book_begin', `sm_pug_book_add a ${x}`, 'sm_pug_book_commit a', 'sv_rcon_log 1']);
  });
});

describe('logLines', () => {
  it('matches the booking log lines: address, then the secret quietly', () => {
    const secret = 'ab'.repeat(16);
    expect(logLines(server({ log_secret: secret }), '203.0.113.5:27500')).toEqual([
      'logaddress_add 203.0.113.5:27500', 'sv_rcon_log 0', `sm_pug_log_secret "${secret}"`, 'sv_rcon_log 1',
    ]);
    expect(logLines(server({ log_secret: secret }), '203.0.113.5:27500', false)).toEqual(['logaddress_add 203.0.113.5:27500']);
    expect(logLines(server(), '203.0.113.5:27500')).toEqual(['logaddress_add 203.0.113.5:27500']);
    expect(logLines(server({ log_secret: secret }), undefined)).toEqual([]);
    expect(logLines(server({ log_secret: secret }), 'bad address; quit')).toEqual([]);
  });
});

describe('connectLine', () => {
  it('is the console line, password before connect', () => {
    expect(connectLine(server(), 'abc123xy')).toBe('password abc123xy; connect 203.0.113.9:27016');
  });
  it('refuses a password outside [a-z0-9]', () => {
    expect(() => connectLine(server(), 'a/b')).toThrow(/password/);
  });
});
