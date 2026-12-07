# Saferoom Nights: admin-run casual lobbies (design, 2026-12-07)

## Why

Saferoom Nights are relaxed PUG nights for newer and casual players (first ones Tue 2026-12-08 and
Thu 2026-12-10, 8 PM ET, about 2 h), with mentors on each team and a coach in spec. Format: basics talk,
game, short replay review, second game with focus, wrap-up. The owner wants the full Riverside experience
for these players (match page, stats, 2D and 3D replay they can study on their own) with NOTHING counting
toward rank. Today the only ways to get a recorded game are a PUG (rated) or a scrim booking (two
captains, allowlist, time slot, private matches), neither of which fits.

Success: the owner opens the back office, turns on a Saferoom Night, gets a server + voice in a minute,
drags people onto sides as they connect, they ready up and play, the match shows up on the site with
stats and replays, and everything gives itself back when the night is over.

## Goals

- Back office section "Saferoom Night" (Admin, Live desk): turn a night on, choose how many games
  (servers) to start with (default 1), add a game at any point, end a single game, close the night.
- Each game holds one pool server out of the PUG pool for the night.
- Discord: one category per night with a "Meetup" voice channel, plus two voice channels per game
  ("Game N · A", "Game N · B"). Channels are OPEN: anyone in the guild can see and join (newcomers often
  have no linked Discord account; this is a welcoming event).
- Per game, the admin picks the map (campaign + chapter) from the panel; the server changes level.
- Players connect with a link from the panel (shared in the meetup channel). Anyone connected appears in
  the panel as Unassigned (kept in spectator by the plugin). An admin clicks each onto Side A or Side B;
  the plugin moves them. Extra people stay in spec as coaches.
- 4v4 only (owner 12-07). Ready-up is refused until each side has 4 (plugin, Saferoom mode), and
  auto-track min players is fixed at 8, so every played game is recorded. No lower start count.
- No connect timers, no disconnect auto-pause, no pause limit, no end-of-match kick. Mentors supervise.
- Games are recorded as matches: public match page with the full stats/timeline/2D/3D replay, labelled
  "Saferoom Night". They appear in each player's profile under a Saferoom Nights match list.
- After a game (campaign) ends, the server stays put (no auto-advance) until the admin picks the next map.
  Sides carry over unless an admin moves someone.
- Close: manually (whole night or one game), or a game auto-frees after N minutes with no humans on its
  server (setting, default 15), counted only once someone has joined that game; a game nobody has joined
  yet stays held until staff end it or close the night. When the last game of a night has freed, the night closes. Freed servers
  go back to the pool and their channels are removed.

## Non-goals

- No SR, leaderboard, career totals, awards, chemistry, balance analytics, endorsements, skeet posts or
  any other PUG aggregate counts Saferoom games. (This already holds for any non-PUG kind via
  completedPug.)
- No sign-up, scheduling, Discord event or announcement automation (the owner posts those by hand).
- No team balancing by rating; admins choose sides.
- No mid-game side swaps (the plugin only places people before a game is tracked; changes apply at the
  next map pick).
