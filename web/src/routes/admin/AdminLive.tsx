import { useEffect, useRef, useState } from 'preact/hooks';
import { adminApi, type LiveBoard, type HealthRunRealMode, type LiveBoardHealthRun, type NextHealthRun, type LiveBoardMatch, type LiveBoardPlayer } from '../../api';
import { RealModeSetting } from './balance/AltScoring';
import { useFetch } from '../../hooks/useFetch';
import { useHubEvent } from '../../hooks/useHubEvent';
import { useElapsedSince } from '../../hooks/useElapsedSince';
import { campaignName, fmtClock, mapName } from '../../format';
import { Empty, Panel } from '../../components/bits';
import { SpectatePanel } from '../../components/SpectatePanel';
import { useAction, type Run } from './useAction';
import { ActivityPanel } from '../../components/ActivityPanel';
import { AdminQueuePanel, AdminServersPanel, OpenMatchesPanel, RecentResultsPanel, abortMatchAsked } from './MatchPanels';
import { BookingsPanel } from './BookingsPanel';
import { SaferoomPanel } from './SaferoomPanel';
import { PracticeLeasesPanel } from './PracticeLeasesPanel';
import { TestRealmPanel } from './TestRealmPanel';
import { ChatDrawer } from './ChatDrawer';
import { fileUrl } from './adminRoutes';
import { BOOKING_REASON, chatFromUrl, liveStateLabel, OLD_PLUGIN_REASON, SELF_STARTED_REASON, countdown, countUp, funnelText, isLow, liveFromUrl, reasonText } from '../../liveBoard';

/** A safety net under the websocket, not the mechanism: a nudge lost while
 *  the socket was reconnecting must not leave a countdown wrong for long. */
const FALLBACK_POLL_MS = 15_000;
const ADD_SECONDS = 300;

/**
 * The admin landing page: every ongoing match, who is missing from it, and
 * the clock that is about to end it.
 *
 * Built for one moment. A player has dropped, the abandon timer is running,
 * and an admin has seconds to stop it (the owner lost a ranked match to
 * exactly that, 2026-09-21). So Hold is one click with no dialog, it sits on
 * the row with the red countdown, and the only thing that asks first is the
 * one that cannot be taken back.
 *
 * The page does no clock arithmetic against the server's time. The payload
 * gives every figure in seconds as of its own `now`; this counts on from the
 * moment the payload arrived, with one ticker for the whole board.
 */
