import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/preact';
import { StatTable, EventFeed } from '../components/StatTable';
import type { StatDef } from '../api';
import { statGroupStarts } from '../format';
import { deepLinkFromQuery, initialOrdinal, sideNote } from './MatchDetail';
import type { MatchDetail } from '../api';
import { resetTheatreCache } from '../theatre';

/* Deliberately shallow. These assert that each route reaches its loaded state
 * and puts the right data on screen, not how it is marked up, so a design
 * change does not break the suite. The logic worth testing properly lives in
 * format.ts and useFetch.ts, which have their own tests. */

const { mockApi } = vi.hoisted(() => ({
  mockApi: {
    // The profile's Weekly section asks for these; nothing here is about it.
    weeklyPlayer: vi.fn(async () => null),
    weeklyPlayerHistory: vi.fn(async () => null),
    leaderboard: vi.fn(),
    seasons: vi.fn(),
    matches: vi.fn(),
    match: vi.fn(),
    map: vi.fn(),
    maps: vi.fn(),
    customCampaigns: vi.fn(),
    live: vi.fn(),
    profile: vi.fn(),
    queue: vi.fn(),
    linkDiscordCode: vi.fn(),
    peekDiscordCode: vi.fn(),
    site: vi.fn(),
    unlinkDiscord: vi.fn(),
    endorseState: vi.fn(),
    setSideOptIn: vi.fn(async () => {}),
  },
}));

const mockChat = vi.hoisted(() => vi.fn());
const mockEventsList = vi.hoisted(() => vi.fn(async () => ({ events: [] as unknown[] })));
vi.mock('../api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api')>();
  return {
    ...actual, api: { ...actual.api, ...mockApi }, peopleApi: { ...actual.peopleApi, chat: mockChat },
    eventsApi: { ...actual.eventsApi, list: mockEventsList },
  };
});

const { Leaderboard } = await import('./Leaderboard');
const { Matches } = await import('./Matches');
const { MatchDetail } = await import('./MatchDetail');
const { MapDetail } = await import('./MapDetail');
const { Maps } = await import('./Maps');
const { CustomCampaigns } = await import('./CustomCampaigns');
const { pieceStatus } = await import('./L4D2Pack');
const { Profile } = await import('./Profile');
const { Play, QueuePanel } = await import('./Play');
const { Live } = await import('./Live');
const { LinkDiscord } = await import('./LinkDiscord');
const { LocationProvider } = await import('preact-iso');

// Auto-cleanup only runs when vitest exposes globals, which this config does
// not; without it each render stacks another copy in document.body and every
// getByText finds duplicates.
afterEach(cleanup);

beforeEach(() => {
  for (const fn of Object.values(mockApi)) fn.mockReset();
  // Every anonymous render of Play reaches SignIn, which polls this on mount.
  // A sensible default here keeps the other describes from hitting the real
  // network the way "offers Steam sign-in when logged out" did before this
  // mock existed; tests that care about the queue panel override it.
  mockApi.queue.mockResolvedValue({ count: 0, players: [], phase: null });
  mockApi.seasons.mockResolvedValue({ seasons: [] });
  // Play's mirror notice asks for the season look on mount.
  mockApi.site.mockResolvedValue({ discordEnabled: false, discordInviteUrl: null, requireDiscord: false, season: null });
  // Every MatchDetail fixture rendered with a signed-in viewer reaches
  // EndorsePanel, which polls this on mount. Without a default it rejects and
  // exercises only the panel's failure path, whichever test happens to render it.
  mockApi.endorseState.mockResolvedValue({
    eligible: false, reason: 'not_rostered', closesAt: null, budget: 2, remaining: 0, given: [], candidates: [],
  });
});

describe('Leaderboard', () => {
  it('renders ranked rows', async () => {
    mockApi.leaderboard.mockResolvedValue({
      season: { id: 1, name: 'Season 1' },
      matchesRated: 4,
      rows: [
        { steamid: '1', name: 'alice', avatar: null, sr: 1200, wins: 3, losses: 1, games: 4, ranked: true },
        { steamid: '2', name: 'bob', avatar: null, sr: 1100, wins: 1, losses: 3, games: 4, ranked: true },
      ],
    });
    render(<Leaderboard me="2" />);
    // alice and bob are both on the podium too, so each name appears twice:
    // the podium card and the table row. The podium formats the rating.
    await waitFor(() => expect(screen.getAllByText('alice')).toHaveLength(2));
    expect(screen.getByText('Season 1')).toBeTruthy();
    expect(screen.getAllByText('1200')).toHaveLength(1);
    expect(document.querySelector('.lbpod__card--1 .lbpod__sr')?.textContent).toBe('1,200SR');
  });

  it('says so when nobody is rated yet', async () => {
    mockApi.leaderboard.mockResolvedValue({ season: { id: 1, name: 'Season 1' }, matchesRated: 0, rows: [] });
    render(<Leaderboard me={null} />);
    await waitFor(() => expect(screen.getByText(/no rated players/i)).toBeTruthy());
  });

  it('lists players under three games after the ranked ones, as provisional, and reads the rated count from the API', async () => {
    // carol has the highest SR after one game. She is not the leader: her
    // row goes below the ranked group under a "Provisional" eyebrow with no
    // rank number. "Matches rated" is the API's distinct-match count, not the
    // top player's game count.
    mockApi.leaderboard.mockResolvedValue({
      season: { id: 1, name: 'Season 1' },
      matchesRated: 5,
      rows: [
        { steamid: '3', name: 'carol', avatar: null, sr: 1500, wins: 1, losses: 0, games: 1, ranked: false },
        { steamid: '1', name: 'alice', avatar: null, sr: 1200, wins: 3, losses: 1, games: 4, ranked: true },
        { steamid: '2', name: 'bob', avatar: null, sr: 1100, wins: 1, losses: 3, games: 4, ranked: true },
      ],
    });
    const { container } = render(<Leaderboard me={null} />);
    await waitFor(() => expect(screen.getAllByText('alice')).toHaveLength(2));
    // carol appears once: in the table, not on the podium.
    expect(screen.getAllByText('carol')).toHaveLength(1);
    const names = [...container.querySelectorAll('tbody tr .lb__pcol')].map((c) => c.textContent);
    expect(names).toEqual(['alice', 'bob', 'carol']);
    expect(screen.getByText(/provisional, under 3 games/i)).toBeTruthy();
    const ranks = [...container.querySelectorAll('tbody td.rank')].map((c) => c.textContent);
    expect(ranks).toEqual(['01', '02', '–']);
    expect(container.querySelector('tbody tr.is-provisional')?.textContent).toMatch(/carol/);
    // The figure reads the API count (5), not max games (4).
    const figure = screen.getByText('Matches rated').parentElement as HTMLElement;
    expect(figure.textContent).toMatch(/5/);
    expect(figure.textContent).not.toMatch(/4/);
  });

  it('puts the top three ranked players by SR on the podium, never a provisional one', async () => {
    mockApi.leaderboard.mockResolvedValue({
      season: { id: 1, name: 'Season 1' },
      matchesRated: 9,
      rows: [
        { steamid: '9', name: 'zed', avatar: null, sr: 9000, wins: 1, losses: 0, games: 1, ranked: false },
        { steamid: '1', name: 'alice', avatar: null, sr: 1200, wins: 3, losses: 1, games: 4, ranked: true },
        { steamid: '4', name: 'dan', avatar: null, sr: 900, wins: 2, losses: 2, games: 4, ranked: true },
        { steamid: '2', name: 'bob', avatar: null, sr: 1100, wins: 1, losses: 3, games: 4, ranked: true },
        { steamid: '3', name: 'carol', avatar: null, sr: 1000, wins: 2, losses: 2, games: 4, ranked: true },
      ],
    });
    const { container } = render(<Leaderboard me={null} />);
    await waitFor(() => expect(container.querySelector('.lbpod')).toBeTruthy());
    const podium = [...container.querySelectorAll('.lbpod__name')].map((a) => a.textContent);
    expect(podium).toEqual(['alice', 'bob', 'carol']);
    expect(container.querySelector('.lbpod__card--1 dd')?.textContent).toBe('3W 1L');
  });

  it('shows no top-rated card when nobody is ranked yet', async () => {
    mockApi.leaderboard.mockResolvedValue({
      season: { id: 1, name: 'Season 1' },
      matchesRated: 1,
      rows: [
        { steamid: '3', name: 'carol', avatar: null, sr: 1500, wins: 1, losses: 0, games: 1, ranked: false },
      ],
    });
    render(<Leaderboard me={null} />);
    await waitFor(() => expect(screen.getAllByText('carol')).toHaveLength(1));
    expect(screen.queryByText('Top rated')).toBeNull();
  });

  it('marks the identity columns and the W, L, Win % columns so a phone can pin and hide them', async () => {
    mockApi.leaderboard.mockResolvedValue({
      season: { id: 1, name: 'Season 1' },
      matchesRated: 4,
      rows: [{ steamid: '1', name: 'alice', avatar: null, sr: 1200, wins: 3, losses: 1, games: 4, ranked: true, stats: { skeets: 2 } }],
    });
    const { container } = render(<Leaderboard me={null} />);
    await waitFor(() => expect(container.querySelector('tbody tr')).toBeTruthy());
    // Header and body agree cell for cell, or the sticky offsets would not
    // line up and a hidden column would leave its header behind.
    const headCls = [...container.querySelectorAll('thead th')].map((th) => th.className);
    const bodyCls = [...container.querySelectorAll('tbody td')].map((td) => td.className);
    for (const cls of [headCls, bodyCls]) {
      expect(cls[0]).toMatch(/\blb__rank\b/);
      expect(cls[1]).toMatch(/\blb__pcol\b/);
      expect(cls[2]).toMatch(/\blb__sr\b/);
      expect(cls.filter((c) => /\blb__wl\b/.test(c))).toHaveLength(3);
      expect(cls[3]).toMatch(/\blb__wl\b/);   // W
      expect(cls[4]).toMatch(/\blb__wl\b/);   // L
      expect(cls[5]).not.toMatch(/\blb__wl\b/); // Games stays
      expect(cls[6]).toMatch(/\blb__wl\b/);   // Win %
    }
  });
});

describe('Matches', () => {
  it('lists completed matches with campaign names, not slugs', async () => {
    mockApi.matches.mockResolvedValue({
      matches: [
        { id: 7, campaign: 'blood_harvest', endedAt: '2026-09-06T04:00:00', teamAScore: 900, teamBScore: 800, winner: 'a' },
      ],
      summary: {
        matches: 1, campaigns: 1, avgMargin: 100,
        closest: { id: 7, campaign: 'blood_harvest', teamAScore: 900, teamBScore: 800 },
        widest: { id: 7, campaign: 'blood_harvest', teamAScore: 900, teamBScore: 800 },
      },
    });
    render(<Matches />);
    // Appears twice now: in the summary tiles and in the row.
    await waitFor(() => expect(screen.getAllByText('Blood Harvest').length).toBeGreaterThan(0));
    // The winning side is marked on the row; a PUG's sides are its players, not "Team A".
    expect(screen.getByText('Won')).toBeTruthy();
    expect(screen.queryByText('Team A')).toBeNull();
    // The tile row comes with the same fetch, so it must render too.
    expect(screen.getByText('Matches', { selector: '.figure__label' })).toBeTruthy();
  });

  it("names a scrim or tournament game's teams and what it was part of", async () => {
    mockApi.matches.mockResolvedValue({
      matches: [{
        id: 798, campaign: 'blood_harvest', endedAt: '2026-10-23T08:44:00', teamAScore: 1107, teamBScore: 925, winner: 'a',
        players: { a: [], b: [] },
        booked: { kind: 'tournament', a: { name: 'Bone Breakage', tag: 'BB' }, b: { name: 'Poop Packers', tag: null }, event: { slug: 'cup', name: 'The Cup', matchId: 1 } },
      }],
    });
    render(<Matches />);
    await waitFor(() => expect(screen.getByText('Bone Breakage')).toBeTruthy());
    expect(screen.getByText('Poop Packers')).toBeTruthy();
    expect(screen.getByText('The Cup')).toBeTruthy();
  });

  it("names a PUG side after its lead player, not a per-match letter", async () => {
    mockApi.matches.mockResolvedValue({
      matches: [
        { id: 7, campaign: 'blood_harvest', endedAt: '2026-09-06T04:00:00', teamAScore: 900, teamBScore: 800,
          winner: 'a', teamALead: 'alice', teamBLead: 'bob' },
        { id: 8, campaign: 'dead_air', endedAt: '2026-09-07T04:00:00', teamAScore: 0, teamBScore: 100,
          winner: 'b', forfeitTeam: 'a', teamALead: 'carol', teamBLead: 'dave' },
      ],
    });
    render(<Matches />);
    await waitFor(() => expect(screen.getByTitle("alice's team")).toBeTruthy());
    expect(screen.getByText("carol's team forfeited")).toBeTruthy();
    expect(screen.queryByText(/Team A/)).toBeNull();
  });

  it('summarises with facts that outlive a single match, not per-match team labels', async () => {
    mockApi.matches.mockResolvedValue({
      matches: [
        { id: 7, campaign: 'blood_harvest', endedAt: '2026-09-06T04:00:00', teamAScore: 900, teamBScore: 800, winner: 'a' },
        { id: 8, campaign: 'dead_air', endedAt: '2026-09-07T04:00:00', teamAScore: 400, teamBScore: 100, winner: 'a' },
      ],
      // The server's figures over the whole season (tests/matchListSeasons.test.ts).
      summary: {
        matches: 2, campaigns: 2, avgMargin: 200,
        closest: { id: 7, campaign: 'blood_harvest', teamAScore: 900, teamBScore: 800 },
        widest: { id: 8, campaign: 'dead_air', teamAScore: 400, teamBScore: 100 },
      },
    });
    render(<Matches />);
    await waitFor(() => expect(screen.getByText('Matches', { selector: '.figure__label' })).toBeTruthy());
    // "Team A" is reassigned every match, so counting wins under it aggregates
    // different people from match to match and means nothing.
    expect(screen.queryByText('Team A wins')).toBeNull();
    expect(screen.queryByText('Team B wins')).toBeNull();
    // Margins of 100 and 300 average to 200.
    expect(screen.getByText('Avg margin')).toBeTruthy();
    expect(screen.getByText('200')).toBeTruthy();
  });
});

