import type { DB } from '../db.js';
import type { JoinSource } from '../queueMode.js';
import type { MessagePayload } from './transport.js';

/**
 * The ranked guard's word to a Discord joiner (the Unranked queue, 2026-12-08).
 *
 * When ranked reaches unranked_ranked_guard, everyone in both queues is taken
 * out of Unranked (Matchmaker.applyRankedGuard). Someone who joined Unranked
 * on the site sees the notice there; someone who pressed Join Unranked on
 * Discord may never open the site, so they get this DM instead. Nobody else
 * is messaged: a site joiner already has the notice, and an unlinked player
 * has no Discord to write to.
 */
export function guardDmPayload(rankedCount: number): MessagePayload {
  return {
    content: `You were taken out of the unranked queue: the ranked queue is at ${rankedCount}/8 and about to pop, and you are in it. If ranked falls back without popping, you can join unranked again.`,
    embeds: [],
    components: [],
    mentionUserIds: [],
  };
}

/** DM each guarded player who joined Unranked from Discord and has a linked
 *  Discord. A refused DM (closed DMs, left the server) is logged and skipped,
 *  never stopping the others. Returns how many were sent. */
export async function dmGuarded(
  db: DB,
  dm: (userId: string, p: MessagePayload) => Promise<void>,
  removed: { steamid: string; source: JoinSource }[],
  rankedCount: number,
): Promise<number> {
  const discordOf = db.prepare('SELECT discord_id FROM players WHERE steamid = ?');
  let sent = 0;
  for (const r of removed) {
    if (r.source !== 'discord') continue;
    const userId = (discordOf.get(r.steamid) as { discord_id: string | null } | undefined)?.discord_id;
    if (!userId) continue;
    try {
      await dm(userId, guardDmPayload(rankedCount));
      sent++;
    } catch (err) {
      console.error(`[discord] the ranked guard DM to ${userId} failed:`, err);
    }
  }
  return sent;
}
