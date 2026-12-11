/**
 * The queue-pop chime, synthesized so there is no audio file to ship or cache.
 *
 * Browsers only let a page make sound after the viewer has interacted with it.
 * Joining the queue is a click, so the tab that joined can always play this;
 * a tab reloaded while queued and never clicked since may stay silent, and the
 * red border and tab title are still there for that case.
 *
 * Loudness is the viewer's own choice (PopVolume on the Play page), kept in
 * this browser only. 100 is the original level, so nobody who never touches
 * the slider hears a change.
 */
let ctx: AudioContext | null = null;

const VOLUME_KEY = 'pop-volume';
/** The chime's peak gain at 100%. */
const FULL_GAIN = 0.5;

/** The saved volume, 0 to 100. Missing or unreadable means 100. */
export function getPopVolume(): number {
  try {
    const raw = localStorage.getItem(VOLUME_KEY);
    if (raw === null) return 100;
    const n = Number(raw);
    return Number.isFinite(n) ? Math.min(100, Math.max(0, Math.round(n))) : 100;
  } catch {
    return 100;
  }
}

export function setPopVolume(v: number): void {
  try {
    localStorage.setItem(VOLUME_KEY, String(Math.min(100, Math.max(0, Math.round(v)))));
  } catch {
    // Private window: the slider still works for this page view.
  }
}

/** Peak gain for a 0-100 volume. Squared so the slider's middle sounds like
 *  the middle: loudness is not linear in gain. 0 means silent. */
export function popGain(volume: number): number {
  const v = Math.min(100, Math.max(0, volume)) / 100;
  return FULL_GAIN * v * v;
}

/** Plays the chime at the saved volume, or at `volume` (0-100) when given:
 *  the slider's Test button passes the value it shows. */
export function playPopSound(volume: number = getPopVolume()): void {
  const peak = popGain(volume);
  if (peak <= 0) return;
  try {
    ctx ??= new AudioContext();
    if (ctx.state === 'suspended') void ctx.resume();
    const t0 = ctx.currentTime;
    // Three rising notes; at 100% loud enough to hear over a game in another window.
    [660, 880, 1320].forEach((freq, i) => {
      const osc = ctx!.createOscillator();
      const gain = ctx!.createGain();
      osc.type = 'triangle';
      osc.frequency.value = freq;
      const start = t0 + i * 0.16;
      gain.gain.setValueAtTime(0.0001, start);
      // An exponential ramp cannot reach a target at or below its start.
      gain.gain.exponentialRampToValueAtTime(Math.max(peak, 0.0002), start + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, start + 0.35);
      osc.connect(gain).connect(ctx!.destination);
      osc.start(start);
      osc.stop(start + 0.4);
    });
  } catch {
    // No Web Audio (or blocked): the visual alerts still fire.
  }
}