export function AdminLive({ isAdmin }: { isAdmin: boolean }) {
  const [nudge, setNudge] = useState(0);
  useHubEvent(['refresh'], () => setNudge((n) => n + 1));
  useEffect(() => {
    const t = setInterval(() => setNudge((n) => n + 1), FALLBACK_POLL_MS);
    return () => clearInterval(t);
  }, []);

  const live = useFetch((s) => adminApi.live(s), [nudge]);
  const overview = useFetch((s) => adminApi.overview(s), [nudge]);
  // Admin only, a request of its own: the overview is staff, and a
  // moderator's page never asks for these.
  const passwords = useFetch((s) => (isAdmin ? adminApi.serverPasswords(s) : Promise.resolve(null)), [nudge, isAdmin]);
  const passwordMap = passwords.data ? new Map(passwords.data.servers.map((p) => [p.id, p.idlePassword])) : null;

  // The last board that loaded, with when it arrived. A failed re-fetch keeps
  // the old one up rather than blanking the screen mid-emergency, and the
  // arrival time is what every countdown on the page is measured from.
  const [board, setBoard] = useState<{ data: LiveBoard; at: number } | null>(null);
  useEffect(() => {
    if (live.data) setBoard({ data: live.data, at: Date.now() });
  }, [live.data]);
  const elapsedS = useElapsedSince(board?.at ?? null);

  const panels = useAction(() => overview.reload());
  const target = useRef(liveFromUrl()).current;

  const [chat, setChat] = useState<number | null>(() => chatFromUrl());
  const [abortNotice, setAbortNotice] = useState<string | null>(null);
  const openChat = (id: number | null) => {
    setChat(id);
    // Keep the URL shareable and the back button sane: replace, not push.
    const q = new URLSearchParams(location.search);
    if (id === null) q.delete('chat'); else q.set('chat', String(id));
    const qs = q.toString();
    history.replaceState(null, '', `${location.pathname}${qs ? `?${qs}` : ''}`);
  };

  // Two requests, two independent halves of the page. They used to share one
  // gate, so a failing board took Abort and every panel below it down with it
  // even though their own request had answered.
  return (
    <div class="stack">
      {board ? (
        <>
          {live.error && <p class="error">Could not refresh the board. Showing the last one that loaded.</p>}
          {abortNotice && <p class="muted">{abortNotice}</p>}
          {board.data.matches.length === 0 ? (
            <Panel><Empty>No match is running.</Empty></Panel>
          ) : board.data.matches.map((m) => (
            <MatchCard key={m.id} match={m} elapsedS={elapsedS} holdMaxMinutes={board.data.holdMaxMinutes}
              lowAlertSeconds={board.data.lowAlertSeconds} reload={live.reload} isTarget={m.id === target} onChat={openChat}
              onAbortNotice={setAbortNotice} healthRunMode={board.data.healthRunMode ?? 'off'} />
          ))}
        </>
      ) : live.error ? (
        <Panel><p class="error">Could not load the board. Everything below it still works.</p></Panel>
      ) : (
        <Panel><p class="muted">Loading...</p></Panel>
      )}

      {/* Staff run health-run scoring (owner 2026-12-03), and a moderator
          has no Balance desk, so the setting is here as well. */}
      <Panel>
        <h3>Health-run scoring</h3>
        <RealModeSetting mode={board?.data.healthRunMode ?? null} onChange={() => { live.reload(); overview.reload(); }} />
        {overview.data?.healthRunNext && (
          <NextHealthRunToggle next={overview.data.healthRunNext} busy={panels.busy}
            onToggle={(on) => void panels.run(() => adminApi.setHealthRunNext(on))} />
        )}
      </Panel>

      {/* Staff run Saferoom Nights (admins and mods); it polls on its own. */}
      <SaferoomPanel nudge={nudge} />
      <BookingsPanel nudge={nudge} />
      <PracticeLeasesPanel nudge={nudge} onChat={openChat} />

      {panels.error && <p class="error">{panels.error}</p>}
      {overview.error && <p class="error">Could not load the servers, queue and recent results.</p>}
      {overview.data && (
        <>
          {/* The same overview the panels below are built from, so the table
              and the cards above it can never disagree about a match. */}
          <OpenMatchesPanel open={overview.data.open} busy={panels.busy} run={panels.run} />
          <div class="admin-split adm-live-split">
            <AdminServersPanel servers={overview.data.servers} busy={panels.busy} run={panels.run}
              health={overview.data.captureHealth} canManage={isAdmin} onChat={openChat}
              passwords={isAdmin ? passwordMap : null} onPasswordsChanged={passwords.reload} />
            <AdminQueuePanel queue={overview.data.queue} lobbies={overview.data.lobbies} busy={panels.busy} run={panels.run} />
          </div>
          {/* The Unranked queue's own list; absent from an older server. */}
          {overview.data.unrankedQueue && (
            <AdminQueuePanel mode="unranked" queue={overview.data.unrankedQueue} busy={panels.busy} run={panels.run} />
          )}
          <RecentResultsPanel data={overview.data} busy={panels.busy} run={panels.run} isAdmin={isAdmin} />
        </>
      )}
      {/* Its own request, admin only: a moderator never asks for it. */}
      {isAdmin && <TestRealmPanel nudge={nudge} />}
      {isAdmin && <ActivityPanel />}

      {chat !== null && <ChatDrawer serverId={chat} onPick={openChat} onClose={() => openChat(null)} />}
    </div>
  );
}

