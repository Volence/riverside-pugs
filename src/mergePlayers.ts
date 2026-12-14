import type { DB } from './db.js';
import { addAlias } from './aliases.js';
import { recomputeSeasonRatings } from './rating.js';
import { publishAdminEvent } from './adminFeed.js';
import { foldTicket, hasStaffFlag, holdFeedAbout, reseedOrphanedTickets } from './tickets/store.js';
import { publishTicketSignal } from './tickets/signals.js';
import { closeHoldsForMerge } from './altHolds.js';
import { publishBanChange } from './banEvents.js';

/**
 * Fold one Steam account into another, as if the second had always been the
 * only one.
 *
 * Written for match 65 (2026-09-20), where one player was on the server under
 * two accounts. Both were rostered on the same team in four matches, both were
 * rated, and his side was scored as five-a-side each time, which moved the
 * rating of everyone in those matches and not just his. Correcting that is
 * what the recompute at the end is for: ratings are sequential, so fixing a
 * roster four matches back changes every rating computed since.
 *
 * Everything runs in one transaction. A half-merged player is worse than an
 * unmerged one: `from` would still hold rows nothing points at, and the
 * recompute would build a season from a roster that is neither shape.
 */

/** Tables holding a steamid in a column that cannot collide, so the rows can
 *  simply be rewritten. A player id here is a reference, not part of a key. */
