import { api, ApiError, modApi, communityApi } from '../api';
import { ProfileClips } from './Clips';
import { ProfileEvents } from '../components/ProfileEvents';
import { useFetch } from '../hooks/useFetch';
import type { Profile as ProfileData, Standing, UnrankedProfile } from '../api';
import { campaignName, campaignTint, DEAD_STAT_KEYS, deriveLiveStats, fmtDate, labelFor, mapName, statHelp, orderLiveStatKeys, qualifiedMapName, survivalNote, sortMapRows, type MapSort } from '../format';
import { useEffect, useState } from 'preact/hooks';
import { useLocation } from 'preact-iso';
import { Bars, BarRow, Empty, PageSkeleton, Panel, ResultChip, Sparkline, SrDelta, Tabs } from '../components/bits';
import { Headliner } from '../components/Headliner';
import { TeamChips } from '../components/TeamChips';
import { Figures, Figure, RankBadge } from '../components/PageHeader';
import { DiscordLinkCard } from '../components/DiscordLink';
import { ProfileEdit } from '../components/ProfileEdit';
import { ReportPlayer } from '../components/ReportPlayer';
import { MyReports } from '../components/MyReports';
import { ticketUrl } from './admin/adminRoutes';
import { SocialChips } from '../components/SocialChips';
import { ChemistryPanel } from '../components/Chemistry';
import { EndorsementCounts } from '../components/TitleTag';
import { countryFlag, countryName } from '../countries';
import type { Session } from '../hooks/useLiveState';
import { CommunityCard } from '../components/CommunityCard';
import { useDuoQueueOn } from '../seasonTheme';
import { WeeklyAwardChips } from '../components/WeeklyAwardChips';
import { RankBadge as SeasonRankBadge, RankCard, Top10Tag, Trophy } from '../components/SeasonRank';
import type { PastSeason, ProfileScopeInfo, ProfileScopeRequest, WrappedSeason } from '../api';
import { loadWrappedSeasons } from '../wrapped';
import { withNetDamageAsSi } from '../../../src/siDamage';
import { ProfileWeekly } from '../components/ProfileWeekly';
import { StreamWidgets } from './StreamWidgets';

/** Maps with fewer games than this fold away on the by-map bars: a 0W 2L map says little. */
const MAP_MIN_SAMPLE = 5;
/** Recent matches listed before "Show more"; the server sends up to 20. */
const MATCHES_SHOWN = 10;

