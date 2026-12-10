import { useState } from 'preact/hooks';
import { adminApi, type AdminOverview, type LobbyHealthRun, type CaptureHealth, type Forecast, type LogAuthMode, type ServerLogAuth } from '../../api';
import { campaignName, campaignTint, fmtAgo } from '../../format';
import { Empty, Panel } from '../../components/bits';
import { fmtTime, useAction, type Run } from './useAction';
import { formatTime } from '../../replay/ReplayControls';
import { SlowToReadyTable } from './SlowToReady';
import type { ConfirmChoice } from '../../components/Confirm';
import type { AbandonRecord, MatchPause, MatchReadyup, QueueMode } from '../../api';
import { RestoreRating, abandonOutcome, restoredText } from './RestoreRating';
import { IdlePasswordCell } from './IdlePasswordCell';

/**
 * The panels of the Live desk: open matches, the servers, the queue and the
 * recent results. They lived inline in the old Matches screen until the live
 * board needed the same ones underneath it, and two copies of the void form
 * is how one of them stops working unnoticed.
 */

/**
 * Team SR gap and the paper odds, in one table cell.
 *
 * For a live match this is built from current ratings, which while a match is
 * in flight ARE the pre-match ratings. For a completed one it is read from the
 * ratings as they stood before it, so it is a forecast rather than hindsight.
 */
export function Odds({ f, winner }: { f: Forecast | null; winner?: string | null }) {
  if (!f) return <span class="muted">n/a</span>;
  const favoured = f.srGap === 0 ? null : f.srGap > 0 ? 'A' : 'B';
  const decided = favoured !== null && winner != null && winner !== 'draw';
  const upset = decided && winner!.toUpperCase() !== favoured;
  // The counterpart tag. Without it a row with no tag is ambiguous between
  // "the favourite won" and "we have no result to compare against", and a run
  // of expecteds is as much of a balance signal as a run of upsets.
  const expected = decided && !upset;
  return (
    <>
      <span>{Math.round(Math.max(f.winProbA, f.winProbB) * 100)}%</span>{' '}
      <span class="muted">
        {favoured === null ? 'even' : `${Math.abs(f.srGap)} SR to ${favoured}`}
      </span>
      {upset && <span class="admin-tag"> upset</span>}
      {expected && <span class="muted"> expected</span>}
    </>
  );
}

/** The anti-cheat capture pipeline in one line. Rendered even when every
 *  number is zero: an empty queue on People cannot otherwise tell "nobody
 *  flagged" apart from "silently broken". */
export function CaptureHealthLine({ health }: { health: CaptureHealth }) {
  return (
    <p class="muted">
      Anti-cheat capture:{' '}
      {health.bursts === 0
        ? 'no input bursts captured yet. Bursts are only recorded during a live match.'
        : `${health.bursts.toLocaleString()} input bursts across ${health.matchesWithBursts} match${health.matchesWithBursts === 1 ? '' : 'es'}, most recent ${fmtTime(health.lastBurstAt)}.`}
      {' '}
      {health.detections === 0 && health.lilacFlags === 0
        ? 'Nothing flagged.'
        : `${health.detections} input detection${health.detections === 1 ? '' : 's'}, ${health.lilacFlags} Little Anti-Cheat flag${health.lilacFlags === 1 ? '' : 's'}.`}
      {health.caps > 0 && ` Capture was truncated ${health.caps} time${health.caps === 1 ? '' : 's'} by the per-round budget; each file says where.`}
    </p>
  );
}

