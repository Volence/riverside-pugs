import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AltReport, AltReportHalf, AltReportHalfHr2, AltReportHr2 } from '../../../api';
import { parseAdminPath } from '../adminRoutes';

const { mockAdmin } = vi.hoisted(() => ({ mockAdmin: {
  altScoring: vi.fn(), altScoringHr2: vi.fn(),
  healthRunMode: vi.fn(async (): Promise<{ mode: 'off' | 'selected' | 'all_pugs' }> => ({ mode: 'off' })), setHealthRunMode: vi.fn(),
} }));
vi.mock('../../../api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../api')>();
  return { ...actual, adminApi: { ...actual.adminApi, ...mockAdmin } };
});
const { AltScoring } = await import('./AltScoring');
afterEach(() => {
  cleanup();
  mockAdmin.altScoring.mockReset();
  mockAdmin.altScoringHr2.mockReset();
});

const NO_COUNTS = { matchesWithData: 0, complete: 0, differentWinner: 0, rulesDiffer: 0, share: { walk: 0, tank: 0, door: 0 } };
const EMPTY_HR2: AltReportHr2 = {
  rule: 'hr2',
  summary: { ...NO_COUNTS, mismatchedHalves: 0, lengthDiffersHalves: 0, recalculated: NO_COUNTS },
  maps: [], matches: [],
};

/** The page opens on hr2; the hr1 tests switch to it first. */
async function renderHr1() {
  if (!mockAdmin.altScoringHr2.getMockImplementation()) mockAdmin.altScoringHr2.mockResolvedValue(EMPTY_HR2);
  const r = render(<AltScoring />);
  fireEvent.click(screen.getByRole('button', { name: /^hr1/ }));
  return r;
}

const half = (ordinal: number, h: number, survTeam: 'a' | 'b', walk: number, tank: number, door: number): AltReportHalf => ({
  ordinal, half: h, map: 'l4d_vs_hospital01_apartment', survTeam, real: 400 + walk, walk, tank, door,
  total: walk + tank + door, tankPct: tank > 0 ? 62 : null, tankBy: tank > 0 ? 'surv' : null, survivorsIn: 3,
  mismatch: false,
});

const report: AltReport = {
  summary: { matchesWithData: 2, complete: 1, differentWinner: 1, share: { walk: 0.5555, tank: 0.1234, door: 0.3211 }, mismatchedHalves: 0 },
  maps: [
    { map: 'l4d_vs_airport05_runway', halves: 120, avgWalkRaw: 600, suggestedWalkMult: 0.85 },
    { map: 'l4d_vs_hospital01_apartment', halves: 4, avgWalkRaw: 512.6, suggestedWalkMult: null },
  ],
  matches: [
    {
      id: 902, endedAt: '2026-11-18 03:10:00', campaign: 'no_mercy', realA: 820, realB: 790, realWinner: 'a',
      altA: 1201, altB: 1350, altWinner: 'b', complete: true, differs: true, counted: true,
      halves: [half(0, 1, 'a', 601, 0, 600), half(0, 2, 'b', 650, 200, 500)],
    },
    {
      id: 901, endedAt: '2026-11-17 22:00:00', campaign: 'death_toll', realA: 300, realB: 0, realWinner: 'a',
      altA: 700, altB: 0, altWinner: 'a', complete: false, differs: null, counted: false,
      halves: [half(0, 1, 'a', 333, 0, 367)],
    },
  ],
};

