import { Route, Router, lazy } from 'preact-iso';
import type { StateSnapshot } from './api';
import type { Session } from './hooks/useLiveState';
import { Redirect } from './components/Redirect';
import { Play } from './routes/Play';
import { Leaderboard } from './routes/Leaderboard';
import { Matches } from './routes/Matches';
import { GameValues } from './routes/balance/GameValues';
import { Live } from './routes/Live';
import { Streams } from './routes/Streams';
import { Clips } from './routes/Clips';
import { MatchDetail } from './routes/MatchDetail';
import { MapDetail } from './routes/MapDetail';
import { Maps } from './routes/Maps';
import { CustomCampaigns } from './routes/CustomCampaigns';
import { Profile } from './routes/Profile';
import { Crosshair } from './routes/Crosshair';
import { ReplayPage } from './routes/ReplayPage';
import { LinkDiscord } from './routes/LinkDiscord';
import { Admin } from './routes/Admin';
import { ADMIN_ROUTE_PATHS } from './routes/admin/adminRoutes';
import { HowToPlay } from './routes/HowToPlay';
import { Appeal } from './routes/Appeal';
import { HelpConsistency } from './routes/HelpConsistency';
import { Scoring } from './routes/Scoring';
import { Practice } from './routes/Practice';
import { News, NewsPostPage, PatchNotes } from './routes/News';

// The HUD editor carries ~170 KB of base HUD files, so it stays out of the main bundle.
const Hud = lazy(() => import('./routes/Hud'));
// The community pages draw crosshairs and fetch on mount; lazy like the editor so
// neither weighs on the first load of the pages people land on most.
const Community = lazy(() => import('./routes/Community'));
const Autoexec = lazy(() => import('./routes/Autoexec'));
const CommunityEntry = lazy(() => import('./routes/CommunityEntry'));
// Teams: behind the competitive switch, so most viewers never load it.
const Teams = lazy(() => import('./routes/Teams'));
const TeamJoin = lazy(() => import('./routes/TeamJoin'));
const Team = lazy(() => import('./routes/Team'));
// Bookings: behind the same competitive switch as Teams.
const Bookings = lazy(() => import('./routes/Bookings'));
const Booking = lazy(() => import('./routes/Booking'));
// Scrims: the scrim board, behind the same competitive switch.
const Scrims = lazy(() => import('./routes/Scrims'));
// Events: behind the same competitive switch.
const Events = lazy(() => import('./routes/Events'));
// The caster studio is a big page only casters open: its own chunk.
const CastStudio = lazy(() => import('./routes/CastStudio'));
const CastDesk = lazy(() => import('./routes/CastDesk'));
const EventPage = lazy(() => import('./routes/Event'));
// The match room (plan T3a): its own chunk, like the rest of Events.
const EventMatchPage = lazy(() => import('./routes/EventMatch'));
// The live draft room (drafts plan D2b1): its own chunk, like the match room.
const EventDraftPage = lazy(() => import('./routes/EventDraft'));
// Season Wrapped: a once-a-season page, its own chunk.
const Wrapped = lazy(() => import('./routes/Wrapped'));
// The clearance vault (linked from nowhere, noindex in src/seo.ts): its own chunk.
const Clearance = lazy(() => import('./routes/Clearance'));

/** The 404.
 *
 *  It gets more traffic than a 404 normally would, because match and player
 *  URLs get pasted into Discord and a typo'd or voided id lands here. A bare
 *  "No such page." over an empty screen gave no way onward, so this offers the
 *  three places someone who mistyped a link was most likely heading. */
/** Where a lost reader most likely meant to go, with a line on each. */
const NOT_FOUND_WAYS: readonly (readonly [string, string, string])[] = [
  ['/', 'Play', 'Join the queue or see who is in it.'],
  ['/matches', 'Recent matches', 'Every finished game, newest first.'],
  ['/leaderboard', 'Leaderboard', 'Ratings and the season standings.'],
  ['/how-to-play', 'How to play', 'Set up, link your account, play your first game.'],
];

function NotFound() {
  return (
    <div class="page page--list notfound">
      <div class="notfound__hero">
        <span class="notfound__code" aria-hidden="true">404</span>
        <div>
          <p class="eyebrow">Page not found</p>
          <h1 class="notfound__title">No safe room here</h1>
          <p class="muted notfound__why">
            That link does not point at anything. A match or player link can also
            land here if the id was mistyped, or if the match was voided.
          </p>
        </div>
      </div>
      <nav class="notfound__ways" aria-label="Places to go instead">
        {NOT_FOUND_WAYS.map(([href, label, line]) => (
          <a key={href} class="notfound__way" href={href}>
            <span class="notfound__label">{label}</span>
            <span class="muted">{line}</span>
          </a>
        ))}
      </nav>
    </div>
  );
}