export function AdminServersPanel({ servers, busy, run, health, canManage = true, onChat = () => {}, passwords = null, onPasswordsChanged = () => {} }: {
  servers: AdminOverview['servers']; busy: boolean; run: Run; health?: CaptureHealth;
  /** Each server's standing join password by id, from the admin-only
   *  request (src/serverPasswords.ts). Null for a moderator, or before it
   *  loads: the column is then not drawn at all. */
  passwords?: Map<number, string | null> | null;
  onPasswordsChanged?: () => void;
  /** Server controls (pool, restart, SourceTV, log signing, idle, admin sync)
   *  stay admin only (owner ruling 2026-09-28); a moderator sees the same
   *  rows, read only, plus everything else on the Live desk. */
  canManage?: boolean;
  /** Opens the chat drawer on this server. Not a server control, so it shows
   *  for a moderator and an admin alike. */
  onChat?: (id: number) => void;
}) {
  const showPw = canManage && passwords !== null;
  return (
    <Panel class="panel--table">
      <h3>Servers</h3>
      {servers.length === 0 ? <Empty>No servers.</Empty> : (
        <div class="table-wrap">
        <table class="admin-table admin-table--servers">
          <thead><tr><th title="Free servers are claimed top first">Pick order</th><th>Server</th><th>Status</th><th>In pool</th><th>Restart after match</th>{showPw && <th title="The sv_password the box sits on when nothing else has set one">Join password</th>}<th>SourceTV</th><th>Log signing</th><th /></tr></thead>
          <tbody>
            {servers.map((s, i) => (
              <tr key={s.id} class={s.enabled === 1 ? undefined : 'is-dim'}>
                {/* Rows arrive in pick order: the order free servers are
                    claimed in, top first (src/serverPool.ts PICK_ORDER_SQL). */}
                <td class="num">
                  {i + 1}
                  {canManage && (
                    <>
                      {' '}<button type="button" class="chip" aria-label={`Move ${s.name} up`} disabled={busy || i === 0}
                        onClick={() => run(() => adminApi.serverMove(s.id, 'up'))}>↑</button>
                      <button type="button" class="chip" aria-label={`Move ${s.name} down`} disabled={busy || i === servers.length - 1}
                        onClick={() => run(() => adminApi.serverMove(s.id, 'down'))}>↓</button>
                    </>
                  )}
                </td>
                <td>{s.name} <span class="muted mono">{s.host}:{s.port}</span>{' '}<button type="button" class="chip" onClick={() => onChat(s.id)}>Chat</button></td>
                <td>
                  {/* A leased box is 'idle' in status only (a lease is a
                      row, not a status), so the lease speaks for it here. */}
                  {s.practice ? (
                    <>
                      <span class="admin-status admin-status--reserved">
                        {s.practice.ending ? 'practice, closing' : `practice (${s.practice.kind})`}
                      </span>{' '}
                      {/* A park is ownerless: who started it is a fact, not
                          a link to someone's server. */}
                      {s.practice.kind === 'park'
                        ? <span class="muted">started by {s.practice.ownerName}</span>
                        : <a class="muted" href={`/practice/${s.practice.leaseId}`}>{s.practice.ownerName}</a>}
                    </>
                  ) : s.booking ? (
                    <>
                      {/* Booked boxes stay 'idle' between games (the booking
                          is a hold, not a status), so the booking speaks for
                          an idle one; a live game keeps its own status. */}
                      {s.status === 'idle'
                        ? <span class="admin-status admin-status--reserved">booked ({s.booking.purpose})</span>
                        : <span class={`admin-status admin-status--${s.status}`}>{s.status}</span>}{' '}
                      <a class="muted" href={`/booking/${s.booking.id}`}>{s.booking.title}</a>
                    </>
                  ) : <span class={`admin-status admin-status--${s.status}`}>{s.status}</span>}
                </td>
                {/* Eligibility, not lifecycle. A disabled box keeps whatever
                    status it has and simply stops being claimed, so a match
                    already on it plays out untouched. */}
                <td>
                  {!canManage ? (
                    <span class="admin-status admin-status--offline">
                      {s.enabled === 1 ? 'in pool' : 'out of pool'}
                    </span>
                  ) : s.enabled === 1 ? (
                    <button class="chip" disabled={busy}
                      onClick={() => run(
                        () => adminApi.serverEnabled(s.id, false),
                        {
                          title: `Take ${s.name} out of the pool?`,
                          body: 'Any match already on it finishes normally. It just will not be picked for the next one.',
                          confirmLabel: 'Take out',
                        },
                      )}>Take out</button>
                  ) : (
                    <>
                      <span class="admin-status admin-status--offline">out of pool</span>
                      <button class="chip" disabled={busy}
                        onClick={() => run(() => adminApi.serverEnabled(s.id, true))}>Put back</button>
                    </>
                  )}
                </td>
                <td>{canManage ? <RestartCell server={s} busy={busy} run={run} /> : <RestartText server={s} />}</td>
                {showPw && (
                  <td><IdlePasswordCell serverId={s.id} name={s.name} value={passwords!.get(s.id) ?? null} onSaved={onPasswordsChanged} /></td>
                )}
                <td>{canManage ? <SourceTvCell server={s} busy={busy} run={run} /> : <SourceTvText server={s} />}</td>
                <td>{canManage ? <LogAuthCell server={s} busy={busy} run={run} /> : <LogAuthText server={s} />}</td>
                <td>{canManage && s.status !== 'idle' && !s.practice && (
                  <button class="chip" disabled={busy}
                    onClick={() => run(() => adminApi.serverIdle(s.id), {
                      title: `Set ${s.name} idle?`,
                      body: 'Only do this when no match is really running on it. An idle server can be claimed by the next queue pop.',
                      confirmLabel: 'Set idle',
                    })}>Set idle</button>
                )}</td>
              </tr>
            ))}
          </tbody>
        </table>
        </div>
      )}
      {health && <CaptureHealthLine health={health} />}
      {canManage && <AdminSyncButton />}
    </Panel>
  );
}

/** One "Leave X out of the queue" box per player, for Cancel pop and Abort.
 *  The dialog writes `checked` back, so the caller reads the ticked ids from
 *  the same array after it resolves (see ConfirmOptions.choices). */
export type LeaveOutChoice = ConfirmChoice & { steamid: string };
export function leaveOutChoices(players: { steamid: string; name: string }[]): LeaveOutChoice[] {
  return players.map((p) => ({ steamid: p.steamid, label: `Leave ${p.name} out of the queue`, checked: false }));
}
export const ticked = (choices: LeaveOutChoice[]): string[] => choices.filter((c) => c.checked).map((c) => c.steamid);

/** One "X abandoned the match" box per player, for Abort: whoever staff tick
 *  takes the abandon rules, as if their reconnect time had run out. */
export function abandonedByChoices(players: { steamid: string; name: string }[]): LeaveOutChoice[] {
  return players.map((p) => ({ steamid: p.steamid, label: `${p.name} abandoned the match (abandon ban and rating loss)`, checked: false }));
}

