import { healthPath, type Scenario } from './halfModel';
import { useHrRulesInScope } from '../../hooks/useHrRules';

/** Team health over the half, under the map strip: across is the map
 *  covered, up is team health, drawn as far as the team has got. The shaded
 *  area is what walking pays (more health is taller, more ground is wider),
 *  which is why the walking meter fills fast while the team is healthy and
 *  slowly once it is hurt. The plot stretches to its box; the labels are
 *  HTML so they stay readable on a phone. */
export function HalfChart({ sc, t }: { sc: Scenario; t: number }) {
  const pts = healthPath(sc, t, useHrRulesInScope());
  const X = (pos: number) => pos * 100;
  const Y = (h: number) => 100 - h * 100;
  const line = pts.map(([p, h]) => `${X(p).toFixed(2)},${Y(h).toFixed(2)}`).join(' ');
  const last = pts[pts.length - 1];
  const area = `${X(pts[0][0])},100 ${line} ${X(last[0]).toFixed(2)},100`;
  const tankFrom = sc.frames[sc.tank.from].pos;
  const tankTo = sc.frames[sc.tank.to].pos;
  const tankStarted = t >= sc.frames[sc.tank.from].t;
  return (
    <figure class="hc" data-testid="half-chart">
      <figcaption class="hc__title">
        <span>Team health along the map</span>
        <span class="hc__keys">
          <span class="hc__key"><span class="hc__swatch" aria-hidden="true" />Shaded area = walking points</span>
          <span class="hc__key"><span class="hc__swatch hc__swatch--tank" aria-hidden="true" />Red band = tank fight</span>
        </span>
      </figcaption>
      <div class="hc__frame">
        <div class="hc__y" aria-hidden="true">
          <span>100%</span><span>50%</span><span>0%</span>
        </div>
        <div class="hc__plotwrap">
          <svg class="hc__plot" viewBox="0 0 100 100" preserveAspectRatio="none" role="img"
            aria-label={`Team health ${Math.round(last[1] * 100)}% with ${Math.round(last[0] * 100)}% of the map covered`}>
            <line class="hc__grid" x1="0" x2="100" y1="50" y2="50" vector-effect="non-scaling-stroke" />
            <line class="hc__grid" x1="0" x2="100" y1="0" y2="0" vector-effect="non-scaling-stroke" />
            {tankStarted && (
              <rect class="hc__tank" x={X(tankFrom)} width={Math.max(0.8, X(tankTo) - X(tankFrom))} y="0" height="100" />
            )}
            <polygon class="hc__area" points={area} />
            <polyline class="hc__line" points={line} vector-effect="non-scaling-stroke" />
          </svg>
          <span class="hc__dot" style={{ left: `${X(last[0])}%`, top: `${Y(last[1])}%` }} aria-hidden="true" />
        </div>
        <div class="hc__x" aria-hidden="true">
          <span>Start</span><span>Half way</span><span>Saferoom</span>
        </div>
      </div>
    </figure>
  );
}
