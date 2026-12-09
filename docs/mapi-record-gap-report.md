# Mod API record: what PUG parses that MAPIREC1 does not emit

For the Mod API team: the stats and match facts the site reads today, and whether the match record can carry them.
Checked against l4d-source `source-w3b-int` at 2b2bd33c9 (`api/record*.toml`, `api/number_3b_*.toml`) and the
record rows in a real wave 3b record (API 0.6). PUG sources: `src/dumpParse.ts`, `src/scoreCheck.ts`,
`src/roundStats.ts`, `src/statKeys.ts`, `src/logParse.ts` (ALT_ROUND), `src/dataFeedParse.ts`.

Playbook item this answers: "Add the gameplay record rows the site's stats actually use (kills, pins, incaps, skeet
inputs), driven by what the site parses today."

Legend: **none** = no record row carries it. **partial** = a row exists but misses a field the stat needs, or fires
only on a mod's action, not on the game's own event.

## 0. Blockers for every per-player stat

Update 2026-12-08: all five rows below were answered by l4d-source order rec1 in API 0.8 (the rec1 note FOR-PUG.md:
`record.player_identity` 0x0C25, `record.round_start.survivor_slot`, the header's `match_id`, `attempt` and
`map_ordinal` with `record.match_identity` 0x0C26, a git commit in `build_id`, and `record.end` 0x0C27 with the
`.part` name while a file is written). `src/mapiRecord.ts` reads them and judges completeness by `record.end`
(`docs/mapi-shadow-ingest.md`). The table is kept as written, for the reasoning. Sections 1 onward (the gameplay
rows) are still open.

| Need | Status | Why it blocks |
| --- | --- | --- |
| Player identity: handle to SteamID64 (and bot flag) | none | Every player field in the record is an entity handle (`player:handle`, `victim`, `attacker`). PUG keys everything by SteamID64. `player.steam_id64` exists as a query, but no record row writes it. Ask: a `record.player_identity` frame (tick, handle, steamid64:u64, bot:u8, name:str) at connect and at record start for players already in. |
| Team and side per half | none | `record.round_start` has `half` and `round` but not which score slot or which players are survivors. PUG needs `surv_team` per half (`match_rounds.surv_team`). Ask: survivor score slot on `round_start`, and roster changes (team join/leave) as frames. |
| Match identity | partial | `record.header.match_id` exists and is written empty (`mapi_server.cpp:783-793`). No attempt counter, no map ordinal. Ask: booking id in `match_id`, plus attempt and map ordinal fields appended to the header. |
| Build identity | partial | `build_id` is the generic "l4dsrc server.so standalone". Ask: the git commit. |
| End of file | none | No closing frame, so a file cut exactly between frames reads as whole. The reader can only say "partial" when a round is left open. Ask: a `record.end` frame (tick, reason, frames written) at a clean close, and the temp-name-then-rename write the playbook already lists. |

## 1. Scoring (authoritative dump, ROUND_PARTS, MAP lines)

| PUG field | Source today | Record status |
| --- | --- | --- |
| Map score per team (`MAP map= a= b=`) | dump | none (`score.set` writes appear only as `record.action_result` of a mod) |
| Match totals, winner (`END winner= a= b=`) | dump | none |
| Half score (`ROUND_END` score, reliable flag) | UDP + `match_rounds` | none (`record.round_end` has `survivors_made_it`, `winner`, no score) |
| `comp` (completion), `dist`, `hb` (health bonus), `mult` (survival multiplier), map multiplier bits, `rule` | `ROUND_PARTS` (`ScParts`) | none |
| Scoring rule seen per half (`std`/`hr2`/`mixed`) | dump `END scoring=` | partial: the rule value is in `record.header.rules` / `record.rule_change` if scoring is a rule; no per-half "scored under" frame |
| Health-run: walk, tank, door, walkMult, doorMult, raw ws/wt/wr/ts/tt/tr/ds/dt/dr, tankPct, tankBy, tanks, survivorsIn, curve, tankOpen/Close | `ALT_ROUND` | none |
| Forfeit team and why, abandoners | dump `END forfeit=`, `ABANDON` | none |
| Valve cleared scores | none | `record.score_cleared` exists (PUG does not read this today) |

## 2. Per-player core counters (dump `STAT` line, `WIRE_SIDE`)

