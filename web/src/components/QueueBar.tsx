import { useEffect, useRef, useState } from 'preact/hooks';
import type { StateSnapshot } from '../api';
import { QUEUE_SIZE } from '../queueSize';
import { campaignName, fmtClock, secondsLeft } from '../format';
import { useSecondsLeft } from './Countdown';
import { playPopSound } from '../popSound';
import { fallbackTitleForPath, onPageTitlesChange, staticTitleForPath } from '../pageTitle';

const URGENT_AT = 10;

export interface QueueBarStatus {
  kind: 'queue' | 'ready_check' | 'map_vote' | 'match';
  text: string;
  /** Drives the red nav border and the tab title. Reserved for states where
   *  looking at another page can actually cost you the game. */
  urgent: boolean;
  /** Epoch ms, for the states that run on a clock. */
  deadline: number | null;
  /** Tab title prefix while a clock is running, null when there is none. */
  title: string | null;
}

/**
 * What the bar should say, as a pure function of the viewer's state.
 *
 * Split out from the component so the precedence rules are testable without a
 * DOM. The order below deliberately mirrors `Live` in routes/Play.tsx: match,
 * then ready check, then map vote, then queue. Two different answers to "what
 * is happening to me right now" on the same screen would be worse than either.
 */
export function queueBarStatus(state: StateSnapshot | null): QueueBarStatus | null {
  if (!state) return null;
  const { queue, lobby, match } = state;
  // An Unranked pop or match says so first, as the Play page does; the tab
  // title keeps the plain clock label.
  const label = (unranked: boolean, text: string) => (unranked ? `Unranked · ${text}` : text);

  if (match) {
    const unranked = match.unranked === true;
    if (match.waitingForServer) {
      // Deliberately not urgent. With one server this can last an entire
      // other match, and a bar that shouts for twenty minutes is a bar people
      // learn to ignore by the time it matters.
      return {
        kind: 'match', text: label(unranked, `Waiting for a server · ${campaignName(match.campaign)}`),
        urgent: false, deadline: null, title: null,
      };
    }
    if (match.state === 'live') {
      return {
        kind: 'match', text: label(unranked, `Match live · ${campaignName(match.campaign)}`),
        urgent: true, deadline: null, title: null,
      };
    }
    return {
      kind: 'match', text: label(unranked, `Setting up · ${campaignName(match.campaign)}`),
      urgent: false, deadline: null, title: null,
    };
  }

  if (lobby && lobby.phase === 'ready_check') {
    return {
      kind: 'ready_check', text: label(lobby.mode === 'unranked', 'Ready check'), urgent: true,
      deadline: lobby.deadline, title: 'Ready check',
    };
  }
  if (lobby && lobby.phase === 'map_vote') {
    // Not urgent: missing the vote costs you a preference, not the match.
    return {
      kind: 'map_vote', text: label(lobby.mode === 'unranked', 'Campaign vote'), urgent: false,
      deadline: lobby.deadline, title: 'Campaign vote',
    };
  }

  // Only when the viewer is actually in it. This is a personal status line,
  // not a site-wide ticker: showing a queue someone has not joined would make
  // every page nag about a game they are not playing.
  // The Unranked queue counts the same way, said after ranked when the
  // viewer is in both. A ranked-only viewer reads exactly what they always did.
  const unranked = state.unrankedQueue?.joined ? state.unrankedQueue : null;
  if (queue.joined) {
    return {
      kind: 'queue',
      text: `In queue ${queue.count}/${QUEUE_SIZE}${unranked ? ` · unranked ${unranked.count}/${QUEUE_SIZE}` : ''}`,
      urgent: false, deadline: null, title: null,
    };
  }
  if (unranked) {
    return {
      kind: 'queue', text: `In unranked queue ${unranked.count}/${QUEUE_SIZE}`,
      urgent: false, deadline: null, title: null,
    };
  }
  return null;
}

/**
 * A persistent status line for the viewer's own queue, lobby or match.
 *
 * Mounted in the app shell rather than in a route, which is the entire point:
 * before this, `useCountdownChrome` was only ever called from inside
 * routes/Play.tsx, so navigating to the leaderboard unmounted it and its
 * cleanup stripped `data-urgent` from the body. The red nav border its own
 * comment describes as "visible from the leaderboard page" was therefore
 * dead on exactly the pages it existed to serve. Being always mounted is what
 * fixes that, and it is why this component owns the body flag and the tab
 * title outright instead of sharing them with the route.
 *
 * Hidden on the play page, never unmounted there: that page already renders
 * all of this at full size, so a duplicate bar is noise, but the chrome still
 * needs a single owner everywhere.
 */
export function QueueBar({ state, path }: { state: StateSnapshot | null; path: string }) {
  const status = queueBarStatus(state);
  const deadline = status?.deadline ?? null;
  // Hooks cannot be conditional, so the clock always runs; with no deadline it
  // is handed a resolved one and simply reads zero.
  const left = useSecondsLeft(deadline ?? 0);
  const urgent = (status?.urgent ?? false) && (deadline === null || left <= URGENT_AT);
  const title = status?.title ?? null;

  // Chime once per ready check, keyed on its deadline so a re-render or a
  // refreshed snapshot of the same lobby does not replay it. Lives here because
  // this component is mounted on every page, so the pop is heard from any tab.
  const readyDeadline = status?.kind === 'ready_check' ? deadline : null;
  useEffect(() => {
    if (readyDeadline !== null) playPopSound();
  }, [readyDeadline]);

  useEffect(() => {
    if (!urgent) return;
    document.body.setAttribute('data-urgent', 'true');
    return () => document.body.removeAttribute('data-urgent');
  }, [urgent]);

  const initialPath = useRef(path);
  const baseTitle = useRef(staticTitleForPath(path) ?? (document.title || 'Riverside'));
  // A title can change without a route change (/scoring once it learns the
  // site setting): look again when pageTitle.ts says so.
  const [titlesVersion, setTitlesVersion] = useState(0);
  useEffect(() => onPageTitlesChange(() => setTitlesVersion((v) => v + 1)), []);

  useEffect(() => {
    const exact = staticTitleForPath(path);
    if (exact !== null) {
      baseTitle.current = exact;
    } else if (path !== initialPath.current) {
      baseTitle.current = fallbackTitleForPath(path);
    }
    if (title === null) document.title = baseTitle.current;
  }, [path, title, titlesVersion]);

  useEffect(() => {
    if (title === null) return;
    document.title = `(${fmtClock(secondsLeft(deadline ?? 0))}) ${title}`;
    return () => { document.title = baseTitle.current; };
  }, [title, left, deadline]);

  if (!status || path === '/') return null;

  return (
    <a
      class={`queuebar queuebar--${status.kind}${urgent ? ' is-urgent' : ''}`}
      href="/"
      aria-live={status.urgent ? 'assertive' : 'polite'}
    >
      <span class="queuebar__dot" aria-hidden="true" />
      <span class="queuebar__text">{status.text}</span>
      {deadline !== null && <span class="queuebar__clock">{fmtClock(left)}</span>}
      <span class="queuebar__cta">Open</span>
    </a>
  );
}
