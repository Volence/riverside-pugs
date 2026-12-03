import { HR2 } from '../../../../src/altScore';
import { FULL, GREEN_MAX, type HealthParts } from './healthModel';

/** The two bars of "Your health", shared by the page's builder and the
 *  Discord card so they look the same. HaveBar is what a survivor has at
 *  real size: green health, temp health, pills in hand and revives left,
 *  everything but green faded and striped with its counted quarter solid.
 *  CountsBar is what that adds up to on the same scale, ending at 127.5 =
 *  100%. Both are pictures only (aria-hidden); the text beside them says it. */

/** The have bar's scale in health: a green track of 100, pills 50, revives 60. */
const TOP = GREEN_MAX + HR2.pillStore + HR2.reviveStore;
const w = (health: number) => `${(health / TOP) * 100}%`;

export function HaveBar({ p, revivesLeft }: { p: HealthParts; revivesLeft: number }) {
  return (
    <div class="hb__bar" data-testid="hb-have" aria-hidden="true">
      <span class="hb__track hb__track--green" style={{ width: w(GREEN_MAX) }}>
        <span class="hb__seg hb__seg--green" style={{ width: `${p.green}%` }} />
        {p.temp > 0 && (
          <span class="hb__seg hb__seg--quarter hb__seg--temp" style={{ width: `${p.temp}%` }}>
            <span class="hb__counted" />
          </span>
        )}
      </span>
      <span class="hb__track hb__track--pills" style={{ width: w(HR2.pillStore) }}>
        {p.held > 0 && (
          <span class="hb__seg hb__seg--quarter hb__seg--pills" style={{ width: '100%' }}>
            <span class="hb__counted" />
          </span>
        )}
      </span>
      <span class="hb__track hb__track--revive" style={{ width: w(HR2.reviveStore) }}>
        {[0, 1].map((i) => (
          <span key={i} class={`hb__cell${i < revivesLeft ? ' is-left' : ''}`}>
            {i < revivesLeft && <span class="hb__counted" />}
          </span>
        ))}
      </span>
    </div>
  );
}

export function CountsBar({ p }: { p: HealthParts }) {
  return (
    <div class="hb__bar hb__bar--counts" data-testid="hb-counts" aria-hidden="true">
      <span class="hb__full" style={{ width: w(FULL) }}>
        <span class="hb__seg hb__seg--green" style={{ width: `${(p.greenCounts / FULL) * 100}%` }} />
        <span class="hb__seg hb__seg--temp" style={{ width: `${(p.tempCounts / FULL) * 100}%` }} />
        <span class="hb__seg hb__seg--pills" style={{ width: `${(p.heldCounts / FULL) * 100}%` }} />
        <span class="hb__seg hb__seg--revive" style={{ width: `${(p.revivesCounts / FULL) * 100}%` }} />
        <span class="hb__fullmark">100%</span>
      </span>
    </div>
  );
}
