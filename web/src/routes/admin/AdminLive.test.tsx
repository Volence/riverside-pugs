import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/preact';
import type { LiveBoard, LiveBoardPlayer, LiveBoardStatus, LiveBoardReason } from '../../api';
import { ConfirmHost } from '../../components/Confirm';

const { mockAdmin, mockMod } = vi.hoisted(() => ({
  mockAdmin: { live: vi.fn(), overview: vi.fn(), testRealm: vi.fn(async () => ({ servers: [], candidates: [] })), saferoom: vi.fn(async () => ({ view: null, boxes: [], campaigns: [] })), serverPasswords: vi.fn(async () => ({ servers: [] })), setHealthRunPick: vi.fn(), setLobbyHealthRun: vi.fn(), setHealthRunNext: vi.fn(), healthRunMode: vi.fn(), setHealthRunMode: vi.fn(), leaveClock: vi.fn(), abortMatch: vi.fn(), noShowExtend: vi.fn(), cancelPop: vi.fn(), activity: vi.fn(async () => ({ days: 28, pops: [], totalPops: 0, waits: { medianSec: null, byHourSec: [], popped: 0, left: 0, leftMedianSec: null } })) },
  mockMod: { chatServers: vi.fn(), chatLines: vi.fn(), chatSend: vi.fn() },
}));

vi.mock('../../api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../api')>();
  return { ...actual, adminApi: { ...actual.adminApi, ...mockAdmin }, modApi: { ...actual.modApi, ...mockMod } };
});

const { AdminLive } = await import('./AdminLive');
const { ApiError } = await import('../../api');

/** Stands in for the browser's WebSocket so a test can say "the hub just
 *  broadcast refresh" without a server. */
