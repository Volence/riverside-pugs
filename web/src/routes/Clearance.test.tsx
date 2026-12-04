import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/preact';
import { Clearance, CLEARANCE_STORE_KEY, PACKAGE_FILENAME, fileSize, type Release } from './Clearance';

const RELEASED: Release = {
  url: 'https://assets.example/playtest/r1/test.vpk', bytes: 1536, sha256: 'ab'.repeat(32), when: '', where: '',
};

beforeEach(() => { localStorage.clear(); });
afterEach(() => { cleanup(); localStorage.clear(); });

function signForm(name = 'Zoey') {
  for (const box of screen.getAllByRole('checkbox')) fireEvent.click(box);
  fireEvent.input(screen.getByRole('textbox'), { target: { value: name } });
  fireEvent.click(screen.getByRole('button', { name: 'Sign and submit to CEDA' }));
}

describe('the clearance page', () => {
  it('keeps the download locked until every box is ticked and the form is signed', () => {
    render(<Clearance release={RELEASED} />);
    expect(screen.queryByText(`Download ${PACKAGE_FILENAME}`)).toBeNull();
    const sign = screen.getByRole('button', { name: 'Tick every box and sign to continue' }) as HTMLButtonElement;
    expect(sign.disabled).toBe(true);

    // Boxes alone are not enough: it needs a name too.
    for (const box of screen.getAllByRole('checkbox')) fireEvent.click(box);
    expect((screen.getByRole('button', { name: /Tick every box/ }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.input(screen.getByRole('textbox'), { target: { value: '   ' } });
    expect((screen.getByRole('button', { name: /Tick every box/ }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByText(`Download ${PACKAGE_FILENAME}`)).toBeNull();
  });

  it('unlocks the download after signing and remembers it in this browser only', () => {
    const first = render(<Clearance release={RELEASED} />);
    signForm('Zoey');
    const link = screen.getByText(`Download ${PACKAGE_FILENAME}`) as HTMLAnchorElement;
    expect(link.getAttribute('href')).toBe(RELEASED.url);
    expect(screen.getByText('1.5 KB')).toBeTruthy();
    expect(screen.getByText(RELEASED.sha256)).toBeTruthy();
    expect(JSON.parse(localStorage.getItem(CLEARANCE_STORE_KEY)!)).toEqual({ name: 'Zoey' });
    first.unmount();

    render(<Clearance release={RELEASED} />);
    expect(screen.getByText(`Download ${PACKAGE_FILENAME}`)).toBeTruthy();
    expect(screen.queryAllByRole('checkbox')).toHaveLength(0);
  });

  it('shows a disabled "not yet released" button while the URL is empty', () => {
    render(<Clearance release={{ url: '', bytes: null, sha256: '', when: '', where: '' }} />);
    signForm();
    const btn = screen.getByRole('button', { name: 'Not yet released' }) as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
    expect(screen.queryByText(`Download ${PACKAGE_FILENAME}`)).toBeNull();
    expect(screen.queryByText(/When:|Where:/)).toBeNull();
  });

  it('shows the scrim time and server only when they are set', () => {
    render(<Clearance release={{ ...RELEASED, when: 'Saturday 8pm ET', where: 'Dallas #1' }} />);
    signForm();
    expect(screen.getByText('Saturday 8pm ET')).toBeTruthy();
    expect(screen.getByText('Dallas #1')).toBeTruthy();
  });

  it('can shred the form to lock it again', () => {
    render(<Clearance release={RELEASED} />);
    signForm();
    fireEvent.click(screen.getByRole('button', { name: 'Shred my form' }));
    expect(screen.queryByText(`Download ${PACKAGE_FILENAME}`)).toBeNull();
    expect(localStorage.getItem(CLEARANCE_STORE_KEY)).toBeNull();
  });

  it('formats sizes', () => {
    expect(fileSize(900)).toBe('900 bytes');
    expect(fileSize(5 * 1024)).toBe('5.0 KB');
    expect(fileSize(300 * 1024)).toBe('300 KB');
    expect(fileSize(3 * 1024 * 1024)).toBe('3.0 MB');
  });
});
