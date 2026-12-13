import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/preact';

const { pop } = vi.hoisted(() => ({ pop: vi.fn() }));
vi.mock('../popSound', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../popSound')>();
  return { ...actual, playPopSound: pop };
});

// Node's own (empty) localStorage can shadow jsdom's: use a plain one.
function memoryStorage(): Storage {
  const m = new Map<string, string>();
  return {
    get length() { return m.size; }, clear: () => m.clear(), key: (i: number) => [...m.keys()][i] ?? null,
    getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => { m.set(k, String(v)); },
    removeItem: (k: string) => { m.delete(k); },
  };
}
vi.stubGlobal('localStorage', memoryStorage());
const { PopVolume } = await import('./PopVolume');

describe('PopVolume', () => {
  beforeEach(() => { localStorage.clear(); pop.mockReset(); });
  afterEach(cleanup);

  it('saves the slider and tests at the shown level', () => {
    render(<PopVolume />);
    const slider = screen.getByLabelText('Pop sound') as HTMLInputElement;
    expect(slider.value).toBe('100');
    fireEvent.input(slider, { target: { value: '35' } });
    expect(localStorage.getItem('pop-volume')).toBe('35');
    expect(screen.getByText('35%')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Test' }));
    expect(pop).toHaveBeenCalledWith(35);
  });

  it('shows Off at 0 and disables Test', () => {
    localStorage.setItem('pop-volume', '0');
    render(<PopVolume />);
    expect(screen.getByText('Off')).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Test' }) as HTMLButtonElement).disabled).toBe(true);
  });
});
