import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { ApiError, castApi, studioApi, type CastMatch, type MatchRoomView, type PrepSheet, type StudioPanel, type StudioPickDraft, type StudioPickRoom } from '../api';
import { CastConnect } from './Cast';
import { PageHeader } from '../components/PageHeader';
import { GatePanel } from '../components/GatePanel';
import { campaignTint } from '../format';
import { connectObs, type ObsClient, type ObsStatus } from '../cast/obs';
import { Overlay, setOverlayKey } from '../overlay/Scenes';
import { sampleFeed } from '../overlay/sample';
import { CALLOUT_KINDS, sideOfEvent } from '../overlay/callouts';
import { DeskBody } from './DeskBody';
import { castRoomOf } from '../cast/room';
import { SeriesBox } from '../cast/SeriesBox';
import { PHASE_TEXT } from './event/room/roomText';
import '../overlay/overlay.css';
import {
  CALLOUT_KIND_LABELS, DEFAULT_INFECTED_RECT, HUD_STYLES, LAYERS, MAX_CASTERS, SCENE_HOTKEYS, SCENES, SCENE_LABELS, THEMES,
  type CastMatchView, type LiveElements, type LiveHud, type OverlayFeed, type SceneKey, type StudioState, type TeamOverride,
} from '../../../src/cast/types';

/**
 * The caster studio's producer panel (docs/superpowers/plans/2026-10-02-caster-studio.md).
 * Pick what is on air, cut between scenes, drive the lower third, countdown,
 * callouts and overrides, and (optionally) the caster's own OBS. Everything
 * is saved to the caster's studio row as it changes, so a reload loses
 * nothing and every overlay follows within a second.
 */

const SAVE_DEBOUNCE_MS = 350;
const FEED_POLL_MS = 1500;
const PANEL_POLL_MS = 15000;
const OBS_PREFS = 'riverside.cast.obs';

const HUD_STYLE_LABELS: Record<(typeof HUD_STYLES)[number], string> = {
  plate: 'Plate: centre score plate, players down the sides',
  corners: 'Corners: a plate per team in the top corners',
  rail: 'Rail: one board down the left edge',
  frame: 'Frame: holes for the game\'s team panels (caster HUD)',
  scorebug: 'Scorebug: compact, top centre',
};

const THEME_LABELS: Record<(typeof THEMES)[number], string> = {
  riverside: 'Riverside', safehouse: 'Safehouse', night: 'Night', bile: 'Bile',
};

const ELEMENT_INFO: { key: keyof LiveElements; label: string; help: string }[] = [
  { key: 'survivors', label: 'Survivor rows', help: 'Off by default: a spectator always has the survivor cards in the game\'s bottom band. Turn on for SourceTV or a clean feed.' },
  { key: 'infected', label: 'Infected rows', help: 'On by default: a spectator never sees the infected. Class, spawning or dead, damage this round.' },
  { key: 'progress', label: 'Progress strip', help: 'How far the survivors are, with the tank and witch points on it.' },
  { key: 'rival', label: "Opponent's mark", help: 'Second half: how far the other team got on this map, marked on the strip.' },
  { key: 'dots', label: 'Survivor dots', help: "Each survivor's own progress on the strip: who is rushing or lagging." },
  { key: 'bosses', label: 'Tank and witch %', help: 'On the progress strip (bar) or under the scorebug.' },
  { key: 'bonus', label: '!health line', help: "What !health prints: health bonus and pills %, survivors alive, map multiplier, the score if they wiped now or made it now, and in round 2 what they need to tie. Needs pug-match 0.3.43 and l4dscores riverside8 on the server." },
  { key: 'tank', label: 'Tank health', help: 'On by default: a spectator never sees the tank\'s health.' },
  { key: 'tankRecap', label: 'Tank damage card', help: "After a tank dies, or the round ends with it up (a wipe, or the survivors made it): each survivor's damage to it and their share, who played it, how long it lived." },
  { key: 'witchRecap', label: 'Witch card', help: "After a witch dies: crowned or not, who startled her and who killed her, each survivor's damage to her." },
];

function useInterval(fn: () => void, ms: number) {
  const ref = useRef(fn);
  ref.current = fn;
  useEffect(() => {
    const t = setInterval(() => ref.current(), ms);
    return () => clearInterval(t);
  }, [ms]);
}

/** The overlays' stencil face, which the site itself never loads. */
function useStencilFont(on = true) {
  useEffect(() => {
    if (!on || document.getElementById('studio-stencil-font')) return;
    const l = document.createElement('link');
    l.id = 'studio-stencil-font';
    l.rel = 'stylesheet';
    l.href = 'https://fonts.googleapis.com/css2?family=Saira+Stencil+One&display=swap';
    document.head.appendChild(l);
  }, [on]);
}

/** The studio, or with `desk` its desk view (/cast/desk): the same state,
 *  saves, number-key scene cuts and OBS link, laid out for a caster's second
 *  monitor around the live stats instead of the producer's boxes. */
