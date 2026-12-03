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
