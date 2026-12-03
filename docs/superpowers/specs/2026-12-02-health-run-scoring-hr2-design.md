# Health-run scoring, rule hr2: design

Date: 2026-12-02. Author: Malevolence (with Claude). Status: owner approved direction, shadow build.

This changes the rule of health-run scoring after two weeks of shadow data. Everything not restated here is as
in `2026-11-18-health-run-scoring-design.md` (the hr1 design): the health stores, the ledge clamp, how walking is
paid, the tank window, the commands, shadow isolation. Read that first.

## What changed and why

Shadow hr1 ran on every server from 2026-11-18. The owner and Claude reviewed 91 completed, unvoided, unforfeited
ranked matches (720 halves) on 2026-12-02. The data was clean (no half whose stored parts disagreed with its own
breakdown). Three changes came out of it.

| Part | hr1 | hr2 |
|---|---|---|
| Walking | 700 on every map, times a fitted per-map `walkMult` | 38 points per 1000 units of map length, the same rate on every map, capped at 1100 |
| Tank | 300 x team health when the tank goes, 0 on a wipe | 100 for the damage done to the tank + 200 x team health when it goes |
| Door | 500 x health, times the map's versus multiplier | 500 x health, no multiplier |

So hr2 has no per-map numbers at all: one rate for ground, one tank pool, one door pool.

Reasons, with the numbers behind them:

1. **Walking by length.** hr1 measures distance as a percent of the map with the same pool everywhere, so the same
   ground paid 32 points per 1000 units on Greenhouse (10,362 long) and 12 on Garage (25,983 long). The versus
   multipliers do not fix that: they are last season's saferoom rate, scaled to a fixed campaign total and
   clamped, and several are already stale (Terminal 1.05 with a 34% make rate, the same as Garage at 1.75). Health
   lost per unit of ground does not follow length (correlation -0.14 across the 16 stock maps), so one rate does
   not systematically overpay long maps. 38 per 1000 units makes the average stock map 700, as before.
2. **Tank damage.** 36% of halves ended at the tank. In those the survivors had dealt a median 6,700 of the
   tank's 8,000 health and 90% had dealt more than half, and all of them got 0 from the tank pool: the same
   all-or-nothing the owner disliked about the saferoom. A third of the pool now pays for damage.
3. **No door multiplier.** With walking by length a made half already totals more on the long maps. The
   multiplier moved a made half by 8 to 83 points out of 600 to 900 and changed the winner in 1 of 74 matches.
   Owner ruling 2026-12-02: drop it.

Pool sizes stay 700 (average) / 300 / 500. Walking is about 70% of points paid, but measured by what separates the
two teams in a match it is about 40% walking, 21% tank, 38% door.

Considered and rejected on the same data: a bigger door pool; the versus multiplier on walking; per-map tank
pools (tank difficulty follows neither length nor multiplier, and 32 halves a map is too few); a flat bonus for
being inside the saferoom (a make already averages nearly double a half that beat the tank and then wiped); later
ground paying more than early ground; equal totals per campaign (only matters for a Bo2 decided on total score,
which is a site series rule and can be handled there later, for example by each team's share of the points per
game).

Known and accepted (owner, 2026-12-02): long maps count for more, so the same two performances can give a
different result depending on which map each lands on. The real score has the same tilt today (a make on Garage
is worth 2.2 times a make on Greenhouse). Fallback if it feels wrong in real matches: halfway scaling (pool =
700 x sqrt(length / 18408)).

Caveats the owner wants kept in view: every shadow match was played for the saferoom, so behaviour will change
once health counts; and no rule tested was measurably more accurate than another (which team leads on two maps of
a match says nothing about the other two, for the real score and for every variant), so this is a choice about
how it feels.

## The rule (hr2)

Health stores, states, the ledge clamp and team stored health % are exactly hr1's. A fresh survivor is 127.5
points.

### Map length and the walking pool

`mapLength` is the map's max flow distance as the game reports it in a live round
(`L4D2Direct_GetMapMaxFlowDistance()`, the value the alt include already reads as `maxFlow`). It must be one number
per map for both halves:

- Read it when a half goes live (survivors are in the map by then; an empty server reports wrong lengths on
  several maps). Keep the first valid reading (above 0) for the map and reuse it for every later half of the same
  map until the map changes.
- A per-map override: `altscore_maps.txt` may carry `"length" "<units>"` in a map's block; when present it wins.
  This is for a map whose reported length is wrong. None is set to start with.
