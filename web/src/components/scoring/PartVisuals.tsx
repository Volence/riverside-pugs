import { BUILT_IN_HR_RULES, useHrRulesInScope, type HrRules } from '../../hooks/useHrRules';
import { holdFinalePart, saferoomPart, tankCases, walkingPart, type TankCase } from './partsModel';

/** One small picture per way to earn, used in "Three ways to earn points"
 *  and, at a larger size, on the Discord cards (variant "card"). Numbers
 *  come from partsModel.ts at the rule numbers in scope (useHrRulesInScope:
 *  the page's, or the built-in ones on the Discord cards). Every part of a picture is named on the picture
 *  itself (no key to decode), every running total says "so far" and every
 *  percentage says what it is of. Labels are HTML so they stay readable when
 *  the picture is narrow. */

type Variant = 'page' | 'card';
const n = (v: number) => v.toLocaleString('en-US');
const pctOf = (v: number) => `${Math.round(v * 100)}%`;

export const WALK_TAKEAWAY = 'Same ground, fewer points once you are hurt.';
export const WALK_TANK_NOTE = 'No walking points while a tank is alive. That ground is paid when it dies, at your health then.';
export const TANK_TAKEAWAY = 'Damage counts even on a wipe. Team health counts only if the tank dies.';
export const SAFEROOM_TAKEAWAY = 'Everyone who gets in banks their own share, at their own health.';
export const SAFEROOM_DOWN_NOTE = 'A survivor who is down when the round ends also banks 0.';

/** "Full health all the way pays 987. This team earned 470." */
export function walkResult(r: HrRules = BUILT_IN_HR_RULES): string {
  const { marks } = walkingPart(r);
  const last = marks[marks.length - 1];
  return `Full health all the way pays ${n(last.possible)}. This team earned ${n(last.earned)}.`;
}

export function WalkingVisual({ variant = 'page' }: { variant?: Variant }) {
  const { line, marks, tank } = walkingPart(useHrRulesInScope());
  const X = (p: number) => p * 100;
  const Y = (h: number) => 100 - h * 100;
  const pts = line.map(([p, h]) => `${X(p).toFixed(2)},${Y(h).toFixed(2)}`).join(' ');
  const end = line[line.length - 1];
  // What is paid: ground covered with the tank up is paid when it dies, at the health
  // then, so the paid area is flat across the band at the health the fight ended on.
  const after = (line.find(([p]) => p >= tank[1]) ?? end)[1];
  const paid: [number, number][] = [
    ...line.filter(([p]) => p < tank[0]),
    [tank[0], line.filter(([p]) => p <= tank[0]).pop()?.[1] ?? 1],
    [tank[0], after],
    ...line.filter(([p]) => p >= tank[1]),
  ];
  const paidPts = paid.map(([p, h]) => `${X(p).toFixed(2)},${Y(h).toFixed(2)}`).join(' ');
  return (
    <figure class={`pv pv-walk pv--${variant}`} data-testid="walk-visual">
      <p class="pv-walk__head">Points so far, out of the most possible so far</p>
      <div class="pv-walk__grid">
        <div class="pv-walk__calls" data-testid="walk-marks">
          {marks.map((m) => (
            <p key={m.at} class={`pv-walk__call${m.at === 1 ? ' is-last' : ''}`} style={{ left: `${X(m.at)}%` }}>
              <span class="pv-walk__at">{m.at === 1 ? 'Whole map' : `${pctOf(m.at)} of the map`}</span>
              <span class="pv-walk__val"><strong>{n(m.earned)}</strong> of {n(m.possible)}</span>
            </p>
          ))}
        </div>
        <div class="pv-walk__y" aria-hidden="true"><span>100% health</span><span>0%</span></div>
        <div class="pv-walk__plot">
          <svg viewBox="0 0 100 100" preserveAspectRatio="none" role="img"
            aria-label={`Team health falls from 100% to ${pctOf(end[1])} across the map`}>
            <polygon class="pv-walk__missed" points={`0,0 100,0 ${paidPts.split(' ').reverse().join(' ')}`} />
            <polygon class="pv-walk__earned" points={`0,100 ${paidPts} 100,100`} />
            <rect class="pv-walk__tank" x={X(tank[0])} width={X(tank[1]) - X(tank[0])} y="0" height="100" />
            <line class="pv-walk__full" x1="0" x2="100" y1="0.5" y2="0.5" vector-effect="non-scaling-stroke" />
            {marks.map((m) => (
              <line key={m.at} class="pv-walk__tick" x1={X(m.at)} x2={X(m.at)} y1="0" y2="100" vector-effect="non-scaling-stroke" />
            ))}
            <polyline class="pv-walk__line" points={pts} vector-effect="non-scaling-stroke" />
          </svg>
          <span class="pv-walk__lab pv-walk__lab--missed">Points missed</span>
          <span class="pv-walk__lab pv-walk__lab--earned">Points earned</span>
          <span class="pv-walk__lab pv-walk__lab--line" style={{ top: `${Y(end[1])}%` }}>Team health</span>
          <span class="pv-walk__lab pv-walk__lab--tank" style={{ left: `${X((tank[0] + tank[1]) / 2)}%` }}>Tank fight on this stretch</span>
        </div>
        <div class="pv-walk__x" aria-hidden="true"><span>Start</span><span>Saferoom</span></div>
      </div>
      <p class="pv-walk__note">{WALK_TANK_NOTE}</p>
    </figure>
  );
}

