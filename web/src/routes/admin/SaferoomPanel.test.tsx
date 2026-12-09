import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within, act } from '@testing-library/preact';
import type { AdminSaferoom, SaferoomGameView } from '../../api';

const { mockAdmin } = vi.hoisted(() => ({
  mockAdmin: {
    saferoom: vi.fn(), saferoomStart: vi.fn(), saferoomAddGame: vi.fn(), saferoomEndGame: vi.fn(),
    saferoomCampaign: vi.fn(), saferoomSide: vi.fn(), saferoomClose: vi.fn(),
  },
}));
vi.mock('../../api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../api')>();
  return { ...actual, adminApi: { ...actual.adminApi, ...mockAdmin } };
});
const { SaferoomPanel } = await import('./SaferoomPanel');
const { ApiError } = await import('../../api');

const BOXES = [{ id: 5, name: 'Riverside #5', free: true }, { id: 6, name: 'Riverside #6', free: false }];
const CAMPAIGNS = [{ slug: 'dead_air', name: 'Dead Air' }, { slug: 'no_mercy', name: 'No Mercy' }];

const game = (over: Partial<SaferoomGameView> = {}): SaferoomGameView => ({
  id: 11, number: 1, server: { id: 5, name: 'Riverside #5' }, state: 'lobby', campaign: 'dead_air', map: 'l4d_airport01_greenhouse',
  connect: 'password sr-4821; connect 1.2.3.4:27015', matchId: null, onTeams: { a: 3, b: 4 },
  a: [{ steamid: '1', name: 'alice', here: true }, { steamid: '2', name: 'bob', here: false }],
  b: [{ steamid: '3', name: 'carol', here: true }],
  unassigned: [{ steamid: '9', name: 'Gunnoodle', here: true }],
  voice: { a: null, b: null },
  ...over,
});

const on = (games: SaferoomGameView[] = [game()]): AdminSaferoom => ({
  view: { nightId: 1, startedAt: '2026-12-08T01:01:00.000Z', password: 'sr-4821', games, meetup: null, voiceWarning: null },
  boxes: BOXES, campaigns: CAMPAIGNS,
});
const off: AdminSaferoom = { view: null, boxes: BOXES, campaigns: CAMPAIGNS };

afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });
beforeEach(() => {
  for (const fn of Object.values(mockAdmin)) { fn.mockReset(); fn.mockResolvedValue({ ok: true }); }
});

