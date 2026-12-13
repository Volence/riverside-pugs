import type { DB } from './db.js';
import { getSetting } from './settings.js';
import { publishAdminEvent, type AdminEvent } from './adminFeed.js';
import { fetchSteamAliases } from './steamAliases.js';
import { resolveAlias } from './aliases.js';
import { getPlayer } from './players.js';
import { allTypedLines, rankFor, sharedWords, styleCounts, styleSpace, type StyleCounts } from './chatStyle.js';
import { activeBanAt, isNewAccount } from './fingerprintSigns.js';
import { isFingerprintDismissed, openPeople, personOf, steamMembersOf } from './evaderPeople.js';

/**
 * The chat style check, run once per ended match beside the press
 * fingerprint (the end-of-match sweep, src/server.ts). Model and the numbers
 * behind these limits: src/chatStyle.ts.
 *
 * For each new player in the match with CHAT_STYLE_MIN_LINES typed lines on
 * record: rank every account with CHAT_STYLE_FIELD_LINES lines by chat style.
 * A member of an open person in the top CHAT_STYLE_TOP is a chat style match:
 * a mod channel post, nothing done to the account. It pings when the same
 * account already has a press fingerprint alert for the same person, since
 * the two signals are independent (TRUTH's alts pressed like shove but typed
 * like TRUTH). Alert only, by design: a style match is "types like", and an
 * honest account lands one in about 1 in 20.
 *
 * Each (account, person) fires once. "Not them" on the Known evaders card
 * (fingerprint_dismissals) silences the pair for this check too.
 */

/** Typed lines a new account needs before it is checked. Measured at 36. */
export const CHAT_STYLE_MIN_LINES = 30;
/** Typed lines an account needs to be in the field it is ranked against. */
export const CHAT_STYLE_FIELD_LINES = 30;
/** A person's member this high in the ranking is a match. */
export const CHAT_STYLE_TOP = 3;

export type ChatStyleMode = 'off' | 'alert';

export function chatStyleMode(db: DB): ChatStyleMode {
  return getSetting(db, 'evader_chat_style') === 'alert' ? 'alert' : 'off';
}

/** The players of this match the check looks at: as the fingerprint's
 *  candidatesOf (no member of any person, no ban or hold, new), read from the
 *  roster since a quiet survivor has chat but maybe no infected presses. */
function candidates(db: DB, matchId: number, at: Date): string[] {
  const ids = (db.prepare('SELECT DISTINCT player_id FROM match_players WHERE match_id = ? ORDER BY player_id').all(matchId) as { player_id: string }[])
    .map((r) => r.player_id);
  // Every account folded into the same canonical one, both directions: a
  // canonical account whose alias is the recorded member is that person too.
  const family = (id: string): string[] => {
    const canon = resolveAlias(db, id);
    const aliases = (db.prepare('SELECT steamid FROM player_aliases WHERE canonical_id = ?').all(canon) as { steamid: string }[]).map((r) => r.steamid);
    return [id, canon, ...aliases];
  };
  return ids.filter((id) =>
    !family(id).some((f) => personOf(db, 'steam', f))
    && !activeBanAt(db, id, at) && isNewAccount(db, id, at));
}

/** n-gram counts per account, kept between checks while its line count is
 *  unchanged: counting is most of a check's ~1 s, and most accounts have not
 *  typed since the last one. In memory only, rebuilt after a restart. */
const countCache = new Map<string, { n: number; counts: StyleCounts }>();

function cachedCounts(id: string, lines: readonly string[]): StyleCounts {
  const hit = countCache.get(id);
  if (hit && hit.n === lines.length) return hit.counts;
  const counts = styleCounts(lines);
  countCache.set(id, { n: lines.length, counts });
  return counts;
}

export interface ChatStyleOutcome {
  matchId: number; steamid: string; personId: number; rank: number; member: string; alsoFingerprint: boolean;
}

type Publish = (e: AdminEvent) => void;

