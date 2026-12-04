# Health-run scoring: real mode (switchable per match)

Date: 2026-12-03. Status: design for a branch build. NOT for deploy until the owner says so.
Base: hr2 shadow, live since 2026-12-03 (`2026-12-02-health-run-scoring-hr2-design.md`).
Branches: pug `feat/hr2-real` (worktree `/home/volence/l4d/pug-hr2`), deploy `feature/hr2-real`
(worktree `/home/volence/l4d/deploy-hr2`).

## Goal

One per-match switch. Off (the default): everything behaves exactly as today, hr2 stays in the
background. On: the hr2 total of each half IS the score, everywhere: the engine round score, the Tab
scoreboard, `!scores`, the campaign tally, team order for the next map, what pug-match reports, the
winner, ratings. The stock score is then the one kept in the background for comparison.

The key fact (survey 2026-12-03): the real score is the ENGINE's round score `m_iSurvivorScore`.
l4dscores, pug-match and the site all read that. `l4dscores_board.inc` can already write a different
value into it and hold it. So real mode = the board writes the hr2 total into the engine score before
anyone reads it. Readers do not each need to switch.

## The switch

- Cvar `l4d_score_mode` in l4dscores: `0` stock (default), `1` health-run. Requested value.
- Effective mode is LATCHED PER MAP, at the first half's round start (after ready-up restarts it is
  re-evaluated until the first half goes live, then fixed for both halves of that map). A change while
  a map is live takes effect on the next map. Both halves of a map always use one rule.
- Real mode is only entered when everything it needs is proven for this map. Otherwise the map runs
  stock and says so loudly (server log line `[l4dscores] score mode: health-run REFUSED for this map:
  <reason>`, and the effective rule reported to pug-match is `std`). Reasons: `l4d_score_alt` 0; the
  three left4dhooks natives for the alt code missing; `l4d_score_board_sync` 0 or the board not able to
  write (late load, slot check failed, not versus); no valid map length is NOT a reason (pool 700).
- If the board turns itself off mid-map after the latch (slot check fails later), the half is banked
  from the hr2 total anyway by l4dscores (campaignScores), the engine value is whatever the board could
  hold, and a `[l4dscores] score mode: board lost` line is logged. pug-match must then take the half's
  score from the native, not the engine (see below), so the reported score stays hr2.

## l4dscores (deploy)

1. Ordering. In `Event_RoundEnd`, in real mode, compute and hold the hr2 half BEFORE `Board_OnRoundEnd`
   (call the alt round-end work directly from there; make the alt's own round_end hook a no-op when it
   already ran for this half). In stock mode nothing moves.
2. `Board_TruthRound`: in real mode return the hr2 number as authoritative. During a live half that is
   the points banked so far (walking paid so far + tank paid/credited + door so far = what `!healthalt`
   calls "banked"), so Tab climbs with hr2 and never shows the stock formula. At round end it is the
   half's hr2 total, and the board holds it as it does today.
3. Banking: `GetTeamRoundScore` in real mode returns the held hr2 total directly (do not depend on the
   board having written the engine value). `campaignScores`, `roundScores`, `mapScores`, the swap, the
   same-map reload subtraction, `sm_setscores` and `sm_l4dscores_seed` then all work unchanged because
   they act on the banked tally.
4. Halves with no hr2 half: never went live (nobody left the saferoom) = 0, as stock would give. Round
   restarting = no score, as now. Team unknown after a late load cannot happen in real mode (late load
   refuses the mode for that map).
5. `Board_TruthBreakdown` stays a no-op: the stock netprops `m_iVersusCompletion`, `m_iVersusHealthBonus`,
   multiplier stay the engine's own, so the stock score can still be recomputed from them (the
   background comparison) and pug-match's ROUND_PARTS parts stay truthful stock parts. Known limit: the
   client's end-of-round panel counts up the stock parts and then snaps to the networked (hr2) score.
   Document it; do not fake the breakdown.
