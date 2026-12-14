import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import type { StateSnapshot } from '../api';

/** The Unranked queue on the Play page (Task 8): its own panel below ranked,
 *  its labels on a pop and a match, and the ranked guard's notice. */

const { mockApi } = vi.hoisted(() => ({
  mockApi: {
    joinQueue: vi.fn(),
    leaveQueue: vi.fn(),
    dismissNotice: vi.fn(),
    live: vi.fn(),
    site: vi.fn(),
    practiceParks: vi.fn(),
  },
}));
vi.mock('../api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api')>();
  return { ...actual, api: { ...actual.api, ...mockApi } };
});

const { Play, LobbyNotice } = await import('./Play');

const SUBLINE = 'Practice 4v4: never changes your rating.';
const active = {
  kind: 'active' as const,
  me: { steamid: '1', name: 'alice', avatar: null, status: 'active' as const, isAdmin: false },
};
const pl = (i: number) => ({ steamid: String(i), name: `player${i}`, avatar: null });
const BASE: StateSnapshot = { queue: { count: 2, joined: false, players: [pl(5), pl(6)] }, lobby: null, match: null };
const unrankedQueue = (over: Partial<NonNullable<StateSnapshot['unrankedQueue']>> = {}) => ({
  count: 1, joined: false, players: [pl(7)], duos: [] as [string, string][], guardAt: 6, ...over,
});

