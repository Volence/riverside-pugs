import { describe, it, expect, afterEach } from 'vitest';
import { cleanup, render, screen } from '@testing-library/preact';
import { DiscordCard, averageStockWalk } from './DiscordCard';
import { SCENARIOS, simulate } from './halfModel';

afterEach(cleanup);

describe('DiscordCard (the Discord still)', () => {
  it('says it is a test and carries the rule and the rough-run numbers from the formulas', () => {
    render(<DiscordCard />);
    const text = screen.getByTestId('discord-card').textContent!;
    expect(text).toContain('Health-run scoring');
    expect(text).toContain('Being tested. The real score has not changed.');
    expect(text).toContain('solid part = what counts');
    expect(text).toContain('Health 100');
    expect(text).toContain('Pills 50');
    expect(text).toContain('Revives 2 x 30');
    expect(text).toContain('Green health counts in full.');
    expect(text).toContain('Pills and revives are worth a quarter of green health, point for point.');
    expect(screen.getByTestId('discord-split').textContent).toBe('Fresh survivor = 100%: green about 80%, pills and revives the other 20%.');
    expect(text).toContain('about700');
    expect(text).toContain('38 per 1,000 units of map, up to 1,100');
    expect(text).toContain('100 for damage + 200 for team health when it dies');
    expect(text).toContain('Each survivor banks a share at their own health');
    expect(screen.getByTestId('discord-map-total').textContent).toBe('A map is worth about 1,500');
    // Sizes only as numbers: nothing on the card that looks like a meter.
    expect(screen.getByTestId('discord-card').querySelector('.hm__track')).toBeNull();
    expect(text).not.toMatch(/counts? a quarter/);
    expect(text).toContain('riversidepug.com/scoring');
    const end = simulate(SCENARIOS.find((s) => s.id === 'rough')!, 1);
    expect([end.walk, end.tankDmg + end.tankHealth, end.door, end.total]).toEqual([470, 170, 124, 764]);
    expect(screen.getByTestId('discord-sum').textContent).toBe('Walking470+Tank170+Saferoom124=of 1,787764');
    expect(text).toContain('all four in at 25% health');
    expect(text).not.toMatch(/—|\bhr[12]\b|shadow|\bflow\b|\braw\b/i);
  });

  it('draws walking at the average stock map (713 with the built-in lengths)', () => {
    expect(Math.round(averageStockWalk())).toBe(713);
  });
});