6. The stock health-bonus pass still runs (harmless, keeps the stock parts meaningful).
7. Chat in real mode:
   - `!health` / `!bonus` print what `!healthalt` prints (walk / tank / door, banked, if-you-finish,
     to beat). `!healthalt` keeps working as an alias.
   - The round-end line shows the half's total with the split, no stock percentage:
     `R#1 Score: 1081 = Walk 581 + Tank 0 + Door 500 [4/4]` (reuse the existing phrase style).
   - The wipe-now / make-now and need-to-tie lines use hr2 numbers (banked now; banked + door at this
     health + unpaid tank if a tank is up is NOT promised: make-now = banked + remaining walking at this
     health + door at this health, the same as `!healthalt`'s "if you finish").
   - Every `[Alt]` line drops "Not the real score" / "(real score N)" / "in shadow" wording and the
     `[Alt]` tag becomes `[Score]`. The tank-settled and round-over lines go to everyone (they are the
     real score now); the 25/50/75% progress lines stay opt-in (`!newhealth`).
   - `!scoresalt` keeps working (same numbers as `!scores`, with the split under `full`).
   - In stock mode every line is byte-identical to today.
8. Natives (all optional for callers, declared inline as today):
   - `native int Score_GetScoreMode()`: effective mode for the current map, 0 or 1.
   - `native bool Score_GetStockHalf(int &score)`: in real mode, the stock score the engine computed
     for the held half (read from the engine's own recompute before the board overwrote it; if that
     cannot be read reliably, compute it from the stock netprops: (completion + health bonus) x
     survivors x multiplier, as pug-match.sp does for its check). False in stock mode or with no held half.
   - `Score_GetLiveScores` keeps its signature and its stock meaning. New
     `native bool Score_GetLiveHealthRun(int &walk, int &tank, int &door, int &banked, int &ifFinish, int &toBeat)`.
   - `Score_GetAltHalf` / `Score_GetAltHalf2` / `Score_GetAltCurve` unchanged in both modes.
9. `!gg` support: `native int Score_GetHalfCeiling()` = the most a survivor half on the CURRENT map can
   score in the effective mode (real mode: round(walkPool) + 800; stock mode: -1 = "use your own rule").
10. Version 8.5.9-riverside12. Rig cases: mode off = identical to riverside11 (rerun the existing rig);
    mode on: Tab/engine score equals hr2 total at round end and during the half equals banked; campaign
    tally, swap, same-map reload, `sm_setscores`, seed; refusal cases (alt off, board off, late load);
    mode flipped mid-map takes effect next map; second half uses the same mode; real score with mode 0
    after a mode-1 map is stock again; `Score_GetStockHalf` equals what mode 0 gives for the same
    scripted half.

## pug-match (pug repo, 0.3.53)

1. Per half, ask `Score_GetScoreMode()` (optional; missing = 0). In mode 1:
   - the half's score for `ROUND_END` / accumulators comes from the engine as today, but is CHECKED
     against `Score_GetAltHalf2` walk+tank+door; if they differ, use the hr2 total and log
     `PUG <token> SCORE_NOTE kind=board_lost ...` (site: staff alert).
   - `ROUND_PARTS` sends `rule=hr2` and adds `stock=<n>` from `Score_GetStockHalf` (or omitted). Parts
     stay the stock netprops.
   - `ALT_ROUND` is still sent unchanged (it carries the split; the site joins it to the half).
2. `MATCH_END` and the dump END line add `scoring=std|hr2|mixed` (mixed = maps of one match ran under
   different effective rules; the site flags it).
3. `!gg` ceiling (`pug-gg.inc` `Gg_TeamCeiling`) and the abandon "decided" rule that uses it: in mode 1
   the ceiling per remaining survivor half is `Score_GetHalfCeiling()` for the current map and 1900
   (the rule's maximum: 1100 + 300 + 500) for each later map. Conservative on purpose: "decided" fires
   less often. Stock mode unchanged.
4. `LIVEHUD sc=`: unchanged in stock mode. In mode 1 send `sc=hr2:<walk>,<tank>,<door>,<banked>,<ifFinish>,<toBeat>`
   from `Score_GetLiveHealthRun`.
5. No new cvar in pug-match for the mode: the site sets `l4d_score_mode` directly.

## Site (pug repo)

1. Storage. `matches.scoring_rule` TEXT NOT NULL DEFAULT 'std' (requested at creation: 'std' | 'hr2')
   and `matches.scoring_seen` TEXT NULL (what the server reported in MATCH_END / dump: std | hr2 | mixed).
2. Choosing. App setting `healthRunRealMode`: `off` (default) | `all_pugs`. Admin toggle on the Balance
   > Alt scoring page with a plain warning. New queue PUGs take the setting at creation. Scrims,
   tournaments and bookings are always `std` in this build (a booking option can come later).
3. Sending. The orchestrator ALWAYS pushes `l4d_score_mode 0|1` with the other per-match lines after
   `exec pug_match` (so a server left at 1 is reset), re-sends it on crash restore, and `CLEAR_LINES`
   sets it back to 0. Capability: only send 1 when the server's reported pug-match version is >= 0.3.53
   (same probe pattern as `leave_control`); otherwise the match is created/kept as `std`. Self-started
   matches are `std` (server default 0).
4. Winner, ratings, forfeits, Discord cards, widgets, plain score displays: unchanged, they follow the
   reported score.
5. Score check. `rule=hr2` ROUND_PARTS: check `score` == the half's ALT_ROUND walk+tank+door (new alert
   kind `score_healthrun` on a mismatch, same plumbing as `score_formula`). `SCORE_NOTE kind=board_lost`
   raises a staff alert. `scoring_seen` != `scoring_rule`, or `mixed`, raises a staff alert.
6. Stats that assume the stock scale must not mix rules. Add `stockScored('m')` next to `completedPug`
   (`scoring_rule = 'std'`) and use it in: win-chance training and the live win-chance line (hr2
   matches show no win chance in this build), `metrics/defs/outcomes.ts` round.score, `mapLooks` avg
   score, `seasonWrapped` half/margin records, `routes/stats.ts` margin records, `weeklyRecap` score
   lines. Saferoom-rate stats (map multipliers) keep counting every PUG. List every place touched in
   the "as built" section.
7. Match page. For a `hr2` match the Health-run panel is the score breakdown (title "Score breakdown",
   no "(test)", no "the real score decided this match"), and a small line shows what the old scoring
   would have given per half when `stock=` is present ("Old scoring: 560"). For a `std` match the panel
   is exactly as today.
8. Admin report and `/api/scoring/recent`: rule-aware. "Real" and "test" swap meaning for hr2 matches;
   keep the two lists honest by labelling columns "Score" and "Other scoring" with a marker on matches
   played under health-run scoring.
9. `/scoring` and How to play wording: driven by the setting. Off = today's text. `all_pugs` = "This is
   how PUG matches are scored" with the old rule described as the previous one.
10. Caster desk/overlay: when `sc=hr2:` arrives show Walk / Tank / Saferoom / Banked / If they finish
    in place of Health% / Pills% / Map x / Wipe / Make.
11. Bo2 total-score series and carry: untouched and std-only in this build.

## Not in this build

Booking/tournament option, win chance for hr2 matches, season stats on the hr2 scale, the client's
round panel breakdown, removing hr1.

## Rollout (later, owner's call)

Site first (setting off: no behaviour change), then pug-match 0.3.53, then l4dscores riverside12 on
empty servers; turn the setting on for a test window; the kill switch is the setting (new matches) and
`l4d_score_mode 0` by rcon (takes effect next map).

## As built (pug repo, branch `feat/hr2-real`, 2026-12-03)

Nothing deployed or pushed. pug-match built with `plugin/build.sh` inside the worktree only.

### pug-match 0.3.53

- New `plugin/pug-realscore.inc`. The four l4dscores natives (`Score_GetScoreMode`, `Score_GetStockHalf`,
  `Score_GetLiveHealthRun`, `Score_GetHalfCeiling`) are declared inline, marked optional and
  feature-checked before every call. With an l4dscores that has none of them the mode is always 0, and
  every line is 0.3.52's apart from the `scoring=std` tail below.
- Per half (`Event_RoundEnd`): the mode, plus in mode 1 the held hr2 total (`Score_GetAltHalf2`
  walk + tank + door) and `Score_GetStockHalf`, are read before the score is used. In mode 1 the engine
  score is checked against the hr2 total. If they differ, the hr2 total is credited and a line goes out.
  If mode 1 has no hr2 half held at all, the engine score stands and a different line goes out (not
  for a half that never went live and scored 0, which is no fault):
  ```
  PUG <token> SCORE_NOTE kind=board_lost map=l4d_vs_airport03_garage half=2 engine=700 hr2=1081
  PUG <token> SCORE_NOTE kind=hr2_missing map=l4d_vs_airport03_garage half=1 engine=560
  ```
- ROUND_PARTS (parts are still the stock netprops):
  ```
  ... ROUND_PARTS map=m half=1 score=1081 comp=.. dist=.. hb=.. mult=.. mapmult=.. mapbits=.. rule=std
  ... ROUND_PARTS map=m half=1 score=1081 comp=.. dist=.. hb=.. mult=.. mapmult=.. mapbits=.. rule=hr2 stock=560
  ```
  (`stock=` is left off when `Score_GetStockHalf` is missing or false.) ALT_ROUND is unchanged.
- MATCH_END and the dump END line get a `scoring=` tail after the forfeit and abandon tails, and
  before the dump's nonce/state tail. It is left off when this server scored no half.
  ```
  PUG <token> MATCH_END a=1300 b=1100 winner=a scoring=hr2
  PUG <token> MATCH_END a=812 b=1044 winner=b forfeit=a scoring=std
  END winner=a a=1300 b=1100 scoring=mixed nonce=<n> state=ended
  ```
- LIVEHUD in mode 1 sends only the health-run form in place of the stock `sc=`. With no live numbers it
  sends no `sc` at all:
  `LIVEHUD prog=62 tank=74 witch=31 p=... sc=hr2:581,0,0,581,1081,1200` (walk, tank, door, banked,
  ifFinish, toBeat).
- `!gg` / abandon ceiling (`Gg_TeamCeiling`). The match counts as health-run when some map of it already
  ran health-run (`g_iRealModesSeen & 2`) or `l4d_score_mode` reads 1 now (FindConVar, optional). Then
  every remaining survivor half, the current map's included, counts max(stock ceiling, health-run
  ceiling): `Score_GetHalfCeiling()` for the current map when it returns > 0, else 1900, and 1900 for
  later maps. It is never less than stock would count. Example in the code: map 2 refused, map 3
  health-run, a team trailing by 2500 at mod 1.0: 1100 + 1100 = 2200 would say "decided", but 1100 + 1900
  = 3000 is reachable. A match that never ran health-run and whose cvar reads 0 is counted exactly as
  before.
