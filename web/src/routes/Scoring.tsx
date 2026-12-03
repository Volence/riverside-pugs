import { api } from '../api';
import { useFetch } from '../hooks/useFetch';
import { Empty, Panel } from '../components/bits';
import { PageHeader } from '../components/PageHeader';
import { DocLayout, type DocSection } from '../components/DocLayout';
import { campaignName, chapterOrdinal, fmtDate, mapName } from '../format';
import { ALT_MAP_LENGTHS, STOCK_VERSUS_MAPS } from '../../../src/altMapLengthTable';
import { HealthBuilder } from '../components/scoring/HealthBuilder';
import { HalfPlayback } from '../components/scoring/HalfPlayback';
import {
  SAFEROOM_TAKEAWAY, SaferoomVisual, TANK_TAKEAWAY, TankVisual, WALK_TAKEAWAY, WalkingVisual,
} from '../components/scoring/PartVisuals';

/** Health-run scoring pays this many walking points per 1,000 units of map. */
export const WALK_POINTS_PER_1000 = 38;
/** A custom campaign's map pays at most this many walking points. */
export const WALK_POINTS_CAP = 1100;

/** Walking points for a map of this length: the plugin's and site's formula. */
export function walkingPoints(length: number): number {
  return Math.round(WALK_POINTS_PER_1000 * length / 1000);
}

/** The 16 stock versus maps' built-in lengths in units, from the site's one
 *  map length table (src/altMapLengthTable.ts). The page shows the servers'
 *  latest reported length in place of one where it has it (stripper changes
 *  move a map's length); the walking points are always computed, never typed. */
export const STOCK_MAP_LENGTHS: readonly { campaign: string; maps: readonly (readonly [map: string, length: number])[] }[] =
  STOCK_VERSUS_MAPS.map(({ campaign, maps }) => ({ campaign, maps: maps.map((map) => [map, ALT_MAP_LENGTHS[map]] as const) }));

const FEEDBACK_URL = 'https://discord.com/channels/1539966341543633117/1575421039339507863';

// The worked examples: an illustration on a map of a fixed size, so they stay
// true whatever a real map's length becomes.
const DA3 = 987;
const EX_HALF_FULL = Math.round(DA3 * 0.5);
const EX_HALF_HALF = Math.round(DA3 * 0.5 * 0.5);
const EX_TANK_HEALTH = Math.round(200 * 0.4);
const EX_SAFEROOM = Math.round(4 * 125 * 0.3);
const RUN_WALK_1 = Math.round(DA3 * 0.4 * 0.9);
const RUN_TANK_HEALTH = Math.round(200 * 0.45);
const RUN_TANK = 100 + RUN_TANK_HEALTH;
const RUN_WALK_2 = Math.round(DA3 * 0.6 * 0.4);
const RUN_SAFEROOM = Math.round(3 * 125 * 0.35);
const RUN_TOTAL = RUN_WALK_1 + RUN_TANK + RUN_WALK_2 + RUN_SAFEROOM;

const n = (v: number) => v.toLocaleString('en-US');

const SECTIONS: DocSection[] = [
  { id: 'why', label: 'Why' },
  { id: 'health', label: 'Your health' },
  { id: 'example', label: 'A half, played out' },
  { id: 'points', label: 'Three ways to earn points' },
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

/** The public explainer for health-run scoring, which runs on the servers
 *  next to the real score while it is tested. Written for players: plain
 *  words, and only the examples the design spec gives. Static apart from the
 *  recent matches section. */
export function Scoring() {
  // One load for the recent list and the servers' latest map lengths; a
  // failure leaves the built-in lengths and shows only in the recent section.
  const recent = useFetch((s) => api.scoringRecent(s), []);
  const live = recent.data?.lengths ?? {};
  return (
    <div class="page page--list">
      <PageHeader eyebrow="In testing" title="Health-run scoring (in testing)" />
      <p class="balance-banner">
        A new way to score versus rounds that we are testing in the background.{' '}
        <strong>The real score has not changed.</strong> Wins, losses and ranks still come from the
        real score.
      </p>
      <DocLayout sections={SECTIONS}>
        <Panel id="why">
          <h3>Why</h3>
          <p>
            Today almost all of a map's points come from reaching the saferoom. A team can play a
            strong map, wipe near the end and get almost nothing. A team that limps in on 1 health
            gets nearly everything.
          </p>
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
            <li>Temp health is worth a quarter of green health, point for point. Pills in hand count as 50 temp health.</li>
            <li>Unused revives count the same way: a quarter. Each revive left is 30.</li>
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
              <li>They kill the tank and come out at 45% health: 100 + {RUN_TANK_HEALTH} = <strong>{RUN_TANK}</strong> tank points.</li>
              <li>They cover the rest of the map at about 40% health: <strong>{RUN_WALK_2}</strong> walking points.</li>
              <li>Three survivors make the saferoom at 35% health: <strong>{RUN_SAFEROOM}</strong> saferoom points.</li>
            </ol>
            <p>
              Total: {RUN_WALK_1} + {RUN_TANK} + {RUN_WALK_2} + {RUN_SAFEROOM} ={' '}
              <strong>{RUN_TOTAL}</strong>.
            </p>
          </details>
        </Panel>

        <Panel id="points">
          <h3>Three ways to earn points</h3>
          <ol class="howto pv-list">
            <li>
              <strong>Walking.</strong> Every 1,000 units of map is worth {WALK_POINTS_PER_1000} points, the same
              on every map. Each survivor earns for the ground they cover, at the health they have when they
              cover it.
              <WalkingVisual />
              <p class="pv__takeaway">{WALK_TAKEAWAY}</p>
            </li>
            <li>
              <strong>Tank.</strong> 300 points: 100 for the damage you do to it, and 200 for your team's
              health when it dies.
              <TankVisual />
              <p class="pv__takeaway">{TANK_TAKEAWAY}</p>
            </li>
            <li>
              <strong>Saferoom.</strong> 500 points. Each survivor inside banks up to 125, by their own health.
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
                Tank damage: kill it for all 100, or wipe while it still has a quarter of its health for 75.
                Tank health: at 40% team health when it dies that is {EX_TANK_HEALTH}.
              </li>
              <li>Saferoom: four survivors inside at 30% health bank {EX_SAFEROOM}.</li>
            </ul>
          </details>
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
                      <td class="num">{n(walkingPoints(length))}</td>
                    </tr>
                  ))}
                </tbody>
              ))}
            </table>
          </div>
          <p class="muted">
            Maps not listed here (custom campaigns) use the same {WALK_POINTS_PER_1000} points per
            1,000 units, capped at {n(WALK_POINTS_CAP)} walking points.
          </p>
        </Panel>

        <Panel id="in-game">
          <h3>See it in game</h3>
          <p>Type these in game chat.</p>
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
        </Panel>

        <Panel id="recent">
          <h3>Recent matches under this scoring</h3>
          <p>The last ranked matches with both scores. Open one to see each half.</p>
          <RecentScoring data={recent.data} error={recent.error} />
        </Panel>

        <Panel id="test">
          <h3>This is a test</h3>
          <p>
            It runs on every server next to the real score. <strong>The real score has not
            changed.</strong> Wins, losses and ranks still come from the real score.
          </p>
          <p>
            Tell us what you think in the{' '}
            <a href={FEEDBACK_URL} target="_blank" rel="noopener noreferrer">feedback thread on Discord</a>.
          </p>
        </Panel>
      </DocLayout>
    </div>
  );
}
