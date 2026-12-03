import { describe, it, expect, afterEach } from 'vitest';
import { cleanup, render } from '@testing-library/preact';
import { Scoring, STOCK_MAP_LENGTHS, walkingPoints } from './Scoring';

afterEach(cleanup);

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

  it('keeps the worked examples right', () => {
    const { container } = render(<Scoring />);
    const points = container.querySelector('#points')!.textContent!;
    expect(points).toContain('Dead Air 3 has 987 walking points');
    expect(points).toContain('the team earns 494');
    expect(points).toContain('At half health, 247');
    expect(points).toContain('at 40% health that is 80');
    expect(points).toContain('bank 150');
    expect(points).toContain('That ground is paid once the tank is gone, at the health you have then.');
    expect(container.querySelector('#health')!.textContent).toContain('Team health is the four survivors averaged.');
    expect([...container.querySelectorAll('#maps th')].map((th) => th.textContent)).toEqual(['Map', 'Length', 'Points']);
    const half = container.querySelector('#example')!.textContent!;
    expect(half).toContain('Total: 355 + 190 + 237 + 131 = 913');
    expect(half).toContain('100 + 90 = 190');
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