- No valid length: `mapLength` is reported as 0 and the walking pool is 700.

`walkPool = min(1100, 38 x mapLength / 1000)`, kept as a float. The cap only bites above 28,947 units; no stock
map reaches it (Garage, the longest, is 25,983 = 987.4).

### The three payouts

1. **Walking.** As hr1 with `walkPool / 4` in place of 175 and no multiplier: at each sample a standing survivor
   with no tank up is paid `(walkPool / 4) x (own points / 127.5) x ((distance - mark) / 100)`. Distance, marks,
   the door credit to 100 and the dead-respawn guard are unchanged. From the raw components:
   `walk = round((walkPool / 4) x (ws + 0.25 wt + 0.25 wr) / 127.5)`.
2. **Tank (300), two parts.**
   - **Health part, 200.** Exactly hr1's tank payout on a pool of 200: paid once per half when a tank window
     closes with the tank dead or vanished and at least one survivor standing, `200 x team stored health %` at
     that instant. `tankHealthPts = round(200 x (ts + 0.25 tt + 0.25 tr) / 510)`.
   - **Damage part, 100.** `tankDmgPts = round(100 x damageShare)`, where `damageShare` (0..1) is how much of the
     tanks' health was removed:
     - a window that paid the health part counts 1.0 (owner ruling 2026-11-18: a tank that vanishes pays exactly
       like a dead one, and whatever killed it, the survivors outlived it);
     - a window that closed without paying (no survivor standing), or that is still open when the half ends,
       counts `1 - (sum of the current health of that window's living tanks) / (sum of the max health of every
       tank that spawned in that window)`, clamped to 0..1. A dead tank has 0 health; an incapacitated (dying)
       tank counts 0; a tank that vanished counts the health it had at its last sample. A frustration pass is the
       same tank (its health carries over), not a new one, as hr1 already counts tanks;
     - a half's `damageShare` is the largest over its windows (0 with no tank).
     Tank health is read from the tank entity (`m_iHealth` against `m_iMaxHealth`) in the alt sampler every 0.5 s
     while a window is open, and once more in the alt round_end hook, so a wipe uses the last reading. It counts
     all health removed (survivors, fire, a fall), which matches "pays whatever killed it".
   - `tank = tankDmgPts + tankHealthPts`, each rounded on its own so the printed parts add up.
3. **Door (500).** As hr1 without the multiplier: `door = round(125 x (ds + 0.25 dt + 0.25 dr) / 127.5)`.

The half is `walk + tank + door`. A perfect half is `walkPool + 300 + 500`.

### Properties to keep (they are the tests)

All of hr1's, with the last one now: the sum of a perfect half is exactly `round(walkPool) + 300 + 500`. New:

- Both halves of a map use the same `mapLength` and `walkPool`.
- `damageShare` never falls during a half, and never exceeds 1.
- A wipe with the tank untouched gives `tankDmgPts` 0; a wipe with the tank at a quarter health gives 75.
- A paid tank always has `tankDmgPts` 100.
- No map multiplier reaches any hr2 number (a map with versus multiplier 1.75 and one with 0.80 give the same
  door for the same health).

## Design

Shadow isolation is unchanged: nothing here may touch a real score, the winner, SR, the dump's existing lines or
any real handler in l4dscores. Each piece must be safe to deploy without the others, in any order.

### Plugin: l4dscores (deploy repo, `plugins-src/l4dscores_alt.inc`, 8.5.9-riverside10 to riverside11)

- The include computes hr2 as the rule players see. `!healthalt`, `!scoresalt`, `!scoresalt full`, the tank line,
  the 25/50/75% lines, the round-over lines, the in-game tally and "To beat" all show hr2 numbers.
- The raw components are unchanged (they are unweighted and unmultiplied), so hr1 stays computable from them.
- `Score_GetAltHalf(...)` keeps its signature AND its meaning: it returns the **hr1** numbers for the held half
  (walk with `walkMult`, tank at 300 x health, door with `doorMult`, both multipliers), computed from the same raw
  components. A pug-match that only knows this native therefore keeps sending valid `rule=hr1` lines.
  `altscore_maps.txt` walk multipliers and `MapVersusDifficulty` keep being loaded for this only.
- New optional native, same validity as `Score_GetAltHalf` (false when alt scoring is off or no finished half is
  held):

  ```
  native bool Score_GetAltHalf2(int &walk, int &tank, int &door, int &tankDmgPts,
                                float &mapLength, float &walkPool, float &damageShare);
  ```

  `walk`, `tank`, `door` are the hr2 integers (`tank` includes `tankDmgPts`).
