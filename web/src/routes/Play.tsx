import { useEffect, useState } from 'preact/hooks';
import {
  api, ApiError, type LiveMatch, type Me, type LobbySnapshot, type NamedPlayer, type PublicQueue, type ReadyBlock, type StateSnapshot, type QueueTimeout, type AbortNotice, type QueueMode,
} from '../api';
import { PopVolume } from '../components/PopVolume';
import { campaignName, campaignVoteName, fmtClock, mapName, timeoutCause, winnerLabel } from '../format';
import { Countdown, useSecondsLeft } from '../components/Countdown';
import { QUEUE_SIZE } from '../queueSize';
import { Empty, Panel, PlayerLink } from '../components/bits';
import { useFetch } from '../hooks/useFetch';
import { AppealBox } from '../components/AppealBox';
import { CampaignTiles } from '../components/CampaignTiles';
import { ConnectPanel } from '../components/ConnectPanel';
import { SpectatePanel } from '../components/SpectatePanel';
import { PageHeader } from '../components/PageHeader';
import { SetupChecklist } from '../components/SetupChecklist';
import { gotAnyL4D2 } from './L4D2Pack';
import { gotAnyMirror } from './MirrorPack';
import { useSeasonLook } from '../seasonTheme';
import { PracticeCard } from '../components/PracticeCard';
import { NewsStrip } from '../components/NewsStrip';
import { DuoPanel } from '../components/DuoPanel';
import type { Session } from '../hooks/useLiveState';
import { HealthRunNotice } from '../components/HealthRunNotice';

/** Display only: the server's `sidegames_min_players` setting still decides
 *  when a side game actually opens. This just controls when the checkbox
 *  shows up. */
const SIDE_GAME_MIN = 4;

/** An Unranked pop or match says so before anything else on its panel, so
 *  nobody mistakes a practice game for a rated one. Ranked reads as before. */
function unrankedLabel(unranked: boolean | undefined, text: string): string {
  return unranked ? `Unranked · ${text}` : text;
}

/** The Unranked queue panel's line under its eyebrow. */
const UNRANKED_SUBLINE = 'Practice 4v4: never changes your rating.';

/** Why the ranked guard took the viewer out of Unranked. */
export function unrankedGuardText(rankedCount: number): string {
  return `Ranked is at ${rankedCount}/${QUEUE_SIZE} and about to pop, so you were taken out of the unranked queue. Join it again if ranked falls back.`;
}

export function Play(
  { session, state, refresh }: { session: Session; state: StateSnapshot | null; refresh: () => void },
) {
  if (session.kind === 'loading') return <div class="page page--play" />;
  if (session.kind === 'anonymous') return <SignIn />;
  if (session.kind === 'pending' && session.me.status === 'banned' && session.me.ban?.hold) {
    // An alt hold (src/altHolds.ts): not a ban, and not on the public list.
    return (
      <div class="page page--play">
        <Panel>
          <p class="eyebrow">On hold</p>
          <h2>Your account is on hold</h2>
          <p>{session.me.ban.reason}.</p>
          <AppealBox fallback="If you moved to a new Steam account or lost your old one, message a moderator in the Discord and tell them what happened. They can lift the hold." />
        </Panel>
      </div>
    );
  }
  if (session.kind === 'pending' && session.me.status === 'banned') {
    return (
      <div class="page page--play">
        <Panel>
          <p class="eyebrow">Banned</p>
          <h2>You are banned from the PUG</h2>
          {session.me.ban && <p>Reason: <strong>{session.me.ban.reason}</strong></p>}
          {session.me.ban?.expiresAt && <p>Ends {new Date(session.me.ban.expiresAt).toLocaleString()}.</p>}
          <AppealBox fallback="To appeal, message an admin in the Discord." />
        </Panel>
      </div>
    );
  }
  if (session.kind === 'pending') return <Register me={session.me} onDone={refresh} />;
  if (!state) return <div class="page page--play" />;

  const wide = state.match !== null;
  return (
    <div class={`page ${wide ? 'page--play-teams' : 'page--play'}`}>
      <PageHeader eyebrow="Riverside" title="Ranked 4v4" />
      <NewsStrip />
      <Live state={state} me={session.me.steamid} sessionMe={session.me} refresh={refresh} />
      {/* Below the queue, never above it: ranked is what this page is for.
          And not at all while this player is in a pop or a match. */}
      {!state.match && !state.lobby && <LiveNowCard />}
      {!state.match && !state.lobby && <PracticeCard signedIn />}
    </div>
  );
}

/** Compact live-match card for signed-in players waiting in the queue: shows
 *  every live match with its score and links straight to the 2D/3D Live page.
 *  Renders nothing when no match is running. */
/** " · Unranked" after a match's campaign on a short line; ranked lines get
 *  nothing, so they read as they always did. */
function UnrankedTag() {
  return <span class="muted">{' · Unranked'}</span>;
}