describe('AltScoring', () => {
  it('shows the summary, the map table and the match list, and opens a match to its halves', async () => {
    mockAdmin.altScoring.mockResolvedValue(report);
    const { container } = await renderHr1();
    await waitFor(() => expect(screen.getByText(/Health-run scoring, computed in the background/)).toBeTruthy());

    const summary = screen.getByTestId('alt-summary').textContent ?? '';
    expect(summary).toMatch(/Matches with data\s*2/);
    expect(summary).toMatch(/Complete matches counted\s*1/);
    expect(summary).toMatch(/Different winner\s*1 of 1/);
    expect(summary).toMatch(/Walking 56%, tank 12%, saferoom 32%/);

    // Per-map walking: integer average, no suggestion below 100 halves.
    const mapRows = screen.getByTestId('alt-maps').querySelectorAll('tbody > tr');
    expect(mapRows[0].textContent).toMatch(/Runway/);
    expect(mapRows[0].querySelectorAll('td')[3].textContent).toBe('0.85');
    expect(mapRows[1].textContent).toMatch(/Apartment/);
    expect(mapRows[1].querySelectorAll('td')[2].textContent).toBe('513');
    expect(mapRows[1].querySelectorAll('td')[3].textContent).toBe('-');
    expect(screen.getByText(/The alt score is what a match would have scored under the new health-run scoring/)).toBeTruthy();
    expect(screen.getByText(/most recent 100 matches/).textContent).toMatch(/"0 of 0" is expected at first/);

    const rows = container.querySelectorAll('[data-testid="alt-matches"] tbody > tr');
    expect(rows).toHaveLength(2);
    expect(rows[0].textContent).toMatch(/#902/);
    expect(rows[0].textContent).toMatch(/820 - 790/);
    expect(rows[0].textContent).toMatch(/1201 - 1350/);
    expect(rows[0].textContent).toMatch(/different/);
    expect(rows[1].textContent).toMatch(/incomplete/);
    expect(screen.getByText(/Incomplete: some halves of the match have a real score but no alt score/).textContent).toMatch(/Not counted: not a ranked PUG, voided, or not finished yet/);

    // No halves until a row is opened.
    expect(screen.queryByTestId('alt-halves-902')).toBeNull();
    fireEvent.click(rows[0]);
    const halves = screen.getByTestId('alt-halves-902');
    const halfRows = halves.querySelectorAll('tbody > tr');
    expect(halfRows).toHaveLength(2);
    expect(halfRows[0].textContent).toMatch(/Team A/);
    expect(halfRows[1].textContent).toMatch(/Team B/);
    expect(halfRows[1].textContent).toMatch(/650.*200.*500.*1350/);
    expect(halfRows[1].textContent).toMatch(/62%/);
    // No tank fight ended in the first half: a dash, not a claim there was no tank.
    expect(halfRows[0].querySelectorAll('td')[8].textContent).toBe('-');
    expect(halves.textContent).toMatch(/Health after tank/);
    expect(halves.textContent).toMatch(/In saferoom/);
    expect(halves.textContent).toMatch(/Saferoom/);

    // No mismatch: no warning line and no mark on any half.
    expect(screen.queryByTestId('alt-mismatch')).toBeNull();
    expect(halves.textContent).not.toMatch(/mismatch/);

    // Enter toggles it closed again.
    fireEvent.keyDown(rows[0], { key: 'Enter' });
    expect(screen.queryByTestId('alt-halves-902')).toBeNull();
  });

  it('draws one health curve chart per map in the match detail, and says when a map has none', async () => {
    const make = [100, 100, 100, 100, 88, 88, 88, 88, 23, 23, 23, 22, 23, 20, 20, 20, 20, 19, 19, 19, 19];
    const wipe = [100, 100, 100, 100, 86, 84, 84, 67, 67, ...Array(12).fill(-1)];
    const map2 = 'l4d_vs_hospital02_subway';
    mockAdmin.altScoring.mockResolvedValue({
      ...report,
      matches: [{
        ...report.matches[0],
        halves: [
          { ...half(0, 1, 'a', 321, 68, 97), curve: make, tankOpen: 37, tankClose: 54 },
          { ...half(0, 2, 'b', 248, 0, 0), curve: wipe, tankOpen: -1, tankClose: -1 },
          // A wipe with the tank still up, then a half from an older plugin (no curve fields at all).
          { ...half(1, 1, 'a', 175, 0, 0), map: map2, curve: [90, 90, 90, 100, 100, 100, ...Array(15).fill(-1)], tankOpen: 27, tankClose: -1 },
          { ...half(1, 2, 'b', 420, 266, 0), map: map2 },
          // A third map recorded entirely without curves.
          { ...half(2, 1, 'a', 300, 0, 300), map: 'l4d_vs_hospital03_sewers', curve: null, tankOpen: null, tankClose: null },
        ],
      }],
    });
    const { container } = await renderHr1();
    await waitFor(() => expect(screen.getByTestId('alt-matches')).toBeTruthy());
    expect(screen.queryByTestId('alt-curve')).toBeNull();
    fireEvent.click(container.querySelectorAll('[data-testid="alt-matches"] tbody > tr')[0]);

    const charts = screen.getAllByTestId('alt-curve');
    expect(charts).toHaveLength(2);
    const [first, second] = charts;
    expect(first.textContent).toMatch(/The Apartments: team health as the map goes on/);
    expect(first.textContent).toMatch(/Team A \(half 1\).*Team B \(half 2\)/);
    expect(first.querySelector('svg')?.getAttribute('aria-label')).toMatch(/team health % against % of the map covered/);

    // Team A's make: one unbroken line over all 21 points, in team A's colour.
    const lineA = first.querySelector('[data-testid="alt-curve-line-a-1"]')!;
    expect(lineA.querySelectorAll('polyline')).toHaveLength(1);
    expect(lineA.querySelector('polyline')!.getAttribute('class')).toBe('altcurve__line altcurve__line--a');
    expect(lineA.querySelector('polyline')!.getAttribute('points')!.split(' ')).toHaveLength(21);
    const dotsA = lineA.querySelectorAll('circle');
    expect(dotsA).toHaveLength(21);
    expect(dotsA[8].querySelector('title')!.textContent).toBe('Team A (half 1): 40% of the map covered, team health 23%');
    expect(dotsA[20].querySelector('title')!.textContent).toBe('Team A (half 1): 100% of the map covered, team health 19%');

    // Team B's wipe stops at 40%: nine points, nothing drawn past them.
    const lineB = first.querySelector('[data-testid="alt-curve-line-b-2"]')!;
    expect(lineB.querySelector('polyline')!.getAttribute('class')).toBe('altcurve__line altcurve__line--b');
    expect(lineB.querySelectorAll('circle')).toHaveLength(9);
    expect(lineB.querySelectorAll('circle')[8].querySelector('title')!.textContent).toBe('Team B (half 2): 40% of the map covered, team health 67%');

    // Tank fight band for A (37% to 54%); none for B, which had no tank.
    const bandA = first.querySelector('[data-testid="alt-curve-tank-a-1"]')!;
    expect(bandA.tagName.toLowerCase()).toBe('rect');
    expect(bandA.querySelector('title')!.textContent).toBe('Team A (half 1): tank fight from 37% to 54% of the map');
    expect(first.querySelector('[data-testid="alt-curve-tank-b-2"]')).toBeNull();

    // Map 2: the half from an older plugin is named in the legend as having no curve; the tank still up at the end is a marker.
    expect(second.textContent).toMatch(/Subway/);
    expect(second.textContent).toMatch(/Team B \(half 2\) \(no curve recorded\)/);
    expect(second.querySelector('[data-testid="alt-curve-line-b-2"]')).toBeNull();
    const endA = second.querySelector('[data-testid="alt-curve-tank-a-1"]')!;
    expect(endA.tagName.toLowerCase()).toBe('line');
    expect(endA.querySelector('title')!.textContent).toBe('Team A (half 1): tank came at 27% of the map and was still up when the half ended');

    // Map 3 has no curve at all.
    expect(screen.getByTestId('alt-curve-none').textContent).toBe('No curve recorded for The Sewer.');

    // Hovering the chart snaps to the nearest 5% and lists every half there; B never reached 45%.
    const svg = first.querySelector('svg')!;
    svg.getBoundingClientRect = () => ({ left: 0, top: 0, width: 600, height: 230, right: 600, bottom: 230, x: 0, y: 0, toJSON: () => ({}) });
    const hit = first.querySelector('[data-testid="alt-curve-hit"]')!;
    fireEvent.pointerMove(hit, { clientX: 40 + 0.4 * 548 });
    const tip = first.querySelector('[data-testid="alt-curve-tip"]')!;
    expect(tip.textContent).toMatch(/^40% of the map covered/);
    expect(tip.textContent).toMatch(/Team A \(half 1\)23% \(tank\)/);
    expect(tip.textContent).toMatch(/Team B \(half 2\)67%/);
    fireEvent.pointerMove(hit, { clientX: 40 + 0.46 * 548 });
    expect(first.querySelector('[data-testid="alt-curve-tip"]')!.textContent).toMatch(/Team B \(half 2\)not reached/);
    fireEvent.pointerLeave(hit);
    expect(first.querySelector('[data-testid="alt-curve-tip"]')).toBeNull();
  });

  it('warns about halves whose stored score does not match their breakdown, and marks them', async () => {
    const bad = { ...half(0, 2, 'b', 650, 200, 500), mismatch: true };
    mockAdmin.altScoring.mockResolvedValue({
      ...report,
      summary: { ...report.summary, mismatchedHalves: 3 },
      matches: [{ ...report.matches[0], halves: [half(0, 1, 'a', 601, 0, 600), bad] }],
    });
    const { container } = await renderHr1();
    await waitFor(() => expect(screen.getByTestId('alt-mismatch')).toBeTruthy());
    expect(screen.getByTestId('alt-mismatch').textContent).toBe(
      "3 halves have a stored score that does not match their own breakdown. That points at a bug in the game server's scoring, not in the match.",
    );
    fireEvent.click(container.querySelectorAll('[data-testid="alt-matches"] tbody > tr')[0]);
    const halfRows = screen.getByTestId('alt-halves-902').querySelectorAll('tbody > tr');
    expect(halfRows[0].textContent).not.toMatch(/mismatch/);
    expect(halfRows[1].textContent).toMatch(/mismatch/);
  });

  it('words the mismatch line for a single half', async () => {
    mockAdmin.altScoring.mockResolvedValue({ ...report, summary: { ...report.summary, mismatchedHalves: 1 } });
    await renderHr1();
    await waitFor(() => expect(screen.getByTestId('alt-mismatch')).toBeTruthy());
    expect(screen.getByTestId('alt-mismatch').textContent).toBe(
      "1 half has a stored score that does not match its own breakdown. That points at a bug in the game server's scoring, not in the match.",
    );
  });

  it('says when no match has reported alt scores yet', async () => {
    mockAdmin.altScoring.mockResolvedValue({
      summary: { matchesWithData: 0, complete: 0, differentWinner: 0, share: { walk: 0, tank: 0, door: 0 }, mismatchedHalves: 0 },
      maps: [], matches: [],
    });
    await renderHr1();
    await waitFor(() => expect(screen.getByText(/No match has reported alt scores yet/)).toBeTruthy());
    expect(screen.getByText(/new scoring plugin/)).toBeTruthy();
    expect(screen.queryByTestId('alt-summary')).toBeNull();
  });

  it('shows loading, then the error state', async () => {
    let fail: (e: Error) => void = () => {};
    mockAdmin.altScoring.mockReturnValue(new Promise((_, reject) => { fail = reject; }));
    await renderHr1();
    expect(screen.getByText('Loading...')).toBeTruthy();
    fail(new Error('boom'));
    await waitFor(() => expect(screen.getByText('Could not load the alt scoring report.')).toBeTruthy());
  });

  it('is the alt tab on the Balance desk', () => {
    expect(parseAdminPath('/admin/balance/alt', { isAdmin: true })).toEqual({ desk: 'balance', section: 'alt', param: null });
  });
});

const half2 = (ordinal: number, h: number, survTeam: 'a' | 'b', walk: number, tankDmgPts: number | null, tankHealthPts: number | null, door: number): AltReportHalfHr2 => {
  const tank = (tankDmgPts ?? 0) + (tankHealthPts ?? 0);
  return {
    ordinal, half: h, map: 'l4d_vs_airport03_garage', survTeam, real: 300, recalculated: false, walk, tank, door, total: walk + tank + door,
    tankDmgPts, tankHealthPts, damageShare: tankDmgPts === null ? null : tankDmgPts / 100, mapLen: 25983, walkPool: 987.35,
    hr1Total: 777, tankPct: tankHealthPts ? 43 : null, tankBy: tankHealthPts ? 'surv' : null, survivorsIn: 3, mismatch: false, lengthDiffers: false,
    curve: null, tankOpen: null, tankClose: null,
  };
};

const hr2Report: AltReportHr2 = {
  rule: 'hr2',
  summary: {
    matchesWithData: 3, complete: 2, differentWinner: 1, rulesDiffer: 1, share: { walk: 0.6, tank: 0.15, door: 0.25 }, mismatchedHalves: 0, lengthDiffersHalves: 0,
    recalculated: { matchesWithData: 91, complete: 74, differentWinner: 20, rulesDiffer: 9, share: { walk: 0.7, tank: 0.1, door: 0.2 } },
  },
  maps: [
    { map: 'l4d_vs_airport03_garage', halves: 40, recalculatedHalves: 30, mapLen: 25983, walkPool: 987.354, avgWalk: 512.4, avgTotal: 801.6, makeRate: 0.345 },
    { map: 'l4d_vs_hospital01_apartment', halves: 2, recalculatedHalves: 0, mapLen: null, walkPool: null, avgWalk: 300, avgTotal: 300, makeRate: 0 },
  ],
  matches: [
    {
      id: 950, endedAt: '2026-12-03 02:00:00', campaign: 'dead_air', realA: 500, realB: 640, realWinner: 'b',
      altA: 1300, altB: 1100, altWinner: 'a', hr1A: 1000, hr1B: 1200, hr1Winner: 'b',
      recalculated: false, complete: true, differs: true, rulesDiffer: true, counted: true,
      halves: [half2(0, 1, 'a', 494, 100, 86, 131), { ...half2(0, 2, 'b', 247, 75, 0, 0), mapLen: null, walkPool: null }, half2(1, 1, 'a', 300, null, null, 0)],
    },
    {
      id: 949, endedAt: '2026-12-02 23:00:00', campaign: 'dead_air', realA: 10, realB: 0, realWinner: 'a',
      altA: 50, altB: 0, altWinner: 'a', hr1A: 60, hr1B: 0, hr1Winner: 'a',
      recalculated: true, complete: false, differs: null, rulesDiffer: null, counted: false,
      halves: [{ ...half2(0, 1, 'a', 0, null, null, 0), map: 'l4d_custom_nowhere', recalculated: null, walk: null, tank: null, door: null, total: null, mapLen: null, walkPool: null }],
    },
  ],
};

describe('AltScoring, rule hr2', () => {
  it('opens on hr2 with its summary, map table and both rules per match', async () => {
    mockAdmin.altScoringHr2.mockResolvedValue(hr2Report);
    const { container } = render(<AltScoring />);
    expect(screen.getByRole('button', { name: /^hr2/ }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByRole('button', { name: /^hr1/ }).getAttribute('aria-pressed')).toBe('false');
    await waitFor(() => expect(screen.getByTestId('alt-summary')).toBeTruthy());
    expect(mockAdmin.altScoring).not.toHaveBeenCalled();

    const summary = screen.getByTestId('alt-summary').textContent ?? '';
    expect(summary).toMatch(/Matches computed by the servers\s*3/);
    const recalc = screen.getByTestId('alt-summary-recalc').textContent ?? '';
    expect(recalc).toMatch(/Matches with data\s*91/);
    expect(recalc).toMatch(/Different winner from the real score\s*20 of 74/);
    expect(recalc).toMatch(/hr1 and hr2 pick different winners\s*9 of 74/);
    expect(screen.getByText(/These matches were played before the servers computed hr2/).textContent)
      .toMatch(/^Recalculated from the recorded match data: tank damage is the survivors' recorded damage out of 8,000; damage from other sources is not counted/);
    expect(summary).toMatch(/Different winner from the real score\s*1 of 2/);
    expect(summary).toMatch(/hr1 and hr2 pick different winners\s*1 of 2/);
    expect(summary).toMatch(/Walking 60%, tank 15%, saferoom 25%/);
    expect(screen.getByText(/38 points for every 1,000 units of map/).textContent).toMatch(/100 pay for the damage done to the tank and 200 for team health/);
    expect(screen.getByText(/38 points for every 1,000 units of map/).textContent).toMatch(/No part is scaled per map/);

    const maps = screen.getByTestId('alt-maps');
    expect(maps.querySelector('thead')!.textContent).toBe('MapHalvesRecalculatedLengthWalk poolAvg walkingAvg half totalMade saferoom');
    expect(maps.textContent).not.toMatch(/multiplier/i);
    const [garage, apartment] = maps.querySelectorAll('tbody > tr');
    expect([...garage.querySelectorAll('td')].slice(1).map((td) => td.textContent)).toEqual(['40', '30', '25983', '987', '512', '802', '35%']);
    expect([...apartment.querySelectorAll('td')].slice(1).map((td) => td.textContent)).toEqual(['2', '0', '-', '-', '300', '300', '0%']);

    const rows = container.querySelectorAll('[data-testid="alt-matches"] tbody > tr');
    expect(rows).toHaveLength(2);
    expect([...rows[0].querySelectorAll('td')].slice(3).map((td) => td.textContent)).toEqual(['500 - 640', '1300 - 1100', 'different', '1000 - 1200', 'different']);
    expect([...rows[1].querySelectorAll('td')].slice(5).map((td) => td.textContent)).toEqual(['incomplete (recalculated)', '60 - 0', '-']);
    expect(rows[0].textContent).not.toMatch(/recalculated/);

    fireEvent.click(rows[0]);
    const halves = screen.getByTestId('alt-halves-950');
    expect(halves.querySelector('thead')!.textContent).toMatch(/LengthWalk poolWalkingTankTank splitSaferoomTotalhr1 total/);
    const [paid, wipe, old] = halves.querySelectorAll('tbody > tr');
    expect([...paid.querySelectorAll('td')].slice(4, 12).map((td) => td.textContent)).toEqual(['25983', '987', '494', '186', '100 damage + 86 health', '131', '811', '777']);
    expect(paid.textContent).toMatch(/43%/);
    // A wipe with the tank up: the damage alone, and a half sent without its length.
    expect([...wipe.querySelectorAll('td')].slice(4, 9).map((td) => td.textContent)).toEqual(['-', '-', '247', '75', '75 damage + 0 health']);
    // A half with no tank split sent.
    expect(old.querySelectorAll('td')[8].textContent).toBe('-');
    expect(screen.getAllByTestId('alt-curve-none')).toHaveLength(2);
    expect(screen.queryByTestId('alt-recalc-950')).toBeNull();
    fireEvent.click(rows[0]);

    // A recalculated match says so above its halves; a half with no known map length shows dashes.
    fireEvent.click(rows[1]);
    expect(screen.getByTestId('alt-recalc-949').textContent).toMatch(/^Recalculated from the recorded match data/);
    const unknown = screen.getByTestId('alt-halves-949').querySelector('tbody > tr')!;
    expect([...unknown.querySelectorAll('td')].slice(4, 11).map((td) => td.textContent)).toEqual(['-', '-', '-', '-', '-', '-', '- map length unknown']);
  });

  it('words the mismatch line for hr2', async () => {
    mockAdmin.altScoringHr2.mockResolvedValue({ ...hr2Report, summary: { ...hr2Report.summary, mismatchedHalves: 2 } });
    render(<AltScoring />);
    await waitFor(() => expect(screen.getByTestId('alt-mismatch')).toBeTruthy());
    expect(screen.getByTestId('alt-mismatch').textContent).toBe(
      "2 halves have a stored score that does not match their own breakdown or map length. That points at a bug in the game server's scoring, not in the match.",
    );
  });

  it('with no hr2 data yet, says so and points at hr1, which one click shows', async () => {
    mockAdmin.altScoringHr2.mockResolvedValue(EMPTY_HR2);
    mockAdmin.altScoring.mockResolvedValue(report);
    render(<AltScoring />);
    await waitFor(() => expect(screen.getByTestId('alt-hr2-empty')).toBeTruthy());
    expect(screen.getByTestId('alt-hr2-empty').textContent).toMatch(/No match has reported hr2 scores yet/);
    expect(screen.getByTestId('alt-hr2-empty').textContent).toMatch(/The scores from before are under hr1/);
    expect(screen.queryByTestId('alt-summary')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Show hr1' }));
    await waitFor(() => expect(screen.getByTestId('alt-summary').textContent).toMatch(/Different winner\s*1 of 1/));
    expect(screen.getByRole('button', { name: /^hr1/ }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.queryByTestId('alt-hr2-empty')).toBeNull();
  });

  it('switches between the rules with the chips, loading each afresh', async () => {
    mockAdmin.altScoringHr2.mockResolvedValue(hr2Report);
    mockAdmin.altScoring.mockResolvedValue(report);
    render(<AltScoring />);
    await waitFor(() => expect(screen.getByTestId('alt-summary').textContent).toMatch(/hr1 and hr2 pick different winners/));
    fireEvent.click(screen.getByRole('button', { name: /^hr1/ }));
    await waitFor(() => expect(screen.getByTestId('alt-summary').textContent).not.toMatch(/hr1 and hr2/));
    expect(screen.getByTestId('alt-maps').textContent).toMatch(/Suggested walk multiplier/);
    fireEvent.click(screen.getByRole('button', { name: /^hr2/ }));
    await waitFor(() => expect(screen.getByTestId('alt-maps').textContent).toMatch(/Walk pool/));
    expect(mockAdmin.altScoringHr2).toHaveBeenCalledTimes(2);
    expect(mockAdmin.altScoring).toHaveBeenCalledTimes(1);
  });

  it('shows the error state for hr2', async () => {
    mockAdmin.altScoringHr2.mockRejectedValue(new Error('boom'));
    render(<AltScoring />);
    await waitFor(() => expect(screen.getByText('Could not load the alt scoring report.')).toBeTruthy());
  });
});

describe('AltScoring, hr2 length check', () => {
  it('marks a half whose sent length is off the table, with a count above', async () => {
    const m = hr2Report.matches[0];
    mockAdmin.altScoringHr2.mockResolvedValue({
      ...hr2Report,
      summary: { ...hr2Report.summary, lengthDiffersHalves: 1 },
      matches: [{ ...m, halves: [{ ...m.halves[0], lengthDiffers: true }, ...m.halves.slice(1)] }],
    });
    const { container } = render(<AltScoring />);
    await waitFor(() => expect(screen.getByTestId('alt-lendiff')).toBeTruthy());
    expect(screen.getByTestId('alt-lendiff').textContent).toMatch(/^1 half was played on a map whose length has changed from the site's table \(more than 3%\)\. That usually means a stripper change\. Refresh the table in src\/altMapLengths\.ts/);
    fireEvent.click(container.querySelector('[data-testid="alt-matches"] tbody > tr')!);
    const rows = screen.getByTestId('alt-halves-950').querySelectorAll('tbody > tr');
    expect(rows[0].textContent).toMatch(/length changed/);
    expect(rows[1].textContent).not.toMatch(/length changed/);
  });

  it('says nothing when every length matches', async () => {
    mockAdmin.altScoringHr2.mockResolvedValue(hr2Report);
    render(<AltScoring />);
    await waitFor(() => expect(screen.getByTestId('alt-summary')).toBeTruthy());
    expect(screen.queryByTestId('alt-lendiff')).toBeNull();
  });
});

describe('AltScoring, health-run scoring real mode', () => {
  it('a health-run match: Score is its total, Other scoring the stock score, with a marker and a stock column', async () => {
    const hrMatch = {
      ...hr2Report.matches[0], id: 960, realA: 1300, realB: 1100, realWinner: 'a', differs: true,
      scoringRule: 'hr2', scoringSeen: 'hr2', healthRun: true, otherA: 600, otherB: 640, otherWinner: 'b',
      halves: [{ ...half2(0, 1, 'a', 494, 100, 86, 131), stock: 560 }, { ...half2(0, 2, 'b', 247, 75, 0, 0), stock: null }],
    };
    mockAdmin.altScoringHr2.mockResolvedValue({
      ...hr2Report,
      summary: { ...hr2Report.summary, healthRun: { matches: 1, complete: 1, differentWinner: 1 } },
      matches: [hrMatch, { ...hr2Report.matches[0], scoringRule: 'std', scoringSeen: 'hr2' }],
    });
    render(<AltScoring />);
    await waitFor(() => expect(screen.getByTestId('alt-matches')).toBeTruthy());
    const head = [...screen.getByTestId('alt-matches').querySelectorAll('thead th')].map((th) => th.textContent);
    expect(head.slice(3, 5)).toEqual(['Score (A - B)', 'Other scoring (A - B)']);
    const rows = screen.getByTestId('alt-matches').querySelectorAll('tbody > tr');
    const cells = [...rows[0].querySelectorAll('td')].map((td) => td.textContent);
    expect(cells[0]).toBe('#960 HR');
    expect(cells.slice(3, 5)).toEqual(['1300 - 1100', '600 - 640']);
    expect(cells[5]).toMatch(/^different/);
    // A stock match keeps hr2 as its other scoring; a report that disagrees with the rule is marked.
    const std = [...rows[1].querySelectorAll('td')].map((td) => td.textContent);
    expect(std[0]).toBe('#950 rule?');
    expect(std[4]).toBe('1300 - 1100');
    expect(screen.getByTestId('alt-summary-hr').textContent).toMatch(/Stock score puts the other team ahead\s*1 of 1/);
    fireEvent.click(rows[0]);
    const halves = screen.getByTestId('alt-halves-960');
    expect([...halves.querySelectorAll('thead th')].map((th) => th.textContent)).toContain('Stock');
    expect([...halves.querySelectorAll('tbody tr')].map((r) => [...r.querySelectorAll('td')].at(-3)!.textContent)).toEqual(['560', '-']);
  });

  it('the setting: three positions, shows the current one, warns, and confirms before All PUGs', async () => {
    mockAdmin.altScoringHr2.mockResolvedValue(EMPTY_HR2);
    mockAdmin.setHealthRunMode.mockResolvedValue({ mode: 'all_pugs' });
    const confirm = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true);
    const was = window.confirm;
    window.confirm = confirm;
    render(<AltScoring />);
    const on = await screen.findByRole('button', { name: 'All PUGs' });
    expect(screen.getByRole('button', { name: 'Off' }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByRole('button', { name: 'Selected matches (staff pick)' }).getAttribute('aria-pressed')).toBe('false');
    expect(screen.getByTestId('hr-real-mode').textContent).toMatch(/Warning: in a health-run match the health-run total is the real score/);
    fireEvent.click(on);
    expect(mockAdmin.setHealthRunMode).not.toHaveBeenCalled();
    fireEvent.click(on);
    await waitFor(() => expect(screen.getByTestId('hr-real-on')).toBeTruthy());
    expect(mockAdmin.setHealthRunMode).toHaveBeenCalledWith('all_pugs');
    expect(on.getAttribute('aria-pressed')).toBe('true');
    expect(document.body.textContent).not.toMatch(/\u2014/);
    window.confirm = was;
  });

  it('the setting: loads again on a hub refresh, so a change made elsewhere shows', async () => {
    const sockets: { onmessage: ((m: { data: string }) => void) | null }[] = [];
    vi.stubGlobal('WebSocket', class { onmessage = null; onclose = null; constructor() { sockets.push(this); } close() {} });
    try {
      mockAdmin.altScoringHr2.mockResolvedValue(EMPTY_HR2);
      mockAdmin.healthRunMode.mockResolvedValueOnce({ mode: 'off' }).mockResolvedValue({ mode: 'all_pugs' });
      render(<AltScoring />);
      await waitFor(() => expect(screen.getByRole('button', { name: 'Off' }).getAttribute('aria-pressed')).toBe('true'));
      for (const s of sockets) s.onmessage?.({ data: JSON.stringify({ event: 'refresh' }) });
      await waitFor(() => expect(screen.getByRole('button', { name: 'All PUGs' }).getAttribute('aria-pressed')).toBe('true'));
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('the setting: Selected needs no confirm and says staff pick on the Live board', async () => {
    mockAdmin.altScoringHr2.mockResolvedValue(EMPTY_HR2);
    mockAdmin.setHealthRunMode.mockResolvedValue({ mode: 'selected' });
    const confirm = vi.fn();
    const was = window.confirm;
    window.confirm = confirm;
    render(<AltScoring />);
    fireEvent.click(await screen.findByRole('button', { name: 'Selected matches (staff pick)' }));
    await waitFor(() => expect(screen.getByTestId('hr-real-selected')).toBeTruthy());
    expect(confirm).not.toHaveBeenCalled();
    expect(mockAdmin.setHealthRunMode).toHaveBeenCalledWith('selected');
    expect(screen.getByTestId('hr-real-mode').textContent).toMatch(/Live board/);
    window.confirm = was;
  });
});

describe('AltScoring, hr2 rule numbers and hold finales (pug-match 0.3.54)', () => {
  it('flags mixed, non-default and unreadable rule numbers, and shows the holdout in the length', async () => {
    const m = hr2Report.matches[0];
    mockAdmin.altScoringHr2.mockResolvedValue({
      ...hr2Report,
      summary: { ...hr2Report.summary, cfgMixedMatches: 1, cfgOffSiteMatches: 1, cfgBadHalves: 1, holdBadHalves: 1 },
      maps: [{ ...hr2Report.maps[0], map: 'l4d2_diescraper4_top_361', mapLen: 8619, holdUnits: 6579, walkPool: 577.5 }],
      matches: [{
        ...m, cfgMixed: true, cfgOffSite: true,
        halves: [
          { ...m.halves[0], mapLen: 15198, holdUnits: 6579, cfg: '40,1100,700,150,250,400,0.5,0.5,50,250,75', cfgOffSite: true },
          { ...m.halves[1], cfgBad: true, cfg: null, holdBad: true },
          { ...m.halves[2], cfg: '38,1100,700,100,200,500,0.25,0.25,50,250,75', cfgOffSite: false },
        ],
      }],
    });
    const { container } = render(<AltScoring />);
    await waitFor(() => expect(screen.getByTestId('alt-cfg-summary')).toBeTruthy());
    expect(screen.getByTestId('alt-cfg-summary').textContent).toMatch(/1 match\(es\) scored with numbers other than the site's rules, 1 finished match\(es\) whose halves used different numbers, and 1 half\(s\) with numbers the site could not read/);
    expect(screen.getByTestId('alt-cfgmixed-950')).toBeTruthy();
    expect(screen.getByTestId('alt-cfgoffsite-950')).toBeTruthy();
    expect(screen.getByTestId('alt-hold-summary').textContent).toMatch(/^1 half\(s\) sent a holdout length the site could not use/);
    expect(screen.getByTestId('alt-maps').querySelector('tbody > tr')!.querySelectorAll('td')[3].textContent).toBe('8619+ 6579 holdout');
    fireEvent.click(container.querySelector('[data-testid="alt-matches"] tbody > tr')!);
    const [first, second, third] = screen.getByTestId('alt-halves-950').querySelectorAll('tbody > tr');
    expect(first.querySelectorAll('td')[4].textContent).toBe('15198incl. 6579 holdout');
    expect(first.textContent).toContain('own settings');
    expect(second.textContent).toContain('bad settings');
    expect(second.textContent).toContain('bad holdout');
    // The site's own set is not marked.
    expect(third.textContent).not.toContain('own settings');
  });

  it('an older site (none of the new fields) shows no settings flags', async () => {
    mockAdmin.altScoringHr2.mockResolvedValue(hr2Report);
    render(<AltScoring />);
    await waitFor(() => expect(screen.getByTestId('alt-summary')).toBeTruthy());
    expect(screen.queryByTestId('alt-cfg-summary')).toBeNull();
    expect(screen.queryByTestId('alt-cfgmixed-950')).toBeNull();
  });
});
