import { describe, it, expect, afterEach, vi } from 'vitest';
import { cleanup, render, waitFor } from '@testing-library/preact';

// The !scores line follows the health-run scoring setting (served with /api/scoring/recent).
const { mockApi } = vi.hoisted(() => ({ mockApi: { scoringRecent: vi.fn() } }));
vi.mock('../api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api')>();
  return { ...actual, api: { ...actual.api, ...mockApi } };
});
const { HowToPlay } = await import('./HowToPlay');

afterEach(() => { cleanup(); mockApi.scoringRecent.mockReset(); });

describe('HowToPlay !scores line and the scoring setting', () => {
  it('off: the testing wording', async () => {
    mockApi.scoringRecent.mockResolvedValue({ matches: [], mode: 'off' });
    const { container } = render(<HowToPlay session={{ kind: 'anonymous' }} />);
    await waitFor(() => expect(mockApi.scoringRecent).toHaveBeenCalled());
    expect(container.querySelector('#commands')!.textContent).toContain('We are also testing a new way to score rounds next to the real score');
  });

  it('all_pugs: says how matches are scored, with no testing wording', async () => {
    mockApi.scoringRecent.mockResolvedValue({ matches: [], mode: 'all_pugs' });
    const { container } = render(<HowToPlay session={{ kind: 'anonymous' }} />);
    await waitFor(() => expect(container.querySelector('#commands')!.textContent).toContain('walking, tank and saferoom'));
    const text = container.querySelector('#commands')!.textContent!;
    expect(text).not.toMatch(/testing|real score|\bhr2\b|\u2014/);
    expect(container.querySelector('#commands a[href="/scoring"]')).toBeTruthy();
  });

  it('selected: staff-picked matches are scored this way for real, not "next to the real score" for everyone', async () => {
    mockApi.scoringRecent.mockResolvedValue({ matches: [], mode: 'selected' });
    const { container } = render(<HowToPlay session={{ kind: 'anonymous' }} />);
    await waitFor(() => expect(container.querySelector('#commands')!.textContent).toContain('picked by staff'));
    const text = container.querySelector('#commands')!.textContent!;
    expect(text).toContain('Some matches, picked by staff, are scored with Health-run scoring for real');
    expect(text).not.toMatch(/next to the real score|\u2014/);
  });
});
