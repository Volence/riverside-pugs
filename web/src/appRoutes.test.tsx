import { describe, it, expect, afterEach, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/preact';
import { LocationProvider } from 'preact-iso';
import { AppRoutes } from './AppRoutes';

afterEach(() => { cleanup(); history.replaceState(null, '', '/'); vi.unstubAllGlobals(); });

/** The site's real route table, mounted at a URL. Signed out, so nothing
 *  behind a session fetches anything. */
const open = (path: string) => {
  history.replaceState(null, '', path);
  return render(
    <LocationProvider>
      <AppRoutes session={{ kind: 'anonymous' }} state={null} refresh={() => {}} />
    </LocationProvider>,
  );
};

describe('the site route table', () => {
  // The ban list moved into the panel. Asserted against the real table rather
  // than against the Redirect component, so losing the route fails here.
  it('sends the old ban list URL into the panel', async () => {
    open('/bans');
    await waitFor(() => expect(location.pathname).toBe('/admin/people/bans'));
  });

  it('redirects the retired /balance change log URL to Game values', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 404 })));
    open('/balance');
    await waitFor(() => expect(location.pathname).toBe('/balance/values'));
  });

  it('serves the health-run scoring explainer at /scoring', async () => {
    open('/scoring');
    expect(await screen.findByText('Health-run scoring (in testing)')).toBeTruthy();
  });

  it('mounts the panel below /admin, not the 404', async () => {
    open('/admin/people/bans');
    expect(await screen.findByText('Staff only.')).toBeTruthy();
  });

  it('mounts a practice server invite page, not the 404', async () => {
    open('/practice/3');
    expect(await screen.findByText('Sign in to get the connect line and password for this practice server.')).toBeTruthy();
  });

  it('mounts Wrapped, a shared deck and the staff preview, not the 404', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => (url === '/api/wrapped'
      ? new Response(JSON.stringify({ seasons: [] }), { status: 200 })
      : new Response('{}', { status: url.startsWith('/api/admin/') ? 403 : 404 }))));
    const first = open('/wrapped');
    expect(await screen.findByText(/Wrapped opens when the season ends/)).toBeTruthy();
    first.unmount();
    const second = open('/wrapped/1/76561190000000001');
    expect(await screen.findByText(/No Wrapped here/)).toBeTruthy();
    second.unmount();
    open('/wrapped/preview/1/76561190000000001');
    expect(await screen.findByText('Staff only.')).toBeTruthy();
  });

  it('mounts the clearance vault and a deep link: the cover when signed out', async () => {
    const first = open('/clearance');
    expect(await screen.findByText('Present credentials')).toBeTruthy();
    first.unmount();
    open('/clearance/0x686167');
    expect(await screen.findByText('Present credentials')).toBeTruthy();
    expect(screen.queryByText(/Form CEDA-7/)).toBeNull();
  });

  it('still has a 404 for a path that is not a route', async () => {
    open('/not-a-page');
    expect(await screen.findByText('Page not found')).toBeTruthy();
  });
  it('mounts the caster desk: the caster gate when signed out, the sample match with ?sample', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 401 })));
    const first = open('/cast/desk');
    expect(await screen.findByText(/This page is for casters/)).toBeTruthy();
    first.unmount();
    open('/cast/desk?sample');
    expect(await screen.findByText('Box score', { exact: false })).toBeTruthy();
    expect(screen.getByText('Play by play')).toBeTruthy();
  });

  it('mounts the news list and a news post, not the 404', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 404 })));
    const first = open('/news');
    expect(await screen.findByText('Could not load the news.')).toBeTruthy();
    first.unmount();
    open('/news/5');
    expect(await screen.findByText('Post not found')).toBeTruthy();
  });

  it('mounts the community page and an entry page', async () => {
    // Nothing behind them is running here: every fetch is a 404.
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 404 })));
    const first = open('/community');
    expect(await screen.findByText('Shared HUDs and crosshairs')).toBeTruthy();
    first.unmount();
    open('/community/5');
    expect(await screen.findByText('This entry was removed.')).toBeTruthy();
  });

  it('mounts the events list and an event page, not the 404', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 404 })));
    const first = open('/events');
    expect(await screen.findByText('Events are not open yet.')).toBeTruthy();
    first.unmount();
    open('/event/riverside-cup');
    expect(await screen.findByText('No such event, or events are not open yet.')).toBeTruthy();
  });

  it.each([
    ['/hud', 'HUD editor'],
    ['/crosshair', 'Crosshair'],
    ['/autoexec', 'Autoexec'],
    ['/community', 'Community'],
    ['/community/5', 'Community'],
  ])('keeps %s working, under the HUD tab strip with %s current', async (path, tab) => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 404 })));
    open(path);
    const strip = await screen.findByRole('navigation', { name: 'HUD tools' }, { timeout: 5000 });
    const current = [...strip.querySelectorAll('a[aria-current="page"]')].map((a) => a.textContent);
    expect(current).toEqual([tab]);
  }, 15000);
  it('mounts the draft room page, not the 404', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 404 })));
    open('/event/riverside-cup/draft');
    expect(await screen.findByText('No such draft.')).toBeTruthy();
  });
});