| Key | Meaning | Record status |
| --- | --- | --- |
| `sidmg` | damage dealt to SI as survivor | partial: `record.damage_take` has attacker, victim class, `applied`; needs identity (section 0) and must cover every hit, not only hits a mod touched. Confirm it fires for all player damage with the recorder on |
| `sikill` | SI kills | none: no death/kill frame |
| `ck` | common kills | none |
| `ff` | friendly fire dealt | partial: derivable from `damage_take` (survivor attacker, survivor victim) once identity exists |
| `rev` | revives | partial: `record.survivor_revive` (kind, reviver). Check it fires for the game's own revives, not only for `survivor.revive` actions |
| `hp` | health at map end | none (`record.survivor_health` fires only when a mod calls `survivor.set_health`) |

## 3. Skill stats (`statKeys.ts`, from l4d2_skill_detect today)

| Key(s) | Inputs the record would need | Record status |
| --- | --- | --- |
| `skeets`, `team_skeets`, `skeets_hurt`, `skeet_assists`, `skeets_shotgun/_sniper/_melee`, `times_skeeted` | hunter death while lunging, killer, every survivor's damage to that hunter during the pounce, weapon per hit | partial: `damage_take` has weapon, pellet, victim class; missing: hunter "is lunging" state, death frame, killer |
| `rock_skeets` | rock destroyed by a survivor | none (`tank_rock_throw` steps cover throw and hit, not "shot down") |
| `deadstops`, `times_deadstopped` | shove that stops a pouncing hunter | none (`movement_stagger` is the stagger of a player, not a shove-on-pounce verdict) |
| `boomer_pops`, `boom_successes`, `boomed_vomit`, `boomed_proxy`, `biles_landed`, `survivors_biled`, `boomer_spawns` | boomer death near survivors, killer, who got vomited and how (vomit or explosion) | partial: `record.boomer_explode` (boomer, killer, splashed count, shoved); missing: per-survivor biled events with source, spawn count derivable from `player_class_change` |
| `crowns`, `draw_crowns` | witch killed by one survivor, how | partial: `record.witch_state` has `crowned`; missing: killer identity mapping and draw vs one-shot distinction |
| `tongue_cuts`, `self_clears`, `tongue_clears`, `clears`, `insta_clears` | pin start/end: attacker, victim, how it ended, who freed, time to clear | none: no pin frames at all (smoker grab, hunter pounce) |
| `pounce_damage_high`, `dps_landed`, `quad_caps`, `times_quadded` | pounce landed with its damage; simultaneous pins on survivors | none |
| `tank_rocks_landed`, `tank_punches` | rock hit a survivor, punch hit | partial: `tank_rock_throw` step hit + target, `tank_punch` step hit + victim; needs identity |
| `tank_damage` | survivor damage to the tank | partial: `damage_take` with victim class tank |
| `damage_as_si`, `dmg_as_hunter/_smoker/_boomer/_tank`, `dmg_to_incapped` | SI damage by class; victim incapped at the time | partial: `damage_take` has `attacker_class`; missing a victim incapped flag |

## 4. Live data feeds (`dataFeedParse.ts`)

| Feed | Fields | Record status |
| --- | --- | --- |
| `down` | half, ms, steamid, incap or death, cause (punch, rock, hittable, tank, hunter, smoker, boomer, common, witch, fall, bleed, ff, other), by, flow, progress, pinned | none: no incap or death frame; flow and progress appear nowhere in the record |
| `round_flow` | each survivor's flow at round end, team progress | none |
| `si_lives` | per SI life: class, ghost, spawn, spawn flow/progress, first hit, damage, damage to incapped, end time, end cause (skeet, shot, shove, melee, fire, blast, pass, tank, disc, team), killer, respawn | partial: `ghost_enter`, `ghost_materialize` (origin), `player_class_change`, `spawn_class_choose`; missing: death, end cause, killer, flow |
| `conn` | connect, in game, team, ready, drop, with reason | none |
| `map_load` | map load time | partial: header `start_tick`, `tick_interval`; no wall clock |
| ready-up / pause phases | `PHASE` lines | partial: `record.match_phase_change` (from, to, cause) |

## 5. What the record has that PUG does not use yet

`record.header` provenance (config files with sha256, rule values with their setters, mods with sha256 and
capabilities), `record.match_numbers` (numbers with the file and line that set them), `record.usercmd_anomaly`,
`record.director_timer_set`, `record.award_earn`, `record.tank_spawn` origin. The shadow compare
(`src/mapiShadowCompare.ts`) already reads the provenance part against the balance inventory.

## 6. Hash forms that block a direct provenance check

The balance inventory hashes files and plugins as `<size>.<fnv32 hex>`; the record uses sha256. The shadow compare
therefore reports matching files and plugins as "not comparable" rather than matched. Either side could add the
other's hash; the cheaper one is the plugin sending sha256 for `f:` and `p:` items, or the record writing the same
`size.fnv32` alongside.
