# pug-match: SourcePawn plugin

Server-side counterpart of the `pug-web` orchestrator (`src/orchestrator.ts`).
It runs on the L4D1 server, layered on Rotoblin-AZMod, and handles match
intake over RCON, roster enforcement, per-map score + per-player stat
capture, live-view `LogToGame` lines, and the authoritative `sm_pug_dump`
response. All state is keyed by SteamID64 (reconnect-safe) and survives map
transitions. A match spans a campaign minus its finale.

Two reporting channels, per the sub-project 2 design spec:

- **Live view (lossy):** UDP `logaddress` lines via `LogToGame`, parsed by
  `src/logParse.ts`.
- **Authoritative (reliable):** RCON response body via `PrintToServer` inside
  `RegServerCmd` handlers, parsed by `src/dumpParse.ts`.

## Starting a match from in-game: `!load_4v4p`

The normal flow is backend-driven: the website allocates a match and pushes it
to the server over rcon. `!load_4v4p` is the reverse, for when everyone is
already in the server and nobody wants to go queue on a website.

    !load_4v4p          (in chat, needs ADMFLAG_CHANGEMAP)

It snapshots everyone currently on a team (survivors become pug team `a`,
infected become `b`), captures their in-game names, invents a token, announces
the roster over the `logaddress` feed, starts a match-named demo, and execs the
ranked config. The backend materialises the match and hands back the id it
allocated via `sm_pug_setid`.

Difference from a backend-driven match, deliberate:

- **The match id is 0 until the backend assigns one.** The plugin cannot invent
  it, because `matches.id` is an autoincrement the backend owns.

No match, self-started or not, kicks a non-rostered player. `Timer_TeamLock`
places the rostered eight on their correct sides; anyone else stays,
unscored, and may spectate. From 0.3.49 a backend match (a site PUG or a
tournament game, with the team lock on) also keeps them in spectator: a
non-rostered human who takes a side (engine auto-assign, `jointeam`, `!sur`,
`!inf`) is moved back a frame later, swept every team-lock tick and once the
roster lines stop, and is never rostered at go-live (`RosterLateJoiners` runs
for self-started games only). Booked scrims and other self-started games are
unchanged.

Refuses cleanly when a match is already configured, when nobody is on a team,
or when more than `MAX_ROSTER` (8) players are on teams.

## RCON commands

