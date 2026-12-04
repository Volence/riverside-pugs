import { describe, it, expect, afterEach, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import { AdminVault, stateOf } from './AdminVault';
import type { VaultAdminFile } from '../vaultApi';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const FILE: VaultAdminFile = {
  id: 7, code: 'pack1', filename: 'test_pack.vpk', title: '', memo: '', bytes: 2048, sha256: 'cd'.repeat(32),
  uploaded: true, uploadedAt: '2026-12-04T10:00:00.000Z', when: '', where: '', expiresAt: null,
  enabled: true, live: true, everyone: false, grantMods: false, grantCasters: false,
  createdBy: '1', createdAt: '', updatedAt: '', named: 3, signed: 2, downloaded: 2, haveCurrent: { have: 1, of: 3 },
};

const PEOPLE = [
  { steamid: '76561190000000001', name: 'Zoey', via: 'named', signedAt: '2026-12-04T11:00:00.000Z', typedName: 'Zoey', downloadedAt: '2026-12-04T11:01:00.000Z', downloads: 1, current: true },
  { steamid: '76561190000000002', name: 'Bill', via: 'named', signedAt: '2026-12-04T09:00:00.000Z', typedName: 'Bill', downloadedAt: '2026-12-04T09:01:00.000Z', downloads: 1, current: false },
  { steamid: '76561190000000003', name: 'Louis', via: 'named', signedAt: null, typedName: null, downloadedAt: null, downloads: 0, current: false },
];

describe('Setup > Vault', () => {
  it('lists files, opens one, and says who has the current file', async () => {
    const calls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      calls.push(`${init?.method ?? 'GET'} ${url}`);
      if (url === '/api/admin/vault') return new Response(JSON.stringify({ files: [FILE], storage: 'r2', maxUploadBytes: 1 << 30 }));
      if (url === '/api/admin/vault/7') return new Response(JSON.stringify({ file: FILE, people: PEOPLE }));
      if (url === '/api/admin/vault/7/access') return new Response(JSON.stringify({ file: FILE, people: PEOPLE.slice(0, 2) }));
      return new Response('{}', { status: 404 });
    }));
    render(<AdminVault />);
    fireEvent.click(await screen.findByText('pack1'));
    expect(screen.getByText('1 of 3')).toBeTruthy();
    // Bill downloaded before the latest upload: an old file.
    expect(await screen.findByText('1 of 3 named players have the current file.', { exact: false })).toBeTruthy();
    expect(screen.getByText('old file')).toBeTruthy();
    fireEvent.click(screen.getAllByText('Remove')[2]);
    await waitFor(() => expect(calls).toContain('POST /api/admin/vault/7/access'));
  });

  it('names a file\'s state', () => {
    expect(stateOf({ ...FILE, uploaded: false })).toBe('No file yet');
    expect(stateOf({ ...FILE, enabled: false })).toBe('Off');
    expect(stateOf({ ...FILE, live: false })).toBe('Expired');
    expect(stateOf(FILE)).toBe('Live');
  });
});
