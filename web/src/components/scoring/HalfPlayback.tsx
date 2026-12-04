import { useEffect, useRef, useState } from 'preact/hooks';
import { Choice } from './Choice';
import { HalfChart } from './HalfChart';
import {
  SCENARIOS, caption, maximaOf, simulate,
  type Scenario, type Snapshot, type Surv,
} from './halfModel';
import { useHrRulesInScope } from '../../hooks/useHrRules';

/** "A half, played out": one map from saferoom to saferoom with the team
 *  moving along it, a tank partway, and the three ways to earn filling as
 *  it goes. A play button runs it in PLAY_MS; the scrubber is a real range
 *  input. With reduced motion it never plays by itself and opens on the
 *  finished half (the scrubber and play button still work). */

export const PLAY_MS = 12_000;
const STEPS = 1000;

const n = (v: number) => v.toLocaleString('en-US');

export function prefersReducedMotion(): boolean {
  try { return window.matchMedia('(prefers-reduced-motion: reduce)').matches; } catch { return false; }
}

/** Who is up, down and dead, in words. */
export function teamWords(snap: Pick<Snapshot, 'alive' | 'up'>): string {
  const down = snap.alive - snap.up;
  const dead = 4 - snap.alive;
  const bits = [`${snap.up} up`];
  if (down) bits.push(`${down} down`);
  if (dead) bits.push(`${dead} dead`);
  return bits.join(', ');
}

function stateAt(sc: Scenario, t: number): Surv['state'][] {
  // The survivor dots follow the keyframe the team last passed.
  let i = 0;
  while (i + 1 < sc.frames.length && sc.frames[i + 1].t <= t) i++;
  return sc.frames[i].team.map((x) => x.state);
}

function Strip({ sc, snap }: { sc: Scenario; snap: Snapshot }) {
  const tankFrom = sc.frames[sc.tank.from];
  const tankTo = sc.frames[sc.tank.to];
  const started = snap.t >= tankFrom.t;
  const killed = sc.tank.killed && snap.t >= tankTo.t;
  const pos = snap.pos * 100;
  const states = stateAt(sc, snap.t);
  const tankText = !started ? 'Tank ahead'
    : killed ? 'Tank dead'
    : `Tank ${Math.round((snap.tank ?? 1) * 100)}% health`;
  return (
    <div class="hs" data-testid="half-strip">
      <div class="hs__room hs__room--start" aria-hidden="true"><span>Start</span></div>
      <div class="hs__track">
        <div class="hs__rail" aria-hidden="true" />
        <div class="hs__done" style={{ width: `${pos}%` }} aria-hidden="true" />
        <div class={`hs__tank${started ? ' is-on' : ''}${killed ? ' is-dead' : ''}`}
          style={{ left: `${tankFrom.pos * 100}%`, width: `${Math.max(2, (tankTo.pos - tankFrom.pos) * 100)}%` }}>
          <span class="hs__tanklabel" data-testid="half-tank">{tankText}</span>
          {started && !killed && (
            <span class="hs__tankbar" aria-hidden="true"><span style={{ width: `${(snap.tank ?? 1) * 100}%` }} /></span>
          )}
        </div>
        <div class="hs__team" style={{ left: `${pos}%` }} data-testid="half-team">
          <span class="hs__pin">
            <span class="hs__pinpct">{Math.round(snap.health * 100)}%</span>
            <span class="hs__dots" aria-hidden="true">
              {states.map((st, i) => <span key={i} class={`hs__surv hs__surv--${st}`} />)}
            </span>
          </span>
          <span class="hs__stem" aria-hidden="true" />
        </div>
      </div>
      <div class="hs__room hs__room--end" aria-hidden="true"><span>Saferoom</span></div>
    </div>
  );
}

function Meter({ label, rule, value, max, scale, cls, parts, waiting, note }: {
  label: string; rule: string; value: number; max: number; scale: number; cls: string;
  parts?: { value: number; cls: string }[]; waiting?: string; note?: string;
}) {
  return (
    <div class={`hm hm--${cls}`} data-testid={`meter-${cls}`}>
      <div class="hm__head">
        <span class="hm__label">{label}</span>
        <span class="hm__value"><strong>{n(value)}</strong> of {n(max)}</span>
      </div>
      {note && <p class="hm__note">{note}</p>}
      <div class="hm__track" style={{ width: `${(max / scale) * 100}%` }} aria-hidden="true">
        {(parts ?? [{ value, cls: '' }]).map((p, i) => (
          <span key={i} class={`hm__fill ${p.cls}`} style={{ width: `${(p.value / max) * 100}%` }} />
        ))}
      </div>
      <p class="hm__rule">{waiting ?? rule}</p>
    </div>
  );
}

