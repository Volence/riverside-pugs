# Health-run scoring: the Discord cards

A set of four 1600 x 900 PNGs that explain health-run scoring on their own, for a Discord post (people who
will not open /scoring): 1 the overview (health and the three sizes), 2 walking, 3 tank, 4 saferoom. They
are not pages on the site: there is no route for them.

- Layout: `web/src/components/scoring/DiscordCard.tsx` (`DISCORD_CARDS`), styles under `.dcard` in
  `web/src/styles/app.css`. Cards 2 to 4 use the same pictures as "Three ways to earn points" on the page
  (`PartVisuals.tsx`, numbers in `partsModel.ts`, pinned by `partsModel.test.ts`), at card size (`.pv--card`).
- It reuses the page's health bars (`HealthBars.tsx`) and takes every number from the rule numbers in scope
  (`useHrRulesInScope` in `web/src/hooks/useHrRules.ts`) and the page's half model (`halfModel.ts`, the
  "Rough run, still made it" story), so it stays true when a constant changes. The script renders with no
  provider, so the cards use the built-in numbers (`src/altScore.ts` HR2); the /scoring page provides the
  site's rule set (`/api/scoring/recent` `rules`) to the same pictures. `DiscordCard.test.tsx` pins the text
  and numbers.
- Renderer: `scripts/scoring-discord-card.tsx` renders the card with Preact into a happy-dom document,
  wraps it in a static page with the site's CSS inlined, and screenshots it with headless Chrome.

## Regenerate

From the repo root (needs `google-chrome-stable` and the network for the site's Google fonts):

```
npx tsx --tsconfig web/tsconfig.json scripts/scoring-discord-card.tsx --set /path/to/dir
```

writes `health-run-scoring-discord-1.png` to `-4.png`, a 550 px wide preview of each (`-N-550.png`, about
how Discord shows it on a phone) and card 1 again as `health-run-scoring-discord.png`. With a file path in
place of `--set <dir>` it writes card 1 only, as before.

For each card the script prints `card N layout: {"height":900,"overflow":[]}` and exits non-zero if not.
Anything listed under `overflow` (past the card's edges, into its 80 px side margins, or a picture taller
than the room it has) means a longer number or label no longer fits: shorten the text or tighten the
`.dcard` spacing until it is clean, then look at every card at full size and at the 550 px preview.

Text on the card stays at 30 px or more so it is still readable at that size. No emojis and no em dashes.