/** Abort a match, asked the same way from the live card and the Open matches
 *  table. The leave-out boxes are Cancel pop's: eight back at the front of
 *  the queue re-pop at once, so the player staff are about to ban would be
 *  in the next lobby before the ban exists.
 *
 *  A game inside a booked block (`bookingId` not null) is different: its box
 *  stays with the booking rather than going back to the PUG pool, so there is
 *  nobody to put at the front of a queue and no leave-out boxes to offer.
 *  `onMessage`, when given, is handed the abort route's own `message` once it
 *  answers; a booking game's route says in its own words that the booking
 *  carries on, and that is what the caller should show, not a canned line
 *  written here ahead of time.
 *
 *  The "abandoned the match" boxes (not on a booking game, which is never
 *  ended as an abandon) charge whoever left with the abandon rules: their
 *  ban and rating loss, and in a match the !gg rule already decided, the
 *  result stands instead of an abort. The route's message says which.
 *
 *  A Saferoom game's match (`saferoomGameId` not null) is like a booking
 *  game: the box stays with the night, nobody is requeued and no abandon is
 *  ever recorded (the route ignores both lists), so neither box is offered. */
export function abortMatchAsked(
  run: Run, matchId: number, roster: { steamid: string; name: string }[],
  bookingId?: number | null, onMessage?: (message: string) => void, saferoomGameId?: number | null,
): void {
  const booking = bookingId != null;
  const saferoom = !booking && saferoomGameId != null;
  const held = booking || saferoom;
  const leaveOut = leaveOutChoices(roster);
  const abandoned = abandonedByChoices(roster);
  void run(() => adminApi.abortMatch(matchId, held ? [] : ticked(leaveOut), held ? [] : ticked(abandoned)).then((r) => {
    if (r.message) onMessage?.(r.message);
  }), {
    title: `Abort match #${matchId}?`,
    body: booking
      ? 'The game is dropped; the booking keeps its server and carries on. Nothing is rated. '
        + 'The roster and how far it got stay on the match page. Everyone on it is told why.'
      : saferoom
      ? 'The game ends but the Saferoom server stays with the night, so its players can start another. '
        + 'Nothing is rated, nobody goes to the queue and nobody is charged with an abandon. '
        + 'The roster and how far it got stay on the match page.'
      : 'The server is freed and nothing is rated. The roster and how far it got stay on the match page. '
        + 'Everyone on it is told why, and those who may queue go back to the front of the queue, except anyone ticked below. '
        + 'Tick who abandoned it to give them the abandon ban and rating loss; if the match was already decided, '
        + 'the result stands for the leading team instead.',
    confirmLabel: 'Abort match',
    danger: true,
    choices: held ? undefined : [...leaveOut, ...abandoned],
  });
}

/**
 * Every match that is configuring or live, as a table.
 *
 * The live board above it says who is missing and holds the clocks; this
 * says what an admin needs about the match itself, the console line for the
 * real server included. Abort is here and on the live card, with the same
 * dialog (abortMatchAsked).
 */
