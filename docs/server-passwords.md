# Server join passwords

Each game server has a standing join password: the `sv_password` it sits on when no match,
booking, practice lease or side game has set its own. Since 2026-12-04 the admin Live board
shows it per server (the **Join password** column, and the Test realm group) and lets an admin
change it. This page is how passwords work today, what the site does with its value, and the one
box change that would make the site's value hold.

Admin only throughout: moderators get 403 from both routes and never see the column. The value
is never in another response, a server log line, an audit row's detail or the admin feed (so
never on Discord).

## How passwords work today

References are to this repo (`pug`) and to `deploy` (the box config repo), as of 2026-12-04.

### The standing password comes from the box's secrets.cfg, on every map load

- `deploy/overrides/left4dead/cfg/server.cfg`: "the engine runs this on every map change"
  (line 1), and it ends with `exec local.cfg` (line 13).
- Each box's own `cfg/local.cfg` (for example `deploy/boxes/dallas/left4dead/cfg/local.cfg`
  line 8) runs `exec riverside/server.cfg` first.
- `deploy/overrides/left4dead/cfg/riverside/server.cfg` line 61: `exec secrets.cfg`.
- `secrets.cfg` is per box and never deployed (gitignored; `src/fleetWrite.ts` refuses to write
  it, `src/releaseStage.ts` refuses a staged cfg that sets `sv_password`). It holds
  `rcon_password` and `sv_password`, and on most boxes `tv_password`.
- `deploy/overrides/left4dead/cfg/server_startup.cfg` line 75 also runs `exec local.cfg`, last,
  at start-up.

So any `sv_password` set over rcon lasts until the next map load or restart, and then
`secrets.cfg` sets the box's own again.

### The per-match password, and how it survives map loads

- `src/orchestrator.ts:283` sets `sv_password "pug_<first 8 of the token>"` over rcon at setup
  (`serverPasswordFor`, `src/matchToken.ts`).
- `plugin/pug-match.sp:4469-4482` (`OnConfigsExecuted`) sets it again after every map's configs
  for a site-made match, because the map load above would otherwise wipe it (found 2026-09-16).
  Self-started matches keep the standing password.
- On release, `src/serverCleaner.ts:86` sends `exec secrets.cfg`, which puts the standing
  password back, and `confirmPassword` reads it back and raises an empty one to the admin feed.

Bookings (`src/bookings/runner.ts:300-310`, `plugin/l4d_booking.sp` `Apply()` on
`OnConfigsExecuted`), practice leases (`src/practiceLeases.ts:297,303`) and side games
(`src/sideGames.ts:265`, `plugin/pug-sidegame.sp`) do the same: set over rcon, and a plugin sets
it again after each map load.

### The SourceTV password column

`POST /api/admin/servers/:id/sourcetv` (`src/routes/admin.ts`) stores `servers.tv_enabled`,
`tv_port` and `tv_password`. It is never sent to the box: it is what the public spectate panel
shows (`src/spectate.ts:28-31`), and the staff overview carries it (`src/admin/matches.ts:62`).
The box's real `tv_password` lives in its `secrets.cfg`. The two are kept equal by hand.

### Channels from the site to a box

- rcon (every server row has `rcon_password`): what every password above uses.
- File writes through the release engine (`src/fleetWrite.ts`): managed files only, never
  `secrets.cfg`, and never the files in `SITE_OWNED` (`src/fleetTree.ts`).
- The balance writer (`src/balanceWriter.ts`) writes `cfg/pug_balance.cfg` through each box's
  addons transport (local, sftp or ftp). Nothing in `deploy` execs that file today.

There is no existing mechanism that would make a site-held standing password survive a map
load. `l4d_booking`'s `Apply()` does that for a booking, but setting `l4d_booking_password` also
turns on the booking's captain commands and allowlist, so it is not usable for an idle box.

## What the site does now

- `servers.idle_password` (TEXT, null when the site holds none), added by `openDb`.
- `GET /api/admin/server-passwords` and `POST /api/admin/servers/:id/idle-password`
  (`{ password }`; empty clears), admin only. Values are 3 to 32 characters of letters, digits,
  dot, dash and underscore: nothing the Source console splits or a quote could escape.
- On save, the value is set on the box over rcon only when that is safe: the server is idle, no
  match is configuring or live on it, and no booking, practice lease or side game holds it.
  `sv_rcon_log` is turned off around the set, because srcds logs every rcon command into the log
  stream the site reads. The box is then asked for `sv_password` and the save reports
  "set on the box" only if it reads back the same value. Otherwise the reply says it is saved
  and will be set at the next release.
- `POST /api/admin/servers/:id/idle-password/read` fills the site's value from an idle box's
  current `sv_password` (its `secrets.cfg` value), so the column can be seeded without typing.
- At every release, after `exec secrets.cfg`, the cleaner sets the site's value on the same
  fresh connection it reads the password back on (`src/serverCleaner.ts`).
- `idlePasswordFor(db, serverId)` in `src/serverPasswords.ts` is the one reader, for a later
  Playtest entry that shows a test realm's connect line to cleared players.

## What is still needed for it to stick (box side, for review)

Without a box change, the site's value holds from a save or a release until the next map load,
and then `secrets.cfg` puts the box's own back. Two ways to fix that:

1. **Recommended: a site-written cfg run after secrets.cfg.** One fleet-wide line in
   `deploy/overrides/left4dead/cfg/riverside/server.cfg`, directly after `exec secrets.cfg`
   (line 61): `exec pug_password.cfg`. A missing file is harmless (srcds says it could not find
   it). The site would then write `cfg/pug_password.cfg` (one line, `sv_password "<value>"`) on
   each save, through the same per-box transport the balance writer uses, and add it to
   `SITE_OWNED` so a release never overwrites it. That writer is not built yet: it does nothing
   until the line above exists. Map loads and restarts then keep the site's value, and the
   match, booking, lease and side game plugins still override it after configs, as today.
2. **No code: keep secrets.cfg in step by hand.** When an admin changes a password on the site,
   edit that box's `secrets.cfg` `sv_password` line to the same value.

Either way the box keeps `rcon_password` in `secrets.cfg`; only `sv_password` moves.
