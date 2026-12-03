# Health-run scoring: design

Date: 2026-11-18. Author: Malevolence (with Claude). Status: draft for owner approval.

**Superseded 2026-12-02 by rule hr2:** `2026-12-02-health-run-scoring-hr2-design.md`. The rule here (hr1) ran in
shadow from 2026-11-18; its `rule = 'hr1'` rows stay in `match_round_alt` as history and the admin page still shows
them. Everything hr2 does not restate (health stores, the ledge clamp, the tank window, shadow isolation) is still
as written here.

Explainer for players (same idea, no implementation detail): https://claude.ai/artifact/E6jCXJRzE4pWHqaVDp7Dix

## Intent

Today almost all of a versus map's points come from reaching the saferoom. In 572 completed Season 0 PUGs a
typical wiped half scored 63, a half with four survivors in scored 804, and two teams that both wiped on the same
map were typically 5 points apart. How far a team got and how healthy it stayed are close to worthless unless it
makes the door, and on hard maps (Ranchhouse: 13 to 17% make rate) one lucky make decides the match.

Health-run scoring pays for staying healthy across the whole map, for beating the tank, and for reaching the
saferoom, all on one measure of health. It should reward what a team actually did, stay simple enough to explain
in a paragraph, and close the known tricks in today's bonus (a survivor on 1 health scores more after being downed
and picked up).

The owner wants it tried without risk first: computed in the background of every ranked match, visible to players
who ask for it, reviewable by admins, and only later switchable on for real test games.

## Goals

1. A scoring rule ("the rule", version `hr1`) defined precisely enough to implement once and recompute anywhere.
2. Stage 1, shadow: every match on our servers computes the rule alongside the real score. The real score, the
   winner, SR, the win chance model, `!health` and `!gg` are untouched.
3. Two player commands: `!healthalt` shows the current half's breakdown under the rule, and `!scoresalt` shows
   every round's scores under it.
4. An admin page that lists matches with real and alt scores side by side and the walking / tank / door split.
5. Raw components logged so other weights can be tried on the site without touching the servers again.

## Non-goals (this design)

- Stage 2 (a server switch that makes the rule the real score in unranked test games, chat lines when points
  land, a rebuilt `!health` panel, an opt-in `!scorehud` panel) and stage 3 (ranked switch at a season start,
  win chance retrain, `!gg` limits, site displays). They are outlined at the end so stage 1 does not block them,
  and each gets its own design before it is built.
- Changing the game's round-end score screen. It already disagrees with our multipliers and the owner accepts that.
- Individual credit. Every number is a team number.
- Finales. We do not play them.

## Anti-goals

- Any change to what a ranked match records as its score or winner while in shadow.
- A second source of truth for SR. SR-affecting data still comes only from `sm_pug_dump` as today.
- A rule players cannot check by hand from what `!scoresalt` prints.

## The rule (hr1)

### Stored health per survivor

Each survivor has three stores. Points = solid + 0.25 x pills + 0.25 x revives.

| Store | What counts | Weight | Max |
|---|---|---|---|
| Solid | permanent health (`m_iHealth` while standing) | 1.0 | 100 |
| Pills | temp health that came from pills, plus 50 for a bottle held in slot 4 | 0.25 | 12.5 from one bottle |
| Revives | temp health that came from a revive, plus the temp health each unused revive would give | 0.25 | 15 |

A fresh survivor is 127.5 points; that is "100%". With the pill and revive weights equal (as here), eaten-pill temp
and revive temp never need telling apart: the term is `0.25 x (current temp health + 50 if holding pills + unused
revive health)`. Temp health is the decayed buffer (`m_healthBuffer - (now - m_healthBufferTime) x
pain_pills_decay_rate`, floor 0), the same formula `GetAccurateTempHealth` in l4dscores.sp uses.