- Cheats/demo mode for showing examples (owner: maybe later, not now).
- Starting mid-campaign: the map picker chooses a campaign and always loads chapter 1 (the placement
  module only places sides on a campaign's first map).

## Anti-goals (failure even if it "works")

- A Saferoom game becoming a rated PUG, or a held Saferoom server being handed to a PUG pop.
- A live PUG, scrim or tournament match interrupted to make room for a Saferoom game.
- Anything left behind after a night (held servers, Discord channels, stale book lists on a box that
  then runs a PUG).
- A complicated panel. It is run live by the owner while talking in voice.

## Constraints

- Site: TypeScript, Fastify, SQLite (better-sqlite3), Preact web in `web/src`. Plugin: SourceMod in
  `plugin/`. Tests: vitest. Repo policies in the pug repo docs apply (deploy lock, DB backup before
  deploy, guard tests).
- `matches.kind` is a column CHECK of ('pug','scrim','tournament') added by ensureColumn; widening it
  needs a full rebuild of `matches`, which other tables reference. Do not rebuild it.
- `tests/serverHoldGuard.test.ts`: anything that takes an idle box must AND in `NOT_HELD_SQL`.
- `tests/matchKindGuard.test.ts`: PUG aggregates must use `completedPug`.
- Discord rate limits on channel creation; voice works only for guild members.

## Approaches considered

1. **Own Saferoom module reusing booking plumbing (CHOSEN by the owner).** New tables and a small runner;
   reuses the booking plugin path on the game server (password + placement), auto-track adoption, the
   Discord voice helpers and the release path. Most new site code (estimate 1 to 1.5 days with tests),
   but it matches the workflow exactly. One small plugin change (Saferoom mode, below).
2. **Each Saferoom server as a booking variant.** Less new code up front, but bookings assume two
   confirming captains, a time slot, a self-advancing playlist (60 s), an allowlist that kicks strangers,
   participants-only matches and one box per booking. Most of it would be switched off; rejected.
3. **Extend side games.** One game at a time, in-memory state, lowest-priority hold, never recorded.
   Rejected.

Match tagging (owner agreed): store games as `kind = 'scrim'` with a new `matches.saferoom_night_id`
(and `saferoom_game_id`) rather than a new kind, avoiding the table rebuild. The site labels them
"Saferoom Night" wherever kind is shown.

## Design

### Data

- `saferoom_nights`: id, started_by (steamid), started_at, ended_at, end_reason, password,
  voice_category_id, voice_meetup_id, notes.
- `saferoom_games`: id, night_id, number (1, 2, ...), server_id (NULL while waiting for a box),
  requested_at, ended_at, end_reason, voice_a_id, voice_b_id, map (current/last requested),
  first_side ('a' or 'b', who survives first next campaign), empty_since.
- `saferoom_people`: night_id, game_id, steamid, side ('a' | 'b' | NULL = unassigned), updated_at,
  unique (night_id, steamid). A person belongs to one game at a time; moving them to another game's
  side changes game_id.
- `matches.saferoom_night_id`, `matches.saferoom_game_id` (nullable INTEGER).
- `open_server_holds` gains a 4th arm: `SELECT server_id, 'saferoom', id, <rank> FROM saferoom_games
  WHERE server_id IS NOT NULL AND ended_at IS NULL`. `HoldKind` gains 'saferoom'.

### Server hold and priority

- Taking a box: any enabled, idle box passing `NOT_HELD_SQL` (and not a test realm). The panel offers
  "Auto" (default) or a choice of currently free boxes. A Saferoom game NEVER preempts a live match,
  booking, or anything else; if no box is free, the game waits ("waiting for a server") and takes the
  next one that frees.
- Once held, nothing automatic takes it back (same standing as a booking hold): PUG pops, practice and
  side games skip it. Rank in the view: just below bookings (bump practice and side ranks if needed).
- Adoption guard: `selfStarted.ts` currently only refuses to adopt on a held box when the hold is a
  booking. It must learn the Saferoom hold: a go-live on a Saferoom server becomes a Saferoom match
  (below), never a public rated PUG, and `servers.status` stays idle (held).

### Game server control

Reuses what a booked box already gets:
- `l4d_booking_password` / `sv_password` = the night's password (one per night, shown in the panel and
  in the connect link `steam://connect/<ip>:<port>/<password>`). The booking placement module is only
  active while this password is set.
- Allowlist left uncommitted, so `l4d_booking` kicks nobody. (Builder: verify this on a local box.)
- Placement: `sm_pug_book_begin`, `sm_pug_book_add a|b <ids>`, `sm_pug_book_commit a`. Unassigned
  people are simply not on the list, which the module moves off survivor/infected into spectator.
  Pushed on every side change in the panel (immediately) and re-pushed each runner tick.
  SourceMod admins are exempt from being moved off teams; acceptable (mentors/admins place themselves).
- `sm_pug_auto_track 1`, `sm_pug_auto_min_players 8`, `sm_pug_pause_limit 0`,
  `sm_pug_pause_seconds 0` (0 = off). Self-started games already skip disconnect auto-pause, the no-show
  reaper and the end kick.
- Game config: exec the same config PUGs use (`pug_match.cfg` / the PUG ruleset's config, verified the
  way bookings use execVerified) when a game's first map loads, so newcomers learn the real rules; pause
  limits off on top. Release restores the box as for any booking (forced restart).
- Map change: the admin picks a campaign; `changelevel <campaign chapter 1>` with the same campaign/load checks bookings use (`loadsOn`), then
  verify the map loaded.
- End of a game: auto-track ends the match after the map before the finale (or when another campaign
  loads). The runner does NOT advance; the server sits until the admin picks a map.
- Freeing a game: goodbye message, move its voice members to Meetup, `CLEAR_LINES` (clears password +
  book list), forced restart via the existing release path, set `ended_at`. Same order bookings use in
  windDown.

### Plugin change: Saferoom mode (pug-match, owner 12-07)

