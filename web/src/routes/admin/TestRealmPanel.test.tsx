import { describe, it, expect, afterEach, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/preact';
import { adminApi, type TestRealmBoard } from '../../api';
import { TestRealmPanel, agoShort, ignoredText } from './TestRealmPanel';

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const NOW = Date.parse('2026-12-04T12:00:30Z');

describe('test realm counter text', () => {
  it('counts and says how long ago, in seconds under a minute', () => {
    expect(ignoredText({ ignored: { count: 1204, lastAt: '2026-12-04T12:00:18Z' } }, NOW)).toBe('Ignored 1,204 lines, last 12 s ago.');
    expect(ignoredText({ ignored: { count: 1, lastAt: '2026-12-04T11:55:30Z' } }, NOW)).toBe('Ignored 1 line, last 5 min ago.');
    expect(ignoredText({ ignored: { count: 0, lastAt: null } }, NOW)).toBe('Nothing received since the site last started.');
    expect(agoShort(null, NOW)).toBe('');
  });
});

describe('TestRealmPanel', () => {
  const board: TestRealmBoard = {
    servers: [{ id: 8, name: 'Riverside #8', host: '154.13.94.213', port: 27016, status: 'idle', retired: 1, ignored: { count: 3, lastAt: new Date().toISOString() } }],
    candidates: [{ id: 1, name: 'Dallas', host: '45.32.199.85', port: 27015, retired: 0, enabled: 1 }],
  };

  it('lists each test realm with its badge, status and counter, and offers the others to mark', async () => {
    vi.spyOn(adminApi, 'testRealm').mockResolvedValue(board);
    render(<TestRealmPanel nudge={0} />);
    await waitFor(() => expect(screen.getByText('Riverside #8', { exact: false })).toBeTruthy());
    expect(screen.getByText('Test realm', { selector: '.test-realm__badge' })).toBeTruthy();
    expect(screen.getByText('retired')).toBeTruthy();
    expect(screen.getByText(/^Ignored 3 lines, last \d+ s ago\.$/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Turn off' })).toBeTruthy();
    expect(screen.getByRole('option', { name: 'Dallas (45.32.199.85:27015), in pool' })).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Mark' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('says so when no server is a test realm', async () => {
    vi.spyOn(adminApi, 'testRealm').mockResolvedValue({ servers: [], candidates: board.candidates });
    render(<TestRealmPanel nudge={0} />);
    await waitFor(() => expect(screen.getByText('No server is a test realm.')).toBeTruthy());
  });
});