- NEW, not in the design: the read-only cvar `sm_pug_version "0.3.53"` (FCVAR_DONTRECORD only, so it is
  not in the public server rules). It is the capability probe, read over rcon. The site had no record of
  plugin versions, so this is how it learns the version.

### Site

1. Storage. `matches.scoring_rule TEXT NOT NULL DEFAULT 'std'` and `matches.scoring_seen TEXT`, plus
   `match_round_feeds.parts_stock INTEGER` (ROUND_PARTS `stock=`).
2. The setting. (Superseded by "Staff pick" below: three values, staff not admin only, the rule decided
   at the push.) The settings row `health_run_real_mode` is `off` (or missing) or `all_pugs`. Any other
   value counts as off (`src/healthRunMode.ts`). Admin toggle: `GET/POST /api/admin/balance/alt-scoring/mode`
   (admin only, audited as `health_run_mode`). On the page it is a "Scoring for new PUGs: Stock scoring /
   Health-run scoring" switch on Balance > Alt scoring, with a confirm before turning it on and a plain
   warning. `matchmaker.ts` writes the rule when it inserts a queue PUG. Self-started, scrim, tournament
   and booking inserts leave the default `std`.
3. Sending (`pushScoreMode`, called by the orchestrator just BEFORE `exec pug_match`, outside the
   window after it in which every later line must fit). Checked first: `pug_match.cfg` and what it
   execs (`rotoblin_pug_4v4.cfg`, `riverside/reset.cfg`, `riverside/plugins_off.cfg`,
   `rotoblin_pug_4v4_map.cfg`, `riverside/shared.cfg`) never touch `l4d_score_mode`, never reset l4dscores
   cvars and never load, unload or reload l4dscores. l4dscores has no AutoExecConfig. l4dscores latches
   the mode at a map's first half, which comes later still. `pushScoreMode` never throws.
   - `std` match: one fire-and-forget `l4d_score_mode 0` (`rcon.send`). Nothing waits for it and nothing
     probes. A failed send is logged. An old l4dscores answers `Unknown command`, and nobody reads it.
   - `hr2` match: `sm_pug_version` (3 s timeout). With no version or one below 0.3.53, the match is set to
     `std`, a staff `problem` alert goes out, and `l4d_score_mode 0` is sent fire-and-forget. Otherwise
     it sends `l4d_score_mode 1` (3 s). If that reply is `Unknown command "l4d_score_mode"`, the match is
     moved to stock the same way. A timeout or error on either probe does the same ("did not answer"). It
     never aborts the match. A match is only ever moved down, and always before it goes live.
   - Setup order, before and after this fix (other lines unchanged):
     ```
     stock, before:   ... beforeLive (bans) | exec pug_match | notice | leave_budget | autounpause |
                      sm_pug_requeue | l4d_score_mode 0 (exec, waited) | hold_max | sv_password | sm_pug_match ...
     stock, after:    ... beforeLive (bans) | l4d_score_mode 0 (send, not waited) | exec pug_match |
                      notice | leave_budget | autounpause | sm_pug_requeue | hold_max | sv_password | sm_pug_match ...
     health-run, before: ... exec pug_match | ... | sm_pug_requeue | sm_pug_version | l4d_score_mode 1 | hold_max ...
     health-run, after:  ... beforeLive (bans) | sm_pug_version | l4d_score_mode 1 | exec pug_match | ... | sm_pug_requeue | hold_max ...
     ```
     With the setting off, the whole net change in the setup is that one fire-and-forget line before
     `exec pug_match`.
   - Crash restore: `resumeLines` puts `l4d_score_mode 0|1` (from `scoring_rule`) after the roster
     lines, before the series line and `sm_pug_resume_commit`.
   - Back to idle: the release cleaner (`src/serverCleaner.ts`) sends `l4d_score_mode 0` on the same line
     as the spec_stays_spec reload. Every path that frees a match box goes through it: completion,
     abort, no-show, abandon, admin cancel or teardown, live-view and the orphan reaper. Bookings use
     `CLEAR_LINES`, which ends with `l4d_score_mode 0`.
