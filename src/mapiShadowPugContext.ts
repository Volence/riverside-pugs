import type { Statement } from 'better-sqlite3';
import type { DB } from './db.js';
import type { Dump } from './dumpParse.js';
import type { ShadowContext } from './mapiShadowCompare.js';
import type { ShadowSlotKey } from './mapiShadowIngest.js';

/**
 * The read-only lookup the Mod API shadow ingest uses to learn what PUG
 * already knows about an upload slot (match, attempt, map ordinal, half):
 * the map PUG expects there, the result the completion dump left behind,
 * and the balance inventory sighted for that half.
 *
 * It never mutates PUG state, and that is checked, not promised: every
 * statement is prepared once in makePugShadowContext and refused unless
 * SQLite itself reports it read-only (better-sqlite3 `Statement.readonly`).
 * A later edit that turns one of them into a write fails at server start,
 * before any upload is served. The lookup holds no other handle: nothing it
 * returns is written back, and the shadow reports built from it are stored
 * only in the shadow store's own file (src/mapiShadowStore.ts).
 *
 * Sources, all existing tables, none of them altered:
 *
 *   expectedMap   match_maps (written once at completion from the dump), else
 *                 match_live_maps (the UDP feed's finished maps), else the
 *                 campaign's planned map list (`plannedMaps`, the booking),
 *                 else match_live.current_map when the ordinal is the map in
 *                 play (finished maps so far == ordinal). No source: the
 *                 lookup answers null and the upload is refused (404).
 *   dump          for a completed match, the dump as PUG persisted it:
 *                 matches (winner, totals), match_maps (map scores) and
 *                 match_players (roster and the five dump counters). The raw
 *                 dump text is not kept, so skill rows are not rebuilt
 *                 (skillDetect false, skills empty) and nonce/state are
 *                 absent. Null for a match not completed.
 *   inventory     the balance patch sighted for that round:
 *                 match_rounds.sighted_patch_id (else patch_id) ->
 *                 balance_patches.inputs_json. Null when the round has none.
 *
 * Not known to PUG today, left undefined: expectedBuild (the release sha a
 * box should run) and expectedMatchConfig. PUG has no attempt counter either;
 * the uploader's attempt only names the slot.
 */

export type PugShadowContext = Omit<ShadowContext, 'matchId' | 'attempt' | 'mapOrdinal' | 'half'>;

export interface PugShadowContextOptions {
  /** The campaign's maps in play order (the booking's plan), when known.
   *  src/server.ts passes the campaign registry; it must not write. */
  plannedMaps?: (campaign: string) => readonly string[] | undefined;
}

const SQL = {
  match: 'SELECT id, state, campaign, winner, team_a_score, team_b_score FROM matches WHERE id = ?',
  maps: 'SELECT ordinal, map, team_a_score, team_b_score FROM match_maps WHERE match_id = ? ORDER BY ordinal',
  liveMaps: 'SELECT ordinal, map FROM match_live_maps WHERE match_id = ? ORDER BY ordinal',
  liveNow: 'SELECT current_map FROM match_live WHERE match_id = ?',
  players: `SELECT player_id, team, si_damage, si_kills, common_kills, ff_dealt, revives, joined_map
            FROM match_players WHERE match_id = ? ORDER BY player_id`,
  inventory: `SELECT p.inputs_json FROM match_rounds r
              JOIN balance_patches p ON p.id = COALESCE(r.sighted_patch_id, r.patch_id)
              WHERE r.match_id = ? AND r.ordinal = ? AND r.half = ?`,
} as const;

interface MatchRow { id: number; state: string; campaign: string; winner: 'a' | 'b' | 'draw' | null; team_a_score: number; team_b_score: number }
interface MapRow { ordinal: number; map: string; team_a_score: number; team_b_score: number }
interface PlayerRow { player_id: string; team: 'a' | 'b'; si_damage: number; si_kills: number; common_kills: number; ff_dealt: number; revives: number; joined_map: number }

function parseInventory(json: string | null | undefined): Record<string, string> | null {
  if (!json) return null;
  try {
    const v: unknown = JSON.parse(json);
    if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
    const out: Record<string, string> = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) if (typeof x === 'string') out[k] = x;
    return out;
  } catch {
    return null; // an unreadable inventory is no inventory; never a reason to fail an upload
  }
}

export function makePugShadowContext(db: DB, opts: PugShadowContextOptions = {}): (key: ShadowSlotKey) => PugShadowContext | null {
  const stmt = Object.fromEntries(Object.entries(SQL).map(([name, sql]) => {
    const s = db.prepare(sql);
    if (!s.readonly) throw new Error(`mapi shadow pugContext: statement '${name}' is not read-only; the shadow ingest never writes PUG state`);
    return [name, s];
  })) as Record<keyof typeof SQL, Statement<unknown[]>>;

  return (key) => {
    const match = stmt.match.get(key.matchId) as MatchRow | undefined;
    if (!match) return null;

    const maps = stmt.maps.all(key.matchId) as MapRow[];
    const liveMaps = stmt.liveMaps.all(key.matchId) as { ordinal: number; map: string }[];
    let expectedMap: string | null =
      maps.find((m) => m.ordinal === key.mapOrdinal)?.map
      ?? liveMaps.find((m) => m.ordinal === key.mapOrdinal)?.map
      ?? opts.plannedMaps?.(match.campaign)?.[key.mapOrdinal]
      ?? null;
    if (!expectedMap && liveMaps.length === key.mapOrdinal) {
      const now = stmt.liveNow.get(key.matchId) as { current_map: string | null } | undefined;
      expectedMap = now?.current_map || null;
    }
    if (!expectedMap) return null; // PUG knows the match but no map for this ordinal

    // The dump as persisted. Only for a completed match, and only when the
    // map rows are the dump's own list (ordinals 0..n-1), because the compare
    // indexes dump.maps by ordinal.
    let dump: Dump | null = null;
    if (match.state === 'completed' && match.winner && maps.length > 0 && maps.every((m, i) => m.ordinal === i)) {
      const players = stmt.players.all(key.matchId) as PlayerRow[];
      dump = {
        matchId: match.id,
        maps: maps.map((m) => ({ map: m.map, a: m.team_a_score, b: m.team_b_score })),
        players: players.map((p) => ({
          steamid: p.player_id, team: p.team, joinedMap: p.joined_map,
          sidmg: p.si_damage, sikill: p.si_kills, ck: p.common_kills, ff: p.ff_dealt, rev: p.revives,
        })),
        skillDetect: false,
        skills: [],
        winner: match.winner,
        totalA: match.team_a_score,
        totalB: match.team_b_score,
      };
    }

    const inv = stmt.inventory.get(key.matchId, key.mapOrdinal, key.half) as { inputs_json: string | null } | undefined;
    return { expectedMap, dump, inventory: parseInventory(inv?.inputs_json) };
  };
}
