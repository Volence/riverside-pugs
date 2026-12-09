import { useEffect, useRef, useState } from 'preact/hooks';
import { adminApi, type AdminSaferoom, type SaferoomGameView, type SaferoomPerson } from '../../api';
import { Panel } from '../../components/bits';
import { useFetch } from '../../hooks/useFetch';
import { campaignName, mapName } from '../../format';
import { useAction, type Run } from './useAction';

/** The board is run live while the owner talks in voice: a short poll keeps
 *  it current without a reload. */
const POLL_MS = 3_000;
/** saferoom_max_games' default, for a server that does not send maxGames. */
const DEFAULT_MAX_GAMES = 4;
const SIDE_SIZE = 4;

/** A game's state in plain words. */
export function stateText(g: SaferoomGameView): string {
  switch (g.state) {
    case 'waiting': return 'waiting for a server';
    case 'setting_up': return 'setting up';
    case 'lobby': return `lobby (A ${g.onTeams.a}/${SIDE_SIZE} · B ${g.onTeams.b}/${SIDE_SIZE})`;
    case 'live': return g.map ? `live (${mapName(g.map)})` : 'live';
    case 'between': return 'between games (pick the next campaign)';
    case 'ending': return 'ending (kicking players and restarting the server, about half a minute)';
    case 'ended': return 'ended';
    default: return g.state;
  }
}

/** The route's error codes (src/routes/adminSaferoom.ts) in words; any
 *  other message is shown as the server sent it. */
const ERROR_TEXT: Record<string, string> = {
  night_open: 'A night is already open.',
  max_games: 'The night already has the most games allowed.',
  live: 'That game is live. Load the next campaign once it ends.',
  not_ready: 'That game has no server ready yet.',
  not_on_server: 'That campaign is not installed on this box.',
  unknown_campaign: 'Unknown campaign.',
  bad_map: 'That campaign has no usable first map.',
  no_answer: 'The server did not answer. Try again.',
  did_not_load: 'The server did not load the map. Try again.',
  no_game: 'That game is gone.',
};
export const errorText = (msg: string): string => ERROR_TEXT[msg] ?? msg;

const personLabel = (p: SaferoomPerson): string => (p.here ? p.name : `${p.name} (left)`);

const timeOf = (iso: string): string => {
  const t = Date.parse(iso);
  return Number.isNaN(t) ? iso : new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
};

/** An in-panel two-step confirm: the button, then "Really ...? Yes / No".
 *  No browser dialog, so nothing steals focus while the owner is talking. */
function TwoStep({ label, ask, busy, onYes }: { label: string; ask: string; busy: boolean; onYes: () => void }) {
  const [asking, setAsking] = useState(false);
  if (!asking) return <button class="btn btn--ghost btn--sm" disabled={busy} onClick={() => setAsking(true)}>{label}</button>;
  return (
    <span class="saferoom__confirm">
      <span>{ask}</span>{' '}
      <button class="btn btn--danger btn--sm" disabled={busy} onClick={() => { setAsking(false); onYes(); }}>Yes</button>{' '}
      <button class="btn btn--ghost btn--sm" onClick={() => setAsking(false)}>No</button>
    </span>
  );
}

/**
 * Saferoom Night on the Live desk (spec "Admin panel"). Off: start a night
 * with a games count. On: the password, add a game, close the night, and per
 * game its box, state, campaign + Load, connect command, sides and End game.
 * Polls every 3 s while mounted; every action asks again at once.
 */