4. Parsers. MATCH_END carries `scoring` when the field is std|hr2|mixed, and drops it on any other value
   without losing the result. The dump `scoring` is null when absent. ROUND_PARTS gets an optional
   `stock` (a bad value costs only the field). `SCORE_NOTE` is a new event. LIVEHUD `sc=hr2:` becomes
   `line.healthRun` with `scores: null`. An old site ignores every new field: its key=value parsers skip
   unknown keys.
5. Alerts (`src/scoreCheck.ts`, all through `raiseScoreFindings`, deduped per match):
   - `score_healthrun`: a rule=hr2 ROUND_PARTS `score` that is not the half's ALT walk + tank + door. It
     stays silent until that half's ALT_ROUND is stored.
   - `score_note`: each SCORE_NOTE, once per map and half. `hr2_missing` with `engine=0` raises nothing.
   - `scoring_seen`: raised when the reported scoring is not the match's rule, or is `mixed`. The value
     is stored ONLY from the verified dump at completion (`completeMatch`). It overwrites what was there,
     and a dump without the field stores NULL. The UDP MATCH_END `scoring=` is parsed but not stored,
     because it can be forged. It is a report only and is never part of the result. A self-started match
     (always `std`) on a box that reports `hr2` or `mixed` is alerted and kept off both scales (tested).
6. Stats on one scale. `stockScored(alias)` = `scoring_rule = 'std' AND (scoring_seen IS NULL OR
   scoring_seen = 'std')`; `healthRunScored` is the hr2 twin. A match whose report disagrees with its rule
   is on neither scale. `isStockScored(row)` is the same test in code. Gated call sites:
   - `src/winProb.ts`: `trainingHalves` (win-chance training), `finishedPlayed` (finished match line, so
     also the match page, the Discord card's `winnerLow` and the stored in-half points), and
     `liveWinLine` (rule must be std, so a health-run match shows no live line).
   - `src/winLive/finishedLine.ts` `pendingWinPointMatches`.
   - `src/metrics/defs/outcomes.ts` `round.score` and `round.score_on_wipe` (via `RoundInput.stockScale`
     from `src/metrics/loadRound.ts`). `round.saferoom` still counts every round.
   - `src/mapLooks.ts` `lookStats` avg score (the finish rate still counts every round).
   - `src/seasonWrapped.ts`: community average half, per-player survivor/conceded averages, per-map
     average margin, closest/blowout records and best half. Games, wins and survival rates still count
     every match.
   - `src/routes/stats.ts` `matchListSummary`: average margin, closest and widest. These are now null
     when nothing in scope is on the stock scale; `web/src/routes/Matches.tsx` hides a null figure.
   - `src/weeklyRecap.ts` closest match.
   - `src/playerStats.ts` `mapDetail.avgScore` and `mapIndex.avgScore` (map pages). Those are summed in
     TypeScript; each row carries `stockScored('m') AS stock`. `played`, games and wins still count every
     recorded playing.
   - Reviewed and left ungated: TypeScript sums over one match's or one series' own halves
     (`winProb.ts` running totals, `winLive/liveState.ts`, `winLive/finishedLine.ts`,
     `matchArchive.ts`, web `event/room/seriesMath.ts`). They are listed in the guard's header.
   - Map multipliers (saferoom rates), winner, ratings, forfeits, Discord cards, widgets and plain score
     displays are not gated: they follow the reported score.
   - `tests/stockScoredGuard.test.ts` fails on a new raw SQL aggregate over a score column (AVG, SUM,
     MAX, MIN or ABS of score, team_a_score or team_b_score) outside its allowlist. It also pins the gate
     at each call site above. Aggregates written in TypeScript cannot be found by a regex, so the pinned
     files are the guard for those.
7. Match page. `publicHealthRun` adds `scoring: 'std'|'hr2'` and, for a health-run match, a per-half
   `stock`. For a health-run match `otherWinner` is always false. `HealthRunPanel` renders "Score
   breakdown" for `scoring: 'hr2'`: totals, the parts and "Old scoring: N" under a half's total where it
   was sent. There is no test wording and no line about who decided the match. A std match's panel is
   unchanged.
8. Admin report (`buildAltReportHr2`). Each match gets `scoringRule`, `scoringSeen`, `healthRun` and
   `otherA/otherB/otherWinner`. The other scoring is hr2 for a stock match, and the sum of the halves'
   stock scores for a health-run one (null unless every half has one). Each half gets `stock`. The
   summary counts (`matchesWithData`, `complete`, `differentWinner`, `rulesDiffer`) are stock matches
   only. `summary.healthRun = { matches, complete, differentWinner }` counts the health-run matches,
   where "different winner" means the stock score puts the other team ahead. A disagreeing match is in
   neither. The page columns are "Score (A - B)" and "Other scoring (A - B)". It marks health-run matches
   "HR", marks disagreeing ones "rule?", and adds a Stock column in the halves of a health-run match.
   `/api/scoring/recent` adds `scoring`, `otherA` and `otherB` per row and a top-level `mode` (read fresh;
   the list stays cached for 60 s).
9. `/scoring` and How to play. With the setting off and no health-run match in the list, both are
   exactly today's text and table. With `all_pugs`, `/scoring` says "This is how PUG matches are scored",
   puts "Why" in the past tense, describes the previous scoring in place of "This is a test", lists
   `!health` / `!scores`, and uses Score / Other scoring columns (marked "+" for health-run matches).
   The same columns are used whenever a health-run match is in the list. How to play's `!scores` line
   follows the setting. It fetches `/api/scoring/recent` for that.
10. Caster: `HealthRunBonus` on every overlay look, and the desk's `!health` box, show Walk / Tank /
    Saferoom / Banked / If they finish when `hud.healthRun` is present. They also show "To beat" whenever
    `toBeat >= 0`. l4dscores sends -1 in a first half ("First round: no target yet" on the desk), and 0 is
    a real second-half target.
11. Bo2 series and carry are untouched and std-only.

### Not done / owner decisions

- The tab title and the SEO title of `/scoring` stay "Health-run Scoring (in testing)" (`src/seo.ts`,
  `web/src/pageTitle.ts` are static). Change both at rollout.
- A match the server reports differently from its rule (e.g. someone set `l4d_score_mode` by hand) is
  alerted and kept off both scales. Its winner and ratings still follow the reported score, as the
  design says.
- `scoring_seen` stays null for matches before 0.3.53, so for them `stockScored` rests on `scoring_rule`
  alone.
- The l4dscores side (riverside12) is built on the deploy branch by another agent. These lines only do
  something once it exposes the four natives and `l4d_score_mode`.

### Verification

`npm run typecheck` clean; `npm run build` OK. The full suite was run once, memory-capped
(`systemd-run --user --scope -p MemoryMax=10G npm test`): 13271 passed, 7 failed. Five of those are
master's known failures: db "creates all tables", matchKindGuard on src/db.ts, and three in streamsApi.
presenceWiring failed under load and passes alone (3/3). carry.test's resume-line order was the one
real failure. Fixed by putting `l4d_score_mode` before the series line; carry, bookingRestore,
bookingRunner and healthRunReal then pass (219/219).

Review fixes (2026-12-03): the `!gg` rule, `sm_pug_version` flags, the `hr2_missing` guard, the setup
order, the `scoring_seen` source, the release reset, the playerStats gates and toBeat are described in
place above. Checks: `npm run typecheck` clean, `npm run build` OK, pug-match rebuilt (only the
pre-existing halflife.inc warning). Affected tests 381/381: playerStats, matchKindAggregates,
stockScoredGuard, healthRunReal, scoreCheck, serverCleaner, orchestrator, CastDesk, Scenes,
bookingRestore, bookingRunner, carry. Full suite, memory-capped: 13280 passed, 6 failed. Five are
master's known failures (db "creates all tables", matchKindGuard on src/db.ts only, three in
streamsApi). The sixth, web Hud.import, is a load flake that passes alone (35/35).

