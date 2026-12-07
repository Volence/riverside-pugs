/**
 * An account's earlier Steam names, from the public community endpoint
 * (steamcommunity.com/profiles/<id>/ajaxaliases: JSON, no api key). Steam
 * keeps the last ten or so.
 *
 * Shown to staff on a chat style match (src/chatStyleCheck.ts) and never
 * scored: the owner caught TRUTH's third account by reading this list
 * (2026-12-06), but matching its words automatically was measured the same
 * day and does not work. Over 300 accounts' histories it found one word
 * ("dip") across all of the known alts, while 8 honest account and evader
 * pairs shared 2+ rare words, mostly players typing an evader's name in chat.
 *
 * Best effort: a private profile, a rate limit or a timeout gives null, never
 * a throw.
 */

type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

export const STEAM_ALIAS_TIMEOUT_MS = 5000;
/** Names shown in a post. */
export const STEAM_ALIAS_SHOWN = 8;

export async function fetchSteamAliases(steamid: string, fetchFn: FetchFn = fetch): Promise<string[] | null> {
  if (!/^\d{17}$/.test(steamid)) return null;
  try {
    const res = await fetchFn(`https://steamcommunity.com/profiles/${steamid}/ajaxaliases`, {
      signal: AbortSignal.timeout(STEAM_ALIAS_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    const body: unknown = await res.json();
    if (!Array.isArray(body)) return null;
    return body
      .map((a) => (a && typeof a === 'object' && typeof (a as { newname?: unknown }).newname === 'string'
        ? (a as { newname: string }).newname.trim() : ''))
      .filter((n) => n.length > 0)
      .slice(0, STEAM_ALIAS_SHOWN);
  } catch {
    return null;
  }
}
