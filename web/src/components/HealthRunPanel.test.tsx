import { cleanup, render, screen } from '@testing-library/preact';
import { afterEach, describe, expect, it } from 'vitest';
import type { PublicHealthRun } from '../api';
import { HealthRunPanel } from './HealthRunPanel';

afterEach(cleanup);

const names = { a: 'Team A', b: 'Team B' };
const hr: PublicHealthRun = {
  recalculated: false, complete: true, totalA: 2306, totalB: 1975, otherWinner: false,
  maps: [{
    ordinal: 0, map: 'l4d_vs_airport03_garage', halves: [
      { half: 1, team: 'a', walk: 494, tank: 186, door: 131, total: 811, tankDamage: 100, tankHealth: 86, hadTank: true, survivorsIn: 3, recalculated: false },
      { half: 2, team: 'b', walk: 247, tank: 75, door: 0, total: 322, tankDamage: null, tankHealth: null, hadTank: true, survivorsIn: 0, recalculated: false },
    ],
  }],
};

describe('HealthRunPanel', () => {
  it('shows the notice, the totals and each half with the tank split where known', () => {
    render(<HealthRunPanel hr={hr} names={names} />);
    expect(screen.getByText('Health-run scoring (test)')).toBeTruthy();
    const notice = screen.getByTestId('healthrun-notice');
    expect(notice.textContent).toMatch(/A scoring system we are testing\. The real score decided this match\./);
    expect(notice.querySelector('a')!.getAttribute('href')).toBe('/scoring');
    expect(screen.getByTestId('healthrun-totals').textContent).toBe('Under the test scoring the totals would be Team A 2,306 / Team B 1,975.');
    expect(screen.queryByTestId('healthrun-other')).toBeNull();
    expect(screen.queryByTestId('healthrun-recalc')).toBeNull();
    const rows = screen.getByTestId('healthrun-table').querySelectorAll('tbody > tr');
    expect([...rows[0].querySelectorAll('td')].map((td) => td.textContent)).toEqual(['The Construction Site', 'Team A', '494', '186 (100 damage + 86 health)', '131', '811', '3']);
    // The second half of a map does not repeat the map name; a tank with no split shows the number alone.
    expect([...rows[1].querySelectorAll('td')].map((td) => td.textContent)).toEqual(['', 'Team B', '247', '75', '0', '322', '0']);
    // No jargon.
    const text = document.body.textContent ?? '';
    for (const w of [/hr1/i, /hr2/i, /shadow/i, /\braw\b/i, /\u2014/]) expect(text).not.toMatch(w);
  });

  it('says when the test scoring puts the other team ahead, neutrally', () => {
    render(<HealthRunPanel hr={{ ...hr, otherWinner: true }} names={{ a: 'Alpha', b: 'Bravo' }} />);
    expect(screen.getByTestId('healthrun-other').textContent).toBe(' That puts Alpha ahead.');
    expect(document.body.textContent).not.toMatch(/real winner|rightful/i);
  });

  it('says when it is recalculated, and when a half has no test score', () => {
    render(<HealthRunPanel hr={{
      ...hr, recalculated: true, complete: false,
      maps: [...hr.maps, { ordinal: 1, map: 'l4d_custom_nowhere', halves: [
        { half: 1, team: 'a', walk: null, tank: null, door: null, total: null, tankDamage: null, tankHealth: null, hadTank: false, survivorsIn: 0, recalculated: true },
      ] }],
    }} names={names} />);
    expect(screen.getByTestId('healthrun-recalc').textContent).toBe('Recalculated from the recorded match data.');
    expect(screen.getByTestId('healthrun-totals').textContent).toMatch(/Some halves have no test score, so these totals are partial\./);
    const last = [...screen.getByTestId('healthrun-table').querySelectorAll('tbody > tr')].at(-1)!;
    expect([...last.querySelectorAll('td')].slice(2, 6).map((td) => td.textContent)).toEqual(['-', '-', '-', '-']);
  });
});

describe('HealthRunPanel tank cell', () => {
  it('no tank: 0 (no tank); a tank that paid nothing: 0; otherwise the split', () => {
    const half = (o: Partial<PublicHealthRun['maps'][0]['halves'][0]>) => ({
      half: 1, team: 'a' as const, walk: 0, tank: 0, door: 0, total: 0, tankDamage: 0, tankHealth: 0, hadTank: false, survivorsIn: 0, recalculated: false, ...o,
    });
    render(<HealthRunPanel hr={{ ...hr, maps: [{ ordinal: 0, map: 'm', halves: [
      half({}), half({ half: 2, team: 'b', hadTank: true }), half({ half: 1, hadTank: true, tank: 75, tankDamage: 75, tankHealth: 0, total: 75 }),
    ] }] }} names={names} />);
    const cells = [...screen.getByTestId('healthrun-table').querySelectorAll('tbody > tr')].map((r) => r.querySelectorAll('td')[3].textContent);
    expect(cells).toEqual(['0 (no tank)', '0', '75 (75 damage + 0 health)']);
  });
});

