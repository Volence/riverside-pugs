/**
 * Saferoom Nights store: synchronous SQL helpers over saferoom_nights,
 * saferoom_games and saferoom_people (tables in src/db.ts; design in
 * docs/superpowers/specs/2026-12-07-saferoom-nights-design.md). No I/O here:
 * the runner, console lines, adoption and routes build on these.
 *
 * A night has one password and several games; each open game holds at most
 * one box (the 'saferoom' arm of open_server_holds). A person belongs to one
 * game of the night at a time; side NULL means unassigned.
 *
 * Every timestamp written here is ISO 8601 from JS (callers may inject `now`),
 * overriding the tables' datetime('now') defaults, so they compare as strings
 * and parse as UTC.
 */
import { randomInt } from 'node:crypto';
import type { ScoringRule } from '../healthRunMode.js';
import type { DB } from '../db.js';
import { NOT_HELD_SQL } from '../serverHolds.js';
import { settingNumber } from '../settings.js';

export type Side = 'a' | 'b';

export interface NightRow {
  id: number;
  started_by: string;
  started_at: string;
  ended_at: string | null;
  end_reason: string | null;
  password: string;
  voice_category_id: string | null;
  voice_meetup_id: string | null;
}

export interface GameRow {
  id: number;
  night_id: number;
  number: number;
  server_id: number | null;
  wanted_server_id: number | null;
  requested_at: string;
  ready_at: string | null;
  ended_at: string | null;
  end_reason: string | null;
  voice_a_id: string | null;
  voice_b_id: string | null;
  campaign: string | null;
  map_requested_at: string | null;
  first_side: Side;
  scoring_rule: ScoringRule;
  campaigns_played: number;
  empty_since: string | null;
  ending_at: string | null;
  /** When a human was first seen on the box; the empty timer waits for it. */
  seen_human_at: string | null;
}

export interface PersonRow {
  night_id: number;
  game_id: number;
  steamid: string;
  name: string | null;
  side: Side | null;
  seen_at: string | null;
}

/** Open games a night may have at once (setting, 1..6, default 4). */
export function maxGames(db: DB): number {
  return settingNumber(db, 'saferoom_max_games', 4, { min: 1, max: 6, integer: true });
}

const PASSWORD_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';
const PASSWORD_LEN = 8;

function newNightPassword(): string {
  let out = '';
  for (let i = 0; i < PASSWORD_LEN; i++) out += PASSWORD_ALPHABET[randomInt(PASSWORD_ALPHABET.length)];
  return out;
}

export function openNight(db: DB): NightRow | null {
  return (db.prepare('SELECT * FROM saferoom_nights WHERE ended_at IS NULL ORDER BY id DESC LIMIT 1')
    .get() as NightRow | undefined) ?? null;
}

function getNight(db: DB, id: number): NightRow | null {
  return (db.prepare('SELECT * FROM saferoom_nights WHERE id = ?').get(id) as NightRow | undefined) ?? null;
}

export function getGame(db: DB, id: number): GameRow | null {
  return (db.prepare('SELECT * FROM saferoom_games WHERE id = ?').get(id) as GameRow | undefined) ?? null;
}

export function openGames(db: DB, nightId: number): GameRow[] {
  return db.prepare('SELECT * FROM saferoom_games WHERE night_id = ? AND ended_at IS NULL ORDER BY number')
    .all(nightId) as GameRow[];
}

function insertGame(db: DB, nightId: number, wantedServerId: number | null, now: Date): GameRow {
  const id = Number(db.prepare(
    `INSERT INTO saferoom_games (night_id, number, wanted_server_id, requested_at)
     VALUES (?, (SELECT COALESCE(MAX(number), 0) + 1 FROM saferoom_games WHERE night_id = ?), ?, ?)`,
  ).run(nightId, nightId, wantedServerId, now.toISOString()).lastInsertRowid);
  return getGame(db, id)!;
}

/** Open a night with `games` games (at least 1, at most saferoom_max_games).
 *  Throws 'night_open' while another night is open. */
