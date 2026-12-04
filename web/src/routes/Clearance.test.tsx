import { describe, it, expect, afterEach, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import { Clearance, fileSize, missingLine } from './Clearance';
import type { VaultFile } from './vaultApi';
import type { Session } from '../hooks/useLiveState';

const ACTIVE = { kind: 'active', me: { steamid: '76561190000000001', name: 'Zoey' } } as unknown as Session;

const FILE: VaultFile = {
  code: '0xabc', filename: 'test_pack.vpk', title: '', memo: '', bytes: 1536, sha256: 'ab'.repeat(32),
  when: '', where: '', expiresAt: null, signed: null, downloadedAt: null,
  uploadedAt: '2026-12-04T09:00:00.000Z', revised: false,
};

afterEach(() => { cleanup(); vi.unstubAllGlobals(); localStorage.clear(); });

/** fetch stub: a table of path -> [status, body]; POSTs go to `onPost`. */
function stub(routes: Record<string, [number, unknown]>, onPost?: (url: string, body: unknown) => [number, unknown]) {
  const fn = vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === 'POST' && onPost) {
      const [s, b] = onPost(url, JSON.parse(String(init.body)));
      return new Response(JSON.stringify(b), { status: s });
    }
    const [s, b] = routes[url] ?? [404, { error: 'not found' }];
    return new Response(JSON.stringify(b), { status: s });
  });
  vi.stubGlobal('fetch', fn);
  return fn;
}

function tickAllAndSign(name = 'Zoey') {
  for (const box of screen.getAllByRole('checkbox')) fireEvent.click(box);
  fireEvent.input(screen.getByRole('textbox'), { target: { value: name } });
}

