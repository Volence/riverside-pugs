import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/preact';
import type { ScoringRecentMatch } from '../api';

// The recent matches section is the page's only fetch; the rest is static.
const { mockApi } = vi.hoisted(() => ({ mockApi: { scoringRecent: vi.fn() } }));
vi.mock('../api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api')>();
  return { ...actual, api: { ...actual.api, ...mockApi } };
});
const { Scoring, STOCK_MAP_LENGTHS, walkingPoints } = await import('./Scoring');
const { ALT_MAP_LENGTHS } = await import('../../../src/altMapLengthTable');
const { fallbackTitleForPath, resetScoringRealModeForTests, staticTitleForPath } = await import('../pageTitle');

afterEach(() => {
  cleanup();
  mockApi.scoringRecent.mockReset();
});
beforeEach(() => { mockApi.scoringRecent.mockResolvedValue({ matches: [] }); });

const FEEDBACK_URL = 'https://discord.com/channels/1539966341543633117/1575421039339507863';

describe('Scoring (health-run scoring explainer)', () => {
  it('renders with the title and says near the top and at the end that it is only a test', () => {
    const { container } = render(<Scoring />);
    expect(container.querySelector('h2')!.textContent).toBe('Health-run scoring (in testing)');
    const notice = container.querySelector('.balance-banner')!;
    expect(notice.textContent).toContain('The real score has not changed.');
    expect(notice.textContent).toMatch(/Wins, losses and ranks still come from the real score/);
    const end = container.querySelector('#test')!;
    expect(end.textContent).toContain('This is a test');
    expect(end.textContent).toMatch(/Wins, losses and ranks still come from the real score/);
  });

  it('lists the 16 stock maps with walking points from 38 per 1,000 units', () => {
    const { container } = render(<Scoring />);
    const rows = [...container.querySelectorAll('#maps tbody tr')];
    expect(rows).toHaveLength(16);
    const cells = (label: string) => {
      const row = rows.find((r) => r.querySelector('td')!.textContent!.startsWith(label))!;
      return [...row.querySelectorAll('td')].map((td) => td.textContent);
    };
    expect(cells('Dead Air 1')).toEqual(['Dead Air 1The Greenhouse', '10,362', '394']);
    expect(cells('Dead Air 3')).toEqual(['Dead Air 3The Construction Site', '25,983', '987']);
    expect(rows[15].querySelector('td')!.textContent).toBe('Blood Harvest 4The Train Station');
    expect(STOCK_MAP_LENGTHS.map((c) => c.campaign)).toEqual(['dead_air', 'death_toll', 'no_mercy', 'blood_harvest']);
    expect(walkingPoints(25983)).toBe(987);
    expect(container.querySelector('#maps')!.textContent).toContain('capped at 1,100 walking points');
  });

  it('shows every stock map at its built-in length (the table the server recalculates with) when the servers report none', () => {
    const { container } = render(<Scoring />);
    const shown = [...container.querySelectorAll('#maps tbody tr')].map((r) => [...r.querySelectorAll('td')].slice(1).map((td) => td.textContent));
    // Walking points by hand, from the live servers' lengths on 2026-12-02.
    expect(shown.map(([, pts]) => Number(pts))).toEqual([
      394, 829, 987, 906, // Dead Air
      613, 574, 744, 912, // Death Toll
      538, 773, 690, 832, // No Mercy
      536, 782, 677, 624, // Blood Harvest
    ]);
    const all = STOCK_MAP_LENGTHS.flatMap((c) => c.maps);
    for (const [i, [map, length]] of all.entries()) {
      expect(length).toBe(ALT_MAP_LENGTHS[map]);
      expect(shown[i]).toEqual([Math.round(length).toLocaleString('en-US'), String(Math.round(38 * length / 1000))]);
    }
  });

  it('keeps the worked examples right', () => {
    const { container } = render(<Scoring />);
    const points = container.querySelector('#points')!.textContent!;
    expect(points).toContain('On a map with 987 walking points');
    expect(points).toContain('the team earns 494');
    expect(points).toContain('At half health, 247');
    expect(points).toContain('at 40% team health when it dies that is 80');
    // One picture per part, each with its takeaway.
    for (const id of ['walk-visual', 'tank-visual', 'saferoom-visual']) expect(container.querySelector(`#points [data-testid="${id}"]`)).toBeTruthy();
    expect(points).toContain('Same ground, fewer points once you are hurt.');
    expect(points).toContain('Everyone who gets in banks their own share, at their own health.');
    expect(points).toContain('bank 150');
    expect(points).toContain('That ground is paid once the tank is gone, at the health you have then.');
    const health = container.querySelector('#health')!.textContent!;
    expect(health).toContain('Team health is the four survivors averaged.');
    expect(health).toContain('Temp health is worth a quarter of green health, point for point.');
    expect(health).toContain('Unused revives count the same way: a quarter.');
    expect(health).not.toMatch(/counts? (for )?a quarter/);
    expect([...container.querySelectorAll('#maps th')].map((th) => th.textContent)).toEqual(['Map', 'Length', 'Points']);
    const half = container.querySelector('#example')!.textContent!;
    expect(half).toContain('Total: 355 + 190 + 237 + 131 = 913');
    expect(half).toContain('100 + 90 = 190');
  });

  it('puts the two visuals right after Why, before the rules in words, and the index follows', () => {
    const { container } = render(<Scoring />);
    const ids = [...container.querySelectorAll('section.panel')].map((p) => p.id);
    expect(ids.slice(0, 4)).toEqual(['why', 'health', 'example', 'points']);
    expect(container.querySelector('#health [data-testid="health-builder"]')).toBeTruthy();
    expect(container.querySelector('#example [data-testid="half-playback"]')).toBeTruthy();
    const toc = [...container.querySelectorAll('.doc__toc a')].map((a) => [a.getAttribute('href'), a.textContent]);
    expect(toc.slice(0, 4)).toEqual([['#why', 'Why'], ['#health', 'Your health'], ['#example', 'A half, played out'], ['#points', 'Three ways to earn points']]);
    for (const [href] of toc) expect(container.querySelector(href!)).toBeTruthy();
  });

  it('shows the in-game commands and links the Discord feedback thread', () => {
    const { container } = render(<Scoring />);
    const cmds = container.querySelector('#in-game')!.textContent!;
    for (const c of ['!newhealth', '!healthalt', '!scoresalt', '!scoresalt full']) expect(cmds).toContain(c);
    expect(container.querySelector(`#test a[href="${FEEDBACK_URL}"]`)).toBeTruthy();
  });

  it('keeps to plain words: no em dashes or jargon', () => {
    const { container } = render(<Scoring />);
    const text = container.textContent!;
    expect(text).not.toContain('—');
    expect(text).not.toMatch(/\bhr[12]\b|shadow|raw component|window/i);
  });
});