const PLAIN: [table: string, column: string][] = [
  ['match_chat', 'steamid'],
  ['server_chat', 'steamid'],
  ['server_chat', 'sent_by'],
  // A whisper target. On a team or all row to_value is a team number or
  // NULL, which never equals a SteamID64, so a plain rewrite is safe.
  ['server_chat', 'to_value'],
  ['match_live_events', 'actor'],
  ['match_live_events', 'target'],
  // Data feeds (src/dataFeeds.ts): who an infected life belonged to and who
  // ended it, and who put a survivor down. None of these keys on the player.
  ['match_si_lives', 'steamid'],
  ['match_si_lives', 'killer'],
  ['match_survivor_downs', 'attacker'],
  ['admin_actions', 'target'],
  ['bans', 'player_id'],
  ['ranked_blocks', 'player_id'],
  // Abandon rating: the member of staff who restored a loss. The quitter
  // column is KEYED below.
  ['match_abandons', 'restored_by'],
  ['appeals', 'steamid'],
  ['appeals', 'asked_by'],
  ['appeal_messages', 'author'],
  ['appeals', 'decided_by'],
  ['player_notes', 'player_id'],
  ['penalties', 'player_id'],
  ['reports', 'reporter_id'],
  ['reports', 'target_id'],
  ['integrity_rounds', 'steamid'],
  ['integrity_clips', 'steamid'],
  ['ticket_reports', 'reporter_id'],
  ['ticket_events', 'actor_id'],
  ['tickets', 'claimed_by'],
  ['tickets', 'opened_by'],
  ['tickets', 'closed_by'],
  ['ticket_threads', 'reporter_id'],
  ['ticket_messages', 'author_player_id'],
  ['ticket_messages', 'removed_by'],
  // Evidence. None of it has a foreign key, so leaving it behind never
  // failed: it just stayed on an id with no player row and no admin page.
  ['integrity_flags', 'steamid'],
  ['input_bursts', 'steamid'],
  ['input_detections', 'steamid'],
  ['input_stalls', 'steamid'],
  ['si_kills', 'steamid'],
  ['signon_drops', 'steamid'],
  ['match_pauses', 'called_by'],
  // The losing account's open link is closed first, below: the survivor
  // inherits the record of it, not the link.
  ['discord_link_history', 'steamid'],
  // Reviews of the file. The steamid moves; so does the reviewer, for the
  // case where a member of staff was themselves merged.
  ['player_reviews', 'steamid'],
  ['player_reviews', 'reviewed_by'],
  // A half-written report follows the surviving account rather than staying
  // on the one merged away: the candidate button's handler checks the
  // pending row's reporter_id against whoever pressed it, and a draft left
  // pointing at the losing account would tell the survivor the pick is not
  // theirs to make.
  ['pending_reports', 'reporter_id'],
  // In-game /mod calls, both sides and whoever handled one. No foreign key,
  // so nothing fails if they are left behind; they move so the call history
  // reads on the survivor.
  ['mod_calls', 'caller_steamid'],
  ['mod_calls', 'target_steamid'],
  ['mod_calls', 'handled_by_steamid'],
  // Shared HUDs and crosshairs follow their author. The per-player cap is
  // checked only when sharing, so a merged account may end up over it; that
  // is allowed. deleted_by moves too, for a merged member of staff.
  ['community_entries', 'author_id'],
  ['community_entries', 'deleted_by'],
  // Replay drills follow whoever made them, so the hourly limit counts the
  // merged account's drills against the survivor.
  ['practice_drills', 'created_by'],
  // Practice leases follow their owner, so the one-open-lease rule and the
  // hourly limit see the merged account's leases on the survivor, and the
  // survivor can still end a lease the other account opened.
  ['practice_leases', 'owner_player_id'],
  // The rename digest's queue. The chain it posts is read off the survivor's
  // name history, which by then holds both accounts' names.
  ['player_name_digest', 'steamid'],
  // Teams (src/teams/teams.ts) follow the person. Where both accounts were
  // active on one team, or both invited to one, the alt's row is closed first
  // (in the transaction below), so one person never holds two places on a
  // roster. The captaincy, if either held it, ends up on the survivor.
  ['teams', 'captain_steamid'],
  ['teams', 'created_by'],
  ['team_members', 'steamid'],
  ['team_invites', 'steamid'],
  ['team_invites', 'invited_by'],
  // Bookings (src/bookings/bookings.ts) follow the person: the booking they
  // made, the side they captain, what they did on it, a cancel they made.
  ['bookings', 'created_by'],
  ['bookings', 'cancelled_by'],
  ['booking_sides', 'captain_steamid'],
  ['booking_people', 'added_by'],
  ['booking_events', 'actor'],
  // Who invited a caster to a booking, per side.
  ['booking_casters', 'invited_by_a'],
  ['booking_casters', 'invited_by_b'],
  // Scrim board posts and accepts (src/scrims/scrims.ts) follow their
  // captain, same as a booking side.
  ['scrim_posts', 'captain_steamid'],
  ['scrim_accepts', 'captain_steamid'],
  // A private scrim review (plan 2) follows the captain who wrote it.
  ['scrim_reviews', 'reviewer'],
  // Who made a scrim block. The blocker and target columns are moved by
  // hand below: they sit inside the blocks' unique pair indexes.
  ['scrim_blocks', 'created_by'],
  // Events (src/events/events.ts) follow the person: the organizer and the
  // audit actor, like a booking's creator and booking_events.actor.
  ['events', 'organizer_steamid'],
  ['event_log', 'actor'],
  // Entries (tournaments plan T1b writes them): who registered one, and a
  // place on an entry's roster. Where both accounts hold a live place on one
  // entry, the alt's is closed first (below), as for team_members.
  ['event_entries', 'registered_by'],
  ['event_entries', 'checked_in_by'],
  // A draft entry's captain (drafts plan D2a), like booking_sides' captain.
  ['event_entries', 'captain_steamid'],
  ['event_entry_players', 'steamid'],
  // Draft signups and captaincy offers (drafts plan D1, src/events/drafts.ts).
  // Where both accounts hold an active signup for one event, the alt's is
  // closed first (below), as for event_entry_players.
  ['draft_signups', 'steamid'],
  ['draft_captain_offers', 'steamid'],
  // Reschedule proposals (tournaments plan T4, src/events/schedule.ts): the
  // captain who proposed a time and the one who answered it, like event_log's
  // actor. responded_by has no foreign key (staff answer too) but follows the
  // person the same way.
  ['event_reschedules', 'proposed_by'],
  ['event_reschedules', 'responded_by'],
  // Keep this team (drafts plan D3b, src/events/keepTeam.ts): the captain who
  // pressed Keep. The four in players_json are rewritten by hand below.
  ['draft_keeps', 'captain_steamid'],
  // Bench stand-ins (drafts plan D3a, src/events/standins.ts): the player
  // stood in for, who asked, who filled it, and who was offered it. Where both
  // accounts have an open request on one entry, the alt's is closed first
  // (below): draft_standins_open allows one per (entry, player). An offer's
  // open index is per request, so moving its steamid cannot collide.
  ['draft_standins', 'out_steamid'],
  ['draft_standins', 'requested_by'],
  ['draft_standins', 'filled_by'],
  ['draft_standin_offers', 'steamid'],
];

