# Unranked queue: design

Owner conversation, 2026-12-08 (first Saferoom Night test). Status: design, not built.

## Why

Saferoom Nights work: newer players have fun, but most are not ready for ranked. Of the nine players in Saferoom
games on 12-08, five had never played a ranked PUG, two played their first that day, two were regulars. Between nights
they have nowhere to get games. An always-on unranked queue gives them a place to practice.

This is the opposite of the "expert queue" the owner declined on 2026-12-07 (memory `pug-queue-split-ruling`): that one
would have split the ranked players; this one mostly adds players who are not in the ranked queue at all. It is fine if
it does not fill often. It still has to exist for the people who would not otherwise play.

## Goals

- An always-on second queue, "Unranked", beside the ranked queue, on the site and on Discord.
- Games from it never touch rating, seasons, leaderboards, weekly awards, skeet posts or any other ranked figure.
- Players see their unranked kills, skeets and games on their profile, in an Unranked section apart from ranked.
- Saferoom Night games belong to the same "unranked" pool for stats.
- Flaking is punished the same way as in ranked (it ruins seven other people's game either way).

## Non-goals (now)

- Limiting who may join (new players only, or barring rough players). Owner: later, if it becomes a problem; staff
  handle stompers by hand meanwhile. The design must make it easy to add (see "Who may join").
- Side games for the unranked queue.
- Changing how Saferoom Nights run.

## Anti-goals

- Anything unranked leaking into a ranked figure. A regular farming newcomers must not climb a leaderboard with it.
- A player able to dodge a timeout by playing the other queue.
- The ranked queue getting slower because of unranked (ranked wins every conflict).

## Owner decisions (2026-12-08)

1. **Anyone can join.** No rating or games-played limit. Stomping newcomers is handled by staff.
2. **Stats count, apart.** Each profile gets an Unranked section: games, wins/losses, kills, skeets, damage, the same
   kinds of numbers the ranked section shows. Unranked is never in leaderboards, awards, skeet posts, rating, chemistry,
   endorsements or balance analytics.
3. **Saferoom Night games are unranked too** for that section (they are already stored with player stats, so past
   nights appear without a backfill).
4. **One shared penalty record.** Ready-check fails, no-shows and abandons in unranked go on the same record as ranked.
   A timeout or ban from either blocks both queues.
5. **Abandon = same as ranked** by default: the game ends and the abandon ban applies (1, 3, 7 days in 30 days).
6. **Unranked gets its own penalty settings**, defaulting to the ranked values, so they can be tuned apart later.
7. **A player may sit in both queues at once.**
8. **Same config as ranked**, "for balance": the same game config / rules on the server and the same team balancing.
9. **Ranked gets box priority**; boxes are plentiful now, so this is a tie-break, not a feature to polish.
10. Approach 1 below.
11. **Ranked guard:** at 6 of 8 in ranked, players in both are taken out of unranked (see "The two queues").
12. **Visibility:** same as a ranked game, clearly labelled Unranked (see "Visibility").
13. **Own Discord channel** for the unranked queue, with a link line on the ranked card.

## Behaviour

### The two queues

- Two queue panels on the site's queue page. On Discord the unranked queue has **its own channel** (owner, 12-08; a
  new setting for its channel id): its card, pop and ready-check messages and its "almost full" alert all post there,
  never in the ranked queue channel. The ranked card gets one extra line showing the unranked count with a link to
  that channel (e.g. "Unranked: 5/8, join in #unranked-queue"), so ranked players still see when unranked is close.
  The unranked card is titled "Unranked 4v4" and says it is practice that does not change your rating. The ranked card's footer text ("it is the
  same queue") stays true per queue: site and Discord share each queue.
- Join/Leave per queue. Same join rules as ranked (Discord linked and in the server, not banned, not timed out, not in
  a lobby or open match), plus the "may join unranked" check (always yes for now).
- **In both:** when one queue pops, the player leaves the other queue. Nobody is ever in two ready checks or two
  matches.