Unused revive health = the sum of the buffers the game would give for each revive still available:
`sum over k = m_currentReviveCount .. survivor_max_incapacitated_count - 1 of max(1, survivor_revive_health -
k x survivor_revive_successive_penalty)`. On our config that is 30 per revive with a max of 2 (builder: confirm the
penalty cvar's value on the boxes; read the cvars, do not hardcode 30).

States:

| State | Solid | Stores |
|---|---|---|
| Standing | `m_iHealth` | temp + held pills + unused revives |
| Incapacitated (not hanging) | 0 | held pills + the buffer the pending revive will give + unused revives after it |
| Hanging from a ledge | what the game would restore now (below) | held pills + unused revives + restored temp (below) |
| Dead | 0 | 0 |

Ledge hang, from `CTerrorPlayer::OnLedgeGrabbed` / `OnRevived` in the source rebuild (`/home/volence/l4d/source`,
main c86eec007): the grab saves the survivor's health and sets `m_iHealth` to `survivor_ledge_grab_health` (300 on
our boxes). A rescue does not increment the revive count. It restores solid health
`h = int(hang health now / ledge grab health x saved health)` when that is above 1, and sets the temp buffer to
`max(0, revive buffer - h)`. So a hanging survivor counts `h` solid and `0.25 x max(0, revive buffer - h)` temp.
The decompile labels the divisor `SurvivorIncapacitatedHealth`, not the ledge-grab cvar: the builder must confirm
which cvar it is before relying on the ratio (rig: `deploy/tools/ledge-fix-test`). The saved health is not a
netprop; record `m_iHealth` in a `player_ledge_grab` hook (or read the field) rather than guess.

