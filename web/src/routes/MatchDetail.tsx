import { Fragment } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { useLocation } from 'preact-iso';
import { api, type BookedSides, type SaferoomOf, type MatchDetail as MatchDetailData, type MatchOngoing, type MatchPlayerStats, type ReportMoment, type Team } from '../api';
import { useFetch } from '../hooks/useFetch';
import { campaignName, deriveLiveStats, fmtBytes, fmtDate, fmtLatency, mapName, orderStatKeysBySide, statGroupStarts, resultLabel, winnerLabel } from '../format';
import { clearLatencyByPlayer } from '../clearLatency';
import { Empty, Panel, PageSkeleton, PlayerLink } from '../components/bits';
import { PageHeader, Figures, Figure } from '../components/PageHeader';
import { VersusHeader } from '../components/VersusHeader';
import { StaffChatLog } from './StaffChatLog';
import { StatTable, EventFeed, DemoPlaybackHint, type StatRow } from '../components/StatTable';
import { ReportPlayer } from '../components/ReportPlayer';
import { EndorsePanel } from '../components/EndorsePanel';
import { endorsable } from '../endorse';
import { AbortPartyList } from '../components/AbortPartyList';
import { sideTotals } from '../matchTotals';
import { netDamageAsSi } from '../../../src/siDamage';
import { Viewer } from '../replay/Viewer';
import { DrillThis } from '../replay/DrillThis';
import { Theatre3D, useTheatreManifest } from '../replay/Theatre3D';
import { deviceView, hashView, storeView, storedView, theatreGap, type TheatreView } from '../theatre';
import { WinChart } from '../components/WinChart';
import { HealthRunPanel } from '../components/HealthRunPanel';
import { HealthRunNotice } from '../components/HealthRunNotice';

/**
 * One map's round switch and replay viewer.
 *
 * Its own component, not inline in the `maps.map` callback, because the
 * round switch and the timeline fetch both need state and a hook cannot be
 * called from inside a plain array-map callback.
 */
function MapReplay(
  { matchId, ordinal, names, initialHalf, seekMs, onMoment, drill }: {
    matchId: number; ordinal: number; names: Record<string, string>;
    /** The round a deep link asked for, already validated by the caller
     *  against this match's own rounds. Undefined for an ordinary visit. */
    initialHalf?: number;
    /** Only meaningful for `initialHalf`'s own round: see the seek prop below. */
    seekMs?: number;
    /** Given for a signed-in viewer: attach what is on screen to a report. */
    onMoment?: (m: ReportMoment) => void;
    /** Given for a finished match: offer "Drill this" (replay drills). The
     *  button shows signed out too, and says to sign in when pressed. */
    drill?: { signedIn: boolean };
  },
) {
  const [half, setHalf] = useState(initialHalf ?? 1);
  const momentRef = useRef(0);
  // What theater's own Report this moment / Drill this chips have open.
  // The page's buttons above are out of reach in theater (it covers the
  // page, fullscreen when the browser allows), so theater carries its own
  // pair and shows their result in a panel over the map rather than leave
  // fullscreen. `n` remounts the drill panel on each press, so every press
  // drills the moment on screen at that press.
  const [tool, setTool] = useState<
    null | { kind: 'report'; moment: ReportMoment | null } | { kind: 'drill'; n: number }
  >(null);
  // A round switch leaves the old round's moment behind.
  useEffect(() => { setTool(null); }, [half]);
  const theaterTools = onMoment || drill ? {
    chips: (
      <>
        {onMoment && (
          <button class={`chip${tool?.kind === 'report' ? ' is-on' : ''}`} type="button"
            title="Pause on what you want the moderators to see, then press this"
            onClick={() => setTool(tool?.kind === 'report' ? null
              : { kind: 'report', moment: { ordinal, half, tMs: Math.round(momentRef.current) } })}>
            Report this moment
          </button>
        )}
        {drill && (
          <button class={`chip${tool?.kind === 'drill' ? ' is-on' : ''}`} type="button"
            title="Pause on the setup you want to practise, then press this"
            onClick={() => setTool(tool?.kind === 'drill' ? null : { kind: 'drill', n: Date.now() })}>
            Drill this
          </button>
        )}
      </>
    ),
    panel: tool === null ? null : (
      <div class="theater-tool" role="dialog" aria-label={tool.kind === 'report' ? 'Report this moment' : 'Replay drill'}>
        {tool.kind === 'report' ? (
          <ReportPlayer matchId={matchId} moment={tool.moment}
            onClearMoment={() => setTool({ kind: 'report', moment: null })} onClose={() => setTool(null)} />
        ) : drill ? (
          <DrillThis key={tool.n} matchId={matchId} ordinal={ordinal} half={half} momentRef={momentRef}
            signedIn={drill.signedIn} autoStart onHide={() => setTool(null)} />
        ) : null}
      </div>
    ),
    onClose: () => setTool(null),
  } : undefined;
  const timeline = useFetch(
    (s) => api.replayTimeline(matchId, ordinal, half, s),
    [matchId, ordinal, half],
  );

  return (
    <>
      <div class="replay__rounds match__rounds">
        <button class={`chip ${half === 1 ? 'is-on' : ''}`} onClick={() => setHalf(1)}>Round 1</button>
        <button class={`chip ${half === 2 ? 'is-on' : ''}`} onClick={() => setHalf(2)}>Round 2</button>
        {onMoment && (
          <button class="chip" type="button" title="Pause on what you want the moderators to see, then press this"
            onClick={() => onMoment({ ordinal, half, tMs: Math.round(momentRef.current) })}>
            Report this moment
          </button>
        )}
        {drill && (
          <DrillThis matchId={matchId} ordinal={ordinal} half={half} momentRef={momentRef} signedIn={drill.signedIn} />
        )}
      </div>
      {/* A map played before recording existed has no match_replays row.
          Viewer renders its own "couldn't load" state for that, which is the
          right outcome; there is deliberately no second empty state here. */}
      <Viewer
        spec={{ kind: 'match', matchId, ordinal, half }}
        names={names}
        timeline={timeline.data?.entries}
        demo={timeline.data?.demo ?? null}
        // The clip's timestamp belongs to initialHalf's round alone. Once the
        // round switch moves away from it this becomes undefined, so a stray
        // seek effect firing on the OTHER round's own first frames (a real
        // possibility: Viewer never remounts across a half switch, only its
        // spec changes) never lands the wrong moment.
        seekMs={initialHalf != null && half === initialHalf ? seekMs : undefined}
        momentRef={momentRef}
        theaterTools={theaterTools}
      />
    </>
  );
}

