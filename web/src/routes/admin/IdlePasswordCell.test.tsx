import { describe, it, expect, afterEach, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import { adminApi } from '../../api';
import { IdlePasswordCell, MASK } from './IdlePasswordCell';
import { AdminServersPanel } from './MatchPanels';
import type { AdminOverview } from '../../api';

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('IdlePasswordCell', () => {
  it('is masked until Show, and Hide masks it again', () => {
    render(<IdlePasswordCell serverId={1} name="Dallas" value="riverGate" onSaved={() => {}} />);
    expect(screen.getByText(MASK)).toBeTruthy();
    expect(screen.queryByText('riverGate')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Show the join password for Dallas' }));
    expect(screen.getByText('riverGate')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Hide the join password for Dallas' }));
    expect(screen.queryByText('riverGate')).toBeNull();
  });

  it('says not set when the site holds none', () => {
    render(<IdlePasswordCell serverId={1} name="Dallas" value={null} onSaved={() => {}} />);
    expect(screen.getByText('not set')).toBeTruthy();
  });

  it('edits in a password field, refuses a bad value before sending, and shows the server\'s note after a save', async () => {
    const save = vi.spyOn(adminApi, 'serverIdlePassword').mockResolvedValue({ ok: true, applied: false, note: 'Saved. Not set on the box now (match #3 is live on it); it is set when the server is next released.' });
    const onSaved = vi.fn();
    render(<IdlePasswordCell serverId={4} name="Dallas" value="old" onSaved={onSaved} />);
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    const input = screen.getByLabelText('Join password for Dallas') as HTMLInputElement;
    expect(input.type).toBe('password');
    fireEvent.input(input, { target: { value: 'has space' } });
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(/3 to 32 characters/)).toBeTruthy();
    fireEvent.input(input, { target: { value: 'newOne-2' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(screen.getByText(/it is set when the server is next released/)).toBeTruthy());
    expect(save).toHaveBeenCalledWith(4, 'newOne-2');
    expect(onSaved).toHaveBeenCalled();
  });
});

describe('the Servers table column', () => {
  const server: AdminOverview['servers'][number] = {
    id: 4, name: 'Riverside #4', host: '66.59.208.5', port: 27016, status: 'idle', enabled: 1,
    tvPort: null, tvPassword: null, tvEnabled: 0, restartAfterMatch: 1, practice: null,
  };
  it('is drawn for an admin with the passwords, and not at all for a moderator', () => {
    render(<AdminServersPanel busy={false} run={async () => {}} servers={[server]} passwords={new Map([[4, 'secretx']])} />);
    expect(screen.getByText('Join password')).toBeTruthy();
    expect(screen.getByText(MASK)).toBeTruthy();
    cleanup();
    render(<AdminServersPanel busy={false} run={async () => {}} servers={[server]} canManage={false} passwords={new Map([[4, 'secretx']])} />);
    expect(screen.queryByText('Join password')).toBeNull();
    expect(screen.queryByText(MASK)).toBeNull();
  });
});
