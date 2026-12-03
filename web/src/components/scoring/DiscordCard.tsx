import { HR2, walkPoolHr2 } from '../../../../src/altScore';
import { ALT_MAP_LENGTHS, STOCK_VERSUS_MAPS } from '../../../../src/altMapLengthTable';
import { CountsBar, HaveBar } from './HealthBars';
import { FRESH_SPLIT, GREEN_MAX, PRESETS, REVIVE_HEALTH, aboutPct, healthParts } from './healthModel';
import { MAX_TOTAL, SCENARIOS, simulate } from './halfModel';
import { SAFEROOM_TAKEAWAY, SaferoomVisual, TANK_TAKEAWAY, TankVisual, WALK_TAKEAWAY, WalkingVisual, walkResult } from './PartVisuals';
import type { ComponentChildren } from 'preact';

/** A still image of health-run scoring for Discord, 1600 x 900, for people
 *  who will not click through to /scoring. Not a page on the site: the
 *  script scripts/scoring-discord-card.tsx renders it to static HTML and
 *  screenshots it (steps in docs/scoring-discord-card.md). The bars are the
 *  page's own (HealthBars.tsx) and every number comes from the rule module
 *  and the page's half model, so regenerating it after a rule change keeps
 *  it true. Large type and few words: Discord shows it about 550 px wide on
 *  a phone. */

const n = (v: number) => v.toLocaleString('en-US');
const WORDS = ['No', 'One', 'Two', 'Three', 'All four'];
export const TESTING = 'Being tested. The real score has not changed.';
export const OVERVIEW_IDEA = 'You earn points for staying healthy the whole map, not only for reaching the saferoom.';

/** The 16 stock maps' average walking points (713 with the built-in lengths). */
export function averageStockWalk(): number {
  const maps = STOCK_VERSUS_MAPS.flatMap((c) => c.maps);
  return maps.reduce((acc, m) => acc + walkPoolHr2(ALT_MAP_LENGTHS[m]), 0) / maps.length;
}

export function DiscordCard() {
  const fresh = healthParts(PRESETS.find((p) => p.id === 'fresh')!.state);
  const rough = SCENARIOS.find((s) => s.id === 'rough')!;
  const end = simulate(rough, 1);
  const tank = HR2.tankDmgPool + HR2.tankHealthPool;
  // Walking has no fixed size: the stock maps' average (713) rounded to "about 700".
  const walkAbout = Math.round(averageStockWalk() / 100) * 100;
  const mapAbout = Math.round((averageStockWalk() + tank + HR2.doorPool) / 100) * 100;
  const rows = [
    { cls: 'walk', name: 'Walking', about: true, size: walkAbout, text: 'Paid as you move, at your health',
      small: `${HR2.walkRate} per 1,000 units of map, up to ${n(HR2.walkCap)}` },
    { cls: 'tank', name: 'Tank', about: false, size: tank, text: `${HR2.tankDmgPool} for damage + ${HR2.tankHealthPool} for team health when it dies`, small: null },
    { cls: 'door', name: 'Saferoom', about: false, size: HR2.doorPool, text: 'Each survivor banks a share at their own health', small: null },
  ];
  return (
    <div class="dcard svscore" data-testid="discord-card">
      <header class="dcard__head">
        <h1 class="dcard__title">Health-run scoring</h1>
        <p class="dcard__idea">{OVERVIEW_IDEA}</p>
        <p class="dcard__small2">{TESTING}</p>
        <p class="dcard__count">1 of {CARD_COUNT}</p>
      </header>

      <section class="dcard__health">
        <p class="dcard__barlabel">What a fresh survivor has</p>
        <div class="dcard__bars">
          <div class="dcard__seglabels" aria-hidden="true">
            <span>Health {GREEN_MAX}</span><span>Pills {HR2.pillStore}</span><span>Revives 2 x {REVIVE_HEALTH}</span>
          </div>
          <HaveBar p={fresh} revivesLeft={2} />
          <div class="dcard__underlabels">
            <span>Counts in full</span><span>Only a quarter counts</span>
          </div>
          <p class="dcard__barlabel dcard__arrow">What it counts as: 100%</p>
          <CountsBar p={fresh} />
          <p class="dcard__fresh" data-testid="discord-split">
            Green is about {aboutPct(FRESH_SPLIT.green)}% of it. Pills and revives are the other {aboutPct(FRESH_SPLIT.extras)}%.
          </p>
        </div>
      </section>

      <section class="dcard__earn">
        <h2 class="dcard__h">Three ways to earn <span class="dcard__hint" data-testid="discord-map-total">A map is worth about {n(mapAbout)}</span></h2>
        {rows.map((r) => (
          <div key={r.cls} class={`dcard__row dcard__row--${r.cls}`}>
            <p class="dcard__num">{r.about && <small>about</small>}{n(r.size)}</p>
            <div class="dcard__rowbody">
              <p class="dcard__name">{r.name}</p>
              <p class="dcard__rowtext">{r.text}</p>
              {r.small && <p class="dcard__small">{r.small}</p>}
            </div>
          </div>
        ))}
      </section>

      <footer class="dcard__example">
        <p class="dcard__exlabel">
          Example: a rough half on Dead Air 3. {end.up === 4 ? 'Everyone' : `${WORDS[end.up]} survivors`} made it, at {Math.round(end.health * 100)}% health.
        </p>
        <p class="dcard__url">{URL_TEXT}</p>
        <p class="dcard__sum" data-testid="discord-sum">
          Walking {n(end.walk)} + Tank {n(end.tankDmg + end.tankHealth)} + Saferoom {n(end.door)} = <strong>{n(end.total)}</strong>
          <span class="dcard__perfect">A perfect half there is {n(MAX_TOTAL)}.</span>
        </p>
      </footer>
    </div>
  );
}