/** Which team held which side in each half of one map, as one line under
 *  that map's stats, or null when nothing reliable is known.
 *
 *  This is the one fact the per-half round tables carried that the per-map
 *  table does not. The tables themselves went on 2026-09-13: skill stats are
 *  captured per match, so every per-round cell but the five core counters
 *  read n/a, and the page grew four panels of grey for one line of news. */
export function sideNote(rounds: MatchDetailData['rounds'], ordinal: number): string | null {
  const parts = rounds
    .filter((r) => r.ordinal === ordinal && r.reliable)
    .sort((a, b) => a.half - b.half)
    .map((r) => `Half ${r.half}: Team ${r.survTeam.toUpperCase()} survivors`);
  return parts.length === 0 ? null : parts.join(' · ');
}

/** The match's maps for the map panel: the recorded maps, plus one entry per
 *  demo whose ordinal has no map row (an aborted match that never reached a map
 *  result still recorded its demo), marked not recorded and without stats. */
export function withDemoMaps<M extends { ordinal: number; map: string; teamAScore: number; teamBScore: number; stats: Record<string, Record<string, number>>; recorded?: boolean }>(
  maps: M[], demos: { ordinal: number; map: string }[] | undefined,
): M[] {
  const extra = (demos ?? []).filter((d) => !maps.some((m) => m.ordinal === d.ordinal));
  if (extra.length === 0) return maps;
  return [...maps, ...extra.map((d) => ({
    ordinal: d.ordinal, map: d.map, teamAScore: 0, teamBScore: 0, stats: {}, recorded: false,
  }) as M)].sort((a, b) => a.ordinal - b.ordinal);
}

/** The map the page opens on: the one named in the URL hash (#map-2 is the
 *  second map, #map-2-3d the same map in the 3D view) when it exists, else the
 *  first. A link to a specific map's replay is the whole reason the choice
 *  lives in the hash. */
export function initialOrdinal(maps: { ordinal: number }[], hash: string): number | null {
  if (maps.length === 0) return null;
  const m = /^#map-(\d+)(?:-3d)?$/.exec(hash);
  const wanted = m ? Number(m[1]) - 1 : NaN;
  return maps.some((mp) => mp.ordinal === wanted) ? wanted : maps[0].ordinal;
}

/** A clip's deep link into a specific moment: `?ordinal=&half=&t=`.
 *
 * Every field is independently untrustworthy (typed by hand, or stale
 * against a match that has since been reprocessed), so each is checked
 * against what this match actually has before being honoured, and anything
 * that fails falls back to `null`/`undefined` rather than ever selecting a
 * round the match does not have or seeking to a non-number.
 *
 * `URLSearchParams.get` returns `null` for a missing key, and `Number(null)`
 * is `0`, not `NaN` - a plain `Number(params.get(...))` would read an
 * ordinary visit with no query string at all as "ordinal 0, half 0", and
 * ordinal 0 is a real map on nearly every match. Missing keys are read as
 * `NaN` explicitly to keep that from ever happening.
 */
export function deepLinkFromQuery(
  search: string,
  maps: { ordinal: number }[],
  rounds: { ordinal: number; half: number }[],
): { ordinal: number | null; half: number | null; seekMs: number | undefined } {
  const params = new URLSearchParams(search);
  const num = (key: string): number => {
    const raw = params.get(key);
    // The empty string is as absent as a missing key, and it has to be said
    // out loud: Number('') is 0, so `?ordinal=` would otherwise read as a
    // perfectly valid ordinal 0 and pick a round nobody asked for.
    return raw === null || raw === '' ? NaN : Number(raw);
  };

  const qOrdinal = num('ordinal');
  const ordinal = Number.isInteger(qOrdinal) && maps.some((mp) => mp.ordinal === qOrdinal) ? qOrdinal : null;

  const qHalf = num('half');
  // A round is asked for only in terms of a map it belongs to: half 2 of a
  // map that never had one is never a target, even if half alone looks valid.
  const half = ordinal !== null && (qHalf === 1 || qHalf === 2)
    && rounds.some((r) => r.ordinal === ordinal && r.half === qHalf)
    ? qHalf : null;

  const qT = num('t');
  const seekMs = Number.isFinite(qT) ? qT : undefined;

  return { ordinal, half, seekMs };
}

