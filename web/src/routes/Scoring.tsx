import { useEffect } from 'preact/hooks';
import { api } from '../api';
import { useFetch } from '../hooks/useFetch';
import { Empty, Panel } from '../components/bits';
import { PageHeader } from '../components/PageHeader';
import { DocLayout, type DocSection } from '../components/DocLayout';
import { campaignName, chapterOrdinal, fmtDate, mapName } from '../format';
import { ALT_MAP_LENGTHS, STOCK_VERSUS_MAPS } from '../../../src/altMapLengthTable';
import { BUILT_IN_HR_RULES, HrRulesContext, hrRulesOf, type HrRules } from '../hooks/useHrRules';
import { HealthBuilder } from '../components/scoring/HealthBuilder';
import { HalfPlayback } from '../components/scoring/HalfPlayback';
import {
  HoldFinaleVisual, SAFEROOM_TAKEAWAY, SaferoomVisual, TANK_TAKEAWAY, TankVisual, WALK_TAKEAWAY, WalkingVisual,
} from '../components/scoring/PartVisuals';
import { REVIVE_HEALTH, quarterRule, reviveRule } from '../components/scoring/healthModel';
import { setScoringRealMode } from '../pageTitle';

/** The built-in walking rate and cap (the page shows the live ones from
 *  /api/scoring/recent, see hrRulesOf). */
export const WALK_POINTS_PER_1000 = BUILT_IN_HR_RULES.walkRate;
export const WALK_POINTS_CAP = BUILT_IN_HR_RULES.walkCap;

/** Walking points for a map of this length: the plugin's and site's formula
 *  (rate x length / 1000, at most the cap), at the given rule numbers. */
export function walkingPoints(length: number, rules: Pick<HrRules, 'walkRate' | 'walkCap'> = BUILT_IN_HR_RULES): number {
  return Math.round(Math.min(rules.walkCap, rules.walkRate * length / 1000));
}

/** The 16 stock versus maps' built-in lengths in units, from the site's one
 *  map length table (src/altMapLengthTable.ts). The page shows the servers'
 *  latest reported length in place of one where it has it (stripper changes
 *  move a map's length); the walking points are always computed, never typed. */
export const STOCK_MAP_LENGTHS: readonly { campaign: string; maps: readonly (readonly [map: string, length: number])[] }[] =
  STOCK_VERSUS_MAPS.map(({ campaign, maps }) => ({ campaign, maps: maps.map((map) => [map, ALT_MAP_LENGTHS[map]] as const) }));

const FEEDBACK_URL = 'https://discord.com/channels/1539966341543633117/1575421039339507863';

// The worked examples: an illustration on a map of a fixed size, so they stay
// true whatever a real map's length becomes. The tank and saferoom numbers
// follow the rule numbers in force.
const DA3 = 987;
const EX_HALF_FULL = Math.round(DA3 * 0.5);
const EX_HALF_HALF = Math.round(DA3 * 0.5 * 0.5);
const RUN_WALK_1 = Math.round(DA3 * 0.4 * 0.9);
const RUN_WALK_2 = Math.round(DA3 * 0.6 * 0.4);

/** The worked examples' tank and saferoom numbers at these rule numbers. */
export function examplesOf(r: HrRules) {
  const tank = Math.round(r.tankDmgPool + r.tankHealthPool);
  const perSurvivor = Math.round(r.doorPool / r.teamSize);
  const runTankHealth = Math.round(r.tankHealthPool * 0.45);
  const runTank = Math.round(r.tankDmgPool) + runTankHealth;
  const runSaferoom = Math.round(3 * (r.doorPool / r.teamSize) * 0.35);
  return {
    tank, dmg: Math.round(r.tankDmgPool), dmgQuarterLeft: Math.round(r.tankDmgPool * 0.75), health: Math.round(r.tankHealthPool),
    door: Math.round(r.doorPool), perSurvivor,
    exTankHealth: Math.round(r.tankHealthPool * 0.4),
    exSaferoom: Math.round(r.teamSize * (r.doorPool / r.teamSize) * 0.3),
    runTankHealth, runTank, runSaferoom,
    runTotal: RUN_WALK_1 + runTank + RUN_WALK_2 + runSaferoom,
    hold: Math.round(r.holdPoints), holdSecs: Math.round(r.holdSecs),
  };
}