function MatchCard({ match: m, elapsedS, holdMaxMinutes, lowAlertSeconds, reload, isTarget, onChat, onAbortNotice, healthRunMode }: {
  match: LiveBoardMatch; elapsedS: number; holdMaxMinutes: number; lowAlertSeconds: number;
  /** The health-run scoring setting, for the pick control. */
  healthRunMode: HealthRunRealMode;
  reload: () => void; isTarget: boolean; onChat: (id: number) => void;
  /** The abort route's own message (a booking game's says the booking
   *  carries on). Held by the page, not the card: the aborted match leaves
   *  the board on the reload that follows, and its card with it. */
  onAbortNotice: (message: string | null) => void;
}) {
  // The error is per card, so a failure shows on the match it happened to.
  // Busy is per PLAYER: an rcon call can take the whole rcon timeout against
  // a slow box, and for that window the one thing that must stay pressable is
  // Hold for the other player whose clock is still running.
  const { busy: cardBusy, error, run } = useAction(reload);
  const [busyId, setBusyId] = useState<string | null>(null);
  const runFor = (steamid: string): Run => async (fn, ask) => {
    setBusyId(steamid);
    try {
      await run(fn, ask);
    } finally {
      setBusyId(null);
    }
  };
  const el = useRef<HTMLElement>(null);
  useEffect(() => {
    if (isTarget) el.current?.scrollIntoView?.({ block: 'start' });
  }, [isTarget]);
  // Why the clock controls are off, or null when they are live. Both reasons
  // are facts about the server, not about this admin, so they are said on the
  // card rather than discovered by pressing a button and reading a PUGERR.
  const blocked = m.leaveControl === 'old_plugin' ? OLD_PLUGIN_REASON
    : m.bookingId != null ? BOOKING_REASON
    : !m.leaveTracking ? SELF_STARTED_REASON
    : null;

  return (
    <section class={`panel live-card${isTarget ? ' is-target' : ''}`} ref={el}>
      <header class="live-card__line">
        <h3><a href={`/match/${m.id}`}>#{m.id}</a> {campaignName(m.campaign)}</h3>
        {m.server && <button type="button" class="chip" onClick={() => onChat(m.server!.id)}>Chat</button>}
        <span class="muted">{m.map ? mapName(m.map) : 'map not reported yet'}</span>
        {m.look && <LookTag look={m.look} />}
        <span class={`admin-status admin-status--${m.state === 'live' ? 'idle' : 'reserved'}`}>
          {liveStateLabel(m.state, m.phase)}
        </span>
        <span class="mono">{m.teamAScore} - {m.teamBScore}</span>
        <span class="muted">{m.server ? m.server.name : 'no server'}</span>
        <span class="muted mono" title="Since it went live, or since the pop while it has not">{fmtClock(countUp(m.elapsedS, elapsedS))}</span>
        {m.spectate && <SpectatePanel spectate={m.spectate} />}
        {/* On the card, not only in the Open matches table below: a match
            waiting for a server, or stuck with no connect line, is exactly
            the one someone is looking at up here. */}
        <button type="button" class="chip" disabled={cardBusy}
          onClick={() => {
            onAbortNotice(null);
            abortMatchAsked(run, m.id, [...m.teamA, ...m.teamB], m.bookingId, (msg) => onAbortNotice(`#${m.id}: ${msg}`), m.saferoomGameId);
          }}>Abort</button>
      </header>

      {m.noShow?.applies && (
        <p class="live-card__noshow">
          <span>
            {m.noShow.deadlineS === null
              ? <span class="muted">Enough players are in; the no-show rule will not end this match.</span>
              : <>No-show deadline in <span class="mono">{fmtClock(countdown(m.noShow.deadlineS, true, elapsedS) ?? 0)}</span></>}
            {m.noShow.extraMinutes > 0 && <span class="muted"> ({m.noShow.extraMinutes} minutes added)</span>}
          </span>
          {/* For the whole match, not one player: everyone still missing gets
              the same five minutes, and so does nobody else's clock. */}
          <button class="chip" type="button" disabled={cardBusy || !m.noShow.canExtend} title={m.noShow.why ?? 'Five more minutes for everyone who has not connected yet'}
            onClick={() => run(() => adminApi.noShowExtend(m.id))}>+5 min</button>
        </p>
      )}

      <p class="live-card__clocks">
        {m.clocks.length === 0 ? <span class="muted">No clocks running.</span> : m.clocks.map((c) => {
          const left = countdown(c.remainingS, !c.held, elapsedS) ?? 0;
          return (
            <span key={c.steamid} class={`live-clock${c.held ? ' is-held' : isLow(left, lowAlertSeconds) ? ' is-low' : ''}`}>
              {c.name} <span class="mono">{fmtClock(left)}</span> {c.held ? 'on hold' : 'to reconnect'}
            </span>
          );
        })}
      </p>

      {m.healthRun && <HealthRunPick hr={m.healthRun} mode={healthRunMode} busy={cardBusy}
        onToggle={(picked) => run(() => adminApi.setHealthRunPick(m.id, picked))} />}

      {blocked && <p class="error">{blocked}</p>}
      {error && <p class="error">{error}</p>}

      <div class="live-card__teams">
        {([['Team A', m.teamA], ['Team B', m.teamB]] as const).map(([label, team]) => (
          <div key={label}>
            <h4>{label}</h4>
            <ul class="live-roster">
              {team.map((p) => (
                <PlayerRow key={p.steamid} match={m} player={p} elapsedS={elapsedS}
                  holdMaxMinutes={holdMaxMinutes} lowAlertSeconds={lowAlertSeconds}
                  busy={busyId === p.steamid} run={runFor(p.steamid)} blocked={blocked} />
              ))}
            </ul>
          </div>
        ))}
      </div>
    </section>
  );
}