describe('MatchDetail', () => {
  it('shows the Saferoom Night strip for a Saferoom game, and none for a PUG', async () => {
    const base = {
      match: { id: 7, campaign: 'no_mercy', state: 'completed', endedAt: '2026-12-05T21:00:00', teamAScore: 900, teamBScore: 800, winner: 'a', kind: 'scrim' },
      maps: [], players: [], demos: [], events: [],
    };
    mockApi.match.mockResolvedValue({ ...base, saferoom: { nightDate: '2026-12-05', game: 3 } });
    const { container, unmount } = render(<MatchDetail id="7" me={null} />);
    await waitFor(() => expect(container.querySelector('.mdsaferoom')).toBeTruthy());
    expect(container.querySelector('.mdsaferoom__kind')?.textContent).toBe('Saferoom Night');
    expect(container.querySelector('.mdsaferoom__what')?.textContent).toBe('2026-12-05 · Game 3 · not ranked');
    expect(container.querySelector('.mdbooked:not(.mdsaferoom)')).toBeNull();
    unmount();
    // Another id, so nothing the first render fetched is reused.
    mockApi.match.mockResolvedValue({ ...base, match: { ...base.match, id: 8, kind: 'pug' }, saferoom: null });
    const pug = render(<MatchDetail id="8" me={null} />);
    await waitFor(() => expect(mockApi.match).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(pug.container.textContent).toContain('Match #8'));
    expect(pug.container.querySelector('.mdsaferoom')).toBeNull();
  });

  it('shows the Unranked strip for an unranked game, and none for a PUG', async () => {
    const base = {
      match: { id: 17, campaign: 'no_mercy', state: 'completed', endedAt: '2026-12-08T21:00:00', teamAScore: 900, teamBScore: 800, winner: 'a', kind: 'unranked' },
      maps: [], players: [], demos: [], events: [], saferoom: null,
    };
    mockApi.match.mockResolvedValue(base);
    const { container, unmount } = render(<MatchDetail id="17" me={null} />);
    await waitFor(() => expect(container.querySelector('.mdunranked')).toBeTruthy());
    expect(container.querySelector('.mdunranked .mdbooked__kind')?.textContent).toBe('Unranked');
    expect(container.querySelector('.mdsaferoom')).toBeNull();
    unmount();
    mockApi.match.mockResolvedValue({ ...base, match: { ...base.match, id: 18, kind: 'pug' } });
    const pug = render(<MatchDetail id="18" me={null} />);
    await waitFor(() => expect(pug.container.textContent).toContain('Match #18'));
    expect(pug.container.querySelector('.mdunranked')).toBeNull();
  });

  it('renders match totals plus a per-map section with that map own stats', async () => {
    mockApi.match.mockResolvedValue({
      match: { id: 7, campaign: 'no_mercy', state: 'completed', endedAt: '2026-09-06T04:00:00', teamAScore: 900, teamBScore: 800, winner: 'a' },
      maps: [{
        ordinal: 0, map: 'l4d_hospital01_apartment', teamAScore: 400, teamBScore: 300,
        stats: { '1': { ck: 2, sidmg: 10 }, '2': { ck: 3, sidmg: 20 } },
      }],
      players: [
        { steamid: '1', name: 'alice', team: 'a', siDamage: 10, siKills: 1, commonKills: 2, ffDealt: 3, revives: 4, srDelta: 12 },
        { steamid: '2', name: 'bob', team: 'b', siDamage: 20, siKills: 2, commonKills: 3, ffDealt: 4, revives: 5, srDelta: -12 },
      ],
      demos: [],
      events: [],
    });
    const { container } = render(<MatchDetail id="7" me="1" />);
    // The map name now sits in a heading alongside its score, so match on the
    // heading rather than on the bare name.
    await waitFor(() => expect(
      screen.getByText((_t, el) => el?.tagName === 'H3'
        && /Map 1 · The Apartments/.test(el.textContent ?? '')),
    ).toBeTruthy());
    expect(screen.getByText('Match totals')).toBeTruthy();
    // Totals table and the map table both render both teams.
    expect(screen.getAllByText('Team A').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Team B').length).toBeGreaterThan(0);
    expect(container.querySelectorAll('table').length).toBe(2);
  });

  it('shows each player SR change beside their name once the match is over', async () => {
    mockApi.match.mockResolvedValue(matchWith({
      players: [
        { steamid: '1', name: 'alice', team: 'a', siDamage: 10, siKills: 1, commonKills: 2, ffDealt: 3, revives: 4, srDelta: 12 },
        { steamid: '2', name: 'bob', team: 'b', siDamage: 20, siKills: 2, commonKills: 3, ffDealt: 4, revives: 5, srDelta: -12 },
        { steamid: '3', name: 'carol', team: 'b', siDamage: 0, siKills: 0, commonKills: 0, ffDealt: 0, revives: 0, srDelta: null },
      ],
    }));
    const { container } = render(<MatchDetail id="7" me="1" />);
    await waitFor(() => expect(container.querySelector('.versus')).toBeTruthy());
    const versus = container.querySelector('.versus')!;
    expect(versus.querySelector('.delta--up')?.textContent).toBe('+12');
    expect(versus.querySelector('.delta--down')?.textContent).toMatch(/12/);
    // Unrated: nothing, not "+0".
    expect(versus.querySelectorAll('.delta').length).toBe(2);
    expect(versus.textContent).toContain('carol');
  });

  it('shows the health-run scoring (test) panel only when the match has one', async () => {
    mockApi.match.mockResolvedValue(matchWith({}));
    const { unmount } = render(<MatchDetail id="7" me="1" />);
    expect(await screen.findByText('Match totals')).toBeTruthy();
    expect(screen.queryByText('Health-run scoring (test)')).toBeNull();
    unmount();
    mockApi.match.mockResolvedValue(matchWith({
      healthRun: {
        recalculated: true, complete: true, totalA: 811, totalB: 322, otherWinner: false,
        maps: [{ ordinal: 0, map: 'l4d_hospital01_apartment', halves: [
          { half: 1, team: 'a', walk: 494, tank: 186, door: 131, total: 811, tankDamage: 100, tankHealth: 86, hadTank: true, survivorsIn: 3, recalculated: true },
        ] }],
      },
    }));
    render(<MatchDetail id="7" me={null} />);
    expect(await screen.findByText('Health-run scoring (test)')).toBeTruthy();
    expect(screen.getByTestId('healthrun-recalc')).toBeTruthy();
    expect(screen.getByTestId('healthrun-totals').textContent).toMatch(/Team A 811 \/ Team B 322/);
  });

  it('offers the chat log to staff on a finished match, and to nobody else', async () => {
    mockChat.mockResolvedValue({ lines: [] });
    mockApi.match.mockResolvedValue(matchWith({}));
    const { unmount } = render(<MatchDetail id="7" me="1" staff />);
    expect(await screen.findByText('Chat log')).toBeTruthy();
    unmount();
    mockApi.match.mockResolvedValue(matchWith({}));
    const { container } = render(<MatchDetail id="7" me="1" />);
    await waitFor(() => expect(container.querySelector('.versus')).toBeTruthy());
    expect(screen.queryByText('Chat log')).toBeNull();
  });

  it('offers Drill this on a finished match beside the replay, signed in or not', async () => {
    mockApi.match.mockResolvedValue(matchWith({}));
    const { unmount } = render(<MatchDetail id="7" me="1" />);
    expect(await screen.findByRole('button', { name: 'Drill this' })).toBeTruthy();
    unmount();
    mockApi.match.mockResolvedValue(matchWith({}));
    render(<MatchDetail id="7" me={null} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Drill this' }));
    expect(screen.getByRole('link', { name: 'Log in to start a drill server' })).toBeTruthy();
  });

  it('shows no SR changes on a voided match, whose ratings were rebuilt without it', async () => {
    mockApi.match.mockResolvedValue(matchWith({
      match: { id: 7, campaign: 'no_mercy', state: 'completed', endedAt: '2026-09-06T04:00:00', teamAScore: 900, teamBScore: 800, winner: 'a', voidedAt: '2026-09-07T00:00:00' },
    }));
    const { container } = render(<MatchDetail id="7" me="1" />);
    await waitFor(() => expect(container.querySelector('.versus')).toBeTruthy());
    expect(container.querySelectorAll('.versus .delta').length).toBe(0);
  });

  it('says so rather than faking zeros when a match has no per-map stats', async () => {
    mockApi.match.mockResolvedValue({
      match: { id: 7, campaign: 'no_mercy', state: 'completed', endedAt: '2026-09-06T04:00:00', teamAScore: 900, teamBScore: 800, winner: 'a' },
      maps: [{ ordinal: 0, map: 'l4d_hospital01_apartment', teamAScore: 400, teamBScore: 300, stats: {} }],
      players: [
        { steamid: '1', name: 'alice', team: 'a', siDamage: 10, siKills: 1, commonKills: 2, ffDealt: 3, revives: 4, srDelta: 12 },
      ],
      demos: [], events: [],
    });
    render(<MatchDetail id="7" me="1" />);
    await waitFor(() => expect(
      screen.getByText('Per-map stats were not captured for this match.'),
    ).toBeTruthy());
  });

  /** The fixture above, plus whatever this test needs. */
  const matchWith = (over: Record<string, unknown>) => ({
    match: { id: 7, campaign: 'no_mercy', state: 'completed', endedAt: '2026-09-06T04:00:00', teamAScore: 900, teamBScore: 800, winner: 'a' },
    maps: [{ ordinal: 0, map: 'l4d_hospital01_apartment', teamAScore: 400, teamBScore: 300, stats: {} }],
    players: [
      { steamid: '1', name: 'alice', team: 'a', siDamage: 10, siKills: 1, commonKills: 2, ffDealt: 3, revives: 4, srDelta: 12 },
    ],
    demos: [], events: [],
    ...over,
  });

  const FORECAST = {
    srA: 1400, srB: 1200, srGap: 200, muGap: 2,
    muA: 27, muB: 25, sigmaA: 6.5, sigmaB: 6.5,
    winProbA: 0.62, winProbB: 0.38, ratedA: 4, ratedB: 4, source: 'history' as const,
  };

  it('tags both members of a duo on the roster, and nobody else', async () => {
    mockApi.match.mockResolvedValue(matchWith({
      players: [
        { steamid: '1', name: 'alice', team: 'a', siDamage: 0, siKills: 0, commonKills: 0, ffDealt: 0, revives: 0, srDelta: 12, duoPartner: '2' },
        { steamid: '2', name: 'bob', team: 'a', siDamage: 0, siKills: 0, commonKills: 0, ffDealt: 0, revives: 0, srDelta: 10, duoPartner: '1' },
        { steamid: '3', name: 'carol', team: 'b', siDamage: 0, siKills: 0, commonKills: 0, ffDealt: 0, revives: 0, srDelta: -12, duoPartner: null },
        { steamid: '4', name: 'dan', team: 'b', siDamage: 0, siKills: 0, commonKills: 0, ffDealt: 0, revives: 0, srDelta: -10 },
      ],
    }));
    const { container } = render(<MatchDetail id="7" me="1" />);
    await waitFor(() => expect(container.querySelector('.versus')).toBeTruthy());
    const [sideA, sideB] = [...container.querySelectorAll('.versus__names')];
    expect(sideA.querySelectorAll('.duotag').length).toBe(2);
    expect(sideA.querySelector('.duotag')!.textContent).toBe('Duo');
    expect(sideB.querySelectorAll('.duotag').length).toBe(0);
  });

  it('tags a duo on an aborted match too, where no SR is shown', async () => {
    mockApi.match.mockResolvedValue(matchWith({
      match: { id: 7, campaign: 'no_mercy', state: 'aborted', endedAt: '2026-09-06T04:00:00', teamAScore: 0, teamBScore: 0, winner: null },
      players: [
        { steamid: '1', name: 'alice', team: 'a', siDamage: 0, siKills: 0, commonKills: 0, ffDealt: 0, revives: 0, srDelta: null, duoPartner: '2' },
        { steamid: '2', name: 'bob', team: 'a', siDamage: 0, siKills: 0, commonKills: 0, ffDealt: 0, revives: 0, srDelta: null, duoPartner: '1' },
      ],
    }));
    const { container } = render(<MatchDetail id="7" me="1" />);
    await waitFor(() => expect(container.querySelector('.versus')).toBeTruthy());
    expect(container.querySelectorAll('.versus .duotag').length).toBe(2);
  });

  it('shows the forecast when the server sent one, naming the favoured team', async () => {
    mockApi.match.mockResolvedValue(matchWith({ forecast: FORECAST }));
    render(<MatchDetail id="7" me="1" />);
    await waitFor(() => expect(screen.getByText(/Forecast/)).toBeTruthy());
    expect(screen.getByText('1400 SR, 62% to win')).toBeTruthy();
    expect(screen.getByText('1200 SR, 38% to win')).toBeTruthy();
    expect(screen.getByText(/200 SR to Team A/)).toBeTruthy();
    expect(screen.queryByText(/the underdog won/)).toBeNull();
  });

  // Match 40, the case that prompted this: a 114 SR gap next to 50/50 odds,
  // which reads as broken until the panel says the SR lead is confidence
  // rather than skill.
  it('shows an SR lead with no skill lead as even on skill', async () => {
    mockApi.match.mockResolvedValue(matchWith({
      forecast: { ...FORECAST, srA: 1012, srB: 1126, srGap: -114, muGap: 0.008, winProbA: 0.5, winProbB: 0.5 },
    }));
    render(<MatchDetail id="7" me="1" />);
    await waitFor(() => expect(screen.getByText(/114 SR to Team B/)).toBeTruthy());
    const rows = [...document.querySelectorAll('.forecast__kv tr')].map((r) => r.textContent ?? '');
    expect(rows.find((r) => r.includes('Gap on skill'))).toMatch(/even/);
  });

  it('calls out an upset when the favoured team lost', async () => {
    mockApi.match.mockResolvedValue(matchWith({
      match: { id: 7, campaign: 'no_mercy', state: 'completed', endedAt: '2026-09-06T04:00:00', teamAScore: 800, teamBScore: 900, winner: 'b' },
      forecast: FORECAST,
    }));
    render(<MatchDetail id="7" me="1" />);
    await waitFor(() => expect(screen.getByText(/the underdog won/)).toBeTruthy());
  });

  // The server omits the field entirely for a non-admin, so there is nothing
  // for the page to leak.
  it('shows no forecast at all when the server sent none', async () => {
    mockApi.match.mockResolvedValue(matchWith({}));
    render(<MatchDetail id="7" me="1" />);
    await waitFor(() => expect(screen.getByText('Match totals')).toBeTruthy());
    expect(screen.queryByText(/Forecast/)).toBeNull();
  });

  describe('3D view', () => {
    const MANIFEST = {
      format: 'theatre-manifest/2', version: 'v1', generated: 'x', viewer: { mirrors: false },
      maps: { l4d_hospital01_apartment: { lit: true, low: true, bytes: 20_000_000 } },
    };
    const twoMaps = {
      maps: [
        { ordinal: 0, map: 'l4d_hospital01_apartment', teamAScore: 400, teamBScore: 300, stats: {} },
        { ordinal: 1, map: 'l4d_hospital02_subway', teamAScore: 400, teamBScore: 300, stats: {} },
      ],
      demos: [{ ordinal: 0, map: 'l4d_hospital01_apartment', bytes: 29_000_000 }],
    };
    beforeEach(() => {
      resetTheatreCache();
      vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(MANIFEST))));
    });
    afterEach(() => {
      vi.unstubAllGlobals();
      try { localStorage.clear(); } catch { /* none */ }
      history.replaceState(null, '', '/');
    });
    const frameSrc = (c: Element) => new URL(c.querySelector('iframe')!.getAttribute('src')!, 'https://riversidepug.com');

    it('offers 3D only for a map with a demo, and opens the viewer on that demo', async () => {
      mockApi.match.mockResolvedValue(matchWith(twoMaps));
      const { container } = render(<MatchDetail id="7" me="1" />);
      await waitFor(() => expect(screen.getByRole('tab', { name: '3D' })).toBeTruthy());
      fireEvent.click(screen.getByRole('tab', { name: '3D' }));
      await waitFor(() => expect(container.querySelector('iframe.theatre3d__frame')).toBeTruthy());
      const src = frameSrc(container);
      expect(src.searchParams.get('demo')).toBe('/api/matches/7/demos/0');
      expect(src.searchParams.get('match')).toBe('7');
      expect(src.searchParams.get('embed')).toBe('1');
      expect(src.searchParams.get('assets')).toBe('/theatre/v1/');
      expect(location.hash).toBe('#map-1-3d');
      // the pick is remembered for this browser
      expect(localStorage.getItem('theatre.view')).toBe('3d');
      // Map 2 has no demo: no view switch there, and the 2D replay is back.
      fireEvent.click(screen.getByRole('tab', { name: /Map 2/ }));
      await waitFor(() => expect(screen.queryByRole('tab', { name: '3D' })).toBeNull());
      expect(container.querySelector('iframe')).toBeNull();
    });

    it('opens on 3D when this browser picked 3D last, and the 2D switch goes back', async () => {
      localStorage.setItem('theatre.view', '3d');
      mockApi.match.mockResolvedValue(matchWith(twoMaps));
      const { container } = render(<MatchDetail id="7" me="1" />);
      await waitFor(() => expect(container.querySelector('iframe.theatre3d__frame')).toBeTruthy());
      fireEvent.click(screen.getByRole('tab', { name: '2D' }));
      await waitFor(() => expect(container.querySelector('iframe')).toBeNull());
      expect(localStorage.getItem('theatre.view')).toBe('2d');
      expect(location.hash).toBe('#map-1');
    });

    it('falls back to 2D by default for a map not converted yet, but still explains it on a 3D click', async () => {
      localStorage.setItem('theatre.view', '3d');
      mockApi.match.mockResolvedValue(matchWith({
        maps: [{ ordinal: 0, map: 'l4d_vs_farm05_cornfield', teamAScore: 1, teamBScore: 2, stats: {} }],
        demos: [{ ordinal: 0, map: 'l4d_vs_farm05_cornfield', bytes: 1 }],
      }));
      const { container } = render(<MatchDetail id="7" me="1" />);
      await waitFor(() => expect(screen.getByRole('tab', { name: '3D' })).toBeTruthy());
      await waitFor(() => expect(screen.getByRole('tab', { name: '2D' }).getAttribute('aria-selected')).toBe('true'));
      expect(container.querySelector('iframe')).toBeNull();
      fireEvent.click(screen.getByRole('tab', { name: '3D' }));
      await waitFor(() => expect(screen.getByText(/has not been converted to 3D yet/)).toBeTruthy());
    });

    it('starts on 2D where WebGL2 is missing (the test browser has none) with nothing picked', async () => {
      mockApi.match.mockResolvedValue(matchWith(twoMaps));
      const { container } = render(<MatchDetail id="7" me="1" />);
      await waitFor(() => expect(screen.getByRole('tab', { name: '2D' }).getAttribute('aria-selected')).toBe('true'));
      expect(container.querySelector('iframe')).toBeNull();
    });

    it('a #map-N-3d link wins over a stored 2D pick', async () => {
      localStorage.setItem('theatre.view', '2d');
      history.replaceState(null, '', '#map-1-3d');
      mockApi.match.mockResolvedValue(matchWith(twoMaps));
      const { container } = render(<MatchDetail id="7" me="1" />);
      await waitFor(() => expect(container.querySelector('iframe.theatre3d__frame')).toBeTruthy());
    });

    it('gives an aborted match with a demo but no map result a map panel and the 3D view', async () => {
      localStorage.setItem('theatre.view', '3d');
      mockApi.match.mockResolvedValue(matchWith({
        match: { id: 7, campaign: 'no_mercy', state: 'aborted', endedAt: '2026-09-06T04:00:00', teamAScore: 0, teamBScore: 0, winner: null },
        maps: [],
        demos: [{ ordinal: 0, map: 'l4d_hospital01_apartment', bytes: 29_000_000 }],
      }));
      const { container } = render(<MatchDetail id="7" me="1" />);
      await waitFor(() => expect(container.querySelector('iframe.theatre3d__frame')).toBeTruthy());
      expect(screen.getByText(/not recorded/)).toBeTruthy();
      expect(frameSrc(container).searchParams.get('demo')).toBe('/api/matches/7/demos/0');
    });

    it('never offers 3D on a match without demos', async () => {
      mockApi.match.mockResolvedValue(matchWith({}));
      render(<MatchDetail id="7" me="1" />);
      await waitFor(() => expect(screen.getByText('Match totals')).toBeTruthy());
      expect(screen.queryByRole('tab', { name: '3D' })).toBeNull();
    });
  });

  it('says a forecast built from fewer than eight rated players is exactly that', async () => {
    mockApi.match.mockResolvedValue(matchWith({
      forecast: { ...FORECAST, ratedA: 4, ratedB: 3 },
    }));
    render(<MatchDetail id="7" me="1" />);
    await waitFor(() => expect(screen.getByText(/Built from 4 v 3 players/)).toBeTruthy());
  });

  // Admin only, mirroring the forecast panel above: the server omits the
  // field entirely for anyone else, so there is nothing here to render.
  it('shows who watched on SourceTV when the server sent sessions, with the matched account linked', async () => {
    mockApi.match.mockResolvedValue(matchWith({
      sourcetv: [{
        id: 1, name: 'Watcher', country: 'US',
        joinedAt: '2026-09-11T00:00:00', leftAt: '2026-09-11T00:10:00', leaveReason: 'Disconnect',
        accounts: [{ steamid: '1', name: 'alice' }],
      }],
    }));
    const { container } = render(<MatchDetail id="7" me="1" />);
    await waitFor(() => expect(screen.getByText('SourceTV watchers')).toBeTruthy());
    expect(screen.getByText('Watcher')).toBeTruthy();
    expect(screen.getByText(/US/)).toBeTruthy();
    expect(screen.getByText(/Disconnect/)).toBeTruthy();
    expect(screen.getByText(/same connection as/)).toBeTruthy();
    const link = container.querySelector('a[href="/player/1"]');
    expect(link?.textContent).toBe('alice');
  });

  it('says nobody watched when the server sent an empty SourceTV list, and "no known account" for an unmatched session', async () => {
    mockApi.match.mockResolvedValue(matchWith({ sourcetv: [] }));
    render(<MatchDetail id="7" me="1" />);
    await waitFor(() => expect(screen.getByText('SourceTV watchers')).toBeTruthy());
    expect(screen.getByText('Nobody watched on SourceTV.')).toBeTruthy();

    cleanup();
    mockApi.match.mockResolvedValue(matchWith({
      sourcetv: [{
        id: 2, name: 'Lurker', country: null,
        joinedAt: '2026-09-11T00:00:00', leftAt: null, leaveReason: null,
        accounts: [],
      }],
    }));
    render(<MatchDetail id="7" me="1" />);
    await waitFor(() => expect(screen.getByText('Lurker')).toBeTruthy());
    expect(screen.getByText(/no known account/)).toBeTruthy();
  });

  // The server omits the field entirely for a non-admin, so there is nothing
  // for the page to leak, and the panel must not render at all.
  it('shows no SourceTV panel when the server sent no sourcetv field', async () => {
    mockApi.match.mockResolvedValue(matchWith({}));
    render(<MatchDetail id="7" me="1" />);
    await waitFor(() => expect(screen.getByText('Match totals')).toBeTruthy());
    expect(screen.queryByText('SourceTV watchers')).toBeNull();
  });

  it('shows a not-found message instead of blowing up on a bad id', async () => {
    mockApi.match.mockRejectedValue(new Error('404'));
    render(<MatchDetail id="999" me={null} />);
    await waitFor(() => expect(screen.getByText(/match not found/i)).toBeTruthy());
  });

  // 2026-09-21: the same /match/:id link an admin-feed post gives out while
  // the match is still running, so it has to say something other than "Match
  // not found." until it ends.
  // 2026-11-06: a live match goes straight to its card on the Live page
  // (/live#match-N); the in-progress note was one more click to get there.
  it('swaps a live match for its card on the Live page', async () => {
    window.history.replaceState(null, '', '/match/103');
    mockApi.match.mockResolvedValue({ ongoing: true, id: 103, campaign: 'no_mercy', state: 'live' });
    render(<LocationProvider><MatchDetail id="103" me={null} /></LocationProvider>);
    await waitFor(() => expect(window.location.pathname + window.location.hash).toBe('/live#match-103'));
    // None of the fields a finished match renders are on the page.
    expect(screen.queryByText('Match totals')).toBeNull();
    window.history.replaceState(null, '', '/');
  });

  it('says a match is waiting for a server, or being set up, in those words, with a link to Live', async () => {
    window.history.replaceState(null, '', '/match/104');
    mockApi.match.mockResolvedValue({ ongoing: true, id: 104, campaign: 'no_mercy', state: 'waiting' });
    render(<LocationProvider><MatchDetail id="104" me={null} /></LocationProvider>);
    await waitFor(() => expect(screen.getByText(/Waiting for a server/)).toBeTruthy());
    expect(screen.getByText('Match #104: No Mercy')).toBeTruthy();
    expect((screen.getByText('Live page') as HTMLAnchorElement).getAttribute('href')).toBe('/live#match-104');
    expect(window.location.pathname).toBe('/match/104');

    expect(screen.queryByTestId('health-run-notice')).toBeNull();

    mockApi.match.mockResolvedValue({ ongoing: true, id: 105, campaign: 'no_mercy', state: 'configuring', healthRun: true });
    render(<LocationProvider><MatchDetail id="105" me={null} /></LocationProvider>);
    await waitFor(() => expect(screen.getByText(/Setting up the server/)).toBeTruthy());
    expect(screen.getByTestId('health-run-notice').querySelector('a')!.getAttribute('href')).toBe('/scoring');
    window.history.replaceState(null, '', '/');
  });

  it('shows one map at a time, with a chip row to pick another', async () => {
    mockApi.match.mockResolvedValue({
      match: { id: 7, campaign: 'no_mercy', state: 'completed', endedAt: '2026-09-06T04:00:00', teamAScore: 900, teamBScore: 800, winner: 'a' },
      maps: [
        { ordinal: 0, map: 'l4d_vs_farm01_hilltop', teamAScore: 54, teamBScore: 51, stats: { '1': { ck: 2 } } },
        { ordinal: 1, map: 'l4d_vs_farm02_traintunnel', teamAScore: 300, teamBScore: 20, stats: { '1': { ck: 9 } } },
      ],
      players: [
        { steamid: '1', name: 'alice', team: 'a', siDamage: 10, siKills: 1, commonKills: 2, ffDealt: 3, revives: 4, srDelta: 12 },
      ],
      demos: [], events: [], rounds: [],
    });
    render(<MatchDetail id="7" me="1" />);
    const heading = (re: RegExp) => (_t: string, el: Element | null) =>
      el?.tagName === 'H3' && re.test(el.textContent ?? '');
    await waitFor(() => expect(screen.getByText(heading(/Map 1 · The Woods/))).toBeTruthy());
    // One viewer, not one per map: a single round switch on the page.
    expect(screen.getAllByText('Round 1')).toHaveLength(1);
    expect(screen.queryByText(heading(/Map 2 · The Tunnel/))).toBeNull();
    fireEvent.click(screen.getByRole('tab', { name: /Map 2/ }));
    await waitFor(() => expect(screen.getByText(heading(/Map 2 · The Tunnel/))).toBeTruthy());
    expect(screen.queryByText(heading(/Map 1 · The Woods/))).toBeNull();
    expect(location.hash).toBe('#map-2');
  });

  it('names which team held which side under the map instead of per-half tables', async () => {
    mockApi.match.mockResolvedValue({
      match: { id: 7, campaign: 'no_mercy', state: 'completed', endedAt: '2026-09-06T04:00:00', teamAScore: 900, teamBScore: 800, winner: 'a' },
      maps: [{ ordinal: 0, map: 'l4d_hospital01_apartment', teamAScore: 400, teamBScore: 300, stats: {} }],
      players: [
        { steamid: '1', name: 'alice', team: 'a', siDamage: 10, siKills: 1, commonKills: 2, ffDealt: 3, revives: 4, srDelta: 12 },
      ],
      demos: [], events: [],
      rounds: [
        { ordinal: 0, half: 2, survTeam: 'b', score: 250, endedAt: null, reliable: true, byPlayer: {} },
        { ordinal: 0, half: 1, survTeam: 'a', score: 300, endedAt: '2026-09-06 04:00', reliable: true, byPlayer: {} },
      ],
    });
    const { container } = render(<MatchDetail id="7" me="1" />);
    await waitFor(() => expect(
      screen.getByText('Half 1: Team A survivors · Half 2: Team B survivors'),
    ).toBeTruthy());
    // Only the match totals table: no per-map stats here, and no round tables any more.
    expect(container.querySelectorAll('table').length).toBe(1);
    expect(screen.queryByText(/Round data was not captured/)).toBeNull();
  });

  it('says "not recorded" for a map whose score cannot be trusted, never 0 - 0', async () => {
    // Match 18 (2026-09-14): the plugin could not attribute two round scores
    // and the dump carried 0 for them. The API flags such a map recorded:
    // false, and the chip and heading must both say so instead of showing a
    // scoreline that never happened.
    mockApi.match.mockResolvedValue({
      match: { id: 18, campaign: 'dead_air', state: 'completed', endedAt: '2026-09-14T04:00:00', teamAScore: 900, teamBScore: 800, winner: 'a' },
      maps: [
        { ordinal: 0, map: 'l4d_vs_airport01_greenhouse', teamAScore: 0, teamBScore: 0, stats: {}, recorded: false },
        { ordinal: 1, map: 'l4d_vs_airport02_offices', teamAScore: 300, teamBScore: 200, stats: {}, recorded: true },
      ],
      players: [
        { steamid: '1', name: 'alice', team: 'a', siDamage: 10, siKills: 1, commonKills: 2, ffDealt: 3, revives: 4, srDelta: 12 },
      ],
      demos: [], events: [], rounds: [],
    });
    // The chip-row test above leaves #map-2 in the URL; this one must open
    // on map 1 to read its heading.
    history.replaceState(null, '', location.pathname);
    render(<MatchDetail id="18" me="1" />);
    await waitFor(() => expect(screen.getByRole('tab', { name: /Map 1/ })).toBeTruthy());
    // Chip and heading for the unrecorded map.
    expect(screen.getByRole('tab', { name: /Map 1/ }).textContent).toMatch(/not recorded/);
    expect(screen.getByRole('tab', { name: /Map 1/ }).textContent).not.toMatch(/0 - 0/);
    const h3 = screen.getByText((_t, el) => el?.tagName === 'H3' && /Map 1 ·/.test(el.textContent ?? ''));
    expect(h3.textContent).toMatch(/not recorded/);
    expect(h3.textContent).not.toMatch(/0 - 0/);
    // The recorded map keeps its scoreline.
    expect(screen.getByRole('tab', { name: /Map 2/ }).textContent).toMatch(/300 - 200/);
  });

  it('still renders its stats when the replay endpoints 404, a map with no replay row', async () => {
    // A map played before recording existed has no match_replays row. The
    // viewer renders its own error state for that; the page must not add a
    // second one, and must not throw getting there.
    mockApi.match.mockResolvedValue({
      match: { id: 7, campaign: 'no_mercy', state: 'completed', endedAt: '2026-09-06T04:00:00', teamAScore: 900, teamBScore: 800, winner: 'a' },
      maps: [{ ordinal: 0, map: 'l4d_hospital01_apartment', teamAScore: 400, teamBScore: 300, stats: {} }],
      players: [
        { steamid: '1', name: 'alice', team: 'a', siDamage: 10, siKills: 1, commonKills: 2, ffDealt: 3, revives: 4, srDelta: 12 },
      ],
      demos: [], events: [],
    });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: false, status: 404, json: async () => ({ error: 'no such replay' }),
      headers: new Headers(), arrayBuffer: async () => new ArrayBuffer(0),
    }));
    try {
      render(<MatchDetail id="7" me="1" />);
      await waitFor(() => expect(screen.getByText('Match totals')).toBeTruthy());
      // The round switch is the page's own markup, not the viewer's, so it
      // renders regardless of whether the viewer itself could load anything.
      expect(screen.getByText('Round 1')).toBeTruthy();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});


