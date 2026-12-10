import { CAMPAIGNS, DLC4_CAMPAIGNS } from './campaigns.js';

/**
 * The settings an admin may edit, with how each is validated.
 *
 * Settings used to be hand-edited in sqlite, and noShow.ts documents what that
 * cost: a blank noshow_minutes read as 0 and aborted every live match. Every
 * write through the panel goes through validateSetting, and only keys listed
 * here can be written at all.
 */
export type SettingType =
  | { kind: 'int'; min: number; max: number }
  | { kind: 'string'; maxLength: number; allowEmpty: boolean }
  /** A list of campaign slugs, shown as checkboxes. At least one unless
   *  `allowEmpty`; at most `maxItems` when set. */
  | { kind: 'campaigns'; allowEmpty?: boolean; maxItems?: number }
  | { kind: 'bool' }
  | { kind: 'intList'; min: number; max: number; maxItems: number }
  /** One of a fixed list, shown as a select. */
  | { kind: 'choice'; options: { value: string; label: string }[] };

export interface SettingDef {
  key: string;
  label: string;
  help: string;
  group: 'Queue' | 'Match' | 'Stats' | 'Discord' | 'Admin feed' | 'Penalties' | 'Replays' | 'Community' | 'Practice' | 'Competitive' | 'Appeals' | 'Saferoom Night';
  type: SettingType;
  /** Masked in the panel until revealed, and never written to the audit log. */
  secret?: boolean;
}

