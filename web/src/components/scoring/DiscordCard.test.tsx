import { describe, it, expect, afterEach } from 'vitest';
import { cleanup, render, screen } from '@testing-library/preact';
import { DISCORD_CARDS, DiscordCard, SaferoomCard, TankCard, WalkingCard, averageStockWalk } from './DiscordCard';
import { SCENARIOS, simulate } from './halfModel';

afterEach(cleanup);

describe('DiscordCard (the Discord still)', () => {
  it('says it is a test and carries the rule and the rough-run numbers from the formulas', () => {
    render(<DiscordCard />);
    const text = screen.getByTestId('discord-card').textContent!;
    expect(text).toContain('Health-run scoring');
    expect(text).toContain('Being tested. The real score has not changed.');
    expect(text).toContain('You earn points for staying healthy the whole map, not only for reaching the saferoom.');
    expect(text).toContain('What a fresh survivor has');
    expect(text).toContain('Health 100');
    expect(text).toContain('Pills 50');
    expect(text).toContain('Revives 2 x 30');
    expect(text).toContain('Counts in full');
    expect(text).toContain('Only a quarter counts');
    expect(text).toContain('What it counts as: 100%');
    expect(screen.getByTestId('discord-split').textContent).toBe('Green is about 80% of it. Pills and revives are the other 20%.');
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
    expect(screen.getByTestId('discord-sum').textContent).toBe('Walking 470 + Tank 170 + Saferoom 124 = 764A perfect half there is 1,787.');
    expect(text).toContain('Example: a rough half on Dead Air 3. Everyone made it, at 25% health.');
    expect(text).not.toMatch(/—|\bhr[12]\b|shadow|\bflow\b|\braw\b/i);
  });

  it('draws walking at the average stock map (713 with the built-in lengths)', () => {
    expect(Math.round(averageStockWalk())).toBe(713);
  });

  it('is a set of four, each with the header, its marker and the URL', () => {
    expect(DISCORD_CARDS).toHaveLength(4);
    const parts: [typeof WalkingCard, number, string, string][] = [
      [WalkingCard, 2, 'Walking', 'Full health all the way pays 987. This team earned 470.Same ground, fewer points once you are hurt.'],
      [TankCard, 3, 'Tank', 'Damage counts even on a wipe. Team health counts only if the tank dies.'],
      [SaferoomCard, 4, 'Saferoom', 'Everyone who gets in banks their own share, at their own health.'],
    ];
    for (const [Card, i, name, takeaway] of parts) {
      render(<Card />);
      const text = screen.getByTestId(`discord-card-${i}`).textContent!;
      expect(text).toContain('Health-run scoring. Being tested. The real score has not changed.');
      expect(text).toContain(`${i} of 4`);
      expect(text).toContain(name);
      expect(text).toContain(takeaway);
      expect(text).toContain('riversidepug.com/scoring');
      expect(text).not.toMatch(/\u2014|counts? a quarter/);
      cleanup();
    }
    render(<DiscordCard />);
    expect(screen.getByTestId('discord-card').textContent).toContain('1 of 4');
  });
});
