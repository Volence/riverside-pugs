import Database from 'better-sqlite3';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { ensureTicketSchema } from './tickets/schema.js';
import { ensureCommunitySchema } from './community/schema.js';
import { migrateLegacyReports } from './tickets/migrate.js';
import { widenTicketIdentity } from './tickets/identityMigration.js';
import { deploySlug } from './releaseStage.js';
import { seedRulesetTemplates } from './rulesets.js';
import { ensureAppealSchema } from './appeals/schema.js';
import { ensureIpWatchSchema } from './ipWatch.js';
import { ensureEvaderSchema } from './evaderPeople.js';
import { ensureNewcomerSchema } from './integrity/newcomer.js';
import { ensureDataFeedsSchema } from './dataFeeds.js';
import { markIgnoredLilac } from './lilacIgnore.js';

export type DB = Database.Database;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS players (
  steamid TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  avatar TEXT,
  status TEXT NOT NULL DEFAULT 'invited' CHECK (status IN ('invited','active','banned')),
  is_admin INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
-- A player's off-site presence. Handles, never URLs: the URL is generated
-- server-side from a per-platform template, so there is no code path that
-- renders a link a player typed. On a public site that has already had one
-- identity forgery bug, a free URL field is somewhere to hang a phishing link.
--
-- Deliberately no CHECK on 'platform', unlike most of this schema. SQLite
-- cannot alter a CHECK without rebuilding the table, which would make adding a
-- platform exactly the migration this table exists to avoid. The permitted set
-- lives in LINK_PLATFORMS in src/profileFields.ts, which has to be correct
-- anyway because it also builds the URLs.
CREATE TABLE IF NOT EXISTS player_links (
  player_id TEXT NOT NULL REFERENCES players(steamid),
  platform  TEXT NOT NULL,
  handle    TEXT NOT NULL,
  PRIMARY KEY (player_id, platform)
);
-- The Twitch poll cache, overwritten every minute. Separate from 'players' on
-- purpose: this is volatile data on a hot write path, and it must never touch
-- the row where identity, admin flag and ban status live.
--
-- 'checked_at' is always written, even when nothing changed, because the read
-- path uses it to decide the cache is too stale to claim anyone is live. A
-- LIVE badge stuck on forever after the poller dies would make the whole page
-- untrustworthy; a wrong "offline" is a shrug.
CREATE TABLE IF NOT EXISTS twitch_status (
  player_id    TEXT PRIMARY KEY REFERENCES players(steamid),
  is_live      INTEGER NOT NULL DEFAULT 0,
  title        TEXT,
  game_name    TEXT,
  viewers      INTEGER,
  thumbnail    TEXT,
  started_at       TEXT,
  last_live_at     TEXT,
  last_pug_live_at TEXT,
  checked_at       TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_twitch_status_live ON twitch_status (is_live, viewers DESC);
CREATE TABLE IF NOT EXISTS seasons (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  started_at TEXT NOT NULL DEFAULT (datetime('now')),
  ended_at TEXT
);
CREATE TABLE IF NOT EXISTS player_ratings (
  player_id TEXT NOT NULL REFERENCES players(steamid),
  season_id INTEGER NOT NULL REFERENCES seasons(id),
  mu REAL NOT NULL,
  sigma REAL NOT NULL,
  wins INTEGER NOT NULL DEFAULT 0,
  losses INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (player_id, season_id)
);
CREATE TABLE IF NOT EXISTS servers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  host TEXT NOT NULL,
  port INTEGER NOT NULL,
  rcon_port INTEGER NOT NULL,
  rcon_password TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'offline' CHECK (status IN ('idle','reserved','live','offline'))
);
-- A box held for a queue side game (2v2/3v3 while the queue fills). A row,
-- not a servers.status value, for the practice_leases reasons: see the
-- comment on that table. Internal bookkeeping only; nothing reads it for
-- display, and side games are never recorded anywhere else.
CREATE TABLE IF NOT EXISTS side_games (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  server_id   INTEGER NOT NULL REFERENCES servers(id),
  token       TEXT NOT NULL,
  password    TEXT NOT NULL,
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  ended_at    TEXT,
  end_reason  TEXT
);
CREATE INDEX IF NOT EXISTS side_games_open ON side_games (server_id) WHERE ended_at IS NULL;
-- Saferoom Nights: an admin-held casual night of unrated 4v4 games
-- (docs/superpowers/specs/2026-12-07-saferoom-nights-design.md). A night has
-- one password and its voice channels; each game holds one box while open
-- (server_id NULL while it waits for one), the 'saferoom' arm of
-- open_server_holds. A person belongs to one game of the night at a time;
-- side NULL = unassigned (moved to spectator on the box).
CREATE TABLE IF NOT EXISTS saferoom_nights (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  started_by        TEXT NOT NULL,
  started_at        TEXT NOT NULL DEFAULT (datetime('now')),
  ended_at          TEXT,
  end_reason        TEXT,
  password          TEXT NOT NULL,
  voice_category_id TEXT,
  voice_meetup_id   TEXT
);
CREATE TABLE IF NOT EXISTS saferoom_games (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  night_id          INTEGER NOT NULL REFERENCES saferoom_nights(id),
  number            INTEGER NOT NULL,
  server_id         INTEGER REFERENCES servers(id),
  wanted_server_id  INTEGER,
  requested_at      TEXT NOT NULL DEFAULT (datetime('now')),
  ready_at          TEXT,
  ended_at          TEXT,
  end_reason        TEXT,
  voice_a_id        TEXT,
  voice_b_id        TEXT,
  campaign          TEXT,
  map_requested_at  TEXT,
  first_side        TEXT NOT NULL DEFAULT 'a' CHECK (first_side IN ('a','b')),
  campaigns_played  INTEGER NOT NULL DEFAULT 0,
  empty_since       TEXT
);
CREATE INDEX IF NOT EXISTS saferoom_games_open ON saferoom_games (server_id) WHERE ended_at IS NULL;
CREATE TABLE IF NOT EXISTS saferoom_people (
  night_id  INTEGER NOT NULL,
  game_id   INTEGER NOT NULL,
  steamid   TEXT NOT NULL,
  name      TEXT,
  side      TEXT CHECK (side IN ('a','b')),
  seen_at   TEXT,
  PRIMARY KEY (night_id, steamid)
);
CREATE TABLE IF NOT EXISTS matches (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  season_id INTEGER NOT NULL REFERENCES seasons(id),
  state TEXT NOT NULL CHECK (state IN ('configuring','live','completed','aborted')),
  campaign TEXT NOT NULL,
  server_id INTEGER REFERENCES servers(id),
  token TEXT,
  team_a_score INTEGER NOT NULL DEFAULT 0,
  team_b_score INTEGER NOT NULL DEFAULT 0,
  winner TEXT CHECK (winner IN ('a','b','draw')),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  ended_at TEXT
);
-- Competitive platform (docs/superpowers/specs/2026-09-30-competitive-foundation-design.md).
-- Game configs staff approve for events and bookings; the balance layer
-- everyone plays by default is 'standard' (pug_match.cfg).
CREATE TABLE IF NOT EXISTS game_configs (
  key     TEXT PRIMARY KEY,
  label   TEXT NOT NULL,
  cfg     TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1
);
-- Named match-rule profiles. A match copies the rules it was played under into
-- matches.rules_json, so editing a ruleset never rewrites history.
CREATE TABLE IF NOT EXISTS rulesets (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  name        TEXT NOT NULL UNIQUE,
  rules_json  TEXT NOT NULL,
  template    INTEGER NOT NULL DEFAULT 0,
  created_by  TEXT,
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  archived_at TEXT
);
-- Teams (competitive platform, spec part 1 section 2). Rows are never
-- deleted: a disbanded team keeps its page and slug, and a member who left
-- keeps their row with left_at set. name_key / tag_key are the
-- case-insensitive forms the uniqueness rule compares; only live teams hold
-- a name or tag. origin_ref is the draft event or scrim booking a team came
-- from (specs 3 and 4).
CREATE TABLE IF NOT EXISTS teams (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  name            TEXT NOT NULL,
  name_key        TEXT NOT NULL,
  tag             TEXT NOT NULL,
  tag_key         TEXT NOT NULL,
  slug            TEXT NOT NULL UNIQUE,
  logo_key        TEXT,
  region          TEXT NOT NULL DEFAULT 'na',
  captain_steamid TEXT NOT NULL REFERENCES players(steamid),
  created_by      TEXT NOT NULL REFERENCES players(steamid),
  origin          TEXT NOT NULL DEFAULT 'site' CHECK (origin IN ('site','draft','pickup')),
  origin_ref      TEXT,
  join_link_token TEXT,
  created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  disbanded_at    TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS teams_name_live ON teams (name_key) WHERE disbanded_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS teams_tag_live ON teams (tag_key) WHERE disbanded_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS teams_join_token ON teams (join_link_token) WHERE join_link_token IS NOT NULL;
CREATE TABLE IF NOT EXISTS team_members (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  team_id   INTEGER NOT NULL REFERENCES teams(id),
  steamid   TEXT NOT NULL REFERENCES players(steamid),
  role      TEXT NOT NULL CHECK (role IN ('captain','cocaptain','member')),
  joined_at TEXT NOT NULL,
  left_at   TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS team_members_active ON team_members (team_id, steamid) WHERE left_at IS NULL;
CREATE INDEX IF NOT EXISTS team_members_player ON team_members (steamid) WHERE left_at IS NULL;
CREATE TABLE IF NOT EXISTS team_invites (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  team_id      INTEGER NOT NULL REFERENCES teams(id),
  steamid      TEXT NOT NULL REFERENCES players(steamid),
  invited_by   TEXT NOT NULL REFERENCES players(steamid),
  created_at   TEXT NOT NULL,
  responded_at TEXT,
  response     TEXT CHECK (response IN ('accepted','declined','cancelled'))
);
CREATE UNIQUE INDEX IF NOT EXISTS team_invites_open ON team_invites (team_id, steamid) WHERE responded_at IS NULL;
-- Server bookings (competitive platform, spec part 1 section 3; plan 4a).
-- A booking reserves capacity in a region from the moment it is made. At its
-- start minus booking_hold_lead_minutes it takes a concrete box, which it
-- holds through open_server_holds (kind 'booking', rank 0) until the
-- wind-down restart has finished: ending_at is set when the end starts,
-- ended_at only once the box is back, as for practice_leases. A booking that
-- never had a box gets both at once. state says how it is going; the
-- terminal states are ended, cancelled and no_show.
CREATE TABLE IF NOT EXISTS bookings (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  purpose          TEXT NOT NULL CHECK (purpose IN ('scrim','tournament')),
  region           TEXT NOT NULL DEFAULT 'na',
  starts_at        TEXT NOT NULL,
  ends_at          TEXT NOT NULL,
  state            TEXT NOT NULL DEFAULT 'scheduled'
                   CHECK (state IN ('scheduled','held','setup','ready','active','ended','cancelled','no_show')),
  server_id        INTEGER REFERENCES servers(id),
  password         TEXT NOT NULL,
  tv_password      TEXT NOT NULL,
  game_config      TEXT NOT NULL,
  rules_json       TEXT NOT NULL,
  playlist_json    TEXT NOT NULL,
  extended_minutes INTEGER NOT NULL DEFAULT 0,
  created_by       TEXT NOT NULL REFERENCES players(steamid),
  created_at       TEXT NOT NULL,
  held_at          TEXT,
  ready_at         TEXT,
  setup_attempts   INTEGER NOT NULL DEFAULT 0,
  last_human_at    TEXT,
  reminded_60_at   TEXT,
  reminded_15_at   TEXT,
  warned_minutes   INTEGER,
  ending_at        TEXT,
  ended_at         TEXT,
  end_reason       TEXT,
  cancelled_by     TEXT REFERENCES players(steamid),
  cancel_side      TEXT CHECK (cancel_side IN ('a','b')),
  cancel_reason    TEXT
);
CREATE INDEX IF NOT EXISTS bookings_open ON bookings (starts_at) WHERE ended_at IS NULL;
CREATE TABLE IF NOT EXISTS booking_sides (
  booking_id      INTEGER NOT NULL REFERENCES bookings(id),
  side            TEXT NOT NULL CHECK (side IN ('a','b')),
  team_id         INTEGER REFERENCES teams(id),
  captain_steamid TEXT NOT NULL REFERENCES players(steamid),
  confirmed_at    TEXT,
  peak_present    INTEGER NOT NULL DEFAULT 0,
  no_show_at      TEXT,
  PRIMARY KEY (booking_id, side)
);
CREATE TABLE IF NOT EXISTS booking_people (
  booking_id INTEGER NOT NULL REFERENCES bookings(id),
  side       TEXT NOT NULL CHECK (side IN ('a','b')),
  steamid    TEXT NOT NULL REFERENCES players(steamid),
  role       TEXT NOT NULL CHECK (role IN ('player','ringer','spectator')),
  status     TEXT NOT NULL CHECK (status IN ('invited','accepted')),
  added_by   TEXT NOT NULL REFERENCES players(steamid),
  added_at   TEXT NOT NULL,
  PRIMARY KEY (booking_id, steamid)
);
-- The audit trail: one row per state change or edit, written in the same
-- transaction. actor is null for the runner's own changes.
CREATE TABLE IF NOT EXISTS booking_events (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  booking_id INTEGER NOT NULL REFERENCES bookings(id),
  at         TEXT NOT NULL,
  actor      TEXT,
  event      TEXT NOT NULL,
  detail     TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS booking_events_booking ON booking_events (booking_id, id);
-- A booked scrim's private voice (plan 4c): one category and a channel per
-- side, made when the booking is ready. deleted_at when the end removed them.
CREATE TABLE IF NOT EXISTS booking_voice (
  booking_id  INTEGER PRIMARY KEY REFERENCES bookings(id),
  category_id TEXT NOT NULL,
  side_a_id   TEXT NOT NULL,
  side_b_id   TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  deleted_at  TEXT
);
-- An event's team voice (owner 2026-10-24): one private category per event
-- and a private voice channel per entry, made once the teams are known and
-- removed when the event is over or the entry is out. deleted_at when gone.
CREATE TABLE IF NOT EXISTS event_entry_voice (
  entry_id    INTEGER PRIMARY KEY REFERENCES event_entries(id),
  event_id    INTEGER NOT NULL REFERENCES events(id),
  category_id TEXT NOT NULL,
  channel_id  TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  deleted_at  TEXT
);
-- A tournament match's own voice heading (owner 2026-10-24): while the match
-- is being played, a private category named after it holds its two teams'
-- event_entry_voice channels; they go back under the event's category after.
CREATE TABLE IF NOT EXISTS event_match_voice (
  match_id    INTEGER PRIMARY KEY REFERENCES event_matches(id),
  event_id    INTEGER NOT NULL REFERENCES events(id),
  category_id TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  deleted_at  TEXT
);
-- Casters both captains invited to a booked scrim (plan 4c). Each side's
-- manager sets their half; the caster sees the booking's games, live feed and
-- relay only while both halves are set and they still hold is_caster in good
-- standing (src/bookings/casters.ts). A row with both halves empty is deleted.
CREATE TABLE IF NOT EXISTS booking_casters (
  booking_id     INTEGER NOT NULL REFERENCES bookings(id),
  caster_steamid TEXT NOT NULL REFERENCES players(steamid),
  invited_by_a   TEXT,
  invited_by_b   TEXT,
  created_at     TEXT NOT NULL,
  PRIMARY KEY (booking_id, caster_steamid)
);
-- Opt-outs from src/notify/. A missing row means the player gets that type.
CREATE TABLE IF NOT EXISTS notification_prefs (
  steamid TEXT NOT NULL REFERENCES players(steamid),
  type    TEXT NOT NULL,
  enabled INTEGER NOT NULL,
  PRIMARY KEY (steamid, type)
);
-- Looking-for-scrim posts (scrim board plan 1, spec part 4 section 1). A post
-- reserves nothing: createPost (src/scrims/scrims.ts) only checks that the
-- slot COULD be booked (capacity, booking allowance) up front, so accepting
-- it later can always succeed. target_team_id null is a public post; set, a
-- direct challenge seen only by that team's managers. booking_id is filled in
-- once confirmAccept books the server.
CREATE TABLE IF NOT EXISTS scrim_posts (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  side_kind       TEXT NOT NULL CHECK (side_kind IN ('team','pickup')),
  team_id         INTEGER REFERENCES teams(id),
  captain_steamid TEXT NOT NULL REFERENCES players(steamid),
  region          TEXT NOT NULL DEFAULT 'na',
  starts_at       TEXT NOT NULL,
  block_minutes   INTEGER NOT NULL,
  campaigns_json  TEXT NOT NULL,
  sr_range        INTEGER,
  note            TEXT NOT NULL DEFAULT '',
  status          TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','pending','booked','expired','withdrawn')),
  created_at      TEXT NOT NULL,
  target_team_id  INTEGER REFERENCES teams(id),
  booking_id      INTEGER REFERENCES bookings(id)
);
CREATE INDEX IF NOT EXISTS scrim_posts_status_starts ON scrim_posts (status, starts_at);
-- Acceptances of a scrim post (plan 1 section 2). Several sides may accept
-- one open post; confirmAccept picks one, which becomes 'chosen', and every
-- other pending acceptance on that post becomes 'declined'. campaigns_json is
-- the accepter's own picks, up to scrim_accept_campaigns_max, empty meaning
-- they take the poster's list as is.
CREATE TABLE IF NOT EXISTS scrim_accepts (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  post_id         INTEGER NOT NULL REFERENCES scrim_posts(id),
  side_kind       TEXT NOT NULL CHECK (side_kind IN ('team','pickup')),
  team_id         INTEGER REFERENCES teams(id),
  captain_steamid TEXT NOT NULL REFERENCES players(steamid),
  campaigns_json  TEXT NOT NULL DEFAULT '[]',
  status          TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','chosen','declined','expired','withdrawn')),
  created_at      TEXT NOT NULL,
  responded_at    TEXT
);
CREATE INDEX IF NOT EXISTS scrim_accepts_post_status ON scrim_accepts (post_id, status);
-- Private reviews of the opponent after a booked scrim (scrim board plan 2,
-- Ruling 5): one row per booking per reviewing side, edited in place until
-- the window closes. Only staff ever see a row; teams see an aggregate of the
-- reviews they received (src/scrims/reviews.ts). tags_json is an array of
-- REVIEW_TAGS keys.
CREATE TABLE IF NOT EXISTS scrim_reviews (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  booking_id INTEGER NOT NULL REFERENCES bookings(id),
  by_side    TEXT NOT NULL CHECK (by_side IN ('a','b')),
  reviewer   TEXT NOT NULL REFERENCES players(steamid),
  thumbs     INTEGER NOT NULL CHECK (thumbs IN (1,-1)),
  tags_json  TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (booking_id, by_side)
);
CREATE INDEX IF NOT EXISTS scrim_reviews_booking ON scrim_reviews (booking_id);
-- Scrim blocks (scrim blocks plan): a party (a team, or a pickup captain for
-- themselves) that never meets a team or a player through the scrim system,
-- in either direction (src/scrims/blocks.ts). Exactly one blocker column and
-- exactly one target column is set. The unique indexes fold the NULL target
-- column with COALESCE, so the same pair cannot be stored twice.
CREATE TABLE IF NOT EXISTS scrim_blocks (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  blocker_team_id INTEGER REFERENCES teams(id),
  blocker_steamid TEXT REFERENCES players(steamid),
  target_team_id  INTEGER REFERENCES teams(id),
  target_steamid  TEXT REFERENCES players(steamid),
  created_by      TEXT NOT NULL REFERENCES players(steamid),
  created_at      TEXT NOT NULL,
  CHECK ((blocker_team_id IS NULL) <> (blocker_steamid IS NULL)),
  CHECK ((target_team_id IS NULL) <> (target_steamid IS NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS scrim_blocks_team_pair
  ON scrim_blocks (blocker_team_id, COALESCE(target_team_id, 0), COALESCE(target_steamid, '')) WHERE blocker_team_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS scrim_blocks_pickup_pair
  ON scrim_blocks (blocker_steamid, COALESCE(target_team_id, 0), COALESCE(target_steamid, '')) WHERE blocker_steamid IS NOT NULL;
CREATE INDEX IF NOT EXISTS scrim_blocks_target_team ON scrim_blocks (target_team_id);
CREATE INDEX IF NOT EXISTS scrim_blocks_target_steamid ON scrim_blocks (target_steamid);
-- Tournaments (spec part 2 sections 1 and 2; plan T1a). An event is a chain
-- of stages. status walks draft -> announced -> registration -> checkin ->
-- live -> finished, or stops at cancelled; every value the later plans need
-- is in the CHECK now, because widening one means rebuilding the table. Only
-- src/events/events.ts writes events, event_stages and event_log, each write
-- one transaction together with its event_log row (tests/eventLogGuard.test.ts).
-- eligibility_json, checkin_json and roster_json hold the shapes in
-- src/events/validate.ts. banner_key is the banner's community store key
-- (sha256), set by src/events/events.ts setEventBanner.
CREATE TABLE IF NOT EXISTS events (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  slug              TEXT NOT NULL UNIQUE,
  name              TEXT NOT NULL,
  banner_key        TEXT,
  region            TEXT NOT NULL DEFAULT 'na',
  organizer_steamid TEXT NOT NULL REFERENCES players(steamid),
  official          INTEGER NOT NULL DEFAULT 1 CHECK (official IN (0,1)),
  entry_kind        TEXT NOT NULL CHECK (entry_kind IN ('team','draft')),
  status            TEXT NOT NULL DEFAULT 'draft'
                    CHECK (status IN ('draft','announced','registration','checkin','live','finished','cancelled')),
  starts_at         TEXT NOT NULL,
  description       TEXT NOT NULL DEFAULT '',
  eligibility_json  TEXT NOT NULL,
  team_cap          INTEGER,
  checkin_json      TEXT NOT NULL,
  roster_json       TEXT NOT NULL,
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL,
  finished_at       TEXT,
  cancelled_at      TEXT,
  cancel_reason     TEXT
);
CREATE INDEX IF NOT EXISTS events_starts ON events (starts_at);
-- rules_json is the ruleset snapshot: null while the event is a draft, taken
-- at publish and on every stage edit after it, frozen once the stage starts
-- (a later plan). chapters null means standard (every chapter but the
-- finale). Reordering goes through negative ordinals inside one transaction,
-- so the unique index never sees two stages on one number.
CREATE TABLE IF NOT EXISTS event_stages (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id           INTEGER NOT NULL REFERENCES events(id),
  ordinal            INTEGER NOT NULL,
  type               TEXT NOT NULL CHECK (type IN ('single_elim','double_elim','round_robin','swiss','league')),
  config_json        TEXT NOT NULL,
  ruleset_id         INTEGER NOT NULL REFERENCES rulesets(id),
  rules_json         TEXT,
  game_config        TEXT NOT NULL DEFAULT 'standard',
  campaign_pool_json TEXT NOT NULL,
  veto_type          TEXT NOT NULL CHECK (veto_type IN ('ban_to_one','home_away','pick_ban')),
  chapters           INTEGER,
  scheduling         TEXT NOT NULL CHECK (scheduling IN ('rolling','window')),
  advance_count      INTEGER,
  status             TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','live','finished')),
  created_at         TEXT NOT NULL,
  updated_at         TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS event_stages_ordinal ON event_stages (event_id, ordinal);
-- Entries and their rosters (spec part 2 section 2). Made here so the schema
-- lands in one piece; tournaments plan T1b writes them. name, tag and
-- logo_key are snapshots taken at registration, so a later rename or disband
-- never rewrites an archived event. A place on a roster is closed with
-- removed_at, never deleted.
CREATE TABLE IF NOT EXISTS event_entries (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id      INTEGER NOT NULL REFERENCES events(id),
  team_id       INTEGER REFERENCES teams(id),
  name          TEXT NOT NULL,
  tag           TEXT NOT NULL DEFAULT '',
  logo_key      TEXT,
  seed          INTEGER,
  status        TEXT NOT NULL DEFAULT 'registered'
                CHECK (status IN ('registered','checked_in','dropped','disqualified','eliminated','placed')),
  placement     INTEGER,
  registered_by TEXT NOT NULL REFERENCES players(steamid),
  created_at    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS event_entries_event ON event_entries (event_id);
-- One active entry per team per event (plan T1b). A dropped entry frees the
-- team to register again; a disqualified one does not.
CREATE UNIQUE INDEX IF NOT EXISTS event_entries_team_active ON event_entries (event_id, team_id)
  WHERE team_id IS NOT NULL AND status <> 'dropped';
CREATE TABLE IF NOT EXISTS event_entry_players (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  entry_id   INTEGER NOT NULL REFERENCES event_entries(id),
  steamid    TEXT NOT NULL REFERENCES players(steamid),
  role       TEXT NOT NULL CHECK (role IN ('starter','sub','coach')),
  added_at   TEXT NOT NULL,
  removed_at TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS event_entry_players_active ON event_entry_players (entry_id, steamid) WHERE removed_at IS NULL;
CREATE INDEX IF NOT EXISTS event_entry_players_player ON event_entry_players (steamid) WHERE removed_at IS NULL;
-- The audit trail, shaped like booking_events: one row per state change or
-- edit, written in the same transaction. actor is null for the engine's own
-- changes (later plans).
CREATE TABLE IF NOT EXISTS event_log (
  id       INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id INTEGER NOT NULL REFERENCES events(id),
  at       TEXT NOT NULL,
  actor    TEXT,
  action   TEXT NOT NULL,
  detail   TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS event_log_event ON event_log (event_id, id);
-- Drafts plan D1: individual signups for a draft-kind event, and the
-- captaincy offers made down the SR list. role and role_manual are the
-- working cut (src/events/drafts.ts owns every write). One active signup per
-- player per event; withdrawing keeps the row and a new signup adds one.
CREATE TABLE IF NOT EXISTS draft_signups (
  id              INTEGER PRIMARY KEY,
  event_id        INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  steamid         TEXT NOT NULL REFERENCES players(steamid),
  captain_pref    TEXT NOT NULL CHECK (captain_pref IN ('want','willing','no')),
  note            TEXT,
  created_at      TEXT NOT NULL,
  withdrawn_at    TEXT,
  withdraw_reason TEXT CHECK (withdraw_reason IS NULL OR withdraw_reason IN ('withdrawn','removed','ineligible')),
  role            TEXT CHECK (role IS NULL OR role IN ('captain','pool','bench')),
  role_manual     INTEGER NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX IF NOT EXISTS draft_signups_active ON draft_signups (event_id, steamid) WHERE withdrawn_at IS NULL;
CREATE TABLE IF NOT EXISTS draft_captain_offers (
  id          INTEGER PRIMARY KEY,
  event_id    INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  steamid     TEXT NOT NULL REFERENCES players(steamid),
  offered_at  TEXT NOT NULL,
  expires_at  TEXT NOT NULL,
  answer      TEXT CHECK (answer IS NULL OR answer IN ('accept','decline','expired','stopped')),
  answered_at TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS draft_offers_open ON draft_captain_offers (event_id) WHERE answer IS NULL;

-- Drafts plan D2b1: the live draft room. src/events/draftRoom.ts owns every
-- write. One room per event; status 'ready' before Start (a live draft with
-- no row reads as ready). A pick is undone by flagging undone_at, never by a
-- delete; the two partial unique indexes allow one live pick per slot and one
-- per player. No players foreign keys: the data lives one night and the
-- account merge needs no case for it (plan Ruling 4).
CREATE TABLE IF NOT EXISTS draft_rooms (
  event_id       INTEGER PRIMARY KEY REFERENCES events(id) ON DELETE CASCADE,
  status         TEXT NOT NULL CHECK (status IN ('ready','running','paused','done')),
  order_json     TEXT NOT NULL DEFAULT '[]',
  pick_seconds   INTEGER NOT NULL,
  deadline_at    TEXT,
  paused_left_ms INTEGER,
  started_at     TEXT,
  finished_at    TEXT,
  delegates_json TEXT NOT NULL DEFAULT '{}'
);
CREATE TABLE IF NOT EXISTS draft_picks (
  id              INTEGER PRIMARY KEY,
  event_id        INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  round           INTEGER NOT NULL,
  pick_no         INTEGER NOT NULL,
  captain_steamid TEXT NOT NULL,
  steamid         TEXT NOT NULL,
  auto            INTEGER NOT NULL DEFAULT 0 CHECK (auto IN (0,1)),
  at              TEXT NOT NULL,
  undone_at       TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS draft_picks_live_slot ON draft_picks (event_id, pick_no) WHERE undone_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS draft_picks_live_player ON draft_picks (event_id, steamid) WHERE undone_at IS NULL;
CREATE TABLE IF NOT EXISTS draft_pick_lists (
  event_id        INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  captain_steamid TEXT NOT NULL,
  list_json       TEXT NOT NULL DEFAULT '[]',
  updated_at      TEXT NOT NULL,
  PRIMARY KEY (event_id, captain_steamid)
);
-- Drafts plan D3a: bench stand-ins. src/events/standins.ts owns every write.
-- One request per missing player of a team (scope 'match': the team's next
-- unfinished match, stored in match_id; 'event': the rest of the event), and
-- one row per offer to a bench player. No players or event_matches foreign
-- keys (plan Ruling 16).
CREATE TABLE IF NOT EXISTS draft_standins (
  id            INTEGER PRIMARY KEY,
  event_id      INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  entry_id      INTEGER NOT NULL,
  out_steamid   TEXT NOT NULL,
  scope         TEXT NOT NULL CHECK (scope IN ('match','event')),
  match_id      INTEGER,
  margin        INTEGER NOT NULL,
  margin_off    INTEGER NOT NULL DEFAULT 0 CHECK (margin_off IN (0,1)),
  status        TEXT NOT NULL CHECK (status IN ('open','filled','unfilled','cancelled','ended')),
  requested_by  TEXT NOT NULL,
  requested_at  TEXT NOT NULL,
  filled_by     TEXT,
  closed_at     TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS draft_standins_open ON draft_standins (entry_id, out_steamid) WHERE status = 'open';
CREATE TABLE IF NOT EXISTS draft_standin_offers (
  id          INTEGER PRIMARY KEY,
  request_id  INTEGER NOT NULL REFERENCES draft_standins(id) ON DELETE CASCADE,
  steamid     TEXT NOT NULL,
  offered_at  TEXT NOT NULL,
  expires_at  TEXT NOT NULL,
  answer      TEXT CHECK (answer IS NULL OR answer IN ('accept','decline','expired','stopped','failed')),
  answered_at TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS draft_standin_offers_open ON draft_standin_offers (request_id) WHERE answer IS NULL;
-- Drafts plan D3b: Keep this team. src/events/keepTeam.ts owns every write.
-- One row per draft entry of a finished draft event; players_json is the four
-- at the offer, captain first. team_id is the site team once made.
CREATE TABLE IF NOT EXISTS draft_keeps (
  id              INTEGER PRIMARY KEY,
  event_id        INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  entry_id        INTEGER NOT NULL UNIQUE,
  captain_steamid TEXT NOT NULL,
  players_json    TEXT NOT NULL,
  status          TEXT NOT NULL CHECK (status IN ('offered','voting','made','lapsed')),
  name            TEXT,
  tag             TEXT,
  offered_at      TEXT NOT NULL,
  started_at      TEXT,
  expires_at      TEXT NOT NULL,
  team_id         INTEGER REFERENCES teams(id),
  closed_at       TEXT
);
CREATE TABLE IF NOT EXISTS draft_keep_answers (
  keep_id     INTEGER NOT NULL REFERENCES draft_keeps(id) ON DELETE CASCADE,
  steamid     TEXT NOT NULL,
  answer      TEXT NOT NULL CHECK (answer IN ('accept','decline')),
  answered_at TEXT NOT NULL,
  joined      INTEGER NOT NULL DEFAULT 0 CHECK (joined IN (0,1)),
  PRIMARY KEY (keep_id, steamid)
);
-- Tournament matches (spec part 2 section 4; plan T2). One row per pairing of
-- a stage. Swiss and league rows are written by src/events/play.ts from
-- src/events/swiss.ts and roundRobin.ts. Elimination and round robin rows
-- mirror the stage's brackets-manager data (event_stages.bracket_json) by
-- bm_match_id. grp is 1 for Swiss and league, and the brackets-manager group
-- number otherwise: single elimination 1 main and 2 third place; double
-- elimination 1 upper, 2 lower, 3 grand final; round robin one per group.
-- The status CHECK holds every state of the match flow (rollout plan 3) now,
-- because widening it means rebuilding the table. T2 uses pending, waiting,
-- done, forfeit and bye. Only src/events/play.ts writes this table.
CREATE TABLE IF NOT EXISTS event_matches (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id      INTEGER NOT NULL REFERENCES events(id),
  stage_id      INTEGER NOT NULL REFERENCES event_stages(id),
  grp           INTEGER NOT NULL DEFAULT 1,
  round         INTEGER NOT NULL,
  slot          INTEGER NOT NULL,
  bm_match_id   INTEGER,
  entry_a       INTEGER REFERENCES event_entries(id),
  entry_b       INTEGER REFERENCES event_entries(id),
  status        TEXT NOT NULL
                CHECK (status IN ('pending','waiting','veto','lineup','booking','connect','live','confirming','done','forfeit','bye','admin_hold')),
  best_of       INTEGER NOT NULL DEFAULT 1,
  not_before    TEXT,
  scheduled_at  TEXT,
  window_start  TEXT,
  window_end    TEXT,
  booking_id    INTEGER REFERENCES bookings(id),
  winner_entry  INTEGER REFERENCES event_entries(id),
  score_a       INTEGER,
  score_b       INTEGER,
  result_source TEXT CHECK (result_source IN ('auto','admin','forfeit')),
  created_at    TEXT NOT NULL,
  finished_at   TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS event_matches_slot ON event_matches (stage_id, grp, round, slot);
CREATE UNIQUE INDEX IF NOT EXISTS event_matches_bm ON event_matches (stage_id, bm_match_id) WHERE bm_match_id IS NOT NULL;
-- The match room (tournaments plan T3a). Only src/events/room.ts writes
-- these. event_vetoes is the replayable log of a match's veto (src/events/
-- veto.ts reads it back); step numbers run 0, 1, 2 ... with no gaps.
-- event_games are the games the veto settled, rewritten from the replay
-- after each action; match_id and tiebreak_of are filled by plan T3b.
-- event_lineups.steamids is a JSON array of exactly four steamids; game is
-- 1 in T3a. The two prefs tables hold what a team's managers saved for the
-- timers to act from (Ruling 7) and the default four (Ruling 9).
CREATE TABLE IF NOT EXISTS event_vetoes (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  event_match_id INTEGER NOT NULL REFERENCES event_matches(id),
  step           INTEGER NOT NULL,
  side           TEXT NOT NULL CHECK (side IN ('a','b')),
  entry_id       INTEGER NOT NULL REFERENCES event_entries(id),
  action         TEXT NOT NULL CHECK (action IN ('first','second','ban','pick','survivors','infected')),
  campaign       TEXT,
  by_steamid     TEXT,
  auto           INTEGER NOT NULL DEFAULT 0 CHECK (auto IN (0,1)),
  at             TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS event_vetoes_step ON event_vetoes (event_match_id, step);
CREATE TABLE IF NOT EXISTS event_games (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  event_match_id  INTEGER NOT NULL REFERENCES event_matches(id),
  ordinal         INTEGER NOT NULL,
  campaign        TEXT NOT NULL,
  picked_by       INTEGER REFERENCES event_entries(id),
  side_by         INTEGER REFERENCES event_entries(id),
  first_survivors INTEGER REFERENCES event_entries(id),
  match_id        INTEGER REFERENCES matches(id),
  tiebreak_of     INTEGER REFERENCES event_games(id),
  created_at      TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS event_games_ordinal ON event_games (event_match_id, ordinal);
CREATE TABLE IF NOT EXISTS event_lineups (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  event_match_id INTEGER NOT NULL REFERENCES event_matches(id),
  game           INTEGER NOT NULL,
  entry_id       INTEGER NOT NULL REFERENCES event_entries(id),
  steamids       TEXT NOT NULL,
  locked_by      TEXT,
  auto           INTEGER NOT NULL DEFAULT 0 CHECK (auto IN (0,1)),
  locked_at      TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS event_lineups_one ON event_lineups (event_match_id, game, entry_id);
CREATE TABLE IF NOT EXISTS event_entry_prefs (
  entry_id     INTEGER PRIMARY KEY REFERENCES event_entries(id),
  default_four TEXT,
  side         TEXT CHECK (side IN ('survivors','infected')),
  updated_by   TEXT,
  updated_at   TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS event_campaign_prefs (
  entry_id   INTEGER NOT NULL REFERENCES event_entries(id),
  stage_id   INTEGER NOT NULL REFERENCES event_stages(id),
  campaigns  TEXT NOT NULL,
  updated_by TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (entry_id, stage_id)
);
-- Reschedule proposals (tournaments plan T4, spec section 5). Only
-- src/events/schedule.ts writes this table (and the account merge moves its
-- steamids, src/mergePlayers.ts). One open proposal per match;
-- auto_accept_at is null when the proposal needs an answer (made less than
-- 48 hours before its time); reminded_at records the 24-hour DM.
CREATE TABLE IF NOT EXISTS event_reschedules (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  event_match_id INTEGER NOT NULL REFERENCES event_matches(id),
  side           TEXT NOT NULL CHECK (side IN ('a','b')),
  proposed_by    TEXT NOT NULL REFERENCES players(steamid),
  proposed_time  TEXT NOT NULL,
  note           TEXT NOT NULL DEFAULT '',
  created_at     TEXT NOT NULL,
  auto_accept_at TEXT,
  reminded_at    TEXT,
  status         TEXT NOT NULL DEFAULT 'open'
                 CHECK (status IN ('open','accepted','auto_accepted','declined','countered','withdrawn','expired')),
  responded_by   TEXT,
  responded_at   TEXT
);
CREATE INDEX IF NOT EXISTS event_reschedules_match ON event_reschedules (event_match_id, id);
CREATE UNIQUE INDEX IF NOT EXISTS event_reschedules_open ON event_reschedules (event_match_id) WHERE status = 'open';
CREATE TABLE IF NOT EXISTS match_players (
  match_id INTEGER NOT NULL REFERENCES matches(id),
  player_id TEXT NOT NULL REFERENCES players(steamid),
  team TEXT NOT NULL CHECK (team IN ('a','b')),
  si_damage INTEGER NOT NULL DEFAULT 0,
  si_kills INTEGER NOT NULL DEFAULT 0,
  common_kills INTEGER NOT NULL DEFAULT 0,
  ff_dealt INTEGER NOT NULL DEFAULT 0,
  revives INTEGER NOT NULL DEFAULT 0,
  stats_json TEXT NOT NULL DEFAULT '{}',
  joined_map INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (match_id, player_id)
);
-- The primary key leads with match_id, so "every match this player was in"
-- (profiles, the map breakdown, chemistry, weekly awards, /api/me's
-- downloaded-campaign check) scanned the table.
CREATE INDEX IF NOT EXISTS match_players_player ON match_players (player_id);
-- Post-match endorsements. The primary key is an anti abuse rule expressed
-- structurally: one endorsement per giver per recipient per match, so nobody
-- stacks all three kinds on one friend. Everything a CHECK cannot see (both
-- rostered, match completed, inside the window, within the budget, not self)
-- is enforced by src/endorsements.ts. from_id is never shown to anybody; it is
-- kept so farming can be audited if it ever happens.
CREATE TABLE IF NOT EXISTS endorsements (
  match_id   INTEGER NOT NULL REFERENCES matches(id),
  from_id    TEXT NOT NULL REFERENCES players(steamid),
  to_id      TEXT NOT NULL REFERENCES players(steamid),
  kind       TEXT NOT NULL CHECK (kind IN ('caller','clutch','vibes')),
  created_at TEXT NOT NULL,
  PRIMARY KEY (match_id, from_id, to_id)
);
CREATE INDEX IF NOT EXISTS idx_endorsements_to ON endorsements (to_id, kind);
CREATE TABLE IF NOT EXISTS match_maps (
  match_id INTEGER NOT NULL REFERENCES matches(id),
  ordinal INTEGER NOT NULL,
  map TEXT NOT NULL,
  team_a_score INTEGER NOT NULL DEFAULT 0,
  team_b_score INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (match_id, ordinal)
);
-- Which pug team played survivor in each round, and what they scored.
--
-- Written from the UDP feed, unlike match_maps which is written once at
-- completion from the rcon dump. That is acceptable here because nothing in
-- the rating path reads this table: it exists so stats and events can be
-- attributed to a side and a moment, which is presentation, not scoring.
--
-- 'reliable' is 0 when this round's side attribution must not be trusted.
-- Consumers must show an unreliable round as unavailable rather than guessing,
-- the same way absent stats are never rendered as fabricated zeros.
--
-- Today exactly one thing writes a 0: recordRoundStart, when the plugin sent a
-- ROUND_START with no side because its orientation mapping had not settled.
-- ROUND_END promotes that row back to 1 when it supplies the real side. One
-- further suppression exists but is NOT stored here: roundAttribution forces
-- both halves of an ordinal unreliable in its RETURN VALUE when they fail to
-- partition the sides, leaving the rows untouched.
--
-- The two cases that most want this column, a round restarted after stats
-- accrued and a rostered player changing team mid-match, are NOT detected by
-- anything yet. Detecting them is plugin work that has not been done. Until it
-- is, a reliable = 1 round means "nothing has demonstrated this round wrong",
-- not "this round has been verified correct". Do not build on the stronger
-- reading.
CREATE TABLE IF NOT EXISTS match_rounds (
  match_id   INTEGER NOT NULL REFERENCES matches(id),
  ordinal    INTEGER NOT NULL,
  half       INTEGER NOT NULL,
  surv_team  TEXT    NOT NULL CHECK (surv_team IN ('a','b')),
  score      INTEGER NOT NULL DEFAULT 0,
  reliable   INTEGER NOT NULL DEFAULT 1,
  started_at TEXT,
  ended_at   TEXT,
  PRIMARY KEY (match_id, ordinal, half)
);
-- Health-run scoring in shadow mode (src/altScore.ts, src/altRoundStore.ts):
-- one half under a candidate rule, beside the real score in match_rounds and
-- never read by a result, SR or win chance. walk/tank/door are the plugin's
-- rounded points under the row's rule (after multipliers under hr1; hr2 has
-- none); ws..dr the raw unweighted team sums.
-- tank_pct and tank_by are NULL when no tank window closed. source 'dump'
-- (the completion rcon dump) is authoritative over 'udp'.
CREATE TABLE IF NOT EXISTS match_round_alt (
  match_id     INTEGER NOT NULL REFERENCES matches(id),
  ordinal      INTEGER NOT NULL,
  half         INTEGER NOT NULL,
  rule         TEXT    NOT NULL,
  surv_team    TEXT    NOT NULL CHECK (surv_team IN ('a','b')),
  walk         INTEGER NOT NULL,
  tank         INTEGER NOT NULL,
  door         INTEGER NOT NULL,
  walk_mult    REAL    NOT NULL,
  door_mult    REAL    NOT NULL,
  ws REAL NOT NULL, wt REAL NOT NULL, wr REAL NOT NULL,
  ts REAL NOT NULL, tt REAL NOT NULL, tr REAL NOT NULL,
  ds REAL NOT NULL, dt REAL NOT NULL, dr REAL NOT NULL,
  tank_pct     INTEGER,
  tank_by      TEXT    CHECK (tank_by IN ('surv','other','gone')),
  tanks        INTEGER NOT NULL DEFAULT 0,
  survivors_in INTEGER NOT NULL,
  source       TEXT    NOT NULL CHECK (source IN ('udp','dump')),
  created_at   TEXT    NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (match_id, ordinal, half, rule)
);
CREATE TABLE IF NOT EXISTS match_player_stats (
  match_id  INTEGER NOT NULL REFERENCES matches(id),
  player_id TEXT    NOT NULL REFERENCES players(steamid),
  stat      TEXT    NOT NULL,
  value     INTEGER NOT NULL,
  PRIMARY KEY (match_id, player_id, stat)
);
CREATE INDEX IF NOT EXISTS idx_mps_stat ON match_player_stats(stat, value DESC);
CREATE TABLE IF NOT EXISTS rating_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  player_id TEXT NOT NULL,
  match_id INTEGER NOT NULL,
  season_id INTEGER NOT NULL,
  mu_before REAL NOT NULL,
  sigma_before REAL NOT NULL,
  mu_after REAL NOT NULL,
  sigma_after REAL NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_rating_history_match_player ON rating_history (match_id, player_id);
-- A player's games in a season (the leaderboard, standings and profiles count
-- them per player) cannot use the (match_id, player_id) index above.
CREATE INDEX IF NOT EXISTS idx_rating_history_player_season ON rating_history (player_id, season_id);
-- Live-view scratch state, written from the LOSSY UDP feed.
-- Deliberately SEPARATE from match_maps: the authoritative record is written
-- once, at completion, from the rcon dump. Keeping the cosmetic running score
-- in its own tables means a duplicated or dropped datagram can never corrupt
-- the result a rating was computed from. Rows are dropped once the match
-- completes.
CREATE TABLE IF NOT EXISTS match_live (
  match_id    INTEGER PRIMARY KEY REFERENCES matches(id),
  current_map TEXT,
  last_seen   TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS match_live_maps (
  match_id     INTEGER NOT NULL REFERENCES matches(id),
  map          TEXT    NOT NULL,
  ordinal      INTEGER NOT NULL,
  team_a_score INTEGER NOT NULL,
  team_b_score INTEGER NOT NULL,
  -- Keyed by map, not ordinal: MAP_RESULT carries no ordinal, and UDP can
  -- deliver the same datagram twice. Upserting on the map name makes a
  -- duplicate idempotent instead of a second row.
  PRIMARY KEY (match_id, map)
);
CREATE TABLE IF NOT EXISTS match_live_players (
  match_id   INTEGER NOT NULL REFERENCES matches(id),
  player_id  TEXT    NOT NULL,
  -- JSON rather than a row per stat: this is throwaway spectator scratch, the
  -- key set changes with what the plugin decides to send, and it is never
  -- queried by stat. The authoritative per-stat rows live in
  -- match_player_stats, written once from the dump.
  stats_json TEXT    NOT NULL,
  PRIMARY KEY (match_id, player_id)
);
-- Cumulative per-player stats as they stood when each map ENDED. Map N's own
-- stats are snapshot(N) - snapshot(N-1); the map in progress is
-- totals - snapshot(last). Storing snapshots rather than per-map deltas means
-- the plugin keeps sending one simple cumulative line and a lost datagram
-- self-corrects on the next one.
CREATE TABLE IF NOT EXISTS match_live_map_stats (
  match_id   INTEGER NOT NULL REFERENCES matches(id),
  ordinal    INTEGER NOT NULL,
  player_id  TEXT    NOT NULL,
  stats_json TEXT    NOT NULL,
  PRIMARY KEY (match_id, ordinal, player_id)
);
-- Every pause of a match, kept after the match ends: the record an admin
-- reads when one side says the other paused them to death. Written from the
-- plugin's PHASE transitions, so a lost datagram can leave ended_at NULL
-- until the next heartbeat closes it.
CREATE TABLE IF NOT EXISTS match_pauses (
  id          INTEGER PRIMARY KEY,
  match_id    INTEGER NOT NULL REFERENCES matches(id),
  map_ordinal INTEGER NOT NULL,
  half        INTEGER,
  team        TEXT CHECK (team IN ('a','b')),
  leave_pause INTEGER NOT NULL DEFAULT 0,
  started_at  TEXT NOT NULL,
  ended_at    TEXT
);
CREATE INDEX IF NOT EXISTS match_pauses_match ON match_pauses(match_id);
-- Every ready-up of a match, and who was still not ready in the last report
-- before it went live (a JSON list of steamids). Kept after the match ends.
CREATE TABLE IF NOT EXISTS match_readyups (
  id           INTEGER PRIMARY KEY,
  match_id     INTEGER NOT NULL REFERENCES matches(id),
  map_ordinal  INTEGER NOT NULL,
  half         INTEGER,
  started_at   TEXT NOT NULL,
  ended_at     TEXT,
  last_unready TEXT NOT NULL DEFAULT '[]'
);
CREATE INDEX IF NOT EXISTS match_readyups_match ON match_readyups(match_id);
-- Seconds each player spent not ready in one ready-up, summed from the
-- intervals between the plugin's roster reports.
CREATE TABLE IF NOT EXISTS match_readyup_players (
  readyup_id INTEGER NOT NULL REFERENCES match_readyups(id),
  match_id   INTEGER NOT NULL REFERENCES matches(id),
  player_id  TEXT    NOT NULL,
  seconds    INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (readyup_id, player_id)
);
CREATE TABLE IF NOT EXISTS match_live_events (
  match_id INTEGER NOT NULL REFERENCES matches(id),
  -- Which map of the match this happened on, stamped at write time from the
  -- number of maps already completed. Without it a feed is ambiguous three
  -- maps in: "volence pounced Bone Breaker for 15" could be from any of them.
  map_ordinal INTEGER NOT NULL DEFAULT 0,
  -- Plugin-assigned, monotonic per match. Primary key with match_id so a
  -- duplicated UDP datagram upserts over itself instead of double-counting.
  seq      INTEGER NOT NULL,
  kind     TEXT    NOT NULL,
  actor    TEXT    NOT NULL,
  target   TEXT,
  value    INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (match_id, seq)
);
-- In-game chat, from the same lossy UDP feed as match_live_events and with
-- the same discipline: cosmetic, never counted, never read when a result is
-- computed.
--
-- seq is the SAME counter match_live_events uses, so one monotonic sequence
-- orders chat and events together and a duplicated datagram upserts over
-- itself rather than producing a second copy of a message.
CREATE TABLE IF NOT EXISTS match_chat (
  match_id    INTEGER NOT NULL REFERENCES matches(id),
  seq         INTEGER NOT NULL,
  map_ordinal INTEGER NOT NULL DEFAULT 0,
  -- -1 when the message was sent outside a live round, which is common and
  -- not an error: chat is deliberately not gated on stats being active.
  half        INTEGER NOT NULL DEFAULT -1,
  t_ms        INTEGER NOT NULL DEFAULT -1,
  steamid     TEXT    NOT NULL,
  team        TEXT,
  message     TEXT    NOT NULL,
  PRIMARY KEY (match_id, seq)
);
-- Every human chat line on every server, in a match or not, plus players'
-- /staff messages and what staff sent back (src/serverChat.ts). Kept for
-- good, like match_chat. steamid is NULL on a staff_out row, whose author is
-- sent_by. name is a snapshot: the in-game name last seen, else the site
-- name, so an old line still says who it was after a rename.
CREATE TABLE IF NOT EXISTS server_chat (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  server_id  INTEGER NOT NULL,
  at         INTEGER NOT NULL,
  steamid    TEXT,
  name       TEXT,
  team       INTEGER,
  scope      TEXT,
  kind       TEXT    NOT NULL,
  message    TEXT    NOT NULL,
  match_id   INTEGER,
  to_kind    TEXT,
  to_value   TEXT,
  sent_by    TEXT,
  delivered  INTEGER
);
CREATE INDEX IF NOT EXISTS server_chat_by_server ON server_chat (server_id, id);
-- The look (time of day, weather, moon, event, power) l4d_nightmode had on a
-- map when a round went live, one row per "[nightmode] look" log line
-- (src/mapLooks.ts). match_id is the match the server was setting up or
-- playing at the time; a round is matched to its look by time, since the
-- line names no map and no round. This is what lets a match page say which
-- look each map had and survival be compared by look (owner ask 2026-10-04).
-- layers is the five-layer JSON, NULL when the plugin left the map stock.
CREATE TABLE IF NOT EXISTS map_looks (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  server_id INTEGER NOT NULL,
  at        INTEGER NOT NULL,
  title     TEXT    NOT NULL,
  preset    TEXT    NOT NULL,
  layers    TEXT,
  match_id  INTEGER
);
CREATE INDEX IF NOT EXISTS map_looks_by_match ON map_looks (match_id, at);
CREATE TABLE IF NOT EXISTS match_demos (
  match_id INTEGER NOT NULL REFERENCES matches(id),
  ordinal  INTEGER NOT NULL,
  map      TEXT    NOT NULL,
  filename TEXT    NOT NULL,
  bytes    INTEGER NOT NULL,
  PRIMARY KEY (match_id, ordinal)
);
-- One row per replay file on disk. Mirrors match_demos: the bytes live on
-- disk, this is the index. The row deliberately OUTLIVES the file, so a
-- pruned replay can be reported as expired rather than 404ing: pruned_at is
-- set, the row stays.
--
-- frames and sample_hz are read from the file's own header rather than sent
-- over UDP. There is no REPLAY datagram: discovery is by filename, exactly
-- as discoverMatchDemos works, because the filename already carries the
-- match link by construction and a lost datagram would otherwise leave a
-- real file permanently unindexed.
-- LIVEHUD progress through a half, one sample per 10 s of half time (t_ms
-- on the plugin's RoundMs clock: game time since the half went live, which
-- stops during a pause, the clock of replay frames and the data feeds),
-- written once the half has ended (src/winLive/liveState.ts
-- writeProgressSamples) so later retraining of the live win chance has true
-- progress. Never written while a half is live: the samples are undelayed.
-- tank is the tank flow %, NULL when the plugin did not know it.
CREATE TABLE IF NOT EXISTS match_progress_samples (
  match_id INTEGER NOT NULL REFERENCES matches(id),
  ordinal  INTEGER NOT NULL,
  half     INTEGER NOT NULL,
  t_ms     INTEGER NOT NULL,
  prog     INTEGER NOT NULL,
  tank     INTEGER,
  PRIMARY KEY (match_id, ordinal, half, t_ms)
);
-- A finished match's win line during its halves (src/winLive/finishedLine.ts):
-- one row per 5 s of each half with a replay, plus the moments, computed once
-- after the match ends (never on a page view). p_a is team A's chance on the
-- plain line, p_a_form with team form (win_chance_form). model_version is
-- winPointsVersion(); a row with another one is ignored by matchWinLine.
CREATE TABLE IF NOT EXISTS match_win_points (
  match_id      INTEGER NOT NULL REFERENCES matches(id),
  ordinal       INTEGER NOT NULL,
  half          INTEGER NOT NULL,
  t_ms          INTEGER NOT NULL,
  p_a           REAL NOT NULL,
  p_a_form      REAL NOT NULL,
  moment        TEXT,
  model_version TEXT NOT NULL,
  PRIMARY KEY (match_id, ordinal, half, t_ms)
);
-- That a match's win points were computed on a version, even when it got none
-- (no replays, or a score that carries no line), so the reaper does not pick
-- it again until the version changes. halves_missing counts the halves whose
-- replay was not there (a partial line, which scripts/win-backfill.ts redoes).
CREATE TABLE IF NOT EXISTS match_win_point_runs (
  match_id       INTEGER PRIMARY KEY REFERENCES matches(id),
  model_version  TEXT NOT NULL,
  points         INTEGER NOT NULL,
  halves_missing INTEGER NOT NULL DEFAULT 0,
  computed_at    TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS match_replays (
  match_id  INTEGER NOT NULL REFERENCES matches(id),
  ordinal   INTEGER NOT NULL,
  half      INTEGER NOT NULL,
  filename  TEXT    NOT NULL,
  bytes     INTEGER NOT NULL,
  frames    INTEGER NOT NULL,
  sample_hz INTEGER NOT NULL,
  pruned_at TEXT,
  PRIMARY KEY (match_id, ordinal, half)
);
-- Integrity measurements. Written by the analyzer, never by the game server.
-- These hold MEASUREMENTS, not verdicts: rankings are computed at read time in
-- src/integrity/score.ts so a threshold change re-scores the whole history
-- without a migration.
CREATE TABLE IF NOT EXISTS integrity_rounds (
  match_id         INTEGER NOT NULL REFERENCES matches(id),
  ordinal          INTEGER NOT NULL,
  half             INTEGER NOT NULL,
  slot             INTEGER NOT NULL,
  steamid          TEXT    NOT NULL,
  analyzer_version INTEGER NOT NULL,
  metrics          TEXT    NOT NULL,
  computed_at      TEXT    NOT NULL,
  PRIMARY KEY (match_id, ordinal, half, slot)
);
-- Derived and disposable: a re-analysis deletes and rewrites these. Nothing an
-- admin types may live here, which is why integrity_reviews is separate.
CREATE TABLE IF NOT EXISTS integrity_clips (
  id               INTEGER PRIMARY KEY,
  match_id         INTEGER NOT NULL REFERENCES matches(id),
  ordinal          INTEGER NOT NULL,
  half             INTEGER NOT NULL,
  slot             INTEGER NOT NULL,
  steamid          TEXT    NOT NULL,
  start_ms         INTEGER NOT NULL,
  end_ms           INTEGER NOT NULL,
  kind             TEXT    NOT NULL,
  score            REAL    NOT NULL,
  detail           TEXT    NOT NULL,
  analyzer_version INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS integrity_clips_player ON integrity_clips (steamid);
-- Flags raised by something other than the replay analyser: today Little
-- Anti-Cheat, reported live from the game server by l4d_lilac_report.smx.
-- Separate from integrity_clips because a clip is a span of a recorded round an
-- admin can watch, while a flag is a moment another plugin shouted about with no
-- replay behind it. Evidence for an admin; never shown to players.
CREATE TABLE IF NOT EXISTS integrity_flags (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  match_id  INTEGER,
  server_id INTEGER,
  steamid   TEXT NOT NULL,
  source    TEXT NOT NULL,
  kind      TEXT NOT NULL,
  severity  TEXT NOT NULL,
  detail    TEXT NOT NULL DEFAULT '',
  at        TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS integrity_flags_player ON integrity_flags (steamid, at);
CREATE INDEX IF NOT EXISTS integrity_flags_at ON integrity_flags (at);
-- Survives every re-analysis. Keyed by the player-round because that is stable
-- no matter how the clips inside it are recomputed.
CREATE TABLE IF NOT EXISTS integrity_reviews (
  match_id    INTEGER NOT NULL REFERENCES matches(id),
  ordinal     INTEGER NOT NULL,
  half        INTEGER NOT NULL,
  slot        INTEGER NOT NULL,
  state       TEXT    NOT NULL DEFAULT 'new',
  note        TEXT    NOT NULL DEFAULT '',
  reviewed_by TEXT,
  reviewed_at TEXT,
  PRIMARY KEY (match_id, ordinal, half, slot)
);
-- The pooled aim prior per map, and each round's own contribution to it so a
-- round can be subtracted before it is scored (leave-one-round-out).
CREATE TABLE IF NOT EXISTS integrity_prior (
  map              TEXT PRIMARY KEY,
  frames           INTEGER NOT NULL,
  rounds           INTEGER NOT NULL,
  counts           TEXT    NOT NULL,
  analyzer_version INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS integrity_prior_rounds (
  match_id INTEGER NOT NULL REFERENCES matches(id),
  ordinal  INTEGER NOT NULL,
  half     INTEGER NOT NULL,
  frames   INTEGER NOT NULL,
  counts   TEXT    NOT NULL,
  map      TEXT,
  analyzer_version INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (match_id, ordinal, half)
);
-- Rounds the analyzer tried and could not measure: the replay is not on disk,
-- or is not something this analyzer version can read. Without this a round
-- like that is pending for ever and the server starts an analysis process for
-- it every minute. Keyed to the version that failed, so a newer analyzer tries
-- again, and cleared by saveRound the moment the round is measured.
CREATE TABLE IF NOT EXISTS integrity_unanalysable (
  match_id         INTEGER NOT NULL REFERENCES matches(id),
  ordinal          INTEGER NOT NULL,
  half             INTEGER NOT NULL,
  analyzer_version INTEGER NOT NULL,
  reason           TEXT    NOT NULL,
  at               TEXT    NOT NULL,
  PRIMARY KEY (match_id, ordinal, half)
);
-- One-time codes a Discord user follows to link their Steam account from
-- Discord (the bot hands them out). Single use, 15 minutes; created_at is an
-- ISO string written by the app so expiry can be tested with an injected clock.
CREATE TABLE IF NOT EXISTS discord_link_codes (
  code TEXT PRIMARY KEY,
  discord_id TEXT NOT NULL,
  discord_name TEXT NOT NULL,
  created_at TEXT NOT NULL,
  used_at TEXT
);
-- The Discord bot's own messages (queue panel, match cards, result posts), so a
-- restart edits them instead of posting duplicates. See src/discord/messageStore.ts.
CREATE TABLE IF NOT EXISTS discord_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,
  ref TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'open',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (kind, ref)
);
-- Team voice channels the bot made for a match. ended_at is when the sweep
-- first saw the match finished; deleted_at when the channels were removed.
CREATE TABLE IF NOT EXISTS discord_voice (
  match_id INTEGER PRIMARY KEY,
  category_id TEXT NOT NULL,
  team_a_id TEXT NOT NULL,
  team_b_id TEXT NOT NULL,
  ended_at TEXT,
  deleted_at TEXT
);
-- Where each player was sitting when the bot pulled them into a team channel,
-- so the sweep can put them back rather than dropping them out of voice when
-- it deletes the channels.
CREATE TABLE IF NOT EXISTS discord_voice_origin (
  match_id INTEGER NOT NULL,
  user_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  PRIMARY KEY (match_id, user_id)
);
-- Admin panel. Every mutation writes admin_actions. Ban and note timestamps
-- are ISO strings written by the app, so expiry is testable with a clock.
CREATE TABLE IF NOT EXISTS admin_actions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  admin_id TEXT NOT NULL,
  action TEXT NOT NULL,
  target TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS bans (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  player_id TEXT NOT NULL REFERENCES players(steamid),
  reason TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT,
  lifted_by TEXT,
  lifted_at TEXT
);
CREATE TABLE IF NOT EXISTS player_notes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  player_id TEXT NOT NULL REFERENCES players(steamid),
  author_id TEXT NOT NULL,
  text TEXT NOT NULL,
  created_at TEXT NOT NULL
);
-- No-show and missed-ready-check offenses. Each one lengthens the next queue
-- timeout; see src/penalties.ts.
CREATE TABLE IF NOT EXISTS penalties (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  player_id TEXT NOT NULL REFERENCES players(steamid),
  kind TEXT NOT NULL CHECK (kind IN ('ready_fail', 'no_show')),
  match_id INTEGER,
  created_at TEXT NOT NULL,
  cleared_by TEXT,
  cleared_at TEXT
);
-- Player reports, filed from a match page by someone who played in it.
CREATE TABLE IF NOT EXISTS reports (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  match_id INTEGER NOT NULL REFERENCES matches(id),
  reporter_id TEXT NOT NULL REFERENCES players(steamid),
  target_id TEXT NOT NULL REFERENCES players(steamid),
  category TEXT NOT NULL,
  text TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved', 'dismissed')),
  resolved_by TEXT,
  resolution_note TEXT,
  created_at TEXT NOT NULL,
  resolved_at TEXT,
  UNIQUE (match_id, reporter_id, target_id)
);
-- Health-run scoring, lobby pick (src/healthRunPicks.ts): a pop staff picked
-- to be scored with health-run scoring, until it becomes a match (copied to
-- matches.hr_pick) or ends without one (dropped; a pick that came from the
-- one-shot "next PUG" toggle goes back to it). source: 'staff' picked on the
-- lobby, 'next' taken from the one-shot. next_at: when the one-shot was set.
CREATE TABLE IF NOT EXISTS hr_lobby_picks (
  lobby_id  TEXT PRIMARY KEY,
  picked_by TEXT NOT NULL,
  picked_at TEXT NOT NULL,
  source    TEXT NOT NULL CHECK (source IN ('staff','next')),
  next_at   TEXT
);
-- The queue and open lobbies, saved on every change so a restart resumes them.
CREATE TABLE IF NOT EXISTS matchmaker_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS custom_campaigns (
  slug TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  vpk_filename TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('draft','published')),
  enabled INTEGER NOT NULL DEFAULT 0,
  uploaded_by TEXT,
  uploaded_at INTEGER NOT NULL,
  notes TEXT
);
CREATE TABLE IF NOT EXISTS custom_campaign_chapters (
  slug TEXT NOT NULL REFERENCES custom_campaigns(slug) ON DELETE CASCADE,
  ordinal INTEGER NOT NULL,
  map TEXT NOT NULL,
  display TEXT,
  is_finale INTEGER NOT NULL DEFAULT 0,
  included INTEGER NOT NULL DEFAULT 1,
  play_order INTEGER,
  PRIMARY KEY (slug, ordinal)
);
CREATE TABLE IF NOT EXISTS custom_campaign_installs (
  slug TEXT NOT NULL REFERENCES custom_campaigns(slug) ON DELETE CASCADE,
  server_id INTEGER NOT NULL REFERENCES servers(id),
  state TEXT NOT NULL CHECK (state IN ('pending','installed','failed')),
  sha256 TEXT,
  error TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (slug, server_id)
);
CREATE INDEX IF NOT EXISTS custom_chapter_map ON custom_campaign_chapters(map);
CREATE TABLE IF NOT EXISTS campaign_play_rules (
  slug TEXT PRIMARY KEY,
  maps_to_play INTEGER NOT NULL
);
-- A client that connected, never entered the game and left by its own hand on
-- a map that forced files: the only trace a file-consistency rejection leaves
-- on the server, and also what a cancelled loading screen looks like. A hint,
-- never an accusation. steamid is deliberately NOT a foreign key: most drops
-- happen to people who have never signed in to the site. Timestamps are ISO
-- strings written by the app, so the ten minute rule is testable with a clock.
-- entered_after_at is when the same steamid was next seen in game, which is
-- what separates "came back clean" from "still trying".
CREATE TABLE IF NOT EXISTS signon_drops (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  steamid TEXT NOT NULL,
  name TEXT NOT NULL,
  secs_connected INTEGER NOT NULL,
  forced_count INTEGER NOT NULL,
  at TEXT NOT NULL,
  entered_after_at TEXT
);
CREATE INDEX IF NOT EXISTS signon_drops_steamid ON signon_drops(steamid, at);

-- Input bursts from l4d_inputstats.smx: a run of button presses with no gap
-- longer than 300ms. The raw ORDERED intervals are kept rather than a summary
-- because the checks that catch a macro with jitter added compare each interval
-- to the next one, and that ordering cannot be recovered from a summary or a
-- histogram afterwards. Storing them is also what lets a signature written
-- later be re-run over everything recorded before it existed.
-- A burst is evidence, never an accusation, and is admin-only.
CREATE TABLE IF NOT EXISTS input_bursts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  match_id INTEGER,
  server_id INTEGER,
  steamid TEXT NOT NULL,
  kind TEXT NOT NULL,
  weapon TEXT NOT NULL DEFAULT '',
  n INTEGER NOT NULL,
  ground_ticks INTEGER NOT NULL,
  air_presses INTEGER NOT NULL,
  server_tick INTEGER NOT NULL,
  client_tick INTEGER NOT NULL,
  intervals TEXT NOT NULL,
  at TEXT NOT NULL,
  -- 1: plugin 0.1.0, intervals are SERVER TICKS, and usercmds bunched into one
  -- tick after lag were dropped. 2: intervals are USERCMDS (cmdnum deltas).
  wire INTEGER NOT NULL DEFAULT 1,
  -- Server ticks from first press to last; wire 2 only. A cross-check on the
  -- sum of the intervals, which is the client's own command sequence.
  server_span INTEGER,
  -- How long each press was held down, one character per PRESS, same encoding
  -- as intervals. NULL from plugin 0.1.0. It separates a mouse wheel (one
  -- tick), a scripted hold (constant) and a hand (5 to 12 ticks, never the
  -- same), and unlike a signature it cannot be backfilled: if it was not
  -- captured, it is gone.
  holds TEXT,
  -- The tick rate every tick count on the row is at (l4d_inputstats 0.5.0).
  -- NULL is 100, what every earlier row was recorded at.
  tickrate INTEGER
);
CREATE INDEX IF NOT EXISTS input_bursts_match ON input_bursts(match_id);
CREATE INDEX IF NOT EXISTS input_bursts_steamid ON input_bursts(steamid, at);

-- The plugin stops sending a kind of burst for a player once that kind's
-- budget for the round is spent, and says so once. A row here means the
-- capture for that player, kind and round is TRUNCATED, which is not the same
-- thing as nothing having happened.
CREATE TABLE IF NOT EXISTS input_caps (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  match_id INTEGER,
  server_id INTEGER,
  steamid TEXT NOT NULL,
  kind TEXT NOT NULL,
  server_tick INTEGER NOT NULL,
  at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS input_caps_steamid ON input_caps(steamid, at);

-- Stalls (l4d_inputstats 0.3.0): a live player's usercmds stopped for gap
-- server ticks, then cmds ran in one tick. The raw shape, kept so the fakelag
-- signature (src/inputStalls.ts) can be recalibrated and re-run over history.
CREATE TABLE IF NOT EXISTS input_stalls (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  match_id INTEGER,
  server_id INTEGER,
  steamid TEXT NOT NULL,
  server_tick INTEGER NOT NULL,
  gap INTEGER NOT NULL,
  missed INTEGER NOT NULL,
  cmds INTEGER NOT NULL,
  team INTEGER NOT NULL,
  cls INTEGER NOT NULL,
  lunging INTEGER NOT NULL,
  at TEXT NOT NULL,
  -- The tick rate gap is counted at (l4d_inputstats 0.5.0); NULL is 100.
  tickrate INTEGER
);
CREATE INDEX IF NOT EXISTS input_stalls_match ON input_stalls(match_id, steamid);

-- SI kills (l4d_inputstats 0.4.0): one row per human survivor's kill of a
-- human SI in a live match, the raw material of the aim rules
-- (src/aimRules.ts). Kept whole so a rule can be recalibrated and re-run
-- over history. pre and back are degrees; back -1 is unknown.
CREATE TABLE IF NOT EXISTS si_kills (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  match_id INTEGER, server_id INTEGER, steamid TEXT NOT NULL,
  weapon TEXT NOT NULL, headshot INTEGER NOT NULL, dist INTEGER NOT NULL,
  pre REAL NOT NULL, back REAL NOT NULL, victim_class TEXT NOT NULL, at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS si_kills_match ON si_kills(match_id, steamid);
CREATE INDEX IF NOT EXISTS si_kills_at ON si_kills(at);

-- Ended matches the aim rules have been run over, once (scanAimMatches in
-- src/aimRules.ts). Claimed even with the rules off, so turning them on
-- later never posts history.
CREATE TABLE IF NOT EXISTS aim_match_scans (
  match_id INTEGER PRIMARY KEY,
  at TEXT NOT NULL
);

-- Matches whose match-level input signatures (autobhop) have been run, once,
-- after the match ended (scanEndedMatches in src/inputBursts.ts).
CREATE TABLE IF NOT EXISTS input_match_scans (
  match_id INTEGER PRIMARY KEY,
  at TEXT NOT NULL
);

-- One row per signature that fired on a burst. Separate from the burst so that
-- re-running an improved signature adds rows without rewriting the evidence.
CREATE TABLE IF NOT EXISTS input_detections (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  burst_id INTEGER NOT NULL,
  match_id INTEGER,
  steamid TEXT NOT NULL,
  kind TEXT NOT NULL,
  signature TEXT NOT NULL,
  severity TEXT NOT NULL,
  at TEXT NOT NULL,
  -- Bursts that qualified in this match so far, and their ids as a JSON array.
  -- A detection is one row per player, match and signature, written only once
  -- the signature has repeated; burst_id is the burst that completed it.
  hits INTEGER NOT NULL DEFAULT 1,
  evidence TEXT NOT NULL DEFAULT '[]',
  -- What the holds across the evidence look like (wheel-like, fixed-hold,
  -- variable-hold, no-hold-data). An annotation for the admin, not a verdict.
  note TEXT NOT NULL DEFAULT '',
  UNIQUE(burst_id, signature)
);
CREATE INDEX IF NOT EXISTS input_detections_steamid ON input_detections(steamid, at);
CREATE INDEX IF NOT EXISTS input_detections_match ON input_detections(match_id);

-- What Steam itself says about an account: age, bans elsewhere, L4D1 hours,
-- level, and whose copy of the game it plays on. One row per player, refreshed
-- at login, at match start and slowly in the background (src/steamSignals.ts).
-- Context for an admin reading a player page, never a verdict, and admin-only:
-- nothing here may reach a public route, the WebSocket or a public embed.
-- NULL always means "not known": a private profile or a failed call leaves the
-- column alone rather than writing a zero that would read as a fact.
CREATE TABLE IF NOT EXISTS player_steam_signals (
  steamid TEXT PRIMARY KEY REFERENCES players(steamid),
  -- Unix seconds, as Steam sends it. Absent from a private profile, and kept
  -- once seen: an account's creation date does not change when it goes private.
  time_created INTEGER,
  -- communityvisibilitystate: 3 is public, anything else is not.
  visibility INTEGER,
  -- 1 once the account has set up a community profile.
  profile_state INTEGER,
  vac_banned INTEGER,
  vac_bans INTEGER,
  game_bans INTEGER,
  -- As of bans_checked_at, not as of now: Steam sends an age, not a date.
  days_since_last_ban INTEGER,
  community_banned INTEGER,
  economy_ban TEXT,
  bans_checked_at TEXT,
  -- 0: game details are private, so l4d1_minutes is whatever was last seen
  -- (or NULL) and must be shown as hidden. 1 with NULL minutes: the library
  -- is visible and L4D1 is not in it.
  games_visible INTEGER,
  l4d1_minutes INTEGER,
  steam_level INTEGER,
  -- Family Sharing. Steam only names a lender while the player is in game, so
  -- this is the last NON-zero answer and when it was given, not the current one.
  lender_id TEXT,
  lender_seen_at TEXT,
  checked_at TEXT NOT NULL
);

-- What has already been said in the admin feed about a player's Steam account,
-- so the same fact is not posted again every match. The marker is what makes a
-- condition news again: the ban count for recent_ban, the lender's id for
-- banned_lender.
CREATE TABLE IF NOT EXISTS steam_signal_alerts (
  player_id TEXT NOT NULL REFERENCES players(steamid),
  kind TEXT NOT NULL,
  marker TEXT NOT NULL,
  match_id INTEGER,
  at TEXT NOT NULL,
  PRIMARY KEY (player_id, kind, marker)
);

-- In-game /mod calls (src/modCalls.ts). One row per call, whether or not it
-- became a ticket or reached Discord. No foreign key on either SteamID: a
-- caller or a target may have no account. Both follow a merge through
-- mergePlayers' PLAIN list.
CREATE TABLE IF NOT EXISTS mod_calls (
  id                    INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at            TEXT    NOT NULL,
  server_id             INTEGER,
  match_id              INTEGER,
  map                   TEXT,
  map_ordinal           INTEGER,
  half                  INTEGER,
  t_ms                  INTEGER,
  caller_steamid        TEXT    NOT NULL,
  caller_team           INTEGER,
  target_kind           TEXT    NOT NULL CHECK (target_kind IN ('player', 'team', 'general', 'none')),
  target_steamid        TEXT,
  reason                TEXT    NOT NULL,
  text                  TEXT    NOT NULL DEFAULT '',
  via                   TEXT    NOT NULL DEFAULT 'game',
  ticket_id             INTEGER,
  folded_into           INTEGER REFERENCES mod_calls(id),
  pinged                INTEGER NOT NULL DEFAULT 0,
  post_state            TEXT    NOT NULL DEFAULT 'pending' CHECK (post_state IN ('pending', 'posted', 'skipped', 'folded')),
  note                  TEXT    NOT NULL DEFAULT '',
  discord_message_id    TEXT,
  handled_by_discord_id TEXT,
  handled_at            TEXT,
  handled_by_steamid    TEXT
);
CREATE INDEX IF NOT EXISTS mod_calls_created ON mod_calls (created_at);
CREATE INDEX IF NOT EXISTS mod_calls_caller ON mod_calls (caller_steamid, created_at);
CREATE INDEX IF NOT EXISTS mod_calls_pending ON mod_calls (post_state) WHERE post_state = 'pending';
-- Weekly awards (src/weeklyStore.ts). A closed week is frozen once: the
-- winners and the recap are written here and never recomputed, so a void or
-- a rating recompute later cannot quietly change who won a past week.
CREATE TABLE IF NOT EXISTS weekly_awards (
  week_start TEXT NOT NULL,
  award      TEXT NOT NULL,
  kind       TEXT NOT NULL CHECK (kind IN ('avg','total','single')),
  player_id  TEXT NOT NULL REFERENCES players(steamid),
  value      REAL NOT NULL,
  games      INTEGER NOT NULL,
  detail     TEXT,
  PRIMARY KEY (week_start, award, kind, player_id)
);
CREATE INDEX IF NOT EXISTS weekly_awards_player ON weekly_awards (player_id);
CREATE TABLE IF NOT EXISTS weekly_award_weeks (
  week_start        TEXT PRIMARY KEY,
  frozen_at         TEXT NOT NULL,
  weekly_recap      TEXT NOT NULL DEFAULT '{}',
  recap_message_id  TEXT,
  awards_message_id TEXT,
  posted_at         TEXT
);
-- Triple (or better) skeets found in completed matches, and whether the
-- weekly channel has been told. The database is the queue, as for mod calls.
CREATE TABLE IF NOT EXISTS skeet_streaks (
  match_id    INTEGER NOT NULL REFERENCES matches(id),
  player_id   TEXT    NOT NULL REFERENCES players(steamid),
  map_ordinal INTEGER NOT NULL,
  half        INTEGER NOT NULL,
  t_ms        INTEGER NOT NULL,
  count       INTEGER NOT NULL,
  span_ms     INTEGER NOT NULL,
  message_id  TEXT,
  posted_at   TEXT,
  PRIMARY KEY (match_id, player_id, map_ordinal, half, t_ms)
);
CREATE TABLE IF NOT EXISTS skeet_streak_scans (
  match_id   INTEGER PRIMARY KEY REFERENCES matches(id),
  scanned_at TEXT NOT NULL
);

-- First-person highlight clips (src/clips.ts): one row per double-or-better
-- skeet burst or quad cap (kind; a quad's player is the fourth capper, whose
-- eyes film it, and people_json all four infected), queued for the render box (clipd on a spare box: it claims a
-- row over /api/clips/worker/*, renders it from the match demo in the 3D
-- viewer and uploads the mp4 + a poster frame, which land on R2 under
-- clips/<match>/<id>.*). times_json: every skeet's t_ms in the burst.
-- status: queued -> rendering -> done | failed (attempts used up).
CREATE TABLE IF NOT EXISTS clips (
  id          INTEGER PRIMARY KEY,
  match_id    INTEGER NOT NULL REFERENCES matches(id),
  player_id   TEXT    NOT NULL REFERENCES players(steamid),
  map_ordinal INTEGER NOT NULL,
  half        INTEGER NOT NULL,
  t_ms        INTEGER NOT NULL,
  count       INTEGER NOT NULL,
  span_ms     INTEGER NOT NULL,
  times_json  TEXT    NOT NULL,
  kind        TEXT    NOT NULL DEFAULT 'skeet' CHECK (kind IN ('skeet','quad')),
  people_json TEXT,
  status      TEXT    NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','rendering','done','failed')),
  attempts    INTEGER NOT NULL DEFAULT 0,
  claimed_at  TEXT,
  error       TEXT,
  video_key   TEXT,
  thumb_key   TEXT,
  bytes       INTEGER,
  created_at  TEXT    NOT NULL DEFAULT (datetime('now')),
  done_at     TEXT,
  UNIQUE (match_id, player_id, map_ordinal, half, t_ms)
);
CREATE INDEX IF NOT EXISTS clips_status ON clips(status, id);
CREATE INDEX IF NOT EXISTS clips_player ON clips(player_id, status);
CREATE TABLE IF NOT EXISTS clip_scans (
  match_id   INTEGER PRIMARY KEY REFERENCES matches(id),
  scanned_at TEXT NOT NULL
);

-- A tournament's highlight reel (owner 2026-11-22): its clips cut to a song
-- (theatre-spike/clip/reel.mjs), uploaded through the clip worker routes and
-- shown on the event page once it is over. One per event; a new upload
-- replaces it under a new key (R2 objects are cached as immutable).
CREATE TABLE IF NOT EXISTS event_reels (
  event_id   INTEGER PRIMARY KEY REFERENCES events(id),
  video_key  TEXT,
  thumb_key  TEXT,
  bytes      INTEGER,
  updated_at TEXT NOT NULL
);

-- Four-slot campaign ballots (src/ballot.ts), one row per lobby that drew
-- one, for the owner to review. options_json: [{slug, slot, weight, base,
-- bump, recentBy, freshest, ignoredBy}] in ballot order; votes_json: {slug:
-- votes} at the tally; players_json: the lobby's steamids. winner and
-- match_id stay null for a pop that never finished its vote.
CREATE TABLE IF NOT EXISTS ballots (
  id           INTEGER PRIMARY KEY,
  lobby_id     TEXT NOT NULL UNIQUE,
  created_at   TEXT NOT NULL DEFAULT (datetime('now')),
  options_json TEXT NOT NULL,
  votes_json   TEXT,
  winner       TEXT,
  match_id     INTEGER REFERENCES matches(id),
  players_json TEXT
);

-- The lost-vote bump: extra ballot weight for a campaign that drew two or
-- more votes and lost, halved at every later tally it does not win, gone
-- once it wins.
CREATE TABLE IF NOT EXISTS ballot_bumps (
  slug TEXT PRIMARY KEY,
  bump REAL NOT NULL
);
`;

export const DEFAULT_SETTINGS: Record<string, string> = {
  invite_code: 'change-me',
  ready_seconds: '120',
  vote_seconds: '30',
  map_pool: JSON.stringify(['no_mercy', 'death_toll', 'dead_air', 'blood_harvest']),
  // The campaign vote (src/ballot.ts): 'all' offers the whole pool as it
  // always has; 'slots' draws a set number per category (ballot_count_*).
  ballot_mode: 'all',
  // With 'slots', campaigns drawn per category (src/ballot.ts slotCounts).
  ballot_count_l4d1: '2',
  ballot_count_l4d2: '2',
  ballot_count_custom: '2',
  ballot_count_mirror: '0',
  // With 'slots', the percent of won votes that play the winner's mirror.
  mirror_roll_pct: '25',
  // Campaigns on every slot ballot on top of the slots, at most 3.
  ballot_sticky: '[]',
  discord_webhook_url: '',
  discord_queue_thresholds: JSON.stringify([4, 6]),
  discord_pug_role_id: '',
  // The "queue almost full" ping (src/discord/queueAlert.ts): at 6 of 8, at
  // most once per 45 minutes, in the queue channel unless a channel is set.
  queue_alert_threshold: '6',
  queue_alert_cooldown_minutes: '45',
  discord_queue_alert_channel_id: '',
  mod_call_role_id: '',
  mod_calls_enabled: '1',
  // Empty: guild membership alone activates a linked player. A role id: the
  // member must also hold that role.
  discord_required_role_id: '',
  // 1: the bot makes Team A / Team B voice channels per match and moves players in.
  discord_voice_enabled: '1',
  // Where the sweep drops anyone still in a team channel who was not pulled
  // out of one of their own. Empty means leave them where they are, which
  // Discord turns into being dropped out of voice when the channel goes.
  discord_lobby_channel_id: '',
  // Queueing needs a linked Discord account that is in the guild.
  // Presses per second, in the air on the hunter claw, at or above which an
  // airborne phase counts toward pounce_spam. See DEFAULT_THRESHOLDS in
  // src/inputStats.ts for why 12. A NEW key on purpose: the first signature
  // seeded input_pounce_spam_threshold = 12 TICKS into production, and seeding
  // never overwrites, so that row is now ignored rather than reinterpreted.
  input_pounce_min_rate: '12',
  // The same, for primary fire on a pistol sustained over three seconds.
  input_pistol_min_rate: '12',
  // The aim rules A and C and their escalation (src/aimRules.ts): off, log
  // (flags on the file, nothing posted) or on. log until the thresholds are
  // re-measured on plugin data. Rule B (LilAC's big snap) is always on.
  aim_rules: 'log',
  // AS numbers staff count as VPN or hosting on top of src/networkKinds.ts.
  vpn_asns_extra: '[]',
  // The evader fingerprint check at each match end (src/fingerprintCheck.ts):
  // off, alert (posts only) or full (posts and alt holds). Ships off.
  evader_fingerprint: 'off',
  evader_chat_style: 'off',
  require_discord_to_queue: '1',
  // Pressing Ready needs that account to be in a voice channel on the guild.
  require_voice_to_ready: '1',
  discord_invite_url: '',
  // Private channel the bot posts the admin feed to; empty turns the feed off.
  // Empty is the off state: no role is let into the team voice channels.
  discord_staff_role_id: '',
  saferoom_voice_role_ids: '',
  discord_admin_channel_id: '',
  discord_mod_channel_id: '',
  // Where match results are posted. Empty keeps them in the queue channel.
  discord_results_channel_id: '',
  discord_tickets_forum_id: '',
  discord_tickets_channel_id: '',
  discord_report_channel_id: '',
  // Each public scrim post gets a card here (scrim board plan 1). Empty: no
  // cards, a direct challenge never gets one either way.
  discord_scrims_channel_id: '',
  // Games before a player's per-match figures are ranked for the profile
  // badges. Deliberately higher than RANKED_MIN_GAMES: three games is enough
  // for a rating to be worth showing and nowhere near enough for a per-match
  // average to mean anything, so the badges used to land on whoever had
  // played least.
  standing_min_games: '10',
  // Mu the team balancer subtracts for a player's first PUG (newcomerPrior.ts).
  // 0 is off; the 2026-10-09 audit's fit suggests 8-10, a cautious start is 6.
  newcomer_balance_offset: '0',
  // Stat-aware tie-break on team balance (src/statBalance.ts). Off until the
  // Season 1 flip; gate is the stat favourite's odds in percent at which it
  // runs, tolerance how many points of rating odds it may give up.
  balance_stats_enabled: '0',
  balance_stats_gate_pct: '60',
  balance_stats_tolerance_pts: '5',
  // Every Nth match id where the gate fires keeps the rating-best teams, as
  // a holdout to measure the tie-break against. 0 turns the holdout off.
  balance_stats_holdout_every: '4',
  // Matches in a week before a player's averages, win rate, SR climb or a
  // shame award count for the weekly awards. Five, not three: at three the
  // week of 2026-09-21 gave an average to a four-game player.
  weekly_min_games: '5',
  // Where the weekly recap and awards are posted. Empty posts nothing; the
  // week is still frozen for the site.
  discord_weekly_channel_id: '',
  discord_news_channel_id: '',
  admin_feed_reports: '1',
  ticket_mod_ban_max_minutes: '10080',
  appeals_enabled: '0',
  appeal_min_ban_hours: '24',
  appeal_cooldown_days: '7',
  appeal_max_per_ban: '2',
  appeal_text_max: '1500',
  appeal_answer_max: '800',
  appeal_answer_hours: '72',
  appeal_max_replies: '30',
  ticket_reports_per_day: '5',
  ticket_store_attachments: '1',
  ticket_attachment_max_mb: '25',
  ticket_attachments_ticket_mb: '200',
  ticket_attachments_total_mb: '2048',
  admin_feed_actions: '1',
  admin_feed_penalties: '1',
  admin_feed_accounts: '1',
  admin_feed_problems: '1',
  // Balance patch alerts: every deploy makes one, so off unless asked for.
  admin_feed_balance: '0',
  admin_feed_conduct: '1',
  admin_feed_staff_messages: '1',
  // The once-a-day rename digest (src/playerNames.ts). Off also stops names
  // being queued, so turning it on later starts from that day rather than
  // posting everything since.
  admin_feed_renames: '1',
  replay_retention_days: '90',
  demo_retention_days: '90',
  demo_autorecord_days: '7',
  replay_free_floor_gb: '10',
  noshow_minutes: '10',
  noshow_min_connected: '6',
  no_round_minutes: '30',
  // Where a server is sent after a cancelled match empties it. No Mercy 1 is
  // the stock default map, so an idle box looks the way a fresh one does.
  reset_map: 'l4d_hospital01_apartment',
  // SourceMod flags a website admin gets on every game box. Root, to match
  // the hand-written entries already in admins_simple.ini rather than create
  // a second tier nobody can keep straight (owner, 2026-09-21).
  server_admin_flags: 'z',
  // Reconnect allowance per player per match, and whether the game unpauses
  // itself once everyone is back. Pushed to the plugin at match setup.
  leave_budget_seconds: '300',
  leave_auto_unpause: '1',
  // The longest an admin may hold a clock from the live board, and how much
  // of a dropped player's allowance is left when the admin feed says so.
  clock_hold_max_minutes: '30',
  abandon_low_alert_seconds: '90',
  // Minutes a ready-up may run with the whole roster on the server before the
  // mod channel is pinged once (src/slowReadyup.ts). 0 is off.
  slow_readyup_ping_minutes: '5',
  penalties_enabled: '1',
  penalty_window_days: '7',
  penalty_minutes: JSON.stringify([5, 15, 60, 1440]),
  // No-shows climb their own, steeper ladder (src/penalties.ts).
  noshow_penalty_minutes: JSON.stringify([60, 180, 1440]),
  // The Unranked queue (docs/superpowers/specs/2026-12-08-unranked-queue-design.md).
  // Off until staff turn it on. Ranked at the guard (of 8) takes everyone in
  // both queues out of unranked. The ladders and the alert cooldown are
  // copied from the ranked values at first open (SEEDED_FROM); these are the
  // defaults for a database with no ranked value either. penalties_enabled
  // and penalty_window_days are shared, not duplicated.
  unranked_queue_enabled: '0',
  unranked_ranked_guard: '6',
  unranked_penalty_minutes: JSON.stringify([5, 15, 60, 1440]),
  unranked_noshow_penalty_minutes: JSON.stringify([60, 180, 1440]),
  unranked_abandon_ban_minutes: JSON.stringify([1440, 4320, 10080]),
  discord_unranked_channel_id: '',
  discord_unranked_role_id: '',
  unranked_alert_threshold: '6',
  unranked_alert_cooldown_minutes: '45',
  // Minimum shared matches before a with/against win rate is worth showing.
  // Its own knob rather than a reuse of standing_min_games for the reason
  // given in 5d2ae85: "we have played five together" and "is your per-match
  // average meaningful" are different questions with different answers.
  chemistry_min_games: '5',
  // Endorsements a player may give per match, and how long after the match
  // ends giving stays open. The window exists so a pair cannot decide one
  // evening to farm every match they have ever played together.
  endorse_budget: '2',
  endorse_window_hours: '24',
  // Before a kind becomes a visible title: that many endorsements of the kind,
  // and that many matches played at all.
  endorse_title_min: '5',
  endorse_title_min_games: '10',
  // The community page (HUDs and crosshairs players share). Off refuses new
  // shares only; browsing, downloads and likes keep working.
  community_uploads: '1',
  community_huds_per_player: '2',
  community_crosshairs_per_player: '2',
  // Deletes count too, so delete-and-reshare cannot churn the disk.
  community_shares_per_day: '6',
  community_store_mb: '1024',
  // Practice leases (src/practiceLeases.ts). A server is only leased while at
  // least this many OTHER enabled servers stay idle for the queue, and never
  // more than practice_max_leases at once (0 turns leasing off).
  practice_reserve_idle: '1',
  // Who may start and join practice servers: off | admins | everyone. Admins
  // first, for the staged rollout (owner, 2026-09-28).
  practice_leasing: 'admins',
  practice_max_leases: '2',
  sidegames_enabled: '0',
  // Team form on the win chance line (src/winForm.ts). Off: the line is the
  // map-history-only one; admins see form on the match and Live pages anyway.
  win_chance_form: '0',
  // The win chance moving during a half (src/winLive/liveState.ts). Off: it
  // moves only at half ends; admins see it on the Live page anyway.
  win_chance_live: '0',
  sidegames_min_players: '4',
  duo_queue_enabled: '1',
  duo_bonus_min_sr: '50',
  duo_bonus_max_sr: '200',
  // Minutes a pop may be held for a duo that does not fit before a solo is
  // bumped to the front to make room (src/matchmaker.ts). 0: never bump.
  duo_hold_max_minutes: '0',
  // Pick a match's server by the players' measured ping (src/serverPick.ts).
  // Off by default: with it off, the admin-set pick order alone decides.
  server_pick_by_ping: '0',
  server_pick_ping_margin_ms: '15',
  server_pick_ping_min_players: '4',
  // Competitive platform (teams, later bookings and events): off | admins |
  // everyone. Off hides every team page and route.
  competitive_enabled: 'off',
  // The scrim board on its own (off | admins | event | everyone), inside the
  // switch above: events can be open to everyone while scrims stay with
  // admins. 'event' opens it to scrims_event_id's draft teams only.
  scrims_enabled: 'admins',
  scrims_event_id: '0',
  // Site teams also allowed under scrims_enabled = event (staff test teams).
  scrims_extra_teams: '[]',
  team_membership_cap: '3',
  // Server bookings (plan 4a). Every number in spec section 3 is a setting.
  booking_max_upcoming: '4',
  pug_reserve_servers: '2',
  booking_days_ahead: '14',
  booking_min_minutes: '60',
  booking_playlist_max: '4',
  booking_hold_lead_minutes: '15',
  booking_protect_minutes: '75',
  booking_idle_end_minutes: '10',
  booking_game_min_players: '6',
  // Who may be on a booked box (plan 4b2): how long a captain has to !allow
  // someone who is not on the list, and how long a kicked one stays out.
  booking_allow_grace_seconds: '60',
  booking_allow_block_minutes: '30',
  booking_gone_minutes: '3',
  booking_recover_wait_minutes: '20',
  // Server priority (owner, 2026-10-07): how many scrims may overlap at any
  // moment, so tournament matches keep room beside the PUG reserve.
  scrim_max_servers: '2',
  // Tournaments plan T3a: the match room's timers.
  event_ready_minutes: '10',
  event_veto_step_seconds: '60',
  event_lineup_minutes: '5',
  // Tournaments plan T3b: the confirm window after a series' last game; 0
  // (owner 2026-10-24) records the result at once.
  event_confirm_minutes: '0',
  // Tournaments plan T4: how long an unanswered reschedule proposal waits
  // before it locks (spec section 5), and how early a scheduled match's room opens.
  reschedule_autoaccept_hours: '24',
  event_window_lead_minutes: '20',
  // Tournaments plan T5 Ruling 2: the operational waits of T3a to T4, once
  // constants (CLOSE_GRACE_MS, SERVER_ALERT_MS, PRESENCE_FALLBACK_MS,
  // EVENT_SLOT_MINUTES and the reschedule margins), now settings with the
  // same values.
  booking_close_grace_minutes: '5',
  event_server_alert_minutes: '10',
  event_presence_fallback_minutes: '3',
  event_slot_minutes: '120',
  reschedule_min_ahead_minutes: '60',
  reschedule_autoaccept_min_ahead_hours: '48',
  reschedule_reminder_hours: '24',
  // Drafts plan D1 Ruling 6: how long a captaincy offer waits for an answer.
  draft_offer_minutes: '30',
  // Scrim board plan 1: campaigns the accepting captain may add on top of the
  // poster's list.
  scrim_accept_campaigns_max: '2',
  // Scrim board plan 2: how close to the start a side's cancel is a late
  // cancel, and whether the reliability record is public.
  scrim_late_cancel_hours: '2',
  scrim_reliability_public: 'off',
  // Whether scrims show SR (src/scrims/rules.ts showSr). Off by default while
  // there are too few teams for it to mean much.
  scrim_show_sr: 'off',
  // Scrim board plan 2 Ruling 7: an optional weekly scrim night, off by
  // default. src/scrims/night.ts reads these three.
  scrim_night_day: 'off',
  scrim_night_start_utc: '21:00',
  scrim_night_hours: '4',
  // Saferoom Nights (src/saferoom): the empty-game timeout and the open-game cap.
  saferoom_empty_minutes: '15',
  saferoom_max_games: '4',
};

/** Patch triage backfill (sub-project 1 of the balance catalogue roadmap).
 *  Historical, announced and named detected patches are balance; an unnamed
 *  detected patch that still holds a fingerprint is pending. A merged
 *  detected patch (fingerprint NULL) is left NULL: which patch it was merged
 *  into needs the versionless/ignored lists, so the boot refingerprint
 *  resolves it (see refingerprintPatches). Every tagged round's sighted patch
 *  starts as its patch. Idempotent. */
export const TRIAGE_BACKFILL_SQL = [
  `UPDATE balance_patches SET triage = CASE
     WHEN source != 'detected' THEN 'balance'
     WHEN name IS NOT NULL AND TRIM(name) != '' THEN 'balance'
     ELSE 'pending' END
   WHERE triage IS NULL AND NOT (source = 'detected' AND fingerprint IS NULL)`,
  'UPDATE match_rounds SET sighted_patch_id = patch_id WHERE sighted_patch_id IS NULL AND patch_id IS NOT NULL',
];

/** A match whose roster came from the site was made by the queue; anything
 *  else was started in game. Idempotent: only fills NULLs. */
export const ORIGIN_BACKFILL_SQL = `UPDATE matches SET origin = CASE
    WHEN EXISTS (SELECT 1 FROM match_players mp WHERE mp.match_id = matches.id AND mp.source = 'web')
    THEN 'queue' ELSE 'in_game' END
  WHERE origin IS NULL`;

/** Table definitions widenCheck may rebuild from. One copy, used by openDb too. */
const CURRENT_DDL: Record<string, string> = {
  practice_leases: `CREATE TABLE IF NOT EXISTS practice_leases (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      server_id       INTEGER NOT NULL REFERENCES servers(id),
      kind            TEXT NOT NULL CHECK (kind IN ('park','drill','hunter')),
      owner_player_id TEXT NOT NULL REFERENCES players(steamid),
      password        TEXT NOT NULL,
      drill_code      TEXT,
      created_at      TEXT NOT NULL DEFAULT (datetime('now')),
      ready_at        TEXT,
      setup_phase     TEXT,
      last_human_at   TEXT NOT NULL DEFAULT (datetime('now')),
      ends_at         TEXT NOT NULL,
      humans          INTEGER NOT NULL DEFAULT 0,
      map             TEXT,
      warned_at       TEXT,
      ending_at       TEXT,
      ended_at        TEXT,
      end_reason      TEXT
    )`,
};

const PRACTICE_LEASE_INDEXES = [
  'CREATE INDEX IF NOT EXISTS practice_leases_open ON practice_leases (server_id) WHERE ended_at IS NULL',
  'CREATE INDEX IF NOT EXISTS practice_leases_owner ON practice_leases (owner_player_id, created_at)',
];

/**
 * SQLite cannot alter a CHECK, so a table whose CHECK changes is swapped for a
 * new one, by its standard procedure: `createNew` makes `${table}_new`, the
 * shared columns are copied (ids included), the old table is dropped, the new
 * one renamed, then `indexes` are re-created (they go with the dropped table)
 * and the AUTOINCREMENT sequence row is put back as it was, so a gap in the
 * ids is kept and no id is ever handed out twice. Foreign keys are off for the
 * swap (outside the transaction, where SQLite honours the pragma) and back on
 * after. Other tables' REFERENCES name the table by name, so they point at the
 * new one once it is renamed. No foreign_key_check: an old dangling row
 * anywhere in the file would then fail every boot.
 */
function swapTable(db: DB, table: string, createNew: string, indexes: string[]): void {
  const seq = db.prepare('SELECT seq FROM sqlite_sequence WHERE name = ?').get(table) as { seq: number } | undefined;
  db.pragma('foreign_keys = OFF');
  try {
    db.transaction(() => {
      db.exec(createNew);
      const oldCols = (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name);
      const newCols = new Set((db.prepare(`PRAGMA table_info(${table}_new)`).all() as { name: string }[]).map((c) => c.name));
      const cols = oldCols.filter((c) => newCols.has(c)).join(', ');
      db.exec(`INSERT INTO ${table}_new (${cols}) SELECT ${cols} FROM ${table}`);
      // SQLite refuses the RENAME while a view names the table; the view is
      // put back by ensureServerHoldsView at the end of openDb.
      db.exec('DROP VIEW IF EXISTS open_server_holds');
      db.exec(`DROP TABLE ${table}`);
      db.exec(`ALTER TABLE ${table}_new RENAME TO ${table}`);
      for (const sql of indexes) db.exec(sql);
      if (seq) {
        db.prepare('DELETE FROM sqlite_sequence WHERE name = ?').run(table);
        db.prepare('INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)').run(table, seq.seq);
      }
    })();
  } finally {
    db.pragma('foreign_keys = ON');
  }
}

/**
 * Rebuild `table` from CURRENT_DDL when its stored definition lacks `marker`
 * (a value a widened CHECK now allows), through swapTable. Nothing may
 * reference `table`, which the caller checks.
 */
function widenCheck(db: DB, table: string, marker: string, indexes: string[]): void {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) as { sql: string } | undefined;
  if (!row || row.sql.includes(marker)) return;
  const current = CURRENT_DDL[table];
  if (!current) throw new Error(`widenCheck: no current definition for ${table}`);
  swapTable(db, table, current.replace(`CREATE TABLE IF NOT EXISTS ${table} (`, `CREATE TABLE ${table}_new (`), indexes);
}

/** The matches.kind CHECK before the unranked queue (2026-12-08), and now. */
export const MATCH_KIND_CHECK_V1 = "CHECK (kind IN ('pug','scrim','tournament'))";
export const MATCH_KIND_CHECK = "CHECK (kind IN ('pug','scrim','tournament','unranked'))";

/**
 * Swap the CHECK text `from` for `to` in `table`'s stored definition, by
 * rebuilding the table from that stored SQL (swapTable). Unlike widenCheck it
 * needs no CURRENT_DDL copy, so it suits a table that grew by ensureColumn and
 * that others reference. The table's own indexes (as stored) and its sequence
 * row are kept. A no-op when the stored SQL already has `to`; throws when it
 * has neither, rather than guess at a definition it does not recognise.
 */
export function rebuildWithCheck(db: DB, table: string, from: string, to: string): void {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) as { sql: string } | undefined;
  if (!row) throw new Error(`rebuildWithCheck: no table ${table}`);
  if (row.sql.includes(to)) return;
  if (!row.sql.includes(from)) throw new Error(`rebuildWithCheck: ${table} has neither the old nor the new CHECK`);
  const indexes = (db.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND tbl_name = ? AND sql IS NOT NULL").all(table) as { sql: string }[]).map((r) => r.sql);
  const name = new RegExp(`^CREATE TABLE\\s+(["\`\\[]?)${table}(["\`\\]]?)\\s*\\(`);
  if (!name.test(row.sql)) throw new Error(`rebuildWithCheck: cannot read the definition of ${table}`);
  const createNew = row.sql.replace(from, () => to).replace(name, `CREATE TABLE ${table}_new (`);
  swapTable(db, table, createNew, indexes);
}

const SERVER_HOLDS_VIEW = `CREATE VIEW open_server_holds AS
  SELECT server_id, 'booking' AS kind, id AS row_id, 0 AS rank FROM bookings WHERE server_id IS NOT NULL AND ended_at IS NULL
  UNION ALL
  SELECT server_id, 'saferoom' AS kind, id AS row_id, 1 AS rank FROM saferoom_games WHERE server_id IS NOT NULL AND ended_at IS NULL
  UNION ALL
  SELECT server_id, 'practice' AS kind, id AS row_id, 2 AS rank FROM practice_leases WHERE ended_at IS NULL
  UNION ALL
  SELECT server_id, 'side' AS kind, id AS row_id, 3 AS rank FROM side_games WHERE ended_at IS NULL`;

/** Create open_server_holds, or replace it when its definition has changed.
 *  An up-to-date view is left alone: scripts open the live database while the
 *  web runs, and a drop there would make every hold check in the web throw
 *  until the create landed. A replacement is one transaction, so no other
 *  connection ever sees the view missing. */
function ensureServerHoldsView(db: DB): void {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'view' AND name = 'open_server_holds'").get() as { sql: string } | undefined;
  if (row?.sql === SERVER_HOLDS_VIEW) return;
  db.transaction(() => {
    db.exec('DROP VIEW IF EXISTS open_server_holds');
    db.exec(SERVER_HOLDS_VIEW);
  })();
}

/** Add a column if the table lacks it. No-op when already present. */
function ensureColumn(db: DB, table: string, column: string, ddl: string): void {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  if (cols.some((c) => c.name === column)) return;
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
}

export function openDb(path: string): DB {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  // A removal must actually erase the removed content from the file on disk,
  // not just from the b-tree: without this SQLite is free to leave the old
  // bytes sitting in a freed page until something else overwrites it.
  db.pragma('secure_delete = ON');
  db.exec(SCHEMA);
  // CREATE TABLE IF NOT EXISTS never adds a column to a table that already
  // exists, so a column introduced after a database was created needs this.
  // Idempotent and cheap; there is no migration framework here by design.
  ensureColumn(db, 'match_live_events', 'map_ordinal', 'INTEGER NOT NULL DEFAULT 0');
  // What the game is doing right now, as last reported by the plugin, and
  // since when. NULL until a plugin that emits PHASE has spoken.
  ensureColumn(db, 'match_pauses', 'called_by', 'TEXT');
  // The zipped copy of a custom campaign in R2 (campaignZip.ts). The key
  // carries the VPK's hash, so a row whose key is not the one its hash implies
  // has no current zip and is served raw until the next sweep makes one.
  ensureColumn(db, 'custom_campaigns', 'zip_key', 'TEXT');
  ensureColumn(db, 'custom_campaigns', 'zip_bytes', 'INTEGER');
  // the triple post's video link went in (src/discord/skeetStreakPoster.ts, from clips)
  ensureColumn(db, 'skeet_streaks', 'video_at', 'TEXT');
  ensureColumn(db, 'match_live', 'phase', 'TEXT');
  ensureColumn(db, 'match_live', 'phase_since', 'TEXT');
  ensureColumn(db, 'match_live', 'phase_team', 'TEXT');
  ensureColumn(db, 'match_live', 'phase_limit', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'match_live', 'phase_leave', 'INTEGER NOT NULL DEFAULT 0');
  // The not-ready roster as last reported (JSON), and when that report
  // arrived, so the seconds since can be charged to those players.
  ensureColumn(db, 'match_live', 'phase_unready', 'TEXT');
  ensureColumn(db, 'match_live', 'phase_unready_at', 'TEXT');
  // -1, not 0 or NULL: ALTER TABLE ADD COLUMN on a populated table needs a
  // non-null default, and 0 is a real value here (an event in the first
  // millisecond of a round). -1 means "recorded before round timing existed".
  ensureColumn(db, 'match_live_events', 'half', 'INTEGER NOT NULL DEFAULT -1');
  ensureColumn(db, 'match_live_events', 't_ms', 'INTEGER NOT NULL DEFAULT -1');
  // Which map a round's share of the aim prior belongs to, and which analyzer
  // built it. A map's pool is DEFINED as the sum of its current-version shares
  // (see poolRounds in src/integrity/store.ts), so a share has to say both. A
  // row from before these existed reads as map NULL, version 0, which no pool
  // will ever sum: it is rebuilt the next time its round is measured.
  ensureColumn(db, 'integrity_prior_rounds', 'map', 'TEXT');
  ensureColumn(db, 'integrity_prior_rounds', 'analyzer_version', 'INTEGER NOT NULL DEFAULT 0');
  // Which map a player was rostered on: 0 for the starting roster, later for a
  // sub rostered at a go-live. The rating step skips anyone who played under
  // half the maps.
  ensureColumn(db, 'match_players', 'joined_map', 'INTEGER NOT NULL DEFAULT 0');
  // When the match actually went live, which is not when its row was inserted:
  // a match with no free server now waits in 'configuring' instead of aborting,
  // so created_at can be arbitrarily older. The no-show reaper times from here.
  ensureColumn(db, 'matches', 'went_live_at', 'TEXT');
  // First time this rostered player was seen connected to the match server.
  // Null means they never turned up, which is what the no-show reaper counts.
  ensureColumn(db, 'match_players', 'connected_at', 'TEXT');
  // Who put this player on the roster. 'web' is the site's own roster push for
  // a match it queued. 'udp' is a MATCH_ROSTER line off the log stream: every
  // player of a match started in game, and every late joiner on any match.
  // The stream is lossy and forgeable, so a 'udp' row is only a claim until
  // the RCON dump names the same player; see reconcile in src/matchResult.ts.
  // Defaulted to 'web' so rows that predate it are never second-guessed.
  ensureColumn(db, 'match_players', 'source', "TEXT NOT NULL DEFAULT 'web'");
  // 0 keeps the row for the record and keeps the player out of the rating
  // step, now and on every later recompute. unrated_reason says why.
  ensureColumn(db, 'match_players', 'rated', 'INTEGER NOT NULL DEFAULT 1');
  ensureColumn(db, 'match_players', 'unrated_reason', 'TEXT');
  // Input detections became one row per player, match and signature, carrying
  // how many bursts qualified and which. Rows from before this default to one
  // hit and no evidence list; scripts/rerun-input-signatures.ts rebuilds them.
  ensureColumn(db, 'input_detections', 'hits', 'INTEGER NOT NULL DEFAULT 1');
  ensureColumn(db, 'input_detections', 'evidence', "TEXT NOT NULL DEFAULT '[]'");
  // Which clock a burst's intervals are in. Everything stored before this was
  // plugin 0.1.0, which is what the default says.
  ensureColumn(db, 'input_bursts', 'wire', 'INTEGER NOT NULL DEFAULT 1');
  ensureColumn(db, 'input_bursts', 'server_span', 'INTEGER');
  ensureColumn(db, 'input_bursts', 'holds', 'TEXT');
  // The server's tick rate a burst or a stall was recorded at, from
  // l4d_inputstats 0.5.0's rate=. NULL is 100: every row before it was
  // recorded at 100 tick, and src/inputStats.ts reads NULL that way.
  ensureColumn(db, 'input_bursts', 'tickrate', 'INTEGER');
  ensureColumn(db, 'input_stalls', 'tickrate', 'INTEGER');
  ensureColumn(db, 'input_detections', 'note', "TEXT NOT NULL DEFAULT ''");
  // How many survivors were still standing when the round ended. NULL, not 0,
  // as the default: every round recorded before the plugin emitted this was
  // simply not measured, and 0 is a real value here (a wipe). Defaulting to 0
  // would retroactively record every historic round as a wipe and drag
  // survival rate to nothing.
  ensureColumn(db, 'match_rounds', 'survivors_alive', 'INTEGER');
  // Discord identity. Steam stays canonical; this is a link, and one Discord
  // account maps to at most one player. Partial index so the many unlinked
  // players do not collide on NULL.
  ensureColumn(db, 'players', 'discord_id', 'TEXT');
  ensureColumn(db, 'players', 'discord_name', 'TEXT');
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS players_discord_id ON players(discord_id) WHERE discord_id IS NOT NULL');
  // What players.status was when the account was banned, so the end of the
  // ban can put it back. NULL when the account is not banned, and on a row
  // banned before this column existed, which restoreStatus in
  // src/admin/players.ts works out from the evidence instead.
  ensureColumn(db, 'players', 'status_before_ban', 'TEXT');
  // Bumped to end every session a player holds at once: the signed cookie
  // carries the value it was issued under. See src/session.ts.
  ensureColumn(db, 'players', 'session_epoch', 'INTEGER NOT NULL DEFAULT 0');
  // Every Discord link there has ever been, open or closed. The players row
  // only knows the link as it stands, which is what let one Discord account
  // serve any number of Steam accounts in sequence with nothing to show for
  // it. No foreign key on `steamid`, like the evidence tables: a merge moves
  // these rows rather than being blocked by them. See linkDiscord.
  db.exec(`CREATE TABLE IF NOT EXISTS discord_link_history (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    steamid      TEXT NOT NULL,
    discord_id   TEXT NOT NULL,
    discord_name TEXT NOT NULL DEFAULT '',
    linked_at    TEXT NOT NULL,
    linked_by    TEXT NOT NULL,
    unlinked_at  TEXT,
    unlinked_by  TEXT
  )`);
  db.exec('CREATE INDEX IF NOT EXISTS idx_discord_link_history_discord ON discord_link_history (discord_id)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_discord_link_history_steamid ON discord_link_history (steamid)');
  // Links made before this table existed get an open row, so the first unlink
  // after the upgrade has something to close. `backfill` marks linked_at as
  // the time of the upgrade rather than of the link, which nobody recorded.
  db.prepare(
    `INSERT INTO discord_link_history (steamid, discord_id, discord_name, linked_at, linked_by)
     SELECT p.steamid, p.discord_id, COALESCE(p.discord_name, ''), ?, 'backfill' FROM players p
     WHERE p.discord_id IS NOT NULL AND NOT EXISTS (
       SELECT 1 FROM discord_link_history h
       WHERE h.steamid = p.steamid AND h.discord_id = p.discord_id AND h.unlinked_at IS NULL
     )`,
  ).run(new Date().toISOString());
  // Player-authored profile fields. All three are constrained rather than
  // trusted: see src/profileFields.ts. They are columns rather than rows in
  // player_links because they are one-per-player and are rendered with the
  // name itself rather than as a list.
  ensureColumn(db, 'players', 'bio', 'TEXT');
  ensureColumn(db, 'players', 'pronouns', 'TEXT');
  ensureColumn(db, 'players', 'country', 'TEXT');
  // Twitch identity. The id is canonical and the login is a cache: Twitch
  // logins change and ids do not, so every lookup and every unique constraint
  // keys on the id. Partial index for the same reason as discord_id: almost
  // every row is NULL and NULLs must not collide.
  ensureColumn(db, 'players', 'twitch_id', 'TEXT');
  ensureColumn(db, 'players', 'twitch_name', 'TEXT');
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS players_twitch_id ON players(twitch_id) WHERE twitch_id IS NOT NULL');
  // Display name an admin set (src/displayName.ts). `name` stays the column
  // every page reads and always holds what to show: the override when there
  // is one, otherwise the Steam persona, which is kept in `steam_name` so a
  // sign-in can refresh it without undoing the rename. A NULL steam_name on
  // an old row means `name` is still the persona.
  ensureColumn(db, 'players', 'steam_name', 'TEXT');
  ensureColumn(db, 'players', 'name_override', 'TEXT');
  // Second Steam accounts, pointed at the one account their owner really is.
  // Written by a merge and read on every line the game server sends, so a
  // reconnect on the alt is rostered as the person rather than as a new
  // identity with its own rating. No foreign key on `steamid`: the whole
  // point is that the alt's player row is gone, and the id still has to
  // resolve. See src/aliases.ts.
  db.exec(`CREATE TABLE IF NOT EXISTS player_aliases (
    steamid      TEXT PRIMARY KEY,
    canonical_id TEXT NOT NULL REFERENCES players(steamid),
    created_at   TEXT NOT NULL,
    created_by   TEXT NOT NULL
  )`);
  db.exec('CREATE INDEX IF NOT EXISTS idx_player_aliases_canonical ON player_aliases (canonical_id)');
  // Where accounts connect from, for noticing that two of them are one
  // person. The address is NEVER stored: ip_hash is an HMAC under a salt
  // generated once per installation (settings.ip_hash_salt), so these rows
  // answer "same connection?" and nothing else. See src/playerNetworks.ts.
  db.exec(`CREATE TABLE IF NOT EXISTS player_networks (
    player_id  TEXT NOT NULL,
    ip_hash    TEXT NOT NULL,
    country    TEXT,
    first_seen TEXT NOT NULL,
    last_seen  TEXT NOT NULL,
    seen_count INTEGER NOT NULL DEFAULT 1,
    PRIMARY KEY (player_id, ip_hash)
  )`);
  db.exec('CREATE INDEX IF NOT EXISTS idx_player_networks_hash ON player_networks (ip_hash)');
  // Which network a connection came from (src/asnTable.ts, iptoasn.com), for
  // telling a VPN or hosting exit from a house. The AS number and provider
  // name only: the address is still never stored. NULL is "unknown", never
  // "residential".
  ensureColumn(db, 'player_networks', 'asn', 'INTEGER');
  ensureColumn(db, 'player_networks', 'as_org', 'TEXT');
  // A voided match: an admin decided the result must not count. It is also
  // set to 'aborted', which is what drops it from every stat query.
  // SourceTV, per server: anyone can watch a live match, and the tv_delay is
  // what keeps that from being ghosting.
  ensureColumn(db, 'servers', 'tv_port', 'INTEGER');
  ensureColumn(db, 'servers', 'tv_password', 'TEXT');
  ensureColumn(db, 'servers', 'tv_enabled', 'INTEGER NOT NULL DEFAULT 0');
  // Whether the matchmaker may claim this box at all, which is a separate
  // question from whether it is idle right now. Defaults to 1 so every existing
  // row stays claimable across this migration; taking a server out of rotation
  // has to be a deliberate act, never a side effect of upgrading.
  ensureColumn(db, 'servers', 'enabled', 'INTEGER NOT NULL DEFAULT 1');
  // Off by default, and turned on per box by an admin who can watch the
  // first one. Asking a box to quit when nothing brings it back leaves it
  // gone until someone opens its host's control panel, so this is not a
  // switch to flip for four servers at once. See src/serverRestart.ts.
  ensureColumn(db, 'servers', 'restart_after_match', 'INTEGER NOT NULL DEFAULT 0');
  // The order claimIdle tries idle boxes in, lowest first, set from the
  // admin server table. Seeded from id so upgrading changes nothing: id order
  // is exactly what claimIdle used before this column existed.
  // Why a match got its server when the ping chooser ran (src/serverPick.ts),
  // NULL when it did not.
  ensureColumn(db, 'matches', 'server_pick_note', 'TEXT');
  ensureColumn(db, 'servers', 'pick_order', 'INTEGER');
  db.exec('UPDATE servers SET pick_order = id WHERE pick_order IS NULL');
  // Which boxes/<slug>/ folder of the deploy repo is this box's own layer.
  // Its own column, not derived from the name on every staging: a rename
  // would otherwise drop the box's local.cfg and server.cfg from what it
  // should have, and the release would delete them. Set once from the name.
  ensureColumn(db, 'servers', 'deploy_slug', 'TEXT');
  for (const r of db.prepare('SELECT id, name FROM servers WHERE deploy_slug IS NULL').all() as { id: number; name: string }[]) {
    db.prepare('UPDATE servers SET deploy_slug = ? WHERE id = ?').run(deploySlug(r.name), r.id);
  }
  // Object key once a demo has been copied to R2, NULL while it is still only
  // on disk. The row carries both states on purpose: the local file is deleted
  // only after the upload is verified, so for a moment a demo is in both places
  // and the key is what says which copy the download route should serve.
  ensureColumn(db, 'match_demos', 'r2_key', 'TEXT');
  ensureColumn(db, 'match_demos', 'r2_at', 'TEXT');
  ensureColumn(db, 'match_replays', 'r2_key', 'TEXT');
  ensureColumn(db, 'match_replays', 'r2_at', 'TEXT');
  ensureColumn(db, 'matches', 'voided_at', 'TEXT');
  ensureColumn(db, 'matches', 'void_reason', 'TEXT');
  // How a campaign VPK reaches this box. 'local' is a filesystem copy, which
  // is only correct when the web app runs on the same machine as the game
  // server; anything else needs 'ftp'. Defaulted to 'local' with a NULL
  // addons_dir so an existing row is inert until an admin configures it:
  // a half-configured transport must no-op, never write to a guessed path.
  ensureColumn(db, 'servers', 'addons_transport', "TEXT NOT NULL DEFAULT 'local'");
  ensureColumn(db, 'servers', 'addons_dir', 'TEXT');
  ensureColumn(db, 'servers', 'ftp_host', 'TEXT');
  ensureColumn(db, 'servers', 'ftp_port', 'INTEGER');
  ensureColumn(db, 'servers', 'ftp_user', 'TEXT');
  ensureColumn(db, 'servers', 'ftp_password', 'TEXT');
  // Path to the private key used by the 'sftp' addons transport. Our own second
  // machine (Riverside) is reachable only over ssh: no shared filesystem like
  // Dallas, no FTP like Chicago. Kept as a path, not the key material, so the
  // secret stays in the filesystem with its own permissions and never in a DB
  // backup. Reuses ftp_host/ftp_port/ftp_user for the connection details.
  ensureColumn(db, 'servers', 'ssh_key_path', 'TEXT');
  // Whether this box's dlc4 mappack has been proved present by probing its
  // own transport (see src/dlc4.ts), not set by hand. Defaults to 0 so an
  // existing row stays out of the dlc4 map pool until it is actually checked.
  ensureColumn(db, 'servers', 'has_dlc4', 'INTEGER NOT NULL DEFAULT 0');
  // Signed log lines; see src/logAuth.ts. The secret is generated here and
  // pushed to the box over rcon, NULL until an admin asks for one. log_auth is
  // off | log | enforce and defaults to off, so nothing changes for a server
  // until someone turns it on. The last two are where the replay check had
  // got to, kept so a backend restart does not reopen the window.
  ensureColumn(db, 'servers', 'log_secret', 'TEXT');
  ensureColumn(db, 'servers', 'log_auth', "TEXT NOT NULL DEFAULT 'off'");
  ensureColumn(db, 'servers', 'log_auth_boot', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'servers', 'log_auth_seq', 'INTEGER NOT NULL DEFAULT 0');
  // Competitive bookings count capacity per region (spec part 1 section 4).
  // Every box today is NA; nothing shows a region while only one exists.
  ensureColumn(db, 'servers', 'region', "TEXT NOT NULL DEFAULT 'na'");
  // Why a membership ended, where it matters: 'kicked' keeps that player
  // from rejoining through the team's join link (src/teams/teams.ts).
  ensureColumn(db, 'team_members', 'left_reason', 'TEXT');
  // Tournaments plan T1b. locked_at: when the event's entry list became
  // final (check-in closed, or the start with check-in off). An entry's
  // check-in, its drop, and how many players were added after registration
  // (the event's maxAdditions). drop_reason is one of src/events/entryRules.ts
  // DROP_REASONS.
  ensureColumn(db, 'events', 'locked_at', 'TEXT');
  ensureColumn(db, 'event_entries', 'checked_in_at', 'TEXT');
  ensureColumn(db, 'event_entries', 'checked_in_by', 'TEXT');
  ensureColumn(db, 'event_entries', 'dropped_at', 'TEXT');
  ensureColumn(db, 'event_entries', 'drop_reason', 'TEXT');
  ensureColumn(db, 'event_entries', 'additions', 'INTEGER NOT NULL DEFAULT 0');
  // Tournaments plan T2. A stage's entrants in its own seed order (set when
  // it starts), its brackets-manager data as one JSON value with a revision
  // that refuses a write built on an older copy, and when it started and
  // finished. live_at: when the event went live.
  ensureColumn(db, 'event_stages', 'entrants_json', 'TEXT');
  ensureColumn(db, 'event_stages', 'bracket_json', 'TEXT');
  ensureColumn(db, 'event_stages', 'bracket_rev', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'event_stages', 'started_at', 'TEXT');
  ensureColumn(db, 'event_stages', 'finished_at', 'TEXT');
  ensureColumn(db, 'events', 'live_at', 'TEXT');
  // Drafts plan D1: draft_json holds { signupsCloseAt, draftAt } (plus keys
  // later plans add); draft_teams and cut_at are the cut; offers_on is the
  // captaincy offer chain switch.
  ensureColumn(db, 'events', 'draft_json', 'TEXT');
  ensureColumn(db, 'events', 'draft_teams', 'INTEGER');
  ensureColumn(db, 'events', 'cut_at', 'TEXT');
  ensureColumn(db, 'events', 'offers_on', 'INTEGER NOT NULL DEFAULT 0');
  // Drafts plan D2a: a draft entry has no site team (team_id NULL); its
  // captain runs it (src/events/entries.ts entryManagers). NULL on team entries.
  ensureColumn(db, 'event_entries', 'captain_steamid', 'TEXT REFERENCES players(steamid)');
  // Drafts plan D2a Task 3: Make teams. draft_team is a pool player's team in
  // the working assignment, keyed by the captain's signup id (NULL for
  // captains and bench); team_mode is how staff chose to make the teams;
  // teams_made_at is stamped when the teams are published (entries.ts).
  ensureColumn(db, 'draft_signups', 'draft_team', 'INTEGER');
  ensureColumn(db, 'events', 'team_mode', "TEXT CHECK (team_mode IS NULL OR team_mode IN ('auto','live'))");
  ensureColumn(db, 'events', 'teams_made_at', 'TEXT');
  // Tournaments plan T3a: a stage's veto knobs (src/events/vetoConfig.ts).
  // Null on stages made before it; stageSettingsOf reads those from veto_type.
  ensureColumn(db, 'event_stages', 'veto_json', 'TEXT');
  // Tournaments plan T3a: the match room. room_higher is the higher seed's
  // side when the room opened (Ruling 5); room_seed the coin bits
  // (src/events/veto.ts coin); deadline the current phase's (ready, a veto
  // step, lineups) and null otherwise.
  ensureColumn(db, 'event_matches', 'room_opened_at', 'TEXT');
  ensureColumn(db, 'event_matches', 'room_higher', "TEXT CHECK (room_higher IN ('a','b'))");
  ensureColumn(db, 'event_matches', 'room_seed', 'INTEGER');
  ensureColumn(db, 'event_matches', 'ready_a_at', 'TEXT');
  ensureColumn(db, 'event_matches', 'ready_b_at', 'TEXT');
  ensureColumn(db, 'event_matches', 'deadline', 'TEXT');
  ensureColumn(db, 'event_matches', 'hold_reason', 'TEXT');
  // Tournaments plan T3b: the series. booked_at is when the engine made the
  // match's booking (the 10 minute "waiting for a server" alert counts from
  // it, server_alerted_at says it went out); the confirm window and a
  // dispute live on the match. A game's scores, the side that forfeited it
  // by !gg (forfeit_side, no scores needed then), the one chapter a
  // tiebreak replays and when it ended live on event_games. winner (an
  // entry id) is only a convenience for views, written with the scores by
  // room.ts recordGame from the same rule seriesRules.ts uses (forfeit,
  // else the higher score, else null); the series arithmetic never reads it.
  ensureColumn(db, 'event_matches', 'booked_at', 'TEXT');
  ensureColumn(db, 'event_matches', 'server_alerted_at', 'TEXT');
  ensureColumn(db, 'event_matches', 'confirm_a_at', 'TEXT');
  ensureColumn(db, 'event_matches', 'confirm_b_at', 'TEXT');
  ensureColumn(db, 'event_matches', 'dispute_side', "TEXT CHECK (dispute_side IN ('a','b'))");
  ensureColumn(db, 'event_matches', 'dispute_by', 'TEXT');
  ensureColumn(db, 'event_matches', 'dispute_reason', 'TEXT');
  ensureColumn(db, 'event_matches', 'disputed_at', 'TEXT');
  ensureColumn(db, 'event_games', 'score_a', 'INTEGER');
  ensureColumn(db, 'event_games', 'score_b', 'INTEGER');
  ensureColumn(db, 'event_games', 'forfeit_side', "TEXT CHECK (forfeit_side IN ('a','b'))");
  ensureColumn(db, 'event_games', 'winner', 'INTEGER REFERENCES event_entries(id)');
  ensureColumn(db, 'event_games', 'map', 'TEXT');
  ensureColumn(db, 'event_games', 'ended_at', 'TEXT');
  // Tournaments plan T3c: where a hold came from (releaseHold puts the match
  // back there) and the staff freeze mirrored from the box.
  ensureColumn(db, 'event_matches', 'hold_from', 'TEXT');
  ensureColumn(db, 'event_matches', 'admin_pause_at', 'TEXT');
  ensureColumn(db, 'event_matches', 'admin_pause_by', 'TEXT');
  // Tournaments plan T4: the per-round schedule of a stage (src/events/
  // validate.ts RoundSchedule rows, written by events.ts setRoundSchedule)
  // and where a match's scheduled_at came from: the round default, an
  // agreed proposal, or staff. The time columns themselves date from T2.
  ensureColumn(db, 'event_stages', 'schedule_json', 'TEXT');
  ensureColumn(db, 'event_matches', 'schedule_source', "TEXT CHECK (schedule_source IN ('default','agreed','staff'))");
  // Tournaments plan T5: why a game was forfeited (src/dumpParse.ts ForfeitWhy),
  // on the game's matches row and on its event_games row.
  ensureColumn(db, 'matches', 'forfeit_why', "TEXT CHECK (forfeit_why IN ('gg','disconnect','staff'))");
  ensureColumn(db, 'event_games', 'forfeit_why', "TEXT CHECK (forfeit_why IN ('gg','disconnect','staff'))");
  // Moderators: may work tickets and nothing else. Deliberately not read by
  // serverAdmins.ts, so the flag grants nothing on a game server.
  ensureColumn(db, 'players', 'is_mod', 'INTEGER NOT NULL DEFAULT 0');
  // Casters: may read the game server connect line of every live queue match
  // (the /cast page), to join as an in-game spectator. Nothing else, and not
  // staff: not read by serverAdmins.ts or hasStaffFlag.
  ensureColumn(db, 'players', 'is_caster', 'INTEGER NOT NULL DEFAULT 0');
  // The ticket a ban was issued from, so the ban list and the ticket point at
  // each other. Null for every ban issued from the Players tab.
  ensureColumn(db, 'bans', 'ticket_id', 'INTEGER');
  // 'alt_hold': placed by src/altHolds.ts when a Discord account arrives from
  // another Steam account. It blocks exactly like a ban (every check reads
  // the bans table) but stays off the public ban list until staff decide.
  ensureColumn(db, 'bans', 'kind', "TEXT NOT NULL DEFAULT 'ban'");
  // One row per alt hold: who was held, which account the Discord came from,
  // and how staff settled it. A 'cleared' pair is never held again.
  db.exec(`CREATE TABLE IF NOT EXISTS alt_holds (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    steamid       TEXT NOT NULL,
    other_steamid TEXT NOT NULL,
    discord_id    TEXT NOT NULL,
    discord_name  TEXT NOT NULL DEFAULT '',
    ban_id        INTEGER NOT NULL,
    created_at    TEXT NOT NULL,
    resolved_at   TEXT,
    resolved_by   TEXT,
    resolution    TEXT CHECK (resolution IN ('cleared', 'banned', 'merged'))
  )`);
  db.exec('CREATE INDEX IF NOT EXISTS idx_alt_holds_steamid ON alt_holds (steamid)');
  // Where a hold came from: a Discord account moving ('discord'), or a new
  // account's press fingerprint matching a known evader plus a second sign
  // ('fingerprint', src/fingerprintCheck.ts). A cleared pair is suppressed
  // per source: lifting a Discord hold says nothing about a fingerprint.
  ensureColumn(db, 'alt_holds', 'source', "TEXT NOT NULL DEFAULT 'discord' CHECK (source IN ('discord', 'fingerprint'))");
  ensureColumn(db, 'alt_holds', 'person_id', 'INTEGER');
  // "Somebody has looked at this file." What takes a player off the Needs a
  // look list, and what puts them back when something newer arrives.
  //
  // No foreign key on steamid, like the evidence tables: the evidence that
  // raises a file can sit under a merged alt's id, and a review of that file
  // must not be blocked by whether that id still has a player row. No CHECK
  // anywhere: this is a log, and a log has nothing to constrain.
  db.exec(`CREATE TABLE IF NOT EXISTS player_reviews (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    steamid     TEXT NOT NULL,
    reviewed_by TEXT NOT NULL,
    reviewed_at TEXT NOT NULL,
    note        TEXT NOT NULL DEFAULT ''
  )`);
  db.exec('CREATE INDEX IF NOT EXISTS player_reviews_steamid ON player_reviews (steamid, reviewed_at)');
  // Before tickets: ticket_reports.community_entry_id, added below, points at it.
  ensureCommunitySchema(db);
  ensureTicketSchema(db);
  // When a report was said in Discord: in its ticket's thread, or as a line
  // in the admin channel while no forum is set. NULL means "not yet", which
  // is what lets a report filed while the bot was down be announced when it
  // comes back. Every report older than the column is marked announced, or
  // the first start after this deploy would replay the whole history.
  const announcedIsNew = !(db.prepare('PRAGMA table_info(ticket_reports)').all() as { name: string }[])
    .some((c) => c.name === 'announced_at');
  ensureColumn(db, 'ticket_reports', 'announced_at', 'TEXT');
  // Whether this report must never reach the admin feed. Fixed by the
  // report's history, not by its ticket's current state: set the moment it
  // lands on, or its ticket becomes, a restricted or about-staff case, and
  // never cleared, so un-restricting a ticket later cannot open the gate on
  // what happened while it was restricted. See fileReport, setRestricted and
  // holdFeedAbout for where it is set.
  const feedHeldIsNew = !(db.prepare('PRAGMA table_info(ticket_reports)').all() as { name: string }[])
    .some((c) => c.name === 'feed_held');
  ensureColumn(db, 'ticket_reports', 'feed_held', 'INTEGER NOT NULL DEFAULT 0');
  // When this person was sent the DM saying they are on a restricted
  // ticket's access list. Charged before the send, so a refused DM is never
  // retried.
  ensureColumn(db, 'ticket_access', 'notified_at', 'TEXT');
  // After every ticket ensureColumn, so the rebuild copies announced_at and
  // feed_held rather than dropping them. Before the legacy migration, which
  // inserts into the rebuilt tables.
  widenTicketIdentity(db);
  migrateLegacyReports(db);
  // After the migration, so reports it has just created are covered too.
  if (announcedIsNew) db.exec('UPDATE ticket_reports SET announced_at = created_at WHERE announced_at IS NULL');
  // One-time backfill: every report already sitting on a restricted ticket
  // was always meant to be held, whether or not it predates this column.
  if (feedHeldIsNew) db.exec('UPDATE ticket_reports SET feed_held = 1 WHERE ticket_id IN (SELECT id FROM tickets WHERE restricted = 1)');
  // The shared HUD or crosshair a report is about, when it is about one.
  // After widenTicketIdentity and migrateLegacyReports on purpose: that
  // rebuild copies a fixed column list (identityMigration.ts REPORTS_OLD) and
  // refuses a column it does not know, so adding this before it would make
  // the first open of an old database throw. No foreign key: ALTER TABLE
  // cannot add one, and a purged entry keeps its row anyway.
  ensureColumn(db, 'ticket_reports', 'community_entry_id', 'INTEGER');
  // Where a report came from. Only the in-game /mod path sets it (src/modCalls.ts);
  // null means one of the older surfaces, which never recorded it.
  ensureColumn(db, 'ticket_reports', 'source', 'TEXT');
  // Who is on the game server right now, one row per rostered player, written
  // from PLAYER connect, LEAVE and RETURN and from the plugin's own answer to
  // an admin clock action (src/presence.ts). `since` is when the current state
  // began. `remaining_s` is the reconnect allowance as of `remaining_at`,
  // which is a different instant after a hold, a release or an add, so the two
  // cannot share a column. `low_alert_at` is what makes the admin feed warning
  // once per drop, and what stops a restart from posting it again.
  // No CHECK on state, and steamid is deliberately not a foreign key: the
  // roster check happens at write time, against match_players.
  db.exec(`CREATE TABLE IF NOT EXISTS match_presence (
    match_id INTEGER NOT NULL REFERENCES matches(id),
    steamid TEXT NOT NULL,
    state TEXT NOT NULL,
    since TEXT NOT NULL,
    remaining_s INTEGER,
    remaining_at TEXT,
    held INTEGER NOT NULL DEFAULT 0,
    hold_until TEXT,
    low_alert_at TEXT,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (match_id, steamid)
  )`);
  // Whether this match's server understands sm_pug_leave (pug-match 0.3.4).
  // NULL until something has asked: the setup path learns it for free from the
  // reply to the hold ceiling cvar, and an action learns it from its own answer.
  ensureColumn(db, 'matches', 'leave_control', 'INTEGER');

  // Balance analytics, piece 1: which config each round ran on.
  // docs/superpowers/specs/2026-09-23-balance-analytics-design.md
  db.exec(`
    CREATE TABLE IF NOT EXISTS balance_patches (
      id            INTEGER PRIMARY KEY,
      fingerprint   TEXT UNIQUE,
      name          TEXT,
      notes         TEXT NOT NULL DEFAULT '',
      source        TEXT NOT NULL CHECK (source IN ('announced','detected','historical')),
      inputs_json   TEXT,
      first_seen_at TEXT NOT NULL,
      reviewed      INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS balance_patch_servers (
      patch_id      INTEGER NOT NULL REFERENCES balance_patches(id),
      server_id     INTEGER NOT NULL,
      first_seen_at TEXT NOT NULL,
      last_seen_at  TEXT NOT NULL,
      PRIMARY KEY (patch_id, server_id)
    );
    CREATE TABLE IF NOT EXISTS balance_server_state (
      server_id      INTEGER PRIMARY KEY,
      patch_id       INTEGER NOT NULL REFERENCES balance_patches(id),
      inventory_json TEXT NOT NULL,
      since          TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS match_round_stats (
      match_id  INTEGER NOT NULL REFERENCES matches(id),
      ordinal   INTEGER NOT NULL,
      half      INTEGER NOT NULL,
      player_id TEXT    NOT NULL,
      stat      TEXT    NOT NULL,
      value     INTEGER NOT NULL,
      PRIMARY KEY (match_id, ordinal, half, player_id, stat)
    );
    CREATE TABLE IF NOT EXISTS match_round_marks (
      match_id INTEGER NOT NULL REFERENCES matches(id),
      ordinal  INTEGER NOT NULL,
      half     INTEGER NOT NULL,
      kind     TEXT    NOT NULL,
      t_ms     INTEGER NOT NULL,
      PRIMARY KEY (match_id, ordinal, half, kind, t_ms)
    );
  `);

  // Balance analytics piece 4: knob rollouts written to every server.
  // docs/superpowers/specs/2026-09-24-balance-control-panel-design.md
  db.exec(`
    CREATE TABLE IF NOT EXISTS balance_rollouts (
      id            INTEGER PRIMARY KEY,
      patch_id      INTEGER NOT NULL REFERENCES balance_patches(id),
      values_json   TEXT NOT NULL,
      content       TEXT NOT NULL,
      created_by    TEXT NOT NULL,
      created_at    TEXT NOT NULL,
      superseded_at TEXT
    );
    CREATE TABLE IF NOT EXISTS balance_rollout_servers (
      rollout_id    INTEGER NOT NULL REFERENCES balance_rollouts(id),
      server_id     INTEGER NOT NULL,
      state         TEXT NOT NULL CHECK (state IN ('pending','written','confirmed','failed')),
      last_error    TEXT,
      written_at    TEXT,
      confirmed_at  TEXT,
      seen_patch_id INTEGER,
      seen_at       TEXT,
      PRIMARY KEY (rollout_id, server_id)
    );
  `);

  ensureColumn(db, 'match_rounds', 'patch_id', 'INTEGER REFERENCES balance_patches(id)');
  // Every admin patch query filters or counts by patch_id, so it needs an index.
  db.exec('CREATE INDEX IF NOT EXISTS match_rounds_patch ON match_rounds(patch_id)');
  // Balance public page (piece 5): NULL = not shown on /balance.
  ensureColumn(db, 'balance_patches', 'published_at', 'TEXT');
  // Patch triage: docs/superpowers/specs/2026-09-24-balance-catalogue-and-triage-design.md
  ensureColumn(db, 'balance_patches', 'triage', "TEXT CHECK (triage IN ('pending','balance','folded'))");
  ensureColumn(db, 'balance_patches', 'folded_into', 'INTEGER REFERENCES balance_patches(id)');
  // A folded patch's published_at from before the fold (a fold unpublishes),
  // so an unfold can put it back on the public page. See balanceFold.ts.
  ensureColumn(db, 'balance_patches', 'published_before_fold', 'TEXT');
  // Which watch list the box's plugin read at its last sighting: 'file' (the
  // site's pug_balance_watch.txt) or 'builtin'; NULL before pug-match 0.3.14.
  ensureColumn(db, 'balance_server_state', 'watch', 'TEXT');
  // The patch the first reporting server was on before this one: the default
  // fold target and the base of the triage card's diff.
  ensureColumn(db, 'balance_patches', 'came_from_patch_id', 'INTEGER REFERENCES balance_patches(id)');
  // The patch whose fingerprint a round reported; patch_id is the effective
  // patch after folds.
  ensureColumn(db, 'match_rounds', 'sighted_patch_id', 'INTEGER REFERENCES balance_patches(id)');
  db.exec('CREATE INDEX IF NOT EXISTS match_rounds_sighted_patch ON match_rounds(sighted_patch_id)');
  db.exec(`CREATE TABLE IF NOT EXISTS balance_ignored_plugins (
    file     TEXT PRIMARY KEY,
    reason   TEXT NOT NULL DEFAULT '',
    added_by TEXT NOT NULL,
    added_at TEXT NOT NULL
  )`);
  for (const sql of TRIAGE_BACKFILL_SQL) db.prepare(sql).run();

  // Fleet view: the latest reading of each game server's managed files.
  // docs/superpowers/specs/2026-09-24-fleet-view-design.md
  db.exec(`
    CREATE TABLE IF NOT EXISTS fleet_readings (
      server_id  INTEGER PRIMARY KEY,
      read_at    TEXT,
      attempt_at TEXT NOT NULL,
      error      TEXT
    );
    CREATE TABLE IF NOT EXISTS fleet_files (
      server_id INTEGER NOT NULL,
      path      TEXT NOT NULL,
      size      INTEGER NOT NULL,
      sha256    TEXT,
      PRIMARY KEY (server_id, path)
    );
  `);

  // Releases (sub-project 2b): commits of the deploy repo sent to the boxes.
  // docs/superpowers/specs/2026-09-24-release-deploy-design.md
  db.exec(`
    CREATE TABLE IF NOT EXISTS releases (
      id               INTEGER PRIMARY KEY,
      kind             TEXT NOT NULL CHECK (kind IN ('deploy','undo')),
      undo_of          INTEGER REFERENCES releases(id),
      sources_json     TEXT NOT NULL,
      state            TEXT NOT NULL CHECK (state IN ('staged','invalid','deploying','canary_wait','done','halted')),
      invalid_json     TEXT,
      canary_server_id INTEGER,
      balance_decision TEXT CHECK (balance_decision IN ('balance','not_balance','later')),
      balance_name     TEXT,
      balance_notes    TEXT,
      created_by       TEXT NOT NULL,
      created_at       TEXT NOT NULL,
      deployed_by      TEXT,
      deployed_at      TEXT,
      backups_expired  INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS release_boxes (
      release_id   INTEGER NOT NULL REFERENCES releases(id),
      server_id    INTEGER NOT NULL,
      state        TEXT NOT NULL,
      error        TEXT,
      plan_json    TEXT,
      shipped_json TEXT NOT NULL,
      updated_at   TEXT NOT NULL,
      PRIMARY KEY (release_id, server_id)
    );
  `);
  ensureColumn(db, 'balance_patches', 'release_id', 'INTEGER REFERENCES releases(id)');
  ensureColumn(db, 'match_rounds', 'variant', 'TEXT');
  ensureColumn(db, 'match_rounds', 'skill_detect', 'INTEGER');
  // Where the half went live in its map's SourceTV demo, and the tickrate
  // that converts the round's t_ms to demo ticks (see DemoSync in logParse).
  ensureColumn(db, 'match_rounds', 'demo_tick', 'INTEGER');
  ensureColumn(db, 'match_rounds', 'demo_hz', 'INTEGER');
  // The half's pauses as JSON [{tMs, ticks}] (DemoShift in logParse), NULL
  // for none: the demo keeps recording through a pause that t_ms does not see.
  ensureColumn(db, 'match_rounds', 'demo_shifts', 'TEXT');
  ensureColumn(db, 'matches', 'origin', "TEXT CHECK (origin IN ('queue','in_game'))");
  db.prepare(ORIGIN_BACKFILL_SQL).run();
  // When staff were pinged about this ready-up running long (src/slowReadyup.ts).
  ensureColumn(db, 'match_readyups', 'staff_pinged_at', 'TEXT');

  // Balance analytics piece 2: per-round metrics, one row per metric per phase.
  // docs/superpowers/specs/2026-09-23-balance-analytics-design.md
  db.exec(`
    CREATE TABLE IF NOT EXISTS round_metrics (
      match_id INTEGER NOT NULL REFERENCES matches(id),
      ordinal  INTEGER NOT NULL,
      half     INTEGER NOT NULL,
      metric   TEXT    NOT NULL,
      phase    TEXT    NOT NULL CHECK (phase IN ('all','tank','witch','event','normal')),
      num      REAL    NOT NULL,
      den      REAL    NOT NULL,
      PRIMARY KEY (match_id, ordinal, half, metric, phase)
    );
    CREATE INDEX IF NOT EXISTS round_metrics_metric ON round_metrics(metric, phase);
    CREATE TABLE IF NOT EXISTS round_metric_context (
      match_id    INTEGER NOT NULL REFERENCES matches(id),
      ordinal     INTEGER NOT NULL,
      half        INTEGER NOT NULL,
      map         TEXT,
      origin      TEXT,
      server_id   INTEGER,
      patch_id    INTEGER,
      surv_mu     REAL,
      inf_mu      REAL,
      has_replay  INTEGER NOT NULL,
      has_stats   INTEGER NOT NULL,
      engine      TEXT    NOT NULL,
      computed_at TEXT    NOT NULL,
      PRIMARY KEY (match_id, ordinal, half)
    );
  `);
  // A round already seen with a replay row does not need to be re-flagged as
  // "replay arrived" every tick just because decoding it keeps failing.
  ensureColumn(db, 'round_metric_context', 'replay_seen', 'INTEGER NOT NULL DEFAULT 0');

  // Every SourceTV spectator on record, for admins. The raw address is never
  // stored here either: ip_hash is the same salted HMAC as player_networks,
  // so a spectator's connection can be matched against the accounts that
  // played from it without ever holding the address itself.
  // See src/sourcetvSessions.ts.
  db.exec(`
    CREATE TABLE IF NOT EXISTS sourcetv_sessions (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      server_id    INTEGER NOT NULL,
      match_id     INTEGER REFERENCES matches(id),
      slot         INTEGER NOT NULL,
      name         TEXT NOT NULL,
      ip_hash      TEXT NOT NULL,
      country      TEXT,
      joined_at    TEXT NOT NULL DEFAULT (datetime('now')),
      left_at      TEXT,
      leave_reason TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_stv_match ON sourcetv_sessions(match_id);
    CREATE INDEX IF NOT EXISTS idx_stv_open ON sourcetv_sessions(server_id, slot) WHERE left_at IS NULL;
  `);
  // Set on the one session row that actually published the "shared
  // connection" admin alert for its match_id + ip_hash. A session existing
  // is not enough to dedup on: player_networks gains rows for the whole life
  // of a match, so an earlier session on the same connection may have found
  // nobody rostered yet and posted nothing. See src/sourcetvSessions.ts.
  ensureColumn(db, 'sourcetv_sessions', 'alerted_at', 'TEXT');
  // Who marked an in-game call handled, as a player: the site's Mark handled
  // has a player and maybe no Discord, and the Discord button's presser is a
  // linked player. Rows handled before this column existed keep only
  // handled_by_discord_id, which the card and the site still fall back to.
  ensureColumn(db, 'mod_calls', 'handled_by_steamid', 'TEXT');
  // The channel a call's card was posted in. Cards are edited later (folds,
  // Mark handled), and since the mod channel split the setting can point
  // somewhere else by then. Cards posted before this column were all in the
  // admin channel, so that is what they get.
  const modCallChannelIsNew = !(db.prepare('PRAGMA table_info(mod_calls)').all() as { name: string }[])
    .some((c) => c.name === 'discord_channel_id');
  ensureColumn(db, 'mod_calls', 'discord_channel_id', 'TEXT');
  if (modCallChannelIsNew) {
    db.exec(`UPDATE mod_calls SET discord_channel_id = (SELECT value FROM settings WHERE key = 'discord_admin_channel_id')
             WHERE discord_message_id IS NOT NULL`);
  }
  // start/stop of the SourceTV relay itself, so a run of dropped sessions can
  // be told apart from the relay simply not running.
  db.exec(`
    CREATE TABLE IF NOT EXISTS sourcetv_server_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT, server_id INTEGER NOT NULL,
      event TEXT NOT NULL CHECK (event IN ('start','stop')), at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);
  // Replay drills: one moment of a finished match, frozen as the JSON spec a
  // practice server fetches by `code` (l4d/practice/DESIGN.md). The spec is
  // stored whole rather than rebuilt per fetch, so a drill a player shared
  // keeps meaning the same thing even if the builder later changes, and the
  // fetch route never has to touch a replay file. match_id and created_by are
  // NULL only for drills made by hand with scripts/make-drill.ts. t_ms is the
  // moment asked for, rounded to 100 ms, which is what makes the same moment
  // asked twice come back as the same code. See src/practiceDrills.ts.
  db.exec(`
    CREATE TABLE IF NOT EXISTS practice_drills (
      code            TEXT PRIMARY KEY,
      spec_json       TEXT NOT NULL,
      created_by      TEXT REFERENCES players(steamid),
      created_at      TEXT NOT NULL DEFAULT (datetime('now')),
      match_id        INTEGER REFERENCES matches(id),
      ordinal         INTEGER NOT NULL,
      half            INTEGER NOT NULL,
      t_ms            INTEGER NOT NULL,
      fetch_count     INTEGER NOT NULL DEFAULT 0,
      last_fetched_at TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS practice_drills_moment
      ON practice_drills (match_id, ordinal, half, t_ms) WHERE match_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS practice_drills_creator ON practice_drills (created_by, created_at);
  `);
  // Practice server leases (src/practiceLeases.ts). A lease holds one pool
  // server for practice: a public Practice Park or a private drill server.
  // Deliberately a table of its own and NOT a servers.status value: status
  // has a CHECK constraint SQLite can only change by rebuilding the table,
  // and reconcileServers frees every reserved/live row with no live match at
  // boot, which would run sm_pug_abort and exec secrets.cfg into the middle
  // of a practice session. A leased box stays 'idle' in servers and is kept
  // from the matchmaker by claimIdle reading this table instead.
  //
  // Open means ended_at IS NULL. A lease that is being wound down has
  // end_reason set and ended_at still NULL: it keeps holding its box until
  // the restart that clears the practice config has finished, so a web
  // restart in that window resumes the wind-down rather than stranding the
  // box offline (see pug-offline-strand-on-web-restart). ready_at is when
  // setup finished; humans and map are the last `status` reading, for the
  // public park list; warned_at is when a PUG asked for the box back.
  // password is per lease, random, and never derived from anything public.
  db.exec(CURRENT_DDL.practice_leases);
  db.exec(PRACTICE_LEASE_INDEXES.join(';\n'));
  // Which step of its setup a lease is on, for the page's status line:
  // 'resetting' (srcds restarting for a clean slate), 'loading' (the
  // practice cfg and the password lines), NULL once ready or before setup.
  ensureColumn(db, 'practice_leases', 'setup_phase', 'TEXT');
  // 'hunter' joined 'park' and 'drill' on 2026-09-28 (Hunter Training). CREATE
  // TABLE IF NOT EXISTS leaves an older table's CHECK as it was, so a table
  // without it is rebuilt once. Nothing references practice_leases.
  widenCheck(db, 'practice_leases', "'hunter'", PRACTICE_LEASE_INDEXES);
  // Practice-only campaigns (Hunter Training) install everywhere and are
  // downloadable, but are never offered for the PUG map pool.
  ensureColumn(db, 'custom_campaigns', 'practice_only', 'INTEGER NOT NULL DEFAULT 0');
  // Converted L4D2 campaigns (l4d2to1) leave out every file our L4D2 pack
  // already has, so the campaigns page tells players to get the pack too.
  ensureColumn(db, 'custom_campaigns', 'needs_l4d2_pack', 'INTEGER NOT NULL DEFAULT 0');
  // Minutes staff added to this match's no-show deadline from the live board
  // (src/noShow.ts). Per match: it moves the whole rule, not one player's.
  ensureColumn(db, 'matches', 'noshow_extra_minutes', 'INTEGER NOT NULL DEFAULT 0');
  // Why a match was aborted, as one of src/matchAborts.ts's causes. NULL for
  // an abort from before the column, and for a voided match.
  ensureColumn(db, 'matches', 'abort_cause', 'TEXT');
  // When staff were told this live match's server went quiet (src/serverLost.ts).
  // Cleared when heartbeats come back, so a second loss is told again.
  ensureColumn(db, 'matches', 'server_lost_alerted_at', 'TEXT');
  // Competitive platform. Every row that exists today, and every row the queue
  // or an in-game !load creates, is a public PUG; only later code creates
  // other kinds. See src/matchKinds.ts and src/matchVisibility.ts.
  ensureColumn(db, 'matches', 'kind', `TEXT NOT NULL DEFAULT 'pug' ${MATCH_KIND_CHECK}`);
  // 'unranked' (the always-on Unranked queue, 2026-12-08) joined the kinds.
  // Unlike widenCheck, this rebuilds from the stored SQL: matches gained 28
  // columns by ensureColumn and is referenced by most tables. Ids, the
  // sequence and the indexes are kept. A no-op once widened.
  rebuildWithCheck(db, 'matches', MATCH_KIND_CHECK_V1, MATCH_KIND_CHECK);
  // Which queue a ready-check fail or no-show came from: the newest offense's
  // queue picks the timeout ladder (src/penalties.ts). Every older row is ranked.
  ensureColumn(db, 'penalties', 'queue', "TEXT NOT NULL DEFAULT 'ranked' CHECK (queue IN ('ranked','unranked'))");
  ensureColumn(db, 'matches', 'visibility', "TEXT NOT NULL DEFAULT 'public' CHECK (visibility IN ('public','participants','staff'))");
  // The rules and game config a match was played under, copied at creation.
  // NULL means a PUG created before rulesets existed: today's PUG rules.
  ensureColumn(db, 'matches', 'rules_json', 'TEXT');
  ensureColumn(db, 'matches', 'game_config', 'TEXT');
  // Booked games (plan 4b): the booking a scrim match was played under, and
  // which booking side is the match's team a (decided at adoption).
  ensureColumn(db, 'matches', 'booking_id', 'INTEGER REFERENCES bookings(id)');
  ensureColumn(db, 'matches', 'booking_side_a', "TEXT CHECK (booking_side_a IN ('a','b'))");
  db.exec('CREATE INDEX IF NOT EXISTS matches_booking ON matches (booking_id) WHERE booking_id IS NOT NULL');
  // Where a booking is in its playlist, and the campaign it moves to next
  // (and when), set when a game ends or a captain picks one.
  ensureColumn(db, 'bookings', 'playlist_pos', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'bookings', 'next_campaign', 'TEXT');
  ensureColumn(db, 'bookings', 'next_at', 'TEXT');
  // Scrim board plan 2: an excuse for the side's mark on this booking (a late
  // cancel, or for staff a no-show too). Excused marks never count.
  ensureColumn(db, 'booking_sides', 'excused_at', 'TEXT');
  ensureColumn(db, 'booking_sides', 'excused_by', 'TEXT');
  ensureColumn(db, 'booking_sides', 'excuse_note', 'TEXT');
  // Crash recovery (plan 5). recovering_at: a recovery is running (same box
  // after an srcds restart, or a move). lost_since / a2s_seen_at /
  // up_alerted_at: the current outage, cleared once rcon answers again.
  // waiting_since: the box was given up and the booking waits for another.
  ensureColumn(db, 'bookings', 'recovering_at', 'TEXT');
  ensureColumn(db, 'bookings', 'recover_reason', "TEXT CHECK (recover_reason IN ('restart','gone'))");
  ensureColumn(db, 'bookings', 'lost_since', 'TEXT');
  ensureColumn(db, 'bookings', 'a2s_seen_at', 'TEXT');
  ensureColumn(db, 'bookings', 'up_alerted_at', 'TEXT');
  ensureColumn(db, 'bookings', 'recoveries', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'bookings', 'waiting_since', 'TEXT');
  // The ordinal of the map a restored booking game was replayed from: its
  // player stats cover only that map on (plan 5 ruling 2). Null: never restored.
  ensureColumn(db, 'matches', 'restored_at_map', 'INTEGER');
  // A box a booking judged gone (plan 5 ruling 4): offline until it answers
  // rcon twice in a row, then the runner puts it back to idle by itself.
  ensureColumn(db, 'servers', 'gone_since', 'TEXT');
  // A box that is gone for good (Chicago, 2026-10-10: the NFO plan ended). The
  // row stays because past matches point at it; retired takes it off every
  // admin list and pick order and keeps it disabled. See retireServer.
  ensureColumn(db, 'servers', 'retired', 'INTEGER NOT NULL DEFAULT 0');
  // A box for private in-house playtests (docs/test-realm.md). Nothing it
  // sends is taken in, nothing claims it, and only admins see it. See
  // src/testRealm.ts.
  ensureColumn(db, 'servers', 'test_realm', 'INTEGER NOT NULL DEFAULT 0');
  // The standing join password (sv_password when nothing has set its own)
  // the site holds for the box, or null. Admin only. See src/serverPasswords.ts.
  ensureColumn(db, 'servers', 'idle_password', 'TEXT');
  // Bookings by campaign: a booking is games_allowed campaigns, and ends_at
  // only holds the estimated slot. close_at is the "gg" grace deadline once
  // the last allowed campaign has finished, null when none is running. A
  // booking made before this had its playlist as its contract, so it gets
  // the playlist's length, once: every booking written since sets its count,
  // which is never 0 (a playlist has at least one campaign).
  ensureColumn(db, 'bookings', 'games_allowed', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'bookings', 'close_at', 'TEXT');
  // Tournaments plan T3b: a tiebreak game is one chapter, so the runner is
  // told which map to load rather than the campaign's first (loadNext);
  // present_now is who was on the box at the last minute watch, per side.
  ensureColumn(db, 'bookings', 'next_map', 'TEXT');
  ensureColumn(db, 'booking_sides', 'present_now', 'INTEGER NOT NULL DEFAULT 0');
  // Drafts plan D2a: a tournament side for a draft entry (no site team) books
  // with the entry's name, snapshotted here; NULL on every other side, which
  // sideName names from its team or captain as before.
  ensureColumn(db, 'booking_sides', 'name', 'TEXT');
  // Drafts plan D2a review: the draft entry's tag and logo, snapshotted with
  // the name so the cast overlay shows them; NULL on a team side (it reads
  // its team) and when the entry has none.
  ensureColumn(db, 'booking_sides', 'tag', 'TEXT');
  ensureColumn(db, 'booking_sides', 'logo_key', 'TEXT');
  // Scrims in game (2026-10-11): when this side's manager pressed Start now; null when not pressed.
  ensureColumn(db, 'booking_sides', 'start_now_at', 'TEXT');
  db.prepare('UPDATE bookings SET games_allowed = json_array_length(playlist_json) WHERE games_allowed = 0').run();
  // Rulesets editor: the ruleset a copy was made from (null for the three
  // templates and for rows from before the editor), and the ruleset a booking
  // was made under, so the desk can count open bookings that use one. A
  // booking made before this column has null and is not counted.
  ensureColumn(db, 'rulesets', 'based_on', 'INTEGER REFERENCES rulesets(id)');
  ensureColumn(db, 'bookings', 'ruleset_id', 'INTEGER REFERENCES rulesets(id)');
  // A box relocate took for a booking (reholdBox) that has not had its forced
  // restart yet; persisted so a web restart in between cannot skip it (2026-10-11).
  ensureColumn(db, 'bookings', 'fresh_box', 'INTEGER NOT NULL DEFAULT 0');
  // !gg: the pug team that forfeited ('a' or 'b'), null for a match played
  // out. Rated like any other result; the column only drives the FF tag.
  ensureColumn(db, 'matches', 'forfeit_team', 'TEXT');
  // Health-run scoring real mode (docs/superpowers/specs/2026-12-03-health-run-
  // scoring-real-mode-design.md). scoring_rule: the rule the match was created
  // to be scored by, fixed before it goes live ('std' stock, 'hr2'
  // health-run). scoring_seen: what the server reported on MATCH_END / the
  // dump's END line (std, hr2 or mixed), null when it said nothing (an older
  // pug-match). Stats on the stock scale gate on stockScored()
  // (src/matchKinds.ts), never on scoring_seen alone.
  ensureColumn(db, 'matches', 'scoring_rule', "TEXT NOT NULL DEFAULT 'std'");
  ensureColumn(db, 'matches', 'scoring_seen', 'TEXT');
  // Health-run scoring, staff pick (setting 'selected', owner 2026-12-03).
  // hr_pick: 1 when a staff member picked this queue PUG to be scored with
  // health-run scoring; hr_pick_by / hr_pick_at: who changed it last and when
  // (every change is also in admin_actions as health_run_pick).
  // score_mode_sent_at: when the orchestrator decided the rule and sent
  // l4d_score_mode to the box. Set once; from then on the pick is locked.
  ensureColumn(db, 'matches', 'hr_pick', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'matches', 'hr_pick_by', 'TEXT');
  ensureColumn(db, 'matches', 'hr_pick_at', 'TEXT');
  ensureColumn(db, 'matches', 'score_mode_sent_at', 'TEXT');
  // Where hr_pick came from: 'staff' (picked on the match or its lobby by a
  // staff member) or 'next' (the one-shot "Next PUG is health-run", set at
  // hr_next_at). A 'next' pick on a match aborted before its mode was sent
  // goes back to the one-shot (src/healthRunPicks.ts), and is then marked
  // 'next_restored' so it is never given back twice.
  ensureColumn(db, 'matches', 'hr_pick_source', 'TEXT');
  ensureColumn(db, 'matches', 'hr_next_at', 'TEXT');
  // Saferoom Nights: a match played on a Saferoom game's box (kind 'scrim',
  // unrated) names its night and game. NULL on every other match.
  ensureColumn(db, 'matches', 'saferoom_night_id', 'INTEGER');
  ensureColumn(db, 'matches', 'saferoom_game_id', 'INTEGER');
  // Saferoom Nights: stamped when the runner starts ending a game (before the
  // abort), so a go-live during the teardown is not adopted as a new match.
  ensureColumn(db, 'saferoom_games', 'ending_at', 'TEXT');
  // Saferoom Nights: when the runner first saw a human on the game's box. The
  // empty timer runs only after that, so a game nobody has joined yet stays
  // held until staff end it or close the night.
  ensureColumn(db, 'saferoom_games', 'seen_human_at', 'TEXT');
  // The rule sent before the campaign loads. Existing Saferoom games ran stock.
  ensureColumn(db, 'saferoom_games', 'scoring_rule', "TEXT NOT NULL DEFAULT 'std'");
  // Scrim reviews (owner, 2026-10-11): an optional note for staff only, at
  // most 300 characters (src/scrims/reviews.ts REVIEW_NOTE_MAX). Never shown
  // to the reviewed side; '' when none.
  ensureColumn(db, 'scrim_reviews', 'note', "TEXT NOT NULL DEFAULT ''");
  db.prepare(
    "INSERT OR IGNORE INTO game_configs (key, label, cfg) VALUES ('standard', 'Standard (Roto-AZ Riverside 4v4)', 'pug_match')",
  ).run();
  // Our balance is named Roto-AZ Riverside since 2026-11-07 (Harry's request);
  // rename the seeded label unless an admin has already changed it.
  db.prepare(
    "UPDATE game_configs SET label = 'Standard (Roto-AZ Riverside 4v4)' WHERE key = 'standard' AND label = 'Standard (Rotoblin PUG 4v4)'",
  ).run();
  // PUG, Standard Cup and Casual Scrim: see src/rulesets.ts for what each sets.
  seedRulesetTemplates(db);
  // !gg: one row per step of a forfeit vote (start, agree, pass, fail,
  // dropped, refused), from the plugin's GG lines. A record for staff and the
  // profile's attempt count; the forfeit itself is matches.forfeit_team.
  db.exec(`
    CREATE TABLE IF NOT EXISTS match_gg_votes (
      id        INTEGER PRIMARY KEY AUTOINCREMENT,
      match_id  INTEGER NOT NULL REFERENCES matches(id),
      event     TEXT    NOT NULL,
      team      TEXT    NOT NULL CHECK (team IN ('a','b')),
      player_id TEXT,
      reason    TEXT,
      gap       INTEGER,
      best      INTEGER,
      yes       INTEGER NOT NULL DEFAULT 0,
      need      INTEGER NOT NULL DEFAULT 0,
      at        TEXT    NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS match_gg_votes_match ON match_gg_votes (match_id);
    CREATE INDEX IF NOT EXISTS match_gg_votes_player ON match_gg_votes (player_id, event);
  `);
  // One row per rostered player per aborted match: the notice on their Play
  // page, whether they were at fault, and whether they went back in the queue.
  db.exec(`
    CREATE TABLE IF NOT EXISTS match_abort_notices (
      match_id INTEGER NOT NULL REFERENCES matches(id),
      player_id TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('innocent', 'culprit', 'file_check')),
      requeued INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      dismissed_at TEXT,
      PRIMARY KEY (match_id, player_id)
    );
    CREATE INDEX IF NOT EXISTS match_abort_notices_player ON match_abort_notices(player_id, created_at);
  `);
  // Name history (src/playerNames.ts). players.name is overwritten from Steam
  // at every login, so staff lost track of who "v" used to be.
  //
  // player_name_uses is a ledger, one row per name per match, and every count
  // is derived from it rather than kept as a counter: a UDP line delivered
  // twice, a backfill run twice or two merged accounts in one match all
  // collapse on the primary key instead of counting twice. match_key is
  // 'm:<match id>' for a match this site ran and 'log:...' for one the
  // backfill found in old server logs, which never had an id. name_key is
  // the normalised form (case, spacing, "(S)", clan tags); name is the
  // display form as it was typed.
  //
  // match_name_sightings holds in-game names seen during a live match until
  // the match completes, so an aborted match never counts. player_ingame_last
  // is every player's latest in-game name from anywhere, for the player who
  // connected before the match went live and never renamed during it.
  // player_name_digest is the staff rename digest's queue.
  //
  // No foreign keys, deliberately: the backfill writes names for SteamIDs the
  // site may never have seen, and the merge moves these by hand.
  db.exec(`
    CREATE TABLE IF NOT EXISTS player_name_uses (
      steamid   TEXT NOT NULL,
      name_key  TEXT NOT NULL,
      source    TEXT NOT NULL CHECK (source IN ('steam','ingame')),
      match_key TEXT NOT NULL,
      name      TEXT NOT NULL,
      seen_at   TEXT NOT NULL,
      PRIMARY KEY (steamid, name_key, source, match_key)
    );
    CREATE TABLE IF NOT EXISTS match_name_sightings (
      match_id INTEGER NOT NULL,
      steamid  TEXT NOT NULL,
      name     TEXT NOT NULL,
      seen_at  TEXT NOT NULL,
      PRIMARY KEY (match_id, steamid, name)
    );
    CREATE TABLE IF NOT EXISTS player_ingame_last (
      steamid TEXT PRIMARY KEY,
      name    TEXT NOT NULL,
      seen_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS player_name_digest (
      id        INTEGER PRIMARY KEY AUTOINCREMENT,
      steamid   TEXT NOT NULL,
      name_key  TEXT NOT NULL,
      name      TEXT NOT NULL,
      match_key TEXT NOT NULL,
      queued_at TEXT NOT NULL,
      posted_at TEXT
    );
    CREATE INDEX IF NOT EXISTS player_name_digest_pending ON player_name_digest (posted_at);
  `);

  // One row per stretch a player spent in the queue (src/queue.ts), written as
  // it ends. Nothing reads it back into the matchmaker: it exists so the site
  // can say how long a wait really is (src/queueActivity.ts). Epoch ms, since
  // waits are measured in seconds and compared, never displayed raw. Old rows
  // are pruned by the same module.
  db.exec(`
    CREATE TABLE IF NOT EXISTS queue_stints (
      id        INTEGER PRIMARY KEY AUTOINCREMENT,
      player_id TEXT NOT NULL,
      joined_at INTEGER NOT NULL,
      ended_at  INTEGER NOT NULL,
      outcome   TEXT NOT NULL CHECK (outcome IN ('popped','left')),
      requeued  INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS queue_stints_ended ON queue_stints (ended_at);
  `);

  // Caster studio (docs/superpowers/plans/2026-10-02-caster-studio.md): one
  // producer state per caster. key_gen is the overlay key generation: bumping
  // it kills every overlay URL the caster has handed to OBS (src/cast/key.ts).
  // rev counts saves, so overlays can tell a new scene from the same one.
  db.exec(`
    CREATE TABLE IF NOT EXISTS cast_studios (
      caster_steamid TEXT PRIMARY KEY REFERENCES players(steamid),
      state_json     TEXT NOT NULL DEFAULT '{}',
      key_gen        INTEGER NOT NULL DEFAULT 1,
      rev            INTEGER NOT NULL DEFAULT 0,
      updated_at     TEXT NOT NULL
    );
  `);

  // Each rostered player's average ping for one round on one match server,
  // from pug-match's PING line (src/serverPick.ts). host, not server_id, is
  // what a ping measures: two srcds on one box share a route, so lookups go
  // by host and a sample on one counts for its neighbour. Keyed like
  // match_round_stats so a duplicated datagram upserts instead of adding.
  db.exec(`
    CREATE TABLE IF NOT EXISTS player_pings (
      match_id  INTEGER NOT NULL REFERENCES matches(id),
      ordinal   INTEGER NOT NULL,
      half      INTEGER NOT NULL,
      steamid   TEXT    NOT NULL,
      server_id INTEGER NOT NULL REFERENCES servers(id),
      host      TEXT    NOT NULL,
      ms        INTEGER NOT NULL,
      loss      INTEGER NOT NULL,
      samples   INTEGER NOT NULL,
      at        TEXT    NOT NULL,
      PRIMARY KEY (match_id, ordinal, half, steamid)
    );
    CREATE INDEX IF NOT EXISTS player_pings_lookup ON player_pings (steamid, host, at);
  `);

  // Everything besides a match that holds a box out of the pool: one row per
  // open hold. A holder's box stays 'idle' in servers (see practice_leases
  // above for why), so everything that takes an idle box for itself asks this
  // view, through NOT_HELD_SQL in src/serverHolds.ts. Open means ended_at IS
  // NULL: a lease or side game being wound down holds its box until the
  // restart that clears it has finished. rank orders two holds on one box
  // (lower first). A new kind of hold is a new UNION ALL arm here and a new
  // HoldKind, nothing else.
  ensureServerHoldsView(db);

  // Ban appeals. Last, after widenTicketIdentity has created discord_sanctions.
  ensureAppealSchema(db);

  // The IP watch list, the read-only legacy evader flags and same-connection
  // alerts (src/ipWatch.ts).
  ensureIpWatchSchema(db);
  // Known evaders as people, their press fingerprints and fingerprint alerts
  // (src/evaderPeople.ts). After the watch list: the first boot migrates the
  // open evader_flags into person records.
  ensureEvaderSchema(db);
  ensureNewcomerSchema(db);

  // pug-match's data feeds: connection funnel, survivor downs, SI lives
  // (src/dataFeeds.ts, docs/data-feeds-2026-10-10.md).
  ensureDataFeedsSchema(db);

  // Score cross-check alerts already raised (src/scoreCheck.ts): one row per
  // match, map (-1 for the whole match) and kind, so a duplicate MAP_RESULT,
  // the second check at completion and a web restart mid match do not raise
  // the same alert twice. An in-memory set would forget across a restart,
  // and web deploys go out mid match.
  db.exec(`
    CREATE TABLE IF NOT EXISTS match_score_alerts (
      match_id INTEGER NOT NULL,
      ordinal  INTEGER NOT NULL,
      kind     TEXT    NOT NULL,
      at       TEXT    NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (match_id, ordinal, kind)
    );
  `);

  // Abandon rating (owner rulings 2026-10-10, docs/ship-abandon-rating.md):
  // one row per QUITTER per abandoned PUG (every player who ran out of
  // reconnect time), written by src/abandon.ts (or src/matchResult.ts from the
  // dump's ABANDON lines) in the same transaction as that quitter's ban.
  // `decided` is the team that led past the !gg line when the match was
  // decided at the first abandon (it completed with that team as winner);
  // NULL means it was not, and the match was aborted. Each quitter's rating
  // loss is derived from their row by src/rating.ts on every path, a season
  // recompute included, until staff restore it (restored_at, by, why), which
  // an admin_actions row also records.
  db.exec(`
    CREATE TABLE IF NOT EXISTS match_abandons (
      match_id       INTEGER NOT NULL REFERENCES matches(id),
      player_id      TEXT    NOT NULL,
      team           TEXT    NOT NULL CHECK (team IN ('a','b')),
      decided        TEXT    CHECK (decided IN ('a','b')),
      gap            INTEGER,
      ceiling        INTEGER,
      created_at     TEXT    NOT NULL,
      restored_at    TEXT,
      restored_by    TEXT,
      restore_reason TEXT,
      PRIMARY KEY (match_id, player_id)
    );
    CREATE INDEX IF NOT EXISTS match_abandons_player ON match_abandons (player_id);
  `);

  // Season rules (src/seasonRules.ts, owner rulings 2026-10-19). Each season
  // carries the rules its ladder is shown under. The defaults are the rules
  // Season 0 was played under (SR = mu - 2 sigma, no placement, no ranks), so
  // an existing season keeps its numbers; startNewSeason writes the new ones.
  ensureColumn(db, 'seasons', 'sr_sigma_k', 'REAL NOT NULL DEFAULT 2');
  ensureColumn(db, 'seasons', 'placement_games', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'seasons', 'ranks', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'seasons', 'final_min_games', 'INTEGER NOT NULL DEFAULT 20');
  // The season's look on the site (src/seasonThemes.ts; NULL = the standard
  // look) and its planned end, which only feeds the season banner: a season
  // still ends when staff start the next one.
  ensureColumn(db, 'seasons', 'theme', 'TEXT');
  ensureColumn(db, 'seasons', 'ends_at', 'TEXT');
  db.exec(`
    -- The rating a player STARTED a season with (soft reset). A recompute
    -- replays the season from these, not from openskill's defaults.
    CREATE TABLE IF NOT EXISTS season_seeds (
      season_id INTEGER NOT NULL REFERENCES seasons(id),
      player_id TEXT    NOT NULL,
      mu        REAL    NOT NULL,
      sigma     REAL    NOT NULL,
      PRIMARY KEY (season_id, player_id)
    );
    -- A season's final standings, frozen when it closes, so a later merge,
    -- void or recompute can never reorder a finished ladder.
    CREATE TABLE IF NOT EXISTS season_results (
      season_id  INTEGER NOT NULL REFERENCES seasons(id),
      player_id  TEXT    NOT NULL,
      sr         INTEGER NOT NULL,
      peak_sr    INTEGER NOT NULL,
      wins       INTEGER NOT NULL,
      losses     INTEGER NOT NULL,
      games      INTEGER NOT NULL,
      final_rank INTEGER,
      rank_idx   INTEGER,
      -- 0 when they never finished placement: sr and peak_sr were never
      -- shown and stay hidden.
      placed     INTEGER NOT NULL DEFAULT 1,
      PRIMARY KEY (season_id, player_id)
    );
    CREATE INDEX IF NOT EXISTS season_results_player ON season_results (player_id);
    CREATE INDEX IF NOT EXISTS idx_rating_history_player_season ON rating_history (player_id, season_id);
    CREATE INDEX IF NOT EXISTS idx_rating_history_season ON rating_history (season_id, id);
  `);
  // Added after the table first shipped to test copies of the branch.
  ensureColumn(db, 'season_results', 'placed', 'INTEGER NOT NULL DEFAULT 1');
  // The highest rank held during the season (the season-end trophy). Null in
  // a season without ranks; a freeze from before this column falls back to
  // the rank held at the end.
  ensureColumn(db, 'season_results', 'peak_rank_idx', 'INTEGER');
  db.exec(`
    -- A closed season's Wrapped (src/seasonWrapped.ts), frozen at the close
    -- like season_results so shared cards never change. One row per player
    -- deck, plus the community deck under player_id ''.
    CREATE TABLE IF NOT EXISTS season_wrapped (
      season_id INTEGER NOT NULL REFERENCES seasons(id),
      player_id TEXT    NOT NULL,
      data      TEXT    NOT NULL,
      frozen_at TEXT    NOT NULL,
      PRIMARY KEY (season_id, player_id)
    );
  `);
  db.exec(`
    -- Players who asked to go back in the queue when their match ends (!rq in
    -- game, or the toggle on the site). src/matchRequeue.ts.
    CREATE TABLE IF NOT EXISTS match_requeue (
      match_id  INTEGER NOT NULL REFERENCES matches(id),
      player_id TEXT    NOT NULL,
      at        TEXT    NOT NULL,
      PRIMARY KEY (match_id, player_id)
    );
  `);
  db.exec(`
    -- News and patch notes staff write on the site (src/news.ts), and the
    -- bot's copy of each in the news channel (src/discord/newsPoster.ts).
    -- published_at NULL is a draft. body is the safe markdown subset, never
    -- HTML. discord_state is the poster's queue: NULL (nothing to do),
    -- 'pending', 'remove' or 'skipped'. A deleted post with a message still
    -- up keeps its row (deleted_at set) until the message is gone.
    CREATE TABLE IF NOT EXISTS news_posts (
      id                 INTEGER PRIMARY KEY AUTOINCREMENT,
      kind               TEXT    NOT NULL CHECK (kind IN ('news','patch')),
      title              TEXT    NOT NULL,
      body               TEXT    NOT NULL,
      author_id          TEXT    NOT NULL,
      created_at         TEXT    NOT NULL,
      updated_at         TEXT    NOT NULL,
      published_at       TEXT,
      discord_message_id TEXT,
      discord_channel_id TEXT,
      discord_state      TEXT    CHECK (discord_state IN ('pending','remove','skipped')),
      discord_error      TEXT,
      deleted_at         TEXT
    );
    CREATE INDEX IF NOT EXISTS news_posts_published ON news_posts (published_at);
  `);
  db.exec(`
    -- Duo queue (docs/superpowers/specs/2026-10-21-duo-queue-design.md). Two
    -- players who always queue and play on the same team, src/duos.ts. A duo
    -- is open while ended_at IS NULL; a player is in at most one, enforced in
    -- code inside the accepting transaction.
    CREATE TABLE IF NOT EXISTS duos (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      player_a   TEXT NOT NULL,
      player_b   TEXT NOT NULL,
      created_at TEXT NOT NULL,
      ended_at   TEXT,
      ended_by   TEXT
    );
    CREATE INDEX IF NOT EXISTS duos_open_a ON duos (player_a) WHERE ended_at IS NULL;
    CREATE INDEX IF NOT EXISTS duos_open_b ON duos (player_b) WHERE ended_at IS NULL;
    -- outcome: accepted | declined | cancelled | replaced | void. An open
    -- invite is resolved_at IS NULL and younger than DUO_INVITE_MS.
    CREATE TABLE IF NOT EXISTS duo_invites (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      from_id     TEXT NOT NULL,
      to_id       TEXT NOT NULL,
      source      TEXT NOT NULL CHECK (source IN ('site','discord')),
      created_at  TEXT NOT NULL,
      resolved_at TEXT,
      outcome     TEXT
    );
    CREATE INDEX IF NOT EXISTS duo_invites_open_to ON duo_invites (to_id) WHERE resolved_at IS NULL;
    -- One row per queued duo passed over at a pop because it did not fit
    -- (src/queue.ts takeBatch), for the trial review (scripts/duo-review.ts).
    CREATE TABLE IF NOT EXISTS duo_pop_skips (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      at TEXT NOT NULL
    );
    -- Staff blocks from the duo queue (src/duos.ts activeDuoBlock). Active
    -- while lifted_at IS NULL and expires_at is NULL (permanent) or later.
    CREATE TABLE IF NOT EXISTS duo_blocks (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      player_id  TEXT NOT NULL,
      reason     TEXT NOT NULL,
      created_by TEXT NOT NULL,
      created_at TEXT NOT NULL,
      expires_at TEXT,
      lifted_at  TEXT,
      lifted_by  TEXT
    );
    CREATE INDEX IF NOT EXISTS duo_blocks_player ON duo_blocks (player_id);
    -- Staff blocks from the ranked queue (src/rankedBlocks.ts activeRankedBlock).
    -- Active while lifted_at IS NULL and expires_at is NULL (permanent) or later.
    -- Blocked players can still play Saferoom Nights and the Unranked queue.
    CREATE TABLE IF NOT EXISTS ranked_blocks (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      player_id  TEXT NOT NULL,
      reason     TEXT NOT NULL,
      created_by TEXT NOT NULL,
      created_at TEXT NOT NULL,
      expires_at TEXT,
      lifted_at  TEXT,
      lifted_by  TEXT
    );
    CREATE INDEX IF NOT EXISTS ranked_blocks_player ON ranked_blocks (player_id);
  `);
  // Who a player was duoed with in this match and the bonus (mu) the
  // balancer and the rating used. Stored so a season recompute replays the
  // same number after the settings change.
  // kind 'skipped' is a duo passed over at a pop; 'forced' is a held pop
  // forced through after duo_hold_max_minutes, with the solos it bumped to
  // the front (comma separated) and how long it had been held.
  ensureColumn(db, 'duo_pop_skips', 'kind', "TEXT NOT NULL DEFAULT 'skipped'");
  ensureColumn(db, 'duo_pop_skips', 'bumped', 'TEXT');
  ensureColumn(db, 'duo_pop_skips', 'held_ms', 'INTEGER');
  ensureColumn(db, 'match_players', 'duo_partner', 'TEXT');
  ensureColumn(db, 'match_players', 'duo_bonus', 'REAL');
  // The news poster's follow-up messages when a long post is split over
  // several (src/discord/newsPoster.ts): a JSON array of message ids after
  // discord_message_id, in order. NULL when the post is one message.
  ensureColumn(db, 'news_posts', 'discord_extra_ids', 'TEXT');
  // A draft event's team (draft tourney 2 plan): the event_entries row it
  // follows while the event lasts (src/teams/teams.ts setEventTeam). No
  // REFERENCES, so nothing about the event ever waits on the team.
  ensureColumn(db, 'teams', 'event_entry_id', 'INTEGER');
  // Draft check-in (draft tourney 2 plan, owner 2026-11-09): when the signup
  // confirmed before the draft (src/events/drafts.ts checkInSignup).
  ensureColumn(db, 'draft_signups', 'checked_in_at', 'TEXT');
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS teams_event_entry_live ON teams (event_entry_id) WHERE event_entry_id IS NOT NULL AND disbanded_at IS NULL');
  // Who was in the lobby a ballot was drawn for (src/ballot.ts weighs the
  // draw by each player's history). Ballots from before it get their
  // match's players, which for a queue match are the lobby.
  if (!(db.prepare('PRAGMA table_info(ballots)').all() as { name: string }[]).some((c) => c.name === 'players_json')) {
    db.exec('ALTER TABLE ballots ADD COLUMN players_json TEXT');
    db.exec(`UPDATE ballots SET players_json = (
      SELECT json_group_array(player_id) FROM match_players WHERE match_id = ballots.match_id
    ) WHERE match_id IS NOT NULL`);
  }
  db.exec(`
    -- Stat-aware team balance (src/statBalance.ts): one row per queue match at
    -- team creation, whether balance_stats_enabled was on or not. Teams are
    -- JSON arrays of SteamIDs; *_rating_a is the rating forecast for team A
    -- (openskill), *_stat_a the stat-aware odds. players_json holds each
    -- player's mu, sigma, balance mu, prior games, raw and shrunk SI damage
    -- per game and S. The result is joined from matches.
    CREATE TABLE IF NOT EXISTS match_balance_log (
      match_id        INTEGER PRIMARY KEY REFERENCES matches(id),
      created_at      TEXT NOT NULL DEFAULT (datetime('now')),
      enabled         INTEGER NOT NULL,
      gate            REAL NOT NULL,
      tolerance       REAL NOT NULL,
      over_gate       INTEGER NOT NULL,
      gate_fired      INTEGER NOT NULL,
      -- Gate fired but the match is a holdout (id % balance_stats_holdout_every
      -- = 0): the rating-best split played, as the A/B control.
      holdout         INTEGER NOT NULL DEFAULT 0,
      stat_avg        REAL NOT NULL,
      best_team_a     TEXT NOT NULL,
      best_team_b     TEXT NOT NULL,
      best_rating_a   REAL NOT NULL,
      best_stat_a     REAL NOT NULL,
      chosen_team_a   TEXT NOT NULL,
      chosen_team_b   TEXT NOT NULL,
      chosen_rating_a REAL NOT NULL,
      chosen_stat_a   REAL NOT NULL,
      moved           INTEGER NOT NULL,
      players_json    TEXT NOT NULL
    );
  `);

  // A LilAC aimlock flag kept for the record but not counted as a cheat
  // signal: 'readyup' or 'infected' (src/lilacIgnore.ts), NULL when it
  // counts. The backfill marks older rows; it only ever sets a mark.
  ensureColumn(db, 'integrity_flags', 'ignored', 'TEXT');
  // Health-run scoring's health curve (pug-match 0.3.47): the half's team
  // health % at 0, 5, .., 100% of the map as 21 comma separated ints (-1 not
  // reached), and the covered figure where the tank window opened and closed
  // (-1 none). NULL on rows from plugins that do not send them.
  ensureColumn(db, 'match_round_alt', 'curve', 'TEXT');
  ensureColumn(db, 'match_round_alt', 'tank_open', 'INTEGER');
  ensureColumn(db, 'match_round_alt', 'tank_close', 'INTEGER');
  // Rule hr2 (pug-match 0.3.52): the map length the walking pool came from
  // (0 when the game gave no valid length), the walking pool, the share of the
  // tanks' health removed (0..1) and its points (0..100). NULL on hr1 rows and
  // on an hr2 line that left one out.
  ensureColumn(db, 'match_round_alt', 'map_len', 'REAL');
  ensureColumn(db, 'match_round_alt', 'walk_pool', 'REAL');
  ensureColumn(db, 'match_round_alt', 'tank_dmg', 'REAL');
  ensureColumn(db, 'match_round_alt', 'tank_dmg_pts', 'INTEGER');
  // Hold finales and settings (pug-match 0.3.54): the horde ground in units
  // inside map_len (hold=, 0 off a hold finale; the map's own length is
  // map_len - hold_units), the hr2 rule numbers the half was scored with as
  // the normalized cfg= token (src/altScore.ts parseHrConfig), and 1 when a
  // cfg= was sent but failed validation (the half is then read with the
  // defaults). All NULL on rows from servers that do not send them.
  ensureColumn(db, 'match_round_alt', 'hold_units', 'REAL');
  ensureColumn(db, 'match_round_alt', 'cfg', 'TEXT');
  ensureColumn(db, 'match_round_alt', 'cfg_bad', 'INTEGER');
  // 1 when a hold= was sent but was not valid (negative, malformed, or not
  // below len=): the half is then read as not a hold finale.
  ensureColumn(db, 'match_round_alt', 'hold_bad', 'INTEGER');
  // The latest server-reported length per map (latestReportedLengths) walks
  // one rule's rows newest first.
  db.exec('CREATE INDEX IF NOT EXISTS idx_match_round_alt_rule ON match_round_alt (rule, match_id)');
  // When this player was last seen live on Twitch while in a public Riverside
  // PUG (src/twitchPoll.ts). Drives the 14-day visibility window on /streams.
  // One-time seed on existing databases: players who both played a match and
  // streamed on Twitch in the last 14 days keep their spot until their next
  // streamed PUG (taking the earlier timestamp so streaming another game never
  // bumps an inactive player up).
  if (!(db.prepare('PRAGMA table_info(twitch_status)').all() as { name: string }[]).some((c) => c.name === 'last_pug_live_at')) {
    db.exec('ALTER TABLE twitch_status ADD COLUMN last_pug_live_at TEXT');
    db.exec(`
      UPDATE twitch_status
      SET last_pug_live_at = CASE
        WHEN last_live_at < (
          SELECT strftime('%Y-%m-%dT%H:%M:%fZ', max(m.created_at))
          FROM match_players mp JOIN matches m ON m.id = mp.match_id
          WHERE mp.player_id = twitch_status.player_id
            AND m.state IN ('live', 'completed')
        ) THEN last_live_at
        ELSE (
          SELECT strftime('%Y-%m-%dT%H:%M:%fZ', max(m.created_at))
          FROM match_players mp JOIN matches m ON m.id = mp.match_id
          WHERE mp.player_id = twitch_status.player_id
            AND m.state IN ('live', 'completed')
        )
      END
      WHERE last_live_at IS NOT NULL
        AND last_live_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-14 days')
        AND EXISTS (
          SELECT 1 FROM match_players mp JOIN matches m ON m.id = mp.match_id
          WHERE mp.player_id = twitch_status.player_id
            AND m.state IN ('live', 'completed')
            AND m.created_at >= datetime('now', '-14 days')
        )
    `);
  }
  db.exec(`
    -- The clearance vault (src/vault.ts, docs/vault.md): test files staff hand
    -- to chosen players behind the /clearance page. store_key is NULL until a
    -- file is uploaded and is never sent to a browser. enabled starts at 0,
    -- and with no one named and every switch off only admins are cleared.
    -- Deleting a row takes its list, signatures and downloads with it.
    CREATE TABLE IF NOT EXISTS vault_files (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      code          TEXT    NOT NULL UNIQUE,
      filename      TEXT    NOT NULL,
      title         TEXT    NOT NULL DEFAULT '',
      memo          TEXT    NOT NULL DEFAULT '',
      store_key     TEXT,
      bytes         INTEGER,
      sha256        TEXT,
      scrim_when    TEXT    NOT NULL DEFAULT '',
      scrim_where   TEXT    NOT NULL DEFAULT '',
      expires_at    TEXT,
      enabled       INTEGER NOT NULL DEFAULT 0,
      everyone      INTEGER NOT NULL DEFAULT 0,
      grant_mods    INTEGER NOT NULL DEFAULT 0,
      grant_casters INTEGER NOT NULL DEFAULT 0,
      created_by    TEXT    NOT NULL,
      created_at    TEXT    NOT NULL,
      updated_at    TEXT    NOT NULL,
      uploaded_at   TEXT
    );
    CREATE TABLE IF NOT EXISTS vault_access (
      file_id  INTEGER NOT NULL REFERENCES vault_files(id) ON DELETE CASCADE,
      steamid  TEXT    NOT NULL,
      added_by TEXT    NOT NULL,
      added_at TEXT    NOT NULL,
      PRIMARY KEY (file_id, steamid)
    );
    -- The joke NDA, recorded because signing is what unlocks the download.
    CREATE TABLE IF NOT EXISTS vault_signatures (
      file_id    INTEGER NOT NULL REFERENCES vault_files(id) ON DELETE CASCADE,
      steamid    TEXT    NOT NULL,
      typed_name TEXT    NOT NULL,
      signed_at  TEXT    NOT NULL,
      PRIMARY KEY (file_id, steamid)
    );
    CREATE TABLE IF NOT EXISTS vault_downloads (
      id      INTEGER PRIMARY KEY AUTOINCREMENT,
      file_id INTEGER NOT NULL REFERENCES vault_files(id) ON DELETE CASCADE,
      steamid TEXT    NOT NULL,
      at      TEXT    NOT NULL
    );
    CREATE INDEX IF NOT EXISTS vault_downloads_file ON vault_downloads (file_id, steamid);
  `);
  markIgnoredLilac(db);

  seed(db);
  return db;
}

/** Settings whose first value is the ranked setting's value as it stands
 *  when they are first seeded, so a tuned ranked ladder carries over. Once
 *  seeded they are their own; DEFAULT_SETTINGS covers a missing source. */
const SEEDED_FROM: Record<string, string> = {
  unranked_penalty_minutes: 'penalty_minutes',
  unranked_noshow_penalty_minutes: 'noshow_penalty_minutes',
  unranked_alert_cooldown_minutes: 'queue_alert_cooldown_minutes',
};

function seed(db: DB): void {
  const seasonCount = db.prepare('SELECT COUNT(*) AS n FROM seasons').get() as { n: number };
  if (seasonCount.n === 0) {
    db.prepare('INSERT INTO seasons (name) VALUES (?)').run('Season 1');
  }
  const copy = db.prepare('INSERT OR IGNORE INTO settings (key, value) SELECT ?, value FROM settings WHERE key = ?');
  for (const [key, from] of Object.entries(SEEDED_FROM)) copy.run(key, from);
  const insert = db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)');
  for (const [key, value] of Object.entries(DEFAULT_SETTINGS)) insert.run(key, value);
}