- `Score_GetAltCurve` is unchanged.
- Chat wording is the builder's to tune; the content is fixed:
  - `!healthalt` walk line: banked walk, % covered, what the rest is worth at full health and at this health,
    using `walkPool`. Tank line before it pays: `Tank: up to 300 (N at this health)`, where "up to" is 100 + 200
    and "at this health" is 100 + 200 x team health %; while a tank is up it also shows the damage so far
    (`tank at 62% health, 38 banked for damage`). After it pays: `Tank: 186 = 100 damage + 86 for team health
    43%`. A window that closed unpaid: `Tank: 75 for damage (no survivor was standing when it ended)`.
    Door line: `Door: up to 500 (N at this health)`.
  - Tank line to opted-in players when the window settles:
    `[Alt] Tank is gone. Health-run scoring gives the survivors 186 of 300 (100 damage + 86 for team health 43%). Not the real score.`
    and for a close with no survivor standing:
    `[Alt] Tank is gone with no survivor standing. Health-run scoring gives 100 of 300 for the damage. Not the real score.`
  - Round-over line: the three parts and total as now. When the half ended with the tank alive, the tank part is
    the damage credit, and the line says so once: `Tank 75 (damage)`.
  - `!scoresalt full`: `Tank 186 (43%)` for a paid tank as now, `Tank 75 (damage)` for an unpaid one,
    `Tank 0 (no tank)` as now.
  - The 25/50/75% line uses hr2 walking.
- `altscore_maps.txt`: header comment rewritten (hr2 does not use the walk values; they stay for the hr1
  comparison the site still computes; `"length"` override documented).
- Rig (`tools/altscore-test`): cases for every property above, plus the unchanged hr1 cases through
  `Score_GetAltHalf`.

### Plugin: pug-match (pug repo, `plugin/pug-altscore.inc`, 0.3.51 to 0.3.52)

- Mark `Score_GetAltHalf2` optional and feature-check it on its own.
- With `Score_GetAltHalf2` available the line is sent as `rule=hr2`: `walk=`, `tank=`, `door=` carry the hr2
  integers, and four fields are added after `in=` and before `curve=`:
  `len=<mapLength, %.1f> wp=<walkPool, %.2f> td=<damageShare, %.3f> tdp=<tankDmgPts>`.
  Everything else is as today, including `wm=` and `dm=` (the hr1 multipliers) and the nine raw components, which
  still come from `Score_GetAltHalf`. So one line carries everything needed to compute both rules.
- Without `Score_GetAltHalf2` (an older l4dscores) the line is exactly today's `rule=hr1` line.
- Recheck the body length against `ALT_BODY_LEN`, `EmitPug`'s 768 and `DumpLine`'s 1024, and update the comment.

### Site (pug repo)

- `parseAltFields` (`src/logParse.ts`, shared by the dump parser): accept `rule=hr2`; parse `len`, `wp`, `td`,
  `tdp` as optional (absent or malformed means null, the rest of the line is stored). An hr1 line is parsed as
  today.
- `match_round_alt`: new nullable columns by `ensureColumn`: `map_len` REAL, `walk_pool` REAL, `tank_dmg` REAL,
  `tank_dmg_pts` INTEGER. The primary key already includes `rule`, so hr2 rows sit beside any hr1 rows.
- `src/altScore.ts`: `HR2` constants (rate 38 per 1000, cap 1100, fallback 700, tank damage 100, tank health 200,
  door 500) and a pure `halfPartsHr2(raw, mapLen, damageShare)` returning walk, tankDmg, tankHealth, tank, door,
  total, rounded as the plugin rounds. hr1 from an hr2 row is the existing
  `halfParts(raw, walkMult, doorMult, HR1)`. As built, `compareMatch` stays hr1 only: every hr2 display and total
  (match panel, recent list, admin report) uses the integers the plugin sent (`walk`, `tank`, `door`, `tdp`), and
  the recomputation is only the admin `mismatch` cross-check. The wire rounds its inputs (`td` to 3 decimals, `wp`
  to 2, `len` to 1), so a recomputed part can land 1 off the plugin's (tank at 2043/8000: share 0.744625 scores
  74, `td=0.745` recomputes 75); each part (walk, damage, health, door) is checked on its own with a tolerance
  of 1.
