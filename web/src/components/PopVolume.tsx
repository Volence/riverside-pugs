import { useState } from 'preact/hooks';
import { getPopVolume, playPopSound, setPopVolume } from '../popSound';

/**
 * The queue-pop sound's volume, per browser. Asked for in the feedback forum
 * (12-10: "queue sounds can be too loud"); other PUG sites have the same.
 * Lives on the queue panel so it can be set before a pop, with a Test button
 * so nobody has to wait for a real ready check to hear the level.
 */
export function PopVolume() {
  const [volume, setVolume] = useState(getPopVolume);
  const change = (v: number) => {
    setVolume(v);
    setPopVolume(v);
  };
  return (
    <div class="pop-volume">
      <label class="pop-volume__label" for="pop-volume">Pop sound</label>
      <input
        id="pop-volume" type="range" min={0} max={100} step={5} value={volume}
        aria-valuetext={volume === 0 ? 'Off' : `${volume}%`}
        onInput={(e) => change(Number((e.target as HTMLInputElement).value))}
      />
      <span class="pop-volume__value">{volume === 0 ? 'Off' : `${volume}%`}</span>
      <button class="chip" type="button" disabled={volume === 0} onClick={() => playPopSound(volume)}>Test</button>
    </div>
  );
}
