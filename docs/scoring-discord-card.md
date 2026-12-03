# Health-run scoring: the Discord still

A 1600 x 900 PNG that explains health-run scoring on its own, for a Discord post (people who will not
open /scoring). It is not a page on the site: there is no route for it.

- Layout: `web/src/components/scoring/DiscordCard.tsx`, styles under `.dcard` in `web/src/styles/app.css`.
- It reuses the page's health bars (`HealthBars.tsx`) and takes every number from the rule module
  (`src/altScore.ts`) and the page's half model (`halfModel.ts`, the "Rough run, still made it" story), so
  it stays true when a constant changes. `DiscordCard.test.tsx` pins the text and numbers.
- Renderer: `scripts/scoring-discord-card.tsx` renders the card with Preact into a happy-dom document,
  wraps it in a static page with the site's CSS inlined, and screenshots it with headless Chrome.

## Regenerate

From the repo root (needs `google-chrome-stable` and the network for the site's Google fonts):

```
npx tsx --tsconfig web/tsconfig.json scripts/scoring-discord-card.tsx /path/to/health-run-scoring-discord.png
```

Add `--html /path/to/card.html` after the PNG path to keep the static page too.

The script prints `layout: {"height":900,"overflow":[]}`. A height above 900 or anything listed under
`overflow` means a longer number or label pushed the card past its edges: shorten the text or tighten the
`.dcard` spacing until it is clean, then look at the PNG at full size and scaled to 550 px wide (about how
Discord shows it on a phone), for example:

```
python3 -c "from PIL import Image; im = Image.open('card.png'); im.resize((550, 309), Image.LANCZOS).save('card-550.png')"
```

Text on the card stays at 30 px or more so it is still readable at that size. No emojis and no em dashes.