describe('Profile', () => {
  const profile = {
    player: {
      steamid: '1', name: 'alice', avatar: null, createdAt: '2026-01-01T00:00:00',
      bio: null, pronouns: null, country: null, twitchName: null,
    },
    social: [],
    rating: { sr: 1200, mu: 25, sigma: 8, wins: 3, losses: 1 },
    totals: { games: 4, siDamage: 10, siKills: 1, commonKills: 2, ffDealt: 3, revives: 4 },
    matches: [
      { id: 7, campaign: 'dead_air', endedAt: '2026-09-06T04:00:00', teamAScore: 9, teamBScore: 8, winner: 'a' as const, team: 'a' as const, result: 'win' as const, srDelta: 12 },
    ],
    history: [{ matchId: 6, sr: 1100 }, { matchId: 7, sr: 1200 }],
  };

  it('renders rating, totals and recent matches', async () => {
    mockApi.profile.mockResolvedValue(profile);
    render(<Profile steamid="1" />);
    await waitFor(() => expect(screen.getByText('alice')).toBeTruthy());
    // history's peak (1200) equals the current rating, so the same number
    // appears three times: the rating hero and the SR card's Now and Peak
    // figures (the header leaves Peak to the card when the card draws it).
    expect(screen.getAllByText('1200')).toHaveLength(3);
    expect(screen.getByText('Dead Air')).toBeTruthy();
    // Shown twice by design: beside the rating hero, and in the match row.
    expect(screen.getAllByText('+12')).toHaveLength(2);
  });

  it('notes an unrated player rather than rendering a blank rating', async () => {
    mockApi.profile.mockResolvedValue({ ...profile, rating: null, matches: [], history: [] });
    render(<Profile steamid="1" />);
    await waitFor(() => expect(screen.getByText(/unrated this season/i)).toBeTruthy());
  });

  // By-map mixes every campaign a player has touched, so a bare chapter name
  // there identifies nothing once dlc4 chapters share names with L4D1 ones.
  it('qualifies by-map rows with their campaign', async () => {
    mockApi.profile.mockResolvedValue({
      ...profile,
      byMap: [
        { map: 'c1m2_streets', campaignName: 'Dead Center', games: 3, wins: 1, losses: 2, stats: {}, avgStats: {} },
      ],
    });
    render(<Profile steamid="1" />);
    expect(await screen.findByText(/Dead Center 2 · Streets/)).toBeTruthy();
  });

  // The bar is the rate itself (not how often the map came up), and a map
  // with only a few games folds away instead of topping the list at 0%.
  it('draws by-map bars as the win rate and folds small samples away', async () => {
    mockApi.profile.mockResolvedValue({
      ...profile,
      byMap: [
        { map: 'c1m2_streets', campaignName: 'Dead Center', games: 2, wins: 0, losses: 2, stats: {}, avgStats: {} },
        { map: 'l4d_hospital01_apartment', campaignName: 'No Mercy', games: 20, wins: 15, losses: 5, stats: {}, avgStats: {} },
      ],
    });
    const { container } = render(<Profile steamid="1" />);
    await screen.findByText(/No Mercy 1/);
    const rows = [...container.querySelectorAll('.bars > .bar')];
    expect(rows).toHaveLength(1);
    expect((rows[0]!.querySelector('.bar__fill') as HTMLElement).style.width).toBe('75%');
    expect(rows[0]!.querySelector('.bar__mark')).toBeTruthy();
    const few = container.querySelector('.bars__few')!;
    expect(few.querySelector('summary')!.textContent).toBe('1 map with fewer than 5 games');
    expect(few.querySelector('.bar--dim')).toBeTruthy();
    expect(few.querySelector('.bar__fill--neutral')).toBeTruthy();
  });
});

describe('skill stats display', () => {
  it('renders skill stat columns on the match page', async () => {
    mockApi.match.mockResolvedValue({
      match: { id: 7, campaign: 'no_mercy', state: 'completed', endedAt: '2026-09-06T04:00:00', teamAScore: 900, teamBScore: 800, winner: 'a' },
      maps: [{ ordinal: 0, map: 'l4d_hospital01_apartment', teamAScore: 400, teamBScore: 300 }],
      players: [
        { steamid: '1', name: 'alice', team: 'a', siDamage: 10, siKills: 1, commonKills: 2, ffDealt: 3, revives: 4, srDelta: 12,
          stats: { skeets: 2, deadstops: 1, tank_damage: 1699 } },
        { steamid: '2', name: 'bob', team: 'b', siDamage: 20, siKills: 2, commonKills: 3, ffDealt: 4, revives: 5, srDelta: -12,
          stats: {} },
      ],
    });
    render(<MatchDetail id="7" me="1" />);
    await waitFor(() => expect(screen.getAllByText('Skeets').length).toBeGreaterThan(0));
    // Appears twice: alice's own row, and the team total row (the match totals
    // table now shows one, per task 5), since alice is the only source of it.
    expect(screen.getAllByText('1699')).toHaveLength(2);
  });

  it('renders a headline card as present-against-absent when only one team recorded the stat', async () => {
    // sideTotals (matchTotals.ts) needs the registry to know tank_damage is a
    // survivor-side stat; without it the headline card would not appear at
    // all, which is a different bug than the one this pins: that a team with
    // no recorded value reads as "n/a", not as a fabricated 0 to compare
    // against the other team's real number.
    mockApi.match.mockResolvedValue({
      match: { id: 10, campaign: 'no_mercy', state: 'completed', endedAt: '2026-09-06T04:00:00', teamAScore: 900, teamBScore: 800, winner: 'a' },
      maps: [{ ordinal: 0, map: 'l4d_hospital01_apartment', teamAScore: 400, teamBScore: 300 }],
      players: [
        { steamid: '1', name: 'alice', team: 'a', siDamage: 10, siKills: 1, commonKills: 2, ffDealt: 3, revives: 4, srDelta: 12,
          stats: { tank_damage: 1699 } },
        { steamid: '2', name: 'bob', team: 'b', siDamage: 20, siKills: 2, commonKills: 3, ffDealt: 4, revives: 5, srDelta: -12,
          stats: {} },
      ],
      statDefs: [
        { key: 'tank_damage', side: 'survivor', visibility: 'public', label: 'Tank damage',
          needsSkillDetect: true, direction: 'high_good' },
      ],
    });
    render(<MatchDetail id="10" me="1" />);
    await waitFor(() => expect(screen.getByText('1699 - n/a')).toBeTruthy());
  });

  it('renders an absent stat as n/a, not a fabricated 0, while a present zero still shows 0', async () => {
    mockApi.match.mockResolvedValue({
      match: { id: 9, campaign: 'no_mercy', state: 'completed', endedAt: '2026-09-06T04:00:00', teamAScore: 900, teamBScore: 800, winner: 'a' },
      maps: [{ ordinal: 0, map: 'l4d_hospital01_apartment', teamAScore: 400, teamBScore: 300 }],
      players: [
        // alice is the viewer; her self-only stat is present and genuinely 0.
        { steamid: '1', name: 'alice', team: 'a', siDamage: 10, siKills: 1, commonKills: 2, ffDealt: 3, revives: 4, srDelta: 12,
          stats: { times_skeeted: 0 } },
        // bob is not the viewer, so the server stripped times_skeeted from his
        // row entirely; it must not render as if he were skeeted zero times.
        { steamid: '2', name: 'bob', team: 'b', siDamage: 20, siKills: 2, commonKills: 3, ffDealt: 4, revives: 5, srDelta: -12,
          stats: {} },
      ],
    });
    const { container } = render(<MatchDetail id="9" me="1" />);
    await waitFor(() => expect(screen.getAllByText('Times skeeted').length).toBeGreaterThan(0));
    const bobRow = container.querySelector('tr:has(a[href="/player/2"])') as HTMLElement;
    expect(within(bobRow).getByText('n/a')).toBeTruthy();
    expect(within(bobRow).queryByText('0')).toBeNull();
    const aliceRow = container.querySelector('tr:has(a[href="/player/1"])') as HTMLElement;
    expect(within(aliceRow).getByText('0')).toBeTruthy();
  });

  it('does not add skill columns for a match with no skill stats', async () => {
    mockApi.match.mockResolvedValue({
      match: { id: 8, campaign: 'no_mercy', state: 'completed', endedAt: '2026-09-06T04:00:00', teamAScore: 900, teamBScore: 800, winner: 'a' },
      maps: [{ ordinal: 0, map: 'l4d_hospital01_apartment', teamAScore: 400, teamBScore: 300 }],
      players: [
        { steamid: '1', name: 'alice', team: 'a', siDamage: 10, siKills: 1, commonKills: 2, ffDealt: 3, revives: 4, srDelta: 12, stats: {} },
      ],
    });
    render(<MatchDetail id="8" me="1" />);
    // Appears twice now: in the versus header roster and in the totals table.
    await waitFor(() => expect(screen.getAllByText('alice')).toHaveLength(2));
    expect(screen.queryByText('Skeets')).toBeNull();
  });

  it('shows the private panel only when privateStatTotals is present', async () => {
    mockApi.profile.mockResolvedValue({
      player: {
        steamid: '1', name: 'alice', avatar: null, createdAt: '2026-01-01T00:00:00',
        bio: null, pronouns: null, country: null, twitchName: null,
      },
      social: [],
      rating: { sr: 1500, mu: 25, sigma: 5, wins: 3, losses: 1 },
      totals: { games: 4, siDamage: 10, siKills: 1, commonKills: 2, ffDealt: 3, revives: 4 },
      matches: [],
      history: [],
      statTotals: { skeets: 12 },
      privateStatTotals: { times_skeeted: 7 },
      statDefs: [],
    });
    render(<Profile steamid="1" />);
    await waitFor(() => expect(screen.getByText('Times skeeted')).toBeTruthy());
  });

  it('hides the private panel when privateStatTotals is null', async () => {
    mockApi.profile.mockResolvedValue({
      player: {
        steamid: '2', name: 'bob', avatar: null, createdAt: '2026-01-01T00:00:00',
        bio: null, pronouns: null, country: null, twitchName: null,
      },
      social: [],
      rating: { sr: 1500, mu: 25, sigma: 5, wins: 3, losses: 1 },
      totals: { games: 4, siDamage: 10, siKills: 1, commonKills: 2, ffDealt: 3, revives: 4 },
      matches: [],
      history: [],
      statTotals: { skeets: 12 },
      privateStatTotals: null,
      statDefs: [],
    });
    render(<Profile steamid="2" />);
    await waitFor(() => expect(screen.getByText('bob')).toBeTruthy());
    expect(screen.queryByText('Times skeeted')).toBeNull();
  });
});

