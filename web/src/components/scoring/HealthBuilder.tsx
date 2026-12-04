import { useState } from 'preact/hooks';
import { Choice } from './Choice';
import { CountsBar, HaveBar } from './HealthBars';
import {
  GREEN_MAX, PRESETS, quarterCaption, quarterRule, reviveRule, splitSentence, REVIVE_HEALTH, worthOf, hasTemp, healthParts, healthSentence, normalise, pct, samePreset, tempMax,
  type HealthState, type Pills,
} from './healthModel';
import { useHrRulesInScope } from '../../hooks/useHrRules';

/** "Your health": one survivor drawn the way health-run scoring counts them.
 *  The top bar is what you have at real size (green health, temp health,
 *  pills in hand, revives left); everything but green is drawn faded with
 *  the quarter that counts filled in. The bar under it is what that adds up
 *  to, on the same scale, ending at 127.5 = 100% (both in HealthBars.tsx). */

const fmt = (v: number) => (Number.isInteger(v) ? String(v) : v.toFixed(1));

const PILL_OPTIONS: readonly { value: Pills; label: string }[] = [
  { value: 'none', label: 'None' },
  { value: 'held', label: 'In hand' },
  { value: 'taken', label: 'Taken' },
];
const REVIVE_OPTIONS: readonly { value: 0 | 1 | 2; label: string }[] = [
  { value: 0, label: '0' },
  { value: 1, label: '1' },
  { value: 2, label: '2 (black and white)' },
];

export function HealthBuilder({ initial = PRESETS[1].state }: { initial?: HealthState }) {
  const r = useHrRulesInScope();
  const [state, setState] = useState<HealthState>(normalise(initial, r));
  const set = (patch: Partial<HealthState>) => setState((s) => normalise({ ...s, ...patch }, r));
  const p = healthParts(state, r);
  const worth = worthOf(r);
  const share = pct(p.share);
  const tempOn = hasTemp(state);
  const revivesLeft = 2 - state.revivesUsed;

  return (
    <div class="hb svscore" data-testid="health-builder">
      <div class="hb__split" data-testid="hb-split">
        <p class="hb__splittext">{splitSentence(r)}</p>
        <p class="hb__splitrule">{quarterRule(r)} {reviveRule(r)}</p>
      </div>
      <div class="hb__presets" role="group" aria-label="Try a survivor">
        <span class="hb__try">Try</span>
        {PRESETS.map((pr) => (
          <button key={pr.id} type="button" class={`chip${samePreset(state, pr.state) ? ' is-on' : ''}`}
            aria-pressed={samePreset(state, pr.state)} onClick={() => setState(normalise(pr.state, r))}>
            {pr.label}
          </button>
        ))}
      </div>

      <div class="hb__readout" aria-live="polite">
        <p class="hb__pct"><span data-testid="hb-pct">{share}%</span></p>
        <div>
          <p class="hb__pctlabel">of a fresh survivor</p>
          <p class="hb__sentence" data-testid="hb-sentence">{healthSentence(state, r)}</p>
        </div>
      </div>

      <div class="hb__bars">
        <p class="hb__barlabel">What you have <span class="hb__barhint">solid parts count, striped parts do not</span></p>
        <HaveBar p={p} revivesLeft={revivesLeft} />
        <ul class="hb__legend" data-testid="hb-legend">
          <li class="hb__key hb__key--green">
            <span class="hb__keyname"><span class="hb__swatch hb__swatch--green" aria-hidden="true" />Green health {p.green}</span>
            <span class="hb__keyval">counts in full: <strong>{fmt(p.greenCounts)}</strong></span>
            {p.temp > 0 && (
              <span class="hb__keyval">
                <span class="hb__swatch hb__swatch--temp" aria-hidden="true" />Temp health {p.temp}, {quarterCaption(r.pills)}: <strong>{fmt(p.tempCounts)}</strong>
              </span>
            )}
          </li>
          <li class="hb__key hb__key--pills">
            <span class="hb__keyname"><span class="hb__swatch hb__swatch--pills" aria-hidden="true" />{p.held > 0 ? `Pills in hand ${r.pillStore}` : 'No pills in hand'}</span>
            <span class="hb__keyval">{quarterCaption(r.pills)}: <strong>{fmt(p.heldCounts)}</strong></span>
          </li>
          <li class="hb__key hb__key--revive">
            <span class="hb__keyname"><span class="hb__swatch hb__swatch--revive" aria-hidden="true" />{revivesLeft === 0 ? 'No revives left' : `${revivesLeft === 1 ? '1 revive' : '2 revives'} left, ${REVIVE_HEALTH} each`}</span>
            <span class="hb__keyval">{quarterCaption(r.revives)}: <strong>{fmt(p.revivesCounts)}</strong></span>
          </li>
        </ul>

        <p class="hb__barlabel">What it counts for</p>
        <CountsBar p={p} />
        <p class="hb__sum" data-testid="hb-sum">
          {fmt(p.greenCounts)}
          {p.tempCounts > 0 && <> + {fmt(p.tempCounts)}</>}
          {' '}+ {fmt(p.heldCounts)} + {fmt(p.revivesCounts)} = <strong>{fmt(p.points)}</strong> of {fmt(r.full)}, which is{' '}
          <strong>{share}%</strong>
        </p>
      </div>

      <div class="hb__controls">
        <label class="hb__slider">
          <span class="hb__sliderhead"><span>Green health</span><span class="num">{p.green}</span></span>
          <input type="range" min={0} max={GREEN_MAX} step={1} value={state.green}
            onInput={(e) => set({ green: Number((e.currentTarget as HTMLInputElement).value) })} />
        </label>
        <Choice legend="Pills" name="hb-pills" value={state.pills} options={PILL_OPTIONS}
          onChange={(v) => set({ pills: v, temp: v === 'taken' && state.temp === 0 ? r.pillStore : state.temp })} />
        <label class={`hb__slider${tempOn ? '' : ' is-off'}`}>
          <span class="hb__sliderhead">
            <span>Temp health {tempOn ? '' : '(take pills or use a revive)'}</span>
            <span class="num">{tempOn ? p.temp : ''}</span>
          </span>
          <input type="range" min={0} max={Math.max(1, tempMax(state.green, r))} step={1} value={state.temp} disabled={!tempOn || tempMax(state.green, r) === 0}
            onInput={(e) => set({ temp: Number((e.currentTarget as HTMLInputElement).value) })} />
        </label>
        <Choice legend="Revives used" name="hb-revives" value={state.revivesUsed} options={REVIVE_OPTIONS}
          onChange={(v) => set({ revivesUsed: v, temp: v > state.revivesUsed && state.pills !== 'taken' ? Math.max(state.temp, REVIVE_HEALTH) : state.temp })} />
      </div>

      <p class="hb__worth" data-testid="hb-worth">
        For a fresh survivor, <strong>10 green health is worth {worth.green10}%</strong>. Pills in hand are worth{' '}
        {worth.pills}% and each revive left {worth.revive}%.
      </p>
    </div>
  );
}