export function OpenMatchesPanel({ open, busy, run }: { open: AdminOverview['open']; busy: boolean; run: Run }) {
  // The route's own message after an abort, read out once it answers: a
  // booking game's route says in its own words that the booking carries on.
  // An ordinary match's route sends none, so this stays empty for it.
  const [notice, setNotice] = useState<string | null>(null);
  return (
    <Panel class="panel--table">
      <h3>Open matches</h3>
      {notice && <p class="muted">{notice}</p>}
      {open.length === 0 ? <Empty>No match is configuring or live.</Empty> : (
        <div class="table-wrap">
          <table class="admin-table">
            <thead><tr><th>Match</th><th>State</th><th>Server</th><th class="num">Connected</th><th>Odds</th><th>Join</th><th>Live since</th><th /></tr></thead>
            <tbody>
              {open.map((m) => (
                <tr key={m.id}>
                  <td><a href={`/match/${m.id}`}>#{m.id}</a> {campaignName(m.campaign)}</td>
                  <td>{m.state}{m.state === 'configuring' && m.serverId === null ? ' (waiting for a server)' : ''}</td>
                  <td>{m.serverId ?? <span class="muted">none</span>}
                    {m.serverPickNote && <div class="muted">by ping: {m.serverPickNote}</div>}</td>
                  <td class="num">{m.connected}/{m.rostered}</td>
                  <td><Odds f={m.forecast} /></td>
                  {/* The real game server, not SourceTV. An admin watching a
                      match they are not in has no Connect button anywhere,
                      because the match card is the roster's. */}
                  <td>{m.connect
                    ? <code class="mono">{`password ${m.connect.password}; connect ${m.connect.host}:${m.connect.port}`}</code>
                    : <span class="muted">no server yet</span>}</td>
                  <td>{fmtTime(m.wentLiveAt) || <span class="muted">not yet</span>}</td>
                  <td><button class="chip" disabled={busy}
                    onClick={() => {
                      setNotice(null);
                      abortMatchAsked(run, m.id, m.roster ?? [], m.bookingId, setNotice, m.saferoomGameId);
                    }}>Abort</button></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Panel>
  );
}

export function AdminQueuePanel({ queue, lobbies = [], busy, run, mode = 'ranked' }: {
  queue: AdminOverview['queue']; lobbies?: AdminOverview['lobbies']; busy: boolean; run: Run;
  /** Which queue the list is. Unranked's Remove takes a player out of
   *  Unranked only. Every pop (of either queue) is listed on the ranked
   *  panel, an Unranked one tagged. */
  mode?: QueueMode;
}) {
  const unranked = mode === 'unranked';
  return (
    <Panel class="panel--table">
      <h3>{unranked ? 'Unranked queue' : 'Queue'}</h3>
      {/* A pop can be cancelled at any phase. Before this the only way to
          stop one was to wait for it to become a match and abort that. */}
      {(lobbies ?? []).map((l) => (
        <div key={l.id} class="admin-lobby">
          <strong>{l.phase === 'ready_check' ? 'Ready check' : 'Campaign vote'}</strong>
          {l.mode === 'unranked' && <span class="admin-tag">Unranked</span>}
          <span class="muted">{l.players.map((p) => p.name).join(', ')}</span>
          <button class="chip" type="button" disabled={busy} onClick={() => {
            // One box per player: tick whoever should NOT go back in the
            // queue (the player being removed). Everyone else goes back to
            // the front, as after a failed ready check.
            const leaveOut = leaveOutChoices(l.players);
            void run(() => adminApi.cancelPop(l.id, ticked(leaveOut)), {
              title: 'Cancel this pop?',
              body: 'The lobby ends now and nobody is penalised. Everyone not ticked below goes back to the front of the queue, '
                + 'and if that fills it again a fresh ready check starts at once.',
              confirmLabel: 'Cancel pop',
              cancelLabel: 'Keep it',
              danger: true,
              choices: leaveOut,
            });
          }}>Cancel pop</button>
          {l.healthRun && <LobbyHealthRunPick hr={l.healthRun} busy={busy}
            onToggle={(picked) => void run(() => adminApi.setLobbyHealthRun(l.id, picked))} />}
        </div>
      ))}
      {queue.length === 0 ? <Empty>The queue is empty.</Empty> : (
        <div class="table-wrap">
        <table class="admin-table">
          <tbody>
            {queue.map((p) => (
              <tr key={p.steamid}>
                <td>{p.name}</td>
                <td><button class="chip" disabled={busy} onClick={() => run(() => unranked ? adminApi.queueRemove(p.steamid, 'unranked') : adminApi.queueRemove(p.steamid))}>Remove</button></td>
              </tr>
            ))}
          </tbody>
        </table>
        </div>
      )}
    </Panel>
  );
}

/** A pop's health-run scoring (src/healthRunPicks.ts): picked here or by
 *  the one-shot "Next PUG is health-run", copied onto the match when the pop
 *  completes. Says why when it cannot be picked; nothing while the setting is
 *  off and nothing is picked. */
export function LobbyHealthRunPick({ hr, busy, onToggle }: {
  hr: LobbyHealthRun; busy: boolean; onToggle: (picked: boolean) => void;
}) {
  // Not picked, stock and not pickable: only the setting at Off gives that.
  if (!hr.picked && hr.rule !== 'hr2' && !hr.canChange) return null;
  return (
    <span class="admin-lobby__hr" data-testid="lobby-hr-pick">
      {hr.rule === 'hr2' ? <strong>Health-run scoring</strong> : <span class="muted">Stock scoring</span>}
      {hr.picked && <span class="muted"> ({hr.source === 'next' ? 'from Next PUG' : 'picked'}{hr.byName ? ` by ${hr.byName}` : ''})</span>}
      {!hr.canChange && hr.why && <span class="muted"> · {hr.why}</span>}
      {' '}
      <button class="chip" type="button" disabled={busy || !hr.canChange} title={hr.why ?? undefined} onClick={() => onToggle(!hr.picked)}>
        {hr.picked ? 'Unpick health-run' : 'Pick for health-run'}
      </button>
    </span>
  );
}

type ResultsTab = 'results' | 'aborted' | 'voided' | 'slow';

export function RecentResultsPanel({ data, busy, run, isAdmin = false }: { data: AdminOverview; busy: boolean; run: Run; isAdmin?: boolean }) {
  const [voiding, setVoiding] = useState<number | null>(null);
  const [reason, setReason] = useState('');
  const [tab, setTab] = useState<ResultsTab>('results');
  const aborted = data.aborted ?? [];
  const slow = data.slowToReady ?? [];
  // One panel, four views. Stacked, the aborted list and the slow-to-ready
  // table pushed each other and the results a long scroll apart.
  const tabs: [ResultsTab, string, number | null][] = [
    ['results', 'Results', data.recent.length],
    ['aborted', 'Aborted', aborted.length],
    ['voided', 'Voided', data.voided.length],
    ['slow', 'Slow to ready', null],
  ];
  return (
    <Panel class="panel--table">
      <h3>Recent results</h3>
      <div class="tabs subtabs" role="tablist" aria-label="Recent results">
        {tabs.filter(([k, , n]) => k === 'results' || k === 'slow' ? (k !== 'slow' || slow.length > 0) : (n ?? 0) > 0).map(([k, label, n]) => (
          <button key={k} type="button" role="tab" aria-selected={tab === k}
            class={`tabs__tab${tab === k ? ' is-active' : ''}`} onClick={() => setTab(k)}>
            {label}{n !== null && <span class="tabs__count">{n}</span>}
          </button>
        ))}
      </div>

      {tab === 'results' && (
        <>
          <p class="muted">Voiding removes a match from every stat and rebuilds the season's ratings without it. It cannot be undone from here.</p>
          {data.recent.length === 0 ? <Empty>No completed matches.</Empty> : (
            <ul class="rres">
              {data.recent.map((m) => (
                <RecentRow key={m.id} m={m} busy={busy} run={run} isAdmin={isAdmin}
                  voiding={voiding === m.id} reason={reason} setReason={setReason}
                  onVoid={() => { setVoiding(m.id); setReason(''); }} onCancel={() => setVoiding(null)}
                  onVoided={() => { setVoiding(null); setReason(''); }} />
              ))}
            </ul>
          )}
        </>
      )}

      {tab === 'aborted' && (
        <>
          <p class="muted">
            Ended with no result, so nothing counted. The scoreline is how far they got; the
            roster, stats and replays are on the match page.
          </p>
          <ul class="rres">
            {aborted.map((m) => <AbortedRow key={m.id} m={m} busy={busy} run={run} isAdmin={isAdmin} />)}
          </ul>
        </>
      )}

      {tab === 'voided' && (
        <ul class="rres">
          {data.voided.map((v) => (
            <li key={v.id} class="rres__row abrow" style={{ '--campaign': campaignTint(v.campaign) } as Record<string, string>}>
              <div class="abrow__head">
                <span class="rres__match">
                  <a class="rres__id" href={`/match/${v.id}`}>#{v.id}</a>
                  <span class="rres__camp">{campaignName(v.campaign)}</span>
                </span>
                <span class="abrow__why">{v.voidReason}</span>
                <time class="rres__ended" title={fmtTime(v.voidedAt)}>{fmtAgo(v.voidedAt)}</time>
              </div>
            </li>
          ))}
        </ul>
      )}

      {tab === 'slow' && <SlowToReadyTable rows={slow} />}
    </Panel>
  );
}

type AbortedMatch = AdminOverview['aborted'][number];

/**
 * One aborted match as a compact row: match, campaign tint, how far it got
 * and when, then who it was about. A quitter's line carries Restore rating.
 * Everyone who got the same thing for the same reason (eight "never
 * connected" no-shows) shares one line of names instead of a line each.
 */
function AbortedRow({ m, busy, run, isAdmin }: { m: AbortedMatch; busy: boolean; run: Run; isAdmin: boolean }) {
  const parties = m.parties ?? [];
  const abandons = m.abandons ?? [];
  const abandonOf = new Map(abandons.map((a) => [a.steamid, a]));
  const groups: { key: string; what: string; outcome: string; people: typeof parties }[] = [];
  for (const p of parties) {
    if (abandonOf.has(p.steamid)) continue;
    const key = `${p.what}|${p.outcome}`;
    const g = groups.find((x) => x.key === key);
    if (g) g.people.push(p); else groups.push({ key, what: p.what, outcome: p.outcome, people: [p] });
  }
  const quitters = parties.filter((p) => abandonOf.has(p.steamid));
  const loose = abandons.filter((a) => !parties.some((p) => p.steamid === a.steamid));
  const who = (p: (typeof parties)[number]) => (
    <a href={`/player/${p.steamid}`}>{p.name}</a>
  );
  return (
    <li class="rres__row abrow" style={{ '--campaign': campaignTint(m.campaign) } as Record<string, string>}>
      <div class="abrow__head">
        <span class="rres__match">
          <a class="rres__id" href={`/match/${m.id}`}>#{m.id}</a>
          <span class="rres__camp">{campaignName(m.campaign)}</span>
        </span>
        <span class="rres__score">{m.teamAScore} - {m.teamBScore}</span>
        {m.abandonedBy && parties.length === 0 && <span class="abrow__why">left: {m.abandonedBy}</span>}
        <time class="rres__ended" title={m.endedAt ? fmtTime(m.endedAt) : undefined}>{m.endedAt ? fmtAgo(m.endedAt) : ''}</time>
        {(m.noShows ?? 0) > 0 && (
          <button class="chip abrow__act" type="button" disabled={busy}
            onClick={() => run(() => adminApi.clearMatchNoShows(m.id), {
              title: `Clear the ${m.noShows} no-show penalties from match #${m.id}?`,
              body: 'For no-shows that were not the players\' doing, such as our server or a Steam outage. Their queue timeouts are recomputed without them.',
              confirmLabel: 'Clear no-shows',
            })}>Clear {m.noShows} no-show{m.noShows === 1 ? '' : 's'}</button>
        )}
      </div>
      {(quitters.length > 0 || loose.length > 0 || groups.length > 0) && (
        <ul class="abrow__people">
          {quitters.map((p) => {
            const a = abandonOf.get(p.steamid)!;
            return (
              <li key={p.steamid}>
                <span class="abrow__tag abrow__tag--quit">abandoned</span>
                <span>{who(p)}{p.team ? <span class="muted"> (Team {p.team.toUpperCase()})</span> : null}</span>
                <span class="muted">{p.what}: {p.outcome}; {abandonOutcome(a)}, rated a loss{restoredText(a)}</span>
                {!a.restoredAt && isAdmin && <RestoreRating matchId={a.matchId} steamid={a.steamid} who={a.name} busy={busy} run={run} />}
              </li>
            );
          })}
          {loose.map((a) => <li key={a.steamid}><AbandonLine a={a} busy={busy} run={run} isAdmin={isAdmin} /></li>)}
          {groups.map((g) => (
            <li key={g.key}>
              <span class="abrow__tag">{g.what}</span>
              <span>
                {g.people.map((p, i) => (
                  <span key={p.steamid}>{i > 0 ? ', ' : ''}{who(p)}{p.team ? <span class="muted"> ({p.team.toUpperCase()})</span> : null}</span>
                ))}
              </span>
              <span class="muted">· {g.outcome}</span>
            </li>
          ))}
        </ul>
      )}
    </li>
  );
}

type RecentMatch = AdminOverview['recent'][number];

/** How long a ready-up took, as a tone: a minute is slow, two is a problem. */
export function readyupTone(seconds: number | null): 'ok' | 'slow' | 'bad' {
  if (seconds === null) return 'slow';
  return seconds > 120 ? 'bad' : seconds > 60 ? 'slow' : 'ok';
}

/**
 * One finished match on the Live board, as a compact row: the match and its
 * campaign tint, the score with the winner bright, the odds, pauses as chips,
 * every ready-up as one chip per map (the slow ones coloured) with the "last
 * to ready" names one click away, when it ended, and Void.
 */
function RecentRow({ m, busy, run, isAdmin, voiding, reason, setReason, onVoid, onCancel, onVoided }: {
  m: RecentMatch; busy: boolean; run: Run; isAdmin: boolean; voiding: boolean; reason: string;
  setReason: (v: string) => void; onVoid: () => void; onCancel: () => void; onVoided: () => void;
}) {
  const [open, setOpen] = useState(false);
  const readyups = m.readyups ?? [];
  const pauses = m.pauses ?? [];
  const worst = readyups.reduce((w, r) => Math.max(w, r.seconds ?? 0), 0);
  const nameA = m.booked?.a.tag || m.booked?.a.name || 'A';
  const nameB = m.booked?.b.tag || m.booked?.b.name || 'B';
  const won = (side: 'a' | 'b') => m.winner === side ? ' rres__side--won' : '';
  return (
    <li class="rres__row" style={{ '--campaign': campaignTint(m.campaign) } as Record<string, string>}>
      <div class="rres__match">
        <a href={`/match/${m.id}`} class="rres__id">#{m.id}</a>
        <span class="rres__camp">{campaignName(m.campaign)}</span>
        {m.booked && <span class={`rres__kind rres__kind--${m.booked.kind}`}>{m.booked.kind === 'tournament' ? 'Tournament' : 'Scrim'}</span>}
        {(m.abandons ?? []).map((a) => <AbandonLine key={a.steamid} a={a} busy={busy} run={run} isAdmin={isAdmin} />)}
      </div>
      <div class="rres__score" aria-label="Score">
        <span class={`rres__side${won('a')}`}><span class="rres__team">{nameA}</span> {m.teamAScore}</span>
        <span class="rres__dash">-</span>
        <span class={`rres__side${won('b')}`}>{m.teamBScore} <span class="rres__team">{nameB}</span></span>
      </div>
      <div class="rres__odds"><Odds f={m.forecast} winner={m.winner} /></div>
      <div class="rres__pauses">
        {pauses.length === 0 ? <span class="muted">no pauses</span>
          : pauses.map((p, i) => <span key={i} class="rres__chip" title={pauseText(p)}>{pauseChip(p)}</span>)}
      </div>
      <div class="rres__ready">
        {readyups.length === 0 ? <span class="muted">no ready-ups</span> : (
          <button type="button" class="rres__readybtn" aria-expanded={open} onClick={() => setOpen(!open)}
            title={readyups.map(readyupText).join('\n')}>
            {readyups.map((r, i) => (
              <span key={i} class={`rres__rchip rres__rchip--${readyupTone(r.seconds)}`}>
                M{r.mapOrdinal + 1} {r.seconds === null ? 'open' : formatTime(r.seconds * 1000)}
              </span>
            ))}
            <span class="rres__more">{open ? 'Hide' : worst > 60 ? 'Who was last' : 'Details'}</span>
          </button>
        )}
      </div>
      <time class="rres__ended" title={m.endedAt ? fmtTime(m.endedAt) : undefined}>{m.endedAt ? fmtAgo(m.endedAt) : ''}</time>
      <div class="rres__act">
        {voiding ? (
          <form class="admin-form" onSubmit={(e) => {
            e.preventDefault();
            void run(() => adminApi.voidMatch(m.id, reason), {
              title: `Void match #${m.id}?`,
              body: 'It stops counting anywhere and every rating for the season is recomputed without it.',
              confirmLabel: 'Void match',
              danger: true,
            })
              .then(onVoided);
          }}>
            <input value={reason} placeholder="Why" aria-label="Void reason" onInput={(e) => setReason((e.target as HTMLInputElement).value)} />
            <button class="btn" type="submit" disabled={busy || !reason.trim()}>Void</button>
            <button class="chip" type="button" onClick={onCancel}>Cancel</button>
          </form>
        ) : <button class="chip rres__void" onClick={onVoid}>Void</button>}
      </div>
      {open && readyups.length > 0 && (
        <ul class="rres__detail">
          {readyups.map((r, i) => <li key={i} class={`rres__dline rres__dline--${readyupTone(r.seconds)}`}>{readyupText(r)}</li>)}
        </ul>
      )}
    </li>
  );
}

/**
 * Whether this box cycles srcds after each match.
 *
 * Off is the safe state and the default. Turning it on asks the box to `quit`
 * and trusts its supervisor to start it again; where nothing does, the box is
 * gone until someone opens its host's control panel. Hence the confirm, and
 * hence doing it one box at a time.
 */
/** Read-only stand-in for RestartCell, for a moderator: the value with
 *  nothing to change it. */
function RestartText({ server: s }: { server: { restartAfterMatch?: number } }) {
  const on = s.restartAfterMatch === 1;
  return <span class={`admin-status admin-status--${on ? 'idle' : 'offline'}`}>{on ? 'on' : 'off'}</span>;
}

function RestartCell({ server: s, busy, run }: {
  server: { id: number; name: string; restartAfterMatch?: number };
  busy: boolean;
  run: Run;
}) {
  const on = s.restartAfterMatch === 1;
  return (
    <>
      <span class={`admin-status admin-status--${on ? 'idle' : 'offline'}`}>{on ? 'on' : 'off'}</span>{' '}
      <button class="chip" disabled={busy}
        onClick={() => run(
          () => adminApi.serverRestartAfterMatch(s.id, !on),
          on
            ? {
              title: `Stop restarting ${s.name} after each match?`,
              body: 'It will keep whatever uptime it has between matches, as it did before.',
              confirmLabel: 'Turn off',
            }
            : {
              title: `Restart ${s.name} after every match?`,
              body: 'It is asked to quit and its supervisor starts it again, about 10 to 20 seconds with '
                + 'nobody connected. If nothing restarts it, the server stays down until someone brings it '
                + 'back from its host. Watch the first one.',
              confirmLabel: 'Turn on',
            },
        )}>{on ? 'Turn off' : 'Turn on'}</button>
    </>
  );
}

/**
 * Signed log lines, per server.
 *
 * Everything a game server reports arrives as UDP log lines, and a UDP sender
 * address can be forged. A server that has been given a secret signs its
 * lines, and the mode says what happens to one that fails the check: `off`
 * believes everything as before, `log` counts failures and still believes
 * them, `enforce` drops them.
 *
 * The order that works, one box at a time: give it a secret, stage the new
 * plugins, set `log`, play a match and watch `unsigned` stop climbing, then
 * `enforce`. The counters are since the website last restarted.
 */
/** Read-only stand-in for LogAuthCell, for a moderator: the mode with
 *  nothing to change it. */
function LogAuthText({ server: s }: { server: { logAuth?: ServerLogAuth } }) {
  const la = s.logAuth;
  if (!la) return null;
  const tone = la.mode === 'enforce' ? 'idle' : la.mode === 'log' ? 'reserved' : 'offline';
  return <span class={`admin-status admin-status--${tone}`}>{la.mode}</span>;
}

function LogAuthCell({ server: s, busy, run }: {
  server: { id: number; name: string; logAuth?: ServerLogAuth };
  busy: boolean;
  run: Run;
}) {
  const la = s.logAuth;
  if (!la) return null;
  const c = la.counters;
  const tone = la.mode === 'enforce' ? 'idle' : la.mode === 'log' ? 'reserved' : 'offline';
  return (
    <div class="admin-logauth">
      <span class={`admin-status admin-status--${tone}`}>{la.mode}</span>{' '}
      {!la.hasSecret ? (
        <button class="chip" disabled={busy}
          onClick={() => run(() => adminApi.serverLogSecret(s.id), {
            title: `Give ${s.name} a log secret?`,
            body: 'A secret is generated and pushed to the server over rcon. Nothing is checked until you change the mode, '
              + 'and servers still on the old plugins ignore it.',
            confirmLabel: 'Generate and push',
          })}>Set up</button>
      ) : (
        <>
          <select aria-label={`Log signing mode for ${s.name}`} disabled={busy} value={la.mode}
            onChange={(e) => {
              const mode = (e.currentTarget as HTMLSelectElement).value as LogAuthMode;
              void run(() => adminApi.serverLogAuth(s.id, mode), mode === 'enforce' ? {
                title: `Drop unsigned log lines from ${s.name}?`,
                body: 'Every line that is unsigned, badly signed or replayed will be ignored, including evidence. '
                  + 'Only do this once the unsigned count has stopped climbing in log mode with the new plugins staged.',
                confirmLabel: 'Enforce',
              } : undefined);
            }}>
            <option value="off">off</option>
            <option value="log">log</option>
            <option value="enforce">enforce</option>
          </select>{' '}
          <button class="chip" disabled={busy} title="Send the same secret to the server again, for one that lost it"
            onClick={() => run(() => adminApi.serverLogSecret(s.id))}>Push again</button>
        </>
      )}
      {la.hasSecret && c && (
        <div class="muted mono" title="Since the website last restarted">
          ok {c.ok} · unsigned {c.missing} · bad {c.badMac} · replayed {c.replay}
        </div>
      )}
    </div>
  );
}

/**
 * Push every website admin onto every game box, now.
 *
 * The push is automatic: it runs whenever someone is made or unmade an admin,
 * on a sweep, and at boot. This button exists for the moment that automation
 * cannot help with, which is a box that was down when its turn came. It shows
 * a line per server rather than one "done", because the answer worth having
 * is which box did NOT take it.
 */
function AdminSyncButton() {
  const [results, setResults] = useState<{ server: string; ok: boolean; error?: string }[] | null>(null);
  const { busy, error, run } = useAction(() => {});
  return (
    <div class="admin-setting__notice">
      <p>
        Every admin on this site gets admin on every server in the list. That happens by itself
        whenever admin is given or taken away; push it again here if a server was offline at the time.
      </p>
      <button class="btn" type="button" disabled={busy}
        onClick={() => void run(() => adminApi.syncServerAdmins().then((r) => setResults(r.results)))}>
        {busy ? 'Pushing...' : 'Push admins to servers'}
      </button>
      {error && <span class="error">{error}</span>}
      {results && (
        <ul class="admin-list">
          {results.length === 0 ? <li class="muted">No servers are in the pool.</li> : results.map((r) => (
            <li key={r.server}>
              {r.server}: {r.ok ? 'up to date' : <span class="error">{r.error ?? 'failed'}</span>}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** Per-server SourceTV: the port people spectate on, and its password.
 *  Public once enabled: the broadcast delay is what keeps it fair. */
/** One pause, in the words an admin settling a dispute wants: who, how long,
 *  which map. A disconnect pause is the plugin's, not a team's. */
/** Under a match row: the abandon behind it and, for an admin, Restore
 *  rating while the quitter's loss still stands. */
function AbandonLine({ a, busy, run, isAdmin }: { a: AbandonRecord; busy: boolean; run: Run; isAdmin: boolean }) {
  return (
    <div class="muted">
      {a.name} abandoned: {abandonOutcome(a)}, rated a loss{restoredText(a)}
      {!a.restoredAt && isAdmin && <>{' '}<RestoreRating matchId={a.matchId} steamid={a.steamid} who={a.name} busy={busy} run={run} /></>}
    </div>
  );
}

export function pauseText(p: MatchPause): string {
  const who = p.team ? `Team ${p.team.toUpperCase()}` : p.leave ? 'Reconnect' : 'Admin';
  const length = p.seconds === null ? 'still open' : formatTime(p.seconds * 1000);
  return `${who} ${length} on map ${p.mapOrdinal + 1}`;
}

/** A pause as a short chip ("B 0:50 · M3"); the full sentence is its title. */
export function pauseChip(p: MatchPause): string {
  const who = p.team ? p.team.toUpperCase() : p.leave ? 'Reconnect' : 'Admin';
  const length = p.seconds === null ? 'open' : formatTime(p.seconds * 1000);
  return `${who} ${length} · M${p.mapOrdinal + 1}`;
}

/** One ready-up: how long it took, which map, and who readied last. */
export function readyupText(r: MatchReadyup): string {
  const length = r.seconds === null ? 'still open' : formatTime(r.seconds * 1000);
  const last = r.lastUnreadyNames.length ? `, last ${r.lastUnreadyNames.join(', ')}` : '';
  return `${length} on map ${r.mapOrdinal + 1}${last}`;
}

/** Read-only stand-in for SourceTvCell, for a moderator: on or off, with
 *  nothing to change it. */
function SourceTvText({ server }: { server: { tvEnabled?: number } }) {
  const on = server.tvEnabled === 1;
  return <span class={`admin-status admin-status--${on ? 'active' : 'offline'}`}>{on ? 'on' : 'off'}</span>;
}

function SourceTvCell(
  { server, busy, run }: {
    server: AdminOverview['servers'][number];
    busy: boolean;
    run: Run;
  },
) {
  const [port, setPort] = useState(server.tvPort ? String(server.tvPort) : '27020');
  const [password, setPassword] = useState(server.tvPassword ?? '');
  return (
    <form
      class="admin-form"
      onSubmit={(e) => { e.preventDefault(); void run(() => adminApi.serverSourcetv(server.id, true, port, password)); }}
    >
      <input value={port} aria-label={`SourceTV port for ${server.name}`} placeholder="port"
        onInput={(e) => setPort((e.target as HTMLInputElement).value)} />
      <input value={password} aria-label={`SourceTV password for ${server.name}`} placeholder="password"
        onInput={(e) => setPassword((e.target as HTMLInputElement).value)} />
      {server.tvEnabled === 1 ? (
        <>
          <span class="admin-status admin-status--active">on</span>
          <button class="btn" type="submit" disabled={busy}>Save</button>
          <button class="chip" type="button" disabled={busy}
            onClick={() => run(() => adminApi.serverSourcetv(server.id, false, port, password))}>Turn off</button>
        </>
      ) : (
        <button class="btn" type="submit" disabled={busy}>Enable</button>
      )}
    </form>
  );
}
