import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { Matchmaker } from '../src/matchmaker.js';
import { unrankedFixture, IDS } from './unrankedFixture.js';

const BARRED = IDS[15];

// The real gate is always open today; the planned rules (new players only,
// staff "barred from Unranked") plug in there. Every Unranked join path must
// ask it.
vi.mock('../src/queueGate.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/queueGate.js')>();
  return {
    ...real,
    unrankedJoinBlock: vi.fn((_db: unknown, steamid: string) => (steamid === BARRED ? 'barred from unranked' : null)),
  };
});

let mm: Matchmaker;

beforeEach(() => {
  ({ mm } = unrankedFixture());
});

describe('the Unranked join gate', () => {
  it('a barred player cannot join unranked, and ranked is unaffected', () => {
    expect(mm.join(BARRED, 'unranked')).toEqual({ ok: false, error: 'barred from unranked' });
    expect(mm.isQueued(BARRED, 'unranked')).toBe(false);
    expect(mm.join(BARRED)).toEqual({ ok: true });
    expect(mm.isQueued(BARRED, 'ranked')).toBe(true);
  });
});