Ledge clamp (Fable review 2026-11-18; kept by the owner's ruling, 2026-11-18): as the game works, a ledge grab
would raise a low-health survivor's points (1 solid, no temp: 16 before, about 23 while hanging and after rescue),
which breaks "going down never raises a score". Temp health granted by a ledge rescue is not counted beyond the
temp the survivor had just before the grab (decayed as usual): while hanging and after rescue, the counted temp is
`min(game temp, pre-grab temp decayed)`. The excess stops being tracked when the buffer is next replaced (an incap
and revive) or the survivor dies. Our servers have no game-side fix for health gained through a ledge rescue
(`l4d_ledge_fix` only blocks harmless grabs; `survivor_ledge_grab_health` is 300), so this clamp is what stops a
ledge grab from raising a score. A game-side ledge fix (plugin `l4d_ledge_heal_fix`) is being built separately;
the scoring clamp stays either way.

Team stored health % = sum of the four survivors' points / (4 x 127.5).

### The three payouts

Base pools per half: walking 700, tank 300, door 500. A perfect half is 1500 before multipliers.

1. **Walking (700).** Each survivor owns a quarter (175) and has a mark: the furthest distance already paid.
   At each sample (every 0.5 s) a survivor is paid `175 x (own points now / 127.5) x ((distance - mark) / 100)`
   and the mark moves to their distance, only when all of these hold: the survivor is standing (alive, not
   incapacitated, not hanging), no tank is up (no tank window open), and the distance is past the mark. In every
   other case the mark does not move, so ground covered while down, hanging or with a tank alive is paid later,
   the first sample the survivor stands with no tank up, at the health they have then. This mirrors how
   `l4d_tank_rules` freezes the real distance points while a tank lives and lets them catch up after. How the
   survivor got there does not matter (walked, flung, punched, warped or teleported): a warp or stuck-teleport
   never costs a team points, and a team that makes the map at full health always gets the full walking pool.
   (Owner ruling, 2026-11-18.)
   Distance (Claude's call, 2026-11-18): rescaled so the start saferoom is 0 and the end saferoom is 100.
   `distance = clamp((flow - startFlow) / (maxFlow - startFlow), 0, 1) x 100`, where `flow` is the survivor's own
   furthest flow so far (never decreasing), `maxFlow` is the map's max flow and `startFlow` is the lowest
   survivor flow at the moment the half goes live (one value for the team). At round end, each survivor who banks
   the door is credited the rest of the way from their mark to 100 at their points at that moment, so a clean make
   always walks the full map, including any ground held back while a tank was still up. Use raw float flow, not
   pug-match's rounded whole percent.
   Every survivor's mark starts at distance 0 when the half goes live (survivors with no nav area are ignored when
   taking `startFlow`). A body first seen mid-half (a bot added late) starts with its mark where it stands. A guard
   (Claude's call, 2026-11-18): a survivor who was dead and is alive again has their mark moved up to where they
   reappear without pay, since dying resets health and revives and paying the skipped ground would make dying pay
   better than limping. Versus has no rescue closets, so this cannot fire in a real match (only on an admin
   respawn); it is harmless.
2. **Tank (300).** Paid once per half, when the tank fight ends with the tank dead or vanished and at least one
   survivor standing (alive, not incapacitated, not hanging) at that moment: `300 x team stored health %` at that
   instant. All four down or hanging when the tank goes means the round is lost, and the tank pays nothing.
   Claude's calls, 2026-11-18: the tank's death pays whatever killed it (survivors, a fall, fire, a stuck-tank
   slay), because the survivors outlived it either way; with more than one tank alive it pays when the last one
   dies, as pug-match's `TANKDONE` window does (`pug-match.sp:3452-3498`, `5103-5105`). Owner ruling, 2026-11-18:
   a tank that vanishes (kick, disconnect, despawn) pays exactly like a dead one. A frustration pass keeps the
   window open. A tank removed by round-end cleanup pays nothing (the window is only judged while the half is
   live). If the survivors wipe with the tank alive, nothing is paid. The saferoom door cannot close with the tank
   alive on our config, so there is no "ran past it" case. Whenever a tank window closes, the team's stored-health
   snapshot at that instant is recorded whether or not it paid, with who ended it (`surv`, `other`, or `gone` for
   a tank that vanished) and how many tanks spawned in the half.
3. **Door (500).** At round end with at least one survivor up: each survivor who is alive and not incapacitated
   or hanging banks `125 x (own points / 127.5)`.

### Map multipliers

Two per map. The three parts are `walking x walkMult`, `tank` and `door x doorMult`, each rounded to the nearest
integer; the half score is the sum of the three integers, so a player can add up what the commands print.

- `walkMult`: set so the average team earns the same walking points on every map (fitted per season).
- `doorMult`: the map's existing versus multiplier (the mission file's `VersusModifier`, i.e. the Season 1
  saferoom-rate numbers), which l4dscores already loads as `MapVersusDifficulty`.
- A map with no fitted entry (custom campaigns, anything under 50 completed matches): `walkMult` 1.00 and
  `doorMult` = its mission-file multiplier. It gets fitted numbers at the next season recompute once it has
  50 matches of shadow data.

Starting `walkMult` table, fitted on Season 0 (Dead Air 0.85 / 1.00 / 1.15 / 1.05, Death Toll 0.95 / 1.05 / 0.90 /
1.15, No Mercy 0.95 / 0.95 / 1.05 / 1.15, Blood Harvest 0.90 / 0.80 / 1.00 / 1.15). These came from a cruder
health measure (see Evidence) and are placeholders until shadow data replaces them.

### Properties the builder must preserve (they are the tests)

- Going down never raises a survivor's points: just before an incap and just after the revive, stores are equal
  and solid has dropped to 1.
- Eating pills never raises points over holding them.
- A survivor standing still, or a team waiting, earns nothing and loses nothing except temp decay.
- Walking for one survivor never pays for distance another survivor covered.
- How a survivor moved never matters: a warp, fling or teleport forward is paid like walking, and a team that
  makes the map at full health always gets the full walking pool.
- The sum of a perfect half is exactly 700 x walkMult + 300 + 500 x doorMult.

## Evidence so far

Scratch analysis on the 2026-10-28 DB copy and replay snapshots (`data/win-dataset/`), scripts in the session
scratchpad (`rescore*.py`), using a cruder rule: team furthest progress, health = (solid + temp) / 400 from
5-second snapshots, no revive or pill stores.

- 54 of 572 matches (9.4%) change winner; about 50 at every door pool from 500 to 2000.
- Typical wipe 400, typical make 900 (today 63 and about 800). Points: walking 76%, tank 10%, door 13%.
- Same-map gap: make vs wipe 517, both wiped 63, so one make outweighs about 8 maps of getting further
  (today about 140).
- A wiped team outscores a made team on the same map in 4 of 980 cases.
- Split-half consistency (team ahead on maps 1+3 also ahead on 2+4) is 60% under both systems: the rule changes
  what is rewarded, with no evidence it picks the stronger team more often.

Stored replays merge solid and temp health and carry no revive counts, so hr1 itself cannot be backtested.
Shadow mode is how it gets measured.

## Approaches considered

1. **Compute in the plugin, log raw components, apply weights on the site (chosen).** l4dscores already owns
   per-survivor health, temp health, the map multiplier and the `!health` output, so the live computation and
   `!scoresalt` belong there. It reports the final hr1 numbers and the unweighted pieces. Reliable, exact
   (sub-second sampling, real health fields), and other weights can be tried offline.
2. **Compute on the site from replays.** No plugin change, but replays lack revive counts and pill-held state at
   the needed fidelity, R2-offloaded replays are slow to re-read, and players could not see it in game.
   Rejected: it cannot serve `!scoresalt` and would need a replay format change anyway.
3. **A new standalone plugin.** Clean separation, but it would duplicate l4dscores' logical-team tracking,
   multiplier loading and health helpers, and the two could drift. Rejected.

The owner picked: shadow in every match, `!scoresalt` for players, an admin page, a later config switch for test
games; walking per survivor; the store model above; quarter weights; door 500.

## Design, stage 1

### Plugin: l4dscores (deploy repo, `plugins-src/l4dscores.sp`, currently 8.5.9-riverside8)

- New include `plugins-src/l4dscores_alt.inc` holding all hr1 state and maths, so the existing file gains only
  hook calls. Cvar `l4d_score_alt` (default 1) turns the computation on; with 0 the plugin behaves exactly as today.
- State per half: per-survivor furthest flow %, the three walking integrals per team (solid part, temp+pills
  part, revive part, kept separately and unweighted), tank snapshot (three sums and a paid flag), door snapshot
  (three sums and survivors in). State follows the survivor body, not the player: carry it across
  `bot_player_replace` / `player_bot_replace`.
- Sampling: a repeating 0.5 s timer while a half is live and unpaused. Per-survivor flow should use the same
  source pug-match uses for its `LIVEHUD p=` field / `ROUND_FLOW` (see `pug-datafeeds.inc`), as a percentage of
  the map's max flow. Do not use `L4D_GetTeamScore(6)`, which is a team average.
- Tank: l4dscores does its own detection (so the commands work outside PUG matches too), mirroring pug-match's
  `TANKDONE` window logic rather than calling into pug-match (event semantics: `tank_death` also fires on a
  frustration pass, AI tanks have no `tank_spawn`).
- Door: computed inside the existing `Event_RoundEnd` path (a Pre hook, so it is ready before pug-match's Post
  handler reads it), using the same alive / incapped / hanging tests that code already makes. Keep the finished
  half's numbers readable until the next `round_start`: pug-match has a delayed retry path.
- Same-map reload: `campaignScores[]` is not reset on a reload, the half scores are subtracted
  (`l4dscores.sp:640-658`). The alt tally must make the same subtraction.
- Crash resume (Claude's call): the real tally is restored by `sm_l4dscores_seed`; the alt tally is not. After a
  resume `!scoresalt` shows only the rounds since the restart and says so. The site is unaffected, it rebuilds
  totals from its stored rows.
- Multipliers: `doorMult` = `MapVersusDifficulty`, or 1.0 if that is 0 (it starts at 0.0 and stays there when
  `OpenConfig()` fails, `l4dscores.sp:105`, `673-674`). `walkMult` from a new KeyValues file
  `addons/sourcemod/data/altscore_maps.txt` (map name to walk multiplier), default 1.0, read in `OnMapStart`.
- Match tally: alt half totals per logical team, kept and reset at exactly the points `campaignScores[]` is.
- New native `Score_GetAltHalf(...)` returning, for the half that just ended (valid from round end until the next
  round start): the half's walking / tank / door (multiplied, integer), the raw unweighted components, the tank
  snapshot's health %, who ended the tank window, tanks spawned, survivors in, and both multipliers. The exact
  signature is fixed in the plan.
- Isolation (Fable review): no alt code runs inside l4dscores' real handlers, because a runtime error there
  would abort the real scoring. The door snapshot is its own `round_end` Pre hook registered after the existing
  one; map setup is deferred with `RequestFrame` from the first line of `OnMapStart`; the sampler is its own timer
  callback. No new native imports unless marked optional (go-live comes from left4dhooks' first-survivor-left-
  safe-area forward, not from readyup). A ready-up round restart (`roundRestarting`, `l4dscores.sp:386`) discards
  the alt half exactly as the real handler returns early. `Command_SwapScores` swaps the alt tally; `sm_setscores`
  and the score vote mark it partial.
- Two player commands, mirroring the existing pair (owner ruling 2026-11-18: `!scoresalt` shows every round's
  scores, `!health` shows the parts of the bonus). In shadow the real `!health` and `!scores` keep showing today's
  scoring unchanged, so the alt versions are separate commands:
  - `!healthalt` (`sm_healthalt`, registered next to `sm_health`): the current half's breakdown, chat only, to
    the caller, in the style of `PrintGetNowScores`. Proposed lines (wording is the builder's to tune, content is
    fixed):

    ```
    [Alt] Walk: 171 so far, 26% of the map covered. 74% left, worth up to 487 (438 at this health).
    [Alt] Tank: up to 300 (269 at this health).
    [Alt] Door: up to 500 (449 at this health).
    [Alt] This half: 171 banked, 1327 if you finish at this health. Team health 90%.
    ```

    "% of the map covered" is the average of the survivors' paid marks; "left" is 100 minus that. "Worth up
    to" is the unpaid ground of every living survivor at full points, with the map's walk multiplier; "at this
    health" is the same ground for the standing survivors at their current points (a dead survivor adds
    nothing; a down or hanging one adds to "up to" only). While a tank window is open the walk line says
    "(paused while the tank is up)".
    "If you finish at this health" = banked walk + walk at this health + the tank at its current worth (if it
    has not paid and still can) + the door at its current worth, so the parts add up to it. After the tank is
    paid the tank line reads `Tank: 186 (team was at 62%)`; a window that closed with no survivor standing reads
    `Tank: 0, the window closed with no survivor standing.` In the second half a fifth line gives the other
    team's alt score for this map as the number to beat (`To beat: N.`).
  - `!scoresalt` (`sm_scoresalt`): every round played so far under the rule, one row per map with both teams'
    alt half scores, then the alt match totals. Mirror how the existing `!scores` output is built and shown
    (the score panel around `Menu_ScorePanel` in l4dscores.sp), with the alt numbers in place of the real ones.
    The plugin therefore keeps the alt half scores per map for the whole match, reset where `campaignScores[]` is.
    As built it prints chat lines like `!scores` (header, `Map N: a/b` per map numbered like `!scores`, `Total`,
    "Some rounds are missing from this list." when partial) and ends with a hint:
    `[Alt] Type !scoresalt full for the walk, tank and door of every round.`
  - `!scoresalt full` (also `detail`, `d`; owner request 2026-11-18, "what each point pool gave, per round, per
    team"): the same header, then one line per half played, per map the Sur team's half then the Inf team's,
    then the same `Total` and partial lines:

    ```
    [Alt] Alt scores (health-run), not the real score: Sur/Inf
    Map 1 Sur: 643 = Walk 310 + Tank 123 (41%) + Door 210 (2 in)
    Map 1 Inf: 266 = Walk 200 + Tank 0 (no tank) + Door 66 (1 in)
    Map 2 Sur: 512 = Walk 420 + Tank 0 + Door 92 (1 in)
    Map 2 Inf: -
    Total: 1155/266
    ```

    Each tally row keeps, per half, the three rounded, multiplied parts (summing exactly to the stored total),
    the team health % when the tank paid, the number of tanks spawned and the survivors who made the saferoom;
    they are swapped with the totals on every real swap and dropped with them on reset and same-map reload.
    `(N%)` = the tank paid at that team health; `(no tank)` = none spawned; bare `Tank 0` = a tank came and paid
    nothing. `(N in)` survivors banked the door, `(wiped)` none did. A finished half with no alt score prints
    `-`. The half in progress is never listed (no numbers invented for it). Chat only, no console copy: the
    lines go through SourceMod's reliable chat user messages like the real `!scores`, so a five-map match (up
    to 13 lines of about 100 bytes) is not dropped. Shadow isolation unchanged: alt include and its own
    command only; no wire format, native or site change.
  - In stage 2 test games, where the rule is the real score, `!health` and `!scores` themselves show these.
- Tank payout line (owner request 2026-11-18, after testing): when a tank window closes and settles the half's
  tank result, one chat line to every opted-in player (see `!newhealth` below), printed from `Alt_CloseTankWindow` in the
  alt include, never from a real handler. It carries the same rounded number `!healthalt` shows afterwards and
  says it is not the real score:

    ```
    [Alt] Tank is gone. Health-run scoring gives the survivors 123 of 300 (team health 41%). Not the real score.
    [Alt] Tank is gone with no survivor standing. Health-run scoring gives 0 of 300. Not the real score.
    ```

  Overlapping tanks share one window, so one line when the last is gone. The tank pays once per half: after a
  paid line later windows print nothing; an unpaid close prints its line and a later tank that pays prints the
  paid one. Nothing prints with `l4d_score_alt` 0 or no live alt half. Cvar `l4d_score_alt_announce` (default 1;
  0 = no automatic alt chat lines) silences it on live boxes without turning shadow scoring off.
- Map progress line (owner request 2026-11-18): at 25%, 50% and 75% of the map (`!healthalt`'s "covered", checked
  in the alt sampler), once per threshold per half and only the highest when one step passes several, the same
  opted-in players and gates get `[Alt] 25% of the map: Walk 150 so far, of 166 possible. Team health 88%.`
  ("so far" = `!healthalt`'s Walk; "possible" = the same marks at full points, same multiplier and rounding;
  ` Tank N.` added once the tank has paid). A threshold crossed during a tank prints after it; a half started
  mid-map starts from the covered figure then.
- Half result line (owner request 2026-11-18, after a test round ended with real 660, alt 643 and no word of it):
  when a half ends, one line to every opted-in player with the half's alt parts and total, printed from the alt round_end hook
  (`Alt_RoundEnd`, hooked after the real one) once the half is held and tallied, never from a real handler. The
  parts are the rounded, multiplied parts and add up to the total. The real score shown is l4dscores'
  `roundScores[team]`, set by the real round_end handler earlier in the same round_end: the number the real tally
  and `!scores` keep (the real round print reads the engine again 4 s later and can differ in rare cases, such as
  a bot spawning after a wipe). When it is not set, the line says "Not the real score." instead. After the second
  half of a map, a second line gives the map's two alt halves in `!scoresalt`'s order (current survivors first,
  `-` for a half with no alt score):

    ```
    [Alt] Round over. Health-run scoring: Walk 310 + Tank 123 + Door 210 = 643 (real score 660).
    [Alt] Round over. Health-run scoring: Walk 310 + Tank 123 + Door 210 = 643. Not the real score.
    [Alt] This map under health-run scoring (Sur/Inf): 512 / 643.
    ```

  Once per half (round_end fires twice; only the first is handled). Nothing for a half that never went live or
  after a mid-round load with nothing recorded; same cvar gates as the tank line.
- Opt in for the automatic lines (owner ruling 2026-11-18): in shadow, players who do not know about the
  experiment must see nothing, so the tank line and the round-end lines go only to players who asked for them
  (humans in game, any team or spectating). `!newhealth` (`sm_newhealth`, any player, registered from the alt
  include) toggles the caller's choice and answers only the caller:

    ```
    [Alt] Health-run scoring printouts are ON for you. This is a test scoring system and not the real score. Type !healthalt for the current round, !scoresalt for the match, !newhealth to turn this off.
    [Alt] Health-run scoring printouts are OFF for you.
    ```

  Default off. The choice is a clientprefs cookie (`l4dscores_alt_lines`, 1 on, 0 off), so it holds across map
  changes and reconnects, plus an in-memory copy by SteamID for the server run, used when clientprefs is not
  loaded (its natives are optional; l4dscores still loads) or the cookies are not cached yet.
  `l4d_score_alt_announce` stays the master switch: at 0 nobody gets automatic lines, and the command still
  toggles and says the lines are switched off on the server. With `l4d_score_alt` 0 the command answers
  "Alt scoring is off." and changes nothing. `!healthalt` and `!scoresalt` answer anyone, unchanged.
- Health curve (owner request 2026-11-18: "a graph of team health as the map goes on, per half", for the admin
  page). Per half the plugin records the team health % (the "Team health N%" `!healthalt` shows: integer, clamped
  0..100) at each 5% of map covered, 21 points for covered = 0, 5, .., 100. "Covered" is `!healthalt`'s figure
  (the average of the survivors' paid marks, the one the 25/50/75% lines use). Point 0 is taken when the half goes
  live. Marks do not move while a tank is up, so the catch-up after it can cross several points in one sample: each
  crossed point gets the health at that moment. On a make (at least one survivor banks the door) every point not
  reached yet, up to 100, gets the health at round end: the door credit walks the made survivors the rest of the
  map, so the team is treated as having covered it. Points never reached stay -1 (a wipe ends the curve where the
  team was). Two tank positions, as the same covered figure: `tankOpen` when the half's first tank window opened,
  `tankClose` when the paying window closed (or, until one pays, the last one). Builder's call: because marks are
  held while a tank is up, the covered figure at the close itself is where the fight started, so `tankClose` is
  read again at the end of the same sample, after the walk has caught up, which is where the team had got to when
  the tank was gone; a window closed inside the round_end hook keeps the figure at the close. -1 for none; an open
  with close -1 means the half ended with the tank up. All of it is reset with the half and held with the held half
  until the next round start, like the other held values. Alt include only (its sampler, its tank window code, its
  round_end hook); nothing in a real handler.
  New optional native, `Score_GetAltHalf` unchanged:
  `native bool Score_GetAltCurve(int curve[21], int &tankOpen, int &tankClose);` false when alt scoring is off
  or no finished half is held (the same validity as `Score_GetAltHalf`).
- Version bump to 8.5.9-riverside9. Build with `./build.sh l4dscores`.

### Plugin: pug-match (pug repo, `plugin/pug-match.sp`, currently 0.3.45)

- Declare `Score_GetAltScores` optional and feature-check it like the other l4dscores natives.
- At round end, after the real score is credited, emit one UDP line (within the 768-byte `EmitPug` limit, which
  truncates silently):
  `ALT_ROUND map=<n> half=<1|2> surv=<a|b> rule=hr1 walk=<int> tank=<int> door=<int> wm=<x100> dm=<x100>
  ws=<f> wt=<f> wr=<f> ts=<f> tt=<f> tr=<f> ds=<f> dt=<f> dr=<f> tankpct=<int|-1> tankby=<surv|other|gone|none>
  tanks=<n> in=<0..4>`
  where `ws/wt/wr`, `ts/tt/tr`, `ds/dt/dr` are the raw solid / temp+pills / revive components of walking, tank
  and door before weights and multipliers. `ts/tt/tr` and `tankpct` hold the snapshot whenever a tank window
  closed, paid or not (`tank=0` when unpaid); `tankby=none tankpct=-1` means no window closed. The line is sent
  before the match can end on the last half, and skipped when the survivor side is unknown, as `ROUND_END` is.
- Keep the same values per round in memory and add one `ALT` line per round to `sm_pug_dump`
  (`WriteDump`), same fields including `map=` (dump `MAP` lines carry no ordinal, it is their position), so the
  site has a reliable copy at match end. `DumpLine` is 1024 bytes. The `ALT` lines must come before `END`: the
  dump parser stops reading there (`dumpParse.ts:194`) and ignores verbs it does not know, so an older site is
  unaffected.
- No behaviour change when the native is missing or `l4d_score_alt` is 0: no `ALT_ROUND`, no `ALT` lines.
- Health curve (0.3.47): when l4dscores also has `Score_GetAltCurve` (marked optional and feature-checked on its
  own, so an l4dscores with only `Score_GetAltHalf` still sends the rest), the same body, so both the `ALT_ROUND`
  line and the dump `ALT` line, ends with
  `curve=<21 comma separated ints, team health % at 0, 5, .., 100% of the map covered, -1 not reached>
  tankat=<open>,<close>` (the covered figure 0..100 at the tank window, -1 none). Each value is sent clamped to
  -1..100. Without the native the two fields are absent. Worst case body (a 63 character map, every int at 11
  characters, every raw float at 14, curve and tankat at their widest): 504 characters, so the body buffer is 640;
  the UDP line is at most 649 of `EmitPug`'s 768 and the dump line at most 643 of `DumpLine`'s 1024. A real line
  is about 310 (`ALT_ROUND` on hospital01 with a tank and a make: 311 bytes).
- Version bump (0.3.46 with the alt lines, 0.3.47 with the curve); rebuild before `stage.sh`.

### Site (pug repo)

- `src/db.ts` `SCHEMA`: new table `match_round_alt` (match_id, ordinal, half, surv_team, rule, walk, tank, door,
  total, walk_mult, door_mult, the nine raw components, tank_pct, tank_by, tanks, survivors_in, source
  `udp|dump`, created_at;
  primary key match_id + ordinal + half + rule). No changes to existing tables.
- `src/logParse.ts`: parse `ALT_ROUND` (unknown keys ignored, like the other lines); `src/server.ts` dispatches to
  a new `recordAltRound` next to `recordRoundEnd` in `src/liveView.ts`, using the same ordinal resolution.
- `src/dumpParse.ts`: parse `ALT` lines. They are written with source `dump`, replacing UDP rows, AFTER the
  `completeMatch` transaction has committed and inside a try/catch that only logs: an alt write must never be
  able to roll back or fail a match result. A dump without `ALT` lines is normal (old plugin) and must not fail.
  An `ALT` line whose map has no `MAP` line (a forfeit mid-map) takes ordinal = the `MAP` count.
- A pure module `src/altScore.ts`: recompute a half's total from raw components for given weights and multipliers,
  and the match-level comparison (alt totals per team, alt winner, differs from real). Unit tested, including
  that hr1 weights reproduce the plugin's reported integers within rounding.
- Admin page: Balance desk, new tab "Alt scoring" (`BALANCE_TABS` in `web/src/routes/admin/adminRoutes.ts`,
  component modelled on `web/src/routes/admin/balance/TeamBalance.tsx`, route `GET /api/admin/balance/alt-scoring`
  guarded by `makeRequireAdmin`). Contents:
  - summary: matches with alt data, how many would have a different winner, points share (walking / tank / door);
  - per-map table: halves, average walking points, the `walkMult` that would equalise it;
  - recent matches: date, campaign, real score, alt score, same / different winner; expanding a match shows each
    half's walk / tank / door, tank health %, survivors in.
  - Only completed, unvoided PUGs count in the summary; all matches with data are listed.
  - Claude's call: a match counts toward "different winner" only when every half the real score recorded has an
    alt row. `!gg` forfeits and abandons end through `EndMatchNow` with no final round end, so their last half has
    none; they are listed with an "incomplete" mark and left out of the summary counts.
- Health curve: `curve=` and `tankat=` are optional on both lines. Absent means null; a malformed one (not exactly
  21 entries, an entry not an integer in -1..100, a tank pair not two such values, or a close with no open) is
  dropped on its own and the rest of the line is stored as before. Stored on the same `match_round_alt` row
  (`curve` TEXT, the 21 values comma separated; `tank_open`, `tank_close` INTEGER; added with `ensureColumn`, NULL
  on older rows), by the live path (`recordAltRound`) and the dump path (`storeDumpAlt`) through the one
  `upsertAltRound`, with the same udp/dump precedence. The report gives each half `curve` (21 numbers or null),
  `tankOpen` and `tankClose` (null when not recorded). Page: in a match's detail, under the halves table, one chart
  per map: x = % of the map covered (0..100), y = team health % (0..100), one line per half in the team's colour
  (team A green, team B red, as the win chart colours them; legend "Team A (half 1)"), gaps where a point is -1,
  a faint band in the team's colour over each half's tank fight (`tank_open`..`tank_close`; a dashed marker at the
  open when the half ended with the tank up), and a title on every point and band with the exact numbers. A map
  whose halves have no curve says "No curve recorded for <map>."; a half without one is named in the legend as
  such. Plain inline SVG in the site's chart style (the win chart), no chart library.
- No public page, no setting, no change to `/api/maps`, win chance, or any existing route.

### Rollout

Deploying plugins to the live boxes is the owner's call (stage on restart, never mid-match, push after deploy).
The site half can ship first: it ignores absent lines. Order: site, then pug-match, then l4dscores with
`altscore_maps.txt`. Rollback is `l4d_score_alt 0`.

The health curve keeps every pairing working (checked by reading the parsers, 2026-11-18): the site's
`parseAltFields` reads only the keys it knows, so an older site ignores `curve=` and `tankat=` on both lines and
stores the rest as before; the new site reads a line without them as null and shows "No curve recorded". pug-match
0.3.47 against an l4dscores without `Score_GetAltCurve` sends the line without the two fields; pug-match 0.3.46 never
calls the new native, so a new l4dscores with it changes nothing there.

## Known gaps accepted for hr1

- **Ledge rescue hands out temp health without spending a revive** (game behaviour). Today's bonus pays for it.
  hr1 clamps it out (see "Ledge clamp"); the owner kept the clamp.
- **Tank-less maps.** `!healthalt` says "Tank: up to 300" until the half ends even on a map that never spawns one.
  The data records how many tanks spawned.
- **First aid kits.** A held kit is worth nothing under hr1 and a heal raises solid health and resets revives.
  Settled: the owner confirmed ranked has no kits.
- **Pills cap.** The pills-use code is not in the converted source and the cap on total health was not verified.
  The rule counts a held bottle as a flat 50 and eaten pills as whatever temp health the game actually gave, so no
  constant needs to be right; the builder should note what the game does when verifying "eating never gains".
- **Health at the moment of pay.** Walking is paid at the survivor's health at the sample it is paid, so ground
  held back during a tank is paid at the health after the tank. Accepted (owner ruling).
- **Chip damage.** Common-infected scratches and friendly fire move the score all map long. Accepted; shadow data
  will show how much.

## Left to the builder

Native and field names, timer cadence (0.5 s is a starting point), chat wording, the admin page layout within the
desk's existing patterns, test rig details (local l4d1-ds with cheats; l4dscores has no existing tests, so a small
scripted scenario per property above is expected), and how the per-survivor state is keyed across bot takeovers.

## Later stages (outline only)

- **Stage 2, test games:** cvar switch that makes hr1 the real round score in unranked mixes or scrims, chat lines
  when the tank and door pay, `!health` rebuilt for the rule, optional `!scorehud` side panel (SourceMod panel
  refreshed each second; L4D1 has no working HUD text channel), multipliers refitted from shadow data.
- **Stage 3, ranked:** only at a season start, with the win chance model rebuilt on alt half scores, `!gg` limits,
  cast HUD and site score displays moved to the new scale.