function LiveNowCard() {
  const [matches, setMatches] = useState<LiveMatch[]>([]);
  useEffect(() => {
    let alive = true;
    const load = () => {
      Promise.resolve(api.live())
        .then((res) => { if (alive && res?.matches) setMatches(res.matches); })
        .catch(() => {});
    };
    load();
    const t = setInterval(load, 15_000);
    return () => { alive = false; clearInterval(t); };
  }, []);
  if (matches.length === 0) return null;
  return (
    <Panel class="landing__live">
      <div class="panel__head">
        <p class="eyebrow">Live now</p>
        <a class="btn btn--ghost btn--sm" href="/live">Watch live</a>
      </div>
      {matches.map((m) => (
        <p key={m.id} class="landing__liveline">
          <a href={`/live#match-${m.id}`}>{campaignName(m.campaign)}</a>
          {m.kind === 'unranked' && <UnrankedTag />}
          {' · '}
          <span class="num">{m.teamAScore} - {m.teamBScore}</span>
          {m.currentMap && <span class="muted"> · {mapName(m.currentMap)}</span>}
        </p>
      ))}
      <p class="muted">Watch live in 2D, 3D or SourceTV while you wait.</p>
    </Panel>
  );
}

function SignIn() {
  const [q, setQ] = useState<PublicQueue | null>(null);
  useEffect(() => {
    let alive = true;
    // Polled rather than pushed over the websocket: the socket nudge is
    // session-scoped and an anonymous visitor has no session, same as why the
    // live match page polls.
    const tick = () => api.queue().then((r) => { if (alive) setQ(r); }).catch(() => {});
    tick();
    const t = setInterval(tick, 5000);
    return () => { alive = false; clearInterval(t); };
  }, []);

  return (
    <div class="page page--play">
      <NewsStrip />
      <Panel class="hero-panel">
        <p class="eyebrow">Riverside</p>
        <h1>Ranked 4v4 pick-up games</h1>
        <p class="muted">Sign in to join the queue.</p>
        {/* target is load bearing, exactly as it is for the .html links in
            Nav: preact-iso intercepts a same-origin click unless the target
            is set to something other than _self (router.js:45). /auth/steam
            is a BACKEND route, not an SPA route, so without this the router
            swallows the click and renders its own "No such page", and only a
            manual refresh reaches the server. That is what happened between
            2b42626 and 2026-09-16, during which nobody could sign in at all.
            _top rather than _blank: the Steam redirect has to come back to
            this tab, not orphan itself in a new one. */}
        <a class="btn" href="/auth/steam" target="_top" rel="noopener">Sign in through Steam</a>
        <p class="muted">First time? Read <a href="/how-to-play">How to play</a>.</p>
      </Panel>
      {q && (
        <Panel>
          <p class="eyebrow">Queue</p>
          <div class="queue-count">
            <span class="hero">{q.count}</span>
            <span class="queue-count__of">/ {QUEUE_SIZE}</span>
          </div>
          <Slots players={q.players} duos={q.duos} />
        </Panel>
      )}
      <PracticeCard signedIn={false} />
      <Landing />
    </div>
  );
}

/**
 * What a signed-out visitor sees below the sign-in box.
 *
 * Before this the front door was a title, a Steam button and an empty 0 / 8,
 * which says nothing about whether the thing is alive. Almost everyone arriving
 * here has followed a link from Discord and has never seen the site, so the job
 * of this block is to show that matches actually happen and that other people
 * play them, using data that is already public on three endpoints.
 *
 * Every section omits itself when it has no data rather than rendering an empty
 * shell, so a brand new install shows the hero alone instead of three headings
 * over nothing.
 */
