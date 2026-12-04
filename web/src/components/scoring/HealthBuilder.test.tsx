import { describe, it, expect, afterEach } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/preact';
import { HealthBuilder } from './HealthBuilder';

afterEach(cleanup);

const pctShown = () => screen.getByTestId('hb-pct').textContent;
const sentence = () => screen.getByTestId('hb-sentence').textContent;

describe('HealthBuilder', () => {
  it('opens on Took a hit and switches with the presets', () => {
    render(<HealthBuilder />);
    expect(pctShown()).toBe('76%');
    expect(screen.getByRole('button', { name: 'Took a hit' }).getAttribute('aria-pressed')).toBe('true');
    const cases: [string, string, string][] = [
      ['Fresh', '100%', 'Fresh. You earn all of your share of every point from here.'],
      ['Popped pills at 40', '53%', 'You earn 53% of your share of every point from here.'],
      ['Black and white', '7%', 'You earn 7% of your share of every point from here.'],
      ['Took a hit', '76%', 'You earn 76% of your share of every point from here.'],
    ];
    for (const [label, pct, text] of cases) {
      fireEvent.click(screen.getByRole('button', { name: label }));
      expect(pctShown()).toBe(pct);
      expect(sentence()).toBe(text);
      expect(screen.getByRole('button', { name: label }).getAttribute('aria-pressed')).toBe('true');
    }
  });

  it('every control is a labelled real input', () => {
    render(<HealthBuilder />);
    const green = screen.getByLabelText(/Green health/) as HTMLInputElement;
    expect(green.type).toBe('range');
    expect([green.min, green.max]).toEqual(['0', '100']);
    expect(screen.getByRole('group', { name: 'Pills' })).toBeTruthy();
    expect(screen.getByRole('group', { name: 'Revives used' })).toBeTruthy();
    expect((screen.getByLabelText('In hand') as HTMLInputElement).checked).toBe(true);
    expect((screen.getByLabelText('0') as HTMLInputElement).checked).toBe(true);
    expect((screen.getByLabelText(/Temp health/) as HTMLInputElement).disabled).toBe(true);
  });

  it('moves with the sliders and choices, and the sum shows the working', () => {
    render(<HealthBuilder />);
    fireEvent.input(screen.getByLabelText(/Green health/), { target: { value: '40' } });
    expect(pctShown()).toBe('53%'); // 40 + 12.5 + 15 = 67.5
    expect(screen.getByRole('button', { name: 'Took a hit' }).getAttribute('aria-pressed')).toBe('false');
    expect(screen.getByTestId('hb-sum').textContent).toBe('40 + 12.5 + 15 = 67.5 of 127.5, which is 53%');
    // Taking the pills turns the 50 in hand into 50 temp: the same quarter.
    fireEvent.click(screen.getByLabelText('Taken'));
    expect(pctShown()).toBe('53%');
    const temp = screen.getByLabelText(/Temp health/) as HTMLInputElement;
    expect(temp.disabled).toBe(false);
    expect(temp.value).toBe('50');
    expect(screen.getByRole('button', { name: 'Popped pills at 40' }).getAttribute('aria-pressed')).toBe('true');
    fireEvent.input(temp, { target: { value: '10' } });
    expect(pctShown()).toBe('45%'); // 40 + 2.5 + 15 = 57.5
    fireEvent.click(screen.getByLabelText('2 (black and white)'));
    expect(pctShown()).toBe('33%'); // 40 + 30/4 = 47.5 (a revive gets you up with 30 temp)
    fireEvent.click(screen.getByLabelText('None'));
    expect(pctShown()).toBe('33%');
  });

  it('labels every segment in words, not only by colour', () => {
    render(<HealthBuilder />);
    const legend = screen.getByTestId('hb-legend').textContent!;
    expect(legend).toContain('Green health 70');
    expect(legend).toContain('counts in full: 70');
    expect(legend).toContain('Pills in hand 50');
    expect(legend).toContain('worth a quarter as much as green: 12.5');
    expect(legend).toContain('2 revives left, 30 each');
    expect(legend).toContain('worth a quarter as much as green: 15');
    fireEvent.click(screen.getByRole('button', { name: 'Black and white' }));
    const bw = screen.getByTestId('hb-legend').textContent!;
    expect(bw).toContain('No pills in hand');
    expect(bw).toContain('No revives left');
    expect(bw).toContain('Temp health 30, worth a quarter as much as green: 7.5');
    expect(screen.getByTestId('hb-worth').textContent).toBe(
      'For a fresh survivor, 10 green health is worth 8%. Pills in hand are worth 10% and each revive left 6%.',
    );
    expect(screen.getByTestId('health-builder').textContent).not.toMatch(/—/);
  });
});