export default function CastStudio({ desk = false }: { desk?: boolean }) {
  useStencilFont(!desk); // the desk draws no overlay preview
  const [panel, setPanel] = useState<StudioPanel | null>(null);
  const [state, setState] = useState<StudioState | null>(null);
  const [denied, setDenied] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [feed, setFeed] = useState<OverlayFeed | null>(null);
  const [feedStale, setFeedStale] = useState(false);
  // Desk view: which drop-down is open over the stats. null = automatic
  // (the match picker while nothing is on air), 'none' = closed by hand.
  const [drawer, setDrawer] = useState<'match' | 'obs' | 'none' | null>(null);
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pending = useRef<StudioState | null>(null);
  /** The draft on air as the server last saved it: where a refused draft
   *  choice falls back to. */
  const savedDraft = useRef<number | null>(null);
  const loaded = useRef(false);

  const load = useCallback(async () => {
    try {
      const p = await studioApi.get();
      setPanel(p);
      if (!loaded.current) { loaded.current = true; savedDraft.current = p.studio.draftEventId; }
      setState((cur) => cur ?? p.studio);
      setDenied(false);
    } catch (e) {
      if (e instanceof ApiError && (e.status === 401 || e.status === 403)) setDenied(true);
    }
  }, []);
  useEffect(() => { void load(); }, [load]);
  useInterval(() => { void load(); }, PANEL_POLL_MS);
  useInterval(async () => {
    try { setFeed(await studioApi.feed()); setFeedStale(false); } catch { setFeedStale(true); /* keep the last */ }
  }, FEED_POLL_MS);
  useEffect(() => { void studioApi.feed().then(setFeed).catch(() => {}); }, []);

  // Connect lines for joining a live match as an in-game spectator: the same
  // /api/cast the old Cast page used, so who read a password is still logged.
  const [connects, setConnects] = useState<CastMatch[]>([]);
  useEffect(() => {
    let cancelled = false;
    const load = () => castApi.list().then((r) => { if (!cancelled) setConnects(r.matches); }).catch(() => {});
    void load();
    const t = setInterval(load, PANEL_POLL_MS);
    return () => { cancelled = true; clearInterval(t); };
  }, []);

  /** Swap the draft on air in the panel and in any save still waiting, but
   *  only where it is still the one that was sent: a newer pick survives. */
  const replaceDraft = useCallback((sentId: number | null, id: number | null) => {
    if (sentId === id) return;
    setState((cur) => (cur && cur.draftEventId === sentId ? { ...cur, draftEventId: id } : cur));
    if (pending.current && pending.current.draftEventId === sentId) pending.current = { ...pending.current, draftEventId: id };
  }, []);

  const flush = useCallback(async () => {
    const next = pending.current;
    if (!next) return;
    pending.current = null;
    const saved = (r: { studio: StudioState }, sentId: number | null) => {
      // The server clears a saved draft that went off air (drafts plan D2b2
      // Ruling 10). Keep its answer, or the next save resends the old id as
      // a new choice and is refused.
      savedDraft.current = r.studio.draftEventId;
      replaceDraft(sentId, r.studio.draftEventId);
      // The server drops a room that went off air (src/routes/castStudio.ts):
      // take that, unless a newer pick has replaced the room meanwhile.
      if (r.studio.roomMatchId !== next.roomMatchId) {
        const sentRoom = next.roomMatchId;
        setState((cur) => (cur && cur.roomMatchId === sentRoom ? { ...cur, roomMatchId: r.studio.roomMatchId } : cur));
        if (pending.current && pending.current.roomMatchId === sentRoom) pending.current = { ...pending.current, roomMatchId: r.studio.roomMatchId };
      }
      setFeed((f) => (f ? { ...f, studio: r.studio } : f));
    };
    try {
      saved(await studioApi.save(next), next.draftEventId);
      setError(null);
    } catch (e) {
      if (e instanceof ApiError && e.message === 'not_castable_draft') {
        // A draft chosen as it went off air: go back to the last saved one
        // and save once more, so the rest of this save (a scene cut) lands.
        const fallback = savedDraft.current === next.draftEventId ? null : savedDraft.current;
        replaceDraft(next.draftEventId, fallback);
        if (!pending.current) {
          try { saved(await studioApi.save({ ...next, draftEventId: fallback }), fallback); } catch { /* the error below stands */ }
        }
        setError('You cannot put that draft on air any more.');
        return;
      }
      setError(e instanceof ApiError && e.message === 'not_castable' ? 'You cannot put that match on air any more.'
        : 'Could not save. Check your connection.');
    }
  }, [replaceDraft]);

  /** Change the state now on screen and save it shortly (or now). */
  const update = useCallback((fn: (s: StudioState) => StudioState, now = false) => {
    setState((cur) => {
      if (!cur) return cur;
      const next = fn(cur);
      pending.current = next;
      if (saveTimer.current) clearTimeout(saveTimer.current);
      saveTimer.current = setTimeout(() => void flush(), now ? 0 : SAVE_DEBOUNCE_MS);
      return next;
    });
  }, [flush]);

  // OBS.
  const [obs, setObs] = useState<ObsClient | null>(null);
  const [obsStatus, setObsStatus] = useState<ObsStatus>('idle');
  const [obsError, setObsError] = useState<string | null>(null);
  const [obsScenes, setObsScenes] = useState<string[]>([]);
  const [obsProgram, setObsProgram] = useState('');
  const [obsSwitch, setObsSwitch] = useState(true);
  const prefs = useMemo(() => {
    try { return JSON.parse(localStorage.getItem(OBS_PREFS) ?? '{}') as { url?: string; password?: string; remember?: boolean }; } catch { return {}; }
  }, []);
  const [obsUrl, setObsUrl] = useState(prefs.url ?? 'ws://localhost:4455');
  const [obsPassword, setObsPassword] = useState(prefs.password ?? '');
  const [obsRemember, setObsRemember] = useState(prefs.remember ?? false);

  const obsConnect = async () => {
    setObsStatus('connecting');
    setObsError(null);
    try {
      const c = await connectObs({
        url: obsUrl, password: obsPassword,
        onProgramScene: (n) => setObsProgram(n),
        onClose: () => { setObs(null); setObsStatus('idle'); setObsError('OBS disconnected.'); },
      });
      setObs(c);
      setObsStatus('connected');
      setObsScenes(await c.sceneList());
      setObsProgram(await c.programScene());
      try {
        localStorage.setItem(OBS_PREFS, JSON.stringify(obsRemember ? { url: obsUrl, password: obsPassword, remember: true } : { url: obsUrl }));
      } catch { /* private window */ }
    } catch (e) {
      setObsStatus('failed');
      setObsError((e as Error).message);
    }
  };
  useEffect(() => () => obs?.close(), [obs]);

  const goScene = useCallback((scene: SceneKey) => {
    update((s) => ({ ...s, scene }), true);
    const name = panel?.obsScenes[scene];
    if (obs && obsSwitch && name && obsScenes.includes(name)) {
      obs.setProgramScene(name).catch((e: Error) => setObsError(e.message));
    }
  }, [update, obs, obsSwitch, obsScenes, panel]);

  // Number keys cut scenes (run of show), unless typing.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const s = SCENES.find((x) => SCENE_HOTKEYS[x] === e.key.toUpperCase());
      if (s) { e.preventDefault(); goScene(s); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [goScene]);

  useEffect(() => {
    if (!desk) return;
    const close = (e: Event) => {
      if (e instanceof KeyboardEvent ? e.key === 'Escape' : !(e.target as Element | null)?.closest?.('.desk__ctl')) setDrawer('none');
    };
    document.addEventListener('mousedown', close);
    document.addEventListener('keydown', close);
    return () => { document.removeEventListener('mousedown', close); document.removeEventListener('keydown', close); };
  }, [desk]);

  if (denied) {
    return (
      <div class="page page--list">
        <PageHeader eyebrow="Casting" title={desk ? 'Caster desk' : 'Caster studio'} />
        <GatePanel
          title="For casters"
          lead="This page is for casters. Ask an admin if you should have it."
          points={[
            'Scene switching and OBS overlays for a live PUG or event match.',
            'Casters see every PUG, and a scrim once both captains invite them.',
          ]}
          links={[{ href: '/live', label: 'Watch live matches' }, { href: '/events', label: 'See events' }]}
        />
      </div>
    );
  }
  if (!panel || !state) return <div class={desk ? 'desk' : 'page page--editor'} />;

  const match = feed?.match ?? null;
  const origin = location.origin;
  const url = (scene: string) => `${origin}/overlay/${scene}?k=${encodeURIComponent(panel.key)}`;

  if (desk) {
    const onAir = match ? `#${match.id} ${match.teams.a.tag} ${match.teams.a.score} - ${match.teams.b.score} ${match.teams.b.tag}` : 'Nothing on air';
    const open = drawer ?? (match ? 'none' : 'match');
    const toggle = (d: 'match' | 'obs') => setDrawer(open === d ? 'none' : d);
    const obsLabel = obsStatus === 'connected' ? (obsProgram || 'Connected') : 'Not connected';
    return (
      <div class="desk">
        {error && <p class="studio__error" role="alert">{error}</p>}
        <div class="desk__ctl studio">
          <ScenePad state={state} goScene={goScene} obsProgram={obsProgram} obsScenes={panel.obsScenes} bare />
          <div class="desk__barbtns">
            <button type="button" class={`desk__barbtn${open === 'match' ? ' is-open' : ''}${match ? '' : ' is-warn'}`} aria-expanded={open === 'match'} onClick={() => toggle('match')}>
              <span>Match</span><b>{onAir}</b>
            </button>
            <button type="button" class={`desk__barbtn${open === 'obs' ? ' is-open' : ''}${obsStatus === 'connected' ? ' is-ok' : ''}`} aria-expanded={open === 'obs'} onClick={() => toggle('obs')}>
              <span>OBS</span><b>{obsLabel}</b>
            </button>
            <a class="desk__barbtn desk__barlink" href="/cast/studio" target="_blank" rel="noopener"><span>Open</span><b>Full studio</b></a>
          </div>
          {open === 'match' && (
            <div class="desk__pop" role="dialog" aria-label="Pick the match on air">
              <OnAir panel={panel} state={state} update={update} onAirId={match?.id ?? state.matchId} connects={connects} />
              <DraftOnAir drafts={panel.drafts ?? []} state={state} update={update} />
              <RoomOnAir rooms={panel.rooms ?? []} state={state} update={update} room={castRoomOf(feed)} />
            </div>
          )}
          {open === 'obs' && (
            <div class="desk__pop" role="dialog" aria-label="OBS">
              <ObsBox
                status={obsStatus} error={obsError} url={obsUrl} setUrl={setObsUrl} password={obsPassword} setPassword={setObsPassword}
                remember={obsRemember} setRemember={setObsRemember}
                connect={obsConnect} disconnect={() => { obs?.close(); setObs(null); setObsStatus('idle'); }}
                scenes={obsScenes} program={obsProgram} wanted={panel.obsScenes} switchOn={obsSwitch} setSwitch={setObsSwitch}
              />
            </div>
          )}
        </div>
        <DeskBody feed={feed} stale={feedStale} room={castRoomOf(feed)} />
      </div>
    );
  }

  return (
    <div class="page page--editor studio">
      <PageHeader eyebrow="Casting" title="Caster studio">
        <p class="muted studio__lede">
          Pick what is on air, cut scenes with the number keys, and point OBS at your overlay links.
          Overlays follow this page within a second. The server connect line for the match on air is under On air.
        </p>
        <div class="studio__actions">
          <a class="btn btn--sm" href="/cast/desk" target="_blank" rel="noopener">Open the caster desk</a>
          <span class="muted">For a second monitor: the scene keys and match picker over live stats (HP numbers, !health, box score, play by play).</span>
        </div>
      </PageHeader>
      {error && <p class="studio__error" role="alert">{error}</p>}
      <Preflight state={state} feed={feed} obsStatus={obsStatus} panel={panel} />
      <div class="studio__grid">
        <div class="studio__col">
          <OnAir panel={panel} state={state} update={update} onAirId={match?.id ?? state.matchId} connects={connects} />
          <DraftOnAir drafts={panel.drafts ?? []} state={state} update={update} />
          <RoomOnAir rooms={panel.rooms ?? []} state={state} update={update} room={castRoomOf(feed)} />
          <ScenePad state={state} goScene={goScene} obsProgram={obsProgram} obsScenes={panel.obsScenes} />
          <Highlights state={state} match={match} update={update} onFire={async (c) => {
            try {
              const r = await studioApi.callout(c);
              setState((s) => (s ? { ...s, callout: r.studio.callout } : s));
            } catch (e) { setError((e as Error).message); }
          }} onClear={async () => {
            try {
              const r = await studioApi.clearCallout();
              setState((s) => (s ? { ...s, callout: r.studio.callout } : s));
            } catch (e) { setError((e as Error).message); }
          }} />
          <LiveToggles state={state} update={update} map={match?.currentMap ?? null} hud={feed?.live?.hud ?? null} />
          <LowerThirdBox state={state} update={update} />
          <CountdownBox state={state} update={update} />
          <TeamsBox state={state} update={update} match={match} />
          <CastersBox state={state} update={update} avatars={feed?.casterAvatars ?? []} />
          <ShowBox state={state} update={update} />
        </div>
        <div class="studio__col studio__col--side">
          <section class="panel studio__preview">
            <h3>Program preview</h3>
            <PreviewFrame feed={feed} state={state} overlayKey={panel.key} />
            <p class="muted studio__hint">
              {match || feed?.draft ? 'What the Program overlay shows right now. Transparent parts show as checkerboard.'
                : 'Nothing is on air, so this is a made-up sample match. OBS shows nothing on the gameplay scene until you pick a match.'}
            </p>
          </section>
          <ObsBox
            status={obsStatus} error={obsError} url={obsUrl} setUrl={setObsUrl} password={obsPassword} setPassword={setObsPassword}
            remember={obsRemember} setRemember={setObsRemember}
            connect={obsConnect} disconnect={() => { obs?.close(); setObs(null); setObsStatus('idle'); }}
            scenes={obsScenes} program={obsProgram} wanted={panel.obsScenes} switchOn={obsSwitch} setSwitch={setObsSwitch}
          />
          <LinksBox url={url} onNewKey={async () => {
            try { const r = await studioApi.newKey(); setPanel((p) => (p ? { ...p, key: r.key } : p)); } catch (e) { setError((e as Error).message); }
          }} />
          <PrepBox matchId={match?.id ?? null} />
          <RunOfShow />
        </div>
      </div>
    </div>
  );
}