/** The one-shot "Next PUG is health-run": the next queue-PUG pop to form
 *  takes it (src/healthRunPicks.ts), and gets it back to the toggle if it
 *  ends without a match. */
export function NextHealthRunToggle({ next, busy, onToggle }: {
  next: NextHealthRun; busy: boolean; onToggle: (on: boolean) => void;
}) {
  return (
    <p class="live-card__noshow" data-testid="hr-next">
      <span>
        {next.on
          ? <><strong>Next PUG is health-run</strong><span class="muted"> (set{next.byName ? ` by ${next.byName}` : ''}; the next pop to form takes it)</span></>
          : <span class="muted">Next PUG is health-run: not set{next.why ? ` · ${next.why}` : ''}</span>}
      </span>
      <button class="chip" type="button" disabled={busy || !next.canChange} title={next.why ?? undefined} onClick={() => onToggle(!next.on)}>
        {next.on ? 'Clear' : 'Next PUG is health-run'}
      </button>
    </p>
  );
}

/** One match's health-run scoring: what it will be scored with, and the
 *  staff pick while it can still change (until the orchestrator sends the
 *  mode to the server, just before setup). Nothing for a match that is not a
 *  queue PUG and is not health-run: it can never be picked. */
export function HealthRunPick({ hr, mode, busy, onToggle }: {
  hr: LiveBoardHealthRun; mode: HealthRunRealMode; busy: boolean; onToggle: (picked: boolean) => void;
}) {
  // Quiet on the board unless there is something to say or do: a stock match
  // already sent to its server, or any match while the setting is off and
  // nothing was picked, shows nothing (the setting panel below says Off).
  if (hr.rule !== 'hr2' && !hr.picked && (!hr.eligible || hr.locked || mode === 'off')) return null;
  return (
    <p class="live-card__noshow" data-testid="hr-pick">
      <span>
        {hr.rule === 'hr2' ? <strong>Health-run scoring</strong> : <span>Stock scoring</span>}
        {hr.picked && <span class="muted"> (picked{hr.byName ? ` by ${hr.byName}` : ''})</span>}
        {hr.locked && <span class="muted"> · locked, sent to the server</span>}
        {!hr.locked && hr.why && <span class="muted"> · {hr.why}</span>}
      </span>
      {!hr.locked && (
        <button class="chip" type="button" disabled={busy || !hr.canChange} title={hr.why ?? undefined}
          onClick={() => onToggle(!hr.picked)}>
          {hr.picked ? 'Unpick health-run' : 'Pick for health-run'}
        </button>
      )}
    </p>
  );
}

/** The night mode look on the server, layers on hover. "default" is the
 *  plugin leaving the map stock. */
function LookTag({ look }: { look: NonNullable<LiveBoardMatch['look']> }) {
  const l = look.layers;
  const tip = (l ? `time ${l.time}, weather ${l.weather}, moon ${l.moon}, event ${l.event}, power ${l.power}. ` : '')
    + `Preset ${look.preset}, rolled ${new Date(look.at).toLocaleTimeString()}`;
  return <span class="live-card__look" title={tip}>{look.title === 'default' ? 'Stock look' : look.title}</span>;
}