- **Failed pop:** a player put back after a pop fails through no fault of their own (someone else missed the ready
  check, staff cancel) goes to the front of the queue that popped, as ranked does today, AND back into the other queue
  at the back if they were in it when the pop took them.
- **Ranked close to popping (owner, 12-08):** when the ranked queue reaches 6 of 8 (its own setting,
  `unranked_ranked_guard`, default 6), every player in both queues is taken out of the unranked queue and stays in
  ranked, so an unranked pop can never pull players from a ranked queue that is about to pop. Each is told why (site
  notice, and on Discord if they joined there). While ranked is at or above the guard, a ranked-queued player's
  unranked Join is refused with the same reason. (My call, Claude:) if ranked falls back under the guard without
  popping, they are not put back automatically; they can join unranked again.
- **Simultaneous pops:** ranked is evaluated first; a player it takes is no longer available to unranked, whose pop
  then waits for one more player.
- **After a match:** the "queue again" offer puts the player back in the queue the match came from.
- Duos work the same in unranked (both in, or neither; the same duo pairing applies to both queues).
- The voice requirement to ready up, the ready-check length and the campaign vote are the same as ranked.
- No side games from the unranked queue.

### Inside an unranked game

- Saved as a new match kind **`unranked`** (origin `queue`). Rating already ignores any kind but `pug`
  (src/rating.ts), and most ranked figures filter through `completedPug()` (src/matchKinds.ts). NOT all: several
  readers filter on `origin = 'queue'` with no kind check (src/balanceValues.ts, src/balanceControl.ts,
  src/queueActivity.ts, src/discord/modCallCard.ts at least) and tests/matchKindGuard.test.ts does not catch them.
  Audit every `origin = 'queue'` site and add a kind check (or extend the guard test to cover them).
- The team split uses the same balancer, but unranked matches are NOT written to the stat-balance analytics
  (`logBalance`, the holdout): those measure ranked balance.
- Same game config as ranked (`standard`, the same `pug_match` cfg on the box) and the same scoring rule a new queue
  PUG would get. Teams are balanced the same way, by rating (including the newcomer prior): ratings do not change, but
  they still spread strong players across the two sides, which protects newcomers.
