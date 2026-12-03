import type { PublicHealthRun, PublicHealthRunHalf } from '../api';
import { mapName } from '../format';
import { Panel } from './bits';

const num = (n: number): string => n.toLocaleString('en-US');
const part = (n: number | null): string => (n === null ? '-' : num(n));

function tankCell(h: PublicHealthRunHalf): string {
  if (h.tank === null) return '-';
  if (!h.hadTank && h.tank === 0) return '0 (no tank)';
  // A tank that came and paid nothing: a bare 0, not "0 damage + 0 health".
  if (h.tank === 0 || h.tankDamage === null || h.tankHealth === null) return num(h.tank);
  return `${num(h.tank)} (${h.tankDamage} damage + ${h.tankHealth} health)`;
}

/** Health-run scoring (test) for one finished match (the public payload
 *  from src/altScoringReport.ts publicHealthRun): each half's walking, tank
 *  and saferoom points, and the totals next to the real score. The real
 *  score decided the match; this only shows how the test rule would count it. */
export function HealthRunPanel({ hr, names }: { hr: PublicHealthRun; names: { a: string; b: string } }) {
  if (hr.scoring === 'hr2') return <ScoreBreakdown hr={hr} names={names} />;
  return (
    <Panel>
      <h3>Health-run scoring (test)</h3>
      <p class="muted" data-testid="healthrun-notice">
        A scoring system we are testing. The real score decided this match. <a href="/scoring">How it works</a>
      </p>
      {hr.recalculated && <p class="muted" data-testid="healthrun-recalc">Recalculated from the recorded match data.</p>}
      <p data-testid="healthrun-totals">
        Under the test scoring the totals would be {names.a} {num(hr.totalA)} / {names.b} {num(hr.totalB)}.
        {hr.otherWinner && (
          <span data-testid="healthrun-other">
            {hr.totalA === hr.totalB ? ' That is level.' : ` That puts ${hr.totalA > hr.totalB ? names.a : names.b} ahead.`}
          </span>
        )}
        {!hr.complete && <span class="muted"> Some halves have no test score, so these totals are partial.</span>}
      </p>
      <div class="table-wrap">
        <table data-testid="healthrun-table">
          <thead>
            <tr>
              <th>Map</th><th>Survivors</th><th class="num">Walking</th><th class="num">Tank</th>
              <th class="num">Saferoom</th><th class="num">Total</th><th class="num">In saferoom</th>
            </tr>
          </thead>
          <tbody>
            {hr.maps.flatMap((m) => m.halves.map((h, i) => (
              <tr key={`${m.ordinal}-${h.half}`}>
                <td>{i === 0 ? (m.map ? mapName(m.map) : `Map ${m.ordinal + 1}`) : ''}</td>
                <td>{names[h.team]}</td>
                <td class="num">{part(h.walk)}</td>
                {/* One line, so a phone scrolls the table rather than stacking the split five lines deep. */}
                <td class="num" style={{ whiteSpace: 'nowrap' }}>{tankCell(h)}</td>
                <td class="num">{part(h.door)}</td>
                <td class="num">{part(h.total)}</td>
                <td class="num">{h.survivorsIn}</td>
              </tr>
            )))}
          </tbody>
        </table>
      </div>
    </Panel>
  );
}

/** A match played under health-run scoring: these numbers ARE its score, so
 *  the panel is its score breakdown. Where the server sent it, each half also
 *  shows what the old scoring would have given. Says nothing about which
 *  team "should" have won. */
function ScoreBreakdown({ hr, names }: { hr: PublicHealthRun; names: { a: string; b: string } }) {
  const old = hr.maps.some((m) => m.halves.some((h) => h.stock !== undefined));
  return (
    <Panel>
      <h3>Score breakdown</h3>
      <p class="muted" data-testid="healthrun-notice">
        Each half's walking, tank and saferoom points. <a href="/scoring">How scoring works</a>
      </p>
      <p data-testid="healthrun-totals">
        Totals: {names.a} {num(hr.totalA)} / {names.b} {num(hr.totalB)}.
        {!hr.complete && <span class="muted"> Some halves have no breakdown, so these totals are partial.</span>}
      </p>
      <div class="table-wrap">
        <table data-testid="healthrun-table">
          <thead>
            <tr>
              <th>Map</th><th>Survivors</th><th class="num">Walking</th><th class="num">Tank</th>
              <th class="num">Saferoom</th><th class="num">Total</th><th class="num">In saferoom</th>
            </tr>
          </thead>
          <tbody>
            {hr.maps.flatMap((m) => m.halves.map((h, i) => (
              <tr key={`${m.ordinal}-${h.half}`}>
                <td>{i === 0 ? (m.map ? mapName(m.map) : `Map ${m.ordinal + 1}`) : ''}</td>
                <td>{names[h.team]}</td>
                <td class="num">{part(h.walk)}</td>
                <td class="num" style={{ whiteSpace: 'nowrap' }}>{tankCell(h)}</td>
                <td class="num">{part(h.door)}</td>
                <td class="num">
                  {part(h.total)}
                  {h.stock !== undefined && <div class="muted" data-testid="healthrun-old">Old scoring: {num(h.stock)}</div>}
                </td>
                <td class="num">{h.survivorsIn}</td>
              </tr>
            )))}
          </tbody>
        </table>
      </div>
      {old && <p class="muted">Old scoring: what the scoring used before would have given the half.</p>}
    </Panel>
  );
}