export function SaferoomPanel({ nudge }: { nudge: number }) {
  const [tick, setTick] = useState(0);
  useEffect(() => {
    const t = setInterval(() => setTick((n) => n + 1), POLL_MS);
    return () => clearInterval(t);
  }, []);
  const res = useFetch((s) => adminApi.saferoom(s), [nudge, tick]);
  // A failed poll keeps the last board up instead of blanking it mid-night.
  const last = useRef<AdminSaferoom | null>(null);
  if (res.data) last.current = res.data;
  const data = last.current;
  const action = useAction(() => res.reload());
  const { busy } = action;
  // An action's error clears on the next timed poll that succeeds (the
  // refetch right after the POST does not count), so a refusal does not
  // linger over a board that has moved on.
  const [attempt, setAttempt] = useState(0);
  const errorTick = useRef<number | null>(null);
  const [stale, setStale] = useState(false);
  useEffect(() => {
    errorTick.current = action.error ? tick : null;
    setStale(false);
  }, [action.error, attempt]);
  // The tick each fetch started on: a fetch that started before the error
  // (or the reload right after it) must not clear it.
  const fetchTick = useRef(0);
  useEffect(() => {
    if (res.loading) { fetchTick.current = tick; return; }
    if (!res.error && errorTick.current !== null && fetchTick.current > errorTick.current) setStale(true);
  }, [res.loading]);
  const run: Run = (fn, ask) => { setAttempt((n) => n + 1); return action.run(fn, ask); };
  const error = stale ? '' : action.error;

  if (!data) {
    return res.error ? <Panel><h3>Saferoom Night</h3><p class="error">Could not load Saferoom Night.</p></Panel> : null;
  }
  const errorLine = error && <p class="error" role="alert">{errorText(error)}</p>;
  const view = data.view;

  if (!view) return <StartNight max={data.maxGames ?? DEFAULT_MAX_GAMES} busy={busy} run={run} error={errorLine} />;

  const openGames = view.games.filter((g) => g.state !== 'ended');
  const maxGames = data.maxGames ?? DEFAULT_MAX_GAMES;
  return (
    <Panel class="saferoom">
      <h3>Saferoom Night</h3>
      <div class="saferoom__head">
        <span>ON since {timeOf(view.startedAt)}</span>{' '}
        <span>Password: <code>{view.password}</code></span>{' '}
        <AddGame boxes={data.boxes} busy={busy} run={run} open={openGames.length} max={maxGames} />{' '}
        <TwoStep label="Close night" ask="Really close?" busy={busy} onYes={() => void run(() => adminApi.saferoomClose())} />
      </div>
      {view.voiceWarning && <p class="muted">Voice: {view.voiceWarning}</p>}
      {errorLine}
      {view.games.length === 0 && <p class="muted">No games yet. Add one.</p>}
      {view.games.map((g) => (
        <GameCard key={g.id} g={g} campaigns={data.campaigns} others={openGames.filter((o) => o.id !== g.id)}
          busy={busy} run={run} />
      ))}
    </Panel>
  );
}

function StartNight({ max, busy, run, error }: { max: number; busy: boolean; run: Run; error: preact.ComponentChildren }) {
  const [games, setGames] = useState(1);
  const counts = Array.from({ length: Math.max(1, max) }, (_, i) => i + 1);
  return (
    <Panel class="saferoom">
      <h3>Saferoom Night</h3>
      <div class="saferoom__head">
        <label>Games{' '}
          <select value={String(games)} onChange={(e) => setGames(Number((e.target as HTMLSelectElement).value))}>
            {counts.map((n) => <option key={n} value={String(n)}>{n}</option>)}
          </select>
        </label>{' '}
        <button class="btn btn--sm" disabled={busy} onClick={() => void run(() => adminApi.saferoomStart(games))}>Start Saferoom Night</button>
      </div>
      {error}
    </Panel>
  );
}

function AddGame({ boxes, busy, run, open, max }: { boxes: AdminSaferoom['boxes']; busy: boolean; run: Run; open: number; max: number }) {
  const [box, setBox] = useState('');
  const full = open >= max;
  return (
    <span class="saferoom__add">
      <span class="muted">{open} of {max} games</span>{' '}
      <label>Box{' '}
        <select value={box} onChange={(e) => setBox((e.target as HTMLSelectElement).value)}>
          <option value="">Auto</option>
          {boxes.map((b) => <option key={b.id} value={String(b.id)} disabled={!b.free}>{b.free ? b.name : `${b.name} (busy)`}</option>)}
        </select>
      </label>{' '}
      <button class="btn btn--sm" disabled={busy || full} title={full ? 'The night has the most games allowed' : undefined}
        onClick={() => void run(() => adminApi.saferoomAddGame(box === '' ? undefined : Number(box)))}>+ Add game</button>
    </span>
  );
}