export function HalfPlayback({ autoplay = true }: { autoplay?: boolean }) {
  const reduced = prefersReducedMotion();
  const [scId, setScId] = useState<Scenario['id']>('clean');
  const [t, setT] = useState(reduced ? 1 : 0);
  const [playing, setPlaying] = useState(false);
  const r = useHrRulesInScope();
  const max = maximaOf(r);
  // The meters share one scale: the largest part is drawn full width (walking, 987, by default).
  const scale = Math.max(max.walk, max.tank, max.door);
  const sc = SCENARIOS.find((s) => s.id === scId)!;
  const snap = simulate(sc, t, r);
  const root = useRef<HTMLDivElement>(null);
  const tRef = useRef(t);
  tRef.current = t;

  // Play: advance from where the scrubber is to the end in the rest of PLAY_MS.
  useEffect(() => {
    if (!playing) return;
    let raf = 0;
    let last: number | null = null;
    const tick = (now: number) => {
      if (last !== null) {
        const next = Math.min(1, tRef.current + (now - last) / PLAY_MS);
        setT(next);
        if (next >= 1) { setPlaying(false); return; }
      }
      last = now;
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [playing]);

  // Plays once by itself the first time it scrolls into view, never with
  // reduced motion.
  useEffect(() => {
    if (!autoplay || reduced || typeof IntersectionObserver === 'undefined' || !root.current) return;
    const io = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) {
        io.disconnect();
        if (tRef.current === 0) setPlaying(true);
      }
    }, { threshold: 0.4 });
    io.observe(root.current);
    return () => io.disconnect();
  }, []);

  const choose = (id: Scenario['id']) => {
    setScId(id);
    if (reduced) { setPlaying(false); setT(1); return; }
    setT(0);
    setPlaying(true);
  };
  const toggle = () => {
    if (playing) { setPlaying(false); return; }
    if (t >= 1) setT(0);
    setPlaying(true);
  };

  const ended = snap.phase === 'saferoom' || snap.phase === 'wipe';
  const waiting = snap.phase === 'tank' ? 'Paused while the tank is alive. The ground walked meanwhile is paid when it dies.' : undefined;

  return (
    <div class="hp svscore" ref={root} data-testid="half-playback">
      <Choice legend="Pick a story" name="hp-scenario" value={scId} class="hp__pick"
        options={SCENARIOS.map((s) => ({ value: s.id, label: s.label }))} onChange={choose} />

      <div class="hp__controls">
        <button type="button" class="btn hp__play" onClick={toggle} data-testid="half-play">
          {playing ? 'Pause' : t >= 1 ? 'Play again' : 'Play'}
        </button>
        <label class="hp__scrub">
          <span class="hp__scrublabel">Time through the half</span>
          <input type="range" min={0} max={STEPS} step={1} value={Math.round(t * STEPS)} data-testid="half-scrub"
            aria-valuetext={`${Math.round(t * 100)}% through the half, ${Math.round(snap.pos * 100)}% of the map covered`}
            onInput={(e) => { setPlaying(false); setT(Number((e.currentTarget as HTMLInputElement).value) / STEPS); }} />
        </label>
      </div>

      <div class="hp__stage">
        <p class={`hp__caption${ended ? ' is-end' : ''}`} data-testid="half-caption" aria-live={playing ? 'off' : 'polite'}>
          {caption(sc, snap, r)}
        </p>
        <p class="hp__map">
          <span>Dead Air 3, {n(max.walk)} walking points</span>
          <span class="hp__team">Team health {Math.round(snap.health * 100)}%, {teamWords(snap)}</span>
        </p>
        <Strip sc={sc} snap={snap} />
      </div>

      <div class="hp__body">
        <HalfChart sc={sc} t={t} />
        <div class="hp__meters">
          <Meter label="Walking" cls="walk" value={snap.walk} max={max.walk} scale={scale}
            rule="Every step pays your health at that moment." waiting={waiting} />
          <Meter label="Tank" cls="tank" value={snap.tankDmg + snap.tankHealth} max={max.tank} scale={scale}
            rule={`${n(r.tankDmgPool)} for damage, ${n(r.tankHealthPool)} x team health when it dies.`}
            parts={[{ value: snap.tankDmg, cls: 'hm__fill--dmg' }, { value: snap.tankHealth, cls: '' }]}
            note={snap.tankDmg + snap.tankHealth > 0 ? `${snap.tankDmg} for damage + ${snap.tankHealth} for team health` : undefined} />
          <Meter label="Saferoom" cls="door" value={snap.door} max={max.door} scale={scale}
            rule={`${n(r.doorPool / r.teamSize)} x health for each survivor who gets in.`} />
          <div class="hm hm--total" data-testid="meter-total">
            <span class="hm__label">Total</span>
            <span class="hm__big">{n(snap.total)}</span>
            <span class="hm__of">of a possible {n(max.total)}</span>
          </div>
        </div>
      </div>
    </div>
  );
}