type Update = (fn: (s: StudioState) => StudioState, now?: boolean) => void;

/* ---------- pre-flight ---------- */

function Preflight({ state, feed, obsStatus, panel }: { state: StudioState; feed: OverlayFeed | null; obsStatus: ObsStatus; panel: StudioPanel }) {
  const match = feed?.match ?? null;
  const picked = state.matchId !== null || state.bookingId !== null;
  const loading = !match && state.bookingId === null && panel.matches.some((m) => m.id === state.matchId);
  const liveOk = match?.state === 'live' ? (feed?.live ? feed.live.ageMs < 5000 : null) : undefined;
  const items: { label: string; ok: boolean | null; note: string }[] = [
    { label: 'Match on air', ok: match ? true : loading ? null : false, note: !picked ? 'Pick one below' : match ? `#${match.id}` : state.bookingId ? 'Waiting for the first game'
      // Just picked: the feed catches up within a couple of seconds.
      : loading ? 'Loading' : 'Not visible to you' },
    {
      label: 'Live round data', ok: liveOk === undefined ? null : liveOk,
      note: liveOk === undefined ? 'Only while a match is live' : liveOk ? 'Arriving' : 'None yet: between rounds, or the push is off on that server',
    },
    {
      label: 'Progress and items', ok: liveOk ? !!feed?.live?.hud : null,
      note: !liveOk ? 'With live round data' : feed?.live?.hud ? 'Arriving' : 'Not sent: that server runs pug-match older than 0.3.20',
    },
    { label: 'Casters named', ok: state.casters.some((c) => c.name), note: state.casters.filter((c) => c.name).map((c) => c.name).join(', ') || 'Add yourself below' },
    { label: 'OBS', ok: obsStatus === 'connected' ? true : null, note: obsStatus === 'connected' ? 'Connected' : 'Optional: connect to cut OBS scenes from here' },
    { label: 'Countdown', ok: state.countdownTo ? true : null, note: state.countdownTo ? new Date(state.countdownTo).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : 'Not set' },
  ];
  return (
    <ul class="studio__preflight" aria-label="Pre-flight checklist">
      {items.map((i) => (
        <li key={i.label} class={i.ok === true ? 'is-ok' : i.ok === false ? 'is-bad' : 'is-na'}>
          <span class="studio__pf-dot" aria-hidden="true" />
          <span class="studio__pf-label">{i.label}</span>
          <span class="studio__pf-note">{i.note}</span>
        </li>
      ))}
    </ul>
  );
}

/* ---------- on air ---------- */

/** The picker's kind tag: none for a PUG, "Unranked" for an Unranked
 *  game, the stored kind for the rest. */
export function studioKindLabel(kind: string): string | null {
  if (kind === 'pug') return null;
  return kind === 'unranked' ? 'Unranked' : kind;
}

