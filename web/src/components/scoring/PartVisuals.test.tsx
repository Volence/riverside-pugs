import { describe, it, expect, afterEach } from 'vitest';
import { cleanup, render, screen } from '@testing-library/preact';
import { SaferoomVisual, TankVisual, WalkingVisual } from './PartVisuals';

afterEach(cleanup);

describe('PartVisuals', () => {
  it('walking labels each quarter of the map with earned of possible, and keys the areas in words', () => {
    render(<WalkingVisual />);
    const marks = [...screen.getByTestId('walk-marks').querySelectorAll('p')].map((p) => p.textContent);
    expect(marks).toEqual(['25% of the map200 of 247', '50% of the map325 of 494', '75% of the map403 of 741', 'Whole map470 of 987']);
    const text = screen.getByTestId('walk-visual').textContent!;
    for (const k of ['Points so far', 'Points earned', 'Points missed', 'Team health', '100% health', 'Tank fight', 'Start', 'Saferoom', 'No walking points while a tank is alive.']) expect(text).toContain(k);
  });

  it('tank shows killed and wiped side by side with the same parts, and the untouched case', () => {
    render(<TankVisual />);
    expect(screen.getByTestId('tank-killed').textContent).toBe(
      "Tank killedTank's health: 0% leftDamage, up to 100100Team health, up to 20070The team was at 35% health when it died: 35% of 200 = 70.170 of 300");
    expect(screen.getByTestId('tank-wiped').textContent).toBe(
      "Wiped, tank at a quarter healthTank's health: 25% leftDamage, up to 10075Team health, up to 2000Team health pays 0: nobody was standing at the end.75 of 300");
    expect(screen.getByTestId('tank-untouched').textContent).toBe('Tank never touched, team wiped: 0 of 300.');
  });

  it('saferoom has a slot per survivor and adds them up', () => {
    render(<SaferoomVisual />);
    const slots = screen.getAllByTestId('saferoom-slot').map((s) => s.textContent);
    expect(slots).toEqual([
      'Survivor 188% health88% of 125 = 110', 'Survivor 256% health56% of 125 = 70', 'Survivor 332% health32% of 125 = 40', 'Survivor 4DeadDead: 0banks 0',
    ]);
    expect(screen.getByTestId('saferoom-sum').textContent).toBe('110 + 70 + 40 + 0 = 220 of 500');
    expect(screen.getByTestId('saferoom-visual').textContent).toContain('A survivor who is down when the round ends also banks 0.');
  });

  it('uses plain words', () => {
    const { container } = render(<><WalkingVisual /><TankVisual /><SaferoomVisual /></>);
    expect(container.textContent).not.toMatch(/—|\bhr[12]\b|shadow|\bflow\b|\braw\b|\bdoor\b/i);
  });
});
