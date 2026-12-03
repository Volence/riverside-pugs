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
      { half: 1, team: 'a', walk: 494, tank: 186, door: 131, total: 811, tankDamage: 100, tankHealth: 86, survivorsIn: 3, recalculated: false },
      { half: 2, team: 'b', walk: 247, tank: 75, door: 0, total: 322, tankDamage: null, tankHealth: null, survivorsIn: 0, recalculated: false },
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
        { half: 1, team: 'a', walk: null, tank: null, door: null, total: null, tankDamage: null, tankHealth: null, survivorsIn: 0, recalculated: true },
      ] }],
    }} names={names} />);
    expect(screen.getByTestId('healthrun-recalc').textContent).toBe('Recalculated from the recorded match data.');
    expect(screen.getByTestId('healthrun-totals').textContent).toMatch(/Some halves have no test score, so these totals are partial\./);
    const last = [...screen.getByTestId('healthrun-table').querySelectorAll('tbody > tr')].at(-1)!;
    expect([...last.querySelectorAll('td')].slice(2, 6).map((td) => td.textContent)).toEqual(['-', '-', '-', '-']);
  });
});