function OnAir({ panel, state, update, onAirId, connects }: {
  panel: StudioPanel; state: StudioState; update: Update; onAirId: number | null; connects: CastMatch[];
}) {
  const join = onAirId !== null ? connects.find((c) => c.id === onAirId) ?? null : null;
  const live = panel.matches.filter((m) => m.state === 'live' || m.state === 'configuring');
  const recent = panel.matches.filter((m) => m.state === 'completed');
  const pickMatch = (id: number | null) => update((s) => ({ ...s, matchId: id, bookingId: null, overrides: { a: {}, b: {} }, bosses: { tank: null, witch: null, map: null } }), true);
  const pickBooking = (id: number) => update((s) => ({ ...s, bookingId: id, matchId: null, overrides: { a: {}, b: {} }, bosses: { tank: null, witch: null, map: null } }), true);
  const row = (m: StudioPanel['matches'][number]) => {
    const on = state.bookingId === null && state.matchId === m.id;
    return (
      <button key={m.id} type="button" class={`studio__pick${on ? ' is-on' : ''}`} style={{ '--tint': campaignTint(m.campaign) } as Record<string, string>}
        onClick={() => pickMatch(on ? null : m.id)} aria-pressed={on}>
        <span class="studio__pick-head">
          <b>#{m.id}</b> {m.campaignName}
          <span class={`studio__state studio__state--${m.state}`}>{m.state === 'configuring' ? 'Setting up' : m.state === 'live' ? 'Live' : 'Ended'}</span>
          {studioKindLabel(m.kind) && <span class="studio__kind">{studioKindLabel(m.kind)}</span>}
        </span>
        <span class="studio__pick-teams">
          <span>{m.teamA.join(', ') || 'Team A'}</span>
          <b class="num">{m.scoreA} - {m.scoreB}</b>
          <span>{m.teamB.join(', ') || 'Team B'}</span>
        </span>
      </button>
    );
  };
  return (
    <section class={`panel${state.matchId === null && state.bookingId === null ? ' studio__onair--empty' : ''}`}>
      <h3>On air</h3>
      {join && (
        <div class="studio__join">
          <p class="eyebrow">Join #{join.id} as a spectator{join.serverName && <> · {join.serverName}</>}</p>
          <CastConnect m={join} />
          <p class="muted cast__hint">Stay on Spectators: anyone on a side when the match goes live is rostered and scored.</p>
        </div>
      )}
      {state.matchId === null && state.bookingId === null && (
        <p class="studio__pickme" role="status">
          <b>No match on air.</b> Pick one below. Until you do, the overlays have nothing to show and the gameplay scene stays empty.
        </p>
      )}
      {live.length === 0 && panel.bookings.length === 0 && recent.length === 0 && (
        <p class="muted">Nothing to cast yet. PUGs show up as soon as a queue pops; scrims show when both captains invite you.</p>
      )}
      {live.length > 0 && <div class="studio__picks">{live.map(row)}</div>}
      {panel.bookings.length > 0 && (
        <>
          <p class="eyebrow studio__sub">Scrims you were invited to (follows each game)</p>
          <div class="studio__picks">
            {panel.bookings.map((b) => {
              const on = state.bookingId === b.id;
              return (
                <button key={b.id} type="button" class={`studio__pick${on ? ' is-on' : ''}`} onClick={() => (on ? pickMatch(null) : pickBooking(b.id))} aria-pressed={on}>
                  <span class="studio__pick-head"><b>{b.sideA}</b> vs <b>{b.sideB}</b><span class="studio__kind">{b.purpose}</span></span>
                  <span class="studio__pick-teams"><span>{new Date(b.startsAt).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' })}</span><span>{b.latestMatchId ? `Game #${b.latestMatchId}` : 'No game yet'}</span></span>
                </button>
              );
            })}
          </div>
        </>
      )}
      {recent.length > 0 && (
        <>
          <p class="eyebrow studio__sub">Ended in the last six hours</p>
          <div class="studio__picks">{recent.map(row)}</div>
        </>
      )}
    </section>
  );
}

const DRAFT_STATUS_LABEL: Record<StudioPickDraft['status'], string> = { ready: 'Not started', running: 'Picking', paused: 'Paused', done: 'Done' };
const DRAFT_STATUS_CLASS: Record<StudioPickDraft['status'], string> = { ready: 'configuring', running: 'live', paused: 'configuring', done: 'completed' };

/** The live draft the overlays follow (drafts plan D2b2 Ruling 1): separate
 *  from the match on air, so a show can cut between the two. */
export function DraftOnAir({ drafts, state, update }: { drafts: StudioPickDraft[]; state: StudioState; update: Update }) {
  const pick = (id: number | null) => update((s) => ({ ...s, draftEventId: id }), true);
  // A saved draft that left the list (cancelled, or past its six hours):
  // the overlays already show nothing for it, and Clear lets it go.
  const gone = state.draftEventId !== null && !drafts.some((d) => d.id === state.draftEventId);
  return (
    <section class="panel">
      <h3>Draft on air</h3>
      {gone && (
        <div class="studio__pick studio__pick--off">
          <span class="studio__pick-head">
            <b>Saved draft</b>
            <span class="studio__state">Off air</span>
          </span>
          <button type="button" class="btn btn--ghost btn--sm" onClick={() => pick(null)}>Clear</button>
        </div>
      )}
      {drafts.length === 0 ? (
        <p class="muted">No live draft to follow. A draft shows here once its cut is published and staff choose Let captains pick.</p>
      ) : (
        <div class="studio__picks">
          {drafts.map((d) => {
            const on = state.draftEventId === d.id;
            return (
              <button key={d.id} type="button" class={`studio__pick${on ? ' is-on' : ''}`} onClick={() => pick(on ? null : d.id)} aria-pressed={on}>
                <span class="studio__pick-head">
                  <b>{d.name}</b>
                  <span class={`studio__state studio__state--${DRAFT_STATUS_CLASS[d.status]}`}>{DRAFT_STATUS_LABEL[d.status]}</span>
                </span>
                <span class="studio__pick-count">{`${d.picks} of ${d.totalPicks} picks`}</span>
              </button>
            );
          })}
        </div>
      )}
      <label class="studio__toggle">
        <input type="checkbox" checked={state.draftStrip}
          onChange={(e) => { const v = e.currentTarget.checked; update((s) => ({ ...s, draftStrip: v }), true); }} />
        <span>Announce each pick with a strip over the other scenes (Program link)</span>
      </label>
      <p class="muted studio__hint">Cut to Draft board (B) or On the clock (C). Each new pick is revealed with a card on those two scenes by itself.</p>
    </section>
  );
}

/** The tournament room the room scene and the series math follow (owner
 *  2026-11-22): picked on its own, since the veto runs before the match has
 *  a booking. With none picked, the room of the followed booking is used. */
export function RoomOnAir({ rooms, state, update, room }: { rooms: StudioPickRoom[]; state: StudioState; update: Update; room: MatchRoomView | null }) {
  const pick = (id: number | null) => update((s) => ({ ...s, roomMatchId: id }), true);
  const gone = state.roomMatchId !== null && !rooms.some((r) => r.id === state.roomMatchId);
  const live = rooms.filter((r) => !r.finished);
  const done = rooms.filter((r) => r.finished);
  const row = (r: StudioPickRoom) => {
    const on = state.roomMatchId === r.id;
    return (
      <button key={r.id} type="button" class={`studio__pick${on ? ' is-on' : ''}`} onClick={() => pick(on ? null : r.id)} aria-pressed={on}>
        <span class="studio__pick-head">
          <b>{r.a}</b> vs <b>{r.b}</b>
          <span class={`studio__state studio__state--${r.finished ? 'completed' : r.phase === 'live' ? 'live' : 'configuring'}`}>{PHASE_TEXT[r.phase]}</span>
        </span>
        <span class="studio__pick-count">{`${r.eventName} · ${r.roundLabel}`}</span>
      </button>
    );
  };
  return (
    <section class="panel">
      <h3>Tournament room</h3>
      {gone && (
        <div class="studio__pick studio__pick--off">
          <span class="studio__pick-head"><b>Saved room</b><span class="studio__state">Off air</span></span>
          <button type="button" class="btn btn--ghost btn--sm" onClick={() => pick(null)}>Clear</button>
        </div>
      )}
      {rooms.length === 0 ? (
        <p class="muted">No tournament room to follow. A room shows here once both teams are known and its stage is live.</p>
      ) : (
        <>
          {live.length > 0 && <div class="studio__picks">{live.map(row)}</div>}
          {done.length > 0 && (
            <>
              <p class="eyebrow studio__sub">Finished in the last six hours</p>
              <div class="studio__picks">{done.map(row)}</div>
            </>
          )}
        </>
      )}
      {state.roomMatchId === null && room && <p class="muted studio__hint">Following the room of the booking on air. Pick one above to follow another.</p>}
      {room && <SeriesBox room={room} />}
      <p class="muted studio__hint">Cut to Tournament room (V) for the veto, the picked campaigns, sides and the series score, live.</p>
    </section>
  );
}

/* ---------- scenes ---------- */

function ScenePad({ state, goScene, obsProgram, obsScenes, bare = false }: {
  state: StudioState; goScene: (s: SceneKey) => void; obsProgram: string; obsScenes: Record<string, string>; bare?: boolean;
}) {
  const pad = (
      <div class="studio__scenes">
        {SCENES.map((s) => {
          const on = state.scene === s;
          const inObs = obsProgram && obsScenes[s] === obsProgram;
          return (
            <button key={s} type="button" class={`studio__scene${on ? ' is-on' : ''}`} onClick={() => goScene(s)} aria-pressed={on}>
              <kbd>{SCENE_HOTKEYS[s]}</kbd>
              <span>{SCENE_LABELS[s]}</span>
              {inObs && <em>OBS</em>}
            </button>
          );
        })}
      </div>
  );
  if (bare) return pad;
  return (
    <section class="panel">
      <h3>Scenes</h3>
      {pad}
    </section>
  );
}

/* ---------- highlights ---------- */

function Highlights({ state, match, update, onFire, onClear }: {
  state: StudioState; match: CastMatchView | null; update: Update;
  onFire: (c: { title: string; text: string; team: 'a' | 'b' | null }) => void; onClear: () => void;
}) {
  const [title, setTitle] = useState('');
  const [text, setText] = useState('');
  const [team, setTeam] = useState<'a' | 'b' | null>(null);
  const events = (match?.events ?? []).filter((e) => CALLOUT_KINDS[e.kind]);
  const showing = state.callout && Date.now() - Date.parse(state.callout.at) < 8000;
  return (
    <section class="panel">
      <h3>Highlights</h3>
      <p class="muted studio__hint">
        A card on the gameplay scene for eight seconds. Fire one by hand, or switch on auto-fire and the overlay fires the
        kinds ticked below as they happen, one at a time (skeets and biles wait five seconds so a run goes up once, at its final
        count). A card you fire by hand always goes first.
      </p>
      <div class="studio__form studio__row3">
        <label class="studio__toggle studio__toggle--inline">
          <input type="checkbox" checked={state.autoCallouts.on}
            onChange={(e) => { const on = e.currentTarget.checked; update((s) => ({ ...s, autoCallouts: { ...s.autoCallouts, on } }), true); }} />
          <span><b>Auto-fire</b></span>
        </label>
        <select value={state.calloutSize} aria-label="Card size" onChange={(e) => { const v = e.currentTarget.value === 'normal' ? 'normal' : 'compact'; update((s) => ({ ...s, calloutSize: v }), true); }}>
          <option value="compact">Card size: compact</option>
          <option value="normal">Card size: big</option>
        </select>
      </div>
      <div class={`studio__kinds${state.autoCallouts.on ? '' : ' is-off'}`} role="group" aria-label="Kinds auto-fire fires">
          {Object.entries(CALLOUT_KIND_LABELS).map(([k, label]) => (
            <label key={k} class={`studio__kind${state.autoCallouts.kinds.includes(k) ? ' is-on' : ''}`}>
              <input type="checkbox" checked={state.autoCallouts.kinds.includes(k)} disabled={!state.autoCallouts.on}
                onChange={(e) => {
                  const on = e.currentTarget.checked;
                  update((s) => ({ ...s, autoCallouts: { ...s.autoCallouts, kinds: on ? [...s.autoCallouts.kinds.filter((x) => x !== k), k] : s.autoCallouts.kinds.filter((x) => x !== k) } }), true);
                }} />
              {label}
            </label>
          ))}
      </div>
      {/* A fixed-height list: new events scroll in without pushing the page. */}
      {events.length > 0 ? (
        <ul class="studio__events">
          {events.slice(0, 8).map((e) => {
            const c = CALLOUT_KINDS[e.kind]!(e);
            return (
              <li key={e.seq} class={`studio__event studio__event--${sideOfEvent(e.kind)}`}>
                <span><b>{c.title}</b> {c.text}</span>
                <button type="button" class="btn btn--sm" onClick={() => onFire({ ...c, team: e.actorTeam })}>Fire</button>
              </li>
            );
          })}
        </ul>
      ) : <p class="muted studio__events studio__events--none">Live events show here while a match is on air.</p>}
      <div class="studio__form studio__callout">
        <input value={title} maxLength={24} placeholder="Title, e.g. Clutch" onInput={(e) => setTitle(e.currentTarget.value)} aria-label="Callout title" />
        <input value={text} maxLength={100} placeholder="Line under it" onInput={(e) => setText(e.currentTarget.value)} aria-label="Callout text" />
        <select value={team ?? ''} onChange={(e) => setTeam((e.currentTarget.value || null) as 'a' | 'b' | null)} aria-label="Team colour">
          <option value="">No team</option>
          <option value="a">{match?.teams.a.name ?? 'Team A'}</option>
          <option value="b">{match?.teams.b.name ?? 'Team B'}</option>
        </select>
        <button type="button" class="btn btn--sm" disabled={!title.trim()} onClick={() => { onFire({ title: title.trim(), text: text.trim(), team }); }}>Fire</button>
        <button type="button" class="btn btn--ghost btn--sm" disabled={!showing} onClick={onClear} title="Take the card off air">Clear</button>
      </div>
    </section>
  );
}

/* ---------- toggles ---------- */

function LiveToggles({ state, update, map, hud }: { state: StudioState; update: Update; map: string | null; hud: LiveHud | null }) {
  const stale = state.bosses.map !== null && map !== null && state.bosses.map !== map;
  const tank = stale ? null : state.bosses.tank;
  const witch = stale ? null : state.bosses.witch;
  const num = (v: string): number | null => {
    if (v.trim() === '') return null;
    const n = Math.round(Number(v));
    return Number.isFinite(n) && n >= 0 && n <= 100 ? n : null;
  };
  return (
    <section class="panel">
      <h3>Gameplay overlay</h3>
      <div class="studio__form studio__row3">
        <label>Style
          <select value={state.hudStyle} onChange={(e) => { const v = e.currentTarget.value as StudioState['hudStyle']; update((s) => ({ ...s, hudStyle: v }), true); }}>
            {HUD_STYLES.map((h) => <option key={h} value={h}>{HUD_STYLE_LABELS[h]}</option>)}
          </select>
        </label>
        {state.hudStyle === 'scorebug' && (
          <label>Scorebug at
            <select value={state.scorebugAt} onChange={(e) => { const v = e.currentTarget.value === 'bottom' ? 'bottom' : 'top'; update((s) => ({ ...s, scorebugAt: v }), true); }}>
              <option value="top">Top centre</option>
              <option value="bottom">Bottom centre</option>
            </select>
          </label>
        )}
      </div>
      {state.hudStyle === 'frame' && <FrameRectsBox state={state} update={update} />}
      <p class="muted studio__hint">
        Each live element has its own switch. A spectator already sees the survivor cards in the game's bottom band, so survivor rows
        are for SourceTV or a clean feed only; the infected, the tank's health and the boss points the game never shows a spectator.
      </p>
      <div class="studio__toggles">
        {ELEMENT_INFO.map((el) => (
          <label key={el.key} class="studio__toggle">
            <input type="checkbox" checked={state.elements[el.key]}
              onChange={(e) => { const on = e.currentTarget.checked; update((s) => ({ ...s, elements: { ...s.elements, [el.key]: on } }), true); }} />
            <span><b>{el.label}</b><em>{el.help}</em></span>
          </label>
        ))}
      </div>
      <p class="eyebrow studio__sub">Boss points</p>
      <p class="muted studio__hint">
        {hud && (hud.tank !== null || hud.witch !== null)
          ? 'The server reports the boss points. Type a number only to override it for this map.'
          : 'The server fills these in when it reports them (pug-match 0.3.20 or later). Until then, type them.'}
      </p>
      <div class="studio__form studio__row3">
        <label>Tank %<input inputMode="numeric" value={tank ?? ''} placeholder={hud?.tank != null ? (hud.tank === 0 ? 'None' : String(hud.tank)) : '-'}
          onInput={(e) => { const v = num(e.currentTarget.value); update((s) => ({ ...s, bosses: { tank: v, witch: stale ? null : s.bosses.witch, map } })); }} /></label>
        <label>Witch %<input inputMode="numeric" value={witch ?? ''} placeholder={hud?.witch != null ? (hud.witch === 0 ? 'None' : hud.witch === -2 ? 'Party' : String(hud.witch)) : '-'}
          onInput={(e) => { const v = num(e.currentTarget.value); update((s) => ({ ...s, bosses: { witch: v, tank: stale ? null : s.bosses.tank, map } })); }} /></label>
      </div>
    </section>
  );
}

/** Frame mode's holes, in overlay pixels (1920 x 1080): the survivor cards
 *  in the spectator's bottom band, and optionally an infected panel. */
function FrameRectsBox({ state, update }: { state: StudioState; update: Update }) {
  const set = (side: 'survivor' | 'infected', k: 'x' | 'y' | 'w' | 'h', v: string) => {
    const n = Math.round(Number(v));
    if (!Number.isFinite(n)) return;
    update((s) => {
      const cur = side === 'survivor' ? s.frame.survivor : s.frame.infected ?? DEFAULT_INFECTED_RECT;
      return { ...s, frame: { ...s.frame, [side]: { ...cur, [k]: n } } };
    });
  };
  const rect = (side: 'survivor' | 'infected', r: { x: number; y: number; w: number; h: number }) => (
    <div key={side} class="studio__form studio__rect">
      <span class="eyebrow">{side === 'survivor' ? 'Survivor cards' : 'Infected panel'}</span>
      {(['x', 'y', 'w', 'h'] as const).map((k) => (
        <label key={k}>{k.toUpperCase()}<input inputMode="numeric" value={r[k]} onInput={(e) => set(side, k, e.currentTarget.value)} /></label>
      ))}
    </div>
  );
  const hudPick = (
    <div class="studio__form">
      <label>Caster's game HUD
        <select value={state.frame.hud} onChange={(e) => { const v = e.currentTarget.value === 'cast' ? 'cast' : 'stock'; update((s) => ({ ...s, frame: { ...s.frame, hud: v } }), true); }}>
          <option value="stock">Stock spectator (survivor cards in the bottom band)</option>
          <option value="cast">Riverside cast HUD (team board across the top)</option>
        </select>
      </label>
    </div>
  );
  if (state.frame.hud === 'cast') {
    return (
      <div class="studio__frames">
        {hudPick}
        <p class="muted studio__hint">
          The overlay covers the cast HUD's two top wings with its own rows in the same look, adding the HP numbers the game
          cannot show: survivors top left, infected top right, with each team's name and score under its wing. The game's
          score box in the middle stays visible; progress and the tank sit under it. Needs the game at 16:9, captured to fill
          the 1920 x 1080 canvas, with the board up (cast.cfg opens it).
        </p>
      </div>
    );
  }
  return (
    <div class="studio__frames">
      {hudPick}
      <p class="muted studio__hint">
        Where the game draws its team panels, in overlay pixels (1920 x 1080). A spectator gets the survivor cards in the bottom band;
        the infected show in the free right part of that band, drawn by the overlay.
      </p>
      {rect('survivor', state.frame.survivor)}
      {state.frame.infected && rect('infected', state.frame.infected)}
      <label class="studio__toggle studio__toggle--small">
        <input type="checkbox" checked={state.frame.infected !== null}
          onChange={(e) => { const on = e.currentTarget.checked; update((s) => ({ ...s, frame: { ...s.frame, infected: on ? DEFAULT_INFECTED_RECT : null } }), true); }} />
        <span>Frame an infected panel too (only with a caster HUD that shows one)</span>
      </label>
    </div>
  );
}

function LowerThirdBox({ state, update }: { state: StudioState; update: Update }) {
  const lt = state.lowerThird;
  return (
    <section class="panel">
      <h3>Lower third</h3>
      <div class="studio__form">
        <input value={lt.title} maxLength={80} placeholder="Title" aria-label="Lower third title"
          onInput={(e) => { const v = e.currentTarget.value; update((s) => ({ ...s, lowerThird: { ...s.lowerThird, title: v } })); }} />
        <input value={lt.text} maxLength={140} placeholder="Text" aria-label="Lower third text"
          onInput={(e) => { const v = e.currentTarget.value; update((s) => ({ ...s, lowerThird: { ...s.lowerThird, text: v } })); }} />
        <button type="button" class={`btn btn--sm studio__ltbtn${lt.show ? '' : ' btn--ghost'}`}
          onClick={() => update((s) => ({ ...s, lowerThird: { ...s.lowerThird, show: !s.lowerThird.show } }), true)}>
          {lt.show ? 'Hide' : 'Show'}
        </button>
      </div>
    </section>
  );
}

function CountdownBox({ state, update }: { state: StudioState; update: Update }) {
  const set = (min: number) => update((s) => ({ ...s, countdownTo: new Date(Date.now() + min * 60_000).toISOString() }), true);
  return (
    <section class="panel">
      <h3>Countdown</h3>
      <p class="muted studio__hint">Shown on Starting soon and Be right back.</p>
      <div class="studio__chips">
        {[2, 5, 10, 15, 30].map((m) => <button key={m} type="button" class="chip" onClick={() => set(m)}>{m} min</button>)}
        <button type="button" class="btn btn--ghost btn--sm" disabled={!state.countdownTo} onClick={() => update((s) => ({ ...s, countdownTo: null }), true)}>Clear</button>
        <span class="muted studio__cdat">{state.countdownTo ? `Counting to ${new Date(state.countdownTo).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}` : 'Not set'}</span>
      </div>
    </section>
  );
}

function TeamsBox({ state, update, match }: { state: StudioState; update: Update; match: CastMatchView | null }) {
  const setO = (t: 'a' | 'b', patch: Partial<TeamOverride>) =>
    update((s) => {
      const o: TeamOverride = { ...s.overrides[t], ...patch };
      for (const k of Object.keys(o) as (keyof TeamOverride)[]) if (o[k] === undefined || o[k] === '') delete o[k];
      return { ...s, overrides: { ...s.overrides, [t]: o } };
    });
  return (
    <section class="panel">
      <h3>Teams</h3>
      <p class="muted studio__hint">An override wins over live data until you clear it.</p>
      {(['a', 'b'] as const).map((t) => {
        const o = state.overrides[t];
        const live = match?.teams[t];
        const any = Object.keys(o).length > 0;
        return (
          <div key={t} class="studio__team">
            <span class="studio__team-key" style={{ background: o.color ?? live?.color ?? '#555' }}>{t.toUpperCase()}</span>
            <input value={o.name ?? ''} placeholder={live?.name ?? `Team ${t.toUpperCase()}`} maxLength={40} aria-label={`Team ${t} name`}
              class={o.name !== undefined ? 'is-over' : ''} onInput={(e) => setO(t, { name: e.currentTarget.value || undefined })} />
            <input value={o.tag ?? ''} placeholder={live?.tag ?? t.toUpperCase()} maxLength={8} aria-label={`Team ${t} tag`} class={`studio__tag${o.tag !== undefined ? ' is-over' : ''}`}
              onInput={(e) => setO(t, { tag: e.currentTarget.value || undefined })} />
            <input type="color" value={o.color ?? live?.color ?? '#5b8fd9'} aria-label={`Team ${t} colour`}
              onInput={(e) => setO(t, { color: e.currentTarget.value })} />
            <input inputMode="numeric" value={o.score ?? ''} placeholder={String(live?.score ?? 0)} aria-label={`Team ${t} score override`}
              class={`studio__score${o.score !== undefined ? ' is-over' : ''}`}
              onInput={(e) => { const v = e.currentTarget.value.trim(); const n = Number(v); setO(t, { score: v === '' || !Number.isInteger(n) || n < 0 ? undefined : n }); }} />
            {any && <button type="button" class="btn btn--ghost btn--sm" onClick={() => update((s) => ({ ...s, overrides: { ...s.overrides, [t]: {} } }), true)}>Clear</button>}
          </div>
        );
      })}
    </section>
  );
}

function CastersBox({ state, update, avatars }: { state: StudioState; update: Update; avatars: (string | null)[] }) {
  const set = (i: number, patch: Partial<StudioState['casters'][number]>) =>
    update((s) => ({ ...s, casters: s.casters.map((c, j) => (j === i ? { ...c, ...patch } : c)) }));
  return (
    <section class="panel">
      <h3>Casters</h3>
      <p class="muted studio__hint">
        A cam link (VDO.Ninja view link or similar) is placed in its frame by the OBS scene collection. No camera? Leave the link
        empty and the frame shows the caster's avatar, matched to their site account by Twitch handle or name. Tick Cam in OBS
        if you add their camera to OBS yourself.
      </p>
      {state.casters.map((c, i) => (
        <div key={i} class="studio__form studio__caster">
          <input value={c.name} maxLength={40} placeholder="Name" aria-label={`Caster ${i + 1} name`} onInput={(e) => set(i, { name: e.currentTarget.value })} />
          <input value={c.handle} maxLength={40} placeholder="@handle" aria-label={`Caster ${i + 1} handle`} onInput={(e) => set(i, { handle: e.currentTarget.value })} />
          <input value={c.camUrl} maxLength={500} placeholder="Cam link (optional)" aria-label={`Caster ${i + 1} cam link`} onInput={(e) => set(i, { camUrl: e.currentTarget.value })} />
          <label class="studio__toggle studio__toggle--inline studio__owncam">
            <input type="checkbox" checked={c.ownCam} onChange={(e) => { const on = e.currentTarget.checked; set(i, { ownCam: on }); }} />
            <span><b>Cam in OBS</b></span>
          </label>
          <button type="button" class="btn btn--ghost btn--sm" onClick={() => update((s) => ({ ...s, casters: s.casters.filter((_, j) => j !== i) }), true)}>Remove</button>
          {!c.camUrl && !c.ownCam && c.name && (
            <span class="studio__nocam muted">
              {avatars[i] ? <><img src={avatars[i]!} alt="" referrerpolicy="no-referrer" /> No camera: avatar shown</> : 'No camera: no account matched, initial shown'}
            </span>
          )}
        </div>
      ))}
      {state.casters.length < MAX_CASTERS && (
        <button type="button" class="btn btn--ghost btn--sm" onClick={() => update((s) => ({ ...s, casters: [...s.casters, { name: '', handle: '', camUrl: '', ownCam: false }] }), true)}>Add caster</button>
      )}
    </section>
  );
}

function ShowBox({ state, update }: { state: StudioState; update: Update }) {
  return (
    <section class="panel">
      <h3>Show</h3>
      <div class="studio__form studio__row3">
        <label>Title<input value={state.title} maxLength={80} onInput={(e) => { const v = e.currentTarget.value; update((s) => ({ ...s, title: v })); }} /></label>
        <label>Subtitle<input value={state.subtitle} maxLength={80} placeholder="e.g. Friday night PUGs" onInput={(e) => { const v = e.currentTarget.value; update((s) => ({ ...s, subtitle: v })); }} /></label>
        <label>Theme
          <select value={state.theme} onChange={(e) => { const v = e.currentTarget.value as StudioState['theme']; update((s) => ({ ...s, theme: v }), true); }}>
            {THEMES.map((t) => <option key={t} value={t}>{THEME_LABELS[t]}</option>)}
          </select>
        </label>
      </div>
    </section>
  );
}

/* ---------- side column ---------- */

/**
 * The program overlay at 1920x1080, scaled to the column's width. Drawn
 * inline from the panel's own feed rather than in an iframe: the site sends
 * X-Frame-Options DENY on every page, which would blank a framed overlay.
 */
function PreviewFrame({ feed, state, overlayKey }: { feed: OverlayFeed | null; state: StudioState; overlayKey: string }) {
  const box = useRef<HTMLDivElement>(null);
  const [scale, setScale] = useState(0.28);
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const el = box.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => setScale(el.clientWidth / 1920));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(t);
  }, []);
  useEffect(() => { setOverlayKey(overlayKey); }, [overlayKey]);
  // Nothing on air: a labelled sample, with the panel's own state, so every
  // scene can be set up before a match exists.
  // Ruling 12: the sample only when neither a match nor a draft is on air.
  const sample = !feed?.match && !feed?.draft;
  const shown = sample ? sampleFeed(state, now) : feed;
  return (
    <div class="studio__frame" ref={box}>
      <div class="studio__stage" style={{ transform: `scale(${scale})` }}>
        {shown && <Overlay which="program" feed={shown} now={sample ? now : now + (shown.serverNow - feedAt(shown))} />}
      </div>
      {sample && <span class="studio__sample">Sample: nothing on air</span>}
    </div>
  );
}

