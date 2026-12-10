import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import type { AdminOverview } from '../../api';

/** The Unranked queue on the admin live board (Task 8): its own queue list,
 *  whose Remove takes a player out of Unranked only, and a tag on its pops. */

const { mockRemove } = vi.hoisted(() => ({ mockRemove: vi.fn() }));
vi.mock('../../api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../api')>();
  return { ...actual, adminApi: { ...actual.adminApi, queueRemove: mockRemove } };
});

const { AdminQueuePanel } = await import('./MatchPanels');

const run = async (fn: () => Promise<unknown>) => { await fn(); };
const pl = (i: number) => ({ steamid: String(i), name: `player${i}`, avatar: null });
type Lobby = NonNullable<AdminOverview['lobbies']>[number];
const pop = (id: string, mode?: 'ranked' | 'unranked'): Lobby => ({
  id, phase: 'ready_check', deadline: Date.now() + 30_000, players: [{ ...pl(1), ready: false }], ...(mode ? { mode } : {}),
});

beforeEach(() => { mockRemove.mockReset(); mockRemove.mockResolvedValue({ ok: true }); });
afterEach(cleanup);

describe('the admin queue panels', () => {
  it('the Unranked queue list is headed as such and its Remove sends mode unranked', async () => {
    render(<AdminQueuePanel queue={[pl(4)]} busy={false} run={run} mode="unranked" />);
    expect(screen.getByText('Unranked queue')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(mockRemove).toHaveBeenCalledWith('4', 'unranked'));
  });

  it('the ranked list stays the plain Queue and removes from ranked', async () => {
    render(<AdminQueuePanel queue={[pl(4)]} busy={false} run={run} />);
    expect(screen.getByText('Queue')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(mockRemove).toHaveBeenCalledWith('4'));
  });

  it('tags an unranked pop card Unranked and leaves a ranked one untagged', () => {
    const { container } = render(
      <AdminQueuePanel queue={[]} lobbies={[pop('lob_r', 'ranked'), pop('lob_u', 'unranked'), pop('lob_old')]} busy={false} run={run} />,
    );
    const cards = [...container.querySelectorAll('.admin-lobby')];
    expect(cards.map((c) => c.textContent?.includes('Unranked'))).toEqual([false, true, false]);
  });
});
