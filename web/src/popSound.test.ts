import { describe, it, expect, beforeEach, vi } from 'vitest';
import { getPopVolume, popGain, setPopVolume } from './popSound';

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

describe('pop sound volume', () => {
  beforeEach(() => localStorage.clear());

  it('defaults to 100, the original loudness', () => {
    expect(getPopVolume()).toBe(100);
    expect(popGain(100)).toBe(0.5);
  });

  it('saves, clamps and rounds', () => {
    setPopVolume(40);
    expect(getPopVolume()).toBe(40);
    setPopVolume(250);
    expect(getPopVolume()).toBe(100);
    setPopVolume(-3);
    expect(getPopVolume()).toBe(0);
    setPopVolume(33.4);
    expect(getPopVolume()).toBe(33);
  });

  it('reads junk as 100', () => {
    localStorage.setItem('pop-volume', 'loud');
    expect(getPopVolume()).toBe(100);
  });

  it('0 is silent and the curve is squared', () => {
    expect(popGain(0)).toBe(0);
    expect(popGain(50)).toBeCloseTo(0.125);
  });
});