/** A map's scoreline for the chip row and the heading, or the words "not
 *  recorded" when the API says the stored score is not a result. Muted either
 *  way; the caller decides the wrapper. An absent flag (older server) reads
 *  as recorded, the same way the other server-build fields are guarded. */
export function mapScoreLabel(mp: { teamAScore: number; teamBScore: number; recorded?: boolean }): string {
  return mp.recorded === false ? 'not recorded' : `${mp.teamAScore} - ${mp.teamBScore}`;
}

/**
 * What the ratings said before the match, against what happened.
 *
 * Only rendered when the server sent a forecast, which it does for admins
 * only. Deliberately not shown to players: a number saying a team was meant
 * to lose reads as an excuse, and it exists here to judge the balancer rather
 * than to explain a result.
 */
function ForecastPanel(
  { f, winner }:
  { f: NonNullable<MatchDetailData['forecast']>; winner: 'a' | 'b' | 'draw' | null },
) {
  const pct = (p: number) => `${Math.round(p * 100)}%`;
  const favoured = f.srGap === 0 ? null : f.srGap > 0 ? 'a' : 'b';
  // The odds follow mu, and SR subtracts twice the uncertainty, so the two can
  // point different ways. A team leading on SR with no skill lead is leading
  // because it is better understood, and saying that outright is the whole
  // point of showing both.
  const skillGap = Math.round(Math.abs(f.muGap) * 100);
  const stronger = Math.abs(f.muGap) < 0.05 ? null : f.muGap > 0 ? 'A' : 'B';
  // Was the paper favourite actually beaten? The interesting rows in a
  // balance audit are the upsets, so the page names one rather than leaving
  // the reader to compare two percentages against a scoreline.
  const upset = favoured !== null && winner !== null && winner !== 'draw' && winner !== favoured;
  const full = f.ratedA === 4 && f.ratedB === 4;
  return (
    <Panel>
      <h3>Forecast <span class="muted">(admin only)</span></h3>
      <table class="forecast__kv">
        <tbody>
          <tr>
            <th>Team A</th>
            <td>
              {f.srA} SR, {pct(f.winProbA)} to win
              {' '}<span class="muted">skill {f.muA.toFixed(2)} ± {f.sigmaA.toFixed(2)}</span>
            </td>
          </tr>
          <tr>
            <th>Team B</th>
            <td>
              {f.srB} SR, {pct(f.winProbB)} to win
              {' '}<span class="muted">skill {f.muB.toFixed(2)} ± {f.sigmaB.toFixed(2)}</span>
            </td>
          </tr>
          <tr>
            <th>Gap on SR</th>
            <td>{f.srGap === 0 ? 'even' : `${Math.abs(f.srGap)} SR to Team ${favoured === 'a' ? 'A' : 'B'}`}</td>
          </tr>
          <tr>
            <th>Gap on skill</th>
            <td>
              {stronger === null ? 'even' : `${skillGap} to Team ${stronger}`}
              {upset && <span class="muted"> · the underdog won</span>}
            </td>
          </tr>
        </tbody>
      </table>
      <p class="muted">
        Mean SR of the rated players and the OpenSkill win probability, both from the ratings
        as they stood <strong>before</strong> this match rather than now.
        {' '}SR subtracts <strong>twice</strong> each player's rating uncertainty, so a team can
        lead on SR without being the stronger side: that is a team the system understands
        better, not a better team. The odds follow skill, and the balancer optimises the
        odds, so an even forecast next to a lopsided SR gap is the balancer working.
        {!full && ` Built from ${f.ratedA} v ${f.ratedB} players: a sub who played under half the maps is never rated, so they are not counted here either.`}
      </p>
    </Panel>
  );
}

/**
 * Every SourceTV spectator on this match, admin only.
 *
 * "Same connection as" is evidence, not proof: it names every account whose
 * recorded connection matches this session's, which is exactly as far as the
 * server itself is willing to go (see sourcetvSessions.ts). This must never
 * be worded as the spectator BEING one of those accounts.
 */