describe('SaferoomPanel', () => {
  it('off: offers Start with a games count of 1..4, and posts the count', async () => {
    mockAdmin.saferoom.mockResolvedValue(off);
    render(<SaferoomPanel nudge={0} />);
    const start = await screen.findByRole('button', { name: 'Start Saferoom Night' });
    const count = screen.getByLabelText('Games') as HTMLSelectElement;
    expect([...count.options].map((o) => o.value)).toEqual(['1', '2', '3', '4']);
    fireEvent.change(count, { target: { value: '2' } });
    fireEvent.click(start);
    await waitFor(() => expect(mockAdmin.saferoomStart).toHaveBeenCalledWith(2));
    // After the POST, the panel asks again at once.
    await waitFor(() => expect(mockAdmin.saferoom).toHaveBeenCalledTimes(2));
  });

  it('off: the count follows maxGames when GET gives one', async () => {
    mockAdmin.saferoom.mockResolvedValue({ ...off, maxGames: 2 });
    render(<SaferoomPanel nudge={0} />);
    const count = await screen.findByLabelText('Games') as HTMLSelectElement;
    expect([...count.options].map((o) => o.value)).toEqual(['1', '2']);
  });

  it('on: shows the password, the game state in words and the side counts', async () => {
    mockAdmin.saferoom.mockResolvedValue(on());
    render(<SaferoomPanel nudge={0} />);
    expect(await screen.findByText('sr-4821')).toBeTruthy();
    expect(screen.getByText('Riverside #5', { selector: 'span' })).toBeTruthy();
    expect(screen.getByText('lobby (A 3/4 · B 4/4)')).toBeTruthy();
    // Someone who left is marked.
    expect(screen.getByText('bob (left)')).toBeTruthy();
  });

  it('on: clicking [A] on an unassigned person posts {steamid, side: a}', async () => {
    mockAdmin.saferoom.mockResolvedValue(on());
    render(<SaferoomPanel nudge={0} />);
    const row = (await screen.findByText('Gunnoodle')).closest('li')!;
    fireEvent.click(within(row).getByRole('button', { name: 'A' }));
    await waitFor(() => expect(mockAdmin.saferoomSide).toHaveBeenCalledWith({ steamid: '9', side: 'a' }));
    await waitFor(() => expect(mockAdmin.saferoom).toHaveBeenCalledTimes(2));
  });

  it('on: [x] on a side sends the person back to unassigned', async () => {
    mockAdmin.saferoom.mockResolvedValue(on());
    render(<SaferoomPanel nudge={0} />);
    const row = (await screen.findByText('carol')).closest('li')!;
    fireEvent.click(within(row).getByRole('button', { name: 'Unassign carol' }));
    await waitFor(() => expect(mockAdmin.saferoomSide).toHaveBeenCalledWith({ steamid: '3', side: null }));
  });

  it('with several games, an unassigned person can be sent to another game', async () => {
    mockAdmin.saferoom.mockResolvedValue(on([game(), game({ id: 12, number: 2, unassigned: [], a: [], b: [] })]));
    render(<SaferoomPanel nudge={0} />);
    const row = (await screen.findByText('Gunnoodle')).closest('li')!;
    fireEvent.change(within(row).getByLabelText('Game for Gunnoodle'), { target: { value: '12' } });
    fireEvent.click(within(row).getByRole('button', { name: 'B' }));
    await waitFor(() => expect(mockAdmin.saferoomSide).toHaveBeenCalledWith({ steamid: '9', side: 'b', gameId: 12 }));
  });

  it('an ending game says it is being torn down', async () => {
    mockAdmin.saferoom.mockResolvedValue(on([game({ state: 'ending' })]));
    render(<SaferoomPanel nudge={0} />);
    expect(await screen.findByText('ending (kicking players and restarting the server, about half a minute)')).toBeTruthy();
  });

  it('Load posts the chosen campaign; the select starts on the current one', async () => {
    mockAdmin.saferoom.mockResolvedValue(on([game({ state: 'between' })]));
    render(<SaferoomPanel nudge={0} />);
    const pick = await screen.findByLabelText('Campaign for game 1') as HTMLSelectElement;
    expect(pick.value).toBe('dead_air');
    expect(screen.getByText('between games (pick the next campaign)')).toBeTruthy();
    fireEvent.change(pick, { target: { value: 'no_mercy' } });
    fireEvent.click(screen.getByRole('button', { name: 'Load' }));
    await waitFor(() => expect(mockAdmin.saferoomCampaign).toHaveBeenCalledWith(11, 'no_mercy'));
  });

  it('Load is disabled while live or setting up, and live shows the map and a match link', async () => {
    mockAdmin.saferoom.mockResolvedValue(on([game({ state: 'live', matchId: 812 }), game({ id: 12, number: 2, state: 'setting_up' })]));
    render(<SaferoomPanel nudge={0} />);
    await screen.findByText('Game 1', { selector: 'strong' });
    const loads = screen.getAllByRole('button', { name: 'Load' }) as HTMLButtonElement[];
    expect(loads.map((b) => b.disabled)).toEqual([true, true]);
    expect(screen.getByText(/^live \(/)).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Match page' }).getAttribute('href')).toBe('/match/812');
    expect(screen.getByText('setting up')).toBeTruthy();
  });

  it('waiting game says so', async () => {
    mockAdmin.saferoom.mockResolvedValue(on([game({ server: null, state: 'waiting', connect: null })]));
    render(<SaferoomPanel nudge={0} />);
    expect(await screen.findByText('waiting for a server')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Copy connect command' })).toBeNull();
  });

  it('Close night asks in the panel first, and No backs out', async () => {
    mockAdmin.saferoom.mockResolvedValue(on());
    const alert = vi.fn();
    vi.stubGlobal('confirm', alert);
    render(<SaferoomPanel nudge={0} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Close night' }));
    expect(mockAdmin.saferoomClose).not.toHaveBeenCalled();
    expect(screen.getByText('Really close?')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'No' }));
    expect(screen.queryByText('Really close?')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Close night' }));
    fireEvent.click(screen.getByRole('button', { name: 'Yes' }));
    await waitFor(() => expect(mockAdmin.saferoomClose).toHaveBeenCalled());
    expect(alert).not.toHaveBeenCalled();
  });

  it('End game asks in the panel first', async () => {
    mockAdmin.saferoom.mockResolvedValue(on());
    render(<SaferoomPanel nudge={0} />);
    fireEvent.click(await screen.findByRole('button', { name: 'End game' }));
    expect(mockAdmin.saferoomEndGame).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Yes' }));
    await waitFor(() => expect(mockAdmin.saferoomEndGame).toHaveBeenCalledWith(11));
  });

  it('Add game posts the picked box, or none for Auto', async () => {
    mockAdmin.saferoom.mockResolvedValue(on());
    render(<SaferoomPanel nudge={0} />);
    const box = await screen.findByLabelText('Box') as HTMLSelectElement;
    // A busy box is listed but cannot be picked.
    expect((box.querySelector('option[value="6"]') as HTMLOptionElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: '+ Add game' }));
    await waitFor(() => expect(mockAdmin.saferoomAddGame).toHaveBeenCalledWith(undefined));
    fireEvent.change(box, { target: { value: '5' } });
    fireEvent.click(screen.getByRole('button', { name: '+ Add game' }));
    await waitFor(() => expect(mockAdmin.saferoomAddGame).toHaveBeenCalledWith(5));
  });

  it('shows the server refusal inline', async () => {
    mockAdmin.saferoom.mockResolvedValue(on());
    mockAdmin.saferoomAddGame.mockRejectedValue(new ApiError(409, 'max_games'));
    render(<SaferoomPanel nudge={0} />);
    fireEvent.click(await screen.findByRole('button', { name: '+ Add game' }));
    expect((await screen.findByRole('alert')).textContent).toBe('The night already has the most games allowed.');
  });

  it('copies the connect command', async () => {
    mockAdmin.saferoom.mockResolvedValue(on());
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    render(<SaferoomPanel nudge={0} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Copy connect command' }));
    expect(writeText).toHaveBeenCalledWith('password sr-4821; connect 1.2.3.4:27015');
  });

  it('Add game is disabled at maxGames (ended games do not count)', async () => {
    mockAdmin.saferoom.mockResolvedValue({ ...on([game(), game({ id: 12, number: 2, state: 'ended' })]), maxGames: 1 });
    render(<SaferoomPanel nudge={0} />);
    const add = await screen.findByRole('button', { name: '+ Add game' }) as HTMLButtonElement;
    expect(add.disabled).toBe(true);
    expect(screen.getByText('1 of 1 games')).toBeTruthy();
  });

  it('Add game stays enabled below maxGames', async () => {
    mockAdmin.saferoom.mockResolvedValue({ ...on(), maxGames: 3 });
    render(<SaferoomPanel nudge={0} />);
    expect((await screen.findByRole('button', { name: '+ Add game' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('shows the connect command as selectable text next to Copy, so a failed clipboard still leaves it usable', async () => {
    mockAdmin.saferoom.mockResolvedValue(on());
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: vi.fn().mockRejectedValue(new Error('denied')) }, configurable: true });
    render(<SaferoomPanel nudge={0} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Copy connect command' }));
    const link = screen.getByText('password sr-4821; connect 1.2.3.4:27015');
    expect(link.tagName).toBe('CODE');
    await waitFor(() => expect(screen.getByText('Copy failed: select the command')).toBeTruthy());
  });

  it('a current campaign missing from campaigns is still an option, and selected', async () => {
    mockAdmin.saferoom.mockResolvedValue(on([game({ campaign: 'custom_thing' })]));
    render(<SaferoomPanel nudge={0} />);
    const pick = await screen.findByLabelText('Campaign for game 1') as HTMLSelectElement;
    expect(pick.value).toBe('custom_thing');
    expect([...pick.options].map((o) => o.value)).toEqual(['custom_thing', 'dead_air', 'no_mercy']);
  });

  it('a stale action error clears on the next successful poll', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    mockAdmin.saferoom.mockResolvedValue(on());
    mockAdmin.saferoomAddGame.mockRejectedValue(new ApiError(409, 'max_games'));
    render(<SaferoomPanel nudge={0} />);
    fireEvent.click(await screen.findByRole('button', { name: '+ Add game' }));
    await screen.findByRole('alert');
    // A poll that has started but not answered yet does not clear it.
    let answer!: (v: unknown) => void;
    mockAdmin.saferoom.mockImplementationOnce(() => new Promise((r) => { answer = r; }));
    await act(async () => { vi.advanceTimersByTime(3000); });
    expect(screen.getByRole('alert')).toBeTruthy();
    await act(async () => { answer(on()); });
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  });

  it('polls every 3 s while mounted and stops on unmount', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    mockAdmin.saferoom.mockResolvedValue(off);
    const { unmount } = render(<SaferoomPanel nudge={0} />);
    await waitFor(() => expect(mockAdmin.saferoom).toHaveBeenCalledTimes(1));
    await act(async () => { vi.advanceTimersByTime(3000); });
    await waitFor(() => expect(mockAdmin.saferoom).toHaveBeenCalledTimes(2));
    unmount();
    await act(async () => { vi.advanceTimersByTime(9000); });
    expect(mockAdmin.saferoom).toHaveBeenCalledTimes(2);
  });
});