- The one-shot "Next PUG is health-run" staff pick applies to the ranked queue only (builder's call; see below).
- Penalties:
  - Ready-check fail and no-show: recorded on the shared `penalties` table, with a new column saying which queue the
    offense came from. The offense count in the window is shared. (My call, Claude:) the newest offense's queue picks
    the ladder, the shared count picks the rung, and a timeout never gets shorter because of a later offense: the
    player's timeout ends at the later of the new end and any end already running. Lengths stay computed at read time
    as today (no stored length), so lift and clear on the admin player page behave as now.
  - Abandon: the match ends (aborted; no `!gg` decided result, that is a rating concept) and the abandon ban applies,
    counted on the same 30-day tally, its length from the unranked abandon ladder setting. The ban reason must keep the
    `Abandoned match #N` form so the shared tally counts it.
  - No rating penalty (there is no rating to touch).
- New settings, each defaulting to the ranked value:
  - `unranked_penalty_minutes` (ranked: `penalty_minutes`, default `[5, 15, 60, 1440]`)
  - `unranked_noshow_penalty_minutes` (ranked: `noshow_penalty_minutes`, default `[60, 180, 1440]`)
  - `unranked_abandon_ban_minutes` (ranked: the `LADDER_MINUTES` constant in src/abandon.ts, `[1440, 4320, 10080]`;
    builder's call whether ranked also moves to a setting while here)
  - `unranked_queue_enabled` (on/off switch for the whole queue; off hides the card and panel and refuses joins)
  Shared, not duplicated: `penalties_enabled`, `penalty_window_days`.

### Visibility (owner, 12-08: same as ranked, clearly labelled)

An unranked game gets everything a ranked queue game gets, each clearly marked "Unranked": the Discord match and
result cards (titled e.g. "Riverside Unranked #N", not "Riverside PUG #N"), the "Match #N final" line in the PUG feed,
public match lists and the live page, and casting (src/cast/access.ts allows `pug` and `tournament` today; add
`unranked`). Lists that read `completedPug()` today need `unranked` added where they are match lists, not figures.
Nothing ranked-only (SR change, placement, rank) is shown for it.

### Profiles

- A new **Unranked** section on each profile: totals (games, W/L, kills, skeets, damage, the per-game stats the ranked
  section shows that make sense without SR) and the recent-games list. It reads unranked queue games and Saferoom Night
  games together. Today Saferoom games already show as a separate list with no totals
  (src/playerQueries.ts, `completedSaferoom`); that list becomes this section.
- A new `completedUnranked()` in src/matchKinds.ts: `kind = 'unranked'` OR a completed Saferoom game. Saferoom games
  keep their stored kind (`scrim` + `saferoom_night_id`); nothing is converted.
- Not season-scoped (like the Saferoom list today): shown the same in every season view and in Career.

### Getting it to fill

- An opt-in "unranked almost full" ping, posted in the unranked channel: a separate Discord role, pinged at a threshold (default 6/8) with the same
  one-open-alert, edit-don't-repost, cooldown behaviour as the ranked alert (src/discord/queueAlert.ts). Own settings:
  role id, threshold, cooldown.

### Who may join (design seam for later)

One function decides whether a player may join the unranked queue, next to the existing queue gate
(src/queueGate.ts). Today it always allows. It is the single place later rules plug into, so adding them touches nothing
else:
- "new players only": fewer than N completed ranked PUGs (a setting, off now);
- a staff "barred from unranked" flag per player (with reason, set from the admin player page).
Every unranked join path (site, Discord button, requeue after match, put back after a failed pop) must go through it.

## Approaches considered

1. **One matchmaker, two queues (chosen).** `Matchmaker` (src/matchmaker.ts) holds a queue per mode; a lobby carries
   its mode into the match it creates. The cross-queue rules (in both, ranked first on a tie, put back in both) live in
   one place. Cost: a careful change to the biggest queue file; needs thorough tests.
2. **A second Matchmaker instance for unranked.** Ranked code barely changes, but the two instances must keep asking
   each other for the in-both rules, duos and the saved queue state get touched by both, and fixes drift between
   copies.
3. **Unranked stored as `pug` with a "doesn't count" flag.** Fewer new pieces, but ~40 files build ranked figures from
   `completedPug()`; each would need the flag and one miss leaks unranked into ranked. Contradicts decision 2.

## Constraints and things that exist

- `matches.kind` has a CHECK (`'pug','scrim','tournament'`); widening it needs the table rebuild helper
  `widenCheck` in src/db.ts.
- tests/matchKindGuard.test.ts pins that ranked figures use `completedPug()`; keep that guard meaningful.
- The saved queue/lobby state (Matchmaker `changed()` / `restore()`) must survive a web restart for both queues, the
  way it does for ranked today (deploys happen mid-evening).
- 18 source files talk to the matchmaker (routes, Discord sync/commands/duo buttons, server pool and release, side
  games, widgets, streams view, tickets). Each needs to say which queue it means or be checked that ranked-only is
  right. Side games stay tied to the ranked queue.
- Ranked-only checks that must stay ranked-only: slowReadyup (`kind = 'pug'`), admin conduct counts, weekly awards.
- Pug web deploys: from a tree that contains everything already live (memory `pug-saferoom-nights`).

## Left to the builder

- Data shapes for the queue snapshot, API and web state; naming.
- Exact layout of the second queue panel and Discord card (follow the existing ones).
- Whether `lastFailure`/notices, queue stints (`recordQueueStint`) and queue activity stats get a mode column or stay
  ranked-only (they are reporting, not behaviour).
- Whether the abandon ladder for ranked moves to a setting at the same time.
- The order of work and the test plan.