/** The staff preview is the Wrapped page reading the admin route. Declared
 *  once, like the redirects below, so the router keeps one component type. */
const WrappedPreview = (p: { season?: string; steamid?: string }) => <Wrapped {...p} preview />;

/** The ban list lives on the People desk now. Declared once rather than
 *  inline, so the router is not handed a new component type every render. */
const BansMoved = () => <Redirect to="/admin/people/bans" />;
// The connect lines now live in the studio's On air box.
const CastMoved = () => <Redirect to="/cast/studio" />;
// The public change log was retired in favour of News / Patch notes and Game values.
const BalanceMoved = () => <Redirect to="/balance/values" />;

/**
 * Every URL the site answers, in one place.
 *
 * Its own module rather than a block inside main.tsx, because main.tsx cannot
 * be imported by a test: it renders into the document and fetches on import.
 * The table is the thing worth testing (a route quietly lost is a page that
 * becomes a 404), so it lives where a test can mount it.
 */
export function AppRoutes(
  { session, state, refresh }: { session: Session; state: StateSnapshot | null; refresh: () => void },
) {
  const me = session.kind === 'active' ? session.me.steamid : null;
  // Only decides whether staff screens are offered; every one of them is
  // guarded again by the server.
  const staff = session.kind === 'active' && (session.me.isAdmin || session.me.isMod === true);
  return (
    <Router>
      <Route path="/" component={Play} session={session} state={state} refresh={refresh} />
      <Route path="/leaderboard" component={Leaderboard} me={me} />
      <Route path="/matches" component={Matches} />
      <Route path="/news" component={News} />
      <Route path="/patch-notes" component={PatchNotes} />
      <Route path="/news/:id" component={NewsPostPage} />
      <Route path="/balance" component={BalanceMoved} />
      <Route path="/balance/values" component={GameValues} />
      <Route path="/live" component={Live} me={me} />
      <Route path="/cast" component={CastMoved} />
      <Route path="/cast/studio" component={CastStudio} />
      <Route path="/cast/desk" component={CastDesk} />
      <Route path="/streams" component={Streams} session={session} />
      <Route path="/clips" component={Clips} />
      <Route path="/match/:id" component={MatchDetail} me={me} staff={staff} />
      <Route path="/maps" component={Maps} />
      <Route path="/custom-campaigns" component={CustomCampaigns} />
      <Route path="/crosshair" component={Crosshair} session={session} />
      <Route path="/autoexec" component={Autoexec} />
      <Route path="/hud" component={Hud} session={session} />
      <Route path="/community" component={Community} session={session} />
      <Route path="/community/:id" component={CommunityEntry} session={session} />
      <Route path="/replay/file/:name" component={ReplayPage} />
      {/* A practice server's invite page (src/practiceLeases.ts). */}
      <Route path="/practice/:id" component={Practice} session={session} />
      <Route path="/map/:map" component={MapDetail} />
      <Route path="/player/:steamid" component={Profile} session={session} refresh={refresh} />
      <Route path="/wrapped" component={Wrapped} session={session} />
      <Route path="/wrapped/preview/:season/:steamid" component={WrappedPreview} />
      <Route path="/wrapped/:season" component={Wrapped} session={session} />
      <Route path="/wrapped/:season/:steamid" component={Wrapped} session={session} />
      {/* Every screen in the panel is a path now, so the shell needs the
          whole subtree rather than one route. */}
      {ADMIN_ROUTE_PATHS.map((p) => <Route key={p} path={p} component={Admin} session={session} />)}
      {/* The ban list moved into the panel; the old URL is in bookmarks. */}
      <Route path="/bans" component={BansMoved} />
      <Route path="/how-to-play" component={HowToPlay} session={session} />
      <Route path="/appeal" component={Appeal} />
      <Route path="/help/consistency" component={HelpConsistency} />
      <Route path="/scoring" component={Scoring} />
      <Route path="/link/discord" component={LinkDiscord} session={session} refresh={refresh} />
      <Route path="/teams" component={Teams} session={session} />
      <Route path="/team/join/:token" component={TeamJoin} session={session} />
      <Route path="/team/:slug" component={Team} session={session} refresh={refresh} />
      <Route path="/bookings" component={Bookings} session={session} />
      <Route path="/booking/:id" component={Booking} session={session} />
      <Route path="/scrims" component={Scrims} session={session} />
      <Route path="/events" component={Events} session={session} />
      <Route path="/event/:slug" component={EventPage} session={session} />
      <Route path="/event/:slug/draft" component={EventDraftPage} session={session} />
      <Route path="/event/:slug/match/:id" component={EventMatchPage} session={session} />
      <Route path="/clearance" component={Clearance} session={session} />
      <Route path="/clearance/:code" component={Clearance} session={session} />
      <Route default component={NotFound} />
    </Router>
  );
}
