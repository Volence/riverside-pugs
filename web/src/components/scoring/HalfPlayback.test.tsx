import { describe, it, expect, afterEach, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/preact';
import { HalfPlayback, PLAY_MS, teamWords } from './HalfPlayback';

const realMatchMedia = window.matchMedia;
function setReducedMotion(on: boolean) {
  window.matchMedia = ((q: string) => ({
    matches: on && q.includes('prefers-reduced-motion'), media: q, onchange: null,
    addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
}

afterEach(() => {
  cleanup();
  window.matchMedia = realMatchMedia;
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const meter = (id: string) => screen.getByTestId(`meter-${id}`).textContent;
const scrub = () => screen.getByLabelText('Time through the half') as HTMLInputElement;

describe('HalfPlayback', () => {
  it('starts at the start saferoom with empty meters and labels for everything', () => {
    setReducedMotion(false);
    render(<HalfPlayback />);
    expect(scrub().type).toBe('range');
    expect(scrub().value).toBe('0');
    expect(screen.getByRole('group', { name: 'Pick a story' })).toBeTruthy();
    expect((screen.getByLabelText('Clean run') as HTMLInputElement).checked).toBe(true);
    expect(meter('walk')).toContain('0 of 987');
    expect(meter('tank')).toContain('0 of 300');
    expect(meter('door')).toContain('0 of 500');
    expect(meter('total')).toContain('of a possible 1,787');
    expect(screen.getByTestId('half-caption').textContent).toContain('Leaving the saferoom at full health');
    expect(screen.getByTestId('half-play').textContent).toBe('Play');
    expect(screen.getByTestId('half-tank').textContent).toBe('Tank ahead');
  });

  it('the scrubber moves the half: tank fight, then the end', () => {
    setReducedMotion(false);
    render(<HalfPlayback />);
    fireEvent.input(scrub(), { target: { value: '450' } });
    expect(screen.getByTestId('half-caption').textContent).toMatch(/^Tank! Walking is paused/);
    expect(meter('walk')).toContain('Paused while the tank is alive');
    expect(screen.getByTestId('half-tank').textContent).toMatch(/^Tank \d+% health$/);
    fireEvent.input(scrub(), { target: { value: '1000' } });
    expect(meter('walk')).toContain('892 of 987');
    expect(meter('tank')).toContain('276 of 300');
    expect(meter('tank')).toContain('100 for damage + 176 for team health');
    expect(meter('door')).toContain('422 of 500');
    expect(meter('total')).toContain('1,590');
    expect(screen.getByTestId('half-caption').textContent).toContain('Clean run: 1,590 of a possible 1,787.');
    expect(screen.getByTestId('half-play').textContent).toBe('Play again');
    expect(scrub().getAttribute('aria-valuetext')).toBe('100% through the half, 100% of the map covered');
  });

  it('each story ends on its own takeaway', () => {
    setReducedMotion(true);
    render(<HalfPlayback />);
    fireEvent.click(screen.getByLabelText('Rough run, still made it'));
    expect(screen.getByTestId('half-caption').textContent).toContain('Rough run: 764.');
    fireEvent.click(screen.getByLabelText('Wiped at the tank'));
    expect(screen.getByTestId('half-caption').textContent).toContain('Wiped at the tank: 452.');
    expect(meter('door')).toContain('0 of 500');
    expect(meter('tank')).toContain('75 for damage + 0 for team health');
    expect(screen.getByText('Team health 11%, 0 up, 2 down, 2 dead')).toBeTruthy();
  });

  it('with reduced motion it never plays by itself and opens on the finished half', () => {
    setReducedMotion(true);
    const raf = vi.fn();
    vi.stubGlobal('requestAnimationFrame', raf);
    render(<HalfPlayback />);
    expect(scrub().value).toBe('1000');
    expect(screen.getByTestId('half-caption').textContent).toContain('Clean run: 1,590');
    fireEvent.click(screen.getByLabelText('Rough run, still made it'));
    expect(scrub().value).toBe('1000');
    expect(raf).not.toHaveBeenCalled();
    // The scrubber still works.
    fireEvent.input(scrub(), { target: { value: '0' } });
    expect(meter('total')).toContain('0');
    expect(screen.getByTestId('half-caption').textContent).toContain('full health');
  });

  it('Play runs the half to the end in about 12 seconds', async () => {
    setReducedMotion(false);
    let now = 0;
    const queue: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => { queue.push(cb); return queue.length; });
    vi.stubGlobal('cancelAnimationFrame', () => {});
    render(<HalfPlayback autoplay={false} />);
    fireEvent.click(screen.getByTestId('half-play'));
    expect(screen.getByTestId('half-play').textContent).toBe('Pause');
    const step = async (ms: number) => {
      now += ms;
      const cbs = queue.splice(0);
      await act(() => { for (const cb of cbs) cb(now); });
    };
    await step(0);
    await step(PLAY_MS / 2);
    expect(Number(scrub().value)).toBeGreaterThan(450);
    expect(Number(scrub().value)).toBeLessThan(550);
    await step(PLAY_MS / 2);
    expect(scrub().value).toBe('1000');
    expect(screen.getByTestId('half-play').textContent).toBe('Play again');
  });

  it('says who is up, down and dead', () => {
    expect(teamWords({ alive: 4, up: 4 })).toBe('4 up');
    expect(teamWords({ alive: 4, up: 3 })).toBe('3 up, 1 down');
    expect(teamWords({ alive: 2, up: 0 })).toBe('0 up, 2 down, 2 dead');
  });
});