function GameCard({ g, campaigns, others, busy, run }: {
  g: SaferoomGameView; campaigns: AdminSaferoom['campaigns']; others: SaferoomGameView[]; busy: boolean; run: Run;
}) {
  // The select shows the current campaign until the admin picks another;
  // the pick is kept only while the game's campaign stays what it was, so a
  // load (ours, or from elsewhere) moves the select with it.
  const [picked, setPicked] = useState<{ from: string | null; slug: string } | null>(null);
  const pick = picked && picked.from === g.campaign ? picked.slug : (g.campaign ?? campaigns[0]?.slug ?? '');
  const setPick = (slug: string) => setPicked({ from: g.campaign, slug });
  const [copied, setCopied] = useState<'ok' | 'failed' | null>(null);
  const ended = g.state === 'ended';
  const loadLocked = g.state === 'live' || g.state === 'setting_up';
  const side = (p: SaferoomPerson, s: 'a' | 'b' | null, gameId?: number) =>
    run(() => adminApi.saferoomSide(gameId === undefined ? { steamid: p.steamid, side: s } : { steamid: p.steamid, side: s, gameId }));
  const copy = () => {
    if (!g.connect) return;
    const done = (r: 'ok' | 'failed') => { setCopied(r); setTimeout(() => setCopied(null), r === 'ok' ? 1500 : 5000); };
    // No clipboard (an insecure origin) or a refused write: the link is on
    // screen as selectable text either way.
    if (!navigator.clipboard) { done('failed'); return; }
    navigator.clipboard.writeText(g.connect).then(() => done('ok'), () => done('failed'));
  };
  const sideList = (key: 'a' | 'b') => (
    <div>
      <strong>Side {key.toUpperCase()} ({g[key].length}/{SIDE_SIZE})</strong>
      <ul class="saferoom__people">
        {g[key].map((p) => (
          <li key={p.steamid}>
            <span>{personLabel(p)}</span>
            {!ended && <>{' '}<button class="btn btn--ghost btn--sm" aria-label={`Unassign ${p.name}`} disabled={busy} onClick={() => void side(p, null)}>x</button></>}
          </li>
        ))}
      </ul>
    </div>
  );
  return (
    <div class="saferoom__game">
      <div class="saferoom__row">
        <strong>Game {g.number}</strong>{' '}
        {g.server && <span>{g.server.name}</span>}{' '}
        <span class={`teamchip saferoom__state saferoom__state--${g.state}`}>{stateText(g)}</span>{' '}
        {g.matchId !== null && <a href={`/match/${g.matchId}`}>Match page</a>}
      </div>
      {!ended && (
        <div class="saferoom__row">
          <label>Campaign for game {g.number}{' '}
            <select value={pick} onChange={(e) => setPick((e.target as HTMLSelectElement).value)}>
              {g.campaign && !campaigns.some((c) => c.slug === g.campaign) && (
                <option value={g.campaign}>{campaignName(g.campaign)}</option>
              )}
              {campaigns.map((c) => <option key={c.slug} value={c.slug}>{c.name}</option>)}
            </select>
          </label>{' '}
          <button class="btn btn--sm" disabled={busy || loadLocked || !pick}
            onClick={() => void run(() => adminApi.saferoomCampaign(g.id, pick))}>Load</button>{' '}
          {g.connect && (
            <>
              <button class="btn btn--ghost btn--sm" onClick={copy}>Copy connect command</button>{' '}
              <code class="saferoom__connect">{g.connect}</code>
              {copied === 'ok' && <span class="muted"> Copied</span>}
              {copied === 'failed' && <span class="error"> Copy failed: select the command</span>}
            </>
          )}
        </div>
      )}
      {!ended && g.unassigned.length > 0 && (
        <div>
          <strong>Unassigned</strong>
          <ul class="saferoom__people">
            {g.unassigned.map((p) => <Unassigned key={p.steamid} p={p} others={others} busy={busy} side={side} />)}
          </ul>
        </div>
      )}
      {(g.a.length > 0 || g.b.length > 0 || !ended) && (
        <div class="admin-split">{sideList('a')}{sideList('b')}</div>
      )}
      {!ended && (
        <div class="saferoom__row">
          <TwoStep label="End game" ask={`Really end game ${g.number}?`} busy={busy} onYes={() => void run(() => adminApi.saferoomEndGame(g.id))} />
        </div>
      )}
    </div>
  );
}

function Unassigned({ p, others, busy, side }: {
  p: SaferoomPerson; others: SaferoomGameView[]; busy: boolean;
  side: (p: SaferoomPerson, s: 'a' | 'b' | null, gameId?: number) => Promise<void>;
}) {
  // '' is this game; another game's id moves the person there.
  const [target, setTarget] = useState('');
  const gameId = target === '' ? undefined : Number(target);
  return (
    <li>
      <span>{personLabel(p)}</span>{' '}
      <button class="btn btn--ghost btn--sm" disabled={busy} onClick={() => void side(p, 'a', gameId)}>A</button>{' '}
      <button class="btn btn--ghost btn--sm" disabled={busy} onClick={() => void side(p, 'b', gameId)}>B</button>
      {others.length > 0 && (
        <>{' '}
          <select aria-label={`Game for ${p.name}`} value={target} onChange={(e) => setTarget((e.target as HTMLSelectElement).value)}>
            <option value="">This game</option>
            {others.map((o) => <option key={o.id} value={String(o.id)}>Game {o.number}</option>)}
          </select>
        </>
      )}
    </li>
  );
}