/** When the panel received a feed, for the server clock offset. */
const receivedAt = new WeakMap<OverlayFeed, number>();
function feedAt(f: OverlayFeed): number {
  let t = receivedAt.get(f);
  if (t === undefined) { t = Date.now(); receivedAt.set(f, t); }
  return t;
}

function ObsBox(p: {
  status: ObsStatus; error: string | null; url: string; setUrl: (v: string) => void; password: string; setPassword: (v: string) => void;
  remember: boolean; setRemember: (v: boolean) => void; connect: () => void; disconnect: () => void;
  scenes: string[]; program: string; wanted: Record<string, string>; switchOn: boolean; setSwitch: (v: boolean) => void;
}) {
  const missing = Object.values(p.wanted).filter((n) => !p.scenes.includes(n));
  return (
    <section class="panel">
      <h3>OBS</h3>
      <ol class="studio__steps">
        <li>
          <p class="studio__step-title">Get the scenes</p>
          <p class="muted studio__hint">OBS: Scene Collection, Import, pick the file. Every scene is a browser source on your own links.</p>
          <p class="studio__dl"><a class="btn btn--ghost btn--sm" href="/api/cast/studio/obs-collection" download>Download OBS scene collection</a></p>
        </li>
        <li>
          <p class="studio__step-title">Connect <span class="muted">(optional)</span></p>
          {p.status !== 'connected' ? (
            <>
              <p class="muted studio__hint">In OBS: Tools, WebSocket Server Settings, enable it and copy the password.</p>
              <div class="studio__form">
                <input value={p.url} onInput={(e) => p.setUrl(e.currentTarget.value)} aria-label="OBS WebSocket address" />
                <input type="password" value={p.password} placeholder="Password" onInput={(e) => p.setPassword(e.currentTarget.value)} aria-label="OBS WebSocket password" />
                <button type="button" class="btn btn--sm" disabled={p.status === 'connecting'} onClick={p.connect}>{p.status === 'connecting' ? 'Connecting' : 'Connect'}</button>
              </div>
              <label class="studio__toggle studio__toggle--small"><input type="checkbox" checked={p.remember} onChange={(e) => p.setRemember(e.currentTarget.checked)} /><span>Remember the password on this computer</span></label>
            </>
          ) : (
            <>
              <p class="studio__obs-ok">Connected. Program: <b>{p.program || 'unknown'}</b></p>
              {missing.length > 0 && <p class="muted studio__hint">Missing in OBS: {missing.join(', ')}. Import the scene collection above to get them.</p>}
              <button type="button" class="btn btn--ghost btn--sm" onClick={p.disconnect}>Disconnect</button>
            </>
          )}
        </li>
        <li>
          <p class="studio__step-title">Cut scenes from here</p>
          {p.status === 'connected'
            ? <label class="studio__toggle studio__toggle--small"><input type="checkbox" checked={p.switchOn} onChange={(e) => p.setSwitch(e.currentTarget.checked)} /><span>Cut the matching OBS scene when I pick a scene here</span></label>
            : <p class="muted studio__hint">Once connected, picking a scene on this page can cut the same scene in OBS.</p>}
        </li>
      </ol>
      {p.error && <p class="studio__error">{p.error}</p>}
    </section>
  );
}