### pug-match 0.3.54 and the site: hold finales, settings, stock parts (2026-12-03)

l4dscores (deploy branch `feature/hr2-real`, b437ad0) added three natives. pug-match 0.3.54 marks all
three optional in `AskPluginLoad2` and feature-checks each before every call, as `Score_GetAltHalf2`
is. Against the live riverside11, which has none of them, every line is the same as 0.3.53's.

- `Score_GetStockParts(completion, distance, healthBonus, survivors)`. In mode 1, ROUND_PARTS'
  `comp=`, `dist=`, `hb=` and `mult=` come from it (`RealScore_StockParts`). With
  `l4d_score_board_health 1` the health bonus netprop shows the team health %. l4dscores keeps the
  engine's own stock bonus, and this native returns it. Stock mode, or no native: the netprops, as before.
- `Score_GetAltHold(sections, holdUnits, covered)` and `Score_GetHrConfig(values[11], token, maxlen)`.
  On a `rule=hr2` ALT_ROUND, two fields go after `tdp=` and before `curve=`, each only when its native is
  there. `hold=` is `%.1f` and is 0.0 off a hold finale. `cfg=` is the native's token as is. A token
  holding anything but digits, `.`, `-` and `,` is not sent.
  ```
  ALT_ROUND map=l4d2_diescraper4_top_361 half=1 surv=a rule=hr2 walk=578 tank=300 door=500 wm=100 dm=100 ws=400.00 wt=200.00 wr=240.00 ts=400.00 tt=200.00 tr=240.00 ds=400.00 dt=200.00 dr=240.00 tankpct=100 tankby=surv tanks=1 in=4 len=15198.0 wp=577.52 td=1.000 tdp=100 hold=6579.0 cfg=38,1100,700,100,200,500,0.25,0.25,50,250,75 curve=... tankat=..,..
  ```
  `len=` is the EFFECTIVE length: the map's own plus the horde ground. The map's own length is
  `len - hold` (Diescraper 4: 15198 - 6579 = 8619). The cfg order is fixed forever: walk_rate, walk_cap,
  walk_fallback, tank_damage, tank_health, door, temp_weight, revive_weight, pills_value, hold_points,
  hold_secs. A new setting goes at the end. The dump `ALT` line carries the same body.
- `ALT_BODY_LEN` 640 to 720. The longest body is now 699. `#assert`s check it against EmitPug's 768
  (`ALT_ROUND ` + body) and DumpLine's 1024 (`ALT ` + body). The build fails if either buffer shrinks
  past it. Checked by reading: PugLog's 976 usable bytes hold `PUG ` + a 64-character token + the 768.
- `!gg` / abandon: a later map's health-run ceiling is max(1900, max(walk cap, walk fallback) + tank
  damage + tank health + door) from `Score_GetHrConfig` (`RealScore_LaterMapHalfCeiling`). Each part is
  rounded on its own, as l4dscores pays them. Without the native it is 1900.

Site:

1. Parse (`parseAltFields`, by name). `hold=` is 0 (not a hold finale), or above 0 and below `len=`, so
   the map's own length stays above 0. Anything else (at or above `len=`, negative, malformed) is read as
   absent and flagged (`holdBad`). `cfg=` is
   validated by `parseHrConfig` (`src/altScore.ts`): exactly 11 comma-separated plain decimals, each
   inside the l4dscores cvar bounds (rate 1..200, cap and fallback 0..5000, tank parts 0..1000, door
   0..2000, weights 0..1, pills 0..200, hold points 0..2000, hold secs 1..600). A valid token is stored
   normalized (`hrConfigToken`). A malformed one is read as absent and flagged (`cfgBad`). The new keys
   are set only when the line carries the token, so a line from an older server parses to exactly
   what it did before. The `wp=` and `tdp=` bounds follow the half's own cap and damage part: 1100 and
   100 without a cfg, as before. An older site reading a 0.3.54 line ignores `hold=` and `cfg=`
   (checked by running the 20bfd009 parser on one). It drops a `tdp=` above 100, alone.