function Landing() {
  const { data: live } = useFetch((s) => api.live(s), []);
  // Every season, so the landing is not bare on a new season's first day.
  const { data: recent } = useFetch((s) => api.matches(s, { season: 'all' }), []);
  const { data: board } = useFetch((s) => api.leaderboard(s), []);

  const liveMatch = live?.matches?.[0] ?? null;
  const matches = (recent?.matches ?? []).slice(0, 5);
  // Ranked only: a provisional player at the top of an empty board would
  // misrepresent the ladder to the one audience with no context for it.
  const top = (board?.rows ?? []).filter((r) => r.ranked && r.sr !== null).slice(0, 5);

  return (
    <>
      {liveMatch && (
        <Panel class="landing__live">
          <div class="panel__head">
            <p class="eyebrow">Live now</p>
            <a class="btn btn--ghost btn--sm" href="/live">Watch live</a>
          </div>
          <p class="landing__liveline">
            <a href={`/live#match-${liveMatch.id}`}>{campaignName(liveMatch.campaign)}</a>
            {liveMatch.kind === 'unranked' && <UnrankedTag />}
            {' · '}
            <span class="num">{liveMatch.teamAScore} - {liveMatch.teamBScore}</span>
          </p>
          <p class="muted">Anyone can watch in 2D, 3D or SourceTV. No account needed.</p>
        </Panel>
      )}

      {matches.length > 0 && (
        <Panel class="panel--table">
          <div class="panel__head"><h3>Recent matches</h3><a class="eyebrow" href="/matches">All</a></div>
          <table class="landing__table">
            <tbody>
              {matches.map((m) => (
                <tr key={m.id}>
                  <td class="campaign-cell"><a href={`/match/${m.id}`}>{campaignName(m.campaign)}</a>{m.kind === 'unranked' && <UnrankedTag />}</td>
                  <td class="num">{m.teamAScore} - {m.teamBScore}</td>
                  <td class="num muted">{m.winner ? winnerLabel(m.winner) : ''}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Panel>
      )}

      {top.length > 0 && (
        <Panel class="panel--table">
          <div class="panel__head"><h3>Top rated</h3><a class="eyebrow" href="/leaderboard">Full ladder</a></div>
          <table class="landing__table">
            <tbody>
              {top.map((r, i) => (
                <tr key={r.steamid}>
                  <td class="num muted">{i + 1}</td>
                  <td class="pname"><PlayerLink steamid={r.steamid} name={r.name} /></td>
                  <td class="num">{r.sr}</td>
                  <td class="num muted">{r.wins}W {r.losses}L</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Panel>
      )}
    </>
  );
}

function Register({ me, onDone }: { me: Me; onDone: () => void }) {
  const [code, setCode] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const submit = async (e: Event) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      await api.register(code.trim());
      onDone();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Something went wrong.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div class="page page--play">
      {me.discordEnabled && (
        <Panel class="hero-panel">
          <p class="eyebrow">Almost there</p>
          <h2>Two quick steps to play</h2>
          <SetupChecklist me={me} />
          <p class="muted">
            Done both and still here? <button class="chip" type="button" onClick={onDone}>Check again</button>
            {' '}New to this? Read <a href="/how-to-play">How to play</a>.
          </p>
        </Panel>
      )}
      {!me.discordEnabled && <Panel>
        <p class="eyebrow">Invite only</p>
        <h2>You need an invite code</h2>
        <form class="register" onSubmit={submit}>
          <input
            value={code}
            placeholder="invite code"
            aria-label="Invite code"
            onInput={(e) => setCode((e.target as HTMLInputElement).value)}
          />
          <button class="btn" type="submit" disabled={busy || code.trim() === ''}>Register</button>
        </form>
        {error && <p class="error">{error}</p>}
      </Panel>}
    </div>
  );
}

function Live(
  props: { state: StateSnapshot; me: string; sessionMe: Me; refresh: () => void },
) {
  // Above whatever else the page shows: the blameless are often straight
  // into a fresh ready check, and that is exactly when they need to know why.
  return (
    <>
      {props.state.abortNotice && <AbortNoticePanel notice={props.state.abortNotice} refresh={props.refresh} />}
      <LiveBody {...props} />
    </>
  );
}

function LiveBody(
  { state, me, sessionMe, refresh }: { state: StateSnapshot; me: string; sessionMe: Me; refresh: () => void },
) {
  const { queue, lobby, match } = state;

  if (match) {
    return (
      <Panel>
        <p class="eyebrow">
          {/* waitingForServer and state === 'live' are mutually exclusive
              (the server only sets waitingForServer while configuring), so
              checking waitingForServer first is defensive rather than
              required: either order produces the same result today. */}
          {unrankedLabel(match.unranked, match.waitingForServer ? 'Waiting for a server'
            : match.state === 'live' ? 'Match in progress'
            : 'Setting up server')}
        </p>
        <h2>{campaignName(match.campaign)}</h2>
        {match.healthRun && <HealthRunNotice />}
        <div class="teams">
          {(['A', 'B'] as const).map((label) => {
            const roster = label === 'A' ? match.teamA : match.teamB;
            return (
              <div key={label}>
                <h3>Team {label}</h3>
                <ul class="roster">
                  {roster.map((p) => (
                    <li key={p.steamid} class={p.steamid === me ? 'is-me' : ''}>{p.name}</li>
                  ))}
                </ul>
              </div>
            );
          })}
        </div>
        {match.connect && <ConnectPanel connect={match.connect} />}
        {match.requeue != null && <RequeueToggle matchId={match.id} on={match.requeue} refresh={refresh} />}
        {match.spectate && <SpectatePanel spectate={match.spectate} />}
        {match.waitingForServer && (
          <Empty>Waiting for a free server. The match starts as soon as one opens up.</Empty>
        )}
      </Panel>
    );
  }

  if (lobby && lobby.phase === 'ready_check') {
    return <ReadyCheck lobby={lobby} me={me} refresh={refresh} readyBlock={state.readyBlock ?? null} />;
  }
  if (lobby && lobby.phase === 'map_vote') return <MapVote lobby={lobby} refresh={refresh} />;
  return (
    <>
      {state.lobbyNotice && <LobbyNotice notice={state.lobbyNotice} refresh={refresh} />}
      {state.duo && <DuoPanel duo={state.duo} refresh={refresh} />}
      <QueuePanel
        count={queue.count} joined={queue.joined} players={queue.players} refresh={refresh}
        timeout={state.timeout ?? null} queueBlock={state.queueBlock ?? null} rankedBlock={state.rankedBlock ?? null} me={sessionMe}
        sideGamesEnabled={state.sideGamesEnabled ?? false} sideOptIn={queue.sideOptIn} sideGame={state.sideGame ?? null}
        duos={queue.duos ?? []} canInvite={!!state.duo && !state.duo.partner}
      />
      {/* Below ranked, and only while its switch is on (the server sends
          null then). Its own join and leave; the same timeout and Discord
          block as ranked, which both queues share. */}
      {state.unrankedQueue && (
        <QueuePanel
          mode="unranked"
          count={state.unrankedQueue.count} joined={state.unrankedQueue.joined} players={state.unrankedQueue.players}
          refresh={refresh} timeout={state.timeout ?? null} queueBlock={state.queueBlock ?? null} me={sessionMe}
          duos={state.unrankedQueue.duos ?? []}
        />
      )}
    </>
  );
}

/**
 * "The pop you were just in died, and here is why."
 *
 * The lobby card in #queue-here used to become this message. It is deleted
 * now and the detail goes to the admin channel instead (2026-09-20), so
 * without this the eight people in a failed ready check would watch the pop
 * simply disappear with no explanation anywhere they can see.
 *
 * Dismissing is a server call rather than local state, because the state it
 * is clearing lives on the server: hiding it in the browser alone would put
 * it back on the next refresh.
 */
export function LobbyNotice(
  { notice, refresh }: {
    notice: NonNullable<StateSnapshot['lobbyNotice']>;
    refresh: () => void;
  },
) {
  const [going, setGoing] = useState(false);
  const unranked = notice.mode === 'unranked';
  const missing = notice.notReady.map((p) => p.name).join(', ');
  /** The notice has a reason of its own (a ready check, a cancel, a
   *  removal, a duo), not only the guard's or the switch-off's line. */
  const hasReason = notice.notReady.length > 0 || !!notice.cancelled || !!notice.removed
    || !!notice.duoMissed || !!notice.duoNoRequeue;
  /** An Unranked pop that could not go back because the queue was switched
   *  off: its reason is said without "back at the front". */
  const notBack = unranked && !!notice.unrankedClosed;
  const dismiss = async () => {
    setGoing(true);
    try {
      await api.dismissNotice();
      refresh();
    } catch {
      // Nothing to recover: the notice is cosmetic, and it clears itself the
      // moment they queue again.
      setGoing(false);
    }
  };
  return (
    <Panel>
      <div class="lobby-notice">
        <div>
          {/* A duo partner left out after an aborted match carries no ready
              check at all (notReady empty, not cancelled). A notice that is
              only the ranked guard's or only the Unranked switch-off's has
              no reason of its own and takes its heading from that. */}
          <h3>{notice.unrankedGuard ? 'Out of the Unranked queue'
            : notice.unrankedClosed && !hasReason ? 'Unranked queue closed'
            : notice.duoNoRequeue ? (unranked ? 'Not requeued for Unranked' : 'Not requeued')
            : notice.removed || notice.cancelled ? (unranked ? 'Unranked pop cancelled' : 'Pop cancelled')
            : notice.duoMissed && notice.notReady.length === 0 ? (unranked ? 'Out of the Unranked queue' : 'Out of the queue')
            : unranked ? 'Unranked ready check failed'
            : 'Ready check failed'}</h3>
          {/* The ranked guard's notice is its own message, not a failed ready
              check. The matchmaker adds it to a notice the player already
              holds (a failed ready check, a staff cancel, a removal), and
              that notice's reason is still said below it. */}
          {notice.unrankedGuard && <p>{unrankedGuardText(notice.unrankedGuard.rankedCount)}</p>}
          {(hasReason || (!notice.unrankedGuard && !notice.unrankedClosed)) && <p>
            {notice.duoNoRequeue ? (
              <>Your duo partner did not choose to queue again, so neither of you was requeued.
                Join again when you are both ready.</>
            ) : notice.duoMissed && notice.notReady.some((p) => p.steamid === notice.duoMissed!.steamid) ? (
              <>Your duo partner {notice.duoMissed.name} did not ready up, so you were taken out of the queue too.
                Join again when you are both ready.</>
            ) : notice.duoMissed ? (
              <>Your duo partner {notice.duoMissed.name} did not go back in the queue, so you were taken out too.
                Join again when you are both ready.</>
            ) : notice.cancelled ? (
              notBack ? <>Staff cancelled the pop. Nobody was penalised.</>
                : <>Staff cancelled the pop. Nobody was penalised, and you went back to the front of the queue.</>
            ) : notice.removed ? (
              <>The pop was cancelled because {notice.removed.name} was removed from it by an admin.
                {notBack ? null : <> You went back to the front of the queue.</>}</>
            ) : notice.youWereReady ? (
              notBack ? <>You readied up. The pop was cancelled because {missing || 'someone'} did not.</>
                : <>You readied up. The pop was cancelled because {missing || 'someone'} did not,
                  and you went back to the front of the queue.</>
            ) : (
              <>You did not ready up in time, so the pop was cancelled for everyone.
                That is a queue timeout; it gets longer each time within the penalty window.</>
            )}
          </p>}
          {notice.unrankedClosed && <p>{unranked && hasReason
            ? 'The Unranked queue was switched off, so you are no longer in it.'
            : 'The Unranked queue was switched off, so you were taken out of it.'}</p>}
        </div>
        <button type="button" class="btn btn--ghost" onClick={dismiss} disabled={going}>
          Dismiss
        </button>
      </div>
    </Panel>
  );
}

/** What the notice says to this player beyond the reason itself. */
function abortWhatNow(n: AbortNotice): string {
  if (n.role === 'culprit') {
    return n.cause === 'abandon'
      ? 'You ran out of reconnect time, so it ended as an abandon on your record.'
      : 'You never connected, so it counts as a no-show and a queue timeout.';
  }
  if (n.role === 'file_check') {
    return 'The file check turned your game away, so it is not a no-show. Make sure your game files match the server before you queue again.';
  }
  if (n.requeued) return 'You are back at the front of the queue.';
  if (n.cause === 'uncollected') return 'You played it out, so you were not put back in the queue.';
  if (n.cause === 'no_round') return 'Nobody was put back in the queue. Join again when you are ready to play.';
  return 'You were not put back in the queue. Join again when you can.';
}

/**
 * "The match you were on was aborted, and here is why."
 *
 * Every abort path records this (src/matchAborts.ts), where before the match
 * card simply vanished from this page. Stored on the server and cleared only
 * by Dismiss, so a reload does not lose the one explanation a player gets.
 * The reason never names who was at fault; the player's own part is said to
 * them alone.
 */
export function AbortNoticePanel({ notice, refresh }: { notice: AbortNotice; refresh: () => void }) {
  const [going, setGoing] = useState(false);
  const dismiss = async () => {
    setGoing(true);
    try {
      await api.dismissAbortNotice();
      refresh();
    } catch {
      setGoing(false);
    }
  };
  return (
    <Panel>
      <div class="lobby-notice">
        <div>
          <h3>Match <a href={`/match/${notice.matchId}`}>#{notice.matchId}</a> was aborted</h3>
          <p>
            It ended because {notice.reason}, so nothing was rated. {abortWhatNow(notice)}
            {notice.role === 'file_check' && <> <a href="/help/consistency">How to fix it</a>.</>}
          </p>
        </div>
        <button type="button" class="btn btn--ghost" onClick={dismiss} disabled={going}>
          Dismiss
        </button>
      </div>
    </Panel>
  );
}

/** Remembered per browser: someone who says they have the maps is not asked again. */
const MAPS_NOTICE_KEY = 'maps-notice-dismissed';

const MIRROR_NOTICE_KEY = 'mirror-notice-dismissed';

/**
 * In the Wrong Way season any L4D1 or L4D2 vote winner may play mirrored, and the
 * players who already have the other maps dismissed MapsNotice long ago. Shown
 * once the Wrong Way season is live, until they download a mirror piece here or
 * say they have them. New players get MapsNotice instead, which covers both.
 */
function MirrorNotice() {
  const season = useSeasonLook();
  const [hidden, setHidden] = useState(() => {
    try { return localStorage.getItem(MIRROR_NOTICE_KEY) === '1' || gotAnyMirror(); } catch { return false; }
  });
  if (hidden || season?.theme !== 'wrong-way') return null;
  const dismiss = () => {
    try { localStorage.setItem(MIRROR_NOTICE_KEY, '1'); } catch { /* private window */ }
    setHidden(true);
  };
  return (
    <div class="maps-notice" role="note">
      <p>
        <strong>Get the mirrored maps.</strong> Any match can now be played on a mirrored campaign,
        and without its files you can't join the server and the match is cancelled.
      </p>
      <div class="maps-notice__actions">
        <a class="btn btn--ghost" href="/custom-campaigns#mirror-pack">Download the mirrored maps</a>
        <button class="chip" type="button" onClick={dismiss}>I have them</button>
      </div>
    </div>
  );
}

/**
 * Shown above Join queue until a player finishes a match on a custom or L4D2
 * campaign. Matches can pick those campaigns, and a player without the files
 * fails the file check and the match aborts, so a new player hears about the
 * downloads before they queue rather than after.
 */
function MapsNotice() {
  const [hidden, setHidden] = useState(() => {
    try { return localStorage.getItem(MAPS_NOTICE_KEY) === '1' || gotAnyL4D2(); } catch { return false; }
  });
  if (hidden) return null;
  const dismiss = () => {
    try { localStorage.setItem(MAPS_NOTICE_KEY, '1'); } catch { /* private window */ }
    setHidden(true);
  };
  return (
    <div class="maps-notice" role="note">
      <p>
        <strong>New here? Get the maps first.</strong> Matches can be played on the L4D2, mirrored and
        custom campaigns, and without them you can't join the server and the match is cancelled.
      </p>
      <div class="maps-notice__actions">
        <a class="btn btn--ghost" href="/custom-campaigns">Download the maps</a>
        <button class="chip" type="button" onClick={dismiss}>I have them</button>
      </div>
    </div>
  );
}

export function QueuePanel(
  {
    count, joined, players, refresh, timeout = null, queueBlock = null, rankedBlock = null, me = null, sideGamesEnabled: sideGamesOn = false, sideOptIn,
    sideGame = null, duos = [], canInvite: invite = false, mode = 'ranked',
  }:
    {
      count: number; joined: boolean; players: NamedPlayer[]; refresh: () => void;
      /** Which queue this panel is. Unranked has its own eyebrow, sub-line and
       *  buttons, and no side games or duo invites; ranked reads as it always has. */
      mode?: QueueMode;
      /** A queue timeout being served; the join button is disabled until it ends. */
      timeout?: QueueTimeout | null;
      /** A Discord step still missing; replaces the join button with the checklist. */
      queueBlock?: 'link_discord' | 'join_discord' | null;
      /** A staff block from the ranked queue; disables ranked join while Saferoom/Unranked stay open. */
      rankedBlock?: { expiresAt: string | null } | null;
      me?: Me | null;
      /** The sidegames_enabled switch. Off, the panel is the plain queue:
       *  no opt-in and no side game line. */
      sideGamesEnabled?: boolean;
      /** Whether the viewer has opted into the side game while queued. */
      sideOptIn?: boolean;
      /** The unrecorded 2v2/3v3 running (or closing) while the queue fills. */
      sideGame?: StateSnapshot['sideGame'];
      /** Queued duos as steamid pairs, marked on their slots. */
      duos?: [string, string][];
      /** The viewer may send a duo invite (duo queue on, no partner yet):
       *  each other solo slot then carries a Duo button. */
      canInvite?: boolean;
    },
) {
  const [error, setError] = useState('');
  const unranked = mode === 'unranked';
  // Side games and duo invites belong to the ranked queue only.
  const sideGamesEnabled = sideGamesOn && !unranked;
  const canInvite = invite && !unranked;

  const act = async (fn: () => Promise<unknown>) => {
    setError('');
    try {
      await fn();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Something went wrong.');
    }
    refresh();
  };

  return (
    <Panel class="queue-panel">
      {/* Wrong Way's easter egg: a road sign that flickers in the corner of an
       *  empty queue now and then. Hidden outside that look (app.css). */}
      {count === 0 && !unranked && <span class="ww-sign" aria-hidden="true">Wrong way</span>}
      <p class="eyebrow">{unranked ? 'Unranked' : 'Queue'}</p>
      {unranked && <p class="muted">{UNRANKED_SUBLINE}</p>}
      <div class="queue-count">
        <span class="hero">{count}</span>
        <span class="queue-count__of">/ {QUEUE_SIZE}</span>
      </div>
      <Slots
        players={players} duos={duos} me={me?.steamid ?? null}
        onInvite={canInvite ? (id) => act(() => api.duoInvite(id)) : undefined}
      />
      {joined ? (
        unranked
          ? <button class="btn btn--block btn--ghost" onClick={() => act(() => api.leaveQueue('unranked'))}>Leave unranked</button>
          : <button class="btn btn--block btn--ghost" onClick={() => act(api.leaveQueue)}>Leave queue</button>
      ) : queueBlock ? (
        <div class="queue-block">
          <p class="queue-timeout">
            {queueBlock === 'link_discord'
              ? 'To queue you need your Discord linked and to be in the Riverside Discord server.'
              : 'Your linked Discord account is not in the Riverside Discord server. Join it to queue.'}
          </p>
          <SetupChecklist me={me} compact />
          <button class="chip" type="button" onClick={refresh}>Check again</button>
        </div>
      ) : !unranked && rankedBlock && (!rankedBlock.expiresAt || Date.parse(rankedBlock.expiresAt) > Date.now()) ? (
        <div class="queue-block">
          <button class="btn btn--block" disabled>Join queue</button>
          <p class="queue-timeout">
            {rankedBlock.expiresAt
              ? `You are restricted from the ranked queue until ${new Date(rankedBlock.expiresAt).toLocaleString()}. You can still play Saferoom Nights and unranked games.`
              : 'You are restricted from the ranked queue for now. You can still play Saferoom Nights and unranked games.'}
          </p>
        </div>
      ) : timeout && Date.parse(timeout.until) > Date.now() ? (
        <>
          <button class="btn btn--block" disabled>{unranked ? 'Join unranked' : 'Join queue'}</button>
          <TimeoutNotice until={Date.parse(timeout.until)} kind={timeout.kind} onDone={refresh} />
        </>
      ) : (
        <>
          {/* Said once, on the ranked panel above. */}
          {!unranked && me && me.mapsPlayed === false && <MapsNotice />}
          {!unranked && me && me.mapsPlayed !== false && <MirrorNotice />}
          {unranked
            ? <button class="btn btn--block" onClick={() => act(() => api.joinQueue('unranked'))}>Join unranked</button>
            : <button class="btn btn--block" onClick={() => act(api.joinQueue)}>Join queue</button>}
        </>
      )}
      {sideGamesEnabled && joined && (count >= SIDE_GAME_MIN || sideOptIn) && (
        <label class="side-toggle">
          <input type="checkbox" checked={!!sideOptIn}
            onChange={(e) => act(() => api.setSideOptIn((e.target as HTMLInputElement).checked))} />
          Play 2v2/3v3 while I wait
        </label>
      )}
      {sideGamesEnabled && sideGame && (sideGame.youIn && sideGame.connect ? (
        <div class="side-game">
          <p>{sideGame.phase === 'popped' ? 'Queue popped: ready up here or in game (!ready).'
            : sideGame.phase === 'closing' ? 'Side game paused: waiting for more players'
            : `Side game open: ${sideGame.size}v${sideGame.size}, ${sideGame.players} in the game`}</p>
          {sideGame.phase === 'running' && <ConnectPanel connect={sideGame.connect} />}
        </div>
      ) : (
        <p class="side-game side-game--muted">{sideGame.phase === 'popped' ? 'Side game paused: the queue popped'
          : sideGame.phase === 'closing' ? 'Side game paused: waiting for more players'
          : `Side game running: ${sideGame.size}v${sideGame.size}, ${sideGame.players} in the game`}</p>
      ))}
      {/* Once per page: the ranked panel is always shown, unranked only beside it. */}
      {!unranked && <PopVolume />}
      {error && <p class="error">{error}</p>}
    </Panel>
  );
}

/** "Queue again when this match ends": the site's twin of typing !rq in
 *  game. You go to the back of the queue the moment the match is rated. */
function RequeueToggle({ matchId, on, refresh }: { matchId: number; on: boolean; refresh: () => void }) {
  const [error, setError] = useState<string | null>(null);
  const flip = async (next: boolean) => {
    setError(null);
    try {
      await api.setRequeue(matchId, next);
      refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };
  return (
    <div class="requeue">
      <label class="side-toggle">
        <input type="checkbox" checked={on} onChange={(e) => void flip((e.target as HTMLInputElement).checked)} />
        Queue again when this match ends
      </label>
      <p class="muted requeue__hint">Or type <code>!rq</code> in game chat (<code>!rq off</code> to cancel).</p>
      {error && <p class="error">{error}</p>}
    </div>
  );
}

/** Eight fixed slots rather than a list that grows. A half-full queue should
 *  look like a half-full queue: the empty slots are the information. Filled
 *  ones now name who is in them, which is what a friend group actually wants
 *  to know before deciding to join. */
function Slots({ players, duos = [], me = null, onInvite }: {
  players: NamedPlayer[]; duos?: [string, string][]; me?: string | null; onInvite?: (steamid: string) => void;
}) {
  // Each queued pair's number, by its order in the queue: with two duos
  // queued, the shared label says who is with whom.
  const pairNo = new Map(duos.flatMap((pair, i) => pair.map((id) => [id, i + 1] as const)));
  return (
    <div class="slots">
      {/* More than eight only while a duo holds the pop (src/queue.ts); every
          queued player still gets a slot. */}
      {Array.from({ length: Math.max(QUEUE_SIZE, players.length) }, (_, i) => {
        const p = players[i];
        const pair = p ? pairNo.get(p.steamid) : undefined;
        return (
          <div key={i} class={`slot ${p ? 'slot--filled' : ''} ${pair ? 'slot--duo' : ''}`} title={p?.name}>
            {p && (
              <>
                {p.avatar
                  ? <img class="slot__avatar" src={p.avatar} alt="" />
                  : <span class="slot__avatar slot__avatar--none" aria-hidden="true" />}
                <span class="slot__name">{p.name}</span>
                {pair && <span class="slot__pair">Duo {pair}</span>}
                {onInvite && p.steamid !== me && !pair && (
                  <button type="button" class="slot__duo" onClick={() => onInvite(p.steamid)}>Duo</button>
                )}
              </>
            )}
          </div>
        );
      })}
    </div>
  );
}

/** Why a roster row cannot press Ready yet, short enough to sit on the row. */
const READY_BLOCK_TAG: Record<ReadyBlock, string> = {
  join_voice: 'not in voice',
  link_discord: 'no Discord',
};

/** The viewer's own block, spelled out under the button. */
const READY_BLOCK_NOTICE: Record<ReadyBlock, string> = {
  join_voice: 'Join a voice channel in the Riverside Discord to ready up.',
  link_discord: 'Link your Discord account to ready up.',
};

function ReadyCheck(
  { lobby, me, refresh, readyBlock = null }:
    { lobby: LobbySnapshot; me: string; refresh: () => void; readyBlock?: ReadyBlock | null },
) {
  const left = useSecondsLeft(lobby.deadline);
  const iAmReady = lobby.ready.includes(me);

  return (
    <Panel class="urgent-panel">
      <p class="eyebrow">{unrankedLabel(lobby.mode === 'unranked', 'Match found, ready up')}</p>
      <Countdown deadline={lobby.deadline} left={left} />
      {lobby.healthRun && <HealthRunNotice />}
      <ul class="roster roster--ready">
        {lobby.players.map((p) => {
          const ready = lobby.ready.includes(p.steamid);
          const block = p.readyBlock ?? null;
          return (
            <li key={p.steamid} class={ready ? 'is-ready' : block ? 'is-blocked' : ''}>
              <span>{p.name}</span>
              {!ready && block && <span class="blocked-why">{READY_BLOCK_TAG[block]}</span>}
              <span class="tick" aria-label={ready ? 'ready' : 'not ready'}>{ready ? '✓' : '·'}</span>
            </li>
          );
        })}
      </ul>
      <button
        class="btn btn--block"
        disabled={iAmReady || readyBlock !== null}
        onClick={() => api.ready().catch(() => {}).then(refresh)}
      >
        {iAmReady ? `Ready, waiting for ${lobby.players.length - lobby.ready.length}` : 'Ready'}
      </button>
      {!iAmReady && readyBlock && (
        <p class="ready-notice">
          {READY_BLOCK_NOTICE[readyBlock]}{' '}
          {/* Same escape hatch as the queue block: joining voice normally
              refreshes on its own, but the bot can miss it. */}
          <button class="chip" type="button" onClick={refresh}>Check again</button>
        </p>
      )}
    </Panel>
  );
}

export function MapVote({ lobby, refresh }: { lobby: LobbySnapshot; refresh: () => void }) {
  const left = useSecondsLeft(lobby.deadline);
  const total = Object.values(lobby.votes).reduce((a, b) => a + b, 0);
  const leader = Math.max(0, ...Object.values(lobby.votes));

  return (
    <Panel>
      <p class="eyebrow">{unrankedLabel(lobby.mode === 'unranked', 'Vote for a campaign')}</p>
      <Countdown deadline={lobby.deadline} left={left} />
      {lobby.healthRun && <HealthRunNotice />}
      <CampaignTiles
        onPick={(c) => api.vote(c).catch(() => {}).then(refresh)}
        items={lobby.options.map((c) => {
          const n = lobby.votes[c] ?? 0;
          const leading = n > 0 && n === leader;
          return {
            slug: c,
            name: campaignVoteName(c),
            sub: n === 0 ? 'No votes' : `${n} vote${n === 1 ? '' : 's'}${leading ? ' · leading' : ''}`,
            active: lobby.myVote === c,
            badge: lobby.downloads?.includes(c) ? 'Download' : undefined,
          };
        })}
      />
      {total === 0 && <Empty>No votes yet. A random campaign is picked if nobody votes.</Empty>}
      {(lobby.downloads?.length ?? 0) > 0 && (
        <p class="muted">
          Download marks a campaign whose maps you may not have yet. You can still vote for it; <a href="/custom-campaigns">get the maps</a> before
          the match starts or you cannot join the server.
        </p>
      )}
    </Panel>
  );
}

/** "You can queue again in 12:04", ticking, then a refresh when it runs out so
 *  the join button comes back without a reload. */
function TimeoutNotice({ until, kind, onDone }: { until: number; kind?: QueueTimeout['kind']; onDone: () => void }) {
  const left = useSecondsLeft(until);
  useEffect(() => {
    if (left === 0) onDone();
  }, [left === 0]);
  const h = Math.floor(left / 3600);
  const clock = h > 0 ? `${h}h ${String(Math.floor((left % 3600) / 60)).padStart(2, '0')}m` : fmtClock(left);
  return (
    <p class="queue-timeout">
      Queue timeout for {timeoutCause(kind)}. You can queue again in {clock}.
    </p>
  );
}