describe('Scoring: recent matches under this scoring', () => {
  const row = (id: number, o: Partial<ScoringRecentMatch> = {}): ScoringRecentMatch => ({
    id, endedAt: '2026-11-20 12:00:00', campaign: 'dead_air', realA: 1650, realB: 1420, testA: 2306, testB: 2335, otherAhead: true, ...o,
  });

  it('sits after See it in game and before This is a test, with a row per match linking to its page', async () => {
    mockApi.scoringRecent.mockResolvedValue({ matches: [row(902), row(901, { campaign: 'no_mercy', otherAhead: false, testA: 900, testB: 800, realA: 500, realB: 400 })] });
    const { container } = render(<Scoring />);
    const ids = [...container.querySelectorAll('section.panel')].map((p) => p.id);
    expect(ids.indexOf('recent')).toBe(ids.indexOf('in-game') + 1);
    expect(ids.indexOf('test')).toBe(ids.indexOf('recent') + 1);
    expect(container.querySelector('#recent h3')!.textContent).toBe('Recent matches under this scoring');
    await waitFor(() => expect(screen.getByTestId('scoring-recent')).toBeTruthy());
    const rows = screen.getByTestId('scoring-recent').querySelectorAll('tbody > tr');
    expect(rows).toHaveLength(2);
    expect(rows[0].querySelector('a')!.getAttribute('href')).toBe('/match/902');
    expect(rows[1].querySelector('a')!.getAttribute('href')).toBe('/match/901');
    expect([...rows[0].querySelectorAll('td')].slice(1).map((td) => td.textContent)).toEqual(['1,650 - 1,420', '2,306 - 2,335 *']);
    expect([...rows[1].querySelectorAll('td')].slice(1).map((td) => td.textContent)).toEqual(['500 - 400', '900 - 800']);
    expect(container.querySelector('#recent')!.textContent).toContain('* The test scoring had the other team ahead.');
    expect(container.querySelector('#recent')!.textContent).not.toMatch(/hr1|hr2|shadow|\u2014/i);
  });

  it('has no footnote when no row has the other team ahead', async () => {
    mockApi.scoringRecent.mockResolvedValue({ matches: [row(1, { otherAhead: false })] });
    const { container } = render(<Scoring />);
    await waitFor(() => expect(screen.getByTestId('scoring-recent')).toBeTruthy());
    expect(container.querySelector('#recent')!.textContent).not.toContain('*');
  });

  it('says No matches yet when the list is empty', async () => {
    mockApi.scoringRecent.mockResolvedValue({ matches: [] });
    const { container } = render(<Scoring />);
    await waitFor(() => expect(container.querySelector('#recent')!.textContent).toContain('No matches yet.'));
  });

  const pointsOf = (container: Element, label: string) => {
    const row = [...container.querySelectorAll('#maps tbody tr')].find((r) => r.querySelector('td')!.textContent!.startsWith(label))!;
    return [...row.querySelectorAll('td')].slice(1).map((td) => td.textContent);
  };

  it('shows the servers\' latest reported length for a map in place of the built-in one, and only that map', async () => {
    // Dead Air 4 made longer by a stripper blocker.
    mockApi.scoringRecent.mockResolvedValue({ matches: [], lengths: { l4d_vs_airport04_terminal: 25000 } });
    const { container } = render(<Scoring />);
    expect(pointsOf(container, 'Dead Air 4')).toEqual(['23,851', '906']);
    await waitFor(() => expect(pointsOf(container, 'Dead Air 4')).toEqual(['25,000', '950']));
    expect(pointsOf(container, 'Dead Air 3')).toEqual(['25,983', '987']);
    // The worked examples are an illustration and do not move.
    expect(container.querySelector('#example')!.textContent).toContain('A map with 987 walking points.');
  });

  it('keeps the built-in lengths with no lengths field, or when the load fails', async () => {
    mockApi.scoringRecent.mockResolvedValue({ matches: [] });
    const a = render(<Scoring />);
    await waitFor(() => expect(a.container.querySelector('#recent')!.textContent).toContain('No matches yet.'));
    expect(pointsOf(a.container, 'Dead Air 4')).toEqual(['23,851', '906']);
    a.unmount();
    mockApi.scoringRecent.mockRejectedValue(new Error('boom'));
    const b = render(<Scoring />);
    await waitFor(() => expect(b.container.querySelector('#recent')!.textContent).toContain('Could not load'));
    expect(pointsOf(b.container, 'No Mercy 1')).toEqual(['14,148', '538']);
  });

  it('a failed load shows only in that section; the rest of the page still renders', async () => {
    mockApi.scoringRecent.mockRejectedValue(new Error('boom'));
    const { container } = render(<Scoring />);
    await waitFor(() => expect(container.querySelector('#recent')!.textContent).toContain('Could not load recent matches.'));
    expect(container.querySelector('#maps tbody tr')).toBeTruthy();
    expect(container.querySelector('#test')!.textContent).toContain('This is a test');
  });
});