beforeEach(() => {
  for (const fn of Object.values(mockApi)) fn.mockReset();
  mockApi.joinQueue.mockResolvedValue({ ok: true });
  mockApi.leaveQueue.mockResolvedValue({ ok: true });
  mockApi.dismissNotice.mockResolvedValue({ ok: true });
  mockApi.live.mockResolvedValue({ matches: [] });
  mockApi.site.mockResolvedValue({ discordEnabled: false, discordInviteUrl: null, requireDiscord: false, season: null });
  mockApi.practiceParks.mockResolvedValue({ parks: [] });
  // Anything else the page asks for (news) waits forever rather than reaching the network.
  vi.stubGlobal('fetch', vi.fn(() => new Promise(() => {})));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const lobby = (phase: 'ready_check' | 'map_vote', mode?: 'ranked' | 'unranked') => ({
  id: 'l1', phase, players: [pl(1), pl(2)], ready: [], options: ['no_mercy'], votes: {},
  deadline: Date.now() + 30_000, myVote: null, ...(mode ? { mode } : {}),
});

describe('the Unranked queue on the Play page', () => {
  it('shows the Unranked panel only when the state has unrankedQueue', () => {
    const { unmount } = render(<Play session={active} state={BASE} refresh={() => {}} />);
    expect(screen.queryByText(SUBLINE)).toBeNull();
    expect(screen.queryByText('Join unranked')).toBeNull();
    unmount();

    render(<Play session={active} state={{ ...BASE, unrankedQueue: unrankedQueue() }} refresh={() => {}} />);
    expect(screen.getByText(SUBLINE)).toBeTruthy();
    expect(screen.getByText('Unranked')).toBeTruthy();
    expect(screen.getByText('player7')).toBeTruthy();
    // Ranked is still there, unchanged, above it.
    expect(screen.getByText('Join queue')).toBeTruthy();
  });

  it('Join unranked calls joinQueue with unranked', async () => {
    render(<Play session={active} state={{ ...BASE, unrankedQueue: unrankedQueue() }} refresh={() => {}} />);
    fireEvent.click(screen.getByText('Join unranked'));
    await waitFor(() => expect(mockApi.joinQueue).toHaveBeenCalledWith('unranked'));
  });

  it('Leave unranked calls leaveQueue with unranked, and ranked join stays a plain join', async () => {
    render(<Play session={active} state={{ ...BASE, unrankedQueue: unrankedQueue({ joined: true }) }} refresh={() => {}} />);
    fireEvent.click(screen.getByText('Leave unranked'));
    await waitFor(() => expect(mockApi.leaveQueue).toHaveBeenCalledWith('unranked'));
    fireEvent.click(screen.getByText('Join queue'));
    await waitFor(() => expect(mockApi.joinQueue).toHaveBeenCalledWith());
  });

  it('the Unranked panel has no side games and no duo invite buttons', () => {
    render(<Play session={active} state={{
      ...BASE, sideGamesEnabled: true,
      queue: { ...BASE.queue, joined: false },
      unrankedQueue: unrankedQueue({ joined: true, count: 5, players: [pl(7), pl(8), pl(9), pl(10), pl(11)] }),
      duo: { partner: null, incoming: [], outgoing: null },
    }} refresh={() => {}} />);
    // Ranked's two slots carry Duo buttons; Unranked's five carry none.
    const unranked = screen.getByText(SUBLINE).closest('.queue-panel')!;
    expect(unranked.querySelectorAll('.slot__duo')).toHaveLength(0);
    expect(unranked.textContent).not.toMatch(/2v2\/3v3/);
    expect(document.querySelectorAll('.slot__duo').length).toBeGreaterThan(0);
  });

  it('the Unranked panel holds the join while a timeout runs', () => {
    render(<Play session={active} state={{
      ...BASE, unrankedQueue: unrankedQueue(),
      timeout: { until: new Date(Date.now() + 600_000).toISOString(), offenses: 1, kind: 'ready_fail' },
    }} refresh={() => {}} />);
    expect((screen.getByText('Join unranked') as HTMLButtonElement).disabled).toBe(true);
  });

  it('a ranked block disables Join queue with a notice while leaving Join unranked open', async () => {
    render(<Play session={active} state={{
      ...BASE, unrankedQueue: unrankedQueue(),
      rankedBlock: { expiresAt: null },
    }} refresh={() => {}} />);
    expect((screen.getByText('Join queue') as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(/restricted from the ranked queue/i)).toBeTruthy();
    const unrankedBtn = screen.getByText('Join unranked') as HTMLButtonElement;
    expect(unrankedBtn.disabled).toBe(false);
    fireEvent.click(unrankedBtn);
    await waitFor(() => expect(mockApi.joinQueue).toHaveBeenCalledWith('unranked'));
  });

  it('the Live now card labels an unranked match Unranked, and a PUG not at all', async () => {
    const live = (id: number, kind: string) => ({
      id, kind, campaign: 'no_mercy', currentMap: null, teamA: [], teamB: [], maps: [], teamAScore: 300, teamBScore: 250,
      lastSeen: null, stale: false, demos: [], events: [],
    });
    mockApi.live.mockResolvedValue({ matches: [live(11, 'unranked'), live(10, 'pug')] });
    const { container } = render(<Play session={active} state={BASE} refresh={() => {}} />);
    await waitFor(() => expect(container.querySelectorAll('.landing__liveline').length).toBe(2));
    const lines = [...container.querySelectorAll('.landing__liveline')].map((l) => l.textContent);
    expect(lines).toEqual(['No Mercy · Unranked · 300 - 250', 'No Mercy · 300 - 250']);
  });

  it('an unranked ready check is labelled Unranked', () => {
    const { unmount } = render(<Play session={active} state={{ ...BASE, lobby: lobby('ready_check', 'unranked') }} refresh={() => {}} />);
    expect(screen.getByText('Unranked · Match found, ready up')).toBeTruthy();
    unmount();
    render(<Play session={active} state={{ ...BASE, lobby: lobby('ready_check', 'ranked') }} refresh={() => {}} />);
    expect(screen.getByText('Match found, ready up')).toBeTruthy();
  });

  it('an unranked campaign vote and match are labelled Unranked', () => {
    const { unmount } = render(<Play session={active} state={{ ...BASE, lobby: lobby('map_vote', 'unranked') }} refresh={() => {}} />);
    expect(screen.getByText('Unranked · Vote for a campaign')).toBeTruthy();
    unmount();
    const match = {
      id: 9, state: 'live', campaign: 'no_mercy', teamA: [pl(1)], teamB: [pl(2)], connect: null, waitingForServer: false,
    };
    const m = render(<Play session={active} state={{ ...BASE, match: { ...match, unranked: true } }} refresh={() => {}} />);
    expect(screen.getByText('Unranked · Match in progress')).toBeTruthy();
    m.unmount();
    render(<Play session={active} state={{ ...BASE, match: { ...match, unranked: false } }} refresh={() => {}} />);
    expect(screen.getByText('Match in progress')).toBeTruthy();
  });

  it('an unranked failed ready check says so', () => {
    render(<LobbyNotice notice={{ notReady: [pl(3)], youWereReady: true, mode: 'unranked' }} refresh={() => {}} />);
    expect(screen.getByText('Unranked ready check failed')).toBeTruthy();
  });

  it('an unranked notice says Unranked in its heading; ranked headings are unchanged', () => {
    const heading = (notice: Parameters<typeof LobbyNotice>[0]['notice']) => {
      const { container, unmount } = render(<LobbyNotice notice={notice} refresh={() => {}} />);
      const h = container.querySelector('h3')?.textContent;
      unmount();
      return h;
    };
    const u = { mode: 'unranked' as const };
    expect(heading({ notReady: [], youWereReady: true, unrankedGuard: { rankedCount: 6 } })).toBe('Out of the Unranked queue');
    expect(heading({ notReady: [], youWereReady: true, duoNoRequeue: pl(4), ...u })).toBe('Not requeued for Unranked');
    expect(heading({ notReady: [], youWereReady: true, cancelled: true, ...u })).toBe('Unranked pop cancelled');
    expect(heading({ notReady: [], youWereReady: true, removed: pl(4), ...u })).toBe('Unranked pop cancelled');
    expect(heading({ notReady: [], youWereReady: true, duoMissed: pl(4), ...u })).toBe('Out of the Unranked queue');
    expect(heading({ notReady: [], youWereReady: true, duoNoRequeue: pl(4) })).toBe('Not requeued');
    expect(heading({ notReady: [], youWereReady: true, cancelled: true })).toBe('Pop cancelled');
    expect(heading({ notReady: [], youWereReady: true, removed: pl(4) })).toBe('Pop cancelled');
    expect(heading({ notReady: [], youWereReady: true, duoMissed: pl(4) })).toBe('Out of the queue');
    expect(heading({ notReady: [pl(3)], youWereReady: true })).toBe('Ready check failed');
  });

  it('the guard notice explains why the player left unranked', () => {
    render(<LobbyNotice notice={{ notReady: [], youWereReady: true, unrankedGuard: { rankedCount: 6 } }} refresh={() => {}} />);
    expect(screen.getByText(
      'Ranked is at 6/8 and about to pop, so you were taken out of the unranked queue. Join it again if ranked falls back.',
    )).toBeTruthy();
    // Its own message, not a failed ready check.
    expect(document.body.textContent).not.toMatch(/ready check failed/i);
    expect(document.body.textContent).not.toMatch(/front of the queue/i);
  });

  it('a guard notice merged into a staff cancel or a removal keeps that notice\'s text', () => {
    const body = (notice: Parameters<typeof LobbyNotice>[0]['notice']) => {
      const { container, unmount } = render(<LobbyNotice notice={notice} refresh={() => {}} />);
      const t = container.textContent ?? '';
      unmount();
      return t;
    };
    const guard = { unrankedGuard: { rankedCount: 6 }, mode: 'unranked' as const };
    const cancelled = body({ notReady: [], youWereReady: true, cancelled: true, ...guard });
    expect(cancelled).toContain('Staff cancelled the pop. Nobody was penalised, and you went back to the front of the queue.');
    expect(cancelled).toContain('Ranked is at 6/8 and about to pop');
    const removed = body({ notReady: [], youWereReady: true, removed: pl(4), ...guard });
    expect(removed).toContain('The pop was cancelled because player4 was removed from it by an admin.');
    expect(removed).toContain('Ranked is at 6/8 and about to pop');
    const duo = body({ notReady: [], youWereReady: true, duoMissed: pl(4), ...guard });
    expect(duo).toContain('Your duo partner player4 did not go back in the queue');
    expect(duo).toContain('Ranked is at 6/8 and about to pop');
  });

  it('the Unranked queue closed notice says so and never says back at the front', () => {
    const view = (notice: Parameters<typeof LobbyNotice>[0]['notice']) => {
      const { container, unmount } = render(<LobbyNotice notice={notice} refresh={() => {}} />);
      const t = { heading: container.querySelector('h3')?.textContent, body: container.textContent ?? '' };
      unmount();
      return t;
    };
    const closed = { unrankedClosed: true as const };
    const purged = view({ notReady: [], youWereReady: true, mode: 'unranked', ...closed });
    expect(purged.heading).toBe('Unranked queue closed');
    expect(purged.body).toContain('The Unranked queue was switched off, so you were taken out of it.');
    // An Unranked pop that could not go back: its own reason, without "back at the front".
    const cancelled = view({ notReady: [], youWereReady: true, cancelled: true, mode: 'unranked', ...closed });
    expect(cancelled.heading).toBe('Unranked pop cancelled');
    expect(cancelled.body).toContain('Staff cancelled the pop. Nobody was penalised.');
    expect(cancelled.body).toContain('The Unranked queue was switched off, so you are no longer in it.');
    expect(cancelled.body).not.toMatch(/front of the queue/);
    const failed = view({ notReady: [pl(3)], youWereReady: true, mode: 'unranked', ...closed });
    expect(failed.heading).toBe('Unranked ready check failed');
    expect(failed.body).toContain('You readied up. The pop was cancelled because player3 did not.');
    expect(failed.body).not.toMatch(/front of the queue/);
    const removed = view({ notReady: [], youWereReady: true, removed: pl(4), mode: 'unranked', ...closed });
    expect(removed.body).toContain('The pop was cancelled because player4 was removed from it by an admin.');
    expect(removed.body).not.toMatch(/front of the queue/);
    // A ranked notice keeps its own queue: back at the front of ranked, out of Unranked.
    const ranked = view({ notReady: [pl(3)], youWereReady: true, ...closed });
    expect(ranked.heading).toBe('Ready check failed');
    expect(ranked.body).toContain('and you went back to the front of the queue.');
    expect(ranked.body).toContain('The Unranked queue was switched off, so you were taken out of it.');
  });

  it('a notice carrying both a failed ready check and the guard shows both', () => {
    render(<LobbyNotice notice={{ notReady: [pl(3)], youWereReady: true, unrankedGuard: { rankedCount: 7 } }} refresh={() => {}} />);
    const body = document.body.textContent ?? '';
    expect(body).toContain('Ranked is at 7/8 and about to pop, so you were taken out of the unranked queue.');
    expect(body).toMatch(/player3 did not/);
  });
});
