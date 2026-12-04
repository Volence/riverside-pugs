import { useEffect, useState } from 'preact/hooks';
import { useHubEvent } from '../../../hooks/useHubEvent';
import {
  adminApi, type AltReportHalf, type AltReportHalfHr2, type AltReportMatch, type AltReportMatchHr2, type AltRule,
  type HealthRunRealMode, HEALTH_RUN_MODE_LABELS,
} from '../../../api';
import { useFetch } from '../../../hooks/useFetch';
import { Empty } from '../../../components/bits';
import { campaignName, fmtDate, mapName } from '../../../format';
import { pct } from './TeamBalance';
import { AltCurveChart } from './AltCurveChart';

const TANK_BY: Record<string, string> = { surv: 'survivors killed it', other: 'died another way', gone: 'tank left the game' };

/** The winner column: same or different winner, incomplete, or a dash while undecided. */
export function winnerMark(m: Pick<AltReportMatch, 'complete' | 'differs'>): string {
  if (!m.complete) return 'incomplete';
  if (m.differs === null) return '-';
  return m.differs ? 'different' : 'same';
}

function tankEnd(h: Pick<AltReportHalf, 'tankPct' | 'tankBy'>): string {
  if (h.tankPct === null) return '-';
  const by = h.tankBy ? TANK_BY[h.tankBy] ?? h.tankBy : null;
  return by ? `${h.tankPct}% (${by})` : `${h.tankPct}%`;
}

/** The match's halves grouped by map (round ordinal), in play order. */
function byMap<H extends { ordinal: number; map: string }>(halves: H[]): { ordinal: number; map: string; halves: H[] }[] {
  const out: { ordinal: number; map: string; halves: H[] }[] = [];
  for (const h of halves) {
    const last = out[out.length - 1];
    if (last && last.ordinal === h.ordinal) last.halves.push(h);
    else out.push({ ordinal: h.ordinal, map: h.map ? mapName(h.map) : `Map ${h.ordinal + 1}`, halves: [h] });
  }
  return out;
}

function Halves({ m }: { m: AltReportMatch }) {
  return (
    <div class="stack">
      <HalvesTable m={m} />
      {byMap(m.halves).map((g) => <AltCurveChart key={g.ordinal} map={g.map} halves={g.halves} />)}
    </div>
  );
}

function HalvesTable({ m }: { m: AltReportMatch }) {
  return (
    <div class="table-wrap">
    <table class="admin-table admin-table--fit" data-testid={`alt-halves-${m.id}`}>
      <thead>
        <tr>
          <th>Map</th><th class="num">Half</th><th>Survivors</th><th class="num">Real</th><th class="num">Walking</th>
          <th class="num">Tank</th><th class="num">Saferoom</th><th class="num">Alt total</th>
          <th title="Team health % when the tank fight ended">Health after tank</th>
          <th class="num" title="Survivors in saferoom">In saferoom</th>
        </tr>
      </thead>
      <tbody>
        {m.halves.map((h) => (
          <tr key={`${h.ordinal}-${h.half}`}>
            <td>{h.map ? mapName(h.map) : '-'}</td>
            <td class="num">{h.half}</td>
            <td>Team {h.survTeam.toUpperCase()}</td>
            <td class="num">{h.real === null ? '-' : h.real}</td>
            <td class="num">{h.walk}</td>
            <td class="num">{h.tank}</td>
            <td class="num">{h.door}</td>
            <td class="num">
              {h.total}
              {h.mismatch && <span class="error"> mismatch</span>}
            </td>
            <td>{tankEnd(h)}</td>
            <td class="num">{h.survivorsIn}</td>
          </tr>
        ))}
      </tbody>
    </table>
    </div>
  );
}

const RULES: { rule: AltRule; label: string }[] = [
  { rule: 'hr2', label: 'hr2 (now)' },
  { rule: 'hr1', label: 'hr1 (until 2026-12-02)' },
];

/** Health-run scoring in shadow mode (src/altScoringReport.ts): each match's
 *  alt score beside its real one, under the current rule (hr2) or the first
 *  one (hr1, kept as history). Nothing on this page changes a real score. */