describe('Scoring when health-run scoring is the real scoring', () => {
  it('says this is how PUG matches are scored, describes the previous scoring, and labels the list both ways', async () => {
    mockApi.scoringRecent.mockResolvedValue({
      mode: 'all_pugs',
      matches: [
        { id: 990, endedAt: '2026-12-05 12:00:00', campaign: 'dead_air', realA: 2306, realB: 1975, testA: 2306, testB: 1975, otherAhead: true, scoring: 'hr2', otherA: 600, otherB: 640 },
        { id: 980, endedAt: '2026-12-01 12:00:00', campaign: 'no_mercy', realA: 500, realB: 400, testA: 900, testB: 800, otherAhead: false, scoring: 'std', otherA: 900, otherB: 800 },
      ],
    });
    const { container } = render(<Scoring />);
    await waitFor(() => expect(screen.getByTestId('scoring-real')).toBeTruthy());
    expect(container.querySelector('h2')!.textContent).toBe('Health-run scoring');
    expect(screen.getByTestId('scoring-real').textContent).toContain('This is how PUG matches are scored.');
    expect(container.querySelector('#test')).toBeNull();
    expect(container.querySelector('#previous')!.textContent).toContain('The previous scoring');
    expect(container.querySelector('#why')!.textContent).toContain('Under the previous scoring');
    const table = screen.getByTestId('scoring-recent');
    expect([...table.querySelectorAll('th')].map((th) => th.textContent)).toEqual(['Match', 'Score', 'Other scoring']);
    const rows = table.querySelectorAll('tbody > tr');
    expect([...rows[0].querySelectorAll('td')].slice(1).map((td) => td.textContent)).toEqual(['2,306 - 1,975', '600 - 640 *']);
    expect([...rows[1].querySelectorAll('td')].slice(1).map((td) => td.textContent)).toEqual(['500 - 400', '900 - 800']);
    expect(screen.getAllByTestId('scoring-recent-hr')).toHaveLength(1);
    const text = container.textContent!;
    expect(text).not.toContain('\u2014');
    expect(text).not.toMatch(/\bhr[12]\b|shadow|\bstd\b|in testing|rightful/i);
  });

  it('off: today\'s text and table even with the new fields present', async () => {
    mockApi.scoringRecent.mockResolvedValue({
      mode: 'off',
      matches: [{ id: 902, endedAt: '2026-11-20 12:00:00', campaign: 'dead_air', realA: 1650, realB: 1420, testA: 2306, testB: 2335, otherAhead: true, scoring: 'std', otherA: 2306, otherB: 2335 }],
    });
    const { container } = render(<Scoring />);
    await waitFor(() => expect(screen.getByTestId('scoring-recent')).toBeTruthy());
    expect(container.querySelector('h2')!.textContent).toBe('Health-run scoring (in testing)');
    expect([...screen.getByTestId('scoring-recent').querySelectorAll('th')].map((th) => th.textContent)).toEqual(['Match', 'Real score', 'Test score']);
    expect(container.querySelector('#test')).toBeTruthy();
  });
});