/** Tables where the steamid is part of the primary key, so `from` and `into`
 *  can already both be present. The row is moved when the slot is free and
 *  dropped when it is not: for scratch and per-round tables the surviving row
 *  is as good as the one discarded, and the two that need their numbers added
 *  up instead are handled before this runs. */
const KEYED: [table: string, column: string][] = [
  ['match_live_players', 'player_id'],
  // Caster studio state: one row per caster; the surviving account's wins.
  ['cast_studios', 'caster_steamid'],
  ['match_live_map_stats', 'player_id'],
  // Per-round deltas (balance analytics). Two accounts in one round is the
  // alt-account case itself; the survivor's row is kept, as for the rows above.
  ['match_round_stats', 'player_id'],
  ['match_readyup_players', 'player_id'],
  // Live scratch, like the rows above: if both accounts somehow have a row in
  // one match, the survivor's is as good as the one dropped.
  ['match_presence', 'steamid'],
  // "Your match was aborted" notices. Both accounts on one roster is the
  // alt-account case itself; the survivor's notice is kept.
  ['match_abort_notices', 'player_id'],
  // One abandon row per quitter per match (2026-10-10). Both accounts
  // quitting one match is the alt case itself; the survivor's row is kept.
  ['match_abandons', 'player_id'],
  // A handle per platform. Where both accounts have one, `into` keeps its own.
  ['player_links', 'player_id'],
  // Summed first, below, where both accounts were seen on one address.
  ['player_networks', 'player_id'],
  // A like per player per entry. Where both accounts liked one entry, one
  // like is kept. A like that lands on the survivor's own entry is dropped
  // after the KEYED pass.
  ['community_likes', 'player_id'],
  // Primary key (week_start, award, kind, player_id): a tie between the two
  // accounts on the same award collapses into one row.
  ['weekly_awards', 'player_id'],
  // A triple skeet is keyed on the moment it happened, so if both accounts
  // somehow logged the same match/map/half/tMs (impossible in practice, one
  // human hit the burst), the survivor's row is kept and the other dropped.
  ['skeet_streaks', 'player_id'],
  // Highlight clips (src/clips.ts): keyed on the same moment as skeet_streaks, same rule.
  ['clips', 'player_id'],
  // Name history (src/playerNames.ts). A name is one row per match, so where
  // both accounts played one match under one name, that is one use, and the
  // alt's other names join the survivor's history. The scratch tables follow
  // the same rule; for the latest in-game name the survivor keeps its own.
  ['player_name_uses', 'steamid'],
  ['match_name_sightings', 'steamid'],
  ['player_ingame_last', 'steamid'],
  // One place per person per booking. Where both accounts were in one booking
  // (on one side or on both), the survivor's row is kept.
  ['booking_people', 'steamid'],
  // One invite per caster per booking. Where both accounts were invited to one
  // booking, the survivor's row (and its halves) is kept.
  ['booking_casters', 'caster_steamid'],
  // One opt-out per type; where both accounts set one, the survivor's stands.
  ['notification_prefs', 'steamid'],
  // One answer per player per keep (drafts plan D3b). Where both accounts
  // answered one keep, the survivor's answer stands and the alt's is dropped.
  ['draft_keep_answers', 'steamid'],
  // Data feeds (src/dataFeeds.ts). A down is keyed on the survivor and the
  // moment; a funnel row on the player, map, stage and second; pack status on
  // the player. Where both accounts hold one, the survivor's is kept.
  ['match_survivor_downs', 'steamid'],
  ['match_connect_funnel', 'steamid'],
  ['player_pack_status', 'steamid'],
];