export function AltScoring() {
  const [rule, setRule] = useState<AltRule>('hr2');
  return (
    <div class="stack">
      <RealModeSetting />
      <div class="admin-sections" role="group" aria-label="Scoring rule">
        {RULES.map((r) => (
          <button key={r.rule} type="button" class={`chip${rule === r.rule ? ' is-on' : ''}`} aria-pressed={rule === r.rule} onClick={() => setRule(r.rule)}>
            {r.label}
          </button>
        ))}
      </div>
      {/* Keyed, so a switch starts a fresh load and never draws one rule's data with the other's table. */}
      {rule === 'hr2' ? <Hr2Report key="hr2" onShowHr1={() => setRule('hr1')} /> : <Hr1Report key="hr1" />}
    </div>
  );
}

/** What each position does, in one plain line, under the switch. */
const MODE_LINES: Record<HealthRunRealMode, string> = {
  off: 'Health-run scoring is computed in the background only. Real scores are not affected.',
  selected: 'Only the queue PUGs a staff member picks on the Live board are scored with health-run scoring. Every other match uses the stock scoring.',
  all_pugs: 'Every new queue PUG is scored with health-run scoring. Its score decides the winner and ratings for them.',
};

/** The health-run scoring setting (src/healthRunMode.ts): off, selected (the
 *  queue PUGs staff pick on the Live board) or all PUGs. A match's rule is
 *  fixed when its mode is sent to the server, just before setup; scrims,
 *  tournaments and bookings stay on the stock scoring. Staff (admins and
 *  moderators) may change it; it is on the Live board too, because a
 *  moderator has no Balance desk. */
export function RealModeSetting({ mode: given, onChange }: {
  /** The setting from data the page already refreshes (the Live board's
   *  healthRunMode; null while that has not loaded). Left out, the component
   *  loads it itself and again on every hub refresh, so a page left open
   *  never shows a stale one. */
  mode?: HealthRunRealMode | null;
  onChange?: (mode: HealthRunRealMode) => void;
} = {}) {
  const [nudge, setNudge] = useState(0);
  // Only when it loads the setting itself; given one, the page refreshes it.
  const own = given === undefined;
  useHubEvent(own ? ['refresh'] : [], () => setNudge((n) => n + 1));
  const { data, error } = useFetch((s) => (own ? adminApi.healthRunMode(s) : Promise.resolve(null)), [nudge, own]);
  // What the last click got back, shown until fresher data arrives.
  const [mode, setMode] = useState<HealthRunRealMode | null>(null);
  useEffect(() => { setMode(null); }, [given, data]);
  const [busy, setBusy] = useState(false);
  const [fail, setFail] = useState<string | null>(null);
  const current = mode ?? (own ? data?.mode ?? null : given ?? null);
  // Every click is sent, even on the position shown: the server answers with
  // the true state, which is then shown.
  const change = async (to: HealthRunRealMode) => {
    if (to === 'all_pugs' && current !== 'all_pugs' && !window.confirm('Score every new PUG with health-run scoring? Its score decides the winner and ratings.')) return;
    setBusy(true);
    setFail(null);
    try {
      const now = (await adminApi.setHealthRunMode(to)).mode;
      setMode(now);
      onChange?.(now);
    } catch (e) { setFail(e instanceof Error ? e.message : 'Could not change the setting.'); }
    finally { setBusy(false); }
  };
  return (
    <div class="stack" data-testid="hr-real-mode">
      {current === 'all_pugs'
        ? <p class="balance-banner" data-testid="hr-real-on"><strong>New PUGs are scored with health-run scoring.</strong> Its score decides the winner and ratings for them. Matches already sent to a server keep the scoring they started with.</p>
        : current === 'selected'
          ? <p class="balance-banner" data-testid="hr-real-selected"><strong>Staff pick which PUGs use health-run scoring.</strong> Pick a match on the Live board before its server is set up. Its score decides the winner and ratings for that match.</p>
          : <p class="balance-banner">Health-run scoring, computed in the background. Real scores are not affected.</p>}
      {error && <p class="error">Could not load the scoring setting.</p>}
      {current !== null && (
        <>
          <div class="admin-sections" role="group" aria-label="Health-run scoring">
            <span class="muted">Health-run scoring:</span>
            {HEALTH_RUN_MODES.map((m) => (
              <button key={m} type="button" class={`chip${current === m ? ' is-on' : ''}`} aria-pressed={current === m} disabled={busy} onClick={() => void change(m)}>
                {HEALTH_RUN_MODE_LABELS[m]}
              </button>
            ))}
          </div>
          <p class="muted">{MODE_LINES[current]}</p>
        </>
      )}
      <p class="muted">
        Warning: in a health-run match the health-run total is the real score: it decides the winner and the rating
        changes, and the old score is kept only for comparison. Scrims, tournaments and bookings stay on the stock
        scoring. A server running pug-match older than 0.3.53, or an l4dscores without the mode, plays the match on the
        stock scoring and staff get an alert. A change affects matches whose server is not set up yet; for a match
        already live, <code>l4d_score_mode 0</code> by rcon takes effect from its next map.
      </p>
      {fail && <p class="error">{fail}</p>}
    </div>
  );
}