export const SETTINGS_SCHEMA: SettingDef[] = [
  { key: 'newcomer_balance_offset', group: 'Queue', label: 'First-match balance offset (skill points)', help: 'How much weaker the team balancer treats a player in their first PUG, in skill (mu) points; 0 turns it off. A first match was won only 32% of the time (235 players) while the balancer forecast those teams at 49%, so new players kept landing on losing teams. 6 is a cautious start; the data fits 8 to 10. Only team picking changes: ratings, SR and the admin forecast stay exactly as they are, so the forecast shows whether it worked.', type: { kind: 'int', min: 0, max: 12 } },
  { key: 'balance_stats_enabled', group: 'Queue', label: 'Stat-aware team balance', help: 'When the rating-best teams look lopsided by past SI damage per game (the stat favourite at or above the gate below), pick instead the split, among those whose rating odds are within the tolerance, that is closest to even by stats. Season 0 showed that rating alone barely predicts winners while SI damage per game does (a 60/40 stat favourite won 72%). Only players with 3 or more finished PUGs count. Ratings and SR are never changed. Every match is logged either way (Admin > Balance > Teams). Off: teams are exactly the rating-best split.', type: { kind: 'bool' } },
  { key: 'balance_stats_gate_pct', group: 'Queue', label: 'Stat-aware balance gate (%)', help: 'The stat favourite odds of the rating-best teams at or above which the stat-aware tie-break runs. 60 is what the backtest used (about half of Season 0 matches crossed it).', type: { kind: 'int', min: 50, max: 100 } },
  { key: 'balance_stats_holdout_every', group: 'Queue', label: 'Stat-aware balance holdout (every Nth match)', help: 'When the stat-aware balance would change teams, matches whose id is a multiple of this keep the rating-best teams instead, so Admin > Balance > Teams can compare the two on matches played at the same time. 4 holds out a quarter; 0 turns the holdout off.', type: { kind: 'int', min: 0, max: 100 } },
  { key: 'balance_stats_tolerance_pts', group: 'Queue', label: 'Stat-aware balance tolerance (points)', help: 'How many percentage points further from 50/50 by rating the stat-aware pick may go than the rating-best teams. 5 is what the backtest used.', type: { kind: 'int', min: 0, max: 50 } },
  { key: 'ready_seconds', group: 'Queue', label: 'Ready check seconds', help: 'How long everyone has to press Ready when the queue pops.', type: { kind: 'int', min: 15, max: 600 } },
  { key: 'input_pounce_min_rate', group: 'Stats', label: 'Pounce spam rate (presses/s)', help: 'Attack presses per second, in the air as a hunter, at or above which one pounce counts toward the pounce_spam input flag. It takes four such pounces in one match to flag anyone. A hand peaks near 8 a second and the measured macro holds 13, so keep this well above 9. Evidence for review only: nothing happens in game.', type: { kind: 'int', min: 10, max: 30 } },
  { key: 'input_pistol_min_rate', group: 'Stats', label: 'Pistol fire rate (presses/s)', help: 'Fire presses per second on a pistol, held for three seconds, at or above which a burst counts toward the pistol_rate input flag. It takes two such bursts in one match to flag anyone. A hand peaks near 8 a second and the measured macro holds 13 for as long as it is on. Evidence for review only: nothing happens in game.', type: { kind: 'int', min: 10, max: 30 } },
  { key: 'aim_rules', group: 'Stats', label: 'Aim rules', help: 'The headshot share and flick-and-return aim rules, and the aimbot_multi flag when two aim rules (or one and a LilAC big snap) fire in one match. Log only writes the flags to the player file and posts nothing, which is how they ship until a week of plugin data re-measures the thresholds. On posts them to the mod channel, and aimbot_multi pings the mod call role. Evidence for review only: nothing happens in game. LilAC big snaps are always on and not affected.', type: { kind: 'choice', options: [{ value: 'off', label: 'Off' }, { value: 'log', label: 'Log only (file, no posts)' }, { value: 'on', label: 'On (posted to the mod channel)' }] } },
  { key: 'vpn_asns_extra', group: 'Stats', label: 'Extra VPN and hosting networks (AS numbers)', help: 'AS numbers that count as a VPN or hosting connection for the evader fingerprint, on top of the built-in list (Datacamp, M247, Vultr and others) and provider names with hosting, cloud, VPN or server in them. A connection from one is a second sign, never a verdict on its own.', type: { kind: 'intList', min: 1, max: 4294967295, maxItems: 100 } },
  { key: 'evader_fingerprint', group: 'Stats', label: 'Evader fingerprint', help: 'Checks every new account at the end of each match against known evaders\' infected button hold times (People > Alts > Known evaders). Off: nothing runs. Alert: a match posts to the mod channel; with a second sign (VPN, fresh account, cheat flag, shared connection) it pings the mod role, but nobody is held. Full: the same, and a match with a second sign puts the account on an alt hold. A fingerprint alone never holds anyone.', type: { kind: 'choice', options: [{ value: 'off', label: 'Off' }, { value: 'alert', label: 'Alert only' }, { value: 'full', label: 'Alert and hold' }] } },
  { key: 'evader_chat_style', group: 'Stats', label: 'Evader chat style', help: 'Checks every new account with 30+ typed chat lines at the end of each match against known evaders\' typing style (words, spelling, capitals, punctuation). A known evader\'s account among the 3 closest posts to the mod channel; it pings when the press fingerprint matched the same person too. Never holds anyone: about 1 honest new account in 20 lands one.', type: { kind: 'choice', options: [{ value: 'off', label: 'Off' }, { value: 'alert', label: 'Alert only' }] } },
  { key: 'vote_seconds', group: 'Queue', label: 'Campaign vote seconds', help: 'How long the campaign vote runs.', type: { kind: 'int', min: 10, max: 300 } },
  { key: 'sidegames_enabled', group: 'Queue', label: 'Side games', help: 'Opted-in queued players play unrecorded 2v2/3v3 on the match server while the queue fills.', type: { kind: 'bool' } },
  { key: 'duo_queue_enabled', group: 'Queue', label: 'Duo queue', help: 'Two players can queue together and always play on the same team. Only works once Season 1 has started; this switch turns it off after that. Off, existing duos queue as solos. Nothing is deleted.', type: { kind: 'bool' } },
  { key: 'duo_bonus_min_sr', group: 'Queue', label: 'Duo bonus, lowest duos (SR)', help: 'How much stronger than their ratings the lowest-rated duos count, in SR points, for balancing teams and for rating. Scales up to the highest-duo value by how high the pair is rated.', type: { kind: 'int', min: 0, max: 1000 } },
  { key: 'duo_bonus_max_sr', group: 'Queue', label: 'Duo bonus, highest duos (SR)', help: 'How much stronger than their ratings the highest-rated duos count, in SR points. A top duo wins less and loses more rating, and their opponents the opposite.', type: { kind: 'int', min: 0, max: 1000 } },
  { key: 'duo_hold_max_minutes', group: 'Queue', label: 'Duo hold limit (minutes)', help: 'When a duo is next in line but only one slot is left (7 solos ahead of them), the pop waits for one more player rather than bump a solo who queued first. After this many minutes of waiting with 9 or more queued, it pops anyway: the duo takes the place of the last solo who would have gone, and that solo moves to the front of the queue so they are first in the next pop. 0 means wait as long as it takes.', type: { kind: 'int', min: 0, max: 30 } },
  { key: 'sidegames_min_players', group: 'Queue', label: 'Side game minimum', help: 'Opted-in players needed to open a side game.', type: { kind: 'int', min: 4, max: 7 } },
  { key: 'server_pick_by_ping', group: 'Queue', label: 'Pick servers by ping', help: 'Off: a match takes the first free server in the pick order set on the Live board\'s server table. On: it takes the free server with the lowest worst-player ping instead, from pings measured in earlier matches, when that beats the first one by the margin below. Why each match got its server is shown on the live board.', type: { kind: 'bool' } },
  { key: 'server_pick_ping_margin_ms', group: 'Queue', label: 'Ping pick margin (ms)', help: 'How much lower the worst player\'s ping must be on another server before a match leaves the first server in the pick order.', type: { kind: 'int', min: 0, max: 200 } },
  { key: 'server_pick_ping_min_players', group: 'Queue', label: 'Ping pick minimum players', help: 'Players whose ping to every free server is known before ping is used at all. Fewer and the pick order decides.', type: { kind: 'int', min: 1, max: 8 } },
  { key: 'map_pool', group: 'Queue', label: 'Campaign pool', help: 'Campaigns offered in the vote.', type: { kind: 'campaigns' } },
  { key: 'ballot_mode', group: 'Queue', label: 'Campaign ballot', help: 'Every campaign: the vote offers every campaign in the pool, as it always has. Slots: the vote offers a set number of L4D1, L4D2 and custom campaigns (the counts below, two of each by default), drawn from the pool and weighted toward campaigns that have not been played for a while (and a little toward ones that lost a close vote). The campaign the last queue match played is left out of its slot, and a slot with nothing left in the pool is skipped. The sticky campaigns below are added either way in slot mode. Every slot ballot is recorded with its weights and votes.', type: { kind: 'choice', options: [{ value: 'all', label: 'Every campaign in the pool' }, { value: 'slots', label: 'Slots (counts per category below; mirrors by roll)' }] } },
  { key: 'ballot_count_l4d1', group: 'Queue', label: 'Ballot: L4D1 campaigns', help: 'Only with the slot ballot: how many of the four L4D1 campaigns each ballot offers, drawn from the pool. 0 leaves the category off. When fewer are left that nobody in the lobby played in their last 3 matches, the rest are the ones played longest ago.', type: { kind: 'int', min: 0, max: 5 } },
  { key: 'ballot_count_l4d2', group: 'Queue', label: 'Ballot: L4D2 campaigns', help: 'Only with the slot ballot: how many of campaigns that need the L4D2 files each ballot offers, drawn from the pool. 0 leaves the category off. When fewer are left that nobody in the lobby played in their last 3 matches, the rest are the ones played longest ago.', type: { kind: 'int', min: 0, max: 5 } },
  { key: 'ballot_count_custom', group: 'Queue', label: 'Ballot: custom campaigns', help: 'Only with the slot ballot: how many of custom campaigns each ballot offers, drawn from the pool. 0 leaves the category off. When fewer are left that nobody in the lobby played in their last 3 matches, the rest are the ones played longest ago.', type: { kind: 'int', min: 0, max: 5 } },
  { key: 'ballot_count_mirror', group: 'Queue', label: 'Ballot: mirrored campaigns', help: 'Only with the slot ballot: how many of mirrored campaigns (a mirror never shows beside its original). Usually 0: winning campaigns already roll their mirror by the chance below each ballot offers, drawn from the pool. 0 leaves the category off. When fewer are left that nobody in the lobby played in their last 3 matches, the rest are the ones played longest ago.', type: { kind: 'int', min: 0, max: 5 } },
  { key: 'mirror_roll_pct', group: 'Queue', label: 'Mirror roll chance (%)', help: 'Only with the slot ballot: how often a winning campaign that has a mirrored version plays the mirror instead. Decided after the vote; the ballot records the campaign voted for, the match the one played. 0 never plays a mirror.', type: { kind: 'int', min: 0, max: 100 } },
  { key: 'ballot_sticky', group: 'Queue', label: 'Sticky campaigns', help: 'Only with the slot ballot: campaigns offered on every ballot after the slots, for trying out a new one. They do not have to be in the pool, but must be installed on every server. Up to 3.', type: { kind: 'campaigns', allowEmpty: true, maxItems: 3 } },
  { key: 'invite_code', group: 'Queue', label: 'Invite code', help: 'Fallback way in for someone not in the Discord server.', type: { kind: 'string', maxLength: 64, allowEmpty: false }, secret: true },
  { key: 'noshow_minutes', group: 'Match', label: 'No-show minutes', help: 'A live match with too few players connected after this long is aborted.', type: { kind: 'int', min: 3, max: 60 } },
  { key: 'noshow_min_connected', group: 'Match', label: 'No-show minimum connected', help: 'Players that must have connected by the no-show deadline.', type: { kind: 'int', min: 1, max: 8 } },
  { key: 'no_round_minutes', group: 'Match', label: 'No-round minutes', help: 'A live match with no round played after this long is aborted.', type: { kind: 'int', min: 10, max: 120 } },
  { key: 'server_admin_flags', group: 'Match', label: 'Server admin flags', help: 'SourceMod flag letters every website admin gets on every game server. z is root, which is what the hand-written admins on the boxes already have. Narrow it with letters like bcdefg (generic, kick, ban, unban, slay, changemap).', type: { kind: 'string', maxLength: 26, allowEmpty: false } },
  { key: 'reset_map', group: 'Match', label: 'Reset map', help: 'Where a server is sent once a cancelled match has emptied it. A stock L4D1 map name, such as l4d_hospital01_apartment.', type: { kind: 'string', maxLength: 63, allowEmpty: false } },
  { key: 'standing_min_games', group: 'Stats', label: 'Badge minimum games', help: 'Games before a player is ranked for the top-5 per-match badges on their profile. The leaderboard\'s own provisional line is separate and stays at three.', type: { kind: 'int', min: 1, max: 200 } },
  { key: 'weekly_min_games', group: 'Stats', label: 'Weekly awards minimum games', help: 'Matches in a week before a player counts for the per-match averages, best win rate, biggest SR climb and the shame awards. Totals have no minimum.', type: { kind: 'int', min: 1, max: 50 } },
  { key: 'chemistry_min_games', group: 'Stats', label: 'Chemistry minimum games', help: 'Shared matches before a Best with or Worst against win rate is shown on a profile. Most played with is a count and has no minimum.', type: { kind: 'int', min: 1, max: 200 } },
  { key: 'endorse_budget', group: 'Stats', label: 'Endorsements per match', help: 'How many of the other seven players each player may endorse after a match.', type: { kind: 'int', min: 1, max: 7 } },
  { key: 'win_chance_form', group: 'Stats', label: 'Win chance team form', help: 'Off: the win chance line on match pages, the Live page, the caster overlay and the Discord comeback line prices every half still to play from that map\'s history alone. On: it also leans each team\'s halves to come by how it has played so far in the match (its survivor scores against each map\'s norm, shrunk toward nothing early on). Admins see form on match pages and the Live page either way, to judge it before it goes public.', type: { kind: 'bool' } },
  { key: 'win_chance_live', group: 'Stats', label: 'Win chance during a half', help: 'Off: the win chance on the Live page and the caster overlay moves only when a half ends. On: it also moves through a half, about every 5 seconds, from the survivors\' health, downs, deaths, distance made and the tank fight. The Live page only ever uses game state at least as old as the live viewer\'s delay; the caster overlay uses the current state. Admins see it on the Live page either way, to judge it before it goes public.', type: { kind: 'bool' } },
  { key: 'endorse_window_hours', group: 'Stats', label: 'Endorsement window (hours)', help: 'How long after a match ends endorsing stays open.', type: { kind: 'int', min: 1, max: 168 } },
  { key: 'endorse_title_min', group: 'Stats', label: 'Title minimum endorsements', help: 'Endorsements of one kind before that kind can become the title shown beside a name.', type: { kind: 'int', min: 1, max: 1000 } },
  { key: 'endorse_title_min_games', group: 'Stats', label: 'Title minimum games', help: 'Completed matches before any title is shown.', type: { kind: 'int', min: 1, max: 1000 } },
  { key: 'penalties_enabled', group: 'Penalties', label: 'No-show penalties', help: 'Missing a ready check or never connecting to a match earns an escalating queue timeout.', type: { kind: 'bool' } },
  { key: 'penalty_window_days', group: 'Penalties', label: 'Penalty window (days)', help: 'Offenses older than this stop counting.', type: { kind: 'int', min: 1, max: 60 } },
  { key: 'penalty_minutes', group: 'Penalties', label: 'Missed ready check ladder (minutes)', help: 'Queue timeout for the 1st, 2nd, 3rd... missed ready check in the window. The last value repeats. No-shows have their own ladder below and do not count toward this one.', type: { kind: 'intList', min: 1, max: 43200, maxItems: 8 } },
  { key: 'noshow_penalty_minutes', group: 'Penalties', label: 'No-show ladder (minutes)', help: 'Queue timeout for the 1st, 2nd, 3rd... match a player never connected to in the window. The last value repeats. Counted separately from missed ready checks; a player with both serves whichever timeout ends later.', type: { kind: 'intList', min: 1, max: 43200, maxItems: 8 } },
  { key: 'ticket_mod_ban_max_minutes', group: 'Penalties', label: 'Longest ban a moderator can issue (minutes)', help: 'Moderators can ban from a ticket up to this long. Anything longer, or permanent, needs an admin. 10080 is seven days. Also caps how long a moderator can time out a Discord-only person from a ticket; Discord\'s own limit there is 28 days (40320 minutes) regardless of this setting.', type: { kind: 'int', min: 1, max: 525600 } },
  { key: 'appeals_enabled', group: 'Appeals', label: 'Ban appeals', help: 'Let banned, held and Discord-sanctioned people appeal from the site, the Appeal button (beside the Report button) and /appeal. Off: they are told to message staff, as before.', type: { kind: 'bool' } },
  { key: 'appeal_min_ban_hours', group: 'Appeals', label: 'Shortest ban that can be appealed (hours)', help: 'Shorter bans run out before anyone could review them. Alt holds can always be appealed.', type: { kind: 'int', min: 0, max: 8760 } },
  { key: 'appeal_cooldown_days', group: 'Appeals', label: 'Wait after a denied appeal (days)', help: 'How long after a denial before the same ban can be appealed again. An unanswered question and an automatic denial count as denials.', type: { kind: 'int', min: 0, max: 90 } },
  { key: 'appeal_max_per_ban', group: 'Appeals', label: 'Appeals per ban', help: 'How many appeals one ban gets in total. An appeal closed because the ban ended on its own does not count.', type: { kind: 'int', min: 1, max: 10 } },
  { key: 'appeal_text_max', group: 'Appeals', label: 'Appeal length (characters per box)', help: 'Each of the two boxes on the appeal form. Discord forms cap at 4000.', type: { kind: 'int', min: 200, max: 4000 } },
  { key: 'appeal_answer_max', group: 'Appeals', label: 'Message length (characters)', help: 'Each message the player writes on their appeal after filing it. Staff messages take up to the appeal length.', type: { kind: 'int', min: 100, max: 4000 } },
  { key: 'appeal_answer_hours', group: 'Appeals', label: 'Time to answer (hours)', help: 'After each staff message. No reply in time closes the appeal as denied; any staff message starts the clock again.', type: { kind: 'int', min: 1, max: 336 } },
  { key: 'appeal_max_replies', group: 'Appeals', label: 'Player messages per appeal', help: 'A backstop against flooding. Staff can always deny an appeal that is being spammed.', type: { kind: 'int', min: 1, max: 200 } },
  { key: 'ticket_reports_per_day', group: 'Penalties', label: 'Reports per player per day', help: 'How many reports one player may file in 24 hours.', type: { kind: 'int', min: 1, max: 100 } },
  { key: 'leave_budget_seconds', group: 'Match', label: 'Reconnect allowance (seconds)', help: 'Total time each player may be disconnected during a match. The game pauses while they are gone; run out and the match ends as an abandon with an escalating ban (1, 3, then 7 days). Applies from the next match.', type: { kind: 'int', min: 60, max: 1800 } },
  { key: 'leave_auto_unpause', group: 'Match', label: 'Auto-unpause after a reconnect', help: 'On: the game unpauses on a 10 second countdown once everyone is back. Off: both teams type !ready.', type: { kind: 'bool' } },
  { key: 'clock_hold_max_minutes', group: 'Match', label: 'Longest clock hold (minutes)', help: 'How long an admin can hold a clock from the live board before it releases itself and says so in the admin feed. The game server enforces the same ceiling on its own, so a lost release cannot leave a match paused for ever. Applies from the next match.', type: { kind: 'int', min: 1, max: 120 } },
  { key: 'abandon_low_alert_seconds', group: 'Match', label: 'Low reconnect time warning (seconds)', help: 'When a disconnected player has this much reconnect time left, the admin feed says so once, with a link to the live board. 0 turns the warning off.', type: { kind: 'int', min: 0, max: 600 } },
  { key: 'slow_readyup_ping_minutes', group: 'Match', label: 'Slow ready-up ping (minutes)', help: 'When a queue match has sat in a ready-up this long with every rostered player on the server, the mod channel is told once, with the mod call role pinged, naming who is still not ready. The clock starts when the last player connected, and anyone disconnected stops it (that is the reconnect clock\'s job). Never during a pause. 0 turns it off.', type: { kind: 'int', min: 0, max: 60 } },
  { key: 'discord_voice_enabled', group: 'Discord', label: 'Team voice channels', help: 'Create Team A and Team B voice channels per match and move players in.', type: { kind: 'bool' } },
  { key: 'discord_lobby_channel_id', group: 'Discord', label: 'Lobby voice channel id', help: 'Where players are sent when their match voice channels are deleted, if they were not pulled out of a channel of their own. Empty drops them out of voice.', type: { kind: 'string', maxLength: 32, allowEmpty: true } },
  { key: 'require_discord_to_queue', group: 'Discord', label: 'Require Discord to queue', help: 'Players must have Discord linked and be in the Discord server to join the queue.', type: { kind: 'bool' } },
  { key: 'require_voice_to_ready', group: 'Discord', label: 'Require voice to ready up', help: 'Players must be in a voice channel on the Discord server to press Ready, on the site and on the Discord card. Leaving voice during the ready check un-readies them. Allowed when the bot is down.', type: { kind: 'bool' } },
  { key: 'discord_invite_url', group: 'Discord', label: 'Discord invite link', help: 'Permanent invite shown on How to play and the signup checklist.', type: { kind: 'string', maxLength: 200, allowEmpty: true } },
  { key: 'discord_staff_role_id', group: 'Discord', label: 'Staff and caster role ids', help: 'Roles let into every team voice channel the site makes (PUG matches, tournament team rooms, scrims), so staff and casters can drop into either side. One or more role ids, separated by commas. Empty gives no role access.', type: { kind: 'string', maxLength: 220, allowEmpty: true } },
  { key: 'saferoom_voice_role_ids', group: 'Discord', label: 'Saferoom Night voice roles', help: 'Only these roles (and the bot) can see and join the Saferoom Night voice channels: the category, Meetup and every game channel. One or more role ids, separated by commas. Empty leaves the channels open to everyone. Takes effect for channels made after the change.', type: { kind: 'string', maxLength: 220, allowEmpty: true } },
  { key: 'discord_admin_channel_id', group: 'Discord', label: 'Admin channel id', help: 'Private channel for the admin feed. Empty turns the feed off, except lines that go to the mod channel when one is set.', type: { kind: 'string', maxLength: 32, allowEmpty: true } },
  { key: 'discord_mod_channel_id', group: 'Discord', label: 'Mod channel id', help: 'Channel for lines a moderator should act on: slurs, /staff messages, in-game calls, alt holds, spray crashes, SourceTV watch, reports and appeals (when there is no tickets forum), and bans, notes and ticket work. Empty sends them to the admin channel as before.', type: { kind: 'string', maxLength: 32, allowEmpty: true } },
  { key: 'discord_results_channel_id', group: 'Discord', label: 'Results channel id', help: 'Where match results are posted. Empty keeps them in the queue channel. Set it and the queue channel is left for queueing: a finished match\'s card and server-ready ping are removed once its result is posted.', type: { kind: 'string', maxLength: 32, allowEmpty: true } },
  { key: 'discord_weekly_channel_id', group: 'Discord', label: 'Weekly awards channel id', help: 'Where the weekly recap and awards are posted each Monday. Empty posts nothing; the awards still show on the site.', type: { kind: 'string', maxLength: 32, allowEmpty: true } },
  { key: 'discord_news_channel_id', group: 'Discord', label: 'News channel id', help: 'Where news and patch notes published on the site are posted, and kept in step when a post is edited, unpublished or deleted. Empty: posts go on the site only, and a post published while it is empty is never sent later.', type: { kind: 'string', maxLength: 32, allowEmpty: true } },
  { key: 'discord_tickets_forum_id', group: 'Discord', label: 'Tickets forum channel id', help: 'A forum channel hidden from everyone. The bot posts one thread per ticket and lets each linked moderator and admin in, one person at a time. Empty: tickets are worked on the site alone, and a new one is announced with a line in the admin channel.', type: { kind: 'string', maxLength: 32, allowEmpty: true } },
  { key: 'discord_tickets_channel_id', group: 'Discord', label: 'Tickets text channel id', help: 'Holds the private chats between a reporter and the moderators. Staff discussion never happens here: a normal ticket is worked in the tickets forum, and a Safety concern ticket is worked on the site only. Set it to a text channel everyone can see and nobody can post in. Empty: reporters cannot open a chat.', type: { kind: 'string', maxLength: 32, allowEmpty: true } },
  { key: 'discord_report_channel_id', group: 'Discord', label: 'Report button channel id', help: 'A channel everyone can see, holding one standing message with a Report a player button. The bot keeps that message alive and re-posts it if it is deleted. Empty: no button, and reporting is done on the site or with /report.', type: { kind: 'string', maxLength: 32, allowEmpty: true } },
  { key: 'discord_scrims_channel_id', group: 'Discord', label: 'Scrims channel id', help: 'Each public looking-for-scrim post gets a card here, with an Accept button linking to the site. Empty: no cards. A direct challenge to one team never gets a card either way.', type: { kind: 'string', maxLength: 32, allowEmpty: true } },
  { key: 'ticket_store_attachments', group: 'Discord', label: 'Store ticket attachments', help: 'Download files posted in ticket threads and keep them on the server, because Discord\'s own links expire within a day. Off: the name, type and size are recorded and the file is not kept. Files already stored stay until they are removed.', type: { kind: 'bool' } },
  { key: 'ticket_attachment_max_mb', group: 'Discord', label: 'Largest ticket attachment (MB)', help: 'A bigger file is recorded and not stored.', type: { kind: 'int', min: 1, max: 500 } },
  { key: 'ticket_attachments_ticket_mb', group: 'Discord', label: 'Attachment space per ticket (MB)', help: 'Once one ticket holds this much, further files on it are recorded and not stored.', type: { kind: 'int', min: 1, max: 10000 } },
  { key: 'ticket_attachments_total_mb', group: 'Discord', label: 'Attachment space overall (MB)', help: 'Once every ticket together holds this much, no new file is stored and the admin channel is told. Removing messages frees space. These files are deliberately left out of the database backup, so that removing one removes every copy.', type: { kind: 'int', min: 1, max: 1000000 } },
  { key: 'admin_feed_reports', group: 'Admin feed', label: 'Reports', help: 'Post a line when a ticket opens or gets another report. Only while no tickets forum is set: with a forum, the ticket\'s own post is the announcement. Restricted tickets never post.', type: { kind: 'bool' } },
  { key: 'admin_feed_actions', group: 'Admin feed', label: 'Admin actions', help: 'Bans, unbans, voids, aborts, setting changes.', type: { kind: 'bool' } },
  { key: 'admin_feed_penalties', group: 'Admin feed', label: 'Penalties', help: 'Missed ready checks and no-shows.', type: { kind: 'bool' } },
  { key: 'admin_feed_accounts', group: 'Admin feed', label: 'Accounts', help: 'Players linking Discord and being activated.', type: { kind: 'bool' } },
  { key: 'admin_feed_problems', group: 'Admin feed', label: 'Problems', help: 'Matches aborted by the reapers, lost results, voice channel failures, and a player dropped twice while connecting (likely a modified game file).', type: { kind: 'bool' } },
  { key: 'admin_feed_balance', group: 'Admin feed', label: 'Balance patch changes', help: 'A line each time a server\'s plugins, watched cvars or balance files change (every deploy does this), with how it now differs from the other servers. Off by default: the Balance > Patches page lists every patch needing triage either way.', type: { kind: 'bool' } },
  { key: 'admin_feed_conduct', group: 'Admin feed', label: 'Slurs in chat and names', help: 'A slur typed in chat or used in a name on any game server, by anyone, in a match or not. Slurs only: swearing and insults do not post. Chat posts at most once a minute per player, a name once per player per name, and every line is kept on the player file either way.', type: { kind: 'bool' } },
  { key: 'admin_feed_staff_messages', group: 'Admin feed', label: 'Messages to staff', help: 'A player typed /staff in game. One line per player per ten minutes, no ping; the whole conversation is in the chat drawer on Live.', type: { kind: 'bool' } },
  { key: 'admin_feed_renames', group: 'Admin feed', label: 'Rename digest', help: 'At most once a day, one line per player who played a match under a name they had never used in a match before, with their names in order. A new player\'s first name never posts. Off also stops collecting, so turning it back on starts from that day.', type: { kind: 'bool' } },
  { key: 'discord_pug_role_id', group: 'Discord', label: 'Queue alert role id', help: 'Role pinged when the PUG queue is almost full. Players opt in and out themselves with the Queue alerts (on/off) button on the queue card or /alerts in Discord; it stays on until they turn it off. The bot\'s own role must sit above it in the server\'s role list to hand it out, and the role needs "Allow anyone to @mention this role" turned on in its Discord settings: without that (or the bot holding Mention All Roles), the tag shows but nobody is notified. Empty, or anything that is not a role id, turns queue alerts off.', type: { kind: 'string', maxLength: 32, allowEmpty: true } },
  { key: 'queue_alert_threshold', group: 'Discord', label: 'Queue alert at (players)', help: 'Players in the PUG queue (out of 8) when the alert role is pinged. The alert is edited as the queue moves and closed when it pops, empties or falls three or more below this. Side games, drafts, scrims and events never ping.', type: { kind: 'int', min: 2, max: 7 } },
  { key: 'queue_alert_cooldown_minutes', group: 'Discord', label: 'Queue alert cooldown (minutes)', help: 'Shortest gap between two queue alert pings, so a queue hovering around the threshold does not ping over and over. Counted from the last ping, across restarts.', type: { kind: 'int', min: 0, max: 1440 } },
  { key: 'discord_queue_alert_channel_id', group: 'Discord', label: 'Queue alert channel id', help: 'Where queue alerts are posted. Empty posts them in the queue channel, just above the queue card.', type: { kind: 'string', maxLength: 32, allowEmpty: true } },
  { key: 'mod_call_role_id', group: 'Discord', label: 'Mod call role', help: 'Role mentioned on every in-game /mod call in the admin channel. Empty posts calls without a ping.', type: { kind: 'string', maxLength: 32, allowEmpty: true } },
  { key: 'mod_calls_enabled', group: 'Discord', label: 'In-game mod calls', help: 'Post /mod calls from the game servers to the admin channel. Off still stores every call and lists it on the In-game calls page.', type: { kind: 'bool' } },
  { key: 'discord_required_role_id', group: 'Discord', label: 'Required role id', help: 'Empty: any member of the Discord server is let in on linking. A role id: they must also have that role.', type: { kind: 'string', maxLength: 32, allowEmpty: true } },
  { key: 'discord_webhook_url', group: 'Discord', label: 'Webhook URL', help: 'Legacy announcements. Unused while the bot is running.', type: { kind: 'string', maxLength: 300, allowEmpty: true }, secret: true },
  { key: 'discord_queue_thresholds', group: 'Discord', label: 'Webhook queue thresholds', help: 'Queue sizes the legacy webhook announces.', type: { kind: 'intList', min: 1, max: 8, maxItems: 8 } },
  { key: 'replay_retention_days', group: 'Replays', label: 'Replay retention days', help: 'Replays older than this are pruned.', type: { kind: 'int', min: 7, max: 3650 } },
  { key: 'demo_retention_days', group: 'Replays', label: 'Match demo retention (days)', help: 'Match demos are deleted after this, and the download disappears from the match page.', type: { kind: 'int', min: 7, max: 3650 } },
  { key: 'demo_autorecord_days', group: 'Replays', label: 'Casual demo retention (days)', help: "SourceTV's own recordings of ordinary play, which nothing links to.", type: { kind: 'int', min: 1, max: 365 } },
  { key: 'replay_free_floor_gb', group: 'Replays', label: 'Free disk floor (GB)', help: 'Prune the oldest replays early when free space drops below this.', type: { kind: 'int', min: 1, max: 500 } },
  { key: 'community_uploads', group: 'Community', label: 'Community sharing', help: 'Players can share HUDs and crosshairs to the community page. Off refuses new shares; browsing, downloads and likes keep working.', type: { kind: 'bool' } },
  { key: 'community_huds_per_player', group: 'Community', label: 'Shared HUDs per player', help: 'Live HUD entries one player may have on the community page at a time.', type: { kind: 'int', min: 0, max: 5 } },
  { key: 'community_crosshairs_per_player', group: 'Community', label: 'Shared crosshairs per player', help: 'Live crosshair entries one player may have on the community page at a time.', type: { kind: 'int', min: 0, max: 5 } },
  { key: 'community_shares_per_day', group: 'Community', label: 'Shares per player per day', help: 'Shares one player may make in 24 hours, deletes included, so delete-and-reshare cannot churn the disk.', type: { kind: 'int', min: 1, max: 50 } },
  { key: 'community_store_mb', group: 'Community', label: 'Community store cap (MB)', help: 'Total disk the community page may use for previews and imported HUDs. A share that would pass it is refused with "The community shelf is full right now."', type: { kind: 'int', min: 100, max: 20000 } },
  { key: 'practice_leasing', group: 'Practice', label: 'Practice servers for', help: 'Who can start and join practice servers (the Practice Park and drill servers) and sees the Practice card on the Play page. Admins only is for trying it out; nobody else sees any of it. Off stops new ones; servers already running carry on until they close.', type: { kind: 'choice', options: [{ value: 'off', label: 'Nobody (off)' }, { value: 'admins', label: 'Admins only' }, { value: 'everyone', label: 'Every player' }] } },
  { key: 'practice_max_leases', group: 'Practice', label: 'Practice servers at once', help: 'How many pool servers may be lent out as a Practice Park or a drill server at the same time. 0 turns practice servers off. A PUG that needs a server always takes one back, newest lease first, after a 60 second warning in game.', type: { kind: 'int', min: 0, max: 6 } },
  { key: 'practice_reserve_idle', group: 'Practice', label: 'Servers kept free for the queue', help: 'A practice server is only started while at least this many OTHER enabled servers stay idle for PUGs.', type: { kind: 'int', min: 0, max: 6 } },
  { key: 'competitive_enabled', group: 'Competitive', label: 'Teams and competitive for', help: 'Who can see and use teams (and, later, scrims and tournaments). Admins only is for trying it out; nobody else sees any of it, not even the team pages. Off hides it all again; nothing is deleted.', type: { kind: 'choice', options: [{ value: 'off', label: 'Nobody (off)' }, { value: 'admins', label: 'Admins only' }, { value: 'everyone', label: 'Every player' }] } },
  { key: 'scrims_enabled', group: 'Competitive', label: 'Scrims for', help: 'Who sees the scrim board (the Scrims tab, scrim pages and the Discord scrim cards), on top of the switch above: a player needs both. Lets events go out to every player while scrims stay with admins. Staff can always open the board. Nothing is deleted.', type: { kind: 'choice', options: [{ value: 'off', label: 'Nobody (off)' }, { value: 'admins', label: 'Admins only' }, { value: 'event', label: 'One event\'s teams' }, { value: 'everyone', label: 'Every player' }] } },
  { key: 'scrims_event_id', group: 'Competitive', label: 'Scrims event', help: 'With Scrims for set to one event\'s teams: the draft event (its number on the Events desk) whose teams may scrim. Only those teams can post, accept, be challenged or book a scrim, against each other; staff can still open the board. Its teams close when the event ends.', type: { kind: 'int', min: 0, max: 1000000 } },
  { key: 'scrims_extra_teams', group: 'Competitive', label: 'Extra scrim teams (team numbers)', help: 'With Scrims for set to one event\'s teams: site teams (the number in the team page address) that may also scrim, against the event\'s teams or each other, for staff to walk through the scrim and booking flow. Empty in normal use.', type: { kind: 'intList', min: 1, max: 1000000, maxItems: 10 } },
  { key: 'team_membership_cap', group: 'Competitive', label: 'Teams per player', help: 'How many teams one player may be on at once, and how many teams one player may have created that are not disbanded. Lowering it removes nobody; it only stops new joins.', type: { kind: 'int', min: 1, max: 10 } },
  { key: 'booking_max_upcoming', group: 'Competitive', label: 'Upcoming bookings per side', help: 'How many booked servers one team, or one pickup captain, may have coming up at once. Each no-show in the last 30 days lowers it by one, never below 1.', type: { kind: 'int', min: 1, max: 20 } },
  { key: 'pug_reserve_servers', group: 'Competitive', label: 'Servers always left for PUGs', help: 'A booking is only accepted if, for its whole slot, at least this many enabled servers in its region stay unbooked. Lower it for a tournament night.', type: { kind: 'int', min: 0, max: 10 } },
  { key: 'scrim_max_servers', group: 'Competitive', label: 'Servers scrims may hold at once', help: 'A scrim is booked only if, for its whole slot, fewer than this many scrims already overlap it in its region, on top of the servers always left for PUGs, so tournament matches keep room of their own. Tournament matches are never limited by it. Lowering it refuses new scrims; scrims already booked keep their slot, and a game being played is never cut. 0 stops new scrim bookings, for a tournament night.', type: { kind: 'int', min: 0, max: 10 } },
  { key: 'booking_days_ahead', group: 'Competitive', label: 'Book up to (days ahead)', help: 'How far ahead a server can be booked.', type: { kind: 'int', min: 1, max: 60 } },
  { key: 'booking_min_minutes', group: 'Competitive', label: 'Shortest booking (minutes)', help: 'A booking holds a slot estimated from its campaigns (15 minutes, plus each campaign\'s usual length and 10, in 30 minute steps); a shorter estimate is raised to this.', type: { kind: 'int', min: 30, max: 360 } },
  { key: 'booking_playlist_max', group: 'Competitive', label: 'Campaigns per booking', help: 'How many campaigns a booking playlist may list; the only limit on one, however long its estimated slot runs.', type: { kind: 'int', min: 1, max: 8 } },
  { key: 'booking_hold_lead_minutes', group: 'Competitive', label: 'Take the box this early (minutes)', help: 'How long before the start a booking takes its server and sets it up.', type: { kind: 'int', min: 5, max: 60 } },
  { key: 'booking_protect_minutes', group: 'Competitive', label: 'Keep boxes back for bookings (minutes)', help: 'From this long before a booking starts, a new PUG will not take the last idle box that booking needs, so a PUG that starts now cannot still be running when the booking begins. Must be at least the take-the-box time.', type: { kind: 'int', min: 5, max: 180 } },
  { key: 'booking_idle_end_minutes', group: 'Competitive', label: 'End an empty booking after (minutes)', help: 'A booked server with nobody on it for this long, after the start and the no-show grace, is closed and goes back to the pool.', type: { kind: 'int', min: 5, max: 60 } },
  { key: 'booking_game_min_players', group: 'Competitive', label: 'Players on teams to record a booked game', help: 'A game on a booked server is recorded once both teams go live with at least this many humans on teams in total.', type: { kind: 'int', min: 2, max: 8 } },
  { key: 'booking_allow_grace_seconds', group: 'Competitive', label: 'Time to !allow someone (seconds)', help: 'Someone not on a booking who joins its server is kicked after this long unless a captain types !allow for them in game, which adds them as a ringer.', type: { kind: 'int', min: 15, max: 300 } },
  { key: 'booking_allow_block_minutes', group: 'Competitive', label: 'Keep a kicked player out for (minutes)', help: 'After that kick, how long they cannot rejoin that booked server. A captain adding them to the booking on the site lets them back in at once. 0 means they can rejoin straight away.', type: { kind: 'int', min: 0, max: 240 } },
  { key: 'booking_gone_minutes', group: 'Competitive', label: 'A booked server counts as gone after (minutes)', help: 'How long rcon, the live game and the server browser query must all be silent before a booking moves to another server. A server that still answers the browser query is never moved; staff are told instead.', type: { kind: 'int', min: 2, max: 15 } },
  { key: 'booking_recover_wait_minutes', group: 'Competitive', label: 'Wait for a replacement server (minutes)', help: 'After its server is gone, how long a booking waits for another one (ahead of new PUGs) before it is cancelled.', type: { kind: 'int', min: 5, max: 60 } },
  { key: 'event_ready_minutes', group: 'Competitive', label: 'Tournament ready check (minutes)', help: 'When a tournament match room opens, a captain or co-captain of each team has this long to press Ready. A team that does not loses by forfeit; if neither does, staff decide.', type: { kind: 'int', min: 2, max: 30 } },
  { key: 'event_veto_step_seconds', group: 'Competitive', label: 'Tournament veto step (seconds)', help: 'Time for each ban, pick or side choice. When it runs out the room acts for the team from its saved campaign order.', type: { kind: 'int', min: 20, max: 300 } },
  { key: 'event_lineup_minutes', group: 'Competitive', label: 'Tournament lineup lock (minutes)', help: 'Time for each team to lock its four players after the veto. When it runs out the room uses the team\'s default four, or its last lineup, or its starters.', type: { kind: 'int', min: 1, max: 15 } },
  { key: 'event_confirm_minutes', group: 'Competitive', label: 'Tournament confirm window (minutes)', help: 'After the last game of a tournament match, how long either captain has to confirm or dispute the result before it is recorded on its own. 0 records it as soon as the series ends; a problem goes to a mod, who corrects it on the Events desk.', type: { kind: 'int', min: 0, max: 60 } },
  { key: 'reschedule_autoaccept_hours', group: 'Competitive', label: 'Reschedule proposal locks after (hours)', help: 'A proposed match time the other team does not answer locks on its own after this long, when it was made far enough ahead of the proposed time (the hours ahead setting below). Captains are reminded before it locks (see below).', type: { kind: 'int', min: 1, max: 72 } },
  { key: 'event_window_lead_minutes', group: 'Competitive', label: 'Scheduled match room opens early (minutes)', help: 'How long before a scheduled tournament match time its room opens for the ready check, veto and lineups. The server is booked once the lineups lock.', type: { kind: 'int', min: 5, max: 60 } },
  { key: 'booking_close_grace_minutes', group: 'Competitive', label: 'Close a finished booking after (minutes)', help: 'After the last booked campaign of a scrim, or the last game of a tournament series, how long the server stays up (for !addcampaign on a scrim) before it closes.', type: { kind: 'int', min: 1, max: 30 } },
  { key: 'event_server_alert_minutes', group: 'Competitive', label: 'Tell staff a match waits for a server after (minutes)', help: 'A tournament match whose lineups locked but that has no idle server for this long is reported on the admin feed once. It keeps waiting.', type: { kind: 'int', min: 2, max: 60 } },
  { key: 'event_presence_fallback_minutes', group: 'Competitive', label: 'Hold a match nobody could watch after (minutes)', help: 'When the grace to connect ends and the server has not answered rcon for this long, nobody is forfeited for not showing: the match is put on hold for staff instead.', type: { kind: 'int', min: 1, max: 15 } },
  { key: 'event_slot_minutes', group: 'Competitive', label: 'Server time kept back per scheduled match (minutes)', help: 'A scheduled tournament match not yet booked keeps a server back for this long from its time: scrims cannot book over it, and the PUG queue, side games and practice leave a server for it.', type: { kind: 'int', min: 60, max: 360 } },
  { key: 'reschedule_min_ahead_minutes', group: 'Competitive', label: 'Propose a match time at least (minutes ahead)', help: 'A captain\'s proposed time for a scheduled tournament match must be at least this far in the future. Keep it above the room\'s early opening.', type: { kind: 'int', min: 60, max: 1440 } },
  { key: 'reschedule_autoaccept_min_ahead_hours', group: 'Competitive', label: 'A proposal can lock on its own when made (hours ahead)', help: 'An unanswered reschedule proposal locks on its own only when it was made at least this long before the proposed time; a later one needs an answer. At least 25, so the lock always falls after the proposal.', type: { kind: 'int', min: 25, max: 168 } },
  { key: 'reschedule_reminder_hours', group: 'Competitive', label: 'Remind captains before a proposal locks (hours)', help: 'The other team\'s captains get a DM this long before an unanswered proposal locks on its own.', type: { kind: 'int', min: 1, max: 48 } },
  { key: 'draft_offer_minutes', group: 'Competitive', label: 'Captaincy offer window', help: 'Minutes a signup has to accept a captaincy offer before it goes to the next willing player.', type: { kind: 'int', min: 5, max: 240 } },
  { key: 'scrim_accept_campaigns_max', group: 'Competitive', label: 'Campaigns an accepter may add', help: 'How many campaigns of their own the accepting captain may add to a scrim post, on top of the poster\'s list. 0 means they can only take the poster\'s list as is.', type: { kind: 'int', min: 0, max: 4 } },
  { key: 'scrim_late_cancel_hours', group: 'Competitive', label: 'Late cancel (hours before the start)', help: 'A side that cancels a booked scrim less than this long before the start gets a late cancel on its record, unless the other side or staff excuse it. 0 means never.', type: { kind: 'int', min: 0, max: 24 } },
  { key: 'scrim_reliability_public', group: 'Competitive', label: 'Scrim record public', help: 'Off: a side\'s scrim record is shown only to staff and to the side itself. On: everyone sees a Reliable badge on posts and team pages.', type: { kind: 'choice', options: [{ value: 'off', label: 'Off' }, { value: 'on', label: 'On' }] } },
  { key: 'scrim_show_sr', group: 'Competitive', label: 'Show SR on scrims', help: 'On: scrim posts, offers, cards and DMs show each side\'s average SR, and posts can set an SR range with a Fits my SR filter. Off: SR is left out everywhere, for when there are too few teams for it to mean much.', type: { kind: 'choice', options: [{ value: 'off', label: 'Off' }, { value: 'on', label: 'On' }] } },
  { key: 'scrim_night_day', group: 'Competitive', label: 'Scrim night day', help: 'A weekly scrim night to cluster activity: a banner on the scrim board, posts inside it highlighted, and a reminder in the scrims channel 2 hours before. Off hides it.', type: { kind: 'choice', options: [
    { value: 'off', label: 'Off' },
    { value: 'monday', label: 'Monday' },
    { value: 'tuesday', label: 'Tuesday' },
    { value: 'wednesday', label: 'Wednesday' },
    { value: 'thursday', label: 'Thursday' },
    { value: 'friday', label: 'Friday' },
    { value: 'saturday', label: 'Saturday' },
    { value: 'sunday', label: 'Sunday' },
  ] } },
  { key: 'scrim_night_start_utc', group: 'Competitive', label: 'Scrim night start (UTC)', help: 'When scrim night starts, as 24 hour HH:MM in UTC. An unreadable value is treated the same as scrim night being off.', type: { kind: 'string', maxLength: 5, allowEmpty: false } },
  { key: 'scrim_night_hours', group: 'Competitive', label: 'Scrim night length (hours)', help: 'How long the scrim night window lasts, from its start. It may cross midnight UTC.', type: { kind: 'int', min: 1, max: 12 } },
  { key: 'saferoom_empty_minutes', group: 'Saferoom Night', label: 'End an empty game after (minutes)', help: 'A Saferoom game whose server has had nobody on it for this long ends on its own and the server goes back to the pool. When every game of the night has ended that way, the night closes itself.', type: { kind: 'int', min: 5, max: 60 } },
  { key: 'saferoom_max_games', group: 'Saferoom Night', label: 'Games at once', help: 'How many Saferoom games a night may have open at the same time, each on its own server. A game never takes a server a PUG or a booking is using: with none free it waits.', type: { kind: 'int', min: 1, max: 6 } },
];