function SourceTvPanel({ sessions }: { sessions: NonNullable<MatchDetailData['sourcetv']> }) {
  return (
    <Panel>
      <h3>SourceTV watchers <span class="muted">(admin only)</span></h3>
      {sessions.length === 0
        ? <Empty>Nobody watched on SourceTV.</Empty>
        : (
          <div class="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Name</th><th>Country</th><th>Joined</th><th>Left</th>
                  <th>Leave reason</th><th>Same connection as</th>
                </tr>
              </thead>
              <tbody>
                {sessions.map((s) => (
                  <tr key={s.id}>
                    <td>{s.name}</td>
                    <td>{s.country ?? ''}</td>
                    <td class="num">{fmtDate(s.joinedAt)}</td>
                    <td class="num">{s.leftAt ? fmtDate(s.leftAt) : ''}</td>
                    <td>{s.leaveReason ?? ''}</td>
                    <td>
                      same connection as{' '}
                      {s.accounts.length === 0
                        ? 'no known account'
                        : s.accounts.map((a, i) => (
                          <Fragment key={a.steamid}>
                            {i > 0 && ', '}
                            <PlayerLink steamid={a.steamid} name={a.name ?? a.steamid} />
                          </Fragment>
                        ))}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          )}
    </Panel>
  );
}

/** Mirrors the wording on the Discord card (src/discord/presenter.ts
 *  STATE_LINE) so a player reads the same sentence on the site as in Discord. */
const ONGOING_LINE: Record<MatchOngoing['state'], string> = {
  waiting: 'Waiting for a server to free up.',
  configuring: 'Setting up the server.',
  live: 'The match is live right now.',
};

/**
 * What /match/:id shows while the match named in the URL is still being
 * played rather than finished.
 *
 * Every admin-feed post about a live match links to this same URL, and the
 * link has to keep working once the match ends: this is the page it shows in
 * between, not a dead end. There is no roster or score here on purpose: the
 * server only ever sends id, campaign and state for a match still in
 * progress, never the server address, the token or a password.
 *
 * A live match has its card on the Live page, so the URL is swapped for that
 * card rather than making the reader click through this one. Waiting and
 * configuring matches are not on the Live page yet, so they stay here.
 */
function OngoingMatch({ data }: { data: MatchOngoing }) {
  const { route } = useLocation();
  const livePage = `/live#match-${data.id}`;
  useEffect(() => {
    if (data.state === 'live') route(livePage, true);
  }, [data.state, livePage]);
  return (
    <div class="page page--match">
      <Panel>
        <PageHeader eyebrow="In progress" title={`Match #${data.id}: ${campaignName(data.campaign)}`} />
        <Empty>
          Match #{data.id} is still being played. {ONGOING_LINE[data.state]}
          {' '}Watch it on the <a href={livePage}>Live page</a>, or come back here once it has finished.
        </Empty>
        {data.healthRun && <HealthRunNotice />}
      </Panel>
    </div>
  );
}

/** A team as the win chart's axis can fit it: its tag, else the name cut
 *  to seven characters. */
export function shortTeam(t: { name: string; tag: string | null }): string {
  if (t.tag) return t.tag;
  return t.name.length <= 7 ? t.name : `${t.name.slice(0, 6)}\u2026`;
}

/** A Saferoom Night game: which night and game it was, and that it counts
 *  for nothing, in place of the scrim strip (no booking behind it). */
function SaferoomStrip({ saferoom }: { saferoom: SaferoomOf }) {
  return (
    <div class="mdbooked mdsaferoom">
      <span class="mdbooked__kind mdsaferoom__kind">Saferoom Night</span>
      <span class="mdbooked__what mdsaferoom__what">{`${saferoom.nightDate} · Game ${saferoom.game} · not ranked`}</span>
    </div>
  );
}

/** An Unranked queue game: said once, above its scoreboard, as a Saferoom
 *  game is (no booking behind it). */
function UnrankedStrip() {
  return (
    <div class="mdbooked mdunranked">
      <span class="mdbooked__kind mdunranked__kind">Unranked</span>
    </div>
  );
}

/** What a scrim or tournament game was part of, above its scoreboard, with
 *  the way back to the event match page the game was played under. */
function BookedStrip({ booked }: { booked: BookedSides }) {
  const ev = booked.event;
  return (
    <div class="mdbooked">
      <span class={`mdbooked__kind mdbooked__kind--${booked.kind}`}>{booked.kind === 'tournament' ? 'Tournament' : 'Scrim'}</span>
      <span class="mdbooked__what">
        {ev ? <a href={`/event/${ev.slug}`}>{ev.name}</a> : 'Booked scrim'}
        <span class="muted"> · {booked.a.name} vs {booked.b.name}</span>
      </span>
      {ev && (
        <a class="btn btn--ghost btn--sm mdbooked__back" href={`/event/${ev.slug}/match/${ev.matchId}`}>Event match page</a>
      )}
    </div>
  );
}

export function MatchDetail({ id, me, staff = false }: { id: string; me: string | null; staff?: boolean }) {
  const { data, error } = useFetch((s) => api.match(id, s), [id]);

  if (error) {
    return (
      <div class="page page--match">
        <Panel><Empty>Match not found.</Empty></Panel>
      </div>
    );
  }
  if (!data) return <PageSkeleton variant="match" panels={3} />;

  if (data.ongoing) return <OngoingMatch data={data} />;

  const { match, players } = data;
  // The map panel's maps: the recorded ones, plus (on a finished match) any map
  // that has a demo but no map row, which is how an aborted match that never
  // reached a map result looks. Its demo still plays in 3D.
  const maps = withDemoMaps(data.maps, (match.state === 'completed' || match.state === 'aborted') ? data.demos : undefined);
  // Roster names for the viewer's follow row and timeline rail, keyed by
  // steamid the same way the replay frames' slots and the timeline's actors
  // are.
  const playerNames = Object.fromEntries(players.map((p) => [p.steamid, p.name]));
  // statDefs is a property of the server build, not of the match: a current
  // server always returns it. This guard is for new frontend JS running
  // against an older, not-yet-upgraded server that has no such field; sideTotals
  // treats a missing registry as "nothing has a known side" rather than crashing
  // on it.
  const statDefs = data.statDefs ?? [];

  // rounds is also a property of the server build, not of the match: a current
  // server always returns the field, using an empty array (not an omitted
  // field) to mean "round capture did not exist when this match was played".
  // Computed here, ahead of everything below that reads it, because the versus
  // header eyebrows below need the earliest round and the per-map round
  // sections further down need the full list.
  const rounds = data.rounds ?? [];
  // The versus header eyebrows name who played which side FIRST, so they must
  // come from the earliest round (lowest ordinal, then lowest half), not just
  // any round. An unreliable first round means attribution cannot be trusted,
  // so both eyebrows fall back to VersusHeader's plain "Team A"/"Team B"
  // defaults rather than asserting a side that might be wrong. Live matches
  // have no round data at all (their payload carries no survTeam), so they
  // always take the defaults too.
  const firstRound = [...rounds].sort((a, b) => a.ordinal - b.ordinal || a.half - b.half)[0];
  // A scrim or tournament game goes by its teams' own names everywhere a PUG
  // says Team A and Team B; the chart axis takes the tag, which fits its margin.
  const booked = data.booked ?? null;
  const teamName = { a: booked?.a.name ?? 'Team A', b: booked?.b.name ?? 'Team B' };
  const teamShort = booked ? { a: shortTeam(booked.a), b: shortTeam(booked.b) } : teamName;
  const eyebrowA = firstRound?.reliable
    ? `${teamName.a} · ${firstRound.survTeam === 'a' ? 'survivors' : 'infected'} first`
    : booked ? teamName.a : undefined;
  const eyebrowB = firstRound?.reliable
    ? `${teamName.b} · ${firstRound.survTeam === 'b' ? 'survivors' : 'infected'} first`
    : booked ? teamName.b : undefined;

  // The two teams' stats, split into what each did as survivors versus as
  // infected. This is the whole point of the headline cards below: a raw team
  // total mixes survivor performance with infected performance, which are the
  // two separate things that decide a versus match.
  const sideA = sideTotals(players, 'a', statDefs);
  const sideB = sideTotals(players, 'b', statDefs);
  const teamPlayers = (team: Team) => players.filter((p) => p.team === team);
  // ck (commons) and ff (friendly fire) are fixed match_players columns, not
  // registry keys, so sideTotals never sees them; sum them directly instead.
  // Neither needs side reasoning: commons only accrue as survivor and, like
  // siDamage below, the column is always captured, so a team total of 0 is a
  // real recorded fact rather than something to omit.
  const sumFixed = (team: Team, pick: (p: MatchPlayerStats) => number) =>
    teamPlayers(team).reduce((acc, p) => acc + pick(p), 0);

  const headlineCards: { label: string; sub?: string; a: number | undefined; b: number | undefined }[] = [
    {
      label: 'SI damage', sub: 'as survivors',
      a: sumFixed('a', (p) => p.siDamage), b: sumFixed('b', (p) => p.siDamage),
    },
    {
      // Net of damage to incapped survivors (src/siDamage.ts); the table
      // below keeps that part as its own On incapped column.
      label: 'Damage as SI', sub: 'as infected',
      a: sideA.infected.damage_as_si === undefined ? undefined : netDamageAsSi(sideA.infected),
      b: sideB.infected.damage_as_si === undefined ? undefined : netDamageAsSi(sideB.infected),
    },
    { label: 'Commons', a: sumFixed('a', (p) => p.commonKills), b: sumFixed('b', (p) => p.commonKills) },
    { label: 'Friendly fire', a: sumFixed('a', (p) => p.ffDealt), b: sumFixed('b', (p) => p.ffDealt) },
    { label: 'Tank damage', a: sideA.survivor.tank_damage, b: sideB.survivor.tank_damage },
    // Omitted rather than shown as a fabricated 0 when neither team recorded it.
  ].filter((c) => c.a !== undefined || c.b !== undefined);

  // The dump gives per-player totals as fixed columns plus a bag of skill
  // stats; fold them into one object so the match page and the live page share
  // exactly one table component and one column order.
  //
  // A player nothing was captured for (rostered after the dump's stats were
  // seeded, match 18) arrives with an empty bag and every fixed column at 0.
  // Those zeros are not a performance, and the table must not compare them
  // as one. From this side of the API the two facts the plan names (an empty
  // stats_json and no match_player_stats rows) are exactly "no skill stats
  // and nothing in the fixed columns", which is what is tested here.
  const wasCaptured = (p: typeof players[number]): boolean =>
    Object.keys(p.stats ?? {}).length > 0
    || [p.siDamage, p.siKills, p.commonKills, p.ffDealt, p.revives].some((v) => v !== 0);
  const rowFor = (p: typeof players[number]): StatRow => ({
    steamid: p.steamid,
    name: p.name,
    discordName: p.discordName,
    title: p.title,
    captured: wasCaptured(p),
    stats: deriveLiveStats({
      ck: p.commonKills, sidmg: p.siDamage, sikill: p.siKills,
      ff: p.ffDealt, rev: p.revives,
      ...(p.stats ?? {}),
    }),
  });
  const totalsA = players.filter((p) => p.team === 'a').map(rowFor);
  const totalsB = players.filter((p) => p.team === 'b').map(rowFor);
  // Ordered by side rather than by the live view's curated list. That list only
  // knows the columns the live card shows, and its fallback appended everything
  // else into one alphabetical tail shared by both sides, which interleaved
  // survivor and infected columns and separated stats from their own family.
  const cols = orderStatKeysBySide(
    Array.from(new Set([...totalsA, ...totalsB].flatMap((r) => Object.keys(r.stats)))),
    statDefs,
  );

  // Per map, "captured" is simply whether the end-of-map snapshot has a row
  // for this player; a late joiner is missing from the maps before they were
  // rostered.
  const mapRows = (mp: typeof maps[number], team: 'a' | 'b'): StatRow[] =>
    players.filter((p) => p.team === team).map((p) => ({
      steamid: p.steamid,
      name: p.name,
      discordName: p.discordName,
      title: p.title,
      captured: mp.stats?.[p.steamid] !== undefined,
      stats: deriveLiveStats(mp.stats?.[p.steamid] ?? {}),
    }));
  const hasMapStats = maps.some((mp) => Object.keys(mp.stats ?? {}).length > 0);

  // Derived from the event feed rather than the dump: latency is a property of
  // a pinned/cleared pair, not a counter any player accumulates.
  // Names come from the match roster, not from the event, because the feed
  // carries whatever name was resolved when the event was recorded while the
  // roster is what the rest of the page calls this player.
  const clearRows = clearLatencyByPlayer(data.events ?? []).map((r) => ({
    ...r, name: players.find((p) => p.steamid === r.steamid)?.name ?? r.name,
  }));

  // An aborted match reached no result, so there is no winner to name and the
  // scoreline below is how far it got rather than a final score. Saying so
  // once, at the top, is what keeps the rest of the page readable as-is: every
  // panel under it is an honest record of what was captured before the match
  // ended, and none of it means what a completed match's numbers mean.
  //
  // A match VOIDED by an admin is also stored as 'aborted', but it did finish
  // and does have a real result, so it gets its own wording and keeps the
  // winner in the eyebrow.
  const voided = Boolean(match.voidedAt);
  const aborted = match.state === 'aborted' && !voided;
  // A voided match's ratings were rebuilt without it, so whatever it once
  // moved is no longer true; an aborted one never moved anything.
  const showSr = match.state === 'completed' && !voided;
  const versusName = (p: typeof players[number]) => (
    showSr
      ? { name: p.name, srDelta: p.srDelta ?? null, placement: p.placement ?? null, placedRank: p.placedRank ?? null, duo: !!p.duoPartner }
      : { name: p.name, srDelta: null, duo: !!p.duoPartner }
  );
  const outcome = voided ? `${winnerLabel(match.winner!)} · voided`
    : aborted ? 'Aborted'
      : booked && (match.winner === 'a' || match.winner === 'b') && !match.forfeitTeam && !match.abandonedBy
        ? `${teamName[match.winner]} won`
        : resultLabel(match.winner!, match.forfeitTeam, match.abandonedBy);

  // An admin integrity clip links here with `?ordinal=&half=&t=`, computed
  // once: it names the round the link was ABOUT, not whatever round is on
  // screen right now, so it must not be recomputed every render as `ordinal`
  // state below moves around under the user's own navigation.
  const deepLink = useState(() => deepLinkFromQuery(
    typeof location === 'undefined' ? '' : location.search, maps, rounds,
  ))[0];

  // One viewer, one map at a time. Four canvases each decoding a replay and
  // running an animation loop was the heaviest thing on the page, and nobody
  // watches four maps at once. The choice is in the URL hash so a link can
  // open on map 3; a validated deep-link ordinal wins over that when present.
  const [ordinal, setOrdinal] = useState<number | null>(
    () => deepLink.ordinal ?? initialOrdinal(maps, typeof location === 'undefined' ? '' : location.hash),
  );
  // A moment picked in the viewer, waiting in the report form below.
  const [moment, setMoment] = useState<ReportMoment | null>(null);
  // The map panel's view: the 2D replay or the SourceTV demo in 3D (owner
  // 2026-11-11: 3D first). `picked` is an explicit choice: a #map-N-3d link, a
  // clip's deep link (a moment in the 2D replay), or a click on the switch.
  // Without one the visitor's default applies: what this browser picked last,
  // else 3D, except on a phone or without hardware WebGL (deviceView).
  const [picked, setPicked] = useState<TheatreView | null>(
    () => (deepLink.ordinal !== null ? '2d' : typeof location === 'undefined' ? null : hashView(location.hash)),
  );
  const [defaultView] = useState<TheatreView>(() => storedView() ?? (typeof document === 'undefined' ? '2d' : deviceView()));
  const writeHash = (o: number, v: TheatreView) => {
    if (typeof history !== 'undefined') history.replaceState(null, '', `#map-${o + 1}${v === '3d' ? '-3d' : ''}`);
  };
  // 3D plays the map's SourceTV demo, so it is offered on finished matches
  // (completed, or aborted with whatever was recorded) that have one for the map.
  // Never on a match still being played: a demo shows the infected ghosts.
  const finished = match.state === 'completed' || match.state === 'aborted';
  const manifest = useTheatreManifest(finished && (data.demos?.length ?? 0) > 0);
  // What a map shows: 2D without a demo; the pick when there is one; else the
  // default, where a 3D default falls back to 2D for a map 3D cannot show (not
  // converted yet), so a visitor never lands on an explanation instead of a
  // replay. While the manifest loads a 3D default waits in the 3D frame.
  const viewFor = (o: number, map: string): TheatreView => {
    const demo = data.demos?.find((d) => d.ordinal === o);
    if (!finished || !demo) return '2d';
    if (picked) return picked;
    if (defaultView === '2d') return '2d';
    if (manifest === undefined) return '3d';
    return manifest && theatreGap(map, true, manifest) === null ? '3d' : '2d';
  };
  const selectMap = (o: number) => {
    setOrdinal(o);
    // a plain #map-N when nothing was picked: that map in the visitor's default
    writeHash(o, picked ?? '2d');
  };
  const selectView = (o: number, v: TheatreView) => {
    setPicked(v);
    storeView(v);
    writeHash(o, v);
  };
  const current = maps.find((mp) => mp.ordinal === ordinal) ?? maps[0];
  // The deep link only still applies while its own map is the one on screen;
  // navigating away and never seeing it re-applied (even back on the same
  // map, since MapReplay remounts on ordinal change anyway) is what keeps a
  // manual click from ever being fought by a link opened minutes earlier.
  const linkedHere = deepLink.ordinal !== null && ordinal === deepLink.ordinal;

  return (
    <div class="page page--match">
      <PageHeader
        eyebrow={`Match #${match.id} · ${outcome} · ${fmtDate(match.endedAt)}`}
        title={campaignName(match.campaign)}
      >
        {headlineCards.length > 0 && (
          <Figures>
            {headlineCards.map((c) => (
              <Figure key={c.label} label={c.label} value={`${c.a ?? 'n/a'} - ${c.b ?? 'n/a'}`} sub={c.sub} />
            ))}
          </Figures>
        )}
      </PageHeader>

      {(aborted || voided) && (
        <Panel>
          <p class="muted">
            {aborted
              ? 'This match was cancelled before it finished, so nothing here counts: no winner was '
                + 'recorded and the rating of nobody who stayed moved. The scoreline is how far the two teams got, '
                + 'and the maps, stats and replays below are whatever was captured up to the moment it ended.'
              : `This match was voided by an admin${match.voidReason ? `: ${match.voidReason}` : ''}. `
                + 'It no longer counts anywhere, and the season\u2019s ratings were rebuilt without it.'}
          </p>
          {aborted && data.abortWho && (
            <>
              {data.abortWho.reason && <p class="muted">Staff only. Why it ended: {data.abortWho.reason}.</p>}
              <AbortPartyList parties={data.abortWho.parties} />
            </>
          )}
        </Panel>
      )}

      {match.restoredAtMap !== null && (
        <Panel>
          <p class="muted">Stats from map {match.restoredAtMap + 1} on: the server restarted</p>
        </Panel>
      )}

      {booked && <BookedStrip booked={booked} />}
      {!booked && data.saferoom && <SaferoomStrip saferoom={data.saferoom} />}
      {!booked && match.kind === 'unranked' && <UnrankedStrip />}

      <VersusHeader
        teamA={teamPlayers('a').map(versusName)}
        teamB={teamPlayers('b').map(versusName)}
        scoreA={match.teamAScore}
        scoreB={match.teamBScore}
        eyebrowA={eyebrowA}
        eyebrowB={eyebrowB}
      />

      {/* Completed PUGs only, and only for a signed-in viewer: the panel
          asks the server whether THIS viewer may endorse here, and renders
          nothing when they may not. */}
      {endorsable(match) && me && <EndorsePanel matchId={match.id} />}

      <div class="stack">
        {data.winLine && (
          <Panel>
            <h3>Win chance</h3>
            <WinChart line={data.winLine} names={teamName} short={teamShort} />
          </Panel>
        )}
        {data.healthRun && <HealthRunPanel hr={data.healthRun} names={teamShort} />}
        {data.forecast && <ForecastPanel f={data.forecast} winner={match.winner} />}
        {data.sourcetv && <SourceTvPanel sessions={data.sourcetv} />}

        <Panel>
          <h3>Match totals</h3>
          <StatTable teamA={totalsA} teamB={totalsB} cols={cols} statDefs={statDefs} groupStarts={statGroupStarts} showTotals />
        </Panel>

        {clearRows.length > 0 && (
          <Panel>
            <h3>Clear latency</h3>
            {/* Not a column in the table above: that one is registry-driven and
                sums, while this is an average derived from the pinned/cleared
                event pair. No counter can express how fast someone was freed. */}
            <p class="muted">How long a pinned teammate waited to be freed, fastest first.</p>
            <div class="table-wrap">
              <table>
                <thead>
                  <tr><th>Player</th><th class="num">Average</th><th class="num">Clears</th></tr>
                </thead>
                <tbody>
                  {clearRows.map((r) => (
                    <tr key={r.steamid}>
                      <td>{r.name}</td>
                      <td class="num">{fmtLatency(r.avgMs)}</td>
                      {/* The count is shown, not hidden, because an average
                          over one or two clears is noise and the reader has to
                          be able to see that for themselves. */}
                      <td class="num muted">{r.count}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Panel>
        )}

        {current && (() => {
          const mp = current;
          const demo = data.demos?.find((d) => d.ordinal === mp.ordinal);
          const note = sideNote(rounds, mp.ordinal);
          const can3d = finished && demo !== undefined;
          const in3d = can3d && viewFor(mp.ordinal, mp.map) === '3d';
          return (
            <Panel>
              {maps.length > 1 && (
                <div class="replay__rounds match__maps" role="tablist" aria-label="Map">
                  {maps.map((m) => (
                    <button
                      key={m.ordinal}
                      class={`chip ${m.ordinal === mp.ordinal ? 'is-on' : ''}`}
                      role="tab"
                      aria-selected={m.ordinal === mp.ordinal}
                      onClick={() => selectMap(m.ordinal)}
                    >
                      Map {m.ordinal + 1}
                      <span class="muted num"> {mapScoreLabel(m)}</span>
                    </button>
                  ))}
                </div>
              )}
              <h3>
                Map {mp.ordinal + 1} · <a href={`/map/${encodeURIComponent(mp.map)}`}>{mapName(mp.map)}</a>
                <span class="muted"> · {mapScoreLabel(mp)}</span>
                {mp.look && <span class="muted match__look" title="The time of day and weather night mode gave this map"> · {mp.look}</span>}
                {demo && <> · <a href={`/api/matches/${match.id}/demos/${demo.ordinal}`} download>
                  demo {fmtBytes(demo.bytes)}
                </a></>}
              </h3>
              {can3d && (
                <div class="tabs match__views" role="tablist" aria-label="View">
                  <button type="button" role="tab" aria-selected={!in3d}
                    class={`tabs__tab${!in3d ? ' is-active' : ''}`} onClick={() => selectView(mp.ordinal, '2d')}
                    title="The 2D replay: the map from above, both rounds">
                    2D
                  </button>
                  <button type="button" role="tab" aria-selected={in3d}
                    class={`tabs__tab${in3d ? ' is-active' : ''}`} onClick={() => selectView(mp.ordinal, '3d')}
                    title="The map's SourceTV demo played back in 3D">
                    3D
                  </button>
                </div>
              )}
              {/* Keyed by map so the round switch inside resets to round 1
                  when the map changes, instead of carrying round 2 across.
                  Theatre3D too: a new map is a new viewer page. */}
              {in3d ? (
                <Theatre3D key={mp.ordinal} matchId={match.id} ordinal={mp.ordinal} map={mp.map} demoBytes={demo?.bytes ?? null} manifest={manifest} />
              ) : (
                <MapReplay
                  key={mp.ordinal}
                  matchId={match.id}
                  ordinal={mp.ordinal}
                  names={playerNames}
                  initialHalf={linkedHere ? deepLink.half ?? undefined : undefined}
                  seekMs={linkedHere ? deepLink.seekMs : undefined}
                  onMoment={me ? setMoment : undefined}
                  // The server refuses drills of anything unfinished too: a
                  // frame carries ghost positions.
                  drill={finished ? { signedIn: Boolean(me) } : undefined}
                />
              )}
              {Object.keys(mp.stats ?? {}).length > 0
                ? (
                  <StatTable
                    teamA={mapRows(mp, 'a')} teamB={mapRows(mp, 'b')}
                    cols={cols} statDefs={statDefs} groupStarts={statGroupStarts}
                  />
                  )
                : <p class="muted">Per-map stats were not captured for this match.</p>}
              {note && <p class="muted match__sides">{note}</p>}
            </Panel>
          );
        })()}

        {!hasMapStats && maps.length === 0 && (
          <Panel><Empty>No maps recorded.</Empty></Panel>
        )}

        {data.events && data.events.length > 0 && (
          <Panel>
            <EventFeed events={data.events} maps={maps} />
          </Panel>
        )}

        {data.demos && data.demos.length > 0 && (
          <Panel>
            <h3>Demos</h3>
            <DemoPlaybackHint />
            <ul class="demos">
              {data.demos.map((d) => (
                <li class="demos__row" key={d.ordinal}>
                  <span class="demos__map">{mapName(d.map)}</span>
                  <span class="demos__size muted num">{fmtBytes(d.bytes)}</span>
                  <a class="demos__link" href={`/api/matches/${match.id}/demos/${d.ordinal}`} download>Download</a>
                </li>
              ))}
            </ul>
          </Panel>
        )}

        {staff && (match.state === 'completed' || match.state === 'aborted') && (
          <StaffChatLog
            matchId={match.id}
            highlight={typeof location === 'undefined' ? null : new URLSearchParams(location.search).get('chat')}
          />
        )}

        {me && (
          <Panel>
            <ReportPlayer matchId={match.id} moment={moment} onClearMoment={() => setMoment(null)} />
          </Panel>
        )}
      </div>
    </div>
  );
}