const HEALTH_RUN_MODES: HealthRunRealMode[] = ['off', 'selected', 'all_pugs'];

/** Rule hr1, the shadow data from 2026-11-18 until the hr2 plugins: per-map
 *  walking for tuning the walk multipliers. */
function Hr1Report() {
  const { data, error } = useFetch((s) => adminApi.altScoring(s), []);
  const [open, setOpen] = useState<number | null>(null);
  if (error) return <Empty>Could not load the alt scoring report.</Empty>;
  if (!data) return <p class="muted">Loading...</p>;
  const { summary, maps, matches } = data;
  if (summary.matchesWithData === 0) {
    return <Empty>No match has reported alt scores yet. They start once the servers run the new scoring plugin.</Empty>;
  }
  const { share } = summary;
  return (
    <div class="stack">
      <p class="muted">
        The alt score is what a match would have scored under the new health-run scoring. It splits each half into
        three parts: walking (700 points, for ground covered while healthy), tank (300, for health left when the tank
        dies or leaves the game, if a survivor is still standing) and saferoom (500, for survivors who make it in
        healthy). Walking and saferoom are then scaled per map.
      </p>
      <p class="muted">
        The list shows the most recent 100 matches. The totals count only ranked PUGs that finished, were not voided and
        have an alt score for every half, so "0 of 0" is expected at first.
      </p>
      <table class="admin-table admin-table--fit" data-testid="alt-summary">
        <tbody>
          <tr><th>Matches with data</th><td class="num">{summary.matchesWithData}</td></tr>
          <tr><th>Complete matches counted</th><td class="num">{summary.complete}</td></tr>
          <tr><th>Different winner</th><td class="num">{summary.differentWinner} of {summary.complete}</td></tr>
          <tr><th>Share of points</th><td>Walking {pct(share.walk)}, tank {pct(share.tank)}, saferoom {pct(share.door)}</td></tr>
        </tbody>
      </table>
      {summary.mismatchedHalves > 0 && (
        <p class="error" data-testid="alt-mismatch">
          {summary.mismatchedHalves === 1
            ? '1 half has a stored score that does not match its own breakdown.'
            : `${summary.mismatchedHalves} halves have a stored score that does not match their own breakdown.`}{' '}
          That points at a bug in the game server's scoring, not in the match.
        </p>
      )}

      <h3>Walking by map</h3>
      <p class="muted">
        Average walking points per half in counted matches, before any map multiplier, and the walk multiplier that
        would bring the map to the average of all maps. A dash means the map does not have enough halves yet.
      </p>
      <div class="table-wrap">
        <table class="admin-table admin-table--fit" data-testid="alt-maps">
          <thead><tr><th>Map</th><th class="num">Halves</th><th class="num">Avg walking</th><th class="num">Suggested walk multiplier</th></tr></thead>
          <tbody>
            {maps.map((r) => (
              <tr key={r.map}>
                <td>{mapName(r.map)} <span class="muted">{r.map}</span></td>
                <td class="num">{r.halves}</td>
                <td class="num">{Math.round(r.avgWalkRaw)}</td>
                <td class="num">{r.suggestedWalkMult === null ? '-' : r.suggestedWalkMult.toFixed(2)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <h3>Matches</h3>
      <p class="muted">Click a match to see its halves and, for each map, how the team health went as the map went on.</p>
      <div class="table-wrap">
        <table class="admin-table" data-testid="alt-matches">
          <thead>
            <tr><th>Match</th><th>Ended (UTC)</th><th>Campaign</th><th class="num">Real (A - B)</th><th class="num">Alt (A - B)</th><th>Winner</th></tr>
          </thead>
          <tbody>
            {matches.flatMap((m) => {
              const toggle = () => setOpen(open === m.id ? null : m.id);
              const row = (
                <tr
                  key={m.id}
                  class="is-clickable"
                  tabIndex={0}
                  aria-expanded={open === m.id}
                  onClick={toggle}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      if (e.key === ' ') e.preventDefault();
                      toggle();
                    }
                  }}
                >
                  <td><a href={`/match/${m.id}`} onClick={(e) => e.stopPropagation()}>#{m.id}</a></td>
                  <td>{fmtDate(m.endedAt) || '-'}</td>
                  <td>{campaignName(m.campaign)}</td>
                  <td class="num">{m.realA} - {m.realB}</td>
                  <td class="num">{m.altA} - {m.altB}</td>
                  <td>
                    {winnerMark(m)}
                    {m.complete && !m.counted && <span class="muted"> (not counted)</span>}
                  </td>
                </tr>
              );
              return open === m.id
                ? [row, <tr key={`${m.id}-halves`} class="alt-expand"><td colSpan={6}><Halves m={m} /></td></tr>]
                : [row];
            })}
          </tbody>
        </table>
      </div>
      <p class="muted">
        Incomplete: some halves of the match have a real score but no alt score (for example a forfeit, or a server that
        was not running the new scoring yet), so it is left out of the totals above. Not counted: not a ranked PUG,
        voided, or not finished yet.
      </p>
    </div>
  );
}

const dash = (n: number | null): string | number => (n === null ? '-' : n);

function tankSplit(h: AltReportHalfHr2): string {
  if (h.tankDmgPts === null || h.tankHealthPts === null) return '-';
  return `${h.tankDmgPts} damage + ${h.tankHealthPts} health`;
}

function HalvesHr2({ m }: { m: AltReportMatchHr2 }) {
  return (
    <div class="stack">
      {m.recalculated && <p class="muted" data-testid={`alt-recalc-${m.id}`}>{RECALC_NOTE}</p>}
      <div class="table-wrap">
        <table class="admin-table admin-table--fit" data-testid={`alt-halves-${m.id}`}>
          <thead>
            <tr>
              <th>Map</th><th class="num">Half</th><th>Survivors</th><th class="num">Real</th>
              <th class="num" title="Map length in units, as the game reports it">Length</th>
              <th class="num" title="Walking points for the whole map at full health">Walk pool</th>
              <th class="num">Walking</th><th class="num">Tank</th>
              <th title="Points for damage done to the tank, and for team health when it went">Tank split</th>
              <th class="num">Saferoom</th><th class="num">Total</th>
              <th class="num" title="The same half under hr1">hr1 total</th>
              {m.healthRun && <th class="num" title="The stock score of the half, as the server reported it">Stock</th>}
              <th title="Team health % when the tank fight ended">Health after tank</th>
              <th class="num" title="Survivors in saferoom">In saferoom</th>
            </tr>
          </thead>
          <tbody>
            {m.halves.map((h) => (
              <tr key={`${h.ordinal}-${h.half}`}>
                <td>{h.map ? mapName(h.map) : '-'}</td>
                <td class="num">{h.half}</td>
                <td>Team {h.survTeam.toUpperCase()}</td>
                <td class="num">{h.real === null ? '-' : h.real}</td>
                <td class="num">
                  {h.mapLen === null ? '-' : Math.round(h.mapLen)}
                  {h.holdUnits != null && h.holdUnits > 0 && (
                    <div class="muted" data-testid="alt-hold" title="Hold finale: the length includes this much horde ground; the map's own length is the rest">
                      incl. {Math.round(h.holdUnits)} holdout
                    </div>
                  )}
                </td>
                <td class="num">{h.walkPool === null ? '-' : Math.round(h.walkPool)}</td>
                <td class="num">{dash(h.walk)}</td>
                <td class="num">{dash(h.tank)}</td>
                <td>{tankSplit(h)}</td>
                <td class="num">{dash(h.door)}</td>
                <td class="num">
                  {dash(h.total)}
                  {h.mismatch && <span class="error"> mismatch</span>}
                  {h.lengthDiffers && <span class="error"> length changed</span>}
                  {h.recalculated === true && <span class="muted"> recalculated</span>}
                  {h.recalculated === null && <span class="muted"> map length unknown</span>}
                  {h.cfgBad && <span class="error" title="The server sent rule numbers the site could not read; the half is checked with the defaults"> bad settings</span>}
                  {h.cfgOffSite && <span class="error" title={`Scored with rule numbers other than the site's: ${h.cfg ?? ''}`} data-testid="alt-cfg"> own settings</span>}
                  {h.holdBad && <span class="error" title="The server sent a holdout length the site could not use; the half is read as not a hold finale"> bad holdout</span>}
                </td>
                <td class="num">{h.hr1Total}</td>
                {m.healthRun && <td class="num">{h.stock == null ? '-' : h.stock}</td>}
                <td>{tankEnd(h)}</td>
                <td class="num">{h.survivorsIn}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {byMap(m.halves).map((g) => <AltCurveChart key={g.ordinal} map={g.map} halves={g.halves} />)}
    </div>
  );
}

const RECALC_NOTE = 'Recalculated from the recorded match data: tank damage is the survivors\' recorded damage out of 8,000; damage from other sources is not counted. A half on a map with no known length, or with a tank but no recorded tank damage (a lost stats line), cannot be recalculated.';

/** The other scoring's totals: hr2 for a stock match, stock for a health-run one. */
export function otherCell(m: AltReportMatchHr2): string {
  if (m.healthRun) return m.otherA == null || m.otherB == null ? '-' : `${m.otherA} - ${m.otherB}`;
  return `${m.altA} - ${m.altB}`;
}

/** A match whose server reported another rule than it was set up for. */
const scoringOff = (m: AltReportMatchHr2): boolean =>
  m.scoringSeen != null && m.scoringRule != null && m.scoringSeen !== m.scoringRule;

/** winnerMark, where a health-run match is complete only with every stock half. */
export function healthRunWinnerMark(m: AltReportMatchHr2): string {
  if (!m.healthRun) return winnerMark(m);
  if (m.otherWinner == null) return 'incomplete';
  return winnerMark({ complete: true, differs: m.differs });
}

/** hr1 against hr2 for one match: same or different winner, or a dash when incomplete. */
function rulesMark(m: AltReportMatchHr2): string {
  if (m.rulesDiffer === null) return '-';
  return m.rulesDiffer ? 'different' : 'same';
}

/** Rule hr2, what the servers compute now: walking by map length, the tank
 *  pool split into damage and health, and no map multiplier. */
function Hr2Report({ onShowHr1 }: { onShowHr1: () => void }) {
  const { data, error } = useFetch((s) => adminApi.altScoringHr2(s), []);
  const [open, setOpen] = useState<number | null>(null);
  if (error) return <Empty>Could not load the alt scoring report.</Empty>;
  if (!data) return <p class="muted">Loading...</p>;
  const { summary, maps, matches } = data;
  const rc = summary.recalculated;
  if (summary.matchesWithData === 0 && rc.matchesWithData === 0) {
    return (
      <div class="stack" data-testid="alt-hr2-empty">
        <Empty>No match has reported hr2 scores yet. They start once the servers run the hr2 scoring plugin.</Empty>
        <p class="muted">
          The scores from before are under hr1.{' '}
          <button type="button" class="btn btn--ghost btn--sm" onClick={onShowHr1}>Show hr1</button>
        </p>
      </div>
    );
  }
  const { share } = summary;
  return (
    <div class="stack">
      <p class="muted">
        The alt score is what a match would have scored under health-run scoring. Each half has three parts. Walking:
        38 points for every 1,000 units of map (so longer maps have more, up to 1,100), paid for ground covered while
        healthy. Tank: 300, of which 100 pay for the damage done to the tank and 200 for team health when it dies or
        leaves the game, if a survivor is still standing. Saferoom: 500, for survivors who make it in healthy. No part is
        scaled per map.
      </p>
      <p class="muted">
        The hr1 columns are the same halves under the first rule, worked out from the same data, so the two can be
        compared. The list shows the most recent 100 matches. The totals count only ranked PUGs that finished, were not
        voided and have an alt score for every half.
      </p>
      <div class="table-wrap">
        <table class="admin-table admin-table--fit" data-testid="alt-summary">
          <tbody>
            <tr><th>Matches computed by the servers</th><td class="num">{summary.matchesWithData}</td></tr>
            <tr><th>Complete matches counted</th><td class="num">{summary.complete}</td></tr>
            <tr><th>Different winner from the real score</th><td class="num">{summary.differentWinner} of {summary.complete}</td></tr>
            <tr><th>hr1 and hr2 pick different winners</th><td class="num">{summary.rulesDiffer} of {summary.complete}</td></tr>
            <tr><th>Share of points</th><td>Walking {pct(share.walk)}, tank {pct(share.tank)}, saferoom {pct(share.door)}</td></tr>
          </tbody>
        </table>
      </div>
      {summary.healthRun && summary.healthRun.matches > 0 && (
        <>
          <h3>Played under health-run scoring</h3>
          <p class="muted">
            Matches whose real score was the health-run total. They are left out of the counts above. Different winner
            here means the stock score would have put the other team ahead.
          </p>
          <div class="table-wrap">
            <table class="admin-table admin-table--fit" data-testid="alt-summary-hr">
              <tbody>
                <tr><th>Matches</th><td class="num">{summary.healthRun.matches}</td></tr>
                <tr><th>Complete with a stock score for every half</th><td class="num">{summary.healthRun.complete}</td></tr>
                <tr><th>Stock score puts the other team ahead</th><td class="num">{summary.healthRun.differentWinner} of {summary.healthRun.complete}</td></tr>
              </tbody>
            </table>
          </div>
        </>
      )}
      <h3>Recalculated from the recorded match data</h3>
      <p class="muted">{RECALC_NOTE} These matches were played before the servers computed hr2, and are counted here apart from the ones above.</p>
      <div class="table-wrap">
        <table class="admin-table admin-table--fit" data-testid="alt-summary-recalc">
          <tbody>
            <tr><th>Matches with data</th><td class="num">{rc.matchesWithData}</td></tr>
            <tr><th>Complete matches counted</th><td class="num">{rc.complete}</td></tr>
            <tr><th>Different winner from the real score</th><td class="num">{rc.differentWinner} of {rc.complete}</td></tr>
            <tr><th>hr1 and hr2 pick different winners</th><td class="num">{rc.rulesDiffer} of {rc.complete}</td></tr>
            <tr><th>Share of points</th><td>Walking {pct(rc.share.walk)}, tank {pct(rc.share.tank)}, saferoom {pct(rc.share.door)}</td></tr>
          </tbody>
        </table>
      </div>
      {summary.mismatchedHalves > 0 && (
        <p class="error" data-testid="alt-mismatch">
          {summary.mismatchedHalves === 1
            ? '1 half has a stored score that does not match its own breakdown or map length.'
            : `${summary.mismatchedHalves} halves have a stored score that does not match their own breakdown or map length.`}{' '}
          That points at a bug in the game server's scoring, not in the match.
        </p>
      )}
      {summary.lengthDiffersHalves > 0 && (
        <p class="error" data-testid="alt-lendiff">
          {summary.lengthDiffersHalves === 1
            ? '1 half was played on a map whose length has changed from the site\'s table (more than 3%).'
            : `${summary.lengthDiffersHalves} halves were played on maps whose length has changed from the site's table (more than 3%).`}{' '}
          That usually means a stripper change. Refresh the table in src/altMapLengths.ts so old matches recalculate right.
        </p>
      )}
      {((summary.cfgMixedMatches ?? 0) > 0 || (summary.cfgOffSiteMatches ?? 0) > 0 || (summary.cfgBadHalves ?? 0) > 0) && (
        <p class="error" data-testid="alt-cfg-summary">
          Rule numbers: {summary.cfgOffSiteMatches ?? 0} match(es) scored with numbers other than the site's rules,{' '}
          {summary.cfgMixedMatches ?? 0} finished match(es) whose halves used different numbers, and{' '}
          {summary.cfgBadHalves ?? 0} half(s) with numbers the site could not read. Check the servers' l4d_score_hr_*
          settings if that was not on purpose.
        </p>
      )}
      {(summary.holdBadHalves ?? 0) > 0 && (
        <p class="error" data-testid="alt-hold-summary">
          {summary.holdBadHalves} half(s) sent a holdout length the site could not use (not below the map length). They
          are read as not a hold finale, which points at a bug in the game server's scoring.
        </p>
      )}

      <h3>Walking by map</h3>
      <p class="muted">
        Each map's length as the game reports it and the walking points it is worth, then, over halves in counted
        matches (computed by the servers or recalculated), the average walking earned, the average half total and how often at least one survivor made the
        saferoom.
      </p>
      <div class="table-wrap">
        <table class="admin-table admin-table--fit" data-testid="alt-maps">
          <thead>
            <tr>
              <th>Map</th><th class="num">Halves</th><th class="num" title="Halves recalculated from the recorded match data">Recalculated</th>
              <th class="num">Length</th><th class="num">Walk pool</th>
              <th class="num">Avg walking</th><th class="num">Avg half total</th><th class="num">Made saferoom</th>
            </tr>
          </thead>
          <tbody>
            {maps.map((r) => (
              <tr key={r.map}>
                <td>{mapName(r.map)} <span class="muted">{r.map}</span></td>
                <td class="num">{r.halves}</td>
                <td class="num">{r.recalculatedHalves}</td>
                <td class="num">
                  {r.mapLen === null ? '-' : Math.round(r.mapLen)}
                  {r.holdUnits != null && r.holdUnits > 0 && <div class="muted">+ {Math.round(r.holdUnits)} holdout</div>}
                </td>
                <td class="num">{r.walkPool === null ? '-' : Math.round(r.walkPool)}</td>
                <td class="num">{Math.round(r.avgWalk)}</td>
                <td class="num">{Math.round(r.avgTotal)}</td>
                <td class="num">{pct(r.makeRate)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <h3>Matches</h3>
      <p class="muted">Click a match to see its halves and, for each map, how the team health went as the map went on.</p>
      <div class="table-wrap">
        <table class="admin-table" data-testid="alt-matches">
          <thead>
            <tr>
              <th>Match</th><th>Ended (UTC)</th><th>Campaign</th><th class="num">Score (A - B)</th>
              <th class="num" title="hr2 for a match on the stock scoring; the stock score for one played under health-run scoring">Other scoring (A - B)</th>
              <th>Winner</th><th class="num">hr1 (A - B)</th><th>hr1 vs hr2</th>
            </tr>
          </thead>
          <tbody>
            {matches.flatMap((m) => {
              const toggle = () => setOpen(open === m.id ? null : m.id);
              const row = (
                <tr
                  key={m.id}
                  class="is-clickable"
                  tabIndex={0}
                  aria-expanded={open === m.id}
                  onClick={toggle}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      if (e.key === ' ') e.preventDefault();
                      toggle();
                    }
                  }}
                >
                  <td>
                    <a href={`/match/${m.id}`} onClick={(e) => e.stopPropagation()}>#{m.id}</a>
                    {m.healthRun && <span class="chip" title="Played under health-run scoring: the score is the health-run total" data-testid={`alt-hr-${m.id}`}> HR</span>}
                    {scoringOff(m) && <span class="error" title={`Set up for ${m.scoringRule}, the server reported ${m.scoringSeen}`}> rule?</span>}
                    {m.cfgMixed && <span class="error" title="The halves of this match were scored with different rule numbers" data-testid={`alt-cfgmixed-${m.id}`}> settings differ</span>}
                    {m.cfgOffSite && <span class="error" title="Scored with rule numbers other than the site's rules (check the server's l4d_score_hr_* settings)" data-testid={`alt-cfgoffsite-${m.id}`}> settings?</span>}
                  </td>
                  <td>{fmtDate(m.endedAt) || '-'}</td>
                  <td>{campaignName(m.campaign)}</td>
                  <td class="num">{m.realA} - {m.realB}</td>
                  <td class="num">{otherCell(m)}</td>
                  <td>
                    {healthRunWinnerMark(m)}
                    {m.complete && !m.counted && <span class="muted"> (not counted)</span>}
                    {m.recalculated && <span class="muted"> (recalculated)</span>}
                  </td>
                  <td class="num">{m.hr1A} - {m.hr1B}</td>
                  <td>{rulesMark(m)}</td>
                </tr>
              );
              return open === m.id
                ? [row, <tr key={`${m.id}-halves`} class="alt-expand"><td colSpan={8}><HalvesHr2 m={m} /></td></tr>]
                : [row];
            })}
          </tbody>
        </table>
      </div>
      <p class="muted">
        HR: played under health-run scoring, so Score is the health-run total and Other scoring is the stock score the
        server reported for each half; Winner then compares the stock score with it. For every other match Other
        scoring is hr2, and Winner compares hr2 with the score. hr1 vs hr2 compares the two rules. Recalculated: played before the
        servers computed hr2, worked out from the recorded match data. Incomplete: some halves of the match
        have a real score but no alt score (for example a forfeit, or a server that was not running the new scoring
        yet), so it is left out of the totals above. Not counted: not a ranked PUG, voided, or not finished yet.
      </p>
    </div>
  );
}