function LinksBox({ url, onNewKey }: { url: (scene: string) => string; onNewKey: () => void }) {
  const [copied, setCopied] = useState<string | null>(null);
  const copy = async (k: string) => {
    try { await navigator.clipboard.writeText(url(k)); setCopied(k); setTimeout(() => setCopied(null), 1500); } catch { /* select by hand */ }
  };
  const all = ['program', ...SCENES, ...LAYERS] as const;
  return (
    <section class="panel">
      <h3>Overlay links</h3>
      <p class="muted studio__hint">1920 x 1080 browser sources. Program follows this page; the others are one scene each. Keep these private: anyone with a link sees your feed.</p>
      <ul class="studio__links studio__links--cards">
        {all.map((k) => (
          <li key={k} class={k === 'program' ? 'is-program' : undefined}>
            <span>{k === 'program' ? 'Program (follows you)' : SCENE_LABELS[k]}</span>
            <button type="button" class="btn btn--ghost btn--sm" onClick={() => void copy(k)}>{copied === k ? 'Copied' : 'Copy'}</button>
          </li>
        ))}
      </ul>
      <p class="muted studio__hint">Program already reveals each pick, so a Pick reveal layer on top of Program shows it twice.</p>
      <button type="button" class="btn btn--ghost btn--sm" onClick={onNewKey}>New links (old ones stop working)</button>
    </section>
  );
}