const BY_KEY = new Map(SETTINGS_SCHEMA.map((d) => [d.key, d]));

export function settingDef(key: string): SettingDef | undefined {
  return BY_KEY.get(key);
}

export type Validated = { ok: true; value: string } | { ok: false; error: string };

/** Turn a submitted value into the stored string, or say why not.
 *
 *  `campaignSlugs` is how a custom campaign becomes selectable: the pool is
 *  validated against whatever the registry currently holds, not against the
 *  base four. Callers without a registry to hand get CAMPAIGNS minus
 *  DLC4_CAMPAIGNS: the campaigns that need no install check at all, which is
 *  the only default that stays safe as CAMPAIGNS grows. Hardcoding the base
 *  four here would silently rot the moment a stock campaign starts requiring
 *  something to be installed, exactly as happened when dlc4 landed. */
export function validateSetting(
  key: string, raw: unknown, opts: { campaignSlugs?: Set<string> } = {},
): Validated {
  const def = BY_KEY.get(key);
  if (!def) return { ok: false, error: 'unknown setting' };
  const t = def.type;
  switch (t.kind) {
    case 'int': {
      const n = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : NaN;
      if (!Number.isInteger(n) || n < t.min || n > t.max) {
        return { ok: false, error: `must be a whole number between ${t.min} and ${t.max}` };
      }
      return { ok: true, value: String(n) };
    }
    case 'string': {
      if (typeof raw !== 'string') return { ok: false, error: 'must be text' };
      const v = raw.trim();
      if (!v && !t.allowEmpty) return { ok: false, error: 'cannot be empty' };
      if (v.length > t.maxLength) return { ok: false, error: `at most ${t.maxLength} characters` };
      // The mod call card pings <@&value>. A pasted mention or a role name
      // would post a broken ping on every call, so only a Discord id passes.
      if ((key === 'mod_call_role_id' || key === 'discord_pug_role_id') && v !== '' && !/^\d{17,20}$/.test(v)) {
        return { ok: false, error: 'must be a Discord role id (17 to 20 digits), or empty' };
      }
      // Staff and caster roles (owner 2026-11-22): any number of role ids, stored as "a, b".
      if (key === 'discord_staff_role_id' || key === 'saferoom_voice_role_ids') {
        const ids = v.split(/[\s,]+/).filter(Boolean);
        if (ids.some((id) => !/^\d{17,20}$/.test(id))) return { ok: false, error: 'must be Discord role ids (17 to 20 digits) separated by commas, or empty' };
        if (ids.length > 10) return { ok: false, error: 'at most 10 roles' };
        return { ok: true, value: [...new Set(ids)].join(', ') };
      }
      if (key === 'discord_queue_alert_channel_id' && v !== '' && !/^\d{17,20}$/.test(v)) {
        return { ok: false, error: 'must be a Discord channel id (17 to 20 digits), or empty' };
      }
      return { ok: true, value: v };
    }
    case 'bool':
      if (raw === true || raw === '1' || raw === 1) return { ok: true, value: '1' };
      if (raw === false || raw === '0' || raw === 0) return { ok: true, value: '0' };
      return { ok: false, error: 'must be on or off' };
    case 'campaigns': {
      if (!Array.isArray(raw) || (raw.length === 0 && !t.allowEmpty)) return { ok: false, error: 'pick at least one campaign' };
      if (t.maxItems !== undefined && new Set(raw).size > t.maxItems) return { ok: false, error: `pick at most ${t.maxItems}` };
      const known = opts.campaignSlugs
        ?? new Set(Object.keys(CAMPAIGNS).filter((slug) => !DLC4_CAMPAIGNS.has(slug)));
      const unknown = raw.filter((c) => typeof c !== 'string' || !known.has(c));
      if (unknown.length) return { ok: false, error: `unknown campaign: ${unknown.join(', ')}` };
      return { ok: true, value: JSON.stringify([...new Set(raw as string[])]) };
    }
    case 'choice': {
      const hit = t.options.find((o) => o.value === raw);
      if (!hit) return { ok: false, error: `must be one of: ${t.options.map((o) => o.label).join(', ')}` };
      return { ok: true, value: hit.value };
    }
    case 'intList': {
      if (!Array.isArray(raw) || raw.length > t.maxItems) return { ok: false, error: `a list of up to ${t.maxItems} numbers` };
      if (raw.some((n) => !Number.isInteger(n) || n < t.min || n > t.max)) {
        return { ok: false, error: `every number must be between ${t.min} and ${t.max}` };
      }
      return { ok: true, value: JSON.stringify(raw) };
    }
  }
}

/** The roles let into every team voice channel (discord_staff_role_id): staff
 *  and casters, one or more ids. Older single-id values read the same way. */
export function staffRoleIdsOf(value: string | null | undefined): string[] {
  return [...new Set((value ?? '').split(/[\s,]+/).filter((id) => /^\d{17,20}$/.test(id)))];
}
