# Saferoom Nights Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** An admin-run "Saferoom Night": the back office holds 1..N pool servers, makes open Discord voice, lets admins put connected players on Side A/B, records 4v4 games as public unrated matches, and gives everything back when the night ends.

**Architecture:** A standalone `src/saferoom/` module (store, console lines, runner, voice) with its own tables, a fourth arm in `open_server_holds`, an adoption branch in `SelfStartedMatches`, staff routes and a Live-desk panel. On the game server it reuses the booking path (password + `sm_pug_book_*` placement + auto-track) plus one small pug-match change (Saferoom mode).

**Tech Stack:** TypeScript (Node, Fastify, better-sqlite3), Preact (`web/src`), vitest, SourceMod (`plugin/pug-match.sp`, `plugin/pug-booking.inc`).

**Spec:** `docs/superpowers/specs/2026-12-07-saferoom-nights-design.md`

## Global Constraints

- Work in `/home/volence/l4d/pug-saferoom` (branch `feat/saferoom-nights`). Never deploy from it (node_modules is a symlink); merge to master first.
- Games are `matches.kind = 'scrim'`, `visibility = 'public'`, with `saferoom_night_id` / `saferoom_game_id` set. Never widen the `kind` CHECK, never rebuild `matches`.
- Anything that takes an idle box ANDs `NOT_HELD_SQL` (tests/serverHoldGuard.test.ts). PUG aggregates keep using `completedPug` (tests/matchKindGuard.test.ts).
- 4v4 only: `sm_pug_auto_min_players 8`, ready-up refused below 4 per team. No admin override.
- Never preempt anything to get a box; wait for a free one. Once held, nothing automatic takes it back.
- Game config: game_configs key `'standard'` (cfg `pug_match`), verified like `BookingRunner.execVerified`; `sm_pug_pause_limit 0`, `sm_pug_pause_seconds 0`.
- Campaign picker loads chapter 1 only (`firstMapOf`). Side A survives first in game 1, then alternates per campaign.
- Voice channels open to everyone (no privateView). Discord failure never blocks a night.
- Settings group `'Saferoom Night'`: `saferoom_empty_minutes` (default 15, 5..60), `saferoom_max_games` (default 4, 1..6).
- In-game copy starts with `[Saferoom]`, never mentions booking, captain, `!allow`, `!sub`.
- No em dashes in user-facing copy.

## Review Focus

1. Site restart mid-night: the runner rebuilds everything from tables; held boxes stay held; no duplicate voice channels (voice ids stored before use). Test in Task 7.
2. A game ended (or night closed) while a match is live on it: the live match is aborted before release, like BookingRunner.windDown, so the orphan reaper never releases a box running a PUG. Test in Task 7.
3. A go-live on a Saferoom box whose game already ended (`ended_at` set, box restarting): adoption refuses, never a rated PUG. Test in Task 5.
4. A player with no SteamID yet (STEAM_ID_PENDING / LAN) in `status`: ignored, not inserted. Test in Task 7.
5. No free box at "Add game": the game shows waiting and takes the next box that frees, without stealing from a live match or booking. Test in Task 7.

---

### Task 1: pug-match Saferoom mode

**Files:**
- Modify: `plugin/pug-booking.inc` (Book_Init, Cmd_BookClear, the four `Book_Tell` call sites ~297-316)
- Modify: `plugin/pug-match.sp:80` (PLUGIN_VERSION `"0.3.57"`)
- Doc: `plugin/TESTING.md` (a short "Saferoom mode" check list)

**Interfaces:**
- Produces: cvar `sm_pug_book_mode` (string, default `""`; `"saferoom"` turns the mode on). `sm_pug_book_clear` also resets it to `""`. Status line of `sm_pug_book_status` gains `mode=<value>`.

