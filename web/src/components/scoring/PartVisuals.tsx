import { HR2 } from '../../../../src/altScore';
import { saferoomPart, tankCases, walkingPart, type TankCase } from './partsModel';

/** One small picture per way to earn, used in "Three ways to earn points"
 *  and, at a larger size, on the Discord cards (variant "card"). Numbers
 *  come from partsModel.ts. Labels are HTML so they stay readable when the
 *  picture is narrow; colour is never the only signal. */

type Variant = 'page' | 'card';
const n = (v: number) => v.toLocaleString('en-US');
const pctOf = (v: number) => `${Math.round(v * 100)}%`;

export const WALK_TAKEAWAY = 'Same ground, fewer points once you are hurt.';
export const TANK_TAKEAWAY = 'Damage counts even on a wipe. Health counts only if it dies.';
/** The card has no room for the untouched line, so its takeaway carries it. */
export const TANK_CARD_TAKEAWAY = 'Damage counts even on a wipe. A tank never touched pays 0.';
export const SAFEROOM_TAKEAWAY = 'Everyone who gets in banks their own share, at their own health.';

export function WalkingVisual({ variant = 'page' }: { variant?: Variant }) {
  const { line, marks } = walkingPart();
  const X = (p: number) => p * 100;
  const Y = (h: number) => 100 - h * 100;
  const pts = line.map(([p, h]) => `${X(p).toFixed(2)},${Y(h).toFixed(2)}`).join(' ');
  return (
    <figure class={`pv pv-walk pv--${variant}`} data-testid="walk-visual">
      <figcaption class="pv__keys">
        <span class="pv__key"><span class="pv__sw pv__sw--earned" aria-hidden="true" />Points earned</span>
        <span class="pv__key"><span class="pv__sw pv__sw--missed" aria-hidden="true" />Points missed</span>
        <span class="pv__key"><span class="pv__sw pv__sw--full" aria-hidden="true" />Full health</span>
      </figcaption>
      <div class="pv-walk__calls" data-testid="walk-marks">
        {marks.map((m) => (
          <p key={m.at} class={`pv-walk__call${m.at === 1 ? ' is-last' : ''}`} style={{ left: `${X(m.at)}%` }}>
            <span class="pv-walk__at">{pctOf(m.at)} of the map</span>
            <span class="pv-walk__val"><strong>{n(m.earned)}</strong> of {n(m.possible)}</span>
          </p>
        ))}
      </div>
      <div class="pv-walk__plot">
        <svg viewBox="0 0 100 100" preserveAspectRatio="none" role="img"
          aria-label={`Team health falls from 100% to ${pctOf(line[line.length - 1][1])} across the map`}>
          <polygon class="pv-walk__missed" points={`0,0 100,0 ${pts.split(' ').reverse().join(' ')}`} />
          <polygon class="pv-walk__earned" points={`0,100 ${pts} 100,100`} />
          <line class="pv-walk__full" x1="0" x2="100" y1="0.5" y2="0.5" vector-effect="non-scaling-stroke" />
          {marks.map((m) => (
            <line key={m.at} class="pv-walk__tick" x1={X(m.at)} x2={X(m.at)} y1="0" y2="100" vector-effect="non-scaling-stroke" />
          ))}
          <polyline class="pv-walk__line" points={pts} vector-effect="non-scaling-stroke" />
        </svg>
      </div>
      <div class="pv-walk__x" aria-hidden="true"><span>Start</span><span>Saferoom</span></div>
    </figure>
  );
}

function TankPanel({ c }: { c: TankCase }) {
  const why = c.teamHealth !== null ? `team health ${pctOf(c.teamHealth)} when it died` : 'nobody standing at the end';
  return (
    <div class={`pv-tank__panel pv-tank__panel--${c.id}`} data-testid={`tank-${c.id}`}>
      <p class="pv-tank__title">{c.label}</p>
      <div class="pv-tank__hp">
        <span class="pv-tank__hplabel">Tank health left: {pctOf(c.tankLeft)}</span>
        <span class="pv-tank__hpbar" aria-hidden="true"><span style={{ width: `${c.tankLeft * 100}%` }} /></span>
      </div>
      <div class="pv-tank__slots" aria-hidden="true">
        <span class="pv-tank__slot pv-tank__slot--dmg" style={{ flexGrow: HR2.tankDmgPool }}>
          <span class="pv-tank__fill" style={{ width: `${(c.dmg / HR2.tankDmgPool) * 100}%` }} />
        </span>
        <span class="pv-tank__slot pv-tank__slot--health" style={{ flexGrow: HR2.tankHealthPool }}>
          <span class="pv-tank__fill" style={{ width: `${(c.health / HR2.tankHealthPool) * 100}%` }} />
        </span>
      </div>
      <p class="pv-tank__parts">
        <span><strong>{c.dmg}</strong> for damage</span>
        <span>+ <strong>{c.health}</strong> for team health</span>
      </p>
      <p class="pv-tank__status">{c.health > 0 ? `Paid at ${why}` : `0 for health: ${why}`}</p>
      <p class="pv-tank__total"><strong>{c.total}</strong> of {HR2.tankDmgPool + HR2.tankHealthPool}</p>
    </div>
  );
}

export function TankVisual({ variant = 'page' }: { variant?: Variant }) {
  const [killed, wiped, untouched] = tankCases();
  return (
    <figure class={`pv pv-tank pv--${variant}`} data-testid="tank-visual">
      <div class="pv-tank__pair">
        <TankPanel c={killed} />
        <TankPanel c={wiped} />
      </div>
      <p class="pv-tank__note" data-testid="tank-untouched">{untouched.label}: {untouched.total} of {HR2.tankDmgPool + HR2.tankHealthPool}.</p>
    </figure>
  );
}

export function SaferoomVisual({ variant = 'page' }: { variant?: Variant }) {
  const { slots, total, perSurvivor } = saferoomPart();
  return (
    <figure class={`pv pv-door pv--${variant}`} data-testid="saferoom-visual">
      <div class="pv-door__slots">
        {slots.map((s, i) => (
          <div key={i} class={`pv-door__slot${s.health === null ? ' is-dead' : ''}`} data-testid="saferoom-slot">
            <span class="pv-door__who">Survivor {i + 1}</span>
            <span class="pv-door__box" aria-hidden="true">
              {s.health !== null && <span class="pv-door__fill" style={{ height: `${s.health * 100}%` }} />}
              {s.health === null && <span class="pv-door__x">Dead</span>}
            </span>
            <span class="pv-door__health">{s.health === null ? 'Not inside' : `${pctOf(s.health)} health`}</span>
            <span class="pv-door__pts"><strong>{s.points}</strong> of {perSurvivor}</span>
          </div>
        ))}
      </div>
      <p class="pv-door__sum" data-testid="saferoom-sum">
        {slots.map((s) => s.points).join(' + ')} = <strong>{total}</strong> of {HR2.doorPool}
      </p>
    </figure>
  );
}