export function startNight(db: DB, by: string, games: number, now: Date = new Date()): NightRow {
  return db.transaction(() => {
    if (openNight(db)) throw new Error('night_open');
    const id = Number(db.prepare('INSERT INTO saferoom_nights (started_by, password, started_at) VALUES (?, ?, ?)')
      .run(by, newNightPassword(), now.toISOString()).lastInsertRowid);
    const wanted = Number.isFinite(games) ? Math.floor(games) : 1;
    const n = Math.max(1, Math.min(wanted, maxGames(db)));
    for (let i = 0; i < n; i++) insertGame(db, id, null, now);
    return getNight(db, id)!;
  })();
}

/** Add a game to an open night, numbered after every game it has had.
 *  Throws 'max_games' at the cap of open games, 'night_closed' if the night
 *  has ended. */
export function addGame(
  db: DB, nightId: number, wantedServerId: number | null = null, now: Date = new Date(),
): GameRow {
  return db.transaction(() => {
    const night = getNight(db, nightId);
    if (!night || night.ended_at) throw new Error('night_closed');
    if (openGames(db, nightId).length >= maxGames(db)) throw new Error('max_games');
    return insertGame(db, nightId, wantedServerId ?? null, now);
  })();
}

/** Give an open, boxless game this box. One UPDATE guarded in SQL: the box
 *  must be enabled, idle and held by nothing (NOT_HELD_SQL, which also rules
 *  out test realms), so two callers can never both win it. */
export function holdBox(db: DB, gameId: number, serverId: number): boolean {
  const info = db.prepare(
    `UPDATE saferoom_games SET server_id = ?
     WHERE id = ? AND ended_at IS NULL AND server_id IS NULL
       AND EXISTS (SELECT 1 FROM servers
                   WHERE id = ? AND status = 'idle' AND enabled = 1 AND ${NOT_HELD_SQL})`,
  ).run(serverId, gameId, serverId);
  return info.changes === 1;
}

/** End a game (no-op if already ended) and drop its people. */
export function endGame(
  db: DB, gameId: number, reason: 'staff' | 'empty' | 'night' | 'lost', now: Date = new Date(),
): void {
  db.transaction(() => {
    db.prepare('UPDATE saferoom_games SET ended_at = ?, end_reason = ? WHERE id = ? AND ended_at IS NULL')
      .run(now.toISOString(), reason, gameId);
    db.prepare('DELETE FROM saferoom_people WHERE game_id = ?').run(gameId);
  })();
}

/** End every open game of the night (reason 'night'), then the night. */
export function closeNight(db: DB, nightId: number, reason: 'staff' | 'empty', now: Date = new Date()): void {
  db.transaction(() => {
    for (const g of openGames(db, nightId)) endGame(db, g.id, 'night', now);
    db.prepare('UPDATE saferoom_nights SET ended_at = ?, end_reason = ? WHERE id = ? AND ended_at IS NULL')
      .run(now.toISOString(), reason, nightId);
  })();
}

/** Record who is on a game's box. New people join unassigned. Someone already
 *  in another game of the night moves here only while unassigned; a person
 *  with a side stays where the admin put them. */
export function seePeople(db: DB, gameId: number, seen: { steamid: string; name: string }[], now: Date): void {
  const game = getGame(db, gameId);
  if (!game || game.ended_at) return;
  const at = now.toISOString();
  const find = db.prepare('SELECT * FROM saferoom_people WHERE night_id = ? AND steamid = ?');
  const insert = db.prepare(
    'INSERT INTO saferoom_people (night_id, game_id, steamid, name, side, seen_at) VALUES (?, ?, ?, ?, NULL, ?)',
  );
  const update = db.prepare(
    'UPDATE saferoom_people SET game_id = ?, name = ?, seen_at = ? WHERE night_id = ? AND steamid = ?',
  );
  db.transaction(() => {
    for (const p of seen) {
      const row = find.get(game.night_id, p.steamid) as PersonRow | undefined;
      if (!row) insert.run(game.night_id, gameId, p.steamid, p.name, at);
      else if (row.game_id === gameId || row.side === null) update.run(gameId, p.name, at, game.night_id, p.steamid);
    }
  })();
}

/** Set a person's side (null = unassigned). With gameId, also put them in
 *  that open game of the night, adding them if never seen. Without it, the
 *  person must already be in a game. Returns false when nothing changed hands
 *  (unknown person, ended or foreign game). */