- [ ] **Step 1:** Add the cvar in `Book_Init` (FCVAR_DONTRECORD), reset in `Cmd_BookClear`. Helper `bool Book_Saferoom()` = `Book_Active()` and cvar equals `"saferoom"`.
- [ ] **Step 2:** In Saferoom mode the notices read exactly:
  - not on the list (line 298): `[Saferoom] Welcome! Hang tight, a mentor will put you on a side.`
  - watcher (297): same text as above.
  - wrong team (309): `[Saferoom] That is the other side. Moving you to yours.`
  - team full (316): `[Saferoom] Your side is full, so you stay in spectator for now.`
  - after a successful placement onto a team: `[Saferoom] You are on Side A.` / `Side B.` (new, only in Saferoom mode; through Book_Tell).
  Booking mode text unchanged.
- [ ] **Step 3:** `AddCommandListener(Book_ListenReady, "sm_ready")` (pattern: `plugin/pug-sidegame.sp:127,291`). In Saferoom mode, `g_State == MS_None`, and fewer than 4 humans on survivor or on infected: return `Plugin_Handled` and PrintToChat `[Saferoom] Ready-up opens at 4v4 (now %d v %d).` Otherwise `Plugin_Continue`. Also block `sm_r` the same way (rotoblin alias).
- [ ] **Step 4:** Build: `cd plugin && ./build.sh` → 0 errors, `pug-match.smx` produced.
- [ ] **Step 5:** Local check on the local test server (cheats mode, private config, rcon port 27055, per memory notes): `sm_cvar l4d_booking_password x`, `sm_pug_book_mode saferoom`, `sm_pug_book_begin`, `sm_pug_book_commit a` with no ids → joining client sees the welcome text and is held in spectator; `sm_ready` from a team with bots/under 4 refused with the 4v4 text; `sm_pug_book_clear` → `sm_pug_book_mode` reads `""`.
- [ ] **Step 6:** Commit `pug-match 0.3.57: Saferoom mode (wording, ready-up at 4v4)`.

### Task 2: Schema and hold

**Files:**
- Modify: `src/db.ts` (new tables after `side_games` ~line 102; `ensureColumn` for matches near 2963; `SERVER_HOLDS_VIEW` ~2029)
- Modify: `src/serverHolds.ts:28` (`HoldKind`)
- Test: `tests/serverHolds.test.ts`, `tests/saferoomSchema.test.ts` (new)

**Interfaces:**
- Produces tables:
  - `saferoom_nights(id PK, started_by TEXT NOT NULL, started_at TEXT NOT NULL DEFAULT (datetime('now')), ended_at TEXT, end_reason TEXT, password TEXT NOT NULL, voice_category_id TEXT, voice_meetup_id TEXT)`
  - `saferoom_games(id PK, night_id INTEGER NOT NULL REFERENCES saferoom_nights(id), number INTEGER NOT NULL, server_id INTEGER REFERENCES servers(id), wanted_server_id INTEGER, requested_at TEXT NOT NULL DEFAULT (datetime('now')), ready_at TEXT, ended_at TEXT, end_reason TEXT, voice_a_id TEXT, voice_b_id TEXT, campaign TEXT, map_requested_at TEXT, first_side TEXT NOT NULL DEFAULT 'a' CHECK (first_side IN ('a','b')), campaigns_played INTEGER NOT NULL DEFAULT 0, empty_since TEXT)`; partial index on server_id WHERE ended_at IS NULL.
  - `saferoom_people(night_id INTEGER NOT NULL, game_id INTEGER NOT NULL, steamid TEXT NOT NULL, name TEXT, side TEXT CHECK (side IN ('a','b')), seen_at TEXT, PRIMARY KEY (night_id, steamid))`
  - `matches.saferoom_night_id INTEGER`, `matches.saferoom_game_id INTEGER`.
  - View arm: `SELECT server_id, 'saferoom' AS kind, id AS row_id, 1 AS rank FROM saferoom_games WHERE server_id IS NOT NULL AND ended_at IS NULL`; practice rank 2, side rank 3. `HoldKind = 'booking' | 'saferoom' | 'practice' | 'side'`.