function PrepBox({ matchId }: { matchId: number | null }) {
  const [sheet, setSheet] = useState<PrepSheet | null>(null);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    setSheet(null);
    if (!open || matchId === null) return;
    const ctl = new AbortController();
    studioApi.prep(matchId, ctl.signal).then(setSheet).catch(() => {});
    return () => ctl.abort();
  }, [matchId, open]);
  return (
    <section class="panel">
      <h3>Prep sheet</h3>
      {matchId === null ? <p class="muted">Put a match on air to see its prep sheet.</p> : !open ? (
        <button type="button" class="btn btn--ghost btn--sm" onClick={() => setOpen(true)}>Open prep sheet</button>
      ) : !sheet ? <p class="muted">Loading</p> : (
        <div class="studio__prep">
          {(['a', 'b'] as const).map((t) => (
            <div key={t}>
              <p class="eyebrow">Team {t.toUpperCase()}</p>
              {sheet.players.filter((p) => p.team === t).map((p) => (
                <div key={p.steamid} class="studio__prep-p">
                  <p><b>{p.name}</b> <span class="muted">{p.matches} PUGs</span> <span class="studio__form-dots">{p.form.map((f, i) => <i key={i} class={`f-${f}`}>{f}</i>)}</span></p>
                  <p class="muted">Per PUG: {p.avg.sidmg} SI dmg, {p.avg.ck} commons, {p.avg.skeets} skeets, {p.avg.dps} DPs, {p.avg.tankDmg} tank dmg</p>
                  {p.best.length > 0 && <p class="muted">Best: {p.best.map((b) => `${b.value} ${b.label.toLowerCase()} (#${b.matchId})`).join(', ')}</p>}
                  {p.campaigns.length > 0 && <p class="muted">Most played: {p.campaigns.map((c) => `${c.name} ${c.won}/${c.played}`).join(', ')}</p>}
                </div>
              ))}
            </div>
          ))}
          {sheet.rivalries.length > 0 && (
            <div>
              <p class="eyebrow">Head to head</p>
              {sheet.rivalries.map((r, i) => <p key={i}>{r.a} vs {r.b}: met {r.met} times, {r.a} won {r.aWon}</p>)}
            </div>
          )}
          {sheet.duos.length > 0 && (
            <div>
              <p class="eyebrow">Duos</p>
              {sheet.duos.map((d, i) => <p key={i}>{d.a} and {d.b}: {d.together} PUGs together, won {d.won}</p>)}
            </div>
          )}
        </div>
      )}
    </section>
  );
}

function RunOfShow() {
  return (
    <section class="panel studio__ros">
      <h3>Run of show</h3>
      <ol>
        <li><kbd>1</kbd> Starting soon with a countdown</li>
        <li><kbd>2</kbd> Casters on cam, introduce the match</li>
        <li><kbd>6</kbd> Lineups, talk through the rosters (prep sheet)</li>
        <li><kbd>4</kbd> Map intro before each chapter</li>
        <li><kbd>3</kbd> Gameplay; fire highlights as they happen</li>
        <li><kbd>R</kbd> Round results between halves and maps, then <kbd>5</kbd> Chapter scores</li>
        <li><kbd>8</kbd> Be right back for pauses</li>
        <li><kbd>7</kbd> Match stats, then <kbd>9</kbd> Winner</li>
        <li><kbd>0</kbd> Ending</li>
      </ol>
      <p class="muted studio__hint">Number keys cut scenes anywhere on this page except while typing.</p>
    </section>
  );
}
