import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { cleanup, render, screen } from '@testing-library/preact';

const { mockApi, mockCommunity } = vi.hoisted(() => ({
  mockApi: { profile: vi.fn(), endorseState: vi.fn() },
  mockCommunity: { list: vi.fn() },
}));
vi.mock('../api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api')>();
  return { ...actual, api: { ...actual.api, ...mockApi }, communityApi: { ...actual.communityApi, ...mockCommunity } };
});

const { Profile } = await import('./Profile');

const game = (id: number) => ({
  id, campaign: 'no_mercy', endedAt: '2026-12-05 21:00:00', teamAScore: 500, teamBScore: 400, team: 'a',
  result: 'win', srDelta: null, placement: null, placedRank: null,
});

const profile = (saferoomMatches?: unknown[]) => ({
  player: {
    steamid: '1', name: 'alice', avatar: null, createdAt: '2026-01-01T00:00:00',
    bio: null, pronouns: null, country: null, twitchName: null,
  },
  social: [],
  rating: { sr: 1200, mu: 25, sigma: 8, wins: 3, losses: 1 },
  totals: { games: 4, siDamage: 10, siKills: 1, commonKills: 2, ffDealt: 3, revives: 4 },
  matches: [],
  history: [],
  ...(saferoomMatches ? { saferoomMatches } : {}),
});

beforeEach(() => {
  for (const fn of [...Object.values(mockApi), ...Object.values(mockCommunity)]) fn.mockReset();
  mockApi.endorseState.mockResolvedValue(null);
  mockCommunity.list.mockResolvedValue({ entries: [], page: 0, pageSize: 24, total: 0 });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('Saferoom Nights on a profile', () => {
  it('lists Saferoom games under their own heading, each linking to its match page', async () => {
    mockApi.profile.mockResolvedValue(profile([game(42), game(41)]));
    const { container } = render(<Profile steamid="1" />);
    await screen.findByText('Saferoom Nights');
    const links = [...container.querySelectorAll('.prof__saferoom a')].map((a) => a.getAttribute('href'));
    expect(links).toEqual(['/match/42', '/match/41']);
  });

  it('hides the section when there are none, or from a server before the field', async () => {
    mockApi.profile.mockResolvedValue(profile([]));
    const { unmount } = render(<Profile steamid="1" />);
    await screen.findByText('alice');
    expect(screen.queryByText('Saferoom Nights')).toBeNull();
    unmount();
    mockApi.profile.mockResolvedValue(profile());
    render(<Profile steamid="1" />);
    await screen.findByText('alice');
    expect(screen.queryByText('Saferoom Nights')).toBeNull();
  });
});