export function setSide(db: DB, nightId: number, steamid: string, side: Side | null, gameId?: number): boolean {
  return db.transaction(() => {
    if (gameId === undefined) {
      return db.prepare('UPDATE saferoom_people SET side = ? WHERE night_id = ? AND steamid = ?')
        .run(side, nightId, steamid).changes === 1;
    }
    const game = getGame(db, gameId);
    if (!game || game.ended_at || game.night_id !== nightId) return false;
    db.prepare(
      `INSERT INTO saferoom_people (night_id, game_id, steamid, side) VALUES (?, ?, ?, ?)
       ON CONFLICT (night_id, steamid) DO UPDATE SET game_id = excluded.game_id, side = excluded.side`,
    ).run(nightId, gameId, steamid, side);
    return true;
  })();
}

export function roster(db: DB, gameId: number): { a: string[]; b: string[]; unassigned: { steamid: string; name: string }[] } {
  const rows = db.prepare('SELECT * FROM saferoom_people WHERE game_id = ? ORDER BY rowid').all(gameId) as PersonRow[];
  return {
    a: rows.filter((r) => r.side === 'a').map((r) => r.steamid),
    b: rows.filter((r) => r.side === 'b').map((r) => r.steamid),
    unassigned: rows.filter((r) => r.side === null).map((r) => ({ steamid: r.steamid, name: r.name ?? r.steamid })),
  };
}

export function setScoringRule(db: DB, gameId: number, rule: ScoringRule): void {
  db.prepare('UPDATE saferoom_games SET scoring_rule = ? WHERE id = ? AND ended_at IS NULL').run(rule, gameId);
}

/** The campaign the admin picked, stamped with when it was requested. */
export function setCampaign(db: DB, gameId: number, slug: string, now: Date = new Date()): void {
  db.prepare('UPDATE saferoom_games SET campaign = ?, map_requested_at = ? WHERE id = ?')
    .run(slug, now.toISOString(), gameId);
}

/** A campaign finished: count it and swap who survives first next time. */
export function noteCampaignDone(db: DB, gameId: number): void {
  db.prepare(
    `UPDATE saferoom_games SET campaigns_played = campaigns_played + 1,
       first_side = CASE first_side WHEN 'a' THEN 'b' ELSE 'a' END
     WHERE id = ?`,
  ).run(gameId);
}

export function setEmptySince(db: DB, gameId: number, t: Date | null): void {
  db.prepare('UPDATE saferoom_games SET empty_since = ? WHERE id = ?').run(t ? t.toISOString() : null, gameId);
}

/** A human is on the box for the first time: from now on the empty timer runs. */
export function markSeenHuman(db: DB, gameId: number, now: Date): void {
  db.prepare('UPDATE saferoom_games SET seen_human_at = ? WHERE id = ? AND seen_human_at IS NULL').run(now.toISOString(), gameId);
}

/** The box lost its setup (it restarted onto its boot mode): set it up again. */
export function clearReady(db: DB, gameId: number): void {
  db.prepare('UPDATE saferoom_games SET ready_at = NULL WHERE id = ? AND ended_at IS NULL AND ending_at IS NULL').run(gameId);
}

/** The runner finished setting the box up. */
export function markReady(db: DB, gameId: number, now: Date): void {
  db.prepare('UPDATE saferoom_games SET ready_at = ? WHERE id = ?').run(now.toISOString(), gameId);
}

/** The runner has started ending this game (before it aborts a live match):
 *  from here on a go-live on its box is not the game's (saferoomGameOnServer).
 *  The reason is kept so a site restart mid-teardown can finish it. */
export function markEnding(
  db: DB, gameId: number, now: Date, reason: 'staff' | 'empty' | 'night' | 'lost' = 'staff',
): void {
  db.prepare('UPDATE saferoom_games SET ending_at = ?, end_reason = ? WHERE id = ? AND ending_at IS NULL AND ended_at IS NULL')
    .run(now.toISOString(), reason, gameId);
}

/** The open game holding this box, once it is ready (set up by the runner)
 *  and not being ended. */
export function saferoomGameOnServer(db: DB, serverId: number): GameRow | null {
  return (db.prepare(
    `SELECT * FROM saferoom_games
     WHERE server_id = ? AND ended_at IS NULL AND ending_at IS NULL AND ready_at IS NOT NULL ORDER BY id DESC LIMIT 1`,
  ).get(serverId) as GameRow | undefined) ?? null;
}