describe('Play', () => {
  const noop = () => {};

  // The signed-out landing block below the hero pulls live, matches and the
  // leaderboard. These tests are about the sign-in box, so default them all to
  // empty: Landing then renders nothing and the assertions below are unchanged
  // by its presence. Its own behaviour is covered in the Landing block.
  beforeEach(() => {
    mockApi.live.mockResolvedValue({ matches: [] });
    mockApi.matches.mockResolvedValue({ matches: [] });
    mockApi.leaderboard.mockResolvedValue({ rows: [], seasonId: 1 });
  });

  it('offers Steam sign-in when logged out', () => {
    render(<Play session={{ kind: 'anonymous' }} state={null} refresh={noop} />);
    expect(screen.getByText(/sign in through steam/i)).toBeTruthy();
  });

  // Regression guard. /auth/steam is a backend route, not an SPA route, so
  // preact-iso must NOT intercept the click: it only leaves a same-origin link
  // alone when the target is something other than _self (router.js:45).
  // Without it the router renders its own "No such page" and only a manual
  // refresh reaches the server, which is how sign-in was broken from 2b42626
  // until 2026-09-16 without anyone noticing.
  it('lets the browser navigate to Steam sign-in instead of the SPA router', () => {
    render(<Play session={{ kind: 'anonymous' }} state={null} refresh={noop} />);
    const link = screen.getByText(/sign in through steam/i) as HTMLAnchorElement;
    expect(link.getAttribute('href')).toBe('/auth/steam');
    const target = link.getAttribute('target');
    expect(target).toBeTruthy();
    // The exact values preact-iso would still swallow.
    expect(/^(_?self)?$/i.test(target ?? '')).toBe(false);
    // and it must stay in this tab, or the Steam redirect comes back to an
    // orphaned window rather than the page the user started from.
    expect(target).not.toBe('_blank');
  });

  it('asks for an invite code when registered but not active', () => {
    const me = { steamid: '1', name: 'alice', avatar: null, status: 'invited', isAdmin: false };
    render(<Play session={{ kind: 'pending', me }} state={null} refresh={noop} />);
    expect(screen.getByPlaceholderText('invite code')).toBeTruthy();
  });

  it('tells a banned player they are banned instead of asking for an invite code', () => {
    const me = { steamid: '1', name: 'alice', avatar: null, status: 'banned', isAdmin: false };
    render(<Play session={{ kind: 'pending', me }} state={null} refresh={noop} />);
    expect(screen.getByText('You are banned from the PUG')).toBeTruthy();
    expect(screen.queryByPlaceholderText('invite code')).toBeNull();
  });

  it('shows the Discord checklist and no invite code when Discord is configured', async () => {
    mockApi.site.mockResolvedValue({ discordEnabled: true, discordInviteUrl: 'https://discord.gg/x', requireDiscord: true, season: null });
    const me = { steamid: '1', name: 'alice', avatar: null, status: 'invited', isAdmin: false, discordEnabled: true, discord: null, discordMember: null };
    render(<Play session={{ kind: 'pending', me }} state={null} refresh={noop} />);
    const join = await waitFor(() => screen.getByText('Join the Discord') as HTMLAnchorElement);
    expect(join.getAttribute('href')).toBe('https://discord.gg/x');
    const link = screen.getByText('Connect Discord') as HTMLAnchorElement;
    expect(link.getAttribute('href')).toBe('/auth/discord');
    expect(link.getAttribute('target')).toBe('_top');
    expect(screen.queryByPlaceholderText('invite code')).toBeNull();
  });

  it('puts linking before joining the server, and will not claim you are missing from a server it cannot check', async () => {
    mockApi.site.mockResolvedValue({ discordEnabled: true, discordInviteUrl: 'https://discord.gg/x', requireDiscord: true, season: null });
    const me = { steamid: '1', name: 'alice', avatar: null, status: 'invited', isAdmin: false, discordEnabled: true, discord: null, discordMember: null };
    const { container } = render(<Play session={{ kind: 'pending', me }} state={null} refresh={noop} />);
    await waitFor(() => screen.getByText('Connect Discord'));
    const titles = [...container.querySelectorAll('.checklist__title')].map((el) => el.textContent);
    expect(titles).toEqual(['Sign in with Steam (done)', 'Link your Discord account', 'Join the Riverside Discord']);
    const server = container.querySelectorAll('.checklist__step')[2];
    expect(server.classList.contains('is-unknown')).toBe(true);
    expect(server.textContent).toContain('Link your Discord above');
  });

  it('an active player missing a Discord step sees the checklist instead of Join queue', async () => {
    mockApi.site.mockResolvedValue({ discordEnabled: true, discordInviteUrl: null, requireDiscord: true, season: null });
    render(<QueuePanel count={1} joined={false} players={[]} refresh={noop} queueBlock="link_discord"
      me={{ steamid: '1', name: 'a', avatar: null, status: 'active', isAdmin: false, discordEnabled: true, discord: null }} />);
    expect(screen.queryByRole('button', { name: 'Join queue' })).toBeNull();
    await waitFor(() => expect(screen.getByText('Connect Discord')).toBeTruthy());
  });

  it('asks a player new to the downloaded campaigns to get the maps, until dismissed', () => {
    localStorage.removeItem('maps-notice-dismissed');
    const me = { steamid: '1', name: 'a', avatar: null, status: 'active', isAdmin: false, mapsPlayed: false };
    render(<QueuePanel count={1} joined={false} players={[]} refresh={noop} me={me} />);
    expect(screen.getByText('Download the maps').getAttribute('href')).toBe('/custom-campaigns');
    fireEvent.click(screen.getByRole('button', { name: 'I have them' }));
    expect(screen.queryByText('Download the maps')).toBeNull();
    expect(screen.getByRole('button', { name: 'Join queue' })).toBeTruthy();
    cleanup();
    render(<QueuePanel count={1} joined={false} players={[]} refresh={noop} me={me} />);
    expect(screen.queryByText('Download the maps')).toBeNull();
    localStorage.removeItem('maps-notice-dismissed');
  });

  it('shows no maps notice once the player has played a downloaded campaign', () => {
    render(<QueuePanel count={1} joined={false} players={[]} refresh={noop}
      me={{ steamid: '1', name: 'a', avatar: null, status: 'active', isAdmin: false, mapsPlayed: true }} />);
    expect(screen.queryByText('Download the maps')).toBeNull();
  });

  const active = {
    kind: 'active' as const,
    me: { steamid: '1', name: 'alice', avatar: null, status: 'active', isAdmin: false },
  };

  it('shows the queue when idle', () => {
    render(
      <Play session={active} state={{ queue: { count: 3, joined: false, players: [] }, lobby: null, match: null }} refresh={noop} />,
    );
    expect(screen.getByText('3')).toBeTruthy();
    expect(screen.getByText(/join queue/i)).toBeTruthy();
  });

  it('shows the ready check with the roster during a ready check', () => {
    render(
      <Play
        session={active}
        state={{
          queue: { count: 8, joined: true, players: [] },
          lobby: {
            id: 'l1', phase: 'ready_check',
            players: [
              { steamid: '1', name: 'alice', avatar: null },
              { steamid: '2', name: 'bob', avatar: null },
            ],
            ready: ['1'], options: [], votes: {}, deadline: Date.now() + 30_000, myVote: null,
          },
          match: null,
        }}
        refresh={noop}
      />,
    );
    expect(screen.getByText(/match found/i)).toBeTruthy();
    expect(screen.getByText('bob')).toBeTruthy();
    expect(screen.queryByTestId('health-run-notice')).toBeNull();
  });

  it('a health-run pop says so in the ready check, before anyone readies', () => {
    render(
      <Play
        session={active}
        state={{
          queue: { count: 8, joined: true, players: [] },
          lobby: {
            id: 'l1', phase: 'ready_check',
            players: [{ steamid: '1', name: 'alice', avatar: null }],
            ready: [], options: [], votes: {}, deadline: Date.now() + 30_000, myVote: null, healthRun: true,
          },
          match: null,
        }}
        refresh={noop}
      />,
    );
    expect(screen.getByTestId('health-run-notice').querySelector('a')!.getAttribute('href')).toBe('/scoring');
  });

  it('a ready check the viewer cannot ready for says why, disables Ready, and marks who is out of voice', () => {
    render(
      <Play
        session={active}
        state={{
          queue: { count: 8, joined: true, players: [] },
          lobby: {
            id: 'l1', phase: 'ready_check',
            players: [
              { steamid: '1', name: 'alice', avatar: null, readyBlock: 'join_voice' },
              { steamid: '2', name: 'bob', avatar: null, readyBlock: null },
              { steamid: '3', name: 'carol', avatar: null, readyBlock: 'link_discord' },
            ],
            ready: ['2'], options: [], votes: {}, deadline: Date.now() + 30_000, myVote: null,
          },
          match: null,
          readyBlock: 'join_voice',
        }}
        refresh={noop}
      />,
    );
    const ready = screen.getByRole('button', { name: 'Ready' }) as HTMLButtonElement;
    expect(ready.disabled).toBe(true);
    expect(screen.getByText(/join a voice channel in the riverside discord/i)).toBeTruthy();
    const rows = [...document.querySelectorAll('.roster--ready li')];
    expect(rows.map((li) => li.classList.contains('is-blocked'))).toEqual([true, false, true]);
    expect(rows[0].textContent).toContain('not in voice');
    expect(rows[2].textContent).toContain('no Discord');
  });

  it('a blocked ready check offers Check again, which refreshes', () => {
    const refresh = vi.fn();
    render(
      <Play
        session={active}
        state={{
          queue: { count: 8, joined: true, players: [] },
          lobby: {
            id: 'l1', phase: 'ready_check',
            players: [{ steamid: '1', name: 'alice', avatar: null, readyBlock: 'join_voice' }],
            ready: [], options: [], votes: {}, deadline: Date.now() + 30_000, myVote: null,
          },
          match: null,
          readyBlock: 'join_voice',
        }}
        refresh={refresh}
      />,
    );
    (screen.getByRole('button', { name: 'Check again' }) as HTMLButtonElement).click();
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('a viewer who may ready sees an enabled Ready button and no voice notice', () => {
    render(
      <Play
        session={active}
        state={{
          queue: { count: 8, joined: true, players: [] },
          lobby: {
            id: 'l1', phase: 'ready_check',
            players: [{ steamid: '1', name: 'alice', avatar: null, readyBlock: null }],
            ready: [], options: [], votes: {}, deadline: Date.now() + 30_000, myVote: null,
          },
          match: null,
          readyBlock: null,
        }}
        refresh={noop}
      />,
    );
    expect((screen.getByRole('button', { name: 'Ready' }) as HTMLButtonElement).disabled).toBe(false);
    expect(screen.queryByText(/voice channel/i)).toBeNull();
  });

  it('shows both rosters once a match exists', () => {
    render(
      <Play
        session={active}
        state={{
          queue: { count: 0, joined: false, players: [] },
          lobby: null,
          match: {
            id: 1, state: 'live', campaign: 'no_mercy',
            teamA: [{ steamid: '1', name: 'alice', avatar: null }],
            teamB: [{ steamid: '2', name: 'bob', avatar: null }],
            connect: null, waitingForServer: false,
          },
        }}
        refresh={noop}
      />,
    );
    expect(screen.getByText('No Mercy')).toBeTruthy();
    expect(screen.getByText('Team A')).toBeTruthy();
    expect(screen.getByText('Team B')).toBeTruthy();
    // A stock match says nothing about scoring.
    expect(screen.queryByTestId('health-run-notice')).toBeNull();
  });

  it('tells the players a health-run match is scored that way, with a link to /scoring', () => {
    render(
      <Play
        session={active}
        state={{
          queue: { count: 0, joined: false, players: [] },
          lobby: null,
          match: {
            id: 1, state: 'configuring', campaign: 'no_mercy',
            teamA: [{ steamid: '1', name: 'alice', avatar: null }],
            teamB: [{ steamid: '2', name: 'bob', avatar: null }],
            connect: null, waitingForServer: false, healthRun: true,
          },
        }}
        refresh={noop}
      />,
    );
    const note = screen.getByTestId('health-run-notice');
    expect(note.textContent).toMatch(/This match uses health-run scoring/);
    expect(note.querySelector('a')!.getAttribute('href')).toBe('/scoring');
  });

  it('shows the connect panel and an in-progress eyebrow for a live match with connect details', () => {
    render(
      <Play
        session={active}
        state={{
          queue: { count: 0, joined: false, players: [] },
          lobby: null,
          match: {
            id: 1, state: 'live', campaign: 'no_mercy',
            teamA: [{ steamid: '1', name: 'alice', avatar: null }],
            teamB: [{ steamid: '2', name: 'bob', avatar: null }],
            connect: { host: '45.32.199.85', port: 27015, password: 'pug_a1b2c3d4' },
            waitingForServer: false,
          },
        }}
        refresh={noop}
      />,
    );
    expect(screen.getByText(/match in progress/i)).toBeTruthy();
    // Assert on the console line, not the steam:// link: that line is the one
    // path confirmed to actually get a player in, and it is what the panel
    // leads with. Keyed on the password appearing BEFORE the connect.
    expect(
      screen.getByText('password pug_a1b2c3d4; connect 45.32.199.85:27015'),
    ).toBeTruthy();
  });

  // The important one: sv_password makes the connect panel the only door into
  // the server, so it must not render at all until connect is real, no matter
  // what state the match is in.
  it('renders no connect panel when connect is null', () => {
    render(
      <Play
        session={active}
        state={{
          queue: { count: 0, joined: false, players: [] },
          lobby: null,
          match: {
            // 'configuring' is the real pre-live state (db.ts's CHECK
            // constraint: 'configuring' | 'live' | 'completed' | 'aborted').
            // waitingForServer stays false here: a server has been claimed,
            // just not finished setting up yet.
            id: 1, state: 'configuring', campaign: 'no_mercy',
            teamA: [{ steamid: '1', name: 'alice', avatar: null }],
            teamB: [{ steamid: '2', name: 'bob', avatar: null }],
            connect: null, waitingForServer: false,
          },
        }}
        refresh={noop}
      />,
    );
    // No console line and no steam:// link: the panel must not render at all.
    expect(screen.queryByText(/password pug_/)).toBeNull();
    expect(screen.queryByRole('link')).toBeNull();
    expect(screen.getByText(/setting up server/i)).toBeTruthy();
  });

  it('shows the waiting-for-server message and its own eyebrow when waitingForServer is true', () => {
    render(
      <Play
        session={active}
        state={{
          queue: { count: 0, joined: false, players: [] },
          lobby: null,
          match: {
            // The server only ever sets waitingForServer while the match is
            // still configuring (matchmaker.ts), never once it is live, so
            // this fixture uses 'configuring' rather than 'live' to exercise
            // a state the backend can actually produce.
            id: 1, state: 'configuring', campaign: 'no_mercy',
            teamA: [{ steamid: '1', name: 'alice', avatar: null }],
            teamB: [{ steamid: '2', name: 'bob', avatar: null }],
            connect: null, waitingForServer: true,
          },
        }}
        refresh={noop}
      />,
    );
    expect(screen.getByText(/waiting for a server/i)).toBeTruthy();
    expect(screen.getByText(/waiting for a free server/i)).toBeTruthy();
    expect(screen.queryByRole('link', { name: /join server/i })).toBeNull();
  });

  it('does not show the public queue panel while api.queue() is still pending', () => {
    let resolveQueue: (v: unknown) => void = () => {};
    mockApi.queue.mockReturnValue(new Promise((r) => { resolveQueue = r; }));
    render(<Play session={{ kind: 'anonymous' }} state={null} refresh={noop} />);
    expect(screen.queryByText('Queue')).toBeNull();
    // Settle the promise so it does not leak into the next test.
    resolveQueue({ count: 0, players: [], phase: null });
  });

  it('shows the public queue panel once api.queue() resolves', async () => {
    mockApi.queue.mockResolvedValue({
      count: 1,
      players: [{ steamid: '1', name: 'dizzy', avatar: null }],
      phase: null,
    });
    render(<Play session={{ kind: 'anonymous' }} state={null} refresh={noop} />);
    await waitFor(() => expect(screen.getByText('dizzy')).toBeTruthy());
    expect(screen.getByText('Queue')).toBeTruthy();
  });

  it('shows who is in the queue and keeps the empty slots visible', () => {
    const players = [
      { steamid: '1', name: 'dizzy', avatar: 'http://a/1.jpg' },
      { steamid: '2', name: 'mayhem', avatar: null },
    ];
    render(<QueuePanel count={2} joined={false} players={players} refresh={() => {}} />);

    expect(screen.getByText('dizzy')).toBeTruthy();
    expect(screen.getByText('mayhem')).toBeTruthy();
    expect(document.querySelectorAll('.slot').length).toBe(8);
  });

  // Two duos queued: a shared label per pair says who is with whom.
  it('labels each queued duo so both members carry the same number', () => {
    const players = ['1', '2', '3', '4', '5'].map((id) => ({ steamid: id, name: `p${id}`, avatar: null }));
    render(<QueuePanel count={5} joined={false} players={players} refresh={() => {}} duos={[['2', '4'], ['1', '5']]} />);
    const label = (name: string) => screen.getByText(name).closest('.slot')!.querySelector('.slot__pair')?.textContent ?? null;
    expect(label('p2')).toBe('Duo 1');
    expect(label('p4')).toBe('Duo 1');
    expect(label('p1')).toBe('Duo 2');
    expect(label('p5')).toBe('Duo 2');
    expect(label('p3')).toBeNull();
  });

  describe('side game', () => {
    const me = { steamid: '1', name: 'alice', avatar: null, status: 'active', isAdmin: false };
    const toggle = () => screen.queryByRole('checkbox', { name: /2v2\/3v3 while I wait/i });

    it('hides the toggle below 4 queued unless already opted in', () => {
      const { rerender } = render(
        <QueuePanel count={3} joined={true} players={[]} refresh={noop} sideGamesEnabled sideOptIn={false} sideGame={null} me={me} />,
      );
      expect(toggle()).toBeNull();
      rerender(
        <QueuePanel count={3} joined={true} players={[]} refresh={noop} sideGamesEnabled sideOptIn={true} sideGame={null} me={me} />,
      );
      expect(toggle()).toBeTruthy();
    });

    it('offers the side game toggle to a queued player at 4+', async () => {
      render(<QueuePanel count={4} joined={true} players={[]} refresh={noop} sideGamesEnabled sideOptIn={false} sideGame={null} me={me} />);
      fireEvent.click(toggle()!);
      await waitFor(() => expect(mockApi.setSideOptIn).toHaveBeenCalledWith(true));
    });

    it('with side games off the panel is the plain queue: no toggle, no side game line', () => {
      const { container, rerender } = render(
        <QueuePanel count={6} joined={true} players={[]} refresh={noop} sideGamesEnabled={false} sideOptIn={true}
          sideGame={{ phase: 'running', size: 3, players: 6, youIn: false, connect: null }} me={me} />,
      );
      expect(toggle()).toBeNull();
      expect(container.querySelector('.side-game')).toBeNull();
      const off = container.innerHTML;
      rerender(<QueuePanel count={6} joined={true} players={[]} refresh={noop} me={me} />);
      expect(container.innerHTML).toBe(off);
    });

    it('shows the side game with connect details to a participant', () => {
      render(<QueuePanel count={5} joined={true} players={[]} refresh={noop} sideGamesEnabled sideOptIn={true}
        sideGame={{ phase: 'running', size: 2, players: 5, youIn: true, connect: { host: '1.2.3.4', port: 27015, password: 'side_ab' } }} me={me} />);
      expect(screen.getByText('Side game open: 2v2, 5 in the game')).toBeTruthy();
      expect(screen.getByText(/password side_ab; connect 1\.2\.3\.4:27015/)).toBeTruthy();
    });

    it('a participant sees a paused game as paused', () => {
      render(<QueuePanel count={3} joined={true} players={[]} refresh={noop} sideGamesEnabled sideOptIn={true}
        sideGame={{ phase: 'closing', size: null, players: 2, youIn: true, connect: { host: '1.2.3.4', port: 27015, password: 'side_ab' } }} me={me} />);
      expect(screen.getByText('Side game paused: waiting for more players')).toBeTruthy();
      expect(screen.queryByText(/connect 1\.2/)).toBeNull();
    });

    it('shows only a phase-aware status line to someone not in it', () => {
      const { rerender } = render(<QueuePanel count={5} joined={true} players={[]} refresh={noop} sideGamesEnabled sideOptIn={false}
        sideGame={{ phase: 'running', size: 2, players: 4, youIn: false, connect: null }} me={me} />);
      expect(screen.getByText('Side game running: 2v2, 4 in the game')).toBeTruthy();
      expect(screen.queryByText(/connect 1\.2/)).toBeNull();
      rerender(<QueuePanel count={5} joined={true} players={[]} refresh={noop} sideGamesEnabled sideOptIn={false}
        sideGame={{ phase: 'closing', size: null, players: 2, youIn: false, connect: null }} me={me} />);
      expect(screen.getByText('Side game paused: waiting for more players')).toBeTruthy();
      rerender(<QueuePanel count={0} joined={true} players={[]} refresh={noop} sideGamesEnabled sideOptIn={false}
        sideGame={{ phase: 'popped', size: null, players: 4, youIn: false, connect: null }} me={me} />);
      expect(screen.getByText('Side game paused: the queue popped')).toBeTruthy();
    });
  });
});

describe('Leaderboard sorting', () => {
  const rows = [
    // 12 games each: past the 10-game minimum, so the per-game columns
    // (the default) rank them.
    { steamid: '1', name: 'alice', avatar: null, sr: 900, wins: 5, losses: 7, games: 12, ranked: true, stats: { ck: 10, tank_damage: 500 } },
    { steamid: '2', name: 'bob', avatar: null, sr: 1200, wins: 7, losses: 5, games: 12, ranked: true, stats: { ck: 99 } },
  ];

  it('defaults to SR descending and renders every stat column', async () => {
    mockApi.leaderboard.mockResolvedValue({ season: { id: 1, name: 'Season 1' }, matchesRated: 4, rows });
    const { container } = render(<Leaderboard me={null} />);
    // Twice: the podium card and the table row.
    await waitFor(() => expect(screen.getAllByText('bob')).toHaveLength(2));

    const names = [...container.querySelectorAll('tbody tr .lb__pcol')].map((c) => c.textContent);
    expect(names).toEqual(['bob', 'alice']);
    // Stat columns are derived from the data, so tank_damage appears even
    // though only one player has it. Scoped to thead: the summary tiles above
    // the table carry the same label.
    const head = container.querySelector('thead') as HTMLElement;
    expect(within(head).getByText('Tank damage')).toBeTruthy();
  });

  it('re-sorts when a column header is clicked', async () => {
    mockApi.leaderboard.mockResolvedValue({ season: { id: 1, name: 'Season 1' }, matchesRated: 4, rows });
    const { container } = render(<Leaderboard me={null} />);
    // Twice: the podium card and the table row.
    await waitFor(() => expect(screen.getAllByText('bob')).toHaveLength(2));

    // Commons descending puts bob first (99 vs 10); clicking again reverses.
    const head = container.querySelector('thead') as HTMLElement;
    (within(head).getByText('Commons') as HTMLElement).click();
    await waitFor(() => expect(
      [...container.querySelectorAll('tbody tr .lb__pcol')].map((c) => c.textContent),
    ).toEqual(['bob', 'alice']));

    (within(head).getByText('Commons') as HTMLElement).click();
    await waitFor(() => expect(
      [...container.querySelectorAll('tbody tr .lb__pcol')].map((c) => c.textContent),
    ).toEqual(['alice', 'bob']));
  });

  it('sorts a player with the stat absent LAST, not as a zero', async () => {
    // alice has no tank_damage at all. Ascending by tank_damage must not put
    // her first as though she had scored 0.
    mockApi.leaderboard.mockResolvedValue({ season: { id: 1, name: 'Season 1' }, matchesRated: 4, rows });
    const { container } = render(<Leaderboard me={null} />);
    // Twice: the podium card and the table row.
    await waitFor(() => expect(screen.getAllByText('bob')).toHaveLength(2));

    const head = container.querySelector('thead') as HTMLElement;
    (within(head).getByText('Tank damage') as HTMLElement).click(); // desc
    (within(head).getByText('Tank damage') as HTMLElement).click(); // asc
    await waitFor(() => expect(
      [...container.querySelectorAll('tbody tr .lb__pcol')].map((c) => c.textContent),
    ).toEqual(['alice', 'bob']));
  });
});

describe('MapDetail', () => {
  const mapData = {
    map: 'l4d_vs_airport01_greenhouse',
    played: 3,
    avgScore: 190,
    avgStats: { ck: 6.7, tank_damage: 150 },
    rounds: { attempts: 6, fastestSec: 120, avgSec: 210, slowestSec: 300, survivalPct: 50 },
    players: [
      { steamid: '1', name: 'alice', games: 6, wins: 6, losses: 0,
        stats: { ck: 30, tank_damage: 900 }, avgStats: { ck: 10, tank_damage: 300 } },
      { steamid: '2', name: 'bob', games: 6, wins: 0, losses: 6,
        stats: { ck: 10 }, avgStats: { ck: 3.3 } },
    ],
  };

  // The header shows the map from above, cut down from its overview.
  it('shows the small overview picture in the header', async () => {
    mockApi.map.mockResolvedValue(mapData);
    const { container } = render(<MapDetail map="l4d_vs_airport01_greenhouse" />);
    await waitFor(() => expect(container.querySelector('.mapbanner img')).toBeTruthy());
    const img = container.querySelector('.mapbanner img') as HTMLImageElement;
    expect(img.getAttribute('src')).toMatch(/l4d_vs_airport01_greenhouse\.thumb1280\.webp$/);
    expect(img.getAttribute('srcset')).toMatch(/thumb640\.webp 640w/);
  });

  // The bar is the win rate with a 50% line, not how often someone played,
  // and players with too few games to read a rate from are left out.
  it('draws the win rate as the bar and leaves out thin samples', async () => {
    mockApi.map.mockResolvedValue({
      ...mapData,
      players: [
        ...mapData.players,
        { steamid: '3', name: 'carl', games: 2, wins: 2, losses: 0, stats: {}, avgStats: {} },
      ],
    });
    const { container } = render(<MapDetail map="l4d_vs_airport01_greenhouse" />);
    await waitFor(() => expect(screen.getByText('Compare')).toBeTruthy());
    const bars = [...container.querySelectorAll('.bars .bar')];
    expect(bars).toHaveLength(2);
    expect((bars[0]!.querySelector('.bar__fill') as HTMLElement).style.width).toBe('100%');
    expect(bars[0]!.querySelector('.bar__mark')).toBeTruthy();
    expect(screen.getByText(/1 with fewer than 5 games not shown/)).toBeTruthy();
  });

  it('places the chapter in its campaign and links the others', async () => {
    mockApi.map.mockResolvedValue({
      ...mapData,
      campaign: 'dead_air',
      chapters: [
        { map: 'l4d_vs_airport01_greenhouse', display: null },
        { map: 'l4d_vs_airport02_offices', display: null },
      ],
    });
    const { container } = render(<MapDetail map="l4d_vs_airport01_greenhouse" />);
    await waitFor(() => expect(screen.getByText('Compare')).toBeTruthy());
    expect(screen.getByText(/Chapter 1 of 2/)).toBeTruthy();
    const chips = [...container.querySelectorAll('.mapchip')];
    expect(chips).toHaveLength(2);
    expect(chips[0]!.getAttribute('aria-current')).toBe('page');
    expect(chips[1]!.getAttribute('href')).toBe('/map/l4d_vs_airport02_offices');
  });

  it('shows the map summary and a win-rate bar per player', async () => {
    mockApi.map.mockResolvedValue(mapData);
    const { container } = render(<MapDetail map="l4d_vs_airport01_greenhouse" />);
    await waitFor(() => expect(screen.getByText('Compare')).toBeTruthy());

    expect(screen.getByText('190')).toBeTruthy();
    // One bar per player, and the 100% winner is toned as good.
    expect(container.querySelectorAll('.bar').length).toBe(2);
    expect(container.querySelector('.bar__value--good')).toBeTruthy();
    expect(container.querySelector('.bar__value--bad')).toBeTruthy();
  });

  it('switches the bars to a stat when its tab is picked', async () => {
    mockApi.map.mockResolvedValue(mapData);
    const { container } = render(<MapDetail map="l4d_vs_airport01_greenhouse" />);
    await waitFor(() => expect(screen.getByText('Compare')).toBeTruthy());

    // Scoped to the tab strip: the table below carries the same column label.
    const strip = container.querySelector('.tabs') as HTMLElement;
    (within(strip).getByText('Tank damage') as HTMLElement).click();
    await waitFor(() => expect(
      [...container.querySelectorAll('.bar__value')].map((e) => e.textContent),
    ).toEqual(['300', 'n/a']));
  });

  it('says "not recorded" for the average when no playing of the map has a real score', async () => {
    mockApi.map.mockResolvedValue({ ...mapData, avgScore: null });
    render(<MapDetail map="l4d_vs_airport01_greenhouse" />);
    await waitFor(() => expect(screen.getByText('Compare')).toBeTruthy());
    expect(screen.getByText('not recorded')).toBeTruthy();
    expect(screen.queryByText(/null/)).toBeNull();
  });

  it('says so rather than erroring for a map nobody has played', async () => {
    mockApi.map.mockRejectedValue(new Error('404'));
    render(<MapDetail map="nope" />);
    await waitFor(() => expect(screen.getByText('Nobody has played that map yet.')).toBeTruthy());
  });

  it('shows per-map averages by default, not career totals', async () => {
    // A total mostly reports who has played the most. What a player usually
    // gets on a map is the number that compares across people.
    mockApi.map.mockResolvedValue(mapData);
    const { container } = render(<MapDetail map="l4d_vs_airport01_greenhouse" />);
    await waitFor(() => expect(screen.getByText('Records on this map')).toBeTruthy());
    const body = container.querySelector('.lb tbody') as HTMLElement;
    expect(within(body).getByText('10')).toBeTruthy();
    expect(within(body).queryByText('30')).toBeNull();
  });

  it('switches the records table to totals when asked', async () => {
    mockApi.map.mockResolvedValue(mapData);
    const { container } = render(<MapDetail map="l4d_vs_airport01_greenhouse" />);
    await waitFor(() => expect(screen.getByText('Records on this map')).toBeTruthy());
    const strip = container.querySelectorAll('.tabs')[1] as HTMLElement;
    (within(strip).getByText('Totals') as HTMLElement).click();
    const body = container.querySelector('.lb tbody') as HTMLElement;
    await waitFor(() => expect(within(body).getByText('30')).toBeTruthy());
  });

  it('makes the stat bars follow the Per map / Totals choice', async () => {
    mockApi.map.mockResolvedValue(mapData);
    const { container } = render(<MapDetail map="l4d_vs_airport01_greenhouse" />);
    await waitFor(() => expect(screen.getByText('Compare')).toBeTruthy());
    const tabs = container.querySelectorAll('.tabs');
    (within(tabs[0] as HTMLElement).getByText('Tank damage') as HTMLElement).click();
    await waitFor(() => expect(
      [...container.querySelectorAll('.bar__value')].map((e) => e.textContent),
    ).toEqual(['300', 'n/a']));
    (within(tabs[1] as HTMLElement).getByText('Totals') as HTMLElement).click();
    await waitFor(() => expect(
      [...container.querySelectorAll('.bar__value')].map((e) => e.textContent),
    ).toEqual(['900', 'n/a']));
  });

  it('carries the map baseline as a footer row', async () => {
    // "What does anyone usually get here", so a player line has something to
    // be read against.
    mockApi.map.mockResolvedValue(mapData);
    const { container } = render(<MapDetail map="l4d_vs_airport01_greenhouse" />);
    await waitFor(() => expect(screen.getByText('Records on this map')).toBeTruthy());
    const foot = container.querySelector('.lb tfoot') as HTMLElement;
    expect(foot).toBeTruthy();
    expect(within(foot).getByText('6.7')).toBeTruthy();
  });
});

const markDefs = [
  { key: 'skeets', side: 'survivor', visibility: 'public', label: 'Skeets',
    needsSkillDetect: true, direction: 'high_good' },
] as unknown as StatDef[];

const markRows = (vals: number[]) => vals.map((v, i) => ({
  steamid: `s${i}`, name: `p${i}`, stats: { skeets: v },
}));

describe('StatTable comparison', () => {
  it('marks the standout cell when given the registry', () => {
    const { container } = render(
      <StatTable teamA={markRows([1, 2])} teamB={markRows([3, 40])}
                 cols={['skeets']} statDefs={markDefs} />,
    );
    expect(container.querySelectorAll('.is-good')).toHaveLength(1);
    // The same fixture also produces a bad mark, on the column's low end
    // (skeets is high_good, so the fewest skeets is the weak link). An
    // implementation that emitted is-bad unconditionally, or swapped the two
    // marks, would still pass the is-good assertion above.
    const badCells = container.querySelectorAll('.is-bad');
    expect(badCells).toHaveLength(1);
    expect(badCells[0].textContent).toBe('1');
  });

  it('marks nothing without the registry, so the live page is unchanged', () => {
    const { container } = render(
      <StatTable teamA={markRows([1, 2])} teamB={markRows([3, 40])} cols={['skeets']} />,
    );
    expect(container.querySelectorAll('.is-good')).toHaveLength(0);
  });

  it('renders a team total row per team when asked', () => {
    render(
      <StatTable teamA={markRows([1, 2])} teamB={markRows([3, 4])}
                 cols={['skeets']} showTotals />,
    );
    expect(screen.getAllByText('Team total')).toHaveLength(2);
  });

  it('counts each quad once in the team total, not once per pinner', () => {
    const quad = (n: number[]) => n.map((v, i) => ({ steamid: `q${v}-${i}`, name: `q${i}`, stats: { quad_caps: v, times_quadded: v } }));
    // Team A landed two quads (all four pinners credited twice); team B one,
    // with three bots pinning beside its only rostered pinner, which sum / 4
    // alone would round down to none.
    render(
      <StatTable teamA={quad([2, 2, 2, 2])} teamB={quad([1, 0, 0, 0])}
                 cols={['quad_caps', 'times_quadded']} showTotals />,
    );
    const totals = screen.getAllByText('Team total').map((el) =>
      [...el.closest('tr')!.querySelectorAll('td.num')].map((c) => c.textContent));
    expect(totals).toEqual([['2', '2'], ['1', '1']]);
  });

  it('explains each stat column on hover', () => {
    const { container } = render(
      <StatTable teamA={markRows([1])} teamB={markRows([2])} cols={['skeets', 'ck']} />,
    );
    const titles = [...container.querySelectorAll('thead th')].slice(1).map((th) => th.getAttribute('title'));
    expect(titles).toEqual([
      'Hunters you killed mid-pounce with nobody else having damaged them.',
      'Common infected you killed.',
    ]);
  });

  it('omits total rows by default', () => {
    render(<StatTable teamA={markRows([1])} teamB={markRows([2])} cols={['skeets']} />);
    expect(screen.queryByText('Team total')).toBeNull();
  });

  it('shows dashes for a player whose stats were never captured, and leaves them out of marks and totals', () => {
    // The uncaptured row carries values in its bag (the match page derives
    // zeros from the fixed columns), so the only thing that can keep it out
    // of the comparison is the flag.
    const ghost = { steamid: 'g', name: 'ghost', stats: { skeets: 5 }, captured: false };
    const { container } = render(
      <StatTable teamA={markRows([1, 2])} teamB={[...markRows([3, 40]), ghost]}
                 cols={['skeets']} statDefs={markDefs} showTotals />,
    );
    const row = screen.getByText('ghost').closest('tr')!;
    const cells = [...row.querySelectorAll('td.num')];
    expect(cells.map((c) => c.textContent)).toEqual(['–']);
    expect(cells.every((c) => c.classList.contains('is-dim'))).toBe(true);
    expect(row.getAttribute('title')).toMatch(/not captured/);
    // 1 is still the weak link: the ghost's 5 (or a real 0) never competes.
    const badCells = container.querySelectorAll('.is-bad');
    expect(badCells).toHaveLength(1);
    expect(badCells[0].textContent).toBe('1');
    expect(row.querySelector('.is-bad')).toBeNull();
    // Team B totals 43, not 48.
    const totals = screen.getAllByText('Team total').map((el) => el.closest('tr')!.querySelector('td.num')!.textContent);
    expect(totals).toEqual(['3', '43']);
  });
});

describe('MatchDetail uncaptured players', () => {
  const player = (steamid: string, name: string, team: 'a' | 'b', over: Record<string, unknown> = {}) => ({
    steamid, name, team, siDamage: 0, siKills: 0, commonKills: 0, ffDealt: 0, revives: 0, srDelta: 0, stats: {}, ...over,
  });

  it('dashes out a player with no skill stats and nothing in the fixed columns, not one who just has no skill stats', async () => {
    mockApi.match.mockResolvedValue({
      match: { id: 7, campaign: 'no_mercy', state: 'completed', endedAt: '2026-09-06T04:00:00', teamAScore: 900, teamBScore: 800, winner: 'a' },
      maps: [],
      players: [
        player('1', 'alice', 'a', { siDamage: 10, commonKills: 2, stats: { skeets: 3 } }),
        // Played before skill_detect: no bag, but the fixed columns are real.
        player('2', 'bob', 'a', { commonKills: 7 }),
        // Never rostered in time: nothing was captured at all.
        player('3', 'carol', 'b'),
      ],
      demos: [],
      events: [],
    });
    render(<MatchDetail id="7" me="1" />);
    // Names also appear in the versus header, so find the table's own link.
    const rowOf = (name: string) => screen.getByRole('link', { name }).closest('tr')!;
    await waitFor(() => expect(screen.getByRole('link', { name: 'carol' })).toBeTruthy());
    const carol = rowOf('carol');
    const carolCells = [...carol.querySelectorAll('td.num')].map((c) => c.textContent);
    expect(carolCells.length).toBeGreaterThan(0);
    expect(new Set(carolCells)).toEqual(new Set(['–']));
    expect(carol.getAttribute('title')).toMatch(/not captured/);
    const bob = rowOf('bob');
    expect(bob.getAttribute('title')).toBeNull();
    expect([...bob.querySelectorAll('td.num')].map((c) => c.textContent)).toContain('7');
  });
});

describe('MatchDetail column order', () => {
  const def = (key: string, side: 'survivor' | 'infected'): StatDef =>
    ({ key, side, visibility: 'public', label: key, needsSkillDetect: true, direction: 'high_good' });

  it('groups survivor columns ahead of infected ones instead of interleaving them', async () => {
    mockApi.match.mockResolvedValue({
      match: { id: 7, campaign: 'no_mercy', state: 'completed', endedAt: '2026-09-06T04:00:00', teamAScore: 900, teamBScore: 800, winner: 'a' },
      maps: [],
      players: [
        { steamid: '1', name: 'alice', team: 'a', siDamage: 10, siKills: 1, commonKills: 2, ffDealt: 3, revives: 4, srDelta: 12,
          stats: { crowns: 1, draw_crowns: 2, biles_landed: 3 } },
        { steamid: '2', name: 'bob', team: 'b', siDamage: 20, siKills: 2, commonKills: 3, ffDealt: 4, revives: 5, srDelta: -12,
          stats: { crowns: 1, draw_crowns: 2, biles_landed: 3 } },
      ],
      demos: [],
      events: [],
      statDefs: [def('crowns', 'survivor'), def('draw_crowns', 'survivor'), def('biles_landed', 'infected')],
    });
    const { container } = render(<MatchDetail id="7" me="1" />);
    await waitFor(() => expect(screen.getAllByText('Crowns').length).toBeGreaterThan(0));

    // Under the old ordering anything outside the curated live list was
    // appended alphabetically, so infected "Biles" sorted ahead of survivor
    // "Draw crowns". Grouping by side must put both survivor columns first.
    const headers = Array.from(container.querySelectorAll('th')).map((th) => th.textContent);
    expect(headers.indexOf('Draw crowns')).toBeGreaterThan(-1);
    expect(headers.indexOf('Draw crowns')).toBeLessThan(headers.indexOf('Biles'));
  });

  it('drops columns for stats that cannot happen on L4D1', async () => {
    mockApi.match.mockResolvedValue({
      match: { id: 7, campaign: 'no_mercy', state: 'completed', endedAt: '2026-09-06T04:00:00', teamAScore: 900, teamBScore: 800, winner: 'a' },
      maps: [],
      players: [
        { steamid: '1', name: 'alice', team: 'a', siDamage: 10, siKills: 1, commonKills: 2, ffDealt: 3, revives: 4, srDelta: 12,
          stats: { crowns: 1, skeets_melee: 0, tongue_cuts: 0 } },
      ],
      demos: [],
      events: [],
      statDefs: [def('crowns', 'survivor'), def('skeets_melee', 'survivor'), def('tongue_cuts', 'survivor')],
    });
    const { container } = render(<MatchDetail id="7" me="1" />);
    await waitFor(() => expect(screen.getAllByText('Crowns').length).toBeGreaterThan(0));

    const headers = Array.from(container.querySelectorAll('th')).map((th) => th.textContent);
    expect(headers).not.toContain('Melee skeets');
    expect(headers).not.toContain('Tongue cuts');
  });
});

describe('StatTable group dividers', () => {
  const rows = (id: string) => [{ steamid: id, name: 'p' + id, stats: { ck: 1, boomer_pops: 2, crowns: 3 } }];

  it('rules a line before each family, using the grouping the caller passes', () => {
    // boomer_pops and crowns share the live card's single "skill" group, so
    // liveGroupStarts rules a line before boomer_pops only. They are separate
    // families here (a survivor odd-job versus witch work), so crowns must get
    // its own divider. That difference is what this asserts.
    const { container } = render(
      <StatTable teamA={rows('1')} teamB={rows('2')}
                 cols={['ck', 'boomer_pops', 'crowns']}
                 groupStarts={statGroupStarts} />,
    );
    const headers = Array.from(container.querySelectorAll('th'));
    const cls = (label: string) =>
      headers.find((th) => th.textContent === label)?.className ?? '';
    expect(cls('Commons')).not.toContain('is-groupstart');
    expect(cls('Boomer pops')).toContain('is-groupstart');
    expect(cls('Crowns')).toContain('is-groupstart');
  });
});

describe('clear latency surfaces', () => {
  const ce = (seq: number, kind: string, actor: string, target: string | null, tMs: number) => ({
    seq, kind, mapOrdinal: 0, half: 1, tMs,
    actor: { steamid: actor, name: actor, avatar: null },
    target: target ? { steamid: target, name: target, avatar: null } : null,
    value: 0,
  });

  it('annotates a cleared row in the feed with how long it took', () => {
    const { container } = render(
      <EventFeed
        events={[ce(2, 'cleared', 'mal', 'zoey', 1910), ce(1, 'pinned', 'tami', 'zoey', 1000)]}
        maps={[{ ordinal: 0, map: 'l4d_hospital01_apartment' }]}
      />,
    );
    expect(container.textContent).toContain('cleared zoey from tami after 0.9 seconds');
    expect(container.textContent).not.toMatch(/\d\.\ds\b/);
  });

  it('reads a spawn as its class, not "spawned as for 3"', () => {
    const { container } = render(
      <EventFeed events={[{ ...ce(1, 'si_spawn', 'tami', null, 1000), value: 3 }]} maps={[]} />,
    );
    expect(container.textContent).toContain('spawned as hunter');
    expect(container.textContent).not.toContain('for 3');
  });

  it('says who a clear freed the victim from, what class downed someone, and how a pin ended', () => {
    const { container } = render(
      <EventFeed
        events={[
          ce(5, 'incap', 'zoey', 'tami', 9000),
          ce(4, 'cleared', 'mal', 'zoey', 5200),
          ce(3, 'pinned', 'tami', 'zoey', 1000),
          { ...ce(1, 'si_spawn', 'tami', null, 500), value: 1 },
        ]}
        maps={[]}
      />,
    );
    const text = container.textContent ?? '';
    expect(text).toContain('from tami after 4.2 seconds');
    expect(text).toContain('for 4.2 seconds, cleared by mal');
    expect(text).toContain('(smoker)');
  });

  it('leaves a clear with no pairable pin unannotated rather than guessing', () => {
    const { container } = render(
      <EventFeed events={[ce(1, 'cleared', 'mal', null, 1910)]} maps={[]} />,
    );
    // Nothing to pair with, so no "from" and no duration may be invented.
    expect(container.querySelector('.feed__detail')).toBeNull();
    expect(container.textContent).not.toContain('seconds');
  });

  it('shows a clear latency panel on the match page', async () => {
    mockApi.match.mockResolvedValue({
      match: { id: 7, campaign: 'no_mercy', state: 'completed', endedAt: '2026-09-06T04:00:00', teamAScore: 900, teamBScore: 800, winner: 'a' },
      maps: [],
      players: [
        { steamid: '1', name: 'alice', team: 'a', siDamage: 0, siKills: 0, commonKills: 0, ffDealt: 0, revives: 0, srDelta: 0, stats: {} },
      ],
      demos: [],
      statDefs: [],
      events: [ce(2, 'cleared', '1', 'zoey', 1910), ce(1, 'pinned', 'tami', 'zoey', 1000)],
    });
    render(<MatchDetail id="7" me="1" />);
    await waitFor(() => expect(screen.getByText('Clear latency')).toBeTruthy());
    // The feed shows the same number, so scope to the panel to prove it is the
    // panel rendering the row and not the feed being found twice.
    const panel = screen.getByText('Clear latency').closest('.panel') as HTMLElement;
    expect(within(panel).getByText('0.9s')).toBeTruthy();
    expect(within(panel).getByText('alice')).toBeTruthy();
  });
});

describe('sideNote', () => {
  const round = (over: Partial<MatchDetail['rounds'][number]> = {}) => ({
    ordinal: 0, half: 1, survTeam: 'a' as const, score: 300,
    endedAt: '2026-09-11 12:00', reliable: true, byPlayer: {}, ...over,
  });

  it('is null with no rounds, and null when the only round is unreliable', () => {
    expect(sideNote([], 0)).toBeNull();
    expect(sideNote([round({ reliable: false })], 0)).toBeNull();
  });

  it('lists the halves in order for the asked map only', () => {
    expect(sideNote([
      round({ ordinal: 1, half: 1, survTeam: 'b' }),
      round({ half: 2, survTeam: 'b' }),
      round({ half: 1, survTeam: 'a' }),
    ], 0)).toBe('Half 1: Team A survivors · Half 2: Team B survivors');
  });
});

describe('initialOrdinal', () => {
  const maps = [{ ordinal: 0 }, { ordinal: 1 }, { ordinal: 3 }];
  it('opens on the first map without a hash, and on the hashed map when it exists', () => {
    expect(initialOrdinal(maps, '')).toBe(0);
    expect(initialOrdinal(maps, '#map-2')).toBe(1);
    expect(initialOrdinal(maps, '#map-4')).toBe(3);
    // the 3D view's hash names the same map
    expect(initialOrdinal(maps, '#map-2-3d')).toBe(1);
  });
  it('falls back to the first map for a hash that names no map, and null with no maps', () => {
    expect(initialOrdinal(maps, '#map-3')).toBe(0);
    expect(initialOrdinal(maps, '#other')).toBe(0);
    expect(initialOrdinal([], '#map-1')).toBeNull();
  });
});

describe('deepLinkFromQuery', () => {
  const maps = [{ ordinal: 0 }, { ordinal: 1 }];
  const rounds = [{ ordinal: 1, half: 1 }, { ordinal: 1, half: 2 }];

  it('honours ordinal, half and t when all three name a round the match actually has', () => {
    expect(deepLinkFromQuery('?ordinal=1&half=2&t=12000', maps, rounds))
      .toEqual({ ordinal: 1, half: 2, seekMs: 12000 });
  });

  it('reads an ordinary visit with no query string as no deep link at all', () => {
    // Number(null) is 0, not NaN, and ordinal 0 is a real map on almost every
    // match: a naive parse would misread a plain /match/:id as "ordinal 0".
    expect(deepLinkFromQuery('', maps, rounds)).toEqual({ ordinal: null, half: null, seekMs: undefined });
  });

  it('drops the half when it names no round this match has, even though the map is real', () => {
    // ordinal 0 exists but has no rounds in the fixture, so half is rejected
    // for it even though "1" alone looks like a perfectly good round number.
    expect(deepLinkFromQuery('?ordinal=0&half=1&t=500', maps, rounds))
      .toEqual({ ordinal: 0, half: null, seekMs: 500 });
  });

  it('drops the ordinal when it names no map this match has, and the half with it', () => {
    expect(deepLinkFromQuery('?ordinal=9&half=1&t=500', maps, rounds))
      .toEqual({ ordinal: null, half: null, seekMs: 500 });
  });

  it('rejects a non-integer ordinal and a half outside 1/2, falling back rather than crashing', () => {
    expect(deepLinkFromQuery('?ordinal=1.5&half=1', maps, rounds))
      .toEqual({ ordinal: null, half: null, seekMs: undefined });
    expect(deepLinkFromQuery('?ordinal=1&half=3', maps, rounds))
      .toEqual({ ordinal: 1, half: null, seekMs: undefined });
  });

  it('treats a key that is present but EMPTY as absent, not as zero', () => {
    // Same bug class as the one above, and the one the comment in num() claims
    // cannot happen: Number('') is 0, so `?ordinal=` used to read as a valid
    // ordinal 0 and pick the first map of a match the reader never asked about.
    expect(deepLinkFromQuery('?ordinal=&half=&t=', maps, rounds))
      .toEqual({ ordinal: null, half: null, seekMs: undefined });
  });

  it('ignores a non-numeric t instead of seeking to NaN', () => {
    expect(deepLinkFromQuery('?ordinal=1&half=1&t=soon', maps, rounds))
      .toEqual({ ordinal: 1, half: 1, seekMs: undefined });
  });
});

describe('Maps', () => {
  it('lists averages, and says "not recorded" for a map with no recorded score', async () => {
    mockApi.maps.mockResolvedValue({
      maps: [
        { map: 'l4d_vs_airport01_greenhouse', campaign: 'dead_air', played: 2, avgScore: 200,
          rounds: { attempts: 4, fastestSec: 120, avgSec: 210, slowestSec: 300, survivalPct: 50 } },
        { map: 'l4d_vs_airport02_offices', campaign: 'dead_air', played: 1, avgScore: null,
          rounds: { attempts: 0, fastestSec: null, avgSec: null, slowestSec: null, survivalPct: null } },
      ],
    });
    render(<Maps />);
    await waitFor(() => expect(screen.getByText('The Crane')).toBeTruthy());
    expect(screen.getByText('200')).toBeTruthy();
    expect(screen.getByText('not recorded')).toBeTruthy();
    expect(screen.queryByText(/null/)).toBeNull();
  });

  // Survival is drawn as a bar only when the sample is big enough to rate,
  // and a chapter nobody has played collapses to one line.
  it('draws survival as a bar and collapses an unplayed chapter', async () => {
    mockApi.maps.mockResolvedValue({
      pool: [],
      maps: [
        { map: 'l4d_vs_airport01_greenhouse', campaign: 'dead_air', played: 40, avgScore: 300,
          rounds: { attempts: 80, fastestSec: 60, avgSec: 200, slowestSec: 400, survivalPct: 35, measured: 80 } },
        { map: 'l4d_vs_airport05_runway', campaign: 'dead_air', played: 0, avgScore: null,
          rounds: { attempts: 0, fastestSec: null, avgSec: null, slowestSec: null, survivalPct: null, measured: 0 } },
      ],
    });
    const { container } = render(<Maps />);
    await waitFor(() => expect(container.querySelector('.mapch__fill')).toBeTruthy());
    expect((container.querySelector('.mapch__fill') as HTMLElement).style.width).toBe('35%');
    expect(container.querySelector('.mapch.is-unplayed')!.textContent).toContain('Not played yet');
  });

  // 27 campaigns made the page a wall. The ones in the vote come first and the
  // rest fold behind one button, tiles and tables alike (owner, 2026-09-22),
  // and open exactly as before: out of rotation is folded, never gone.
  const poolFixture = {
    pool: ['dead_air'],
    maps: [
      // Blood Harvest is played far more, so only the rotation can put Dead
      // Air above it. That is what makes this test about the pool and not
      // about play counts.
      { map: 'l4d_vs_farm01_hilltop', campaign: 'blood_harvest', played: 40, avgScore: 300,
        rounds: { attempts: 40, fastestSec: 100, avgSec: 200, slowestSec: 300, survivalPct: 50, measured: 40 } },
      { map: 'l4d_vs_airport01_greenhouse', campaign: 'dead_air', played: 2, avgScore: 200,
        rounds: { attempts: 4, fastestSec: 120, avgSec: 210, slowestSec: 300, survivalPct: 50, measured: 4 } },
    ],
  };
  const headingTexts = () => screen.getAllByRole('heading', { level: 3 }).map((h) => h.textContent ?? '');

  it('shows the campaigns in the vote and folds the rest behind one button', async () => {
    mockApi.maps.mockResolvedValue(poolFixture);
    const { container } = render(<Maps />);
    await waitFor(() => expect(screen.getAllByRole('heading', { level: 3 }).length).toBe(1));
    expect(headingTexts()[0]).toContain('Dead Air');
    expect(headingTexts()[0]).toContain('In the vote');
    expect(container.querySelectorAll('.ctile')).toHaveLength(1);

    fireEvent.click(screen.getByRole('button', { name: 'Show 1 more campaign not in the vote' }));
    const headings = headingTexts();
    const air = headings.findIndex((t) => t.includes('Dead Air'));
    const harvest = headings.findIndex((t) => t.includes('Blood Harvest'));
    expect(air).toBeGreaterThanOrEqual(0);
    expect(air).toBeLessThan(harvest);
    expect(headings[harvest]).not.toContain('In the vote');
    expect(container.querySelectorAll('.ctile')).toHaveLength(2);
    expect(screen.getByRole('button', { name: 'Hide the campaigns not in the vote' })).toBeTruthy();
  });

  it('links each tile to its campaign\'s table, and scrolls there', async () => {
    mockApi.maps.mockResolvedValue(poolFixture);
    const scrolled: string[] = [];
    const orig = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = function (this: Element) { scrolled.push(this.id); };
    try {
      const { container } = render(<Maps />);
      await waitFor(() => expect(container.querySelector('a.ctile')).toBeTruthy());
      const tile = container.querySelector('a.ctile')!;
      expect(tile.getAttribute('href')).toBe('#campaign-dead_air');
      expect(container.querySelector('#campaign-dead_air')).toBeTruthy();
      fireEvent.click(tile);
      await waitFor(() => expect(scrolled).toEqual(['campaign-dead_air']));
    } finally {
      Element.prototype.scrollIntoView = orig;
    }
  });

  it('keeps everything listed when nothing is in the vote', async () => {
    mockApi.maps.mockResolvedValue({ ...poolFixture, pool: [] });
    render(<Maps />);
    await waitFor(() => expect(screen.getAllByRole('heading', { level: 3 }).length).toBe(2));
    expect(screen.queryByRole('button', { name: /not in the vote/ })).toBeNull();
  });

  // mapName turns airport01_greenhouse into Greenhouse by stripping a
  // <word><digits>_ prefix, which for l4d_vs_city17_01 eats the campaign and
  // leaves "01". A custom campaign carries its real chapter names, so use them.
  it('uses a custom chapter name instead of deriving one from the map', async () => {
    mockApi.maps.mockResolvedValue({
      pool: [],
      maps: [
        { map: 'l4d_vs_city17_01', campaign: 'city17_v2_8', display: '1: Tunnels', played: 0, avgScore: null,
          rounds: { attempts: 0, fastestSec: null, avgSec: null, slowestSec: null, survivalPct: null } },
      ],
    });
    render(<Maps />);
    // Appears in the table and in the header's "most played" line, both of
    // which used to say "01".
    await waitFor(() => expect(screen.getAllByText('Tunnels').length).toBeGreaterThan(0));
    expect(screen.queryByText('01')).toBeNull();
  });

  // A stock map has no stored display name and must keep deriving one.
  it('still derives a name for a stock map', async () => {
    mockApi.maps.mockResolvedValue({
      pool: [],
      maps: [
        { map: 'l4d_vs_airport01_greenhouse', campaign: 'dead_air', display: null, played: 3, avgScore: 200,
          rounds: { attempts: 3, fastestSec: 100, avgSec: 200, slowestSec: 300, survivalPct: 50, measured: 3 } },
      ],
    });
    render(<Maps />);
    await waitFor(() => expect(screen.getAllByText('The Greenhouse').length).toBeGreaterThan(0));
  });

  // An unplayed campaign reaches this page now that the API includes registry
  // maps, and must read as an honest zero rather than be missing entirely.
  it('lists a campaign nobody has played yet', async () => {
    mockApi.maps.mockResolvedValue({
      pool: [],
      maps: [
        { map: 'c17m1_tunnels', campaign: 'city17_v2_8', played: 0, avgScore: null,
          rounds: { attempts: 0, fastestSec: null, avgSec: null, slowestSec: null, survivalPct: null } },
      ],
    });
    render(<Maps />);
    await waitFor(() => expect(screen.getByText('Unplayed')).toBeTruthy());
    expect(screen.queryByText('No maps played yet.')).toBeNull();
  });

  // The confusion this fixes: "Played 7" and "Survived 50%" sat side by side
  // with different denominators and neither shown, so 50% read as 3.5 of 7
  // rather than 2 of the 4 rounds that actually have a survival reading. The
  // sample size used to be a hover title, which is invisible.
  it('prints the survival sample size beside the percentage, not only on hover', async () => {
    mockApi.maps.mockResolvedValue({
      maps: [
        { map: 'l4d_vs_airport01_greenhouse', campaign: 'dead_air', played: 7, avgScore: 373,
          rounds: { attempts: 7, fastestSec: 83, avgSec: 208, slowestSec: 300, survivalPct: 50, measured: 6 } },
      ],
    });
    render(<Maps />);
    await waitFor(() => expect(screen.getByText('50%')).toBeTruthy());
    expect(screen.getByText(/of 6/)).toBeTruthy();
  });
});

describe('CustomCampaigns', () => {
  const campaign = {
    slug: 'dbd', name: 'Dead Before Dawn', sizeBytes: 314572800, zipBytes: null as number | null,
    sha256: 'a'.repeat(64), filename: 'dbd.vpk', notes: null, inPool: true,
    chapters: [
      { map: 'dbd1_alley', display: 'Alley', included: true },
      { map: 'dbd2_mall', display: 'Mall', included: true },
    ],
  };

  it('renders a campaign with a download link to the file route', async () => {
    mockApi.customCampaigns.mockResolvedValue({ campaigns: [campaign] });
    render(<CustomCampaigns />);
    expect(await waitFor(() => screen.getByText('Dead Before Dawn'))).toBeTruthy();
    const link = screen.getByRole('link', { name: /download 300 mb/i }) as HTMLAnchorElement;
    expect(link.getAttribute('href')).toBe('/download/campaign/dbd');
  });

  // preact-iso intercepts same-origin clicks whose target is absent or _self
  // (router.js:45). The download is a real file, not a route, so without a
  // target the click lands on the SPA's not-found instead of downloading.
  it('marks a practice-only campaign as a practice map instead of a vote option', async () => {
    mockApi.customCampaigns.mockResolvedValue({ campaigns: [{ ...campaign, slug: 'hunter_training', name: 'Hunter Training', inPool: false, practiceOnly: true }] });
    render(<CustomCampaigns />);
    const badge = await waitFor(() => screen.getByText('Practice map'));
    // Scoped to this campaign's card: the L4D2 pack block has vote badges of its own.
    const heading = badge.closest('.cccard')!;
    expect(heading.textContent).toContain('Hunter Training');
    expect(heading.textContent).not.toContain('In the vote');
  });

  it('tells players a converted campaign also needs the L4D2 pack, and only that one', async () => {
    mockApi.customCampaigns.mockResolvedValue({ campaigns: [
      { ...campaign, slug: 'detourahead', name: 'Detour Ahead', needsL4d2Pack: true },
      campaign,
    ] });
    render(<CustomCampaigns />);
    const link = await waitFor(() => screen.getByRole('link', { name: 'L4D2 campaigns pack' }));
    expect(link.getAttribute('href')).toBe('#l4d2-pack');
    expect(link.closest('section')!.textContent).toContain('Detour Ahead');
    expect(screen.getAllByRole('link', { name: 'L4D2 campaigns pack' })).toHaveLength(1);
  });

  it('opts the download link out of the SPA router', async () => {
    mockApi.customCampaigns.mockResolvedValue({ campaigns: [campaign] });
    render(<CustomCampaigns />);
    const link = await waitFor(() => screen.getByRole('link', { name: /download 300 mb/i }));
    expect(link.getAttribute('target')).toBe('_blank');
  });

  // The L4D2 pack needs no data, so it must be on the page before the list
  // loads: /custom-campaigns#l4d2-pack links from How to play land on it.
  it('shows the L4D2 pack before the campaign list has loaded', () => {
    mockApi.customCampaigns.mockReturnValue(new Promise(() => {}));
    const { container } = render(<CustomCampaigns />);
    expect(container.querySelector('#l4d2-pack')).toBeTruthy();
    const pack = screen.getByRole('link', { name: /download the l4d2 campaigns/i });
    expect(pack.getAttribute('href')).toBe('https://assets.riversidepug.com/mappack/Riverside-L4D2-Maps-VPK-v3.1e-r2.zip');
    // A header button like every campaign card's, since the inline link was easy to miss.
    const button = screen.getByRole('link', { name: 'Download all 3.4 GB' });
    expect(button.getAttribute('href')).toBe(pack.getAttribute('href'));
    expect(button.classList.contains('btn')).toBe(true);
    // Our exe is Steam's with one byte changed, checkable with fc. The map
    // pack's older exe is no longer offered (same job, older build).
    const exe = screen.getByRole('link', { name: /download the 4 gb left4dead\.exe/i });
    expect(exe.getAttribute('href')).toBe('https://assets.riversidepug.com/mappack/left4dead-4gb-steam-20241019.exe');
    expect(exe.getAttribute('download')).toBe('left4dead.exe');
    expect(screen.queryByRole('link', { name: /map pack's left4dead\.exe/i })).toBeNull();
    // L4D2's own exe is copy-your-own (proven 2026-09-26: renamed to left4dead.exe it
    // starts L4D1 and loads c2m1), so there is no download link for it.
    const section = container.querySelector('#l4d2-pack')!;
    expect(section.textContent).toMatch(/copy left4dead2\.exe/);
    expect(section.textContent).toMatch(/rename it to left4dead\.exe/);
  });

  // The pieces: the shared files plus one zip per campaign, each a versioned
  // R2 object, so a player can take one campaign now and the rest later.
  it('lists the shared files and every campaign as separate downloads', () => {
    mockApi.customCampaigns.mockReturnValue(new Promise(() => {}));
    const { container } = render(<CustomCampaigns />);
    const rows = [...container.querySelectorAll('#l4d2-pack .l4d2pick__row')] as HTMLAnchorElement[];
    expect(rows).toHaveLength(9);
    expect(rows[0].textContent).toMatch(/Shared files/);
    expect(rows.map((r) => r.getAttribute('href'))).toContain(
      'https://assets.riversidepug.com/mappack/l4d2-v3.1e-r2/Riverside-L4D2-Dark-Carnival.zip');
    expect(container.querySelector('#l4d2-pack')!.textContent).toMatch(/Do this again every time you add one/);
    // c14 is The Last Stand (junkyard, lighthouse); it was listed as The Sacrifice,
    // whose maps are the second half of Passifice.
    expect(rows.find((r) => /The Last Stand/.test(r.textContent!))!.getAttribute('href')).toBe(
      'https://assets.riversidepug.com/mappack/l4d2-v3.1e-r2/Riverside-L4D2-The-Last-Stand.zip');
    expect(rows.find((r) => /Passifice/.test(r.textContent!))!.textContent).toMatch(/The Passing \+ The Sacrifice/);
    expect(container.querySelector('#l4d2-pack')!.textContent).not.toMatch(/Cold Stream and The Sacrifice/);
  });

  // Download all holds every piece, so after it nothing asks to be fetched again.
  it('ticks every piece after Download all, and a single piece after its own link', () => {
    localStorage.removeItem('l4d2-downloads');
    mockApi.customCampaigns.mockReturnValue(new Promise(() => {}));
    const { container } = render(<CustomCampaigns />);
    const rows = () => [...container.querySelectorAll('#l4d2-pack .l4d2pick__row')];
    const dc = rows().find((r) => /Dark Carnival/.test(r.textContent!))!;
    dc.addEventListener('click', (e) => e.preventDefault());
    fireEvent.click(dc);
    expect(rows().filter((r) => r.classList.contains('is-have'))).toHaveLength(1);
    const all = screen.getByRole('link', { name: 'Download all 3.4 GB' });
    all.addEventListener('click', (e) => e.preventDefault());
    fireEvent.click(all);
    expect(rows().filter((r) => r.classList.contains('is-have'))).toHaveLength(9);
    localStorage.removeItem('l4d2-downloads');
  });

  // Without this step another campaign's copy of an L4D2 model can load on
  // these maps and crash the client (seen 2026-09-26 on Dark Carnival).
  it('tells players to delete addonlist.txt', () => {
    mockApi.customCampaigns.mockReturnValue(new Promise(() => {}));
    const { container } = render(<CustomCampaigns />);
    expect(container.querySelector('#l4d2-pack')!.textContent).toMatch(/delete left4dead\\addonlist\.txt/i);
  });

  // 2026-10-08: a rebuilt addonlist.txt sorts A to Z, so the pack ships as 00_ (zz_ landed last and
  // lost the Dead Center fire). Old installs get a rename line instead of a 3 GB re-download, and an
  // old download still counts as having the piece.
  it('ships the pack as 00_ files and tells zz_ installs how to rename', () => {
    mockApi.customCampaigns.mockReturnValue(new Promise(() => {}));
    const { container } = render(<CustomCampaigns />);
    const text = container.querySelector('#l4d2-pack')!.textContent!;
    expect(text).toMatch(/Put every 00_l4d2maps_\*\.vpk/);
    expect(text).toMatch(/Rename-Item -NewName \{ \$_\.Name -replace '\^zz_', '00_' \}/);
    expect(container.querySelector('.l4d2shared .l4d2pick__row')!.textContent).toMatch(/Shared files/);
  });

  it('counts a download of the old zz_ zip as having the piece', () => {
    const shared = { id: 'shared', name: 'Shared files', url: 'https://assets.riversidepug.com/mappack/l4d2-v3.1e-r2/Riverside-L4D2-Shared-Files.zip', bytes: 1, inAll: true };
    expect(pieceStatus(shared, { shared: 'https://assets.riversidepug.com/mappack/l4d2-v3.1e/Riverside-L4D2-Shared-Files.zip' })).toBe('have');
    expect(pieceStatus(shared, { all: 'https://assets.riversidepug.com/mappack/Riverside-L4D2-Maps-VPK-v3.1e.zip' })).toBe('have');
  });

  // The button hands over the zip when there is one, so it states the zip's size.
  it('shows the zipped size when the campaign has a zip', async () => {
    mockApi.customCampaigns.mockResolvedValue({ campaigns: [{ ...campaign, zipBytes: 104857600 }] });
    render(<CustomCampaigns />);
    expect(await waitFor(() => screen.getByText(/Download 100 MB/i))).toBeTruthy();
    expect(screen.getByText(/dbd\.vpk \(zipped\)/)).toBeTruthy();
  });

  it('shows the file size in a human unit', async () => {
    mockApi.customCampaigns.mockResolvedValue({ campaigns: [campaign] });
    render(<CustomCampaigns />);
    expect(await waitFor(() => screen.getByText(/300 MB/i))).toBeTruthy();
  });

  // A player arriving before any campaign is published must be told that,
  // not shown a blank page they assume is broken.
  // The badge is this page's call to action: a campaign that can come up in a
  // vote has to be installed before the match, one that cannot is optional.
  it('marks a campaign that is in the vote pool', async () => {
    mockApi.customCampaigns.mockResolvedValue({ campaigns: [campaign] });
    render(<CustomCampaigns />);
    await waitFor(() => screen.getByText('Dead Before Dawn'));
    // Two on the page: the explanatory line above, and this campaign's badge.
    expect(screen.getAllByText('In the vote').length).toBe(2);
  });

  it('leaves a campaign that is not in the pool unmarked', async () => {
    mockApi.customCampaigns.mockResolvedValue({ campaigns: [{ ...campaign, inPool: false }] });
    render(<CustomCampaigns />);
    await waitFor(() => screen.getByText('Dead Before Dawn'));
    // Only the explanatory line remains.
    expect(screen.getAllByText('In the vote').length).toBe(1);
  });

  it('renders an empty state when nothing is published', async () => {
    mockApi.customCampaigns.mockResolvedValue({ campaigns: [] });
    render(<CustomCampaigns />);
    expect(await waitFor(() => screen.getByText(/no custom campaigns/i))).toBeTruthy();
  });
});

describe('LinkDiscord', () => {
  const at = (url: string) => { history.replaceState(null, '', url); };
  const invited = { steamid: '1', name: 'alice', avatar: null, status: 'invited', isAdmin: false, discordEnabled: true, discord: null };

  it('sends a signed-out visitor through Steam and back with the code', () => {
    at('/link/discord?code=abc123');
    render(<LocationProvider><LinkDiscord session={{ kind: 'anonymous' }} refresh={() => {}} /></LocationProvider>);
    const link = screen.getByText(/sign in through steam/i) as HTMLAnchorElement;
    expect(link.getAttribute('href')).toBe(`/auth/steam?next=${encodeURIComponent('/link/discord?code=abc123')}`);
    expect(mockApi.linkDiscordCode).not.toHaveBeenCalled();
  });

  // The hijack this page used to allow: a link sent by somebody else spent
  // itself on arrival and put THEIR Discord on the account that opened it.
  it('never spends the code on arrival: it names both accounts and waits for the button', async () => {
    at('/link/discord?code=abc123');
    mockApi.peekDiscordCode.mockResolvedValue({ discordId: '111', discordName: 'Alice' });
    render(<LocationProvider><LinkDiscord session={{ kind: 'pending', me: invited }} refresh={() => {}} /></LocationProvider>);
    await waitFor(() => expect(screen.getByText('Alice')).toBeTruthy());
    // Both halves of what is about to be joined are on screen.
    expect(screen.getByText('alice')).toBeTruthy();
    expect(screen.getByText(/111/)).toBeTruthy();
    expect(mockApi.peekDiscordCode).toHaveBeenCalledWith('abc123');
    expect(mockApi.linkDiscordCode).not.toHaveBeenCalled();
  });

  it('spends the code once on the button and shows the linked name', async () => {
    at('/link/discord?code=abc123');
    mockApi.peekDiscordCode.mockResolvedValue({ discordId: '111', discordName: 'Alice' });
    mockApi.linkDiscordCode.mockResolvedValue({ ok: true, active: true, discordName: 'Alice' });
    const refresh = vi.fn();
    render(<LocationProvider><LinkDiscord session={{ kind: 'pending', me: invited }} refresh={refresh} /></LocationProvider>);
    fireEvent.click(await waitFor(() => screen.getByRole('button', { name: /link these accounts/i })));
    await waitFor(() => expect(screen.getByText(/you can queue from discord/i)).toBeTruthy());
    expect(mockApi.linkDiscordCode).toHaveBeenCalledTimes(1);
    expect(mockApi.linkDiscordCode).toHaveBeenCalledWith('abc123');
    expect(refresh).toHaveBeenCalled();
  });

  it('explains a taken account', async () => {
    at('/link/discord?code=abc123');
    const { ApiError } = await import('../api');
    mockApi.peekDiscordCode.mockResolvedValue({ discordId: '111', discordName: 'Alice' });
    mockApi.linkDiscordCode.mockRejectedValue(new ApiError(409, 'discord_taken'));
    render(<LocationProvider><LinkDiscord session={{ kind: 'pending', me: invited }} refresh={() => {}} /></LocationProvider>);
    fireEvent.click(await waitFor(() => screen.getByRole('button', { name: /link these accounts/i })));
    await waitFor(() => expect(screen.getByText(/already linked to a different Steam account/)).toBeTruthy());
  });

  it('offers no button when the Steam account already has a different Discord', async () => {
    at('/link/discord?code=abc123');
    mockApi.peekDiscordCode.mockResolvedValue({ discordId: '666', discordName: 'Mallory' });
    const linked = { ...invited, discord: { id: '111', name: 'Alice' } };
    render(<LocationProvider><LinkDiscord session={{ kind: 'pending', me: linked }} refresh={() => {}} /></LocationProvider>);
    await waitFor(() => expect(screen.getByText(/already linked to the Discord account/i)).toBeTruthy());
    expect(screen.queryByRole('button', { name: /link these accounts/i })).toBeNull();
    expect(mockApi.linkDiscordCode).not.toHaveBeenCalled();
  });

  it('says so when the code is expired or used, without offering a button', async () => {
    at('/link/discord?code=abc123');
    const { ApiError } = await import('../api');
    mockApi.peekDiscordCode.mockRejectedValue(new ApiError(400, 'invalid_code'));
    render(<LocationProvider><LinkDiscord session={{ kind: 'pending', me: invited }} refresh={() => {}} /></LocationProvider>);
    await waitFor(() => expect(screen.getByText(/expired or was already used/)).toBeTruthy());
    expect(screen.queryByRole('button', { name: /link these accounts/i })).toBeNull();
  });
});

describe('Profile Discord card', () => {
  const profile = {
    player: { steamid: '1', name: 'alice', avatar: null, createdAt: '2026-01-01T00:00:00' },
    rating: null, totals: { games: 0, siDamage: 0, siKills: 0, commonKills: 0, ffDealt: 0, revives: 0 },
    matches: [], history: [], statTotals: {}, privateStatTotals: null, statDefs: [],
  };
  const me = { steamid: '1', name: 'alice', avatar: null, status: 'active', isAdmin: false, discordEnabled: true, discord: null };

  it('shows Connect Discord on your own profile only', async () => {
    mockApi.profile.mockResolvedValue(profile);
    const { unmount } = render(<Profile steamid="1" session={{ kind: 'active', me }} refresh={() => {}} />);
    await waitFor(() => expect(screen.getByText('Connect Discord')).toBeTruthy());
    unmount();
    render(<Profile steamid="1" session={{ kind: 'active', me: { ...me, steamid: '2' } }} refresh={() => {}} />);
    await waitFor(() => expect(screen.getByText('alice')).toBeTruthy());
    expect(screen.queryByText('Connect Discord')).toBeNull();
  });

  it('offers Edit profile to an active player only: the backend refuses the write from anyone else', async () => {
    mockApi.profile.mockResolvedValue(profile);
    const { unmount } = render(<Profile steamid="1" session={{ kind: 'active', me }} refresh={() => {}} />);
    await waitFor(() => expect(screen.getByText('Edit profile')).toBeTruthy());
    unmount();
    render(<Profile steamid="1" session={{ kind: 'pending', me: { ...me, status: 'invited' } }} refresh={() => {}} />);
    // Still offered the Discord link, which is how a pending account gets in.
    await waitFor(() => expect(screen.getByText('Connect Discord')).toBeTruthy());
    expect(screen.queryByText('Edit profile')).toBeNull();
  });

  it('says why when the backend refuses to disconnect Discord', async () => {
    const { ApiError } = await import('../api');
    mockApi.profile.mockResolvedValue(profile);
    mockApi.unlinkDiscord.mockRejectedValue(new ApiError(409, 'leave the queue before disconnecting Discord'));
    const linked = { ...me, discord: { id: '111', name: 'Alice' } };
    render(<Profile steamid="1" session={{ kind: 'active', me: linked }} refresh={() => {}} />);
    fireEvent.click(await waitFor(() => screen.getByRole('button', { name: 'Disconnect' })));
    await waitFor(() => expect(screen.getByText('leave the queue before disconnecting Discord')).toBeTruthy());
  });
});

describe('loading state', () => {
  /* The four routes below used to render an empty <div class="page"> while
   * their first fetch was in flight. On a cold load of /match/:id that is a
   * blank dark screen for seconds, which reads as a broken page. Each must now
   * put a busy skeleton on screen instead. */
  const never = () => new Promise<never>(() => {});

  it('MatchDetail shows a skeleton, not a blank page, before data arrives', async () => {
    mockApi.match.mockImplementation(never);
    const { container } = render(<MatchDetail id="1" me={null} />);
    const page = container.querySelector('.page');
    expect(page?.getAttribute('aria-busy')).toBe('true');
    expect(container.querySelectorAll('.skel__bar').length).toBeGreaterThan(0);
    expect(screen.getByRole('status').textContent).toBe('Loading');
  });

  it('Profile shows a skeleton before data arrives', () => {
    mockApi.profile.mockImplementation(never);
    const { container } = render(<Profile steamid="76561198000000001" />);
    expect(container.querySelector('.page')?.getAttribute('aria-busy')).toBe('true');
    expect(container.querySelectorAll('.skel__bar').length).toBeGreaterThan(0);
  });

  it('Maps shows a skeleton before data arrives', () => {
    mockApi.maps.mockImplementation(never);
    const { container } = render(<Maps />);
    expect(container.querySelector('.page')?.getAttribute('aria-busy')).toBe('true');
  });

  it('MapDetail shows a skeleton before data arrives', () => {
    mockApi.map.mockImplementation(never);
    const { container } = render(<MapDetail map="l4d_vs_farm01_hilltop" />);
    expect(container.querySelector('.page')?.getAttribute('aria-busy')).toBe('true');
  });

  it('drops the skeleton once data lands', async () => {
    mockApi.maps.mockResolvedValue({ maps: [] });
    const { container } = render(<Maps />);
    await waitFor(() => expect(container.querySelector('[aria-busy="true"]')).toBeNull());
    expect(container.querySelectorAll('.skel__bar').length).toBe(0);
  });
});

describe('signed-out landing', () => {
  const anon = { kind: 'anonymous' } as const;
  const noop = () => {};

  beforeEach(() => {
    mockApi.queue.mockResolvedValue({ count: 0, players: [], phase: null });
    mockApi.live.mockResolvedValue({ matches: [] });
    mockApi.matches.mockResolvedValue({ matches: [] });
    mockApi.leaderboard.mockResolvedValue({ rows: [], seasonId: 1 });
  });

  it('shows recent results and the top of the ladder to a visitor who is not signed in', async () => {
    mockApi.matches.mockResolvedValue({
      matches: [
        { id: 9, campaign: 'dead_air', endedAt: '2026-09-17T08:00:00Z', teamAScore: 1130, teamBScore: 1364, winner: 'b' },
        { id: 8, campaign: 'no_mercy', endedAt: '2026-09-17T07:00:00Z', teamAScore: 900, teamBScore: 400, winner: 'a' },
      ],
    });
    mockApi.leaderboard.mockResolvedValue({
      seasonId: 1,
      rows: [
        { steamid: '1', name: 'Bone Breaker', avatar: null, sr: 1931, wins: 16, losses: 7, games: 23, ranked: true },
        { steamid: '2', name: 'happy', avatar: null, sr: 1508, wins: 9, losses: 3, games: 12, ranked: true },
      ],
    });
    render(<Play session={anon} state={null} refresh={noop} />);

    await waitFor(() => expect(screen.getByText('Recent matches')).toBeTruthy());
    expect(screen.getByText('1130 - 1364')).toBeTruthy();
    expect(screen.getByText('Top rated')).toBeTruthy();
    expect(screen.getByText('Bone Breaker')).toBeTruthy();
    expect(screen.getByText('1931')).toBeTruthy();
    // The sign-in box is still the main event.
    expect(screen.getByText(/sign in through steam/i)).toBeTruthy();
  });

  it('keeps provisional players off the top-rated list', async () => {
    mockApi.leaderboard.mockResolvedValue({
      seasonId: 1,
      rows: [
        { steamid: '1', name: 'Newcomer', avatar: null, sr: 2400, wins: 2, losses: 0, games: 2, ranked: false },
        { steamid: '2', name: 'Regular', avatar: null, sr: 1200, wins: 9, losses: 9, games: 18, ranked: true },
      ],
    });
    render(<Play session={anon} state={null} refresh={noop} />);
    await waitFor(() => expect(screen.getByText('Top rated')).toBeTruthy());
    expect(screen.getByText('Regular')).toBeTruthy();
    expect(screen.queryByText('Newcomer')).toBeNull();
  });

  it('renders no empty section headings on a brand new install', async () => {
    render(<Play session={anon} state={null} refresh={noop} />);
    await waitFor(() => expect(screen.getByText(/sign in through steam/i)).toBeTruthy());
    expect(screen.queryByText('Recent matches')).toBeNull();
    expect(screen.queryByText('Top rated')).toBeNull();
    expect(screen.queryByText('Live now')).toBeNull();
  });

  it('labels an unranked live match and an unranked recent match Unranked, and ranked ones not at all', async () => {
    mockApi.live.mockResolvedValue({
      matches: [{ id: 13, kind: 'unranked', campaign: 'blood_harvest', teamAScore: 300, teamBScore: 250, maps: [], players: [], events: [] }],
    });
    mockApi.matches.mockResolvedValue({
      matches: [
        { id: 9, kind: 'unranked', campaign: 'dead_air', endedAt: '2026-09-17T08:00:00Z', teamAScore: 1130, teamBScore: 1364, winner: 'b' },
        { id: 8, kind: 'pug', campaign: 'no_mercy', endedAt: '2026-09-17T07:00:00Z', teamAScore: 900, teamBScore: 400, winner: 'a' },
      ],
    });
    const { container } = render(<Play session={anon} state={null} refresh={noop} />);
    await waitFor(() => expect(screen.getByText('Live now')).toBeTruthy());
    await waitFor(() => expect(screen.getByText('Recent matches')).toBeTruthy());
    expect(container.querySelector('.landing__liveline')?.textContent).toBe('Blood Harvest · Unranked · 300 - 250');
    const rows = [...container.querySelectorAll('.landing__table tr')].map((r) => r.querySelector('.campaign-cell')?.textContent);
    expect(rows).toEqual(['Dead Air · Unranked', 'No Mercy']);
  });

  it('a ranked live match line is unchanged', async () => {
    mockApi.live.mockResolvedValue({
      matches: [{ id: 12, kind: 'pug', campaign: 'blood_harvest', teamAScore: 300, teamBScore: 250, maps: [], players: [], events: [] }],
    });
    const { container } = render(<Play session={anon} state={null} refresh={noop} />);
    await waitFor(() => expect(screen.getByText('Live now')).toBeTruthy());
    expect(container.querySelector('.landing__liveline')?.textContent).toBe('Blood Harvest · 300 - 250');
  });

  it('leads with a live match when one is running', async () => {
    mockApi.live.mockResolvedValue({
      matches: [{ id: 12, campaign: 'blood_harvest', teamAScore: 300, teamBScore: 250, maps: [], players: [], events: [] }],
    });
    render(<Play session={anon} state={null} refresh={noop} />);
    await waitFor(() => expect(screen.getByText('Live now')).toBeTruthy());
    expect(screen.getByText('Blood Harvest')).toBeTruthy();
    expect(screen.getByText('300 - 250')).toBeTruthy();
  });
});

describe('Live card', () => {
  beforeEach(() => {
    mockApi.queue.mockResolvedValue({ count: 0, players: [], phase: null });
    mockApi.matches.mockResolvedValue({ matches: [] });
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 404 })));
  });
  afterEach(() => { vi.unstubAllGlobals(); });

  it('labels an unranked match Unranked, and a PUG not at all', async () => {
    const card = (id: number, kind: string) => ({
      id, kind, campaign: 'no_mercy', currentMap: null, teamA: [], teamB: [], maps: [], teamAScore: 0, teamBScore: 0,
      lastSeen: null, stale: false, demos: [], events: [],
    });
    mockApi.live.mockResolvedValue({ matches: [card(21, 'unranked'), card(20, 'pug')] });
    const { container } = render(<Live me={null} />);
    await waitFor(() => expect(container.querySelector('#match-21')).toBeTruthy());
    expect(container.querySelector('#match-21 .live__kind')?.textContent).toBe('Unranked');
    expect(container.querySelector('#match-20 .live__kind')).toBeNull();
  });
});

describe('Live with nothing running', () => {
  beforeEach(() => {
    mockApi.live.mockResolvedValue({ matches: [] });
    mockApi.queue.mockResolvedValue({ count: 0, players: [], phase: null });
    mockApi.matches.mockResolvedValue({ matches: [] });
  });

  it('offers the queue and the last match instead of dead-ending', async () => {
    mockApi.queue.mockResolvedValue({ count: 5, players: [], phase: null });
    mockApi.matches.mockResolvedValue({
      matches: [{ id: 9, campaign: 'dead_air', endedAt: '2026-09-17T08:00:00Z', teamAScore: 1130, teamBScore: 1364, winner: 'b' }],
    });
    render(<Live me={null} />);
    await waitFor(() => expect(screen.getByText(/nothing being played/i)).toBeTruthy());
    await waitFor(() => expect(screen.getByText(/^Last match/)).toBeTruthy());
    expect(screen.getByText('5')).toBeTruthy();
    expect(screen.getByText('Waiting for players.')).toBeTruthy();
    expect(screen.getByText('Dead Air')).toBeTruthy();
    expect(screen.getByText(/how to play/i)).toBeTruthy();
  });

  it('labels the last match Unranked when it was an unranked game, and a PUG not at all', async () => {
    mockApi.matches.mockResolvedValue({
      matches: [{ id: 9, kind: 'unranked', campaign: 'dead_air', endedAt: '2026-09-17T08:00:00Z', teamAScore: 1130, teamBScore: 1364, winner: 'b' }],
    });
    const { unmount } = render(<Live me={null} />);
    await waitFor(() => expect(screen.getByText(/^Last match/)).toBeTruthy());
    expect(screen.getByText(/^Last match/).textContent).toMatch(/^Last match · Unranked · /);
    unmount();
    mockApi.matches.mockResolvedValue({
      matches: [{ id: 8, kind: 'pug', campaign: 'no_mercy', endedAt: '2026-09-17T07:00:00Z', teamAScore: 900, teamBScore: 400, winner: 'a' }],
    });
    render(<Live me={null} />);
    await waitFor(() => expect(screen.getByText('No Mercy')).toBeTruthy());
    expect(screen.getByText(/^Last match/).textContent).not.toContain('Unranked');
  });

  it('says the queue is empty in words, and leaves out cards it has nothing for', async () => {
    render(<Live me={null} />);
    await waitFor(() => expect(screen.getByText(/join and it starts filling/i)).toBeTruthy());
    expect(screen.queryByText(/^Last match/)).toBeNull();
    expect(screen.queryByText('Next event')).toBeNull();
  });

  it('points at the next event that has not finished', async () => {
    mockEventsList.mockResolvedValueOnce({
      events: [
        { slug: 'old', name: 'Old Cup', status: 'finished', entryKind: 'draft', official: true, startsAt: '2026-10-01T00:00:00Z', bannerKey: null, format: [], entries: 8 },
        { slug: 'cup', name: 'Draft Cup', status: 'registration', entryKind: 'draft', official: true, startsAt: '2026-10-24T00:00:00Z', bannerKey: null, format: ['Single elimination'], entries: 31, statusLabel: 'Signups open' },
      ],
    });
    render(<Live me={null} />);
    await waitFor(() => expect(screen.getByText('Draft Cup')).toBeTruthy());
    expect(screen.queryByText('Old Cup')).toBeNull();
    expect(screen.getByText(/Signups open/)).toBeTruthy();
  });
});

describe('Live 3D', () => {
  const MANIFEST = {
    format: 'theatre-manifest/2', version: 'v1', generated: 'x', viewer: { mirrors: false },
    maps: { l4d_vs_hospital01_apartment: { lit: true, low: true, bytes: 20_000_000 } },
  };
  const liveMatch = (id: number, currentMap: string) => ({
    id, campaign: 'no_mercy', currentMap, teamA: [], teamB: [], maps: [], teamAScore: 0, teamBScore: 0,
    lastSeen: null, stale: false, demos: [], events: [],
  });
  // fetch serves the manifest and the per-match feed status; `ready` per match id.
  const serve = (ready: Record<number, boolean>) => vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url.includes('manifest.json')) return new Response(JSON.stringify(MANIFEST));
    const m = /\/api\/demos\/live\/match\/(\d+)$/.exec(url);
    if (m && Number(m[1]) in ready) return new Response(JSON.stringify({ ready: ready[Number(m[1])] }));
    return new Response('{}', { status: 404 });
  }));
  beforeEach(() => {
    resetTheatreCache();
    mockApi.queue.mockResolvedValue({ count: 0, players: [], phase: null });
    mockApi.matches.mockResolvedValue({ matches: [] });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    try { localStorage.clear(); } catch { /* none */ }
  });

  it('offers 3D once the feed is ready on a converted map, and the viewer follows the match feed', async () => {
    localStorage.setItem('theatre.view', '3d');
    serve({ 1128: true });
    mockApi.live.mockResolvedValue({ matches: [liveMatch(1128, 'l4d_vs_hospital01_apartment')] });
    const { container } = render(<Live me={null} />);
    await waitFor(() => expect(container.querySelector('iframe.theatre3d__frame')).toBeTruthy());
    const src = new URL(container.querySelector('iframe')!.getAttribute('src')!, 'https://riversidepug.com');
    expect(src.searchParams.get('live')).toMatch(/^wss?:\/\/[^/]+\/api\/demos\/live\/match\/1128\/ws$/);
    expect(src.searchParams.get('view')).toBe('top');
    fireEvent.click(screen.getByRole('tab', { name: '2D' }));
    await waitFor(() => expect(container.querySelector('iframe')).toBeNull());
    expect(localStorage.getItem('theatre.view')).toBe('2d');
  });

  it('keeps 2D with no switch while the feed is not ready or the map is not converted', async () => {
    localStorage.setItem('theatre.view', '3d');
    serve({ 1: false, 2: true });
    mockApi.live.mockResolvedValue({ matches: [liveMatch(1, 'l4d_vs_hospital01_apartment'), liveMatch(2, 'l4d_vs_farm01_hilltop')] });
    const { container } = render(<Live me={null} />);
    await waitFor(() => expect(container.querySelectorAll('[id^="match-"]').length).toBe(2));
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByRole('tab', { name: '3D' })).toBeNull();
    expect(container.querySelector('iframe')).toBeNull();
  });

  it('takes the map from the feed while the match reports none yet (first ready-up)', async () => {
    localStorage.setItem('theatre.view', '3d');
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.includes('manifest.json')) return new Response(JSON.stringify(MANIFEST));
      if (url.endsWith('/api/demos/live/match/7')) return new Response(JSON.stringify({ ready: true, map: 'l4d_vs_hospital01_apartment' }));
      return new Response('{}', { status: 404 });
    }));
    mockApi.live.mockResolvedValue({ matches: [{ ...liveMatch(7, 'x'), currentMap: null }] });
    const { container } = render(<Live me={null} />);
    await waitFor(() => expect(container.querySelector('iframe.theatre3d__frame')).toBeTruthy());
  });

  it('starts each card on 2D when several matches run, with the switch offered', async () => {
    localStorage.setItem('theatre.view', '3d');
    serve({ 1: true, 2: true });
    mockApi.live.mockResolvedValue({ matches: [liveMatch(1, 'l4d_vs_hospital01_apartment'), liveMatch(2, 'l4d_vs_hospital01_apartment')] });
    const { container } = render(<Live me={null} />);
    await waitFor(() => expect(screen.getAllByRole('tab', { name: '3D' }).length).toBe(2));
    expect(container.querySelector('iframe')).toBeNull();
  });
});