- Report (`src/altScoringReport.ts`, `GET /api/admin/balance/alt-scoring?rule=hr1|hr2`, default hr2):
  - hr2: rows with `rule = 'hr2'`. Per half: the stored hr2 parts, the tank split, map length and walking pool,
    `mismatch` (stored parts against `halfPartsHr2` by more than 1, or a stored `walk_pool` that disagrees with
    the pool computed from `map_len`, or the two halves of a map carrying different lengths), and the hr1 total
    recomputed from the same row. Per match: hr2 totals and winner, hr1 totals and winner, the real score.
    Summary: matches with data, complete, different winner against the real score, matches where hr1 and hr2
    disagree with each other, points share walk / tank / door. Per-map table: halves, map length, walking pool,
    average walk earned, average half total, make rate. No suggested multiplier.
  - hr1: exactly today's report over `rule = 'hr1'` rows (the history from 2026-11-18 until the new plugins).
- Admin page (`AltScoring.tsx`): a rule switch (hr2 / hr1), the hr2 columns above, help text rewritten for hr2.
  The curve chart is unchanged.
- Public page: see below.

### Public page

Route `/scoring`, linked from wherever the site lists its player guides. Public, no data fetch: the content is
static, with the 16 stock maps' lengths and walking pools in a small table. It replaces the older explainer
linked from the Discord feedback thread. Plain language, short sentences, straightforward examples only, no
jargon (never "hr2", "shadow", "raw components", "window"). It must say clearly that it is a test and the real
score, the winner and ranks are not affected. Copy (the builder may tune wording and layout, not the numbers or
the claims):

> **Health-run scoring (in testing)**
>
> A new way to score versus rounds that we are testing in the background. The real score has not changed.
>
> **Why.** Today almost all of a map's points come from reaching the saferoom. A team can play a strong map,
> wipe near the end and get almost nothing, while a team that limps in on 1 health gets nearly everything.
> Health-run scoring pays for staying healthy across the whole map.
>
> **How health is counted.** Every survivor is worth up to 100%. Solid health counts in full. Pills (held or
> eaten) and unused revives count for a quarter of their value. A survivor who is down counts no solid health,
> and a dead survivor counts nothing. Going down can never raise your score.
>
> **Three ways to earn points.**
>
> 1. *Walking.* Every 1,000 units of map is worth 38 points, the same on every map, so a longer map has more
>    walking points. Each survivor earns for the ground they cover themselves, at the health they have when they
>    cover it. On a map with 987 walking points, walk half of it at full health and the team earns 494; at half
>    health, 247. Walking is paused while a tank is alive and paid once it is gone.
> 2. *Tank.* 300 points on every map. 100 for the damage you do to it: kill it for all 100, wipe with it at a
>    quarter health for 75. 200 more for your team's health when it dies: at 40% health that is 80.
> 3. *Saferoom.* 500 points. Each survivor inside banks up to 125, by their health. Four inside at 30% health
>    is 150.
>
> **One half, start to finish** (a map with 987 walking points): the team reaches the tank 40% of the way in at
> 90% health (355), kills it and comes out at 45% (100 + 90 = 190), covers the rest at about 40% (237), and three
> survivors make the saferoom at 35% (131). Total 913.
>
> **Walking points by map** (table: map, length, walking points).
>
> **See it in game.** `!newhealth` turns on updates in chat during the round. `!healthalt` shows your team's
> breakdown right now. `!scoresalt` shows every round under this scoring (`!scoresalt full` for each part).
>
> **This is a test.** It runs on every server next to the real score. Wins, losses and ranks still come from the
> real score. Tell us what you think in the feedback thread on Discord.

Worked numbers, for the builder to keep right: the page table is `round(38 x length / 1000)` per map, the same
formula the plugin and site use, from the site's map length table (see "Map lengths (as built)"), with the
servers' latest reported length in place of a map's table value where there is one. Dead Air 1 is 10,362 units =
394. Dead Air 3 is 25,983 units = 987. (The 2026-12-02 analysis scaled by the 16-map average and showed 988; the
rule is exactly 38 per 1000.) The worked examples are an illustration on "a map with 987 walking points", fixed
text, so they stay true whatever a real map's length becomes.

### Recalculated hr2 for hr1-era matches (as built)

Halves recorded under hr1 (2026-11-18 until the hr2 plugins) carry the nine raw components but no map length and no
tank damage share. The site works hr2 out for them on the fly (`recalcHr2FromHr1` in `src/altScore.ts`); nothing is
written and the schema is unchanged. They are called "recalculated", not estimated: every part is computed from
recorded data.