describe('Scoring: the hold finale picture', () => {
  it('shows Swamp Fever 4 with the short finale at the built-in numbers: 512 + 250 + 300 + 500 = 1,562', () => {
    const { container } = render(<Scoring />);
    const ids = [...container.querySelectorAll('section.panel')].map((p) => p.id);
    expect(ids.indexOf('finale')).toBe(ids.indexOf('points') + 1);
    expect(screen.getByTestId('hold-sum').textContent).toBe('512 + 250 + 300 + 500 = 1,562 at full health');
    const parts = screen.getAllByTestId('hold-part').map((e) => e.textContent);
    expect(parts[0]).toContain('Walk to the button512');
    expect(parts[1]).toContain('Hold off the hordeup to 250');
    expect(parts[1]).toContain('Paid by time held, at your health. All of it after 75 seconds, or as soon as the tank comes. You can hold anywhere.');
    expect(parts[2]).toContain('Tank300');
    expect(parts[3]).toContain('Each survivor who gets on banks up to 125, at their own health. Anyone left behind banks 0.');
    expect(screen.getByTestId('scoring-holdout').textContent).toContain('each horde adds up to 250 walking points');
  });
});

describe('Scoring: the tab title follows the site setting', () => {
  beforeEach(() => resetScoringRealModeForTests());
  afterEach(() => resetScoringRealModeForTests());

  it('says in testing while it is off and drops it once it is all_pugs', async () => {
    expect(staticTitleForPath('/scoring')).toBeNull();
    expect(fallbackTitleForPath('/scoring')).toBe('Health-run Scoring (in testing) | Riverside');
    mockApi.scoringRecent.mockResolvedValue({ matches: [], mode: 'off' });
    const a = render(<Scoring />);
    await waitFor(() => expect(staticTitleForPath('/scoring')).toBe('Health-run Scoring (in testing) | Riverside'));
    a.unmount();
    mockApi.scoringRecent.mockResolvedValue({ matches: [], mode: 'all_pugs' });
    render(<Scoring />);
    await waitFor(() => expect(staticTitleForPath('/scoring')).toBe('Health-run Scoring | Riverside'));
    expect(fallbackTitleForPath('/scoring')).toBe('Health-run Scoring | Riverside');
  });

  it('selected keeps "in testing" and the banner says staff pick some matches for real', async () => {
    mockApi.scoringRecent.mockResolvedValue({ matches: [], mode: 'selected' });
    const { container } = render(<Scoring />);
    await waitFor(() => expect(screen.getByTestId('scoring-selected')).toBeTruthy());
    await waitFor(() => expect(staticTitleForPath('/scoring')).toBe('Health-run Scoring (in testing) | Riverside'));
    expect(container.querySelector('h2')!.textContent).toBe('Health-run scoring (in testing)');
    expect(screen.getByTestId('scoring-selected').textContent).toMatch(/Some matches, picked by staff, are scored this way for real/);
    expect(container.querySelector('[data-testid="scoring-real"]')).toBeNull();
    expect(container.textContent).not.toMatch(/\u2014/);
  });

  it('leaves the title to the server when the load fails', async () => {
    mockApi.scoringRecent.mockRejectedValue(new Error('boom'));
    const { container } = render(<Scoring />);
    await waitFor(() => expect(container.querySelector('#recent')!.textContent).toContain('Could not load'));
    expect(staticTitleForPath('/scoring')).toBeNull();
  });
});