describe('HealthRunPanel for a match played under health-run scoring', () => {
  it('is the score breakdown: no test wording, the old scoring per half where sent', () => {
    const real: PublicHealthRun = {
      ...hr, scoring: 'hr2', otherWinner: false,
      maps: [{ ...hr.maps[0], halves: [{ ...hr.maps[0].halves[0], stock: 560 }, hr.maps[0].halves[1]] }],
    };
    render(<HealthRunPanel hr={real} names={names} />);
    expect(screen.getByText('Score breakdown')).toBeTruthy();
    expect(screen.getByTestId('healthrun-totals').textContent).toBe('Totals: Team A 2,306 / Team B 1,975.');
    expect(screen.getAllByTestId('healthrun-old').map((e) => e.textContent)).toEqual(['Old scoring: 560']);
    // One half has no old score, so no old totals line.
    expect(screen.queryByTestId('healthrun-old-totals')).toBeNull();
    const text = document.body.textContent ?? '';
    expect(text).not.toMatch(/\(test\)|testing|decided this match|real score|rightful|hr1|hr2|shadow|\bstd\b|\u2014/i);
  });
});

describe('HealthRunPanel: old scoring totals', () => {
  it('adds up the old scoring per team when every half has it', () => {
    const real: PublicHealthRun = {
      ...hr, scoring: 'hr2',
      maps: [{ ...hr.maps[0], halves: hr.maps[0].halves.map((h, i) => ({ ...h, stock: i === 0 ? 1560 : 425 })) }],
    };
    render(<HealthRunPanel hr={real} names={names} />);
    const teams = real.maps[0].halves.map((h) => h.team);
    const a = teams.reduce((t, team, i) => t + (team === 'a' ? (i === 0 ? 1560 : 425) : 0), 0);
    const b = 1560 + 425 - a;
    expect(screen.getByTestId('healthrun-old-totals').textContent)
      .toBe(`Old scoring would have been Team A ${a.toLocaleString('en-US')} / Team B ${b.toLocaleString('en-US')}.`);
  });
});

describe('HealthRunPanel: maxima and hold finales (pug-match 0.3.54)', () => {
  it('shows "of N" under each part from the half\'s own maxima, and the holdout on a hold finale', () => {
    const withMax: PublicHealthRun = {
      ...hr, scoring: 'hr2',
      maps: [
        { ordinal: 0, map: 'l4d_vs_hospital01_apartment', halves: [
          { half: 1, team: 'a', walk: 611, tank: 400, door: 400, total: 1411, tankDamage: 150, tankHealth: 250, hadTank: true, survivorsIn: 4, recalculated: false,
            max: { walk: 611, tank: 400, door: 400, total: 1411 } },
        ] },
        { ordinal: 1, map: 'l4d2_diescraper4_top_361', halves: [
          { half: 1, team: 'a', walk: 578, tank: 300, door: 500, total: 1378, tankDamage: 100, tankHealth: 200, hadTank: true, survivorsIn: 4, recalculated: false,
            max: { walk: 578, tank: 300, door: 500, total: 1378 }, holdout: 250 },
        ] },
      ],
    };
    render(<HealthRunPanel hr={withMax} names={names} />);
    const rows = screen.getByTestId('healthrun-table').querySelectorAll('tbody > tr');
    expect([...rows[0].querySelectorAll('td')].slice(2, 5).map((td) => td.textContent)).toEqual(['611of 611', '400 (150 damage + 250 health)of 400', '400of 400']);
    expect(rows[0].textContent).not.toContain('holdout');
    expect([...rows[1].querySelectorAll('td')][2].textContent).toBe('578of 578pool includes up to 250 for the holdout');
    expect(screen.getAllByTestId('healthrun-holdout')).toHaveLength(1);
  });

  it('an older site (no maxima) shows the parts alone', () => {
    render(<HealthRunPanel hr={hr} names={names} />);
    expect(screen.queryByTestId('healthrun-of')).toBeNull();
    expect(screen.queryByTestId('healthrun-holdout')).toBeNull();
  });
});
