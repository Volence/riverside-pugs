import { describe, it, expect, afterEach } from 'vitest';
import { cleanup, render, screen } from '@testing-library/preact';
import { SaferoomVisual, TankVisual, WalkingVisual } from './PartVisuals';

afterEach(cleanup);

describe('PartVisuals', () => {
  it('walking labels each quarter of the map with earned of possible, and keys the areas in words', () => {
    render(<WalkingVisual />);
    const marks = [...screen.getByTestId('walk-marks').querySelectorAll('p')].map((p) => p.textContent);
    expect(marks).toEqual(['25% of the map200 of 247', '50% of the map325 of 494', '75% of the map403 of 741', '100% of the map470 of 987']);
    const text = screen.getByTestId('walk-visual').textContent!;
    for (const k of ['Points earned', 'Points missed', 'Full health', 'Start', 'Saferoom']) expect(text).toContain(k);
  });

  it('tank shows killed and wiped side by side with the same parts, and the untouched case', () => {
    render(<TankVisual />);
    expect(screen.getByTestId('tank-killed').textContent).toBe(
      'Tank killedTank health left: 0%100 for damage+ 70 for team healthPaid at team health 35% when it died170 of 300');
    expect(screen.getByTestId('tank-wiped').textContent).toBe(
      'Wiped, tank at a quarter healthTank health left: 25%75 for damage+ 0 for team health0 for health: nobody standing at the end75 of 300');
    expect(screen.getByTestId('tank-untouched').textContent).toBe('Tank never touched: 0 of 300.');
  });

  it('saferoom has a slot per survivor and adds them up', () => {
    render(<SaferoomVisual />);
    const slots = screen.getAllByTestId('saferoom-slot').map((s) => s.textContent);
    expect(slots).toEqual([
      'Survivor 188% health110 of 125', 'Survivor 256% health70 of 125', 'Survivor 332% health40 of 125', 'Survivor 4DeadNot inside0 of 125',
    ]);
    expect(screen.getByTestId('saferoom-sum').textContent).toBe('110 + 70 + 40 + 0 = 220 of 500');
  });

  it('uses plain words', () => {
    const { container } = render(<><WalkingVisual /><TankVisual /><SaferoomVisual /></>);
    expect(container.textContent).not.toMatch(/—|\bhr[12]\b|shadow|\bflow\b|\braw\b|\bdoor\b/i);
  });
});