const n = (v: number) => v.toLocaleString('en-US');

/** With health-run scoring the real scoring (the admin setting is
 *  'all_pugs'), the last section is about the previous scoring, not the test. */
const sectionsFor = (live: boolean): DocSection[] => live
  ? SECTIONS.map((s) => (s.id === 'test' ? { id: 'previous', label: 'The previous scoring' } : s))
  : SECTIONS;

const SECTIONS: DocSection[] = [
  { id: 'why', label: 'Why' },
  { id: 'health', label: 'Your health' },
  { id: 'example', label: 'A half, played out' },
  { id: 'points', label: 'Three ways to earn points' },
  { id: 'finale', label: 'Finales where you hold out' },
  { id: 'maps', label: 'Walking points by map' },
  { id: 'in-game', label: 'See it in game' },
  { id: 'recent', label: 'Recent matches' },
  { id: 'test', label: 'This is a test' },
];

/** The last ranked matches under the test scoring (src/routes/scoringRecent.ts),
 *  each linking to its match page for the breakdown. Its own load: a failure
 *  shows here only and the rest of the page is unaffected. */
type RecentData = Awaited<ReturnType<typeof api.scoringRecent>>;

export function RecentScoring({ data, error }: { data: RecentData | null; error: Error | null }) {
  if (error) return <Empty>Could not load recent matches.</Empty>;
  if (!data) return <p class="muted">Loading...</p>;
  if (data.matches.length === 0) return <Empty>No matches yet.</Empty>;
  // Once a match has been played with health-run scoring (or it is the
  // scoring now), "real" and "test" no longer mean one fixed rule: the
  // columns become the score that decided the match and the other one.
  if (data.mode === 'all_pugs' || data.matches.some((m) => m.scoring === 'hr2')) return <RecentBothWays data={data} />;
  return (
    <>
      <div class="table-wrap">
        <table data-testid="scoring-recent">
          <thead>
            <tr><th>Match</th><th class="num">Real score</th><th class="num">Test score</th></tr>
          </thead>
          <tbody>
            {data.matches.map((m) => (
              <tr key={m.id}>
                <td>
                  <a href={`/match/${m.id}`}>{campaignName(m.campaign)}</a>
                  <div class="muted">{fmtDate(m.endedAt)}</div>
                  <Holdout m={m} />
                </td>
                {/* Scores on one line; on a phone the campaign and date wrap instead. */}
                <td class="num" style={{ whiteSpace: 'nowrap' }}>{n(m.realA)} - {n(m.realB)}</td>
                <td class="num" style={{ whiteSpace: 'nowrap' }}>
                  {n(m.testA)} - {n(m.testB)}
                  {m.otherAhead && <span class="muted" title="The test scoring had the other team ahead"> *</span>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {data.matches.some((m) => m.otherAhead) && (
        <p class="muted">* The test scoring had the other team ahead.</p>
      )}
    </>
  );
}

/** A match with a hold finale: its walking pool includes the holdout's points. */
function Holdout({ m }: { m: RecentData['matches'][number] }) {
  if (!m.holdout || !(m.holdout > 0)) return null;
  return <div class="muted" data-testid="scoring-recent-holdout">Finale walking pool includes up to {n(m.holdout)} for the holdout</div>;
}

function RecentBothWays({ data }: { data: RecentData }) {
  const other = (m: RecentData['matches'][number]) => (m.scoring === 'hr2' ? [m.otherA ?? null, m.otherB ?? null] : [m.testA, m.testB]);
  return (
    <>
      <div class="table-wrap">
        <table data-testid="scoring-recent">
          <thead>
            <tr><th>Match</th><th class="num">Score</th><th class="num">Other scoring</th></tr>
          </thead>
          <tbody>
            {data.matches.map((m) => {
              const [a, b] = other(m);
              return (
                <tr key={m.id}>
                  <td>
                    <a href={`/match/${m.id}`}>{campaignName(m.campaign)}</a>
                    {m.scoring === 'hr2' && <span class="muted" title="Played with health-run scoring" data-testid="scoring-recent-hr"> +</span>}
                    <div class="muted">{fmtDate(m.endedAt)}</div>
                    <Holdout m={m} />
                  </td>
                  <td class="num" style={{ whiteSpace: 'nowrap' }}>{n(m.realA)} - {n(m.realB)}</td>
                  <td class="num" style={{ whiteSpace: 'nowrap' }}>
                    {a === null || b === null ? '-' : `${n(a)} - ${n(b)}`}
                    {m.otherAhead && <span class="muted" title="The other scoring had the other team ahead"> *</span>}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <p class="muted">
        + Played with health-run scoring: Score is the health-run total and Other scoring is the previous scoring.
        Otherwise Score is the previous scoring and Other scoring is health-run scoring.
      </p>
      {data.matches.some((m) => m.otherAhead) && <p class="muted">* The other scoring had the other team ahead.</p>}
    </>
  );
}

/** The public explainer for health-run scoring, which runs on the servers
 *  next to the real score while it is tested. Written for players: plain
 *  words, and only the examples the design spec gives. Static apart from the
 *  recent matches section. */
export function Scoring() {
  // One load for the recent list and the servers' latest map lengths; a
  // failure leaves the built-in lengths and shows only in the recent section.
  const recent = useFetch((s) => api.scoringRecent(s), []);
  const live = recent.data?.lengths ?? {};
  // The admin setting (src/healthRunMode.ts): 'all_pugs' when PUGs are scored
  // this way. Until the list loads, and on any error, the testing text shows.
  const real = recent.data?.mode === 'all_pugs';
  // 'selected': staff pick some PUGs to be scored this way for real. The page
  // stays "in testing" and says so in the banner and the test panel.
  const selected = recent.data?.mode === 'selected';
  // The site's rule numbers (one helper: hooks/useHrRules.ts), the built-in
  // ones until the list loads or when it fails.
  const rules = hrRulesOf(recent.data);
  const ex = examplesOf(rules);
  // The tab title follows the same setting (pageTitle.ts; src/seo.ts on the server).
  useEffect(() => { if (recent.data) setScoringRealMode(real); }, [recent.data, real]);
  return (
    <HrRulesContext.Provider value={rules}>
      <div class="page page--list">
        {real ? (
          <>
            <PageHeader eyebrow="Scoring" title="Health-run scoring" />
            <p class="balance-banner" data-testid="scoring-real">
              <strong>This is how PUG matches are scored.</strong> It replaced the previous scoring, which paid
              almost everything for reaching the saferoom. Wins, losses and ranks come from this score.
            </p>
          </>
        ) : (
          <>
            <PageHeader eyebrow="In testing" title="Health-run scoring (in testing)" />
            {selected ? (
              <p class="balance-banner" data-testid="scoring-selected">
                A new way to score versus rounds that we are testing.{' '}
                <strong>Some matches, picked by staff, are scored this way for real.</strong> In those matches
                this score decides wins, losses and ranks, and the match page, the Discord match card and the
                server say so before it starts. Every other match is still scored the usual way.
              </p>
            ) : (
              <p class="balance-banner">
                A new way to score versus rounds that we are testing in the background.{' '}
                <strong>The real score has not changed.</strong> Wins, losses and ranks still come from the
                real score.
              </p>
            )}
          </>
        )}
        <DocLayout sections={sectionsFor(real)}>
          <Panel id="why">
            <h3>Why</h3>
            {real ? (
              <p>
                Under the previous scoring almost all of a map's points came from reaching the saferoom. A
                team could play a strong map, wipe near the end and get almost nothing. A team that limped in
                on 1 health got nearly everything.
              </p>
            ) : (
              <p>
                Today almost all of a map's points come from reaching the saferoom. A team can play a
                strong map, wipe near the end and get almost nothing. A team that limps in on 1 health
                gets nearly everything.
              </p>
            )}
            <p>Health-run scoring pays for staying healthy across the whole map.</p>
          </Panel>

          <Panel id="health">
            <h3>Your health</h3>
            <p class="svlead">
              Every point is paid at your health. Here is one survivor the way this scoring counts them. Tap a
              survivor or move the sliders.
            </p>
            <HealthBuilder />
            <h4 class="scoring-sub">In words</h4>
            <ul class="howto">
              <li>Every survivor is worth up to 100%. That is full health, with pills in hand and both revives unused.</li>
              <li>Solid (green) health counts in full.</li>
              <li>{quarterRule(rules)} Pills in hand count as {n(rules.pillStore)} temp health.</li>
              <li>{reviveRule(rules)} Each revive left is {REVIVE_HEALTH}.</li>
              <li>A survivor who is down counts no solid health.</li>
              <li>A dead survivor counts nothing.</li>
              <li>Team health is the four survivors averaged.</li>
            </ul>
            <p>Going down can never raise your score.</p>
          </Panel>

          <Panel id="example">
            <h3>A half, played out</h3>
            <p class="svlead">
              One map, three ways it can go. Watch the three meters fill as the team moves from saferoom to
              saferoom.
            </p>
            <HalfPlayback />
            <details class="howto-more">
              <summary>The same idea in numbers</summary>
              <p>A map with {n(DA3)} walking points.</p>
              <ol class="howto">
                <li>The team reaches the tank 40% of the way in, at 90% health: <strong>{RUN_WALK_1}</strong> walking points.</li>
                <li>They kill the tank and come out at 45% health: {ex.dmg} + {ex.runTankHealth} = <strong>{ex.runTank}</strong> tank points.</li>
                <li>They cover the rest of the map at about 40% health: <strong>{RUN_WALK_2}</strong> walking points.</li>
                <li>Three survivors make the saferoom at 35% health: <strong>{ex.runSaferoom}</strong> saferoom points.</li>
              </ol>
              <p>
                Total: {RUN_WALK_1} + {ex.runTank} + {RUN_WALK_2} + {ex.runSaferoom} ={' '}
                <strong>{ex.runTotal}</strong>.
              </p>
            </details>
          </Panel>

          <Panel id="points">
            <h3>Three ways to earn points</h3>
            <ol class="howto pv-list">
              <li>
                <strong>Walking.</strong> Every 1,000 units of map is worth {n(rules.walkRate)} points, the same
                on every map. Each survivor earns for the ground they cover, at the health they have when they
                cover it.
                <WalkingVisual />
                <p class="pv__takeaway">{WALK_TAKEAWAY}</p>
              </li>
              <li>
                <strong>Tank.</strong> {n(ex.tank)} points: {n(ex.dmg)} for the damage you do to it, and {n(ex.health)} for your team's
                health when it dies.
                <TankVisual />
                <p class="pv__takeaway">{TANK_TAKEAWAY}</p>
              </li>
              <li>
                <strong>Saferoom.</strong> {n(ex.door)} points. Each survivor inside banks up to {n(ex.perSurvivor)}, by their own health.
                <SaferoomVisual />
                <p class="pv__takeaway">{SAFEROOM_TAKEAWAY}</p>
              </li>
            </ol>
            <details class="howto-more">
              <summary>More examples in numbers</summary>
              <ul class="howto">
                <li>
                  A longer map has more walking points. On a map with {n(DA3)} walking points, walk half of it
                  at full health and the team earns {n(EX_HALF_FULL)}. At half health, {n(EX_HALF_HALF)}.
                </li>
                <li>Walking is paused while a tank is alive. That ground is paid once the tank is gone, at the health you have then.</li>
                <li>
                  Tank damage: kill it for all {n(ex.dmg)}, or wipe while it still has a quarter of its health for {n(ex.dmgQuarterLeft)}.
                  Tank health: at 40% team health when it dies that is {n(ex.exTankHealth)}.
                </li>
                <li>Saferoom: four survivors inside at 30% health bank {n(ex.exSaferoom)}.</li>
              </ul>
            </details>
          </Panel>

          <Panel id="finale">
            <h3>Finales where you hold out</h3>
            <p data-testid="scoring-holdout">
              On a finale where you hold out, each horde adds up to {n(ex.hold)} walking points. You earn them
              by holding out: all of it after {ex.holdSecs} seconds of the horde, or when the horde ends. They
              are paid at your health like other walking, and walking never goes above {n(rules.walkCap)}.
            </p>
            <HoldFinaleVisual />
            <p class="pv__takeaway">Hold out healthy and the horde pays in full. Only survivors who get on the rescue bank the last part.</p>
          </Panel>

          <Panel id="maps">
            <h3>Walking points by map</h3>
            <div class="table-wrap">
              <table class="scoring-maps">
                <thead>
                  <tr><th>Map</th><th class="num">Length</th><th class="num">Points</th></tr>
                </thead>
                {STOCK_MAP_LENGTHS.map(({ campaign, maps }) => (
                  <tbody key={campaign}>
                    {maps.map(([map, builtIn]) => [map, live[map] > 0 ? live[map] : builtIn] as const).map(([map, length]) => (
                      <tr key={map}>
                        <td>
                          {campaignName(campaign)} {chapterOrdinal(map)}
                          <div class="muted">{mapName(map)}</div>
                        </td>
                        <td class="num">{n(Math.round(length))}</td>
                        <td class="num">{n(walkingPoints(length, rules))}</td>
                      </tr>
                    ))}
                  </tbody>
                ))}
              </table>
            </div>
            <p class="muted">
              Maps not listed here (custom campaigns) use the same {n(rules.walkRate)} points per
              1,000 units, capped at {n(rules.walkCap)} walking points. The table shows each map's own
              length. A finale where you hold out adds up to {n(ex.hold)} walking points per horde on top of
              that, paid at your health like other walking, still within the cap.
            </p>
          </Panel>

          <Panel id="in-game">
            <h3>See it in game</h3>
            <p>Type these in game chat.</p>
            {real ? (
              <dl class="howto-cmds">
                <dt><code>!health</code></dt>
                <dd>Shows your team's breakdown right now: walking, tank and saferoom points, what you have banked and what you would score if you finish.</dd>
                <dt><code>!newhealth</code></dt>
                <dd>Turns on updates in chat during the round.</dd>
                <dt><code>!scores</code></dt>
                <dd>Shows every round; <code>!scoresalt full</code> adds each part of every round.</dd>
              </dl>
            ) : (
            <dl class="howto-cmds">
              <dt><code>!newhealth</code></dt>
              <dd>Turns on updates in chat during the round.</dd>
              <dt><code>!healthalt</code></dt>
              <dd>Shows your team's breakdown right now.</dd>
              <dt><code>!scoresalt</code></dt>
              <dd>Shows every round under this scoring.</dd>
              <dt><code>!scoresalt full</code></dt>
              <dd>The same, with each part of every round.</dd>
            </dl>
            )}
          </Panel>

          <Panel id="recent">
            <h3>{real ? 'Recent matches' : 'Recent matches under this scoring'}</h3>
            <p>The last ranked matches with both scores. Open one to see each half.</p>
            <RecentScoring data={recent.data} error={recent.error} />
          </Panel>

          {real ? (
            <Panel id="previous">
              <h3>The previous scoring</h3>
              <p>
                Before, a half scored its distance plus a health bonus, multiplied by the survivors who made the
                saferoom and by the map. Scrims and tournament games still use it for now.
              </p>
              <p>
                Tell us what you think in the{' '}
                <a href={FEEDBACK_URL} target="_blank" rel="noopener noreferrer">feedback thread on Discord</a>.
              </p>
            </Panel>
          ) : (
          <Panel id="test">
            <h3>This is a test</h3>
            {selected ? (
              <p>
                It runs on every server next to the real score. Staff pick some matches to be scored this way
                for real; those are marked before they start. Every other match is still scored the usual way.
              </p>
            ) : (
              <p>
                It runs on every server next to the real score. <strong>The real score has not
                changed.</strong> Wins, losses and ranks still come from the real score.
              </p>
            )}
            <p>
              Tell us what you think in the{' '}
              <a href={FEEDBACK_URL} target="_blank" rel="noopener noreferrer">feedback thread on Discord</a>.
            </p>
          </Panel>
          )}
        </DocLayout>
      </div>
    </HrRulesContext.Provider>
  );
}