A cvar (e.g. `sm_pug_book_mode saferoom`, default normal, cleared by CLEAR_LINES and restart) that:
- Rewords every booking placement notice for newcomers: no "booking", "captain", `!allow` or `!sub`.
  E.g. "[Saferoom] Hang tight, a mentor will put you on a side." / "[Saferoom] You're on Side A."
- Refuses ready-up (the readyup plugin's ready commands, via a command listener) while fewer than 4
  humans are on each team, with a notice "[Saferoom] Ready-up opens at 4v4 (now 3v4)."
- Has no effect when unset; normal bookings and PUGs unchanged. Version bump, build, stage on idle boxes
  per the usual fleet rollout (stage-on-restart), verified loaded before the night.

### Matches

- Adoption on a Saferoom server inserts `kind = 'scrim'`, `visibility = 'public'`,
  `saferoom_night_id`, `saferoom_game_id`, origin 'in_game', with booking_id NULL. Rules/game config:
  the standard PUG config (players learn the real game) with pause limits off.
- Match page: shows a "Saferoom Night" strip (date, game number) instead of the scrim strip; all stats,
  timeline, 2D and 3D replay as for any match. Any code path that assumes "scrim implies booking" must be
  checked (cast match view SR hiding, match sides, result reporting).
- Public match list: appears, labelled Saferoom.
- Profile: a "Saferoom Nights" list of the player's Saferoom matches (newest first, link to match page),
  separate from the PUG history. No Saferoom numbers in any profile totals.
- Replays/demos: recorded and offloaded like every other match (no change).

### Runner (every ~10 s while a night is open; idle otherwise)

Per game: get a box if waiting; ensure voice; rcon `status` to list connected humans; upsert them into
`saferoom_people` as unassigned for that game if new; re-push placement; track `empty_since` and free the
game after the empty timeout; detect a crashed/gone box (reuse the booking gone logic or simply mark the
game "server lost" and let the admin add a game). After a site restart the runner resumes from the tables
(nothing in memory only).

### Discord

- New VoiceOps operation for OPEN channels: a category with N voice channels everyone can see and join
  (existing `createMatchChannels`/`createTeamChannels` make join-restricted channels). Add a game = add
  two channels under the night's category; end a game = move members to Meetup, delete its two.
- Close night: move everyone to `discord_lobby_channel_id`, delete all channels and the category.
  Leftovers retried each tick (like `BookingVoice.closeEnded`).
- If Discord is not configured or fails, the night still runs (panel shows a warning).

### Admin panel (Live desk, "Saferoom Night")

```
Saferoom Night  [Start night: 1 game ▾]           (off)

Saferoom Night  ON since 20:01   Password: sr-4821   [+ Add game]  [Close night]
Game 1  Riverside #5  [Auto box]  Map: Dead Air 1 ▾ [Load]   State: lobby 7/8
  Unassigned: Gunnoodle, newguy           [A] [B] [Game 2]
  Side A (4/4): ...  [x]        Side B (3/4): ...  [x]
  Connect: copy link   Voice: A / B (Meetup)   [End game]
Game 2  waiting for a server...                                [End game]
```

States per game: waiting for server, loading map, lobby (n/8), live (map, half, score), between games
(waiting for map pick), ended. Side A survives first in game 1, then sides alternate each campaign.
Polls every few seconds. Admins and mods with the existing staff gate.

### Settings (group "Saferoom Night")

`saferoom_empty_minutes` (15), `saferoom_max_games` (4).

## What the owner decided

- Option 1 (own module), scrims + Saferoom link, open voice channels.
- Profile shows Saferoom games as previous matches; the match pages carry the detail.
- Games can be added (and ended) at any time during the night, not only at the start.
- 4v4 only; ready-up blocked below it. Saferoom wording for in-game notices (plugin change approved).
- Campaign picker always starts at chapter 1; PUG game config; Side A survives first, then alternate
  (my calls, stated to the owner, not objected to).
- No timers or pause limits; mentors supervise. Server waits after a game for the review; admin picks the
  next map. Auto-shutdown after 15 to 20 min empty.

## Left to the builder

- Exact rank number in the holds view, table/column names, panel styling, polling interval.
- Whether "between games" holds on the stop map or loads a lobby map (holding on the stop map is fine).
- Gone-box handling depth (minimum: mark the game lost; admin adds another).
- Timing: target is a working version for Tue 2026-12-08 8 PM ET if it can be built, tested locally and
  deployed safely; otherwise Thursday, with Tuesday run by hand. The owner decides as it goes.