| Command | Arg grammar | Notes |
|---|---|---|
| `sm_pug_match` | `<matchid> <token> <campaign>` | Starts match intake. Resets all match state, arms the roster. |
| `sm_pug_roster` | `<steamid64>:<a\|b>` | Call once per player (×8). Team letters are lowercase `a`/`b`; convention: team `a` starts as survivors on map 1. |
| `sm_pug_dump` | `<token> [nonce]` | Authoritative match record over the RCON response body. Idempotent, so it is safe to call more than once. `nonce` (1 to 32 hex digits, 0.3.3 and later) is echoed on the DUMP and END lines. |
| `sm_pug_abort` | `<token> [teardown [<map>]]` | End the match. Plain form: reset plugin state, nothing else (the routine post-report call). With `teardown`: announce in chat, ask Rotoblin for an unpause and wait up to 10 s for it, kick every human (bots and SourceTV stay), then `ForceChangeLevel(<map>)` once the kicks have landed. Logs `PUG <token> PROBLEM code=unpause_timeout` if the game never unpaused. The backend sends the teardown form from the release path for abandon, no-show and admin abort; never for a clean finish. |
| `sm_pug_status` | none | Full current plugin state over the RCON response body. Takes no token deliberately, since the moment you most want it is when setup went wrong and you do not trust your own idea of the token. Read-only, safe at any time. |
| `sm_pug_setid` | `<token> <matchid>` | Backend assigns the match id for a **self-started** match. Keyed by token, because the id is exactly what the plugin does not know and so cannot be asked for. |
| `sm_pug_leave` | `<token> <steamid64> hold\|release\|add <seconds>\|end` | 0.3.4 and later. Admin control of one rostered player's reconnect allowance, sent by the website's live board. `hold` freezes it (dropped players only) until `release`, their return, or `sm_pug_leave_hold_max`; `release` is idempotent; `add` grants 1 to 3600 more seconds to anyone rostered, connected or not, capped so the allowance never exceeds an hour; `end` zeroes it so the ordinary ABANDON path fires within a second (dropped players only). Answers `PUGOK leave steamid=<id64> absent=<0\|1> remaining=<s> held=<0\|1> hold_left=<s>` or `PUGERR <reason>`, then echoes the state on the log stream. Backend matches only: refused with `PUGERR leave tracking is off` for a self-started match. |
| `sm_pug_resume` | `<matchid> <token> <firstmap> <a\|b> <nextseq> ["<stop map>"]` | 0.3.19 and later; the stop map is 0.3.29 and later (an older plugin ignores it). Crash recovery and the staff chapter replay: rebuilds a booking game as Pending and self-started, followed by `sm_pug_resume_map`, `sm_pug_roster "<id64>:<a\|b>:<joinedmap>"` lines and `sm_pug_resume_commit`. The stop map is the one `sm_pug_match` was given (a tiebreak's one map, a stage's chapter count). From 0.3.29 a resumed game on a tournament box (`sm_pug_tournament 1`) keeps its disconnect handling (pause, team reconnect pool, forfeit, emergency sub); any other resumed game stays untracked. |
| `sm_pug_sub` | `<token> <out64> <in64>` | 0.3.25 and later. The site's answer to a captain's `!sub` on a tournament box (`sm_pug_tournament 1`). The outgoing slot keeps its stats and is marked out (never placed by the team lock, no reconnect clock, no `!gg` vote); the sub is rostered on the same team from the maps finished so far (or gets their old slot back) and the team lock places them within two seconds. Answers `PUGOK sub out=<id64> in=<id64> slot=<n>`, `PUGOK sub already` for a sub already in place, or `PUGERR <reason>`. |
| `sm_pug_adminpause` | `<token> on\|off ["by"]` | 0.3.25 and later. The staff freeze from the Events desk: `on` freezes the game (a Rotoblin pause now, or at the next go-live) that only staff lift, `off` lifts it; `"by"` is the name said in chat. Every change is echoed as a signed `PUG <token> ADMINPAUSE state= by= cause=` line. Answers `PUGOK adminpause=<state> frozen=<0\|1>`. |
| `sm_pug_forfeit` | `<token> <a\|b>` | 0.3.26 and later, tournament box only. Staff ruled that this pug team forfeits the game (the Events desk's Forfeit the game). The game ends as a `!gg` does, with `forfeit=<team> forfeit_why=staff` and the other team as `winner=`. Answers `PUGOK forfeit team=<x>`, `PUGOK forfeit team=<x> already`, or `PUGERR <reason>`. |
| `sm_pug_series` | `<matchid> <game> <prev a> <prev b> ["<name a>" "<name b>"]` | 0.3.49 and later. Game 2 (or later) of a total-score series: what the earlier games scored and the two team names, already in THIS game's pug-team order (a is the team on pug side a of this game). Display only, never added to a score: at every first-half go-live and on `!series` the box prints the earlier games, the total with this game so far and the gap. Latches onto the pending match like `sm_pug_carry`. Answers `PUGOK series game=<n> a=<x> b=<y>` or `PUGERR <reason>`; an older plugin answers `Unknown command`. |

`sm_pug_dump`, `sm_pug_abort`, `sm_pug_leave`, `sm_pug_sub`, `sm_pug_adminpause` and `sm_pug_forfeit` all check `<token>` against the
token set by the most recent `sm_pug_match` and reply `PUGERR bad token` if it
doesn't match.

## Cvars

Both default to production behaviour. They exist so the plugin can be exercised
without eight people in the server.

| Cvar | Default | Notes |
|---|---|---|
| `sm_pug_min_orient` | `3` | Rostered players that must agree before the pug-team/side mapping moves. Set to `1` on a test instance to drive a match solo. |
| `sm_pug_debug` | `0` | `1` logs orientation flips, team-lock moves, score reads and attribution to the SourceMod log. |
| `sm_pug_config` | `pug_match.cfg` | Config `!load_4v4p` execs. `pug_match.cfg` execs the pinned ruleset (`rotoblin_pug_4v4.cfg`, a clone of hardcore 4v4), loads `skill_detect` as a data source, and restores `sm_pug_min_orient 3`. Changing this changes the rules under every rating earned from here on. |
| `sm_pug_record_demos` | `1` | `1` stops `tv_autorecord`'s file and records `pug_<token>_<ordinal>_<map>.dem` for each map of a match, so the demo is linked to the match by name rather than guessed at by timestamp. |
| `sm_pug_end_kick` | `1` | 0.3.24 and later. `1` kicks everyone a few seconds after a backend match ends, so a queue PUG empties the box. `0` keeps everyone on; the site pushes `0` on a tournament box, which plays the next game of a series on the same server, and back to `1` when it releases a booked box. |
| `sm_pug_tournament` | `0` | 0.3.25 and later. `1` is a tournament box, set by the site's booking runner with a tournament booking and back to `0` when it ends. Turns on `!sub` (between chapters), `!admin` as a staff call with a freeze only staff lift, and `!lift` (admin command `sm_pug_lift`, `ADMFLAG_GENERIC`), and from 0.3.26 `!tech <reason>` and `!flag [note]`. From 0.3.49 `!gg` is refused there ("Forfeiting is off in tournament matches.", GG `reason=tournament`); staff can still rule a forfeit with `sm_pug_forfeit`. `0` leaves `!admin` to SourceMod's admin menu and `!sub` is plain chat. |
| `sm_pug_leave_budget` | `300` | Seconds each rostered player may spend disconnected over a whole backend match before it ends as an abandon. `0` disables leave tracking. The backend sets it at match setup from the `leave_budget_seconds` setting. |
| `sm_pug_leave_autounpause` | `1` | `1` unpauses on a 10 second countdown once every disconnected player is back. `0` makes both teams type `!ready`. Set at match setup from `leave_auto_unpause`. |
| `sm_pug_leave_hold_max` | `1800` | 0.3.4 and later. Longest an admin hold (`sm_pug_leave ... hold`) may freeze one player's allowance. The hold releases itself after this and says so, so a release that never arrives cannot pin a server paused. Set at match setup from `clock_hold_max_minutes`. Bounds 10 to 7200; the low bound exists so the ceiling can be tested in under a minute. |
| `sm_pug_tech_limit` | `0` | 0.3.26 and later; the site pushes it from the stage's ruleset to a tournament box and resets it when the booking ends. Technical pauses each team may call per game. `0` turns `!tech` off. While the pause is still technical, the calling team's `!ready` alone ends it, except while a player is reconnecting: then the caller's `!ready` is an ordinary ready and both teams must ready. Once it has run over into a tactical pause, both teams ready as usual. |
| `sm_pug_tech_seconds` | `300` | 0.3.26 and later; pushed and reset as above. Technical time each team has per game. Past it the pause uses the team's tactical pauses, then unpauses. |
| `sm_pug_dc_team_seconds` | `0` | 0.3.26 and later; pushed and reset as above. Reconnect seconds each team has per game on a tournament box. At zero the team forfeits the game with `forfeit_why=disconnect`. `0` leaves tracking to `sm_pug_leave_budget`. |
| `sm_pug_sub_emergency` | `0` | 0.3.26 and later; pushed and reset as above. `1` lets a captain `!sub` a disconnected player mid-chapter while the game is paused for them. |
| `sm_pug_sub_charge` | `0` | 0.3.26 and later; pushed and reset as above. Seconds of reconnect time an emergency sub costs. Never forfeits by itself. |
| `sm_pug_admin_cooldown` | `180` | 0.3.26 and later; pushed and reset as above. Seconds between two `!admin` calls of one player. `/mod` keeps 180. |

Debug output goes to the SourceMod log, not the `logaddress` stream, because the
UDP grammar is parsed by `src/logParse.ts` and free-text lines there would be
noise at best and mis-parses at worst. Read it with:

    tail -f addons/sourcemod/logs/L<date>.log

## Testing this alone

Roughly eight of the eleven checklist items below need only you. Roster yourself
plus placeholder SteamID64s that never connect; the roster does not have to be
full for the plugin to arm.

**Solo, unmodified:** items 1, 2, 3, 4, 5, 9, 10, 11. That is the whole RCON
contract, non-rostered clients staying unscored, the UDP line format, the dump
grammar and its idempotency, abort, and heartbeats. `sm_pug_status` after each
step tells you what the plugin thinks happened.

**Needs `sm_pug_min_orient 1`:** items 6 and 8, the score attribution and the
cross-map relabeling case. The orientation vote at `Timer_TeamLock` normally
needs three rostered players agreeing, and bots cannot help because the vote only
counts clients matched to a roster slot by SteamID64. With the threshold at 1 you
can drive a full versus round with bots and verify that scores land on the right
pug team across a map change, which is the riskiest logic in the plugin.

**Genuinely needs people:** item 7 (team lock fighting a real mid-round swap) and
a true 4v4 run of items 6 and 8. Solo testing proves the mechanism; it does not
prove the vote itself, since you are the only voter.

Set the threshold back to 3 before any real match.

## Wire grammars

### Live view: UDP `logaddress` lines (`src/logParse.ts`)

```
PUG <token> MATCH_START map=<map>
PUG <token> MAP_RESULT map=<map> a=<n> b=<n>
PUG <token> SCORE_CHECK map=<map> pug=<a>,<b> l4dscores=<a>,<b> engine=<x>,<y> engine_map=pug|slot carry=<a>,<b> first=a|b|none
PUG <token> SCORE_SEED map=<map> l4dscores=a|b pug=a|b|none totals=<a>,<b>
PUG <token> ROUND_PARTS map=<map> half=1|2 score=<n> comp=<n> dist=<n> hb=<n> mult=<n> mapmult=<x.xxxx>|unknown [mapbits=<int>] rule=std
PUG <token> HEARTBEAT
PUG <token> PLAYER steamid=<id64> event=connect|disconnect
PUG <token> LEAVE steamid=<id64> remaining=<s> [held=0|1 hold_left=<s> auto=0|1]
PUG <token> RETURN steamid=<id64> remaining=<s>
PUG <token> ABANDON steamid=<id64>
PUG <token> MATCH_END a=<n> b=<n> winner=a|b|draw
```

`SCORE_CHECK` (0.3.50 and later) follows each `MAP_RESULT`: this plugin's
totals including the map (plus any carried game-1 score, which is also in
`carry=`), l4dscores' campaign pair as read at the half-2 round end, and the
engine's campaign pair, in pug-team order when the logical-team mapping is
known (`engine_map=pug`) or as logical teams 1 and 2 (`engine_map=slot`).
`first=` is the team l4dscores sends out first next map. `SCORE_SEED` is sent
when l4dscores' next-map order overrides this plugin's totals (the LogError in
SeedNewMapSides). The site alerts staff on a SCORE_SEED, and on a SCORE_CHECK
whose l4dscores pair differs from `pug=`; the engine pair is only reported
(src/scoreCheck.ts). An older site ignores both lines.

`ROUND_PARTS` (0.3.51 and later) follows each ROUND_END whose score was read:
the raw half score and the netprops the engine computed it from
(m_iVersusCompletion, m_iVersusDistance, m_iVersusHealthBonus,
m_iVersusSurvivalMultiplier), read in the same frame, plus the map's
VersusModifier from the mission file (`mapbits=` is its float32 bit pattern;
`mapmult=unknown` when no mission file lists the map or two disagree). The site
recomputes the score with the engine's formula when `rule=std` and alerts
staff on a difference. An older site ignores the line.

`LEAVE` is sent when a rostered player really disconnects, and again (0.3.4 and
later, with the bracketed keys) whenever an admin changes that player's clock
with `sm_pug_leave` or the hold ceiling releases it (`auto=1`). The bracketed
keys are optional on purpose: a backend older than the plugin ignores them, and
a plugin older than the backend never sends them. `RETURN` is also what
`sm_pug_leave ... add` echoes for a player who is connected.

Tournament box lines (0.3.26):

```
PUG <token> TECH event=<start|end|over|flag> id=<unix second it began> team=<a|b> cause=<call|disconnect> by=<steamid64|none> used=<s> budget=<s> [tactical=<n>] text=<free text>
PUG <token> SUB ... emergency=1
PUG <token> MATCH_END ... forfeit=<a|b> forfeit_why=<disconnect|staff>
PUGCALL ... reason=tech target=none ...
```

- `TECH` (0.3.26, tournament box): a technical pause of pug team `team`
  (`cause=disconnect`: the leave module's pause, and `used`/`budget` are the
  team's reconnect time; else technical time). `over`: technical time ran out;
  `tactical` is the team's tactical pauses left after the charge (the pause ran
  on as a tactical pause), `-1` when it had none and the game unpaused; the key
  is absent when the tactical budget is off (`sm_pug_pause_limit 0`, unlimited)
  and the pause ran on as a tactical pause. `flag`: `by` flagged it, `text` is their
  note. `text=` runs to the end of the line.
- `SUB ... emergency=1` (0.3.26): a mid-chapter sub for a disconnected player.
- `MATCH_END ... forfeit=<a|b> forfeit_why=<...>` and the dump's
  `END ... forfeit=<a|b> forfeit_why=<...>` (0.3.26): a forfeit that is not a
  `!gg`; `winner=` is then the other team whatever the score. A `!gg` carries
  no `forfeit_why`.
- `PUGCALL ... reason=tech target=none ...` (0.3.26): `!flag` on a tournament
  box.

Self-started matches (`!load_4v4p`) emit one more burst, once, up front:

```
PUG <token> MATCH_CREATE map=<map> players=<n>
PUG <token> MATCH_ROSTER steamid=<id64> team=a|b name=<rest of line>
PUG <token> MATCH_CREATE_END players=<n>
```

Two constraints that are easy to break and silent when broken:

- **`name=` must stay LAST on its line.** In-game names contain spaces and can
  contain `=`, so the backend takes the entire remainder of the line as the
  name rather than splitting on whitespace.
- **The token must be exactly 32 lowercase hex characters.** `src/logParse.ts`
  pins `/^[0-9a-f]{32}$/`, so a shorter token makes every line unparseable with
  no error anywhere.

These three are the only lines the backend will accept for a token it has never
seen, and only from the game server's own source address: they are the ones
that cause database writes, so `src/logListener.ts` pins the source. Everything
else stays gated on a registered token, so a spoofed `MATCH_END` cannot invent
a score.

### Balance inventory and per-round data

```
BALANCE half=<1|2> part=<0..> <item> <item> ...
BALANCE_END half=<1|2> parts=<N> items=<M>
ROUND_STAT half=<1|2> steamid=<17 digits> <key>=<int> ...
ROUND_STATS_END half=<1|2> players=<N> sd=<0|1>
ROUND_MARK half=<1|2> kind=<panic|finale_start|finale_radio> t=<ms>
```

Item keys on a `BALANCE` line carry a one-letter prefix so they can never
collide with `half` or `part`:

- `c:<cvar>=<value>`: a watched cvar's current value
- `x:<cvar>=missing`: a watched cvar that does not exist on this server
- `p:<plugin file relative to plugins/>=<size>.<fnv hex8>`: a RUNNING plugin
- `f:<path relative to the game dir>=<size>.<fnv hex8>` or `=missing`
- `d:<dir relative to the game dir>=<file count>.<fnv hex8>`: all files with
  the listed extension, names sorted, each name and that file's cached
  `<size>.<fnv hex8>` value folded into one hash

Values and keys are percent-encoded for exactly two characters: `%` becomes
`%25` and space becomes `%20`. Nothing else is encoded.

`BALANCE` is emitted at every go-live with the server's watched cvars and a
static inventory (running plugins, listed files, listed directories) scanned
and cached at map start, so the backend can tag the round with a patch and
spot drift between servers.

### Authoritative: RCON `sm_pug_dump` response body (`src/dumpParse.ts`)

```
DUMP match=<id> skilldetect=0|1 [nonce=<hex>] state=pending|live|ended
MAP map=<m> a=<n> b=<n>              (one per completed map, in order)
STAT steamid=<id64> team=a|b joined_map=<n> sidmg=<n> sikill=<n> ck=<n> ff=<n> rev=<n>   (one per roster slot)
SKILL steamid=<id64> <key>=<n> ...   (one per roster slot)
END winner=a|b|draw a=<total> b=<total> [nonce=<hex>] state=pending|live|ended
```

`nonce=` and `state=` are 0.3.3 and later. The backend sends a fresh nonce with
every pull and, when the answer echoes it, reads the LAST block that carries it
(an rcon response also holds whatever else reached the console) and completes
the match only on `state=ended`: the dump answers in any state, and the
`MATCH_END` line that triggers the pull is UDP. An answer with no nonce is an
older plugin and is read as it always was, first DUMP to first END.

Both grammars are emitted from single central helpers in `pug-match.sp`
(`EmitPug` for the live view, `DumpLine` for the dump) so the wire format
lives in one place. Any change here must be mirrored in `src/logParse.ts` /
`src/dumpParse.ts` and vice versa.

### Signed log lines (`pug-logauth.inc`, `src/logAuth.ts`)

Every line above is a UDP datagram, and the backend admits the token-less kinds
(`L4DC`, `L4DL`, `L4DM`, `PUGNET`) on the sender's address alone, which is the
thing a spoofer forges. The token on a `PUG` line is little better: it crosses
the same cleartext stream. This engine has no `sv_logsecret`. So a server that
has been given a secret signs every line it logs:

```
<the line as before> lseq=<boot>.<n> mac=<8 hex>
```

- `mac` is the first four bytes of HMAC-SHA1(secret, everything before ` mac=`).
  The key is the secret's own characters. `pug-hmac.inc` is that in plain
  SourcePawn; `tests/logauth_vectors.sp` holds it and `node:crypto` to one table
  of vectors (`./test-logauth.sh`, `tests/logAuthVectors.test.ts`).
- `n` counts signed lines for the whole server, across all four plugins; `boot`
  is when this srcds process first loaded one of them. A line from an earlier
  boot, or a counter already seen, is a replay. Both live in ConVars
  (`sm_pug_log_boot`, `sm_pug_log_seq`) because those outlive a plugin reload
  and die with the process, which is the lifetime wanted. `boot` rides on every
  line so that a lost datagram cannot leave a restarted server refused.
- `lseq`, not `seq`: EVENT and CHAT already carry a per-match `seq=`.
- The secret arrives as `sm_pug_log_secret <hex>` over rcon (FCVAR_PROTECTED),
  pushed by the backend at every match set-up, with `sm_pug_setid`, and from the
  admin server panel. The backend turns `sv_rcon_log` off around that one
  command, because srcds logs rcon commands onto this same stream. The plugins
  keep it in `data/pug_logauth_<hostport>.txt`, so a restarted server signs from
  its first line. With no secret, lines go out exactly as they always did.
- The engine's own `entered the game` line cannot be signed. It is honoured
  from the pinned source address only, and all it can do is clear a signon drop.

The backend strips the trailer before the grammar sees the line, and decides
per server (`servers.log_auth`): `off` believes everything as before, `log`
counts failures and believes them anyway, `enforce` drops them. A valid
signature also says which server a line came from, which address and port
cannot always (two srcds on one machine).

Roll-out, one server at a time, web first:

1. Deploy the web app. Nothing changes: every server is `off` with no secret.
2. Admin, Matches, Servers, "Log signing": **Set up**. A secret is generated
   and pushed. Old plugins answer "Unknown command" and carry on unsigned.
3. Stage the four new plugins on that server while it is empty, then **Push
   again** (the cvar exists only once one of them has loaded).
4. Set the mode to **log** and play a match. `unsigned` should stop climbing
   and `bad` and `replayed` should stay at zero.
5. Set the mode to **enforce**.

Back out: set the mode to `off`. To stop a server signing altogether, run
`sm_pug_log_secret ""` on it, which also removes the file.

## Build

### Locally, via wine

```
./build.sh
```

Copies `pug-match.sp` into the Rotoblin-AZMod scripting tree (spcomp under
wine breaks on absolute Unix paths, so it must compile with relative paths from
inside that directory), compiles with that tree's `spcomp.exe` and its
`include/`, copies `pug-match.smx` back into `plugin/`, and cleans up the
tree via a `trap` on exit. Must end with `Code size: ...` and 0 errors.

### On the server

Same idea as the `l4d_clipvis` workflow (see
`/home/volence/l4d/archive/l4d_clipvis/NEXT.md`'s "Build loop" section): copy the
`.sp` up, compile in place with the server's own `spcomp`, then install the
resulting `.smx`. Gate the install on the compile actually succeeding so a
failed build doesn't silently leave the previous binary running:

```
scp plugin/pug-match.sp root@45.32.199.85:/tmp/
ssh root@45.32.199.85 'cd /path/to/scripting \
  && cp /tmp/pug-match.sp . && rm -f /tmp/pug-match.smx \
  && ./spcomp pug-match.sp -o/tmp/pug-match.smx \
  && install -o l4d -g l4d -m 644 /tmp/pug-match.smx ../plugins/pug-match.smx'
```

Then sync the built `.smx` back into `deploy/overrides/.../plugins/` (see
Install below) or a later redeploy will overwrite the server copy with an
older build.

## Install

The compiled `pug-match.smx` (never the `.sp`) belongs at:

```
deploy/overrides/left4dead/addons/sourcemod/plugins/pug-match.smx
```

`deploy.sh` (in `/home/volence/l4d/deploy/`) rsyncs `overrides/` onto the live
box.

**Do not run `deploy.sh`, or otherwise push this plugin to the server, while
the server is in use.** Staging this plugin means new RCON commands,
event hooks, and a repeating team-lock timer running live; treat it as a
maintenance-window change, not a hot deploy.

## Staging and testing

    ./build.sh            # compile (wine + the Rotoblin tree's spcomp)
    ./stage.sh --solo     # install/reload on the box, set solo-test cvars

`stage.sh` deliberately does not use `deploy/deploy.sh`, which rsyncs every
override and restarts the service. SourceMod loads a plugin on a running server,
so staging copies one file and calls `sm plugins load`: no restart, no map
change, nobody kicked. It refuses to run while players are connected unless you
pass `--force`.

**The plugin is inert until a match is configured.** Every hook early-returns at
`MS_None`, including `OnClientPostAdminCheck`, so it is safe to leave installed
on the casual server between test sessions. The only things running are two
timers that return immediately.

Step-by-step runbook with copy-pasteable RCON: `plugin/TESTING.md`.

## Manual staging checklist

For the joint session, once the server is free. Run `sm_pug_status` between
steps and turn on `sm_pug_debug 1` for the whole session: together they turn "it
didn't work" into a specific line.

1. Compile on server, install to `plugins/`, `sm plugins list` shows
   `pug-match`.
2. RCON `sm_pug_match 999 testtoken no_mercy` + 8 `sm_pug_roster` lines (use
   real friends' steamid64s) → `PUGOK` responses.
3. Non-rostered player joins → not kicked, stays a spectator.
4. Rostered players join → placed on their teams; `PLAYER ... event=connect`
   lines reach the backend UDP listener (capture the real line format, research
   item #1, and pin `logParse.ts` tests with it).
5. Ready-up → live → `MATCH_START` line.
6. Play a map both halves → `MAP_RESULT` with plausible a/b scores; verify
   against scoreboard.
7. Deliberately swap a player mid-round → lock timer moves them back within
   ~4s.
8. Second map: verify scores still attribute to the right pug teams (the
   cross-map relabeling case, the plan's biggest risk).
9. On finale load → `MATCH_END`; `sm_pug_dump testtoken` over RCON returns
   full DUMP/MAP/STAT/END; run it twice (idempotent).
10. `sm_pug_abort testtoken` → `PUGOK aborted`; after the abort, roster
    enforcement stops and rejoining players are no longer placed on teams.
11. Heartbeats arrive every 30s throughout.

## `l4d_booking`

`l4d_booking` holds a booked server's private `sv_password`, `tv_password`
and ready-up line across map changes (plan 4a). Build with
`./build-booking.sh`. It must be loaded on every pool box before bookings
are opened to anyone: setup refuses a box without `l4d_booking_version`.

1.1.0 adds the booking's captain commands. The site lists the booking's
captains (SteamID64s of the managers of a confirmed side) in
`l4d_booking_captains`. While `l4d_booking_password` is set, a captain's
`!nextmap [text]`, `!stay`, `!end` and `!extend` (and, since 1.3.0,
`!addcampaign [name]`) in chat go out as a signed
`PUGBOOK` line (through `pug-logauth.inc`, the same signing `pug-match` and
`l4d_tvwatch` use):
`PUGBOOK event=cmd cmd=<nextmap|stay|end|extend|addcampaign> steamid=<id64> arg=<text>`,
`arg=` last and at most 64 characters, with `"`, `;` and line breaks removed.
Anyone else typing one of those commands gets "Only a captain can do that."
in chat; the chat line itself is never hidden. The plugin's captain list is
only a courtesy filter, not an admission control: the site re-checks every
command against its own idea of who is a captain. `sm_booking_cmd
<steamid64> <cmd> [arg...]` emits the same line without the captain check,
for testing and staff.

1.2.0 lets a booked server in only to its people and staff (plan 4b2). The
site pushes the allowlist (each side's players, ringers and approved
spectators, plus staff) as `sm_booking_allow_begin`, then
`sm_booking_allow_add <id64> [id64...]` lines (ids that are not 17 digits
are skipped), then `sm_booking_allow_commit`, which swaps the staged list in
whole and lifts any block on an id now on it. A begin with no commit leaves
the last committed list in force. Nothing is enforced until
`l4d_booking_password` is set and a list has been committed. Bots, SourceTV
and SourceMod admins are never checked.

Anyone else who joins gets `l4d_booking_grace` seconds (default 60). Every
captain is told `[Booking] <name> joined and is not on the booking. Type
!allow <name> within <n> seconds to let them play as a ringer.`; a captain's
`!allow <name>` (case-insensitive substring, exactly one waiting player)
adds them at once and sends
`PUGBOOK event=cmd cmd=allow steamid=<captain> arg=<target id64> <name>`.
When the grace runs out they are kicked and blocked for `l4d_booking_block`
minutes (default 30, 0 for none); a blocked id is kicked on connect. A grace
whose player left before it ran out still ends in a block, so leaving and
rejoining cannot buy a fresh one. Grace and block are kept per SteamID64 and
survive map changes. `sm_booking_status` prints whether the box is booked,
whether a list is loaded, its size, the staged size (-1 when none), and each
running grace and block with its time left; it never prints the ids.

1.2.1: when the site refuses an `!allow` (the booking rules say no, the
sender is not a captain of a confirmed side, or the booking is winding down)
it sends `sm_booking_allow_refuse <id64>`, which takes the player back off
the active list and, if they are still connected and not exempt, starts
their grace over with the notices of a fresh connect. A captain's `!allow`
on a box without its log secret adds nobody and says `[Booking] The site
cannot hear this server right now; use the booking page.`, leaving the grace
running. Emptying `l4d_booking_password` clears the active list, the loaded
flag, every grace and every block. `l4d_booking_grace` is at least 15
seconds, the site setting's own minimum. A client whose SteamID is not yet
known is let through on purpose; `sv_password` still keeps out anyone the
booking did not give it to.

1.3.0: a booking is a number of campaigns, and +1 campaign replaces Extend.
A captain's `!addcampaign [name]` goes out as
`PUGBOOK event=cmd cmd=addcampaign steamid=<id64> arg=<name>` (`arg=` empty
without a name, sanitized like every other arg); the site adds one campaign
to the booking and appends a named one to its playlist, matching the name
the way `!nextmap` does. `!extend` is kept and still emits `cmd=extend`,
which the site treats as `!addcampaign` with no name.
`sm_booking_cmd <id64> addcampaign [name]` emits the same line.