describe('leaderboard stat leaders', () => {
  const board = (rows: unknown[]) => ({ season: { id: 1, name: 'Season 1' }, matchesRated: 9, rows });
  const row = (steamid: string, name: string, stats: Record<string, number>) =>
    ({ steamid, name, avatar: null, sr: 1200, wins: 5, losses: 5, games: 10, ranked: true, stats });

  beforeEach(() => {
    mockApi.seasons.mockResolvedValue({ seasons: [] });
  });

  it('names the leader of each featured stat above the table', async () => {
    mockApi.leaderboard.mockResolvedValue(board([
      row('1', 'alice', { skeets: 10, tank_damage: 50000 }),
      row('2', 'bob', { skeets: 25, tank_damage: 1000 }),
    ]));
    render(<Leaderboard me={null} />);
    // By title, not by text: "Skeets" also appears as a header Figure and as a
    // table column, so getByText finds three.
    await waitFor(() => expect(screen.getByTitle('Sort the table by Skeets')).toBeTruthy());

    // Per game by default (10 games each): 25 skeets is 2.5 a game.
    const card = screen.getByTitle('Sort the table by Skeets');
    expect(within(card).getByText('bob')).toBeTruthy();
    expect(within(card).getByText('2.5')).toBeTruthy();

    const tank = screen.getByTitle('Sort the table by Tank damage');
    expect(within(tank).getByText('alice')).toBeTruthy();
    expect(within(tank).getByText('5,000')).toBeTruthy();
  });

  it('shows no card for a stat nobody has scored', async () => {
    mockApi.leaderboard.mockResolvedValue(board([row('1', 'alice', { skeets: 3 })]));
    render(<Leaderboard me={null} />);
    await waitFor(() => expect(screen.getByTitle('Sort the table by Skeets')).toBeTruthy());
    expect(screen.queryByTitle('Sort the table by Crowns')).toBeNull();
    expect(screen.queryByTitle('Sort the table by Tank damage')).toBeNull();
  });

  it('shows no cards at all on a season with no stats', async () => {
    mockApi.leaderboard.mockResolvedValue(board([
      { steamid: '1', name: 'alice', avatar: null, sr: 1200, wins: 1, losses: 0, games: 1, ranked: false },
    ]));
    render(<Leaderboard me={null} />);
    await waitFor(() => expect(screen.getByText('Leaderboard')).toBeTruthy());
    expect(screen.queryByTitle('Sort the table by Skeets')).toBeNull();
  });

  it('clicking a card sorts the table by that stat', async () => {
    mockApi.leaderboard.mockResolvedValue(board([
      row('1', 'alice', { skeets: 10 }),
      row('2', 'bob', { skeets: 25 }),
    ]));
    render(<Leaderboard me={null} />);
    await waitFor(() => expect(screen.getByTitle('Sort the table by Skeets')).toBeTruthy());
    const card = screen.getByTitle('Sort the table by Skeets');
    expect(card.getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(card);
    await waitFor(() => expect(card.getAttribute('aria-pressed')).toBe('true'));
  });
});

describe('win chance line with points during halves', () => {
  const end = (o: number, half: number, t: 'a' | 'b', pA: number) =>
    ({ ordinal: o, half, survTeam: t, map: 'l4d_vs_airport02_offices', scoreA: 0, scoreB: 0, pA });
  const during = (o: number, half: number, t: 'a' | 'b', tMs: number, pA: number, moment?: 'tank_spawn' | 'tank_death' | 'wipe' | 'saferoom') =>
    ({ ...end(o, half, t, pA), tMs, ...(moment ? { moment } : {}) });
  const line = {
    points: [
      { ordinal: null, half: null, survTeam: null, map: null, scoreA: 0, scoreB: 0, pA: 0.5 },
      during(0, 1, 'a', 0, 0.5), during(0, 1, 'a', 60_000, 0.6, 'tank_spawn'), during(0, 1, 'a', 240_000, 0.75, 'saferoom'),
      end(0, 1, 'a', 0.76),
      during(0, 2, 'b', 0, 0.76), during(0, 2, 'b', 30_000, 0.5, 'tank_death'), during(0, 2, 'b', 120_000, 0.3, 'wipe'),
      end(0, 2, 'b', 0.3),
    ],
    turning: 6, turningFrom: 5, winnerLow: null, halves: 10, halvesLeft: 4,
  };

  it('draws the points during a half between its half markers, with a titled icon per moment', async () => {
    const { WinChart } = await import('../components/WinChart');
    const { container } = render(<WinChart line={line} />);
    const d = container.querySelector('.winchart__line')!.getAttribute('d')!;
    const xs = d.split(/[ML]/).filter(Boolean).map((s) => Number(s.split(',')[0]));
    expect(xs).toHaveLength(line.points.length);
    // Half 1's points lie between the opening marker and its half-end marker,
    // half 2's between the two half-end markers, in time order.
    expect(xs[1]).toBe(xs[0]);
    expect(xs[2]).toBeGreaterThan(xs[1]!);
    expect(xs[3]).toBeLessThanOrEqual(xs[4]!);
    expect(xs[6]).toBeGreaterThan(xs[4]!);
    expect(xs[7]).toBeLessThanOrEqual(xs[8]!);
    // Dots stay on the half markers, plus the swing's end; the points
    // between are line only.
    expect(container.querySelectorAll('.winchart__dot')).toHaveLength(4);
    expect(Number(container.querySelector('.winchart__dot--turn')!.getAttribute('cx'))).toBeCloseTo(xs[6]!, 1);
    const titles = [...container.querySelectorAll('.winchart__moment title')].map((t) => t.textContent);
    expect(titles).toEqual([
      expect.stringContaining('1:00 in: tank spawned'),
      expect.stringContaining('4:00 in: reached the saferoom'),
      expect.stringContaining('0:30 in: tank killed'),
      expect.stringContaining('2:00 in: wiped'),
    ]);
    // The table still has one row per half, not one per 5 s.
    expect(container.querySelectorAll('.winchart__table tbody tr')).toHaveLength(3);
  });

  it('says what the line comes from, scoped to the half ends once it moves during halves', async () => {
    const { WinChart } = await import('../components/WinChart');
    const plain = { ...line, points: line.points.filter((p) => !('tMs' in p)), turning: 1, turningFrom: undefined };
    const base = 'both teams start at 50%, and every half still to play is priced from the 10 PUG halves played so far, map by map. '
      + 'Ratings play no part. Checked against past matches: halves it called 80-90% were won 83% of the time.';
    const { container, unmount } = render(<WinChart line={plain} />);
    expect(container.querySelector('.winchart__foot')!.textContent).toBe(`From the scoreboard alone: ${base}`);
    unmount();
    const live = render(<WinChart line={line} />);
    expect(live.container.querySelector('.winchart__foot')!.textContent).toBe(`After each half the line comes from the scoreboard alone: ${base}`
      + ' During each half it also moves every 5 seconds with how far the survivors have got, time into the half, deaths, downs, health lost'
      + ' and how much of the tank has been beaten; the icons mark tank spawns, tank kills, wipes and saferooms.');
  });

  it('lets the pointer reach a half-end point over its half\'s last point at the same x', async () => {
    const { WinChart } = await import('../components/WinChart');
    const { container } = render(<WinChart line={{ ...line, halvesLeft: 0 }} />);
    const d = container.querySelector('.winchart__line')!.getAttribute('d')!;
    const xs = d.split(/[ML]/).filter(Boolean).map((s) => Number(s.split(',')[0]));
    // jsdom puts the svg at 0,0, so clientX is the x in the chart.
    const hit = container.querySelector('.winchart__hit')!;
    fireEvent.mouseMove(hit, { clientX: xs[4] });
    expect(container.querySelector('.winchart__tiphead')!.textContent).toMatch(/Map 1 .*Team A survivors scored/);
    fireEvent.mouseMove(hit, { clientX: xs[8] });
    expect(container.querySelector('.winchart__tip')!.textContent).toContain('Team A 30% · Team B 70%');
    expect(container.querySelector('.winchart__tiphead')!.textContent).toMatch(/Team B survivors scored/);
  });

  it('opens a moment icon from a tap or the keyboard, listing every moment a crowded icon stands for', async () => {
    const { WinChart } = await import('../components/WinChart');
    // A tank and a wipe 5 s apart share one icon.
    const crowded = {
      ...line,
      points: [...line.points.slice(0, 5), during(0, 2, 'b', 0, 0.76), during(0, 2, 'b', 60_000, 0.6, 'tank_spawn'),
        during(0, 2, 'b', 65_000, 0.3, 'wipe'), end(0, 2, 'b', 0.3)],
      turning: 7, turningFrom: 5,
    };
    const { container } = render(<WinChart line={crowded} />);
    const marks = container.querySelectorAll('.winchart__moment');
    expect(marks).toHaveLength(3);
    expect(marks[2]!.getAttribute('tabindex')).toBe('0');
    fireEvent.click(marks[0]!);
    expect(container.querySelector('.winchart__tiphead')!.textContent).toContain('1:00 in: tank spawned');
    fireEvent.keyDown(marks[2]!, { key: 'Enter' });
    const heads = [...container.querySelectorAll('.winchart__tiphead')].map((h) => h.textContent);
    expect(heads).toEqual([expect.stringContaining('1:00 in: tank spawned'), expect.stringContaining('1:05 in: wiped')]);
  });

  it('moves the Live page bar with the newest point during the half', async () => {
    const { LiveOdds } = await import('./Live');
    const live = { ...line, points: line.points.slice(0, 7) };
    const { container } = render(<LiveOdds line={live} />);
    expect(screen.getByText('Team A 50%')).toBeTruthy();
    expect((container.querySelector('.liveodds__a') as HTMLElement).style.width).toBe('50%');
  });
});