class FakeSocket {
  static all: FakeSocket[] = [];
  onmessage: ((m: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  constructor(public url: string) { FakeSocket.all.push(this); }
  close(): void {}
}

const player = (steamid: string, name: string, team: 'a' | 'b', status: LiveBoardStatus, reason: LiveBoardReason | null = null): LiveBoardPlayer =>
  ({ steamid, name, team, status, reason });

const board = (over: Partial<LiveBoard['matches'][number]> = {}): LiveBoard => ({
  now: '2026-09-21T20:10:00.000Z',
  holdMaxMinutes: 30,
  lowAlertSeconds: 90,
  matches: [{
    id: 81, campaign: 'no_mercy', map: 'l4d_hospital02_subway', state: 'paused', phase: 'paused',
    server: { id: 1, name: 'Dallas' }, teamAScore: 412, teamBScore: 380, elapsedS: 1325,
    spectate: null, leaveControl: 'ok', leaveTracking: true, bookingId: null,
    teamA: [
      player('1', 'alice', 'a', { kind: 'connected', remainingS: null }),
      player('2', 'bob', 'a', { kind: 'dropped', sinceS: 42, remainingS: 258, held: false, holdLeftS: null }, { kind: 'signon_drop', at: '2026-09-21T20:09:00.000Z' }),
    ],
    teamB: [
      player('5', 'eve', 'b', { kind: 'never_connected', sincePopS: 200 }, { kind: 'not_in_voice' }),
      player('6', 'frank', 'b', { kind: 'connected', remainingS: 140 }),
    ],
    clocks: [{ kind: 'abandon', steamid: '2', name: 'bob', remainingS: 258, held: false, holdLeftS: null }],
    ...over,
  }],
});

const emptyOverview = { open: [], servers: [], recent: [], aborted: [], voided: [], queue: [], slowToReady: [] };

const openMatch = () => ({
  id: 81, campaign: 'no_mercy', state: 'live', serverId: 1, connected: 7, rostered: 8,
  createdAt: '2026-09-21T19:40:00.000Z', wentLiveAt: '2026-09-21T19:48:00.000Z',
  connect: { host: '45.32.199.85', port: 27015, password: 'pug_ab12cd34' }, forecast: null,
  roster: [{ steamid: '1', name: 'alice' }, { steamid: '2', name: 'bob' }],
});

beforeEach(() => {
  for (const fn of Object.values(mockAdmin)) fn.mockReset();
  for (const fn of Object.values(mockMod)) fn.mockReset();
  mockAdmin.live.mockResolvedValue(board());
  mockAdmin.overview.mockResolvedValue(emptyOverview);
  mockAdmin.healthRunMode.mockResolvedValue({ mode: 'off' });
  mockAdmin.leaveClock.mockResolvedValue({ ok: true, reply: 'PUGOK leave' });
  mockAdmin.abortMatch.mockResolvedValue({ ok: true });
  FakeSocket.all = [];
  vi.stubGlobal('WebSocket', FakeSocket);
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); history.replaceState(null, '', '/admin'); });

const row = async (name: string) => (await screen.findByText(name)).closest('li') as HTMLElement;

describe('the live board', () => {
  it('asks for the Test realm group for an admin only: a moderator never requests it', async () => {
    mockAdmin.live.mockResolvedValue({ ...board(), matches: [] });
    mockAdmin.testRealm.mockClear();
    mockAdmin.serverPasswords.mockClear();
    render(<AdminLive isAdmin={false} />);
    await screen.findByText('No match is running.');
    expect(mockAdmin.testRealm).not.toHaveBeenCalled();
    expect(mockAdmin.serverPasswords).not.toHaveBeenCalled();
    expect(screen.queryByText('Test realm', { exact: false })).toBeNull();
    cleanup();
    render(<AdminLive isAdmin />);
    await waitFor(() => expect(mockAdmin.testRealm).toHaveBeenCalled());
  });

  it('says so when nothing is running', async () => {
    mockAdmin.live.mockResolvedValue({ ...board(), matches: [] });
    render(<AdminLive isAdmin />);
    expect(await screen.findByText('No match is running.')).toBeTruthy();
  });

  it('shows the match line and one status per player', async () => {
    render(<AdminLive isAdmin />);
    const card = (await screen.findByText(/#81/)).closest('section') as HTMLElement;
    expect(card.textContent).toContain('Dallas');
    expect(card.textContent).toContain('412 - 380');
    expect(card.textContent).toContain('paused');
    expect((within(card).getByRole('link', { name: '#81' }) as HTMLAnchorElement).getAttribute('href')).toBe('/match/81');

    expect((await row('alice')).textContent).toContain('On the server');
    const alice = await row('alice');
    expect((within(alice).getByRole('link', { name: 'alice' }) as HTMLAnchorElement).getAttribute('href')).toBe('/admin/people/1');
    expect((within(alice).getByRole('link', { name: 'public profile' }) as HTMLAnchorElement).getAttribute('href')).toBe('/player/1');
    expect((await row('bob')).textContent).toContain('Dropped 0:42 ago');
    expect((await row('bob')).textContent).toContain('4:18 left');
    expect((await row('bob')).textContent).toMatch(/rejected by the file check at \d/);
    expect((await row('eve')).textContent).toContain('Never connected, 3:20 since the pop');
    expect((await row('eve')).textContent).toContain('not in a voice channel');
    expect((await row('frank')).textContent).toContain('2:20 of reconnect time left');
  });

  it('names the night mode look on the server, its layers on hover', async () => {
    mockAdmin.live.mockResolvedValue(board({ look: {
      title: 'Storm', preset: 'storm', at: '2026-09-21T20:05:00.000Z',
      layers: { time: 'night', weather: 'storm', moon: 'none', event: 'none', power: 'on' },
    } }));
    render(<AdminLive isAdmin />);
    const tag = await screen.findByText('Storm');
    expect(tag.getAttribute('title')).toContain('weather storm');
  });

  it('holds a dropped player\'s clock in one click, with no dialog in the way', async () => {
    render(<><AdminLive isAdmin /><ConfirmHost /></>);
    fireEvent.click(within(await row('bob')).getByRole('button', { name: 'Hold' }));
    await waitFor(() => expect(mockAdmin.leaveClock).toHaveBeenCalledWith(81, '2', 'hold'));
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it('adds five minutes', async () => {
    render(<AdminLive isAdmin />);
    fireEvent.click(within(await row('bob')).getByRole('button', { name: '+5 min' }));
    await waitFor(() => expect(mockAdmin.leaveClock).toHaveBeenCalledWith(81, '2', 'add', 300));
  });

  it('offers Release, and the ceiling, for a held clock', async () => {
    mockAdmin.live.mockResolvedValue(board({
      teamA: [player('2', 'bob', 'a', { kind: 'dropped', sinceS: 90, remainingS: 250, held: true, holdLeftS: 1700 })],
    }));
    render(<AdminLive isAdmin />);
    const bob = await row('bob');
    expect(bob.textContent).toContain('on hold');
    expect(bob.textContent).toContain('releases itself in 28:20');
    expect(within(bob).queryByRole('button', { name: 'Hold' })).toBeNull();
    fireEvent.click(within(bob).getByRole('button', { name: 'Release' }));
    await waitFor(() => expect(mockAdmin.leaveClock).toHaveBeenCalledWith(81, '2', 'release'));
  });

  it('asks, in the site\'s own dialog, before ending someone\'s time', async () => {
    render(<><AdminLive isAdmin /><ConfirmHost /></>);
    fireEvent.click(within(await row('bob')).getByRole('button', { name: 'End now' }));
    const dialog = await waitFor(() => screen.getByRole('alertdialog'));
    expect(dialog.textContent).toContain('End bob\'s reconnect time now?');
    expect(dialog.textContent).toContain('banned');
    expect(mockAdmin.leaveClock).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: 'End now' }));
    await waitFor(() => expect(mockAdmin.leaveClock).toHaveBeenCalledWith(81, '2', 'end'));
  });

  it('lets an admin grant time to someone who is connected but has used some', async () => {
    render(<AdminLive isAdmin />);
    fireEvent.click(within(await row('frank')).getByRole('button', { name: '+5 min' }));
    await waitFor(() => expect(mockAdmin.leaveClock).toHaveBeenCalledWith(81, '6', 'add', 300));
    expect(within(await row('alice')).queryByRole('button')).toBeNull();
  });

  it('disables the controls, and says why, on a server with an old plugin', async () => {
    mockAdmin.live.mockResolvedValue(board({ leaveControl: 'old_plugin' }));
    render(<AdminLive isAdmin />);
    const bob = await row('bob');
    for (const name of ['Hold', '+5 min', 'End now']) {
      expect((within(bob).getByRole('button', { name }) as HTMLButtonElement).disabled).toBe(true);
    }
    expect(screen.getByText(/older than 0\.3\.4/)).toBeTruthy();
    fireEvent.click(within(bob).getByRole('button', { name: 'Hold' }));
    expect(mockAdmin.leaveClock).not.toHaveBeenCalled();
  });

  it('disables the clock controls, and says why, on a match that was started in game', async () => {
    // The plugin runs no reconnect clock for a self-started match, so every
    // one of these buttons would come back PUGERR. Say so before it is pressed.
    mockAdmin.live.mockResolvedValue(board({ leaveTracking: false }));
    render(<AdminLive isAdmin />);
    const bob = await row('bob');
    for (const name of ['Hold', '+5 min', 'End now']) {
      expect((within(bob).getByRole('button', { name }) as HTMLButtonElement).disabled).toBe(true);
    }
    expect(screen.getByText(/started in game/)).toBeTruthy();
    fireEvent.click(within(bob).getByRole('button', { name: 'Hold' }));
    expect(mockAdmin.leaveClock).not.toHaveBeenCalled();
  });

  it('a booked game says it is booked, not started in game, and a ready-up reads as ready-up', async () => {
    // A tournament or scrim game has no went_live_at either, but the site
    // started it: the card must not call it self-started.
    mockAdmin.live.mockResolvedValue(board({ leaveTracking: false, bookingId: 3, state: 'live', phase: 'readyup' }));
    render(<AdminLive isAdmin />);
    const bob = await row('bob');
    expect((within(bob).getByRole('button', { name: 'Hold' }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(/A booked game/)).toBeTruthy();
    expect(screen.queryByText(/started in game/)).toBeNull();
    expect(screen.getByText('ready-up')).toBeTruthy();
  });

  it('locks only the row being acted on, so one stuck request cannot grey out the other Hold', async () => {
    // Two players dropped on one match is exactly when this matters: an rcon
    // call against a slow box takes up to its timeout, and for that whole
    // window the second player's clock is running with no button to stop it.
    mockAdmin.live.mockResolvedValue(board({
      teamA: [
        player('2', 'bob', 'a', { kind: 'dropped', sinceS: 42, remainingS: 258, held: false, holdLeftS: null }),
        player('3', 'carol', 'a', { kind: 'dropped', sinceS: 20, remainingS: 100, held: false, holdLeftS: null }),
      ],
      teamB: [],
    }));
    mockAdmin.leaveClock.mockReturnValue(new Promise(() => {}));
    render(<AdminLive isAdmin />);
    fireEvent.click(within(await row('bob')).getByRole('button', { name: 'Hold' }));
    await waitFor(() => expect(mockAdmin.leaveClock).toHaveBeenCalledWith(81, '2', 'hold'));
    expect((within(await row('bob')).getByRole('button', { name: 'Hold' }) as HTMLButtonElement).disabled).toBe(true);

    const carol = within(await row('carol')).getByRole('button', { name: 'Hold' }) as HTMLButtonElement;
    expect(carol.disabled).toBe(false);
    fireEvent.click(carol);
    await waitFor(() => expect(mockAdmin.leaveClock).toHaveBeenCalledWith(81, '3', 'hold'));
  });

  it('turns a countdown red at the threshold the admin feed warns at, not a number in the markup', async () => {
    // bob has 4:18 left: not low under the default 90 seconds, low under 300.
    mockAdmin.live.mockResolvedValue({ ...board(), lowAlertSeconds: 300 });
    render(<AdminLive isAdmin />);
    const bob = await row('bob');
    expect(bob.querySelector('.live-row__left.is-low')).toBeTruthy();
    expect(document.querySelector('.live-clock.is-low')).toBeTruthy();
  });

  it('never goes red when the warning is turned off', async () => {
    mockAdmin.live.mockResolvedValue({ ...board(), lowAlertSeconds: 0 });
    render(<AdminLive isAdmin />);
    const bob = await row('bob');
    expect(bob.querySelector('.live-row__left.is-low')).toBeNull();
    expect(document.querySelector('.live-clock.is-low')).toBeNull();
  });

  it('leaves the controls live while the plugin is merely unknown', async () => {
    // Only a server that has ANSWERED an old plugin greys these out. Unknown
    // is a match that has not been probed, and greying out is the failure that
    // costs a match; a button that explains itself when pressed does not.
    mockAdmin.live.mockResolvedValue(board({ leaveControl: 'unknown' }));
    render(<AdminLive isAdmin />);
    const bob = await row('bob');
    for (const name of ['Hold', '+5 min', 'End now']) {
      expect((within(bob).getByRole('button', { name }) as HTMLButtonElement).disabled).toBe(false);
    }
    expect(screen.queryByText(/older than 0\.3\.4/)).toBeNull();
    fireEvent.click(within(bob).getByRole('button', { name: 'Hold' }));
    await waitFor(() => expect(mockAdmin.leaveClock).toHaveBeenCalledWith(81, '2', 'hold'));
  });

  it('keeps the last board up when a re-fetch fails, still counting from when THAT board arrived', async () => {
    vi.useFakeTimers();
    try {
      render(<AdminLive isAdmin />);
      await vi.advanceTimersByTimeAsync(0);
      const line = () => (screen.getByText('bob').closest('li') as HTMLElement).textContent ?? '';
      expect(line()).toContain('4:18 left');

      mockAdmin.live.mockRejectedValue(new ApiError(500, 'boom'));
      FakeSocket.all[0].onmessage?.({ data: JSON.stringify({ event: 'refresh' }) });
      await vi.advanceTimersByTimeAsync(10_000);

      expect(screen.getByText(/Showing the last one that loaded/)).toBeTruthy();
      // Ten seconds on from the board that DID load, not restarted and not
      // frozen: the countdown an admin is watching must keep being true.
      expect(line()).toContain('4:08 left');
    } finally {
      vi.useRealTimers();
    }
  });

  it('puts a failure on the card it happened on', async () => {
    mockAdmin.leaveClock.mockRejectedValue(new ApiError(502, 'could not reach Dallas: rcon connect timeout'));
    render(<AdminLive isAdmin />);
    fireEvent.click(within(await row('bob')).getByRole('button', { name: 'Hold' }));
    const card = (await screen.findByText(/#81/)).closest('section') as HTMLElement;
    await waitFor(() => expect(within(card).getByText('could not reach Dallas: rcon connect timeout')).toBeTruthy());
  });

  it('keeps room for a sub action and builds nothing in it', async () => {
    render(<AdminLive isAdmin />);
    const bob = await row('bob');
    const slot = bob.querySelector('.live-row__sub') as HTMLElement;
    expect(slot).toBeTruthy();
    expect(slot.children).toHaveLength(0);
  });

  it('fetches again when the hub says refresh, and not for the spectator feed', async () => {
    render(<AdminLive isAdmin />);
    await screen.findByText(/#81/);
    expect(mockAdmin.live).toHaveBeenCalledTimes(1);
    FakeSocket.all[0].onmessage?.({ data: JSON.stringify({ event: 'live' }) });
    FakeSocket.all[0].onmessage?.({ data: JSON.stringify({ event: 'refresh' }) });
    await waitFor(() => expect(mockAdmin.live).toHaveBeenCalledTimes(2));
  });

  it('marks the card the admin feed linked to', async () => {
    history.replaceState(null, '', '/admin?live=81');
    render(<AdminLive isAdmin />);
    const card = (await screen.findByText(/#81/)).closest('section') as HTMLElement;
    expect(card.className).toContain('is-target');
  });

  // The bug this pins: the panels used to sit behind the board's own loading
  // gate, so a failing /api/admin/live took Abort, the servers, the queue and
  // the recent results down with it although their own request was fine.
  it('keeps the panels and Abort working when the board fails', async () => {
    mockAdmin.live.mockRejectedValue(new ApiError(500, 'boom'));
    mockAdmin.overview.mockResolvedValue({ ...emptyOverview, open: [openMatch()] });
    render(<><AdminLive isAdmin /><ConfirmHost /></>);
    expect(await screen.findByRole('heading', { name: 'Open matches' })).toBeTruthy();
    expect(screen.getByText(/Could not load the board/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Abort' }));
    const dialog = await waitFor(() => screen.getByRole('alertdialog'));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Abort match' }));
    await waitFor(() => expect(mockAdmin.abortMatch).toHaveBeenCalledWith(81, [], []));
  });

  it('keeps the board up when the panels below fail', async () => {
    mockAdmin.overview.mockRejectedValue(new ApiError(500, 'boom'));
    render(<AdminLive isAdmin />);
    await screen.findByText(/#81/);
    expect(screen.getByText(/Could not load the servers, queue and recent results/)).toBeTruthy();
    expect((await row('bob')).textContent).toContain('Dropped');
  });

  // Abort is the one control that ends a stuck match. It is on the card as
  // well now, with the same dialog.
  it('lists the open matches under the board, and aborts one after asking', async () => {
    mockAdmin.overview.mockResolvedValue({ ...emptyOverview, open: [openMatch()] });
    render(<><AdminLive isAdmin /><ConfirmHost /></>);
    const panel = (await screen.findByRole('heading', { name: 'Open matches' })).closest('.panel') as HTMLElement;
    expect(panel.textContent).toContain('7/8');
    expect(panel.textContent).toContain('connect 45.32.199.85:27015');
    fireEvent.click(within(panel).getByRole('button', { name: 'Abort' }));
    const dialog = await waitFor(() => screen.getByRole('alertdialog'));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Abort match' }));
    await waitFor(() => expect(mockAdmin.abortMatch).toHaveBeenCalledWith(81, [], []));
  });

  it('renders the servers, queue and recent results underneath', async () => {
    mockAdmin.overview.mockResolvedValue({
      ...emptyOverview,
      servers: [{ id: 1, name: 'Dallas', host: '1.2.3.4', port: 27015, status: 'live', enabled: 1, tvEnabled: 0, tvPort: null, tvPassword: null }],
      queue: [{ steamid: '9', name: 'queued', avatar: null }],
      recent: [{
        id: 42, campaign: 'no_mercy', teamAScore: 800, teamBScore: 600, winner: 'A',
        endedAt: '2026-09-21T18:00:00.000Z', forecast: null, pauses: [], readyups: [],
      }],
    });
    render(<AdminLive isAdmin />);
    expect(await screen.findByRole('heading', { name: 'Servers' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Queue' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Recent results' })).toBeTruthy();
    expect(screen.getByText('queued')).toBeTruthy();
    // Recent results are compact rows (they stack into cards on a phone, so
    // nothing scrolls sideways), each with its Void action.
    expect(document.querySelector('ul.rres')).toBeTruthy();
  });

  it('a moderator sees the servers without their controls', async () => {
    // same mocks as the admin render test in this file
    mockAdmin.overview.mockResolvedValue({
      ...emptyOverview,
      servers: [{ id: 1, name: 'Dallas', host: '1.2.3.4', port: 27015, status: 'live', enabled: 1, tvEnabled: 0, tvPort: null, tvPassword: null }],
    });
    render(<AdminLive isAdmin={false} />);
    await screen.findByText('Servers');
    expect(screen.queryByRole('button', { name: 'Take out' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Set idle' })).toBeNull();
    expect(screen.getByText('in pool')).toBeTruthy();
  });

  it('a moderator gets no restart, SourceTV, log signing or admin sync controls, but keeps the rescue ones', async () => {
    mockAdmin.overview.mockResolvedValue({
      ...emptyOverview,
      servers: [{
        id: 1, name: 'Dallas', host: '1.2.3.4', port: 27015, status: 'live', enabled: 1, tvEnabled: 1, tvPort: 27020, tvPassword: 'tv',
        restartAfterMatch: 1,
        logAuth: { mode: 'log', hasSecret: true, counters: { ok: 1, missing: 0, badMac: 0, replay: 0, lastOkAt: null, lastFailAt: null, lastFail: null } },
      }],
      queue: [{ steamid: '9', name: 'queued', avatar: null }],
    });
    render(<AdminLive isAdmin={false} />);
    await screen.findByText('Servers');
    await screen.findByText('queued');
    // Restart after match: the value, no toggle.
    expect(screen.queryByRole('button', { name: 'Turn off' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Turn on' })).toBeNull();
    // SourceTV: no port or password fields, no Save.
    expect(screen.queryByLabelText('SourceTV port for Dallas')).toBeNull();
    expect(screen.queryByLabelText('SourceTV password for Dallas')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
    // Log signing: the mode, no select and no re-push.
    expect(screen.queryByLabelText('Log signing mode for Dallas')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Push again' })).toBeNull();
    expect(screen.getByText('log')).toBeTruthy();
    // Admin sync.
    expect(screen.queryByRole('button', { name: 'Push admins to servers' })).toBeNull();
    // Rescue controls stay: Hold on a dropped player's clock, Remove from the queue.
    expect(within(await row('bob')).getByRole('button', { name: 'Hold' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Remove' })).toBeTruthy();
  });

  it('opens the chat drawer from a server row and from ?chat=', async () => {
    // same overview mock as the other render tests, one server with id 1
    mockAdmin.overview.mockResolvedValue({
      ...emptyOverview,
      servers: [{ id: 1, name: 'Dallas', host: '1.2.3.4', port: 27015, status: 'live', enabled: 1, tvEnabled: 0, tvPort: null, tvPassword: null }],
    });
    mockMod.chatServers.mockResolvedValue({ servers: [{ id: 1, name: 'Dallas', state: 'match', lastAt: null }] });
    mockMod.chatLines.mockResolvedValue({ server: { id: 1, name: 'Dallas' }, lines: [] });
    render(<AdminLive isAdmin />);
    fireEvent.click((await screen.findAllByRole('button', { name: 'Chat' }))[0]);
    expect(await screen.findByRole('complementary', { name: 'Server chat' })).toBeTruthy();
  });
});

describe('the match-lifecycle controls', () => {
  const noShow = { extraMinutes: 0, deadlineS: 190, applies: true, canExtend: true, why: null };

  it('shows each never-connected row the time left to the no-show deadline', async () => {
    mockAdmin.live.mockResolvedValue(board({
      noShow,
      teamB: [player('5', 'eve', 'b', { kind: 'never_connected', sincePopS: 200, deadlineS: 190 })],
    }));
    render(<AdminLive isAdmin />);
    expect((await row('eve')).textContent).toMatch(/3:10 to the no-show deadline/);
  });

  it('+5 min moves the whole match\'s deadline, one click, no dialog', async () => {
    mockAdmin.live.mockResolvedValue(board({ noShow }));
    mockAdmin.noShowExtend.mockResolvedValue({ ok: true, extraMinutes: 5 });
    render(<AdminLive isAdmin />);
    const card = (await screen.findByText(/#81/)).closest('section') as HTMLElement;
    expect(card.textContent).toMatch(/No-show deadline in 3:10/);
    const plus = within(card).getAllByRole('button', { name: '+5 min' }).find((b) => b.closest('.live-card__noshow'))!;
    fireEvent.click(plus);
    await waitFor(() => expect(mockAdmin.noShowExtend).toHaveBeenCalledWith(81));
  });

  it('greys +5 min out with the reason once the deadline is as late as it goes', async () => {
    mockAdmin.live.mockResolvedValue(board({ noShow: { ...noShow, extraMinutes: 30, canExtend: false, why: 'the most it can move' } }));
    render(<AdminLive isAdmin />);
    const card = (await screen.findByText(/#81/)).closest('section') as HTMLElement;
    const plus = within(card).getAllByRole('button', { name: '+5 min' }).find((b) => b.closest('.live-card__noshow')) as HTMLButtonElement;
    expect(plus.disabled).toBe(true);
    expect(plus.title).toBe('the most it can move');
    expect(card.textContent).toContain('30 minutes added');
  });

  it('has no +5 min line when the rule does not apply', async () => {
    mockAdmin.live.mockResolvedValue(board({ noShow: { ...noShow, applies: false } }));
    render(<AdminLive isAdmin />);
    const card = (await screen.findByText(/#81/)).closest('section') as HTMLElement;
    expect(card.querySelector('.live-card__noshow')).toBeNull();
  });

  it('aborts from the card, leaving out of the queue whoever is ticked', async () => {
    render(<><AdminLive isAdmin /><ConfirmHost /></>);
    const card = (await screen.findByText(/#81/)).closest('section') as HTMLElement;
    fireEvent.click(within(card).getByRole('button', { name: 'Abort' }));
    const dialog = await waitFor(() => screen.getByRole('alertdialog'));
    expect(within(dialog).queryByText(/no-show penalties/)).toBeNull();
    // A leave-out box and an "abandoned the match" box per player.
    expect(within(dialog).getAllByRole('checkbox')).toHaveLength(8);
    fireEvent.click(within(dialog).getByRole('checkbox', { name: /Leave bob out/ }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Abort match' }));
    await waitFor(() => expect(mockAdmin.abortMatch).toHaveBeenCalledWith(81, ['2'], []));
  });

  it('aborts from the card charging whoever is ticked as having abandoned it, and shows the route\'s message', async () => {
    const message = 'Aborted as an abandon by bob: abandon ban and rating loss for each, nobody else rated.';
    mockAdmin.abortMatch.mockResolvedValue({ ok: true, message });
    render(<><AdminLive isAdmin /><ConfirmHost /></>);
    const card = (await screen.findByText(/#81/)).closest('section') as HTMLElement;
    fireEvent.click(within(card).getByRole('button', { name: 'Abort' }));
    const dialog = await waitFor(() => screen.getByRole('alertdialog'));
    expect(dialog.textContent).toContain('the result stands for the leading team');
    fireEvent.click(within(dialog).getByRole('checkbox', { name: 'bob abandoned the match (abandon ban and rating loss)' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Abort match' }));
    await waitFor(() => expect(mockAdmin.abortMatch).toHaveBeenCalledWith(81, [], ['2']));
    expect(await screen.findByText(`#81: ${message}`)).toBeTruthy();
  });

  it('aborts a booking game from the card as one: no leave-out boxes, and the route\'s message stays up after the card goes', async () => {
    const message = 'This was a booking game: it is aborted and the booking continues on its server.';
    mockAdmin.live.mockResolvedValue(board({ bookingId: 5 }));
    mockAdmin.abortMatch.mockImplementation(async () => {
      // The reload after the abort no longer has the match, so its card goes.
      mockAdmin.live.mockResolvedValue({ ...board(), matches: [] });
      return { ok: true, message };
    });
    render(<><AdminLive isAdmin /><ConfirmHost /></>);
    const card = (await screen.findByText(/#81/)).closest('section') as HTMLElement;
    fireEvent.click(within(card).getByRole('button', { name: 'Abort' }));
    const dialog = await waitFor(() => screen.getByRole('alertdialog'));
    expect(dialog.textContent).toContain('the booking keeps its server and carries on');
    expect(within(dialog).queryAllByRole('checkbox')).toHaveLength(0);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Abort match' }));
    await waitFor(() => expect(mockAdmin.abortMatch).toHaveBeenCalledWith(81, [], []));
    expect(await screen.findByText('No match is running.')).toBeTruthy();
    expect(screen.getByText(`#81: ${message}`)).toBeTruthy();
  });

  it('aborts from the Open matches table with the same leave-out boxes', async () => {
    mockAdmin.overview.mockResolvedValue({ ...emptyOverview, open: [openMatch()] });
    render(<><AdminLive isAdmin /><ConfirmHost /></>);
    const panel = (await screen.findByRole('heading', { name: 'Open matches' })).closest('.panel') as HTMLElement;
    fireEvent.click(within(panel).getByRole('button', { name: 'Abort' }));
    const dialog = await waitFor(() => screen.getByRole('alertdialog'));
    fireEvent.click(within(dialog).getByRole('checkbox', { name: /Leave alice out/ }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Abort match' }));
    await waitFor(() => expect(mockAdmin.abortMatch).toHaveBeenCalledWith(81, ['1'], []));
  });

  it('cancels a pop from the queue panel, leaving out whoever is ticked', async () => {
    mockAdmin.overview.mockResolvedValue({
      ...emptyOverview,
      lobbies: [{
        id: 'lob_x_1', phase: 'map_vote', deadline: 0,
        players: [{ steamid: '11', name: 'ann', avatar: null, ready: true }, { steamid: '12', name: 'cheater', avatar: null, ready: true }],
      }],
    });
    mockAdmin.cancelPop.mockResolvedValue({ ok: true });
    render(<><AdminLive isAdmin /><ConfirmHost /></>);
    const panel = (await screen.findByRole('heading', { name: 'Queue' })).closest('.panel') as HTMLElement;
    expect(panel.textContent).toContain('Campaign vote');
    fireEvent.click(within(panel).getByRole('button', { name: 'Cancel pop' }));
    const dialog = await waitFor(() => screen.getByRole('alertdialog'));
    fireEvent.click(within(dialog).getByRole('checkbox', { name: /Leave cheater out/ }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel pop' }));
    await waitFor(() => expect(mockAdmin.cancelPop).toHaveBeenCalledWith('lob_x_1', ['12']));
  });
});

describe('the live board: health-run scoring', () => {
  const hr = (over: Partial<NonNullable<LiveBoard['matches'][number]['healthRun']>> = {}) => ({
    eligible: true, picked: false, rule: 'std' as const, locked: false, canChange: true, why: null,
    by: null, byName: null, at: null, ...over,
  });

  it('a forming match in selected can be picked; the press goes to the API', async () => {
    mockAdmin.live.mockResolvedValue({ ...board({ state: 'configuring', phase: null, healthRun: hr() }), healthRunMode: 'selected' });
    mockAdmin.setHealthRunPick.mockResolvedValue({ ok: true, picked: true });
    render(<AdminLive isAdmin={false} />);
    const pick = await screen.findByRole('button', { name: 'Pick for health-run' });
    expect(screen.getByTestId('hr-pick').textContent).toMatch(/Stock scoring/);
    fireEvent.click(pick);
    await waitFor(() => expect(mockAdmin.setHealthRunPick).toHaveBeenCalledWith(81, true));
  });

  it('a picked match shows who picked it and offers unpick', async () => {
    mockAdmin.live.mockResolvedValue({ ...board({ state: 'configuring', phase: null, healthRun: hr({ picked: true, rule: 'hr2', byName: 'mallory' }) }), healthRunMode: 'selected' });
    render(<AdminLive isAdmin={false} />);
    expect(await screen.findByRole('button', { name: 'Unpick health-run' })).toBeTruthy();
    expect(screen.getByTestId('hr-pick').textContent).toMatch(/Health-run scoring \(picked by mallory\)/);
  });

  it('once sent to the server it is locked: no button, and it says so', async () => {
    mockAdmin.live.mockResolvedValue({ ...board({ healthRun: hr({ picked: true, rule: 'hr2', locked: true, canChange: false, why: 'Locked' }) }), healthRunMode: 'selected' });
    render(<AdminLive isAdmin={false} />);
    await waitFor(() => expect(screen.getByTestId('hr-pick').textContent).toMatch(/locked, sent to the server/));
    expect(screen.queryByRole('button', { name: /health-run/ })).toBeNull();
  });

  it('a disabled pick says why; the setting off hides it altogether', async () => {
    mockAdmin.live.mockResolvedValue({ ...board({ state: 'configuring', phase: null, healthRun: hr({ rule: 'hr2', canChange: false, why: 'Every PUG uses health-run scoring (setting: All PUGs), so there is nothing to pick.' }) }), healthRunMode: 'all_pugs' });
    const a = render(<AdminLive isAdmin={false} />);
    const btn = await screen.findByRole('button', { name: 'Pick for health-run' }) as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
    expect(screen.getByTestId('hr-pick').textContent).toMatch(/nothing to pick/);
    a.unmount();
    mockAdmin.live.mockResolvedValue({ ...board({ state: 'configuring', phase: null, healthRun: hr({ canChange: false, why: 'off' }) }), healthRunMode: 'off' });
    render(<AdminLive isAdmin={false} />);
    await screen.findByText('alice');
    expect(screen.queryByTestId('hr-pick')).toBeNull();
  });

  it('the setting follows the refreshed board: changed elsewhere, the board shows it without a reload', async () => {
    mockAdmin.live.mockResolvedValue({ ...board(), healthRunMode: 'selected' });
    render(<AdminLive isAdmin={false} />);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Selected matches (staff pick)' }).getAttribute('aria-pressed')).toBe('true'));
    mockAdmin.live.mockResolvedValue({ ...board(), healthRunMode: 'off' });
    for (const s of FakeSocket.all) s.onmessage?.({ data: JSON.stringify({ event: 'refresh' }) });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Off' }).getAttribute('aria-pressed')).toBe('true'));
    // A click on the position shown is still sent, and the answer shown.
    mockAdmin.setHealthRunMode.mockResolvedValue({ mode: 'off' });
    fireEvent.click(screen.getByRole('button', { name: 'Off' }));
    await waitFor(() => expect(mockAdmin.setHealthRunMode).toHaveBeenCalledWith('off'));
  });

  it('a moderator sees the setting on the board', async () => {
    mockAdmin.live.mockResolvedValue({ ...board(), healthRunMode: 'off' });
    render(<AdminLive isAdmin={false} />);
    expect(await screen.findByRole('button', { name: 'Selected matches (staff pick)' })).toBeTruthy();
  });
});

describe('the live board: health-run picks before a match exists', () => {
  const lobbyHr = (over = {}) => ({ picked: false, source: null, by: null, byName: null, at: null, rule: 'std' as const, canChange: true, why: null, ...over });
  const lobby = (hr: ReturnType<typeof lobbyHr>) => ({
    id: 'lob_x_1', phase: 'ready_check' as const, deadline: Date.now() + 60_000,
    players: [{ steamid: '1', name: 'alice', avatar: null, ready: false }], healthRun: hr,
  });
  const nextOff = { on: false, by: null, byName: null, at: null, canChange: true, why: null };

  it('a pop can be picked on its Queue row', async () => {
    mockAdmin.overview.mockResolvedValue({ ...emptyOverview, lobbies: [lobby(lobbyHr())], healthRunNext: nextOff });
    mockAdmin.setLobbyHealthRun.mockResolvedValue({ ok: true, picked: true });
    render(<AdminLive isAdmin={false} />);
    const row = await screen.findByTestId('lobby-hr-pick');
    fireEvent.click(within(row).getByRole('button', { name: 'Pick for health-run' }));
    await waitFor(() => expect(mockAdmin.setLobbyHealthRun).toHaveBeenCalledWith('lob_x_1', true));
  });

  it('a pop that took the one-shot says so and can be unpicked', async () => {
    mockAdmin.overview.mockResolvedValue({ ...emptyOverview, lobbies: [lobby(lobbyHr({ picked: true, source: 'next', byName: 'mallory', rule: 'hr2' }))], healthRunNext: nextOff });
    render(<AdminLive isAdmin={false} />);
    const row = await screen.findByTestId('lobby-hr-pick');
    expect(row.textContent).toMatch(/from Next PUG by mallory/);
    expect(within(row).getByRole('button', { name: 'Unpick health-run' })).toBeTruthy();
  });

  it('the setting off hides the pop control', async () => {
    mockAdmin.overview.mockResolvedValue({ ...emptyOverview, lobbies: [lobby(lobbyHr({ canChange: false, why: 'Health-run scoring is off.' }))], healthRunNext: { ...nextOff, canChange: false, why: 'Health-run scoring is off.' } });
    render(<AdminLive isAdmin={false} />);
    await screen.findByTestId('hr-next');
    expect(screen.queryByTestId('lobby-hr-pick')).toBeNull();
    expect((within(screen.getByTestId('hr-next')).getByRole('button') as HTMLButtonElement).disabled).toBe(true);
  });

  it('the one-shot toggle sets and shows Next PUG is health-run', async () => {
    mockAdmin.overview.mockResolvedValue({ ...emptyOverview, healthRunNext: nextOff });
    mockAdmin.setHealthRunNext.mockResolvedValue({ ...nextOff, on: true });
    const a = render(<AdminLive isAdmin={false} />);
    const box = await screen.findByTestId('hr-next');
    fireEvent.click(within(box).getByRole('button', { name: 'Next PUG is health-run' }));
    await waitFor(() => expect(mockAdmin.setHealthRunNext).toHaveBeenCalledWith(true));
    a.unmount();
    mockAdmin.overview.mockResolvedValue({ ...emptyOverview, healthRunNext: { ...nextOff, on: true, byName: 'mallory' } });
    render(<AdminLive isAdmin={false} />);
    const set = await screen.findByTestId('hr-next');
    await waitFor(() => expect(set.textContent).toMatch(/Next PUG is health-run.*set by mallory/));
    expect(within(set).getByRole('button', { name: 'Clear' })).toBeTruthy();
  });
});