function PlayerRow({ match: m, player: p, elapsedS, holdMaxMinutes, lowAlertSeconds, busy, run, blocked }: {
  match: LiveBoardMatch; player: LiveBoardPlayer; elapsedS: number; holdMaxMinutes: number;
  lowAlertSeconds: number; busy: boolean; run: Run; blocked: string | null;
}) {
  const s = p.status;
  const off = busy || blocked !== null;
  const why = blocked ?? undefined;
  const add = (
    <button class="chip" type="button" disabled={off} title={why ?? 'Five more minutes of reconnect time'}
      onClick={() => run(() => adminApi.leaveClock(m.id, p.steamid, 'add', ADD_SECONDS))}>+5 min</button>
  );

  return (
    <li class={`live-row live-row--${s.kind}`}>
      <span class="live-row__who">
        <a class="live-row__name" href={fileUrl(p.steamid)} title="Player File">{p.name}</a>
        <a class="live-row__profile muted" href={`/player/${p.steamid}`}>public profile</a>
      </span>

      <span class="live-row__status">
        {s.kind === 'connected' && (
          <>On the server{s.remainingS !== null && <span class="muted">, {fmtClock(s.remainingS)} of reconnect time left</span>}</>
        )}
        {s.kind === 'never_connected' && (
          <>
            Never connected, {fmtClock(countUp(s.sincePopS, elapsedS))} since the pop
            {s.deadlineS != null && (
              <span class="muted">, {fmtClock(countdown(s.deadlineS, true, elapsedS) ?? 0)} to the no-show deadline</span>
            )}
          </>
        )}
        {s.kind === 'dropped' && (() => {
          const left = countdown(s.remainingS, !s.held, elapsedS);
          const holdLeft = countdown(s.holdLeftS, s.held, elapsedS);
          return (
            <>
              Dropped {fmtClock(countUp(s.sinceS, elapsedS))} ago
              {left !== null && (
                <span class={`live-row__left mono${s.held ? ' is-held' : isLow(left, lowAlertSeconds) ? ' is-low' : ''}`}> {fmtClock(left)} left</span>
              )}
              {s.held && (
                <span class="admin-tag"> on hold{holdLeft !== null ? `, releases itself in ${fmtClock(holdLeft)}` : ''}</span>
              )}
            </>
          );
        })()}
        {p.reason && <span class="live-row__reason muted">{reasonText(p.reason)}</span>}
        {funnelText(p.funnel, m.phase) && <span class="live-row__reason live-row__funnel muted">{funnelText(p.funnel, m.phase)}</span>}
      </span>

      <span class="live-row__actions">
        {s.kind === 'dropped' && (
          <>
            {s.held ? (
              <button class="btn" type="button" disabled={off} title={why}
                onClick={() => run(() => adminApi.leaveClock(m.id, p.steamid, 'release'))}>Release</button>
            ) : (
              // No dialog, on purpose. This is the button that has to beat a
              // countdown, and it is undone by the one next to it.
              <button class="btn" type="button" disabled={off}
                title={why ?? `Stops this clock until you release it, for up to ${holdMaxMinutes} minutes`}
                onClick={() => run(() => adminApi.leaveClock(m.id, p.steamid, 'hold'))}>Hold</button>
            )}
            {add}
            <button class="chip" type="button" disabled={off} title={why}
              onClick={() => run(() => adminApi.leaveClock(m.id, p.steamid, 'end'), {
                title: `End ${p.name}'s reconnect time now?`,
                body: `Match #${m.id} ends as an abandon within a second. Nobody's rating changes and ${p.name} is banned `
                  + 'on the usual ladder. This cannot be taken back from here.',
                confirmLabel: 'End now',
                danger: true,
              })}>End now</button>
          </>
        )}
        {/* Someone who is back but has already spent allowance: the player
            whose connection keeps dropping, given time before the next one. */}
        {s.kind === 'connected' && s.remainingS !== null && add}
      </span>

      {/* Reserved: "Bring in a sub". The owner has not designed substitutes
          yet (spec, decision 4: leave room, build nothing). The empty cell
          holds the row's last column so adding the button later moves
          nothing. Do not put anything in here until that design exists. */}
      <span class="live-row__sub" aria-hidden="true" />
    </li>
  );
}