export function checkMatchChatStyle(db: DB, matchId: number, now = new Date(), publish: Publish = publishAdminEvent): ChatStyleOutcome[] {
  if (chatStyleMode(db) === 'off') return [];
  const people = openPeople(db).map((p) => ({ id: p.id, label: p.label, members: new Set(steamMembersOf(db, p.id).map((m) => resolveAlias(db, m))) }));
  if (people.length === 0) return [];
  const cands = candidates(db, matchId, now).map((id) => resolveAlias(db, id));
  if (cands.length === 0) return [];
  const lines = allTypedLines(db);
  const checked = cands.filter((id) => (lines.get(id)?.length ?? 0) >= CHAT_STYLE_MIN_LINES);
  if (checked.length === 0) return [];

  const counts = new Map<string, StyleCounts>();
  for (const [id, ls] of lines) if (ls.length >= CHAT_STYLE_FIELD_LINES || checked.includes(id)) counts.set(id, cachedCounts(id, ls));
  const space = styleSpace(counts);
  const out: ChatStyleOutcome[] = [];
  for (const steamid of checked) {
    const ranked = rankFor(space, steamid);
    const top = ranked.slice(0, CHAT_STYLE_TOP);
    for (const person of people) {
      const at = top.findIndex((r) => person.members.has(r.id));
      if (at < 0) continue;
      if (isFingerprintDismissed(db, steamid, person.id)) continue;
      const done = db.prepare('SELECT 1 FROM chat_style_alerts WHERE steamid = ? AND person_id = ?').get(steamid, person.id);
      if (done) continue;
      const member = top[at].id;
      const shared = sharedWords(space, steamid, member);
      const alsoFingerprint = db.prepare('SELECT 1 FROM fingerprint_alerts WHERE steamid = ? AND person_id = ? LIMIT 1')
        .get(steamid, person.id) !== undefined;
      const n = lines.get(steamid)!.length;
      db.prepare(
        `INSERT OR IGNORE INTO chat_style_alerts (steamid, person_id, rank, score, member, lines, field, shared_json, match_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(steamid, person.id, at + 1, top[at].score, member, n, ranked.length, JSON.stringify(shared), matchId, now.toISOString());
      publish({
        kind: 'chat_style_match', steamid, matchId, personId: person.id, personLabel: person.label,
        rank: at + 1, field: ranked.length, member, memberName: getPlayer(db, member)?.name ?? member,
        lines: n, shared, alsoFingerprint,
        nearest: ranked.slice(0, 5).map((r) => ({ steamid: r.id, evader: people.some((p) => p.members.has(r.id)) })),
      });
      out.push({ matchId, steamid, personId: person.id, rank: at + 1, member, alsoFingerprint });
    }
  }
  return out;
}

type FetchAliases = (steamid: string) => Promise<string[] | null>;

/** The sweep's entry point: a failure is logged with the match id and never
 *  reaches the sweep. Each post waits for the account's earlier Steam names
 *  (src/steamAliases.ts, up to 5 s) and goes out without them if Steam does
 *  not answer. Alerts are rare, so this is one request now and then. */
export function runChatStyleCheck(
  db: DB, matchId: number, now = new Date(), fetchAliases: FetchAliases = (id) => fetchSteamAliases(id),
): ChatStyleOutcome[] {
  try {
    const held: AdminEvent[] = [];
    const out = checkMatchChatStyle(db, matchId, now, (e) => held.push(e));
    for (const e of held) {
      const id = e.kind === 'chat_style_match' ? e.steamid : null;
      void (id ? fetchAliases(id).catch(() => null) : Promise.resolve(null))
        .then((names) => publishAdminEvent(e.kind === 'chat_style_match' && names ? { ...e, steamNames: names } : e))
        .catch((err) => console.error(`[chatstyle] could not post a chat style match for match ${matchId}:`, err));
    }
    return out;
  } catch (err) {
    console.error(`[chatstyle] chat style check failed for match ${matchId}:`, err);
    return [];
  }
}