- Map length: `altMapLength` in `src/altMapLengths.ts` over the table in `src/altMapLengthTable.ts` (see "Map
  lengths (as built)"), at the length the map had when the match ended; a mirror (`l4d_vs_mX`) not in the table
  uses its original's length. A map not in
  the table cannot be recalculated: its half has null parts (`recalculated: null`) and the match is incomplete. It
  never falls back to 700.
- Walking and door: `halfPartsHr2` on the raw components and that length, exactly as for an hr2 row.
- Tank health part: exact from the raw tank snapshot (200 x team health), as hr2 computes it.
- Tank damage part: 100 when hr1 paid the tank (stored hr1 `tank` above 0). Otherwise
  `damageShare = min(1, survivors' tank_damage for the half / (8000 x max(1, tanks)))`, 0 when `tanks` is 0.
  `tank_damage` is the sum over players of `match_round_stats` (stat `tank_damage`, same match, ordinal and half),
  which pug-match records from its own damage hook per survivor. 8000 is `TANK_HEALTH_VS`: `z_tank_health 8000` in
  the deploy repo's `overrides/left4dead/cfg/riverside/shared.cfg` (line 477), and across 430 killed tanks the
  survivors' recorded total is 7995 to 8009 (quartiles), median 8001. Damage from other sources (fire, falls) is not
  in the stat, so an unpaid tank's damage part can read slightly low.
- A server-computed hr2 row always wins over a recalculation of the same half.
- Admin report (`rule=hr2`): each half has `recalculated` (false, true or null) and each match `recalculated`
  (any half recalculated or unavailable). The summary keeps server-computed matches in its top-level counts and
  recalculated matches in `summary.recalculated`, never mixed into one number. Mismatch checks apply to
  server-computed rows only. The per-map table counts both, with `recalculatedHalves` per map. The page says
  "Recalculated from the recorded match data: tank damage is the survivors' recorded damage out of 8,000; damage
  from other sources is not counted." A half whose tank came and was not paid, with no `tank_damage` rows at all
  (a lost ROUND_STAT datagram; the dump does not carry the stat), is unavailable like an unknown length, not 0; a
  half with some rows uses them as they are. "Paid" stays hr1's stored tank above 0, so a tank paid at near-zero
  health that rounded to 0 falls back to the damage stats.

### Map lengths (as built)

The server-sent length (`len=` on an hr2 line) is authoritative for a new match. The site's table
(`src/altMapLengthTable.ts`, shared by the server and the /scoring page) serves recalculation of hr1-era halves,
the admin check below and the public page's fallback.

- Source: the live servers' `[realflow] <map> maxflow N` log lines, collected from all five servers on 2026-12-02
  (470 readings; the modal reading per map, 93 maps). Mirrors and L4D2 ports have their own navs and their own
  readings. 11 maps never seen live keep the September `tools/boss-realflow-test/maxflow-final.txt` value.
  Refresh: grep the servers' logs for `[realflow]`, take each map's most common maxflow, regenerate the table, and
  add a dated entry for any map whose nav changed.
- Stale-table finding: the September table was off on five stock maps. The live readings agree across servers but
  differ from it on No Mercy 1 (14,148, table 12,266), Blood Harvest 4 (16,414, table 13,862), Death Toll 3
  (19,567, table 19,705), No Mercy 2 (20,355, table 20,227) and Blood Harvest 2. The owner's explanation: stripper
  configs add blockers that force longer paths, and they change from time to time.
- Boot-to-boot noise: the same nav's max flow varies about 1% from server boot to boot (2026-11-29, farm02:
  19,240.8 vs 19,407.5 on one nav, 20,428.5 vs 20,553.5 on another). The two halves of one map still carry exactly
  the same length (the plugin caches one reading per map load), and that check stays exact.
- Blood Harvest 2 (`l4d_vs_farm02_traintunnel`) changed length with a nav change on 2026-11-29: 19,240 before,
  20,568 since. `ALT_MAP_LENGTH_BEFORE` carries `{ before: '2026-11-29', length: 19240 }`, used when the match
  ended (UTC) before that date. Its mirror has its own nav and reading and is not dated.
