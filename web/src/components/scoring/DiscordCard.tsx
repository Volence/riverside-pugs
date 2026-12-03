import { HR2, walkPoolHr2 } from '../../../../src/altScore';
import { ALT_MAP_LENGTHS, STOCK_VERSUS_MAPS } from '../../../../src/altMapLengthTable';
import { CountsBar, HaveBar } from './HealthBars';
import { PRESETS, healthParts } from './healthModel';
import { MAX_TOTAL, SCENARIOS, simulate } from './halfModel';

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
  // Tracks are drawn to their pool: walking at the average stock map's
  // walking points, tank 300, saferoom 500.
  const AVG_WALK = averageStockWalk();
  const rows = [
    { cls: 'walk', name: 'Walking', size: `${HR2.walkRate} per 1,000 units of map`, max: AVG_WALK, text: 'Paid as you move, at your health' },
    { cls: 'tank', name: 'Tank', size: n(tank), max: tank, text: `${HR2.tankDmgPool} for damage + ${HR2.tankHealthPool} for health when it dies` },
    { cls: 'door', name: 'Saferoom', size: n(HR2.doorPool), max: HR2.doorPool, text: 'Each survivor banks a share at their health' },
  ];
  return (
    <div class="dcard svscore" data-testid="discord-card">
      <header class="dcard__head">
        <h1 class="dcard__title">Health-run scoring</h1>
        <p class="dcard__sub">Being tested. The real score has not changed.</p>
      </header>

      <section class="dcard__health">
        <h2 class="dcard__h">Your health</h2>
        <div class="dcard__bars">
          <HaveBar p={fresh} revivesLeft={2} />
          <p class="dcard__legend">
            <span><span class="hb__swatch hb__swatch--green" aria-hidden="true" />Green health counts in full</span>
            <span><span class="dcard__qswatch" aria-hidden="true" />Pills and revives count a quarter</span>
          </p>
          <CountsBar p={fresh} />
          <p class="dcard__fresh">A fresh survivor is 100%</p>
        </div>
      </section>

      <section class="dcard__earn">
        <h2 class="dcard__h">Three ways to earn</h2>
        {rows.map((r) => (
          <div key={r.cls} class={`dcard__row hm--${r.cls}`}>
            <p class="dcard__rowhead"><span class="dcard__name">{r.name}</span><span class="dcard__size">{r.size}</span></p>
            <div class="hm__track dcard__track" style={{ width: `${(r.max / AVG_WALK) * 100}%` }}>
              <span class="hm__fill" style={{ width: '100%' }} />
            </div>
            <p class="dcard__rowtext">{r.text}</p>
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
        <p class="dcard__url">riversidepug.com/scoring</p>
      </footer>
    </div>
  );
}