describe('the clearance vault page', () => {
  it('signed out: the cover with a login button and no file list, and asks the server nothing', () => {
    const f = stub({});
    render(<Clearance session={{ kind: 'anonymous' }} />);
    const login = screen.getByText('Present credentials') as HTMLAnchorElement;
    expect(login.getAttribute('href')).toBe('/auth/steam?next=%2Fclearance');
    expect(screen.queryByText(/Form CEDA-7/)).toBeNull();
    expect(f).not.toHaveBeenCalled();
  });

  it('a deep link signed out returns to that file after login', () => {
    stub({});
    render(<Clearance code="0xabc" session={{ kind: 'anonymous' }} />);
    expect((screen.getByText('Present credentials') as HTMLAnchorElement).getAttribute('href')).toBe('/auth/steam?next=%2Fclearance%2F0xabc');
  });

  it('cleared for nothing: the deadpan memo, with no counts', async () => {
    stub({ '/api/vault': [200, { files: [] }] });
    render(<Clearance session={ACTIVE} />);
    expect(await screen.findByText('No material is currently released to you.')).toBeTruthy();
  });

  it('a code that is missing or not yours: the same no-record memo', async () => {
    stub({});
    render(<Clearance code="0xnope" session={ACTIVE} />);
    expect(await screen.findByText('No Record Found')).toBeTruthy();
    expect(screen.queryByText(/Form CEDA-7/)).toBeNull();
  });

  it('a cleared file: download locked, the button says what is missing, then signing unlocks it', async () => {
    const posts: unknown[] = [];
    stub({ '/api/vault': [200, { files: [FILE] }] }, (url, body) => {
      posts.push([url, body]);
      return [200, { file: { ...FILE, signed: { name: 'Zoey', at: '2026-12-04T10:00:00Z' } } }];
    });
    render(<Clearance session={ACTIVE} />);
    await screen.findByText('Form CEDA-7: Non-Disclosure Agreement');
    expect(screen.queryByText('Download test_pack.vpk')).toBeNull();
    expect(screen.getByRole('button', { name: 'Tick boxes 1, 2 and 3 to continue' })).toBeTruthy();

    const boxes = screen.getAllByRole('checkbox');
    fireEvent.click(boxes[0]);
    fireEvent.click(boxes[1]);
    expect((screen.getByRole('button', { name: 'Tick box 3 to continue' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(boxes[2]);
    expect((screen.getByRole('button', { name: 'Type your name to sign' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.input(screen.getByRole('textbox'), { target: { value: 'Zoey' } });
    fireEvent.click(screen.getByRole('button', { name: 'Sign and submit to CEDA' }));

    const link = await screen.findByText('Download test_pack.vpk') as HTMLAnchorElement;
    expect(link.getAttribute('href')).toBe('/api/vault/0xabc/download');
    expect(posts).toEqual([['/api/vault/0xabc/sign', { name: 'Zoey', agree: [true, true, true] }]]);
    expect(screen.getByText('1.5 KB')).toBeTruthy();
    expect(screen.queryAllByRole('checkbox')).toHaveLength(0);
  });

  it('box 3 reads as required', async () => {
    stub({ '/api/vault': [200, { files: [FILE] }] });
    render(<Clearance session={ACTIVE} />);
    expect(await screen.findByText(/Yes, this box is required too/)).toBeTruthy();
  });

  it('an already signed file shows the download at once, with when and where when set', async () => {
    stub({ '/api/vault/0xabc': [200, { file: { ...FILE, signed: { name: 'Z', at: '2026-12-04T10:00:00Z' }, when: 'Sat 9pm', where: 'Dallas #1' } }] });
    render(<Clearance code="0xabc" session={ACTIVE} />);
    expect(await screen.findByText('Download test_pack.vpk')).toBeTruthy();
    expect(screen.getByText('Sat 9pm')).toBeTruthy();
    expect(screen.getByText('Dallas #1')).toBeTruthy();
  });

  it('a copy older than the current upload: REVISED stamp, the revision date, and the button says revised', async () => {
    const SIGNED = { name: 'Z', at: '2026-12-01T10:00:00Z' };
    stub({ '/api/vault/0xabc': [200, { file: { ...FILE, signed: SIGNED, downloadedAt: '2026-12-02T10:00:00.000Z', uploadedAt: '2026-12-03T10:00:00.000Z', revised: true } }] });
    render(<Clearance code="0xabc" session={ACTIVE} />);
    expect(await screen.findByText('Revised', { selector: '.clr-stamp' })).toBeTruthy();
    expect(screen.getByText(/This material was revised on .*\. Download it again\./)).toBeTruthy();
    const btn = screen.getByText('Download revised file') as HTMLAnchorElement;
    expect(btn.getAttribute('href')).toBe('/api/vault/0xabc/download');
    // No re-signing: the form stays signed.
    expect(screen.queryAllByRole('checkbox')).toHaveLength(0);
    fireEvent.click(btn);
    expect(screen.queryByText('Download revised file')).toBeNull();
    expect(screen.queryByText(/This material was revised/)).toBeNull();
  });

  it('never downloaded, or downloaded the current copy: no REVISED stamp', async () => {
    const SIGNED = { name: 'Z', at: '2026-12-01T10:00:00Z' };
    stub({ '/api/vault': [200, { files: [
      { ...FILE, code: 'a1', signed: SIGNED },
      { ...FILE, code: 'b2', signed: SIGNED, downloadedAt: '2026-12-04T10:00:00.000Z' },
    ] }] });
    render(<Clearance session={ACTIVE} />);
    expect(await screen.findAllByText('Download test_pack.vpk')).toHaveLength(2);
    expect(screen.queryByText(/revised/i)).toBeNull();
  });

  it('a signed file is folded by default: download and steps shown, memo and form hidden, one footer', async () => {
    const SIGNED = { name: 'Zoey', at: '2026-12-01T10:00:00Z' };
    stub({ '/api/vault': [200, { files: [
      { ...FILE, code: 'a1', signed: SIGNED, memo: 'Secret memo text.' },
      { ...FILE, code: 'b2' },
    ] }] });
    render(<Clearance session={ACTIVE} />);
    await screen.findByText('Show full document');
    // The signed one: folded.
    expect(screen.queryByText('Secret memo text.')).toBeNull();
    expect(screen.getAllByText('Download test_pack.vpk')).toHaveLength(1);
    expect(screen.getByText('Close Left 4 Dead.')).toBeTruthy();
    expect(screen.getByText(/Signed by/)).toBeTruthy();
    // The unsigned one: the full document and its form, no toggle.
    expect(screen.getAllByText('Form CEDA-7: Non-Disclosure Agreement')).toHaveLength(1);
    expect(screen.getAllByRole('checkbox')).toHaveLength(3);
    expect(screen.getAllByRole('button', { name: /full document|Hide document/ })).toHaveLength(1);
    expect(document.querySelectorAll('.clr-foot')).toHaveLength(1);
  });

  it('Show full document unfolds it, Hide document folds it, and the browser remembers', async () => {
    const SIGNED = { name: 'Zoey', at: '2026-12-01T10:00:00Z' };
    stub({ '/api/vault/a1': [200, { file: { ...FILE, code: 'a1', signed: SIGNED, memo: 'Secret memo text.' } }] });
    const first = render(<Clearance code="a1" session={ACTIVE} />);
    const show = await screen.findByRole('button', { name: 'Show full document' });
    expect(show.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(show);
    expect(screen.getByText('Secret memo text.')).toBeTruthy();
    expect(screen.getByText('Form CEDA-7: Non-Disclosure Agreement')).toBeTruthy();
    const hide = screen.getByRole('button', { name: 'Hide document' });
    expect(hide.getAttribute('aria-expanded')).toBe('true');
    expect(document.getElementById(hide.getAttribute('aria-controls')!)).toBeTruthy();
    expect(screen.getByText('Download test_pack.vpk')).toBeTruthy();
    first.unmount();
    // Unfolded survives a reload in this browser.
    const second = render(<Clearance code="a1" session={ACTIVE} />);
    expect(await screen.findByText('Secret memo text.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Hide document' }));
    expect(screen.queryByText('Secret memo text.')).toBeNull();
    second.unmount();
    render(<Clearance code="a1" session={ACTIVE} />);
    await screen.findByRole('button', { name: 'Show full document' });
    expect(screen.queryByText('Secret memo text.')).toBeNull();
  });

  it('the REVISED box stays visible when folded', async () => {
    const SIGNED = { name: 'Zoey', at: '2026-12-01T10:00:00Z' };
    stub({ '/api/vault/a1': [200, { file: { ...FILE, code: 'a1', signed: SIGNED, downloadedAt: '2026-12-02T10:00:00.000Z', uploadedAt: '2026-12-03T10:00:00.000Z', revised: true } }] });
    render(<Clearance code="a1" session={ACTIVE} />);
    await screen.findByRole('button', { name: 'Show full document' });
    expect(screen.getByText(/This material was revised on/)).toBeTruthy();
    expect(screen.getByText('Download revised file')).toBeTruthy();
  });

  it('signing folds the document down to the download', async () => {
    stub({ '/api/vault': [200, { files: [{ ...FILE, memo: 'Secret memo text.' }] }] },
      () => [200, { file: { ...FILE, memo: 'Secret memo text.', signed: { name: 'Zoey', at: '2026-12-04T10:00:00Z' } } }]);
    render(<Clearance session={ACTIVE} />);
    expect(await screen.findByText('Secret memo text.')).toBeTruthy();
    tickAllAndSign();
    fireEvent.click(screen.getByRole('button', { name: 'Sign and submit to CEDA' }));
    expect(await screen.findByRole('button', { name: 'Show full document' })).toBeTruthy();
    expect(screen.queryByText('Secret memo text.')).toBeNull();
  });

  it('shows the server\'s refusal when signing fails', async () => {
    stub({ '/api/vault': [200, { files: [FILE] }] }, () => [429, { error: 'Too many attempts. Wait a minute.' }]);
    render(<Clearance session={ACTIVE} />);
    await screen.findByText('Form CEDA-7: Non-Disclosure Agreement');
    tickAllAndSign();
    fireEvent.click(screen.getByRole('button', { name: 'Sign and submit to CEDA' }));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('Too many attempts. Wait a minute.'));
  });

  it('uses a file\'s own memo and title when it has them', async () => {
    stub({ '/api/vault': [200, { files: [{ ...FILE, title: 'Field kit', memo: 'First para.\n\nSecond para.' }] }] });
    render(<Clearance session={ACTIVE} />);
    expect(await screen.findByText('Field kit')).toBeTruthy();
    expect(screen.getByText('Second para.')).toBeTruthy();
  });
});

describe('helpers', () => {
  it('missingLine names exactly what is missing', () => {
    expect(missingLine([false, true, true], 'a')).toBe('Tick box 1 to continue');
    expect(missingLine([false, true, false], '')).toBe('Tick boxes 1 and 3 to continue');
    expect(missingLine([true, true, true], '  ')).toBe('Type your name to sign');
    expect(missingLine([true, true, true], 'Zoey')).toBeNull();
  });
  it('fileSize', () => {
    expect(fileSize(900)).toBe('900 bytes');
    expect(fileSize(5 * 1024)).toBe('5.0 KB');
    expect(fileSize(3 * 1024 * 1024)).toBe('3.0 MB');
  });
});