function TankRow({ name, max, scale, value, cls }: { name: string; max: number; scale: number; value: number; cls: string }) {
  return (
    <div class={`pv-tank__row pv-tank__row--${cls}`}>
      <span class="pv-tank__rowname">{name}, up to {max}</span>
      <span class="pv-tank__track" aria-hidden="true" style={{ width: `${(max / scale) * 100}%` }}>
        <span class="pv-tank__fill" style={{ width: `${(value / max) * 100}%` }} />
      </span>
      <strong class="pv-tank__rowval">{value}</strong>
    </div>
  );
}

function TankPanel({ c, r }: { c: TankCase; r: HrRules }) {
  // The longer of the two rows is drawn full width (team health, 200, by default).
  const scale = Math.max(r.tankDmgPool, r.tankHealthPool);
  const why = c.teamHealth !== null
    ? `The team was at ${pctOf(c.teamHealth)} health when it died: ${pctOf(c.teamHealth)} of ${r.tankHealthPool} = ${c.health}.`
    : 'Team health pays 0: nobody was standing at the end.';
  return (
    <div class={`pv-tank__panel pv-tank__panel--${c.id}`} data-testid={`tank-${c.id}`}>
      <p class="pv-tank__title">{c.label}</p>
      <div class="pv-tank__hp">
        <span class="pv-tank__hplabel">Tank's health: {pctOf(c.tankLeft)} left</span>
        <span class="pv-tank__hpbar" aria-hidden="true"><span style={{ width: `${c.tankLeft * 100}%` }} /></span>
      </div>
      <TankRow name="Damage" max={r.tankDmgPool} scale={scale} value={c.dmg} cls="dmg" />
      <TankRow name="Team health" max={r.tankHealthPool} scale={scale} value={c.health} cls="health" />
      <p class="pv-tank__status">{why}</p>
      <p class="pv-tank__total"><strong>{c.total}</strong> of {r.tankDmgPool + r.tankHealthPool}</p>
    </div>
  );
}

export function TankVisual({ variant = 'page' }: { variant?: Variant }) {
  const r = useHrRulesInScope();
  const [killed, wiped, untouched] = tankCases(r);
  return (
    <figure class={`pv pv-tank pv--${variant}`} data-testid="tank-visual">
      <div class="pv-tank__pair">
        <TankPanel c={killed} r={r} />
        <TankPanel c={wiped} r={r} />
      </div>
      <p class="pv-tank__note" data-testid="tank-untouched">
        Tank never touched, team wiped: <strong>{untouched.total}</strong> of {r.tankDmgPool + r.tankHealthPool}.
      </p>
    </figure>
  );
}

export function SaferoomVisual({ variant = 'page' }: { variant?: Variant }) {
  const r = useHrRulesInScope();
  const { slots, total, perSurvivor } = saferoomPart(r);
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
            <span class="pv-door__health">{s.health === null ? 'Dead: 0' : `${pctOf(s.health)} health`}</span>
            <span class="pv-door__pts">
              {s.health === null ? <>banks <strong>0</strong></> : <>{pctOf(s.health)} of {perSurvivor} = <strong>{s.points}</strong></>}
            </span>
          </div>
        ))}
      </div>
      <p class="pv-door__sum" data-testid="saferoom-sum">
        {slots.map((s) => s.points).join(' + ')} = <strong>{total}</strong> of {r.doorPool}
      </p>
      <p class="pv-door__note">{SAFEROOM_DOWN_NOTE}</p>
    </figure>
  );
}

/** "Finales where you hold out": the most a half can score on Swamp Fever 4
 *  with our short finale, as one bar cut into its four parts, each named
 *  under the bar with what it pays for. */
export function HoldFinaleVisual() {
  const r = useHrRulesInScope();
  const f = holdFinalePart(r);
  const parts = [
    { cls: 'walk', name: 'Walk to the button', value: <strong>{n(f.walk)}</strong>, size: f.walk,
      text: 'Paid like walking on any map, at your health.' },
    { cls: 'horde', name: 'Hold off the horde', value: <>up to <strong>{n(f.horde)}</strong></>, size: f.horde,
      text: `Paid by time held, at your health. All of it after ${n(f.holdSecs)} seconds, or as soon as the tank comes. You can hold anywhere.` },
    { cls: 'tank', name: 'Tank', value: <strong>{n(f.tank)}</strong>, size: f.tank, text: 'The same as on any map.' },
    { cls: 'rescue', name: 'Rescue', value: <strong>{n(f.rescue)}</strong>, size: f.rescue,
      text: `Each survivor who gets on banks up to ${n(f.perSurvivor)}, at their own health. Anyone left behind banks 0.` },
  ];
  return (
    <figure class="pv pv-hold pv--page" data-testid="hold-visual">
      <p class="pv-hold__head">Swamp Fever 4, our short finale: the most a half can score</p>
      <div class="pv-hold__bar" aria-hidden="true">
        {parts.map((p) => <span key={p.cls} class={`pv-hold__seg pv-hold__seg--${p.cls}`} style={{ flexGrow: p.size }} />)}
      </div>
      <div class="pv-hold__keys">
        {parts.map((p) => (
          <div key={p.cls} class={`pv-hold__key pv-hold__key--${p.cls}`} data-testid="hold-part">
            <span class="pv-hold__name">{p.name}</span>
            <span class="pv-hold__val">{p.value}</span>
            <span class="pv-hold__text">{p.text}</span>
          </div>
        ))}
      </div>
      <p class="pv-hold__sum" data-testid="hold-sum">
        {n(f.walk)} + {n(f.horde)} + {n(f.tank)} + {n(f.rescue)} = <strong>{n(f.total)}</strong> at full health
      </p>
    </figure>
  );
}