- Live lengths: `latestReportedLengths` (`src/altScoringReport.ts`) gives each map the most recent `map_len` above
  0 from an hr2 row of a completed, unvoided match. It walks the index `idx_match_round_alt_rule (rule, match_id)`
  newest first, joining matches and match_maps by primary key, at most 5,000 rows (stopping early once all the
  asked-for maps are found). `GET /api/scoring/recent` carries it for the 16 stock maps as `lengths` (same
  cache); the /scoring page shows that length and its points in place of the table's for those maps, and the
  table's exactly as before with no reported length or a failed load. The admin per-map table uses it too when the
  map has one, else the length most of its halves carry.
- Admin flag: a server-computed half whose sent length differs from the table's (at the match's date) by more than
  3% is `lengthDiffers`, counted as `summary.lengthDiffersHalves` and marked "length changed" on the admin page,
  which says the map's length has changed from the site's table (usually a stripper change) and the table should
  be refreshed for recalculating old matches. 3%, not 1%, because of the boot-to-boot noise above. A map not in the
  table is never flagged. Separate from `mismatch`, which is about the server's own arithmetic.

### Public match view (as built)

The public match page (`web/src/routes/MatchDetail.tsx`, panel `web/src/components/HealthRunPanel.tsx`) shows a
"Health-run scoring (test)" panel for a completed, unvoided match with alt data (server-computed or recalculated).
The data rides on `GET /api/matches/:id` as `healthRun` (`publicHealthRun` in `src/altScoringReport.ts`), after that
route's own `canViewMatch` check, so a participants or staff match is a 404 to anyone else exactly as before. The
field is absent with no alt data, for a voided or aborted match, and if building it throws (logged, the page is
unaffected). It carries no mismatch flag, raw component, rule name, length or curve:

```
healthRun: { recalculated, complete, totalA, totalB, otherWinner,
  maps: [{ ordinal, map, halves: [{ half, team, walk, tank, door, total, tankDamage, tankHealth, hadTank,
                                    survivorsIn, recalculated }] }] }
```

The panel says it is a test and the real score decided the match (linking `/scoring`), says "Recalculated from the
recorded match data." when any half is, and gives the totals in one neutral line ("Under the test scoring the
totals would be Team A 2,306 / Team B 2,335."), adding "That puts Team B ahead." only when the test totals strictly favour
the team that did not win (never on a tie, a real draw or a forfeit). Per half: walking, tank ("100 damage + 86
health" where the split is known, "0 (no tank)" with no tank, a bare 0 for a tank that paid nothing; the health
part is never shown below 0),
saferoom, total and survivors in. A half with no length shows dashes and the totals are marked partial.

### Recent matches on /scoring (as built)

`GET /api/scoring/recent` (`src/routes/scoringRecent.ts`, public) returns the 10 newest matches that are completed,
unvoided, unforfeited ranked PUGs, visible to a signed-out viewer (`visibleMatchesSql` for an anonymous viewer, the public match
list's predicate, so the list is the same for everyone), and whose every half has a test score:
`{ matches: [{ id, endedAt, campaign, realA, realB, testA, testB, otherAhead }], lengths: { <map>: <units> } }`
(`lengths`: see "Map lengths (as built)"). It looks at the 40 newest
candidates at most, reading their rows in one keyed lookup per table, and is cached for 60 seconds (an empty or
failed list for 10). The match page and this list read by match id only (primary key searches), so their cost does
not grow with the number of matches stored. The /scoring page shows them after "See it in game" as "Recent
matches under this scoring": date, campaign (linking the match page), real score, test score and a `*` when the test
scoring had the other team ahead. Empty: "No matches yet." A failed load shows only in that section.

### Rollout

Order: site (parses and stores hr2, page), then pug-match 0.3.52, then l4dscores riverside11. Until l4dscores
riverside11 is on a box, that box keeps sending hr1 and its in-game commands keep showing hr1. Rollback:
`l4d_score_alt 0`, or restage the previous l4dscores. Game-server plugins only go on with 0 humans on the box.

## Left to the builder

Chat wording within the fixed content, how the per-window tank health is tracked across passes and overlapping
tanks, the admin page layout within the desk's patterns, and the public page layout within the site's guide
pages.

## Later (not in this build)

Making the rule the real score for a switchable trial. Known needs from 2026-11-26: pug-match's `ROUND_PARTS`
line must send a rule name other than `std` or every half raises a `score_formula` staff alert, and the stock
scoreboard follows l4dscores through `l4dscores_board.inc`. Not yet audited: win chance, `!gg`, series
carry-over, the Bo2 total-score rule.