export const CARD_COUNT = 4;
const URL_TEXT = 'riversidepug.com/scoring';

/** Cards 2 to 4: one way to earn each, the same header and URL as card 1. */
function PartCard({ index, name, idea, children, foot }: {
  index: number; name: string; idea: string; children: ComponentChildren; foot: ComponentChildren;
}) {
  return (
    <div class="dcard dcard--part svscore" data-testid={`discord-card-${index}`}>
      <header class="dcard__phead">
        <p class="dcard__count">{index} of {CARD_COUNT}</p>
        <h1 class="dcard__ptitle">{name}</h1>
        <p class="dcard__prule">{idea}</p>
        <p class="dcard__small2">Health-run scoring. {TESTING}</p>
      </header>
      <div class="dcard__pbody">{children}</div>
      <footer class="dcard__pfoot">
        <div class="dcard__takeaway">{foot}</div>
        <p class="dcard__url">{URL_TEXT}</p>
      </footer>
    </div>
  );
}

export function WalkingCard() {
  return (
    <PartCard index={2} name="Walking" idea="Every step pays points, at the health you have when you take it."
      foot={<><p>{walkResult()}</p><p>{WALK_TAKEAWAY}</p></>}>
      <WalkingVisual variant="card" />
    </PartCard>
  );
}

export function TankCard() {
  return (
    <PartCard index={3} name="Tank" foot={<p>{TANK_TAKEAWAY}</p>}
      idea={`Up to ${HR2.tankDmgPool} for hurting it, and up to ${HR2.tankHealthPool} for your team's health when it dies.`}>
      <TankVisual variant="card" />
    </PartCard>
  );
}

export function SaferoomCard() {
  return (
    <PartCard index={4} name="Saferoom" foot={<p>{SAFEROOM_TAKEAWAY}</p>}
      idea={`Each survivor who makes it in banks up to ${HR2.doorPool / HR2.teamSize}, at their own health. ${HR2.doorPool} in all.`}>
      <SaferoomVisual variant="card" />
    </PartCard>
  );
}

/** The set, in order, for the generator script. */
export const DISCORD_CARDS = [DiscordCard, WalkingCard, TankCard, SaferoomCard] as const;
