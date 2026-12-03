import { HR2, walkPoolHr2 } from '../../../../src/altScore';
import { ALT_MAP_LENGTHS, STOCK_VERSUS_MAPS } from '../../../../src/altMapLengthTable';
import { CountsBar, HaveBar } from './HealthBars';
import { FRESH_SPLIT, GREEN_MAX, PRESETS, REVIVE_HEALTH, aboutPct, healthParts } from './healthModel';
import { MAX_TOTAL, MAX_WALK, SCENARIOS, simulate } from './halfModel';
import { SAFEROOM_TAKEAWAY, SaferoomVisual, TANK_CARD_TAKEAWAY, TankVisual, WALK_TAKEAWAY, WalkingVisual } from './PartVisuals';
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
const WORDS = ['none', 'one', 'two', 'three', 'all four'];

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
        <p class="dcard__sub">Being tested. The real score has not changed.</p>
        <p class="dcard__count">1 of {CARD_COUNT}</p>
      </header>

      <section class="dcard__health">
        <h2 class="dcard__h">Your health <span class="dcard__hint">solid part = what counts</span></h2>
        <div class="dcard__bars">
          <div class="dcard__seglabels" aria-hidden="true">
            <span>Health {GREEN_MAX}</span><span>Pills {HR2.pillStore}</span><span>Revives 2 x {REVIVE_HEALTH}</span>
          </div>
          <HaveBar p={fresh} revivesLeft={2} />
          <p class="dcard__legend">
            <span><span class="hb__swatch hb__swatch--green" aria-hidden="true" />Green health counts in full.</span>
            <span><span class="dcard__qswatch" aria-hidden="true" />Pills and revives are worth a quarter of green health, point for point.</span>
          </p>
          <CountsBar p={fresh} />
          <p class="dcard__fresh" data-testid="discord-split">
            Fresh survivor = 100%: green about {aboutPct(FRESH_SPLIT.green)}%, pills and revives the other {aboutPct(FRESH_SPLIT.extras)}%.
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
        <p class="dcard__exlabel">Example: a rough half on Dead Air 3, {WORDS[end.up]} in at {Math.round(end.health * 100)}% health</p>
        <p class="dcard__sum" data-testid="discord-sum">
          <span><small>Walking</small>{n(end.walk)}</span>
          <span class="dcard__op">+</span>
          <span><small>Tank</small>{n(end.tankDmg + end.tankHealth)}</span>
          <span class="dcard__op">+</span>
          <span><small>Saferoom</small>{n(end.door)}</span>
          <span class="dcard__op">=</span>
          <span class="dcard__total"><small>of {n(MAX_TOTAL)}</small>{n(end.total)}</span>
        </p>
        <p class="dcard__url">{URL_TEXT}</p>
      </footer>
    </div>
  );
}

export const CARD_COUNT = 4;
const URL_TEXT = 'riversidepug.com/scoring';

/** Cards 2 to 4: one way to earn each, the same header and URL as card 1. */
function PartCard({ index, name, rule, children, takeaway }: {
  index: number; name: string; rule: string; children: ComponentChildren; takeaway: string;
}) {
  return (
    <div class="dcard dcard--part svscore" data-testid={`discord-card-${index}`}>
      <header class="dcard__phead">
        <p class="dcard__eyebrow">Health-run scoring. Being tested, the real score has not changed.</p>
        <p class="dcard__count">{index} of {CARD_COUNT}</p>
        <h1 class="dcard__ptitle">{name}</h1>
        <p class="dcard__prule">{rule}</p>
      </header>
      <div class="dcard__pbody">{children}</div>
      <footer class="dcard__pfoot">
        <p class="dcard__takeaway">{takeaway}</p>
        <p class="dcard__url">{URL_TEXT}</p>
      </footer>
    </div>
  );
}

export function WalkingCard() {
  return (
    <PartCard index={2} name="Walking" takeaway={WALK_TAKEAWAY}
      rule={`Paid as you move, at your health. A rough half on Dead Air 3, ${n(MAX_WALK)} walking points.`}>
      <WalkingVisual variant="card" />
    </PartCard>
  );
}

export function TankCard() {
  return (
    <PartCard index={3} name="Tank" takeaway={TANK_CARD_TAKEAWAY}
      rule={`${HR2.tankDmgPool + HR2.tankHealthPool} = ${HR2.tankDmgPool} for damage + ${HR2.tankHealthPool} for team health when it dies.`}>
      <TankVisual variant="card" />
    </PartCard>
  );
}

export function SaferoomCard() {
  return (
    <PartCard index={4} name="Saferoom" takeaway={SAFEROOM_TAKEAWAY}
      rule={`${HR2.doorPool}. Each survivor who gets in banks up to ${HR2.doorPool / HR2.teamSize}, at their own health.`}>
      <SaferoomVisual variant="card" />
    </PartCard>
  );
}

/** The set, in order, for the generator script. */
export const DISCORD_CARDS = [DiscordCard, WalkingCard, TankCard, SaferoomCard] as const;
