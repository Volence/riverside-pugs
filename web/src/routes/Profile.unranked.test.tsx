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

const game = (id: number, saferoom: boolean) => ({
  id, campaign: 'no_mercy', endedAt: '2026-12-05 21:00:00', teamAScore: 500, teamBScore: 400, team: 'a',
  result: 'win', srDelta: null, placement: null, placedRank: null, saferoom,
});

const unranked = (matches: unknown[]) => ({
  totals: { games: matches.length, wins: 1, losses: 1, siDamage: 300, siKills: 9, commonKills: 40, ffDealt: 2, revives: 3 },
  statTotals: { skeets: 5 },
  matches,
});

const profile = (u?: unknown) => ({
  player: {
    steamid: '1', name: 'alice', avatar: null, createdAt: '2026-01-01T00:00:00',
    bio: null, pronouns: null, country: null, twitchName: null,
  },
  social: [],
  rating: { sr: 1200, mu: 25, sigma: 8, wins: 3, losses: 1 },
  totals: { games: 4, siDamage: 10, siKills: 1, commonKills: 2, ffDealt: 3, revives: 4 },
  matches: [],
  history: [],
  ...(u ? { unranked: u } : {}),
});

/** Names no queue: the section shows for Saferoom games before the Unranked
 *  queue is ever switched on. */
const COPY = 'Games that do not change your rating, such as Saferoom Nights.';

beforeEach(() => {
  for (const fn of [...Object.values(mockApi), ...Object.values(mockCommunity)]) fn.mockReset();
  mockApi.endorseState.mockResolvedValue(null);
  mockCommunity.list.mockResolvedValue({ entries: [], page: 0, pageSize: 24, total: 0 });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('Unranked on a profile', () => {
  it('shows the Unranked section with totals and each game linking to its match page', async () => {
    mockApi.profile.mockResolvedValue(profile(unranked([game(42, true), game(41, false)])));
    const { container } = render(<Profile steamid="1" />);
    await screen.findByRole('heading', { name: 'Unranked' });
    expect(screen.getByText(COPY)).toBeTruthy();
    const section = container.querySelector('.prof__unranked')!;
    const figures = Object.fromEntries([...section.querySelectorAll('dl > div')]
      .map((d) => [d.querySelector('dt')!.textContent, d.querySelector('dd')!.textContent]));
    expect(figures).toEqual({
      Games: '2', Won: '1', Lost: '1', 'SI damage / game': '150', 'Commons / game': '20', Skeets: '5', Revives: '3',
    });
    const rows = [...section.querySelectorAll('tbody tr')];
    expect(rows.map((r) => r.querySelector('a')!.getAttribute('href'))).toEqual(['/match/42', '/match/41']);
    expect(rows[0].textContent).toContain('Saferoom');
    expect(rows[1].textContent).not.toContain('Saferoom');
  });

  it('hides the section with no games or from a server without the field', async () => {
    // The same page with a game shows it, so the absences below are the data's doing.
    mockApi.profile.mockResolvedValue(profile(unranked([game(41, false)])));
    const first = render(<Profile steamid="1" />);
    await screen.findByRole('heading', { name: 'Unranked' });
    first.unmount();
    mockApi.profile.mockResolvedValue(profile(unranked([])));
    const { unmount } = render(<Profile steamid="1" />);
    await screen.findByText('alice');
    expect(screen.queryByRole('heading', { name: 'Unranked' })).toBeNull();
    expect(screen.queryByText(COPY)).toBeNull();
    unmount();
    mockApi.profile.mockResolvedValue(profile());
    render(<Profile steamid="1" />);
    await screen.findByText('alice');
    expect(screen.queryByRole('heading', { name: 'Unranked' })).toBeNull();
    expect(screen.queryByText(COPY)).toBeNull();
  });
});