2. Storage (`ensureColumn`, additive, safe to run again): `match_round_alt.hold_units REAL`,
   `match_round_alt.cfg TEXT` (the normalized token), `match_round_alt.cfg_bad INTEGER` (1 when a
   malformed cfg= was sent) and `match_round_alt.hold_bad INTEGER` (1 when a bad hold= was sent). All
   four are NULL on older rows.
3. A server-computed half uses its own cfg, or the built-in `HR2` defaults without one (`rulesOfRow`).
   That applies to the mismatch check (`isMismatchHr2`, `halfPartsHr2(raw, len, share, cfg)`, on the
   effective length) and the public maxima. Halves recalculated from hr1 data keep the defaults.
4. Lengths: the 3% length-changed flag and `latestReportedLengths` (and so the /scoring table and the
   admin map table) use `len - hold`. `latestReportedLengths` skips rows whose own length is not above 0.
   The pool uses the effective length.
5. Admin report (`buildAltReportHr2`): per half `holdUnits`, `cfg`, `cfgBad`, `holdBad` and `cfgOffSite`
   (a valid cfg other than the site's rules; the page marks it "own settings"). Per match `cfgMixed` (a
   completed match whose server-computed halves do not all carry one cfg; a half without one counts as
   its own value) and `cfgOffSite` (some half is off the site's rules). Summary `cfgMixedMatches`,
   `cfgOffSiteMatches`, `cfgBadHalves`, `holdBadHalves`, with red lines on the page when above 0. Map rows
   add `holdUnits`, and their walk pool uses the site's rules.
6. Public: `PublicHealthRunHalf.max = { walk, tank, door, total }` from the half's own numbers (walk is
   the sent pool rounded). The panel shows "of N" under each part. `holdout` is what the holdout adds to
   the pool within the cap, under the half's own rules: round(pool(len) - pool(len - hold)). That is 250
   a section by default below the cap, and 150 for an own length of 25000 with two sections. It shows
   under walking as "pool includes up to 250 for the holdout". `/api/scoring/recent` adds `holdout` per
   match ("Finale walking pool includes up to 250 for the holdout") and `rules`, the site's rule set.
7. Public rules source (review decision): the public page never takes its numbers from a server's cfg=
   line, because one misconfigured box would rewrite it for everyone. The site owns the set:
   `siteHrRules(db)` in `src/altScoringReport.ts`, for now the built-in defaults. It is the one place to
   change when it becomes an admin setting pushed to the servers. `/api/scoring/recent` returns it as
   `rules`, and the admin report checks every server-computed half's cfg against it. `/scoring` reads its
   numbers through one helper, `web/src/hooks/useHrRules.ts` (`hrRulesOf(body)`, `useHrRules()`). It
   returns the site set, else the built-in numbers, shaped like `HR2`. Walking rate and cap, tank,
   saferoom, the weights' wording, the worked examples and the map table follow it. The table shows each
   map's own length. The text says a hold-out finale adds up to 250 walking points per horde on top of
   that, paid at the team's health like other walking, within the cap.
8. Rollout order: the SITE must be deployed before any l4dscores build that sends hold finale effective
   lengths (deploy-hr2 7a68a7e or later). The live site does not understand `hold=`. It would store the
   inflated `len=` as the map's length, and raise "length changed" on the stock finales (hospital05,
   farm05, airport05, smalltown05). It would also feed those lengths into the /scoring table and
   recalculation.

Checks (after the review fixes): `npm run typecheck` clean. `npm run build` OK. pug-match rebuilt (md5
`6093c770c80f60e7a77a6938a3b36dec`, only the old halflife.inc warning). A deliberately broken buffer size
was tried once, and the `#assert` failed the build. Full suite, memory-capped: 13315 passed, 5 failed.
Those 5 are master's known failures (db "creates all tables", matchKindGuard on src/db.ts, three in
streamsApi). New tests: `tests/hr2Settings.test.ts`, `web/src/hooks/useHrRules.test.ts`, and new cases
in the Scoring, HealthRunPanel and AltScoring tests.

The site has no separate half ceiling. The ceiling is the plugin's `!gg` rule above, plus the public
maxima.

### Staff pick: off | selected | all_pugs (owner decision 2026-12-03)

Owner: a trial position so staff can pick single matches, and staff can also turn it on permanently
("let it be staff to choose it and also to turn it on permanently").

1. The setting. `health_run_real_mode` is `off`, `selected` or `all_pugs`; anything else (missing,
   blank, a typo, another case) reads as `off`. Stored `off` / `all_pugs` rows from before are not
   migrated and read exactly as before. Names on screen: "Off", "Selected matches (staff pick)", "All
   PUGs" (`HEALTH_RUN_MODE_LABELS`).
2. The decision (`decideScoringRule`): `hr2` when the setting is `all_pugs`, or it is `selected` and the
   match is picked; `std` otherwise. Only a queue PUG (`origin = 'queue'`, kind `pug`, no booking) can be
   `hr2`; scrims, tournament games, bookings and self-started matches are always `std`.
3. When it is decided. `pushScoreMode` (orchestrator, just before `exec pug_match`, as before) first calls
   `lockScoringRule`: in one synchronous transaction it reads the setting NOW and the pick, writes
   `matches.scoring_rule` and stamps `matches.score_mode_sent_at`. Then probe, fallback to `std` with the
   staff alert, the release reset and every alert work unchanged. A setup retried after the push keeps
   the stored rule (only ever moved down). `matchmaker.ts` still writes a first rule at creation
   (`hr2` only for `all_pugs`); it is what the row says until the push. Change from before: the setting
   is read at the push, not at creation, so turning it off also covers a match still waiting for a box.
   Confirmed by the owner's coordinator as the intended emergency stop: switching the setting to Off
   after a pick (match, lobby or next-PUG pick) cancels health-run scoring for every match whose mode
   was not sent yet. The pick stays stored and has no effect unless the setting goes back to Selected.