/** A merge that cannot be done because of what was asked for, as opposed to
 *  a fault. Routes turn this into a 400 and let everything else be a 500, so
 *  a programming error is never disguised as bad input. */
export class MergeError extends Error {}

/** Every (table, column) pair the merge rewrites when folding `from` into
 *  `into`: PLAIN and KEYED, plus the tables handled by hand because their key
 *  or their arithmetic does not fit either list. A test enumerates every
 *  foreign key that actually points at players and checks it against this,
 *  so a table added later without being taught to the merge fails loudly
 *  instead of throwing at merge time on whoever happens to hold a row in it. */
export const MERGE_HANDLED_PLAYER_COLUMNS: [table: string, column: string][] = [
  ...PLAIN,
  ...KEYED,
  ['match_players', 'player_id'],
  ['match_player_stats', 'player_id'],
  ['player_ratings', 'player_id'],
  ['rating_history', 'player_id'],
  ['player_aliases', 'canonical_id'],
  ['twitch_status', 'player_id'],
  ['endorsements', 'from_id'],
  ['endorsements', 'to_id'],
  ['player_steam_signals', 'steamid'],
  ['steam_signal_alerts', 'player_id'],
  // By hand in the ticket block: two open tickets about one player cannot
  // simply be repointed, tickets_one_open would refuse the second.
  ['tickets', 'target_id'],
  ['ticket_access', 'steamid'],
  ['scrim_blocks', 'blocker_steamid'],
  ['scrim_blocks', 'target_steamid'],
];

export interface MergePlan {
  from: string;
  into: string;
  /** Matches the losing account was rostered in. */
  matchesMoved: number;
  /** Matches where BOTH accounts were rostered, whose rows were summed. */
  matchesCollapsed: number;
  rowsByTable: Record<string, number>;
  seasons: number[];
}