- [ ] **Step 1: Failing tests:** `holdFor` returns `{kind:'saferoom', rowId}` for a box with an open saferoom game; `null` after `ended_at` set; a box held by both a saferoom game and a practice lease answers `'saferoom'`; `NOT_HELD_SQL` excludes it; fresh DB has the three tables and both matches columns.
- [ ] **Step 2:** Run `npx vitest run tests/serverHolds.test.ts tests/saferoomSchema.test.ts` → FAIL.
- [ ] **Step 3:** Implement. Check every `switch`/record over `HoldKind` still compiles (`npm run typecheck`).
- [ ] **Step 4:** Tests PASS, plus `tests/serverHoldGuard.test.ts`, `tests/matchKindSchema.test.ts`.
- [ ] **Step 5:** Commit.

### Task 3: Store

**Files:**
- Create: `src/saferoom/store.ts`
- Test: `tests/saferoomStore.test.ts`

**Interfaces (all sync, take `db: DB` first):**
- `type Side = 'a' | 'b'`; row types `NightRow`, `GameRow`, `PersonRow` mirroring Task 2 columns.
- `openNight(db): NightRow | null`; `startNight(db, by: string, games: number): NightRow` (throws `'night_open'` if one is open; password = 8 random `[a-z0-9]`; creates `games` game rows numbered 1..n, capped by `saferoom_max_games`).
- `addGame(db, nightId, wantedServerId?: number | null): GameRow` (throws `'max_games'`); `openGames(db, nightId): GameRow[]`; `getGame(db, id)`.
- `holdBox(db, gameId, serverId): boolean` (only if the box is `status='idle'`, enabled, `NOT_HELD_SQL`; one UPDATE guarded in SQL).
- `endGame(db, gameId, reason: 'staff' | 'empty' | 'night' | 'lost'): void` (sets ended_at and deletes that game's rows from saferoom_people); `closeNight(db, nightId, reason: 'staff' | 'empty')`.
- `seePeople(db, gameId, seen: {steamid: string; name: string}[], now: Date): void` (upsert; new people side NULL; a person already in another game of the night moves game only if their side is NULL).
- `setSide(db, nightId, steamid, side: Side | null, gameId?: number): boolean`.
- `roster(db, gameId): { a: string[]; b: string[]; unassigned: {steamid: string; name: string}[] }`.
- `setCampaign(db, gameId, slug)`, `noteCampaignDone(db, gameId)` (campaigns_played+1, flips first_side), `setEmptySince(db, gameId, t: Date | null)`.
- `saferoomGameOnServer(db, serverId): GameRow | null` (open game holding the box with `ready_at` set).

- [ ] **Step 1: Failing tests** for: startNight twice → `'night_open'`; addGame beyond max → `'max_games'`; holdBox refuses a busy, held or disabled box; seePeople inserts unassigned, skips nothing it is given (filtering pending ids is the runner's job), keeps a side across ticks; setSide moves between games; noteCampaignDone flips a→b→a; endGame removes that game's people only.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement. **Step 4:** PASS. **Step 5:** Commit.

### Task 4: Console lines

**Files:**
- Create: `src/saferoom/lines.ts`
- Test: `tests/saferoomLines.test.ts`

**Interfaces:**
- `setupLines(night: NightRow, game: GameRow): string[]` → quietLines of `l4d_booking_password "<pw>"`, `sm_cvar sv_password "<pw>"`, `l4d_booking_notice "Saferoom Night · Game <n>"`, `l4d_booking_title "Saferoom Night"`, then `sm_pug_book_mode saferoom`, `sm_pug_auto_track 1`, `sm_pug_auto_min_players 8`, `sm_pug_pause_limit 0`, `sm_pug_pause_seconds 0` (no allowlist lines, ever). Reuse `quoted`, `consoleText` from `src/serverSetup.ts` and `quietLines` as runner.ts does.
- `placementLines(r: ReturnType<typeof roster>, firstSide: Side): string[]` → `sm_pug_book_begin`, `sm_pug_book_add a|b` in chunks of `BOOK_CHUNK` (10) (no `s` lines), `sm_pug_book_commit <firstSide>`. With nobody placed still begin + commit (so unassigned are held in spec).
- `logLines(server, logAddress)`: same as the log part of `gameLines` in runner.ts (extract a shared helper there rather than copy).
- `connectLink(server, password): string` → `steam://connect/<ip>:<port>/<password>`.

- [ ] Steps: failing tests (exact line arrays for a 0, 3 and 12 person roster; password regex refusal; no `sm_booking_allow` in any output) → FAIL → implement → PASS → commit.

### Task 5: Adoption

**Files:**
- Modify: `src/selfStarted.ts:349-420`
- Test: `tests/selfStarted.test.ts` (new cases)

**Interfaces:**
- Consumes `saferoomGameOnServer` (Task 3), `holdFor` kind `'saferoom'`.
- Inside the existing transaction: if `saferoomGameOnServer(db, serverId)` → INSERT with `kind='scrim'`, `visibility='public'`, `game_config='standard'`, `rules_json` NULL, `saferoom_night_id`, `saferoom_game_id`, origin `'in_game'`; return id without touching `servers.status` (like the booking branch). If no such game but `holdFor(...)?.kind === 'saferoom'` → return null.

- [ ] Steps: failing tests (go-live on a held, ready saferoom box → one match row with those columns, server stays idle; go-live after `endGame` → no match, no PUG; a booking box unchanged) → FAIL → implement → PASS (`npx vitest run tests/selfStarted.test.ts`) → commit.

### Task 6: Voice

**Files:**
- Modify: `src/discord/transport.ts` (`VoiceOps`), `src/discord/djsTransport.ts`
- Create: `src/saferoom/voice.ts`
- Test: `tests/saferoomVoice.test.ts`

**Interfaces:**
- `VoiceOps.createOpenCategory?(name: string, firstChannel: string): Promise<{ categoryId: string; channelId: string }>` and `VoiceOps.createOpenVoice?(categoryId: string, name: string): Promise<string>` (optional members so existing fakes compile). Open = no permission overwrites except the bot's ManageChannels/MoveMembers. Roll back on failure as `createChannelSet` does.
- `class SaferoomVoice { constructor(deps: { db: DB; voice: () => VoiceOps | null }); ensureNight(nightId): Promise<void>; ensureGame(gameId): Promise<void>; closeGame(gameId): Promise<void>; closeNight(nightId): Promise<void>; retryLeftovers(): Promise<void> }`. Never throws (logs). Writes ids to the row immediately after creation. closeGame moves members of A/B to the meetup channel then deletes both; closeNight moves everyone to setting `discord_lobby_channel_id` (when set) then deletes all and the category. Names: category `Saferoom Night`, `Meetup`, `Game <n> · A`, `Game <n> · B`.

- [ ] Steps: failing tests with a fake VoiceOps (ensure twice → one create; closeGame moves then deletes; voice null → no throw, nothing written; a create failure leaves no id) → FAIL → implement → PASS → commit.

### Task 7: Runner

**Files:**
- Create: `src/saferoom/runner.ts`
- Test: `tests/saferoomRunner.test.ts`

**Interfaces:**
- `interface SaferoomDeps { db: DB; rcon: BoxRcon; release(serverId: number): Promise<boolean>; restart(server: ServerRow): Promise<boolean>; freed?: () => void; voice?: SaferoomVoice; logPublicAddress?: string; unregisterToken?: (t: string) => void; sleep?; now? }`
- `class SaferoomRunner { start(): void; stop(): void; tick(): Promise<void>; startNight(by: string, games: number): NightRow; addGame(nightId: number, serverId?: number | null): GameRow; endGame(gameId: number, reason): Promise<void>; closeNight(reason): Promise<void>; loadCampaign(gameId: number, slug: string): Promise<{ok: true} | {ok: false; error: string}>; setSide(steamid: string, side: Side | null, gameId?: number): Promise<void>; view(): SaferoomView | null }`
- `SaferoomView` (what the panel gets): `{ nightId, startedAt, password, games: { id, number, server: {id, name} | null, state: 'waiting' | 'setting_up' | 'lobby' | 'live' | 'between' | 'ended', campaign: string | null, map: string | null, connect: string | null, matchId: number | null, onTeams: {a: number, b: number}, a: Person[], b: Person[], unassigned: Person[], voice: { a: string | null; b: string | null } }[], meetup: string | null, voiceWarning: string | null }`.
- Tick every 10 s while a night is open (one `work` promise chain, never overlapping):
  1. Each game without a box: pick the lowest-`pick_order` free box (`wanted_server_id` first if free) via `holdBox`; on success run setup in the background: `restart` → `waitForStartup` → exec `'standard'` cfg verified (reuse `execVerified`: lift it from BookingRunner into a shared function in `src/serverSetup.ts` taking `(rcon, server, cfg, sleep)`) → `setupLines` + `logLines` + `placementLines` → set `ready_at`. No changelevel until the admin picks a campaign. Setup failure twice → `endGame(...,'lost')` + admin event.
  2. Each ready game: one rcon burst `['status', ...setupLines, ...placementLines]` (re-push); `parseStatusPlayers` → humans with a steamid64 → `seePeople`; `parseStatusMap` for the view. 0 humans → set/keep `empty_since`; ≥ `saferoom_empty_minutes` → `endGame(id,'empty')`. Any human → clear it.
  3. A game whose last match (by `saferoom_game_id`) went from live to completed since the last tick → `noteCampaignDone`.
  4. Night with no open games after at least one ended by `empty` → `closeNight('empty')`.
  5. `voice.ensureNight/ensureGame/retryLeftovers`.
- `setSide` writes, then pushes `placementLines` to that game's box at once (not waiting for the tick).
- `loadCampaign`: refuse while a match on that game is live (`'live'`); campaign must be in the registry, load on the box (`loadsOn` from runner.ts, export it), map valid; push placement, `changelevel <firstMapOf>`, sleep `MAP_SETTLE_MS`, verify with `status`; store campaign.
- `endGame`: abort a live match first (reuse `abortBookingGame` semantics: export a generic `abortMatch(db, matchId, now)` if `abortBookingGame` is booking-specific), `sm_pug_abort` as `sendAbort` does, say `[Saferoom] This game is closing. Thanks for playing!`, wait `GOODBYE_MS`, `sm_kick @humans "Saferoom Night is over for this server. Thanks for playing!"`, `voice.closeGame`, `CLEAR_LINES`, `release`, `store.endGame`, `freed()`.
- `closeNight`: endGame for each open game ('night'), `voice.closeNight`, `store.closeNight`.
- On construct: nothing in memory is needed; a restarted site resumes from the tables (a game with `server_id` but no `ready_at` re-runs setup).

- [ ] **Step 1: Failing tests** with a fake rcon (records lines, scripted `status` text) and fake release: allocation skips a held/busy box and waits when none is free, then takes one when freed (Review Focus 5); status with two humans + one `STEAM_ID_PENDING` + a BOT → two people (RF 4); empty for 15 min of fake clock → released and ended; endGame with a live match → match aborted before `release` is called (RF 2); a new runner on the same DB mid-night continues without creating a second setup for a ready game (RF 1); setSide pushes placement immediately; loadCampaign refused while live; first_side alternates after a completed match.
- [ ] **Step 2:** Run `npx vitest run tests/saferoomRunner.test.ts` → FAIL. **Step 3:** Implement. **Step 4:** PASS. **Step 5:** Commit.

### Task 8: Routes, settings, wiring

**Files:**
- Create: `src/routes/adminSaferoom.ts`
- Modify: `src/settingsSchema.ts` (two keys, group `'Saferoom Night'`), `src/server.ts` (construct runner like BookingRunner ~2600, `release` with `{ restart: true, forceRestart: true }`, `restart`, `freed: holdFreed`, voice from `bot?.transport?.voice`; register routes; `runner.start()`; stop on close)
- Test: `tests/adminSaferoomRoutes.test.ts`

**Interfaces (staff only via `makeRequireMod`, every write `logAdmin`):**
- `GET /api/admin/saferoom` → `{ view: SaferoomView | null, boxes: {id, name, free: boolean}[], campaigns: {slug, name}[] }` (campaigns = the PUG campaign pool `getCampaignPool` filtered to registry entries, non-mirror first).
- `POST /api/admin/saferoom/start` `{ games: number }`; `POST .../games` `{ serverId?: number }`; `POST .../games/:id/end`; `POST .../games/:id/campaign` `{ slug }`; `POST .../side` `{ steamid, side: 'a'|'b'|null, gameId? }`; `POST .../close`.
- Errors: 409 `night_open`, 409 `max_games`, 409 `live`, 404 no night, 400 bad input.

- [ ] Steps: failing route tests (non-staff 403; start then GET shows games; side change calls runner; close) → FAIL → implement → PASS → `npm run typecheck` → commit.

### Task 9: Admin panel

**Files:**
- Create: `web/src/routes/admin/SaferoomPanel.tsx`, `web/src/routes/admin/SaferoomPanel.test.tsx`
- Modify: `web/src/routes/admin/AdminLive.tsx:111` (render above BookingsPanel)

**Interfaces:** consumes the Task 8 API; polls GET every 3 s while mounted.

Layout (spec sketch): off state = "Start Saferoom Night" with a games count (1..max). On: password, meetup, [+ Add game] (optional box select, default Auto), [Close night] (confirm in-panel, no browser dialogs). Per game: box name, state, campaign select + [Load] (disabled while live), connect link copy button, onTeams "A 3/4 · B 4/4", Unassigned list each with [A] [B] (and a game select when several games), Side lists with [x] (back to unassigned), [End game].

- [ ] Steps: failing component tests (off state renders start; on state lists unassigned and clicking [A] posts `{steamid, side:'a'}`; Load disabled while live) → FAIL → implement (copy structure/styles from `BookingsPanel.tsx`) → PASS (`npx vitest run web/src/routes/admin/SaferoomPanel.test.tsx`) → commit.

### Task 10: Match page, match list, profile

**Files:**
- Modify: `src/routes/stats.ts` (`/api/matches` rows and `/api/matches/:id` gain `saferoom: { nightDate: string; game: number } | null`), `web/src/routes/MatchDetail.tsx` (a `SaferoomStrip`: label "Saferoom Night", text `<date> · Game <n> · not ranked`), the match list component that shows kind (label Saferoom), `src/playerQueries.ts` (`profileData` adds `saferoomMatches`: same shape as `matches`, `kind='scrim' AND saferoom_night_id IS NOT NULL AND state='completed'`, newest first, limit `PROFILE_MATCH_LIMIT`), `web/src/routes/Profile.tsx` (a "Saferoom Nights" list under previous matches, hidden when empty)
- Test: `tests/profileApi.test.ts`, `tests/matchKindAggregates.test.ts`, `web/src/routes/Profile.*.test.tsx`

- [ ] Steps: failing tests (a completed saferoom match: in `saferoomMatches`, NOT in `matches`, not in any profile total, leaderboard or SR; match detail returns `saferoom`; profile renders the section only when non-empty) → FAIL → implement → PASS → full `npm test` and `npm run typecheck` → commit.

### Task 11: End-to-end and rollout prep

- [ ] **Step 1:** Full suite: `npm test` and `npm run typecheck` on the runner box per the box-first rule (or locally if light). All pass.
- [ ] **Step 2:** Local end-to-end with the dev site + local test server (private MAPKIT/site config, cheats, HUD off, silent): start night (1 game) → box held, setup completes, password set; connect a test client → appears unassigned, held in spec with the welcome text; assign → moved; load a campaign → map changes; ready below 4v4 refused; end game → kicked, released, channels gone (Discord can be the dev fake). Record what was and was not exercised.
- [ ] **Step 3:** Write `docs/saferoom-nights.md` (owner runbook: how to run a night from the panel, what players see, limits).
- [ ] **Step 4:** Hand to the owner for the deploy call: web deploy (DB backup first, deploy lock, pug-deploy-verification) and pug-match 0.3.57 staged on idle boxes via stage-on-restart, verified `sm_pug_book_mode` exists on each box before 8 PM ET.