describe('Scoring: rule numbers and hold finales from the site (pug-match 0.3.54)', () => {
  const SITE = {
    walkRate: 40, walkCap: 1200, walkFallback: 700, tankDmgPool: 150, tankHealthPool: 250, doorPool: 400,
    pills: 0.5, revives: 0.5, pillStore: 50, holdPoints: 300, holdSecs: 90,
  };

  it('uses the site\'s rule set for the text, the examples and the map table', async () => {
    mockApi.scoringRecent.mockResolvedValue({ matches: [], rules: SITE });
    const { container } = render(<Scoring />);
    await waitFor(() => expect(container.querySelector('#points')!.textContent).toContain('Every 1,000 units of map is worth 40 points'));
    const points = container.querySelector('#points')!.textContent!;
    expect(points).toContain('Tank. 400 points: 150 for the damage you do to it, and 250 for your team\'s health when it dies.');
    expect(points).toContain('Tank damage: kill it for all 150, or wipe while it still has a quarter of its health for 113.');
    expect(points).toContain('Tank health: at 40% team health when it dies that is 100.');
    expect(points).toContain('Saferoom. 400 points. Each survivor inside banks up to 100, by their own health.');
    expect(points).toContain('bank 120');
    // The pictures draw with the site's numbers too.
    expect(screen.getByTestId('saferoom-sum').textContent).toBe('88 + 56 + 32 + 0 = 176 of 400');
    expect(screen.getByTestId('tank-untouched').textContent).toContain('0 of 400');
    expect([...screen.getByTestId('walk-marks').querySelectorAll('.pv-walk__val')].pop()!.textContent).toBe('566 of 1,039');
    const finale = container.querySelector('#finale')!.textContent!;
    expect(finale).toContain('each horde adds up to 300 walking points');
    expect(finale).toContain('after 90 seconds');
    expect(finale).toContain('walking never goes above 1,200');
    // Swamp Fever 4: 13,480 units at 40 per 1,000 is 539, the horde 300, tank 400, rescue 400.
    expect(screen.getByTestId('hold-sum').textContent).toBe('539 + 300 + 400 + 400 = 1,639 at full health');
    expect(finale).toContain('All of it after 90 seconds');
    const health = container.querySelector('#health')!.textContent!;
    expect(health).toContain('Temp health is worth half of green health, point for point.');
    expect(health).toContain('Unused revives count the same way: half.');
    expect(screen.getByTestId('hb-split').textContent).toContain('Temp health is worth half of green health');
    expect(container.querySelector('#example')!.textContent).toContain('150 + 113 = 263');
    expect(screen.getByTestId('meter-tank').textContent).toContain('150 for damage, 250 x team health when it dies.');
    expect(screen.getByTestId('meter-door').textContent).toContain('100 x health for each survivor who gets in.');
    expect(container.querySelector('#maps')!.textContent).toContain('use the same 40 points per 1,000 units, capped at 1,200 walking points');
    expect(container.querySelector('#maps')!.textContent).toContain('The table shows each map\'s own length. A finale where you hold out adds up to 300 walking points per horde on top of that, paid at your health like other walking, still within the cap.');
    // Dead Air 3 at 40 per 1,000: 1,039.
    const da3 = [...container.querySelectorAll('#maps tbody tr')].find((r) => r.querySelector('td')!.textContent!.startsWith('Dead Air 3'))!;
    expect(da3.querySelectorAll('td')[2].textContent).toBe('1,039');
  });

  it('the defaults text is today\'s when the site sends the defaults', async () => {
    mockApi.scoringRecent.mockResolvedValue({ matches: [], rules: { ...SITE, walkRate: 38, walkCap: 1100, tankDmgPool: 100, tankHealthPool: 200, doorPool: 500, pills: 0.25, revives: 0.25, holdPoints: 250, holdSecs: 75 } });
    const { container } = render(<Scoring />);
    await waitFor(() => expect(container.querySelector('#recent')!.textContent).toContain('No matches yet.'));
    const points = container.querySelector('#points')!.textContent!;
    expect(points).toContain('Tank. 300 points: 100 for the damage you do to it, and 200 for your team\'s health when it dies.');
    expect(container.querySelector('#finale')!.textContent).toContain('each horde adds up to 250 walking points');
    expect(container.querySelector('#health')!.textContent).toContain('Temp health is worth a quarter of green health, point for point.');
    expect(screen.getByTestId('saferoom-sum').textContent).toBe('110 + 70 + 40 + 0 = 220 of 500');
  });

  it('a revive weight unlike the temp weight is said on its own line', async () => {
    mockApi.scoringRecent.mockResolvedValue({ matches: [], rules: { ...SITE, pills: 0.25, revives: 0.5 } });
    const { container } = render(<Scoring />);
    await waitFor(() => expect(container.querySelector('#health')!.textContent).toContain('Unused revives are worth half of green health, point for point.'));
    expect(container.querySelector('#health')!.textContent).toContain('Temp health is worth a quarter of green health, point for point.');
  });

  it('says where a recent match\'s walking includes a holdout', async () => {
    mockApi.scoringRecent.mockResolvedValue({ matches: [
      { id: 2, endedAt: '2026-12-03 12:00:00', campaign: 'diescraper', realA: 1, realB: 0, testA: 1378, testB: 1300, otherAhead: false, holdout: 250 },
      { id: 1, endedAt: '2026-12-03 11:00:00', campaign: 'dead_air', realA: 1, realB: 0, testA: 900, testB: 800, otherAhead: false },
    ] });
    render(<Scoring />);
    await waitFor(() => expect(screen.getByTestId('scoring-recent')).toBeTruthy());
    expect(screen.getAllByTestId('scoring-recent-holdout').map((e) => e.textContent)).toEqual(['Finale walking pool includes up to 250 for the holdout']);
  });
});