export function mergePlayers(
  db: DB,
  opts: {
    from: string; into: string; dryRun?: boolean; by?: string;
    /** config.adminSteamIds: who a ticket that becomes restricted is given to. */
    adminSteamIds?: string[];
  },
): MergePlan {
  const { from, into } = opts;
  if (from === into) throw new MergeError('from and into are the same account');
  for (const id of [from, into]) {
    if (!db.prepare('SELECT 1 FROM players WHERE steamid = ?').get(id)) {
      throw new MergeError(`player not found: ${id}`);
    }
  }

  const count = (sql: string, ...args: unknown[]): number =>
    (db.prepare(sql).get(...args) as { n: number }).n;

  const rowsByTable: Record<string, number> = {};
  const note = (table: string, n: number): void => {
    if (n > 0) rowsByTable[table] = (rowsByTable[table] ?? 0) + n;
  };

  for (const [table, column] of [...PLAIN, ...KEYED]) {
    note(table, count(`SELECT COUNT(*) AS n FROM ${table} WHERE ${column} = ?`, from));
  }
  note('match_players', count('SELECT COUNT(*) AS n FROM match_players WHERE player_id = ?', from));
  note('match_player_stats', count('SELECT COUNT(*) AS n FROM match_player_stats WHERE player_id = ?', from));
  note('player_ratings', count('SELECT COUNT(*) AS n FROM player_ratings WHERE player_id = ?', from));
  note('rating_history', count('SELECT COUNT(*) AS n FROM rating_history WHERE player_id = ?', from));
  note('endorsements', count('SELECT COUNT(*) AS n FROM endorsements WHERE from_id = ? OR to_id = ?', from, from));
  note('twitch_status', count('SELECT COUNT(*) AS n FROM twitch_status WHERE player_id = ?', from));
  note('player_steam_signals', count('SELECT COUNT(*) AS n FROM player_steam_signals WHERE steamid = ?', from));
  note('steam_signal_alerts', count('SELECT COUNT(*) AS n FROM steam_signal_alerts WHERE player_id = ?', from));
  note('scrim_blocks', count('SELECT COUNT(*) AS n FROM scrim_blocks WHERE blocker_steamid = ? OR target_steamid = ?', from, from));
  // A keep the alt is one of the four of without being its captain (the
  // captain column is counted with PLAIN).
  note('draft_keeps', count('SELECT COUNT(*) AS n FROM draft_keeps WHERE captain_steamid != ? AND instr(players_json, ?) > 0', from, JSON.stringify(from)));

  const matchesMoved = count('SELECT COUNT(DISTINCT match_id) AS n FROM match_players WHERE player_id = ?', from);
  const matchesCollapsed = count(
    `SELECT COUNT(*) AS n FROM match_players a JOIN match_players b
       ON a.match_id = b.match_id AND a.player_id = ? AND b.player_id = ?`,
    from, into,
  );
  // Every season either account has a rating or a result in, because the
  // recompute has to replay all of them, not just the ones that collided.
  const seasons = (db.prepare(
    `SELECT DISTINCT season_id AS s FROM player_ratings WHERE player_id IN (?, ?)
     UNION
     SELECT DISTINCT m.season_id FROM matches m JOIN match_players mp ON mp.match_id = m.id
      WHERE mp.player_id IN (?, ?)
     ORDER BY s`,
  ).all(from, into, from, into) as { s: number }[]).map((r) => r.s);

  const plan: MergePlan = { from, into, matchesMoved, matchesCollapsed, rowsByTable, seasons };
  if (opts.dryRun) return plan;

  const owners = opts.adminSteamIds ?? [];
  let orphaned = 0;
  let unheld: string[] = [];
  db.transaction(() => {
    // 0. An alt hold between these two accounts is answered by this merge.
    //    Closed before bans move, or the alt's hold would land on the
    //    survivor and lock the main out.
    unheld = closeHoldsForMerge(db, from, into, opts.by ?? 'merge');
    // 1. Matches both accounts were rostered in: add the figures together and
    //    keep one row. Summing is right even though one row is usually a ghost
    //    that scored nothing, because which row that is varies: in match 65 it
    //    was the main, and the alt is the one that played.
    db.prepare(
      `UPDATE match_players AS keep SET
         si_damage    = keep.si_damage    + gone.si_damage,
         si_kills     = keep.si_kills     + gone.si_kills,
         common_kills = keep.common_kills + gone.common_kills,
         ff_dealt     = keep.ff_dealt     + gone.ff_dealt,
         revives      = keep.revives      + gone.revives,
         -- The earlier of the two: someone who was there from the start was
         -- there from the start, whichever account carried the row.
         joined_map   = MIN(keep.joined_map, gone.joined_map),
         connected_at = COALESCE(keep.connected_at, gone.connected_at),
         -- Rated if either row was. rated = 0 means the RCON dump never named
         -- that account (see completeMatch), which is what the ghost half of
         -- a two-account roster looks like; the person still played.
         rated          = MAX(keep.rated, gone.rated),
         unrated_reason = CASE WHEN MAX(keep.rated, gone.rated) = 1 THEN NULL
                               ELSE COALESCE(keep.unrated_reason, gone.unrated_reason) END
       FROM match_players AS gone
       WHERE gone.match_id = keep.match_id AND keep.player_id = ? AND gone.player_id = ?`,
    ).run(into, from);
    db.prepare(
      `DELETE FROM match_players WHERE player_id = ? AND match_id IN
         (SELECT match_id FROM match_players WHERE player_id = ?)`,
    ).run(from, into);
    db.prepare('UPDATE match_players SET player_id = ? WHERE player_id = ?').run(into, from);

    // 2. Per-stat rows: same idea, one key deeper.
    db.prepare(
      `UPDATE match_player_stats AS keep SET value = keep.value + gone.value
       FROM match_player_stats AS gone
       WHERE gone.match_id = keep.match_id AND gone.stat = keep.stat
         AND keep.player_id = ? AND gone.player_id = ?`,
    ).run(into, from);
    db.prepare(
      `DELETE FROM match_player_stats WHERE player_id = ? AND (match_id, stat) IN
         (SELECT match_id, stat FROM match_player_stats WHERE player_id = ?)`,
    ).run(from, into);
    db.prepare('UPDATE match_player_stats SET player_id = ? WHERE player_id = ?').run(into, from);

    // The losing account's Discord link dies with its player row, so its
    // history row is closed here. Left open, it would move to the survivor
    // below and claim a link the survivor never had.
    db.prepare(
      "UPDATE discord_link_history SET unlinked_at = ?, unlinked_by = 'merge' WHERE steamid = ? AND unlinked_at IS NULL",
    ).run(new Date().toISOString(), from);
    // Tickets ABOUT the merged account. tickets_one_open allows one open
    // ticket per player per flavour, so where both accounts have one the
    // alt's reports and history move into the main's and the empty shell
    // goes. Closed tickets cannot collide and are simply repointed.
    for (const restricted of [0, 1]) {
      const open = (id: string) => db.prepare("SELECT id FROM tickets WHERE target_id = ? AND restricted = ? AND status = 'open'")
        .get(id, restricted) as { id: number } | undefined;
      const gone = open(from);
      const keep = open(into);
      if (!gone || !keep) continue;
      foldTicket(db, gone.id, keep.id, 'merge');
    }
    db.prepare('UPDATE tickets SET target_id = ? WHERE target_id = ?').run(into, from);
    // Merging a player into a staff account makes a ticket about the alt a
    // ticket about staff. It stays ordinary (owner, 2026-09-22); what it must
    // not do any more is reach the admin feed, which the survivor may read.
    if (hasStaffFlag(db, into)) holdFeedAbout(db, into);
    // A merged account must never sit on the access list of a ticket that is
    // now about itself.
    db.prepare('UPDATE OR IGNORE ticket_access SET steamid = ? WHERE steamid = ?').run(into, from);
    db.prepare('DELETE FROM ticket_access WHERE steamid = ?').run(from);
    db.prepare('DELETE FROM ticket_access WHERE steamid = ? AND ticket_id IN (SELECT id FROM tickets WHERE target_id = ?)').run(into, into);
    // The tidy-up can take the last person off a list. Fill it again now,
    // while it is still one transaction.
    orphaned = reseedOrphanedTickets(db, owners, [from]).stillEmpty;

    const teamsNow = new Date().toISOString();
    db.prepare(`UPDATE team_members SET left_at = ? WHERE steamid = ? AND left_at IS NULL
      AND team_id IN (SELECT team_id FROM team_members WHERE steamid = ? AND left_at IS NULL)`).run(teamsNow, from, into);
    db.prepare(`UPDATE team_invites SET responded_at = ?, response = 'cancelled' WHERE steamid = ? AND responded_at IS NULL
      AND team_id IN (SELECT team_id FROM team_invites WHERE steamid = ? AND responded_at IS NULL)`).run(teamsNow, from, into);
    db.prepare(`UPDATE event_entry_players SET removed_at = ? WHERE steamid = ? AND removed_at IS NULL
      AND entry_id IN (SELECT entry_id FROM event_entry_players WHERE steamid = ? AND removed_at IS NULL)`).run(teamsNow, from, into);
    // The closed alt row's role is not inherited: the cut recomputes roles.
    db.prepare(`UPDATE draft_signups SET withdrawn_at = ?, withdraw_reason = 'withdrawn' WHERE steamid = ? AND withdrawn_at IS NULL
      AND event_id IN (SELECT event_id FROM draft_signups WHERE steamid = ? AND withdrawn_at IS NULL)`).run(teamsNow, from, into);
    // Both accounts with an open stand-in request on one entry: the alt's is
    // cancelled (its open offer stopped first), the survivor's stands.
    const dupStandins = `SELECT id FROM draft_standins WHERE out_steamid = ? AND status = 'open'
      AND entry_id IN (SELECT entry_id FROM draft_standins WHERE out_steamid = ? AND status = 'open')`;
    db.prepare(`UPDATE draft_standin_offers SET answer = 'stopped', answered_at = ? WHERE answer IS NULL AND request_id IN (${dupStandins})`)
      .run(teamsNow, from, into);
    db.prepare(`UPDATE draft_standins SET status = 'cancelled', closed_at = ? WHERE id IN (${dupStandins})`).run(teamsNow, from, into);
    // The four of a keep: the alt's place becomes the survivor's, once.
    const keeps = db.prepare('SELECT id, players_json FROM draft_keeps WHERE instr(players_json, ?) > 0')
      .all(JSON.stringify(from)) as { id: number; players_json: string }[];
    for (const k of keeps) {
      const four = [...new Set((JSON.parse(k.players_json) as string[]).map((s) => (s === from ? into : s)))];
      db.prepare('UPDATE draft_keeps SET players_json = ? WHERE id = ?').run(JSON.stringify(four), k.id);
    }

    for (const [table, column] of PLAIN) {
      db.prepare(`UPDATE ${table} SET ${column} = ? WHERE ${column} = ?`).run(into, from);
    }

    // The alt's membership (or invite) is now the survivor's: an open invite
    // to a team the survivor is on is moot, and would show as both.
    db.prepare(`UPDATE team_invites SET responded_at = ?, response = 'cancelled' WHERE steamid = ? AND responded_at IS NULL
      AND team_id IN (SELECT team_id FROM team_members WHERE steamid = ? AND left_at IS NULL)`).run(teamsNow, into, into);

    // A captain alt whose membership was closed above: teams.captain_steamid
    // has just moved to the survivor, whose own row still says member.
    db.prepare(`UPDATE team_members SET role = 'captain' WHERE steamid = ? AND left_at IS NULL
      AND team_id IN (SELECT id FROM teams WHERE captain_steamid = ? AND disbanded_at IS NULL)`).run(into, into);

    // An address both accounts were seen on is one sighting history, not two:
    // add the counts and take the widest span, then let KEYED drop the row.
    db.prepare(
      `UPDATE player_networks AS keep SET
         seen_count = keep.seen_count + gone.seen_count,
         first_seen = MIN(keep.first_seen, gone.first_seen),
         last_seen  = MAX(keep.last_seen, gone.last_seen),
         country    = COALESCE(keep.country, gone.country)
       FROM player_networks AS gone
       WHERE gone.ip_hash = keep.ip_hash AND keep.player_id = ? AND gone.player_id = ?`,
    ).run(into, from);

    // Twitch. The link is two columns on the player row plus the poll cache,
    // and the cache references players with no cascade, so it has to be gone
    // before the row is. The link follows the person when `into` has none of
    // its own; otherwise `into` keeps its own and this one is released. The
    // cache only ever moves WITH the link: on its own it would show `into`
    // live on somebody else's channel until the next poll.
    const twitchOf = (id: string) => db.prepare('SELECT twitch_id, twitch_name FROM players WHERE steamid = ?')
      .get(id) as { twitch_id: string | null; twitch_name: string | null };
    const gone = twitchOf(from);
    if (gone.twitch_id && !twitchOf(into).twitch_id) {
      // Cleared first: twitch_id is unique, and both rows still exist here.
      db.prepare('UPDATE players SET twitch_id = NULL, twitch_name = NULL WHERE steamid = ?').run(from);
      db.prepare('UPDATE players SET twitch_id = ?, twitch_name = ? WHERE steamid = ?')
        .run(gone.twitch_id, gone.twitch_name, into);
      db.prepare('UPDATE OR IGNORE twitch_status SET player_id = ? WHERE player_id = ?').run(into, from);
    }
    db.prepare('DELETE FROM twitch_status WHERE player_id = ?').run(from);

    // Steam signals are dropped, never moved, even when `into` has none. They
    // describe a Steam account rather than a person: the alt's age, bans and
    // hours are not the main's, and the next refresh reads the main's own.
    // The same goes for what the admin feed has already said about the alt.
    db.prepare('DELETE FROM player_steam_signals WHERE steamid = ?').run(from);
    db.prepare('DELETE FROM steam_signal_alerts WHERE player_id = ?').run(from);

    for (const [table, column] of KEYED) {
      db.prepare(`UPDATE OR IGNORE ${table} SET ${column} = ? WHERE ${column} = ?`).run(into, from);
      db.prepare(`DELETE FROM ${table} WHERE ${column} = ?`).run(from);
    }
    // Entries and likes have both moved by now, so a like either account gave
    // the other's entry is a like on the survivor's own entry, which the
    // like route never allows.
    db.prepare(
      'DELETE FROM community_likes WHERE player_id = ? AND entry_id IN (SELECT id FROM community_entries WHERE author_id = ?)',
    ).run(into, into);

    // 3. Ratings are not moved, they are discarded. Both accounts' numbers
    //    were computed against rosters that no longer exist, so carrying
    //    either one forward would be carrying the error forward. The
    //    recompute below rebuilds them from the merged rosters.
    db.prepare('DELETE FROM rating_history WHERE player_id IN (?, ?)').run(from, into);
    db.prepare('DELETE FROM player_ratings WHERE player_id = ?').run(from);
    // A season's soft-reset start: the survivor keeps their own, and takes
    // the alt's only when they had none. Frozen season_results stay as they
    // were on purpose: a finished ladder is never reordered.
    db.prepare('UPDATE OR IGNORE season_seeds SET player_id = ? WHERE player_id = ?').run(into, from);
    db.prepare('DELETE FROM season_seeds WHERE player_id = ?').run(from);

    // 4. Endorsements have TWO player columns inside one primary key
    //    (match_id, from_id, to_id), so they fit neither PLAIN nor KEYED: a
    //    row can collide on either column independently of the other. Each
    //    column is moved and its leftovers dropped in turn, the same way
    //    KEYED does it, then a row that now points at the same player on
    //    both sides is dropped rather than survive as a self endorsement.
    db.prepare('UPDATE OR IGNORE endorsements SET from_id = ? WHERE from_id = ?').run(into, from);
    db.prepare('DELETE FROM endorsements WHERE from_id = ?').run(from);
    db.prepare('UPDATE OR IGNORE endorsements SET to_id = ? WHERE to_id = ?').run(into, from);
    db.prepare('DELETE FROM endorsements WHERE to_id = ?').run(from);
    db.prepare('DELETE FROM endorsements WHERE from_id = to_id').run();

    // 5. Scrim blocks, the same way: a pickup block or a player target moves
    //    to the survivor unless the survivor already holds that same block,
    //    and a block that now names the survivor on both ends is dropped.
    db.prepare('UPDATE OR IGNORE scrim_blocks SET blocker_steamid = ? WHERE blocker_steamid = ?').run(into, from);
    db.prepare('DELETE FROM scrim_blocks WHERE blocker_steamid = ?').run(from);
    db.prepare('UPDATE OR IGNORE scrim_blocks SET target_steamid = ? WHERE target_steamid = ?').run(into, from);
    db.prepare('DELETE FROM scrim_blocks WHERE target_steamid = ?').run(from);
    db.prepare('DELETE FROM scrim_blocks WHERE blocker_steamid = target_steamid').run();

    // The alias outlives the player row and is the whole reason this merge
    // is not a one-off tidy-up: without it the same person logs in on the
    // same alt tomorrow and a second identity is created again.
    // Aliases that pointed at the losing account follow it, rather than being
    // dropped: somebody with three accounts merged two at a time would
    // otherwise lose the first alias here, and that id would be free to
    // become an identity again. Must run BEFORE addAlias, which refuses to
    // alias an account that is still canonical for someone else.
    db.prepare('UPDATE player_aliases SET canonical_id = ? WHERE canonical_id = ?').run(into, from);
    db.prepare('DELETE FROM players WHERE steamid = ?').run(from);
    addAlias(db, { steamid: from, canonical: into, by: opts.by ?? 'merge' });
  })();

  // After the commit: a subscriber posts to Discord. The line names no player
  // and no ticket, because every admin reads the feed and one of them may be
  // who the ticket is about.
  if (orphaned > 0) {
    publishAdminEvent({ kind: 'problem', text: `${orphaned} restricted ticket${orphaned === 1 ? ' has' : 's have'} nobody on the access list after a merge. It is handed to the next admin that is created.` });
  }
  // Tickets may have been folded, and a Discord link may have moved: let the
  // reconciler look at everything.
  publishTicketSignal({ kind: 'staff' });
  for (const steamid of unheld) publishBanChange({ kind: 'unban', steamid });

  // Outside the transaction above because it opens its own.
  for (const season of seasons) recomputeSeasonRatings(db, season);
  return plan;
}