4. The pick. Columns `matches.hr_pick INTEGER NOT NULL DEFAULT 0`, `hr_pick_by TEXT` (steamid),
   `hr_pick_at TEXT`, `score_mode_sent_at TEXT`. `POST /api/admin/live/:matchId/health-run {picked}`
   (`setHrPick`). Allowed while the match is `configuring` and `score_mode_sent_at` is null. Refused (409,
   plain message) once the mode was sent ("Locked: the scoring mode was already sent to the server for
   this match..."), for a match that is not a queue PUG, and for a new pick unless the setting is
   `selected` (off: "Health-run scoring is off..."; all_pugs: "Every PUG uses health-run scoring...").
   Unpicking is always allowed before the lock. The UPDATE re-checks the lock in its WHERE. A change is
   audited as `health_run_pick` (target the match id, detail `{picked}`, actor the staff member) and
   posted in the admin feed.
5. The cut-off in practice. The match row is created when the lobby completes (ready check and map
   vote done) and `setupMatch` runs at once; the push is the first thing after logaddress, the log
   secret and the ban push. So in the normal flow the window is the few seconds of rcon connect and the
   ban push, plus however long the match waits for a free server ("Waiting for a server"). Before the
   row exists the forming match is a lobby (Live board > Queue: lobbies, which staff can already
   cancel). Because of that window, the lobby pick and the next-PUG pick below were added; the match
   pick stays for a match waiting for a server.
6. Where staff do it. Live board (`/admin/live`), on each match card: a line "Stock scoring" / "Health-run
   scoring (picked by NAME)" with "Pick for health-run" / "Unpick health-run" while it can change, the
   reason when the button is off, and "locked, sent to the server" after. Hidden for a stock match
   already sent, for non-PUGs, and while the setting is off with nothing picked. The setting itself is
   on the Live board too (a moderator has no Balance desk) and on Balance > Alt scoring (admins). Both
   are `RealModeSetting`, three buttons, a confirm only before All PUGs.
7. Permissions. Staff (`makeRequireMod`: admins and moderators, active) for `GET/POST
   /api/admin/balance/alt-scoring/mode` (all three values) and for the pick. The alt scoring report
   (`GET /api/admin/balance/alt-scoring`) stays admin only. Setting changes are audited as
   `health_run_mode` `{from, to}` with the actor, as before, and now broadcast a refresh.
8. Players are told (`plannedScoringRule`: before the push the decision as it would be made now, after
   it the stored rule): the Play page match panel, the in-progress match page (`/api/matches/:id`
   `ongoing` payload `healthRun`), the Live page card (`LiveMatch.healthRun`, stored rule), the Discord
   match card while it is open (`MatchView.healthRun`, one line with a "How it works" link to /scoring,
   no new post), and the in-game ready-up panel line (`readyNotice`: "S1 - PUG #123 - Health-run
   scoring" after the first 24 bytes, see "Review fixes" below). All link or point to /scoring.
9. /scoring. `/api/scoring/recent` `mode` can be `selected`. Consumers: `/scoring` (title and testing
   text unless `all_pugs`; in `selected` the banner says "Some matches, picked by staff, are scored this
   way for real", and the "This is a test" panel says so too), How to play (`all_pugs` only, so
   `selected` keeps the testing wording) and the tab title (`pageTitle.ts`, `all_pugs` only). The SEO
   title (`src/seo.ts`) drops "(in testing)" only on `all_pugs`.
10. Lobby pick (`src/healthRunPicks.ts`, table `hr_lobby_picks`: lobby_id, picked_by, picked_at,
    source 'staff' | 'next', next_at). On the Live board's Queue panel each pop in its ready check or
    campaign vote has the same control: "Pick for health-run" / "Unpick health-run", with the reason
    when off, "(picked by NAME)" or "(from Next PUG by NAME)". `POST /api/admin/lobbies/:lobbyId/health-run
    {picked}`, staff, audited `health_run_lobby_pick` (target the lobby id, `{picked}`). Same refusals as
    the match pick: a new pick only in `selected`, unpick always; a pop no longer running is 404 ("That
    pop is no longer running..."). When the pop completes, the pick is copied onto the match
    (`transferLobbyPick` inside the transaction that inserts the match: hr_pick 1, hr_pick_by, hr_pick_at)
    and the row deleted, so the decision, the lock and everything after are unchanged. Every other end
    of a pop (failed ready check, staff cancel, a player removed) goes through `dissolveLobby`, which
    releases the pick: dropped, so a re-formed pop has none. At boot, picks for lobbies the restart did
    not bring back are released the same way. Restored lobbies keep their id and their pick.
11. Next-PUG pick: a one-shot, settings row `health_run_next_pick` = `{"by", "at"}`. Live board, in the
    Health-run scoring panel: "Next PUG is health-run" / "Clear". `GET/POST /api/admin/health-run/next
    {on}`, staff, audited `health_run_next` (`{on}`); setting it needs `selected`, clearing is always
    allowed; the overview carries it as `healthRunNext`. The next queue-PUG lobby to FORM takes it
    (`claimNextPick` in `maybeStartLobby`, right after the lobby is created): it becomes that lobby's pick
    with source `next`, visible and unpickable on its row, audited `health_run_next_consume` (actor
    `system`, `{setBy, setAt}`). While the setting is not `selected` a forming lobby does not take it; it
    waits. If that lobby ends without a match (cancelled, failed ready check, player removed, lost in a
    restart) the one-shot comes back with its original setter and time, unless a new one was set
    meanwhile, audited `health_run_next_restore` (actor `system`). It is released before the requeued
    players can re-form, so a re-formed pop takes it again. Unpicking a lobby that took it is a staff
    decision and does not bring it back. Concurrency: the matchmaker is one Node process and every pick
    function is synchronous on one SQLite connection, each in a transaction; `maybeStartLobby` forms
    lobbies one at a time in a loop, so when two pops form together the first takes the one-shot and the
    second sees none.
12. Players see it during the pop (`lobbyRule`: `hr2` for `all_pugs`, or `selected` with a pick): the
    Play page's ready check and campaign vote (`StateSnapshot.lobby.healthRun`) and the Discord pop card
    (ready check and vote, edit of the existing card, `LobbyView.healthRun`) show the same line with the
    /scoring link. A pick made after players readied shows at once (the route broadcasts a refresh, which
    re-renders the page and the card).
13. Rating: unchanged. `src/rating.ts` reads only `matches.winner` (rank order) and the roster, never a
    score or a margin, so a health-run match is rated like any other on the score it was played under.
    Score-margin stats stay behind `stockScored` as listed above.

### Review fixes (2026-12-03, after 1bde54b8)

1. One-shot lost on abort. `matches.hr_pick_source` ('staff' | 'next' | 'next_restored') and
   `matches.hr_next_at` record where a pick came from (`transferLobbyPick` copies the lobby's source;
   the match pick writes 'staff'). `restoreNextFromAbortedMatch` runs from `archiveAborted`, the ending
   every abort path that can reach a match before its mode was sent goes through (staff abort or cancel,
   setup failure, abandon). For an aborted match with a 'next' pick and `score_mode_sent_at` NULL it gives
   the one-shot back (original setter and time; not over a newer one; only in `selected`), audited
   `health_run_next_restore` (actor `system`, target the match id), and marks the match 'next_restored'
   so it never gives it back twice. A match whose mode was sent keeps it spent. A no-show abort only
   happens to a live match, after the push.
2. The setting control (`RealModeSetting`) is driven by refreshed data: on the Live board by the board's
   `healthRunMode` (null until the board loads, no request of its own); elsewhere it loads the setting
   itself and again on every hub refresh. A click is always sent, even on the position shown, and the
   answer shown (the All PUGs confirm only asks when the setting is not already All PUGs).
   `useHubEvent` opens no socket for an empty name list.
3. Leaving Selected (to Off or All PUGs, through the setting route) clears the one-shot, audited
   `health_run_next {on: false, reason: "the setting changed from selected to <mode>"}` with the actor
   who changed the setting. `nextPickView.on` is never true outside `selected`, so the board never says
   the next pop takes it then. A lobby pick taken from the one-shot is not given back outside
   `selected` either.
4. `transferLobbyPick` is wrapped: a failure is logged and the match is played unpicked, never lost.
   `pushScoreMode`'s comment now says that rcon answers, timeouts and send failures never throw, while
   a database error does and setupMatch aborts the match as a setup failure. The `matchmaker_state`
   comment in the schema is back above its table.
5. In-game line. l4dready reads `l4d_ready_league_notice` into `Notice[64]` (63 bytes kept; its own
   "  ·  riversidepug.com" goes into a separate 128-byte line). A health-run match sends the stock line
   followed directly by " - Health-run scoring", the season name shortened when the whole would pass 63
   bytes. (A first version padded the stock line to 24 bytes for the !info panel; the owner's
   coordinator dropped that, because the gap looked broken in the ready panel every player sees.)
   Final strings for match 1234:
   - season "S1": stock `S1 - PUG #1234`, health-run `S1 - PUG #1234 - Health-run scoring` (35 bytes)
   - no season: stock `Riverside PUG #1234`, health-run `Riverside PUG #1234 - Health-run scoring` (40 bytes)
   Known cut: the !info panel (`l4d_Harry_Roto2-AZ_mod_info.sp`, `Config[25]`) keeps 24 bytes and shows
   `S1 - PUG #1234 - Health-`. The clean fix is widening `Config[25]` in that plugin in the deploy repo,
   not part of this branch.
6. How to play, Selected: "Some matches, picked by staff, are scored with Health-run scoring for real;
   you are told before such a match starts, and there these commands show its points: walking, tank and
   saferoom." No "next to the real score" for everyone.
7. Tests: two pops formed in one `maybeStartLobby` pass (`requeueAfterAbort` of 16), release and transfer
   with real rows, the restart releasing an orphan and keeping a restored lobby's pick, the Discord sync
   editing the pop card when a pick is made, abort restore (helper, archive and the real staff abort),
   the mode change clearing the one-shot (helper and route), the setting control following refreshed
   data, and the byte limit of the in-game line.

## Hold finales (owner rulings 2026-12-03)

Problem: walking pays nav flow only, so on a hold finale the holdout paid nothing. Measured (18 halves,
Swamp Fever 4 `c3m4_plantation` and Diescraper 4): button to tank about 92 s (75 to 120), tank fight 71
to 179 s, tank dead to rescue 10 to 35 s. On a finale map the engine's flow goal is the finale trigger,
so the button is 100% of max flow (c3m4 13,480 = 512 points; Diescraper 4 8,619 = 328).

Rule:
- Walking to the button is plain distance, as on any map. It is complete at the button.
- Each holdout horde section is worth 250 points of extra ground (owner: under 300, so a later
  two-horde finale is harder but not worth far too much). Pace check: teams cover about 55 to 70 units
  of map per second, so 90 s of walking is worth 190 to 240.
- The horde's ground is covered by TIME in the horde stage, each survivor at their own health, the
  same as walking: full after 75 s in the stage or when the stage ends (the tank spawns), whichever
  comes first. A team that wipes keeps what it earned.
- The tank fight pays through the tank part only (walking is frozen while a tank is alive, as now).
- By the time the rescue arrives distance is 100%. No separate escape stretch.
- Boarding the rescue is the 500 part: each escaped survivor banks 125 x own health.
- Walk + holdout together stay under the 1,100 cap.
- Gauntlet finales (Haunted Forest 4, Carried Off 4) are plain distance and unchanged.

Implementation idea: treat each horde section as virtual ground of 250 / 38 x 1000 = 6,579 units added
to the map length, with progress through it driven by time, so the existing walking formula, pool, cap
and wire fields carry it (`len=` becomes the effective length; add `hold=<units>` so the site can tell).
