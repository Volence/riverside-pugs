import type { DB } from './db.js';
import { getPlayer } from './players.js';
import { getSetting } from './settings.js';
import type { GuildMembership } from './discord/membership.js';
import { activeRankedBlock, rankedBlockMessage } from './rankedBlocks.js';

/** Why a player may not queue yet, beyond bans and timeouts. */
export type QueueBlock = 'link_discord' | 'join_discord';

export const QUEUE_BLOCK_MESSAGE: Record<QueueBlock, string> = {
  link_discord: 'link your Discord account first',
  join_discord: 'join the Riverside Discord server first',
};

/**
 * The Discord requirement for queueing: a linked account that is in the server.
 * Off when Discord is not configured at all (nobody could satisfy it) or the
 * require_discord_to_queue setting is off. Unknown membership allows.
 */
export function makeQueueGate(db: DB, discordEnabled: boolean, membership: GuildMembership) {
  return (steamid: string): QueueBlock | null => {
    if (!discordEnabled || getSetting(db, 'require_discord_to_queue') !== '1') return null;
    const player = getPlayer(db, steamid);
    if (!player?.discord_id) return 'link_discord';
    return membership.isMember(player.discord_id) === false ? 'join_discord' : null;
  };
}

/**
 * Whether a player may join the Unranked queue, beyond the rules every queue
 * shares (bans, timeouts, makeQueueGate): a reason when not, null when they
 * may. Every Unranked join path goes through it: the site, the Discord
 * button, requeue after a match or an abort, and the put-back after a failed
 * pop. Always null today. It is the one place the two planned rules plug in
 * (spec "Who may join"): "new players only" (fewer than N completed ranked
 * PUGs, a setting, off now), and a staff "barred from Unranked" flag per
 * player, with a reason, set from the admin player page.
 */
export function unrankedJoinBlock(_db: DB, _steamid: string): string | null {
  return null;
}

/**
 * Whether a player may join the ranked queue, beyond the rules every queue
 * shares (bans, timeouts, makeQueueGate): a reason when staff blocked them
 * from ranked (src/rankedBlocks.ts), null when they may. Every ranked join
 * path goes through it: the site, the Discord button, duo partner checks,
 * requeue after a match or an abort, and the put-back after a failed pop.
 */
export function rankedJoinBlock(db: DB, steamid: string, now = new Date()): string | null {
  const block = activeRankedBlock(db, steamid, now);
  return block ? rankedBlockMessage(block) : null;
}