export function Profile(
  { steamid, session, refresh }: { steamid: string; session?: Session; refresh?: () => void },
) {
  // Which numbers the page shows (owner, 2026-10-23): the current season by
  // default, another season, or the career. The URL is the only state
  // (?season=N|career), read on every render: the router reuses this
  // component when only the player changes, so a copy taken at mount would
  // carry one player's Career view onto the next and ignore a ?season link
  // between profiles.
  const loc = useLocation();
  const [, rerender] = useState(0);
  const scope = parseScope(loc.query ? loc.query.season : readSearchSeason());
  const setScope = (next: ProfileScopeRequest) => {
    const url = scopedUrl(next);
    if (!url) return;
    // Through the router when there is one, replacing the entry: a scope is a
    // view of the same page, not a step Back should walk through.
    if (loc.route) loc.route(url, true);
    else { window.history.replaceState(window.history.state, '', url); rerender((n) => n + 1); }
  };
  const { data, error } = useFetch((s) => api.profile(steamid, s, scope), [steamid, scope]);
  // A season id the server does not know is answered with the current
  // season; drop the stale parameter so the URL says what is shown.
  useEffect(() => {
    if (data?.scope?.kind === 'season' && typeof scope === 'number' && data.scope.seasonId !== scope) {
      setScope(data.scope.current ? undefined : data.scope.seasonId);
    }
  }, [data]);
  // Per map by default: a career total on the per-map table mostly reports
  // which maps come up most in the rotation, not how the player does on them.
  const [mapMode, setMapMode] = useState<'avg' | 'total'>('avg');
  const [ticketError, setTicketError] = useState<string | null>(null);
  const [ticketPassed, setTicketPassed] = useState(false);
  // Which measure orders the bars. Both answer "what should I work on", and
  // they genuinely disagree: a map you win while dying constantly looks fine
  // on one and terrible on the other.
  const [mapSort, setMapSort] = useState<MapSort>('winrate');
  const [allMatches, setAllMatches] = useState(false);

  if (error) {
    return (
      <div class="page page--profile">
        <Panel><Empty>Player not found.</Empty></Panel>
      </div>
    );
  }
  if (!data) return <PageSkeleton variant="profile" panels={3} />;

  // Damage as SI net of damage to incapped survivors (src/siDamage.ts), the
  // same figure every other page shows.
  const byMap = (data.byMap ?? []).map((r) => ({
    ...r, stats: withNetDamageAsSi(r.stats), avgStats: withNetDamageAsSi(r.avgStats),
  }));
  const sortedMaps = sortMapRows(byMap, mapSort);
  // Only the stats that actually occur on some map, so a server without
  // skill_detect shows no permanently empty columns.
  const mapCols = orderLiveStatKeys(
    Array.from(new Set(byMap.flatMap((r) => Object.keys(r.stats)))),
  );

  const { player, rating, totals, matches, history, privateStatTotals, statTotals } = data;
  // A server older than the scope field only ever sent the current season.
  const scopeInfo: ProfileScopeInfo = data.scope
    ?? { kind: 'season', seasonId: data.season?.id ?? 0, name: data.season?.name ?? 'This season', current: true };
  const career = scopeInfo.kind === 'career';
  const scopeName = scopeInfo.kind === 'career' ? 'Career' : scopeInfo.name;
  const currentScope = scopeInfo.kind === 'season' && scopeInfo.current;
  const record = data.record ?? rating ?? { wins: 0, losses: 0 };
  // No completed PUG in scope: no stat panels, which would be all zeros.
  const noStats = totals.games === 0;
  // Nothing at all, not even a rated abandon loss: day one of a season (soft
  // reset) or a season they sat out. A line saying so and the way to the
  // career, instead of a wall of zeros.
  const empty = noStats && record.wins + record.losses === 0;
  const seasonsPlayed = data.seasonsPlayed ?? [];
  const hasCareer = career || seasonsPlayed.some((s) => s.games > 0 || (s.rated ?? 0) > 0);

  // Filtered here rather than at the render site so the panel itself can be
  // dropped when nothing survives: a heading promising private numbers over an
  // empty table is worse than no panel. times_deadstopped is the whole reason
  // this is not just `privateStatTotals &&` -- it is permanently 0 on L4D1 and
  // was, until now, the only row most players ever saw here.
  const privateRows = Object.entries(privateStatTotals ?? {})
    .filter(([k]) => !DEAD_STAT_KEYS.has(k));

  const season = career ? null : data.season ?? null;
  const peak = season?.peakSr ?? (history.length ? Math.max(...history.map((h) => h.sr)) : null);
  const low = history.length ? Math.min(...history.map((h) => h.sr)) : null;
  // The last game's change, only while that season is still being played.
  const lastDelta = currentScope && matches.length ? matches[0].srDelta : null;
  // The card beside the header: the rank with its progress, then the SR line.
  // SR belongs to one season: none on the Career view, nothing to draw before
  // a first game.
  const rankCardShown = currentScope && !empty && Boolean(season?.rank) && season?.sr != null && !season?.placing;
  const trendShown = !career && !empty && !season?.placing && history.length > 1;
  const srCardShown = !career && !empty && (Boolean(season?.placing) || trendShown || rankCardShown);
  const headStats: { label: string; value: string | number }[] = empty ? [] : career ? [
    { label: 'Record', value: `${record.wins}W ${record.losses}L` },
    { label: 'Matches', value: totals.games },
    { label: 'Forfeits', value: data.forfeits?.forfeits ?? 0 },
    { label: 'Seasons', value: seasonsPlayed.filter((s) => s.games > 0).length },
  ] : [
    { label: 'Record', value: `${record.wins}W ${record.losses}L` },
    // The SR card beside the header carries the peak when it draws the line.
    ...(trendShown ? [] : [{ label: 'Peak', value: peak ?? 'n/a' }]),
    // The one game count on the page (the figures and totals panels used to
    // repeat it).
    { label: 'Matches', value: totals.games },
    // Shown at zero too: forfeiting is allowed, and seen.
    { label: 'Forfeits', value: data.forfeits?.forfeits ?? 0 },
    ...(season?.finalRank ? [{ label: 'Final place', value: `#${season.finalRank}${season.of ? ` of ${season.of}` : ''}` }] : []),
  ];
  // Best finish across finished seasons: the lowest final place.
  const best = (data.pastSeasons ?? []).filter((p) => p.finalRank !== null)
    .sort((a, b) => a.finalRank! - b.finalRank!)[0];

  const own = session?.kind === 'active' && session.me.steamid === steamid;
  // Your own page, signed in but maybe still pending: the account section.
  const mine = session && (session.kind === 'active' || session.kind === 'pending') && session.me.steamid === steamid ? session : null;
  const ownAny = mine !== null;
  const shownMatches = allMatches ? matches : matches.slice(0, MATCHES_SHOWN);

  // Top to bottom (owner, 2026-11-04): who this is and where they stand, the
  // season's headline numbers, recent games beside the people side, the
  // per-map detail, the weeks, the history, and last the owner's own
  // settings. Each thing is said once.
  return (
    <div class="page page--profile prof">
      <div class="stack">
        <ScopeBar scope={scopeInfo} seasons={seasonsPlayed} onPick={setScope} />
        <div class={`prof__hero${srCardShown ? '' : ' prof__hero--solo'}`}>
        <Headliner
          eyebrow={`Joined ${fmtDate(player.createdAt)} · ${scopeName}`}
          name={player.name}
          avatar={player.avatar}
          avatarHref={`https://steamcommunity.com/profiles/${steamid}`}
          pronouns={player.pronouns}
          countryCode={player.country}
          countryLabel={countryName(player.country)}
          countryFlag={countryFlag(player.country)}
          bio={player.bio}
          title={data.endorsements?.title}
          aka={data.alsoKnownAs}
          badges={(data.teams && data.teams.length > 0) || best ? (
            <>
              {best && <span class="titletag" title={`${best.name}: #${best.finalRank} of ${best.of}`}>{`${best.name} #${best.finalRank}`}</span>}
              {data.teams && data.teams.length > 0 && <TeamChips teams={data.teams} />}
            </>
          ) : undefined}
          rating={career ? null : rating ? rating.sr : null}
          unratedText={career ? 'All seasons' : currentScope ? 'Unrated this season' : `Unrated in ${scopeName}`}
          placing={season?.placing ?? null}
          // The rank card beside the header shows the rank and Top 10 when it
          // is there; a past season's view has no card, so they ride here.
          rankSlot={season && !season.placing && !rankCardShown && (season.rank || season.top10) ? (
            <>
              {season.rank && <SeasonRankBadge rank={season.rank} />}
              {season.top10 && <Top10Tag />}
            </>
          ) : undefined}
          delta={lastDelta}
          stats={headStats}
        />
        {srCardShown && (season?.placing ? (
          <Panel class="prof__trend">
            <h3>{`SR in ${scopeName}`}</h3>
            <p class="muted">{`Placement: ${season.placing.played} of ${season.placing.of} games played. SR and rank show after the last one.`}</p>
          </Panel>
        ) : (
          <Panel class="prof__trend">
            <h3>{`SR in ${scopeName}`}</h3>
            {rankCardShown && <RankCard rank={season!.rank!} sr={season!.sr!} top10={season!.top10} />}
            {trendShown && (
              <>
                <Sparkline values={history.map((h) => h.sr)} />
                <dl class="prof__trendfacts">
                  <div><dt>Now</dt><dd class="num">{history[history.length - 1].sr}</dd></div>
                  <div><dt>Peak</dt><dd class="num">{peak}</dd></div>
                  <div><dt>Low</dt><dd class="num">{low}</dd></div>
                  <div><dt>Rated games</dt><dd class="num">{history.length}</dd></div>
                </dl>
              </>
            )}
          </Panel>
        ))}
        </div>

        <div class="prof__links">
          <SocialChips links={data.social} twitchName={player.twitchName} />
          {ownAny && <a class="chip" href="#account">Account settings</a>}
          {session?.kind === 'active' && session.me.steamid !== steamid && (
            <div class="admin-actions">
              <ReportPlayer target={{ steamid, name: player.name }} />
              <DuoInviteChip steamid={steamid} />
              {(session.me.isAdmin || session.me.isMod) && (
                <button class="chip" type="button"
                  onClick={async () => {
                    setTicketError(null);
                    setTicketPassed(false);
                    try {
                      const r = await modApi.open(steamid, '', false);
                      // No id means the case is restricted and this account is
                      // not on its list, so there is nothing to navigate to.
                      if (r.ticketId === null) setTicketPassed(true);
                      else location.href = ticketUrl(r.ticketId);
                    } catch (err) {
                      setTicketError(err instanceof ApiError ? err.message : 'Could not open a ticket.');
                    }
                  }}>
                  Open a ticket
                </button>
              )}
              {ticketPassed && <p class="muted">Passed to the owners. They will add you to the ticket if they need you.</p>}
              {ticketError && <p class="error">{ticketError}</p>}
            </div>
          )}
        </div>

        {empty && (
          <Panel class="profile-empty">
            <h3>{career ? 'No matches yet' : `No matches in ${scopeName} yet`}</h3>
            <p class="muted">
              {career
                ? 'Numbers show here after a first completed PUG.'
                : currentScope
                  ? `Everything on this page counts ${scopeName} only, and starts with the first match of it.`
                  : `No completed PUGs in ${scopeName}.`}
            </p>
            {!career && hasCareer && (
              <button class="chip" type="button" onClick={() => setScope('career')}>See career numbers</button>
            )}
          </Panel>
        )}

        {!noStats && (
          <ProfileFigures
            totals={totals} statTotals={statTotals} record={record}
            standings={career ? {} : data.standings ?? {}} statDefs={data.statDefs} scopeName={scopeName}
          />
        )}

        <div class="prof__cols">
          <div class="prof__main">
            <ProfileEvents events={data.events} />

            <Panel class="panel--table prof__matches">
              <h3>Recent matches</h3>
              {matches.length === 0 ? (
                <Empty>None yet.</Empty>
              ) : (
                <div class="table-wrap">
                  <table>
                    <thead>
                      <tr>
                        <th><span class="sr-only">Result</span></th>
                        <th>Campaign</th>
                        <th class="num">Score</th>
                        <th class="num">SR</th>
                        <th class="num prof__when">Ended</th>
                      </tr>
                    </thead>
                    <tbody>
                      {shownMatches.map((m) => (
                        <tr key={m.id} style={{ '--campaign': campaignTint(m.campaign) } as Record<string, string>}>
                          <td><ResultChip result={m.result} /></td>
                          <td class="campaign-cell">
                            <a href={`/match/${m.id}`}>{campaignName(m.campaign)}</a>
                            <span class="prof__when-short muted">{shortDate(m.endedAt)}</span>
                          </td>
                          <td class="num">{m.teamAScore} - {m.teamBScore}</td>
                          <td class="num"><SrDelta value={m.srDelta} placement={m.placement} placedRank={m.placedRank} /></td>
                          <td class="num muted prof__when">{fmtDate(m.endedAt)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
              {matches.length > shownMatches.length && (
                <button type="button" class="btn btn--ghost btn--sm prof__more" onClick={() => setAllMatches(true)}>
                  {`Show ${matches.length - shownMatches.length} more`}
                </button>
              )}
            </Panel>
            <UnrankedSection unranked={data.unranked} />
            <ProfileClips steamid={steamid} />
          </div>

          <aside class="prof__aside" aria-label="About this player">
            <WeeklyAwardChips awards={data.weeklyAwards ?? []} />
            {!noStats && <ChemistryPanel chemistry={data.chemistry} />}
            {!noStats && <EndorsementCounts endorsements={data.endorsements} />}
            <SharedPanel steamid={steamid} session={session ?? { kind: 'anonymous' }} />
          </aside>
        </div>

        {byMap.length > 0 && (
          <Panel class="panel--table">
            <h3>By map</h3>
            <p class="muted">
              {`How you do on each map, ${career ? 'across every match' : `in ${scopeName}`}. A map you win inside a
              match you lost still counts as a map win.`}
            </p>

            {/* Weakest first: the reason to read this is to find the maps you
                lose (or die) on. The bar is the rate itself with a line at 50%,
                so its length and colour say the same thing. Maps with only a
                handful of games would otherwise crowd the top with 0% and 100%
                rows that mean nothing, so they fold away below. */}
            <Tabs
              active={mapSort}
              onSelect={(k) => setMapSort(k as MapSort)}
              tabs={[{ key: 'winrate', label: 'Win rate' }, { key: 'survival', label: 'Survival' }]}
            />
            {(() => {
              const sampleOf = (r: typeof byMap[number]): number =>
                mapSort === 'survival' ? r.survivalMeasured ?? 0 : r.wins + r.losses;
              const row = (r: typeof byMap[number], few: boolean) => {
                const decided = r.wins + r.losses;
                const wr = decided > 0 ? Math.round((r.wins / decided) * 100) : null;
                const sMeasured = r.survivalMeasured ?? 0;
                const sPct = sMeasured > 0 ? Math.round(((r.survived ?? 0) / sMeasured) * 100) : null;
                const lead = mapSort === 'survival' ? sPct : wr;
                return (
                  <BarRow
                    key={r.map}
                    name={qualifiedMapName(r.map, r.campaignName ?? null)}
                    href={`/map/${encodeURIComponent(r.map)}`}
                    value={lead === null ? 'n/a' : `${lead}%`}
                    detail={mapSort === 'survival'
                      ? `(survived ${r.survived ?? 0} of ${sMeasured})  ${wr === null ? 'n/a' : `${wr}%`} win rate`
                      : `(${r.wins}W ${r.losses}L)${survivalNote(r)}`}
                    fraction={(lead ?? 0) / 100}
                    mark={0.5}
                    dim={few}
                    tone={lead === null || few ? 'neutral' : lead >= 50 ? 'good' : 'bad'}
                  />
                );
              };
              const enough = sortedMaps.filter((r) => sampleOf(r) >= MAP_MIN_SAMPLE);
              const few = sortedMaps.filter((r) => sampleOf(r) < MAP_MIN_SAMPLE);
              return (
                <Bars label={mapSort === 'survival' ? 'Maps you die on most' : 'Maps you lose most'}>
                  <p class="bars__legend">
                    The bar is your {mapSort === 'survival' ? 'survival' : 'win'} rate on the map; the line marks 50%.
                  </p>
                  {enough.map((r) => row(r, false))}
                  {enough.length === 0 && <p class="muted">No map has {MAP_MIN_SAMPLE} games yet.</p>}
                  {few.length > 0 && (
                    <details class="bars__few">
                      <summary>{few.length} {few.length === 1 ? 'map' : 'maps'} with fewer than {MAP_MIN_SAMPLE} games</summary>
                      {few.map((r) => row(r, true))}
                    </details>
                  )}
                </Bars>
              );
            })()}

            {/* Every stat on every map is a wide table; it opens on request so
                the bars stay the first read. */}
            <details class="prof__maptable">
              <summary>{`Full table: every stat on all ${byMap.length} ${byMap.length === 1 ? 'map' : 'maps'}`}</summary>
              <Tabs
                active={mapMode}
                onSelect={(k) => setMapMode(k as 'avg' | 'total')}
                tabs={[{ key: 'avg', label: 'Per map' }, { key: 'total', label: 'Totals' }]}
              />
              <div class="table-wrap lb lb--norank">
                <table>
                  <thead>
                    <tr>
                      <th class="lb__pcol">Map</th>
                      <th class="num">Played</th>
                      <th class="num">W</th>
                      <th class="num">L</th>
                      {mapCols.map((k) => <th class="num" key={k} title={statHelp(k)}>{labelFor(k)}</th>)}
                    </tr>
                  </thead>
                  <tbody>
                    {byMap.map((r) => (
                      <tr key={r.map}>
                        <td class="lb__pcol pname">
                          <a href={`/map/${encodeURIComponent(r.map)}`}>{mapName(r.map)}</a>
                        </td>
                        <td class="num">{r.games}</td>
                        <td class="num">{r.wins}</td>
                        <td class="num">{r.losses}</td>
                        {mapCols.map((k) => {
                          const v = (mapMode === 'avg' ? r.avgStats : r.stats)[k];
                          return (
                            <td class={`num${v ? '' : ' is-dim'}`} key={k}>
                              {v ?? <span class="muted">n/a</span>}
                            </td>
                          );
                        })}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </details>
          </Panel>
        )}

        <ProfileWeekly steamid={steamid} />

        <SeasonHistory past={data.pastSeasons ?? []} own={own} />

        {/* The server sends privateStatTotals to the player themselves only. */}
        {(mine || privateRows.length > 0) && (
          <section class="prof__account" id="account" aria-labelledby="prof-account">
            <h2 class="prof__account-title" id="prof-account">Your account</h2>
            {mine && <Panel>
              <DiscordLinkCard me={mine.me} onChange={refresh} />
              {/* Active players only: the backend refuses a profile write or a
                  Twitch link from an account that is pending or banned. The
                  Discord card above stays, since linking is how they get in. */}
              {own && (
                <ProfileEdit
                  data={data}
                  twitchEnabled={mine.me.twitchEnabled ?? false}
                  twitchLinked={Boolean(mine.me.twitch)}
                  onSaved={() => refresh?.()}
                />
              )}
            </Panel>}
            {privateRows.length > 0 && (
              <Panel>
                <h3>Only you can see this</h3>
                <p class="muted">
                  Shown to you alone. Nobody else sees these numbers and they never appear on a leaderboard.
                </p>
                <table>
                  <tbody>
                    {privateRows.map(([k, v]) => (
                      <tr key={k}><td>{labelFor(k)}</td><td class="num">{v}</td></tr>
                    ))}
                  </tbody>
                </table>
              </Panel>
            )}
            {own && <MyReports />}
            {own && <StreamWidgets steamid={steamid} />}
          </section>
        )}
      </div>
    </div>
  );
}

/**
 * Headline numbers as figures.
 *
 * Rates rather than raw totals wherever one exists: a raw count flatters
 * whoever has played the most games, which makes it useless for comparing
 * players. A figure is omitted entirely when its denominator is zero, so
 * "never played boomer" reads as absent rather than as 0%.
 */
function ProfileFigures(
  { totals, statTotals, record, standings, statDefs, scopeName }: {
    totals: ProfileData['totals'];
    statTotals: ProfileData['statTotals'];
    record: { wins: number; losses: number };
    standings: Record<string, Standing>;
    statDefs: ProfileData['statDefs'];
    /** "Season 1" or "Career", for the badges' wording. */
    scopeName: string;
  },
) {
  const games = totals.games || 0;
  const per = (n: number) => (games > 0 ? Math.round(n / games) : null);
  // Defaulted once, here: a player with no skill stats at all has no
  // statTotals object to read through.
  const st = statTotals ?? {};
  const derived = deriveLiveStats(st);

  // `key` names the standing the tile shows a badge for, so a tile and its
  // badge always measure the same thing: a per-match tile, a per-match rank.
  const tiles: { key?: string; label: string; value: string | number; sub?: string }[] = [];
  // From the scoped record, the same one the header shows. No Matches tile:
  // the header carries the one game count.
  const decided = record.wins + record.losses;
  tiles.push({
    key: 'winrate',
    label: 'Win rate',
    // No W-L under it: the header's Record is the same number.
    value: decided > 0 ? `${Math.round((record.wins / decided) * 100)}%` : 'n/a',
  });
  const sid = per(totals.siDamage);
  if (sid !== null) tiles.push({ key: 'sidmg', label: 'SI dmg / match', value: sid });
  const ck = per(totals.commonKills);
  if (ck !== null) tiles.push({ key: 'ck', label: 'Commons / match', value: ck });
  if (derived.boomer_rate !== undefined) {
    tiles.push({
      key: 'boomer_rate',
      label: 'Boomer %',
      value: `${derived.boomer_rate}%`,
      sub: `${st.boom_successes ?? 0}/${st.boomer_spawns ?? 0}`,
    });
  }
  // Per match, like the tiles before them, so the rank badge beside them is
  // for the number actually shown. The career total rides along underneath.
  if (st.tank_damage && games > 0) {
    tiles.push({ key: 'tank_damage', label: 'Tank dmg / match', value: Math.round(st.tank_damage / games), sub: `${st.tank_damage} total` });
  }
  if (st.skeets && games > 0) {
    tiles.push({ key: 'skeets', label: 'Skeets / match', value: (st.skeets / games).toFixed(1), sub: `${st.skeets} total` });
  }

  // Every other top-five place, best first, so a #1 in crowns is not lost
  // just because crowns has no tile.
  const onTiles = new Set(tiles.map((t) => t.key));
  const labelOf = (k: string) =>
    STANDING_LABELS[k] ?? statDefs.find((d) => d.key === k)?.label ?? labelFor(k);
  const others = Object.entries(standings)
    .filter(([k]) => !onTiles.has(k) && !DEAD_STAT_KEYS.has(k))
    .sort(([ka, a], [kb, b]) => a.rank - b.rank || labelOf(ka).localeCompare(labelOf(kb)));

  return (
    <Panel class="prof__glance">
      <h3>{`${scopeName} at a glance`}</h3>
      <Figures>
        {tiles.map((t) => (
          <Figure
            key={t.label} label={t.label} value={t.value} sub={t.sub}
            standing={t.key ? standings[t.key] : undefined}
          />
        ))}
      </Figures>
      {others.length > 0 && (
        <div class="standings" aria-label={`Other top five places in ${scopeName}`}>
          {others.map(([k, sd]) => (
            <span class="standings__item" key={k}>
              <RankBadge standing={sd} what={`${labelOf(k).toLowerCase()} per match`} />
              {labelOf(k)} / match
            </span>
          ))}
        </div>
      )}
      {/* The raw counts behind the per-match tiles, in one quiet line. */}
      <div class="prof__totals">
        <p class="eyebrow">{`${scopeName} totals`}</p>
        <dl class="prof__totals-list">
          <div><dt>SI damage</dt><dd class="num">{totals.siDamage}</dd></div>
          <div><dt>SI kills</dt><dd class="num">{totals.siKills}</dd></div>
          <div><dt>Commons</dt><dd class="num">{totals.commonKills}</dd></div>
          <div><dt>Friendly fire</dt><dd class="num">{totals.ffDealt}</dd></div>
          <div><dt>Revives</dt><dd class="num">{totals.revives}</dd></div>
        </dl>
      </div>
    </Panel>
  );
}

/** The player's Unranked queue games and Saferoom Night games: their own
 *  figures and games list, newest first, apart from the ranked history above
 *  and in none of the page's other numbers. The same in every season view.
 *  Nothing at all when they have played none. */
function UnrankedSection({ unranked }: { unranked: UnrankedProfile | undefined }) {
  if (!unranked || unranked.matches.length === 0) return null;
  const { totals, matches } = unranked;
  const per = (n: number) => (totals.games > 0 ? Math.round(n / totals.games) : 0);
  return (
    <Panel class="panel--table prof__matches prof__unranked">
      <h3>Unranked</h3>
      {/* Names no queue: Saferoom games show here before the Unranked queue is switched on. */}
      <p class="muted">Games that do not change your rating, such as Saferoom Nights.</p>
      <dl class="prof__totals-list">
        <div><dt>Games</dt><dd class="num">{totals.games}</dd></div>
        <div><dt>Won</dt><dd class="num">{totals.wins}</dd></div>
        <div><dt>Lost</dt><dd class="num">{totals.losses}</dd></div>
        <div><dt>SI damage / game</dt><dd class="num">{per(totals.siDamage)}</dd></div>
        <div><dt>Commons / game</dt><dd class="num">{per(totals.commonKills)}</dd></div>
        <div><dt>Skeets</dt><dd class="num">{unranked.statTotals?.skeets ?? 0}</dd></div>
        <div><dt>Revives</dt><dd class="num">{totals.revives}</dd></div>
      </dl>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th><span class="sr-only">Result</span></th>
              <th>Campaign</th>
              <th class="num">Score</th>
              <th class="num prof__when">Ended</th>
            </tr>
          </thead>
          <tbody>
            {matches.map((m) => (
              <tr key={m.id} style={{ '--campaign': campaignTint(m.campaign) } as Record<string, string>}>
                <td><ResultChip result={m.result} /></td>
                <td class="campaign-cell">
                  <a href={`/match/${m.id}`}>{campaignName(m.campaign)}</a>
                  {m.saferoom && <span class="prof__note muted">Saferoom</span>}
                  <span class="prof__when-short muted">{shortDate(m.endedAt)}</span>
                </td>
                <td class="num">{m.teamAScore} - {m.teamBScore}</td>
                <td class="num muted prof__when">{fmtDate(m.endedAt)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Panel>
  );
}

/** "Oct 23" for the phone column, where the full timestamp does not fit. */
function shortDate(iso: string | null | undefined): string {
  if (!iso) return '';
  const d = new Date(iso.endsWith('Z') || iso.includes('+') ? iso : `${iso}Z`);
  return Number.isNaN(d.getTime()) ? fmtDate(iso).slice(5, 10) : d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

/** The profile's scope from the URL: `?season=career`, `?season=N`, or the
 *  current season. */
function parseScope(raw: string | null | undefined): ProfileScopeRequest {
  if (raw === 'career') return 'career';
  const id = Number(raw);
  return raw && Number.isInteger(id) && id > 0 ? id : undefined;
}

/** ?season= straight off the address bar, for a render outside a router. */
function readSearchSeason(): string | null {
  return typeof location === 'undefined' ? null : new URLSearchParams(location.search).get('season');
}

/** This page's URL showing `scope`; the current season is the bare URL. */
function scopedUrl(scope: ProfileScopeRequest): string | null {
  if (typeof location === 'undefined') return null;
  const url = new URL(location.href);
  if (scope === undefined) url.searchParams.delete('season');
  else url.searchParams.set('season', String(scope));
  return `${url.pathname}${url.search}${url.hash}`;
}

/**
 * Which numbers the profile shows, and the switch between them: each season
 * the player has played (the current one first, the default) and Career.
 * Every figure below follows it, and the line beside it says so, so a season
 * record never reads as a career one or the other way round.
 */
function ScopeBar(
  { scope, seasons, onPick }: {
    scope: ProfileScopeInfo;
    seasons: { id: number; name: string; current: boolean; games: number }[];
    onPick: (scope: ProfileScopeRequest) => void;
  },
) {
  const value = scope.kind === 'career' ? 'career' : String(scope.seasonId);
  return (
    <div class="profile-scope">
      <select
        class="season-picker" aria-label="Show numbers for"
        value={value}
        onChange={(e) => {
          const v = (e.target as HTMLSelectElement).value;
          if (v === 'career') return onPick('career');
          const s = seasons.find((x) => String(x.id) === v);
          onPick(!s || s.current ? undefined : s.id);
        }}
      >
        {seasons.map((s) => <option key={s.id} value={String(s.id)}>{s.current ? `${s.name} (current)` : s.name}</option>)}
        {scope.kind === 'season' && !seasons.some((s) => s.id === scope.seasonId) && (
          <option value={String(scope.seasonId)}>{scope.name}</option>
        )}
        <option value="career">Career (all seasons)</option>
      </select>
      <span class="muted">
        {scope.kind === 'career'
          ? 'Every number here is for all seasons together. Season ranks and badges are on the season views.'
          : `Every number here is for ${scope.name}${scope.current ? ', the current season' : ''}.`}
      </span>
    </div>
  );
}

/** Labels for the standings that are not registry stats. */
const STANDING_LABELS: Record<string, string> = {
  sidmg: 'SI damage', sikill: 'SI kills', ck: 'Commons', rev: 'Revives',
};

/**
 * The HUDs and crosshairs this player shares on the community page, as
 * compact cards. Decoration: it shows only with at least one entry, and a
 * failed read hides it rather than touching the rest of the profile.
 */
function SharedPanel({ steamid, session }: { steamid: string; session: Session }) {
  const { data } = useFetch(async (s) => {
    const [huds, crosshairs] = await Promise.all([
      communityApi.list({ kind: 'hud', author: steamid }, s),
      communityApi.list({ kind: 'crosshair', author: steamid }, s),
    ]);
    return [...huds.entries, ...crosshairs.entries];
  }, [steamid]);
  if (!data || data.length === 0) return null;
  return (
    <Panel class="profile-shared">
      <h3>Shared</h3>
      <div class="profile-shared__cards">
        {data.map((e) => <CommunityCard key={e.id} entry={e} session={session} size="compact" />)}
      </div>
    </Panel>
  );
}

/** Season-end trophies, newest first: the peak rank of every finished ranked
 *  season, and a Top 10 finish in any season. */
function Trophies({ past }: { past: PastSeason[] }) {
  const won = past.filter((p) => p.peakRank || p.top10);
  if (won.length === 0) return null;
  return (
    <div class="trophies" aria-label="Trophies">
      {won.map((p) => <Trophy key={p.seasonId} season={p.name} peakRank={p.peakRank ?? null} place={p.top10 ? p.finalRank : null} />)}
    </div>
  );
}

/** Finished seasons in one panel: the trophies as a strip, then the table. */
function SeasonHistory({ past, own }: { past: PastSeason[]; own: boolean }) {
  const wrapped = useWrappedFor(own ? past : []);
  if (past.length === 0) return null;
  return (
    <Panel class="panel--table">
      <h3>Past seasons</h3>
      <Trophies past={past} />
      <div class="table-wrap">
        <table class="season-history">
          <thead>
            <tr>
              <th>Season</th>
              <th class="num">Place</th>
              <th>Rank</th>
              <th class="num">Final SR</th>
              <th class="num">Peak</th>
              <th class="num">Record</th>
            </tr>
          </thead>
          <tbody>
            {past.map((p) => (
              <tr key={p.seasonId}>
                <td><a href={`/leaderboard?season=${p.seasonId}`}>{p.name}</a></td>
                <td class="num">
                  {p.finalRank !== null ? `#${p.finalRank} of ${p.of}` : <span class="muted" title="Under the season's minimum games for a final place">n/a</span>}
                  {p.top10 && <Top10Tag />}
                </td>
                <td>{p.rank ? <SeasonRankBadge name={p.rank} /> : <span class="muted">–</span>}</td>
                <td class="num">{p.sr ?? <span class="muted" title="Never finished placement">n/a</span>}</td>
                <td class="num">{p.peakSr ?? <span class="muted">n/a</span>}</td>
                <td class="num muted">{`${p.wins}W ${p.losses}L`}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {wrapped.length > 0 && (
        <p class="wrapped-links">
          {wrapped.map((w) => <a key={w.id} class="chip" href={`/wrapped/${w.id}`}>{`${w.name} Wrapped`}</a>)}
        </p>
      )}
    </Panel>
  );
}

/** The viewer's own past seasons that have a frozen Wrapped, for the links
 *  under Past seasons. Empty for someone else's profile (their deck is shared
 *  by link, not offered here). */
function useWrappedFor(past: PastSeason[]): WrappedSeason[] {
  const [list, setList] = useState<WrappedSeason[]>([]);
  const ids = past.map((p) => p.seasonId).join(',');
  useEffect(() => {
    if (!ids) { setList([]); return; }
    let live = true;
    const mine = new Set(ids.split(',').map(Number));
    void loadWrappedSeasons().then((all) => { if (live) setList(all.filter((w) => mine.has(w.id))); });
    return () => { live = false; };
  }, [ids]);
  return list;
}

/** Ask this player to duo queue; hidden while the duo queue is off. The
 *  server refuses with a reason when either player cannot duo; that reason
 *  is shown. */
function DuoInviteChip({ steamid }: { steamid: string }) {
  const [msg, setMsg] = useState('');
  const duoQueueOn = useDuoQueueOn();
  if (!duoQueueOn) return null;
  const send = async () => {
    try {
      await api.duoInvite(steamid);
      setMsg('Invite sent. It lasts 10 minutes.');
    } catch (err) {
      setMsg(err instanceof ApiError ? err.message : 'Something went wrong.');
    }
  };
  return (
    <>
      <button class="chip" type="button" onClick={send}>Duo queue</button>
      {msg && <span class="muted">{msg}</span>}
    </>
  );
}
