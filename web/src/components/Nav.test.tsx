import { describe, it, expect } from 'vitest';
import { NAV_LINKS } from './Nav';

describe('NAV_LINKS', () => {
  it('gives every static page a target so the SPA router does not swallow it', () => {
    // preact-iso intercepts same-origin clicks unless target is absent or
    // _self (router.js:45). A static .html page is not a route, so being
    // intercepted would land the user on the SPA's not-found instead of the
    // file. Anything ending .html must therefore opt out.
    for (const [href, , target] of NAV_LINKS) {
      if (href.endsWith('.html')) expect(target).toBeTruthy();
      else expect(target).toBeUndefined();
    }
  });

  // 2026-11-06 (owner): Patch notes and News carried the same posts, and
  // Matches and Campaigns are both stats, so each pair is one item with a tab
  // strip on its pages (components/SectionTabs.tsx).
  it('folds Watch, Stats and News into tabbed sections and labels custom campaigns Downloads', () => {
    expect(NAV_LINKS.map(([, label]) => label)).toEqual([
      'Play', 'Watch', 'Leaderboard', 'Stats', 'News', 'Downloads', 'HUD', 'How to play',
    ]);
    expect(NAV_LINKS.find(([, l]) => l === 'Watch')?.[0]).toBe('/live');
    expect(NAV_LINKS.find(([, l]) => l === 'Stats')?.[0]).toBe('/matches');
    expect(NAV_LINKS.find(([, l]) => l === 'News')?.[0]).toBe('/news');
  });

  it('folds the crosshair maker, HUD editor and community into one HUD item', () => {
    // They were three top-level items; the HUD page's own tab strip now
    // reaches all three, so the nav carries only the section.
    const paths = NAV_LINKS.map(([href]) => href);
    expect(paths).toContain('/hud');
    expect(paths).not.toContain('/crosshair');
    expect(paths).not.toContain('/community');
    expect(NAV_LINKS.find(([href]) => href === '/hud')![1]).toBe('HUD');
    expect(NAV_LINKS.map(([, label]) => label)).not.toContain('Crosshair');
    expect(NAV_LINKS.map(([, label]) => label)).not.toContain('Community');
  });

  it('keeps Downloads its own item, apart from the Campaigns stats', () => {
    const paths = NAV_LINKS.map(([href]) => href);
    expect(paths).not.toContain('/maps');
    expect(paths).toContain('/custom-campaigns');
    // /maps is stats about maps played; this is how to install one. Merging the
    // two would break bookmarks and muddle both jobs.
    expect(NAV_LINKS.find(([href]) => href === '/custom-campaigns')![1]).toBe('Downloads');
  });
});

import { render, cleanup, fireEvent, screen, waitFor } from '@testing-library/preact';
import { LocationProvider } from 'preact-iso';
import { afterEach, vi } from 'vitest';
import { Nav } from './Nav';
import { api } from '../api';

afterEach(cleanup);

describe('Nav', () => {
  it('shows the wordmark and no live indicator when nothing is live', () => {
    const { container } = render(
      <LocationProvider><Nav session={{ kind: 'anonymous' }} state={null} /></LocationProvider>,
    );
    expect(container.querySelector('.nav__brand')?.textContent).toBe('Riverside');
    expect(container.querySelector('.nav__live')).toBeNull();
  });

  it('shows a live indicator naming the campaign while a match is live', () => {
    const state = {
      queue: { count: 0, joined: false, players: [] }, lobby: null,
      match: {
        id: 4, state: 'live', campaign: 'no_mercy', teamA: [], teamB: [],
        connect: null, waitingForServer: false,
      },
    };
    const { container } = render(
      <LocationProvider><Nav session={{ kind: 'anonymous' }} state={state} /></LocationProvider>,
    );
    const live = container.querySelector('.nav__live');
    expect(live?.textContent).toContain('No Mercy');
    expect(live?.getAttribute('href')).toBe('/live');
  });
  // There was no way to sign out at all: the only exit was clearing cookies.
  it('offers Sign out to a signed-in player, ends the session, and refreshes', async () => {
    const logout = vi.spyOn(api, 'logout').mockResolvedValue({ ok: true });
    const onSignedOut = vi.fn();
    const me = { steamid: '1', name: 'alice', avatar: null, status: 'active', isAdmin: false };
    render(
      <LocationProvider><Nav session={{ kind: 'active', me }} state={null} onSignedOut={onSignedOut} /></LocationProvider>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));
    await waitFor(() => expect(onSignedOut).toHaveBeenCalled());
    expect(logout).toHaveBeenCalledTimes(1);
    logout.mockRestore();
  });

  // The ban list is a People screen inside the panel. It had a nav entry of its
  // own for a while, which only duplicated a screen the panel already owns.
  it('keeps Bans out of the nav and sends moderators in through the panel', () => {
    const mod = { steamid: '1', name: 'mod', avatar: null, status: 'active', isAdmin: false, isMod: true };
    const { unmount } = render(
      <LocationProvider><Nav session={{ kind: 'active', me: mod }} state={null} /></LocationProvider>,
    );
    expect(screen.queryByRole('link', { name: 'Bans' })).toBeNull();
    expect((screen.getByRole('link', { name: 'Moderation' }) as HTMLAnchorElement).getAttribute('href'))
      .toBe('/admin');
    unmount();
    const player = { steamid: '2', name: 'alice', avatar: null, status: 'active', isAdmin: false };
    render(<LocationProvider><Nav session={{ kind: 'active', me: player }} state={null} /></LocationProvider>);
    expect(screen.queryByRole('link', { name: 'Bans' })).toBeNull();
    expect(screen.queryByRole('link', { name: 'Moderation' })).toBeNull();
  });

  it('marks How to play current on the scoring test page it links to', () => {
    history.replaceState(null, '', '/scoring');
    render(<LocationProvider><Nav session={{ kind: 'anonymous' }} state={null} /></LocationProvider>);
    expect(screen.getByRole('link', { name: 'How to play' }).getAttribute('aria-current')).toBe('page');
    history.replaceState(null, '', '/');
  });

  it('offers Cast to a caster, and not to a player or an admin', () => {
    const caster = { steamid: '1', name: 'cas', avatar: null, status: 'active', isAdmin: false, isCaster: true };
    const { unmount } = render(
      <LocationProvider><Nav session={{ kind: 'active', me: caster }} state={null} /></LocationProvider>,
    );
    expect((screen.getByRole('link', { name: 'Cast' }) as HTMLAnchorElement).getAttribute('href')).toBe('/cast/studio');
    unmount();
    const admin = { steamid: '2', name: 'boss', avatar: null, status: 'active', isAdmin: true, isCaster: true };
    const second = render(<LocationProvider><Nav session={{ kind: 'active', me: admin }} state={null} /></LocationProvider>);
    expect(screen.queryByRole('link', { name: 'Cast' })).toBeNull();
    second.unmount();
    const player = { steamid: '3', name: 'alice', avatar: null, status: 'active', isAdmin: false };
    render(<LocationProvider><Nav session={{ kind: 'active', me: player }} state={null} /></LocationProvider>);
    expect(screen.queryByRole('link', { name: 'Cast' })).toBeNull();
  });

  it('offers one Compete item, only to a viewer the competitive switch lets in', () => {
    const inCompetitive = { steamid: '1', name: 'alice', avatar: null, status: 'active', isAdmin: false, teams: true };
    const { unmount } = render(
      <LocationProvider><Nav session={{ kind: 'active', me: inCompetitive }} state={null} /></LocationProvider>,
    );
    expect(screen.getByRole('link', { name: 'Compete' })).toBeTruthy();
    for (const gone of ['Teams', 'Bookings', 'Scrims', 'Events']) expect(screen.queryByRole('link', { name: gone })).toBeNull();
    // Where the four were: right after Stats.
    const labels = screen.getAllByRole('link').map((a) => a.textContent);
    expect(labels[labels.indexOf('Stats') + 1]).toBe('Compete');
    unmount();
    const outside = { steamid: '2', name: 'bob', avatar: null, status: 'active', isAdmin: false };
    render(<LocationProvider><Nav session={{ kind: 'active', me: outside }} state={null} /></LocationProvider>);
    expect(screen.queryByRole('link', { name: 'Compete' })).toBeNull();
  });

  it('lands Compete on Events while a tournament is near, and on Scrims otherwise', () => {
    const me = (competeHome?: 'events' | 'scrims') =>
      ({ steamid: '1', name: 'alice', avatar: null, status: 'active', isAdmin: false, teams: true, competeHome });
    const { unmount } = render(<LocationProvider><Nav session={{ kind: 'active', me: me('events') }} state={null} /></LocationProvider>);
    expect(screen.getByRole('link', { name: 'Compete' }).getAttribute('href')).toBe('/events');
    unmount();
    const second = render(<LocationProvider><Nav session={{ kind: 'active', me: me('scrims') }} state={null} /></LocationProvider>);
    expect(screen.getByRole('link', { name: 'Compete' }).getAttribute('href')).toBe('/scrims');
    second.unmount();
    // A server from before the field: Scrims.
    render(<LocationProvider><Nav session={{ kind: 'active', me: me() }} state={null} /></LocationProvider>);
    expect(screen.getByRole('link', { name: 'Compete' }).getAttribute('href')).toBe('/scrims');
  });

  it('links Your team for one team, Your teams for several, and nothing for none', () => {
    const me = (myTeams: { slug: string; name: string }[], teams = true) =>
      ({ steamid: '1', name: 'alice', avatar: null, status: 'active', isAdmin: false, teams, myTeams });
    const { unmount } = render(
      <LocationProvider><Nav session={{ kind: 'active', me: me([{ slug: 'rats', name: 'Rats' }]) }} state={null} /></LocationProvider>,
    );
    const one = screen.getByRole('link', { name: 'Your team' });
    expect(one.getAttribute('href')).toBe('/team/rats');
    expect(one.getAttribute('title')).toBe('Rats');
    unmount();
    const two = render(<LocationProvider><Nav session={{ kind: 'active', me: me([{ slug: 'rats', name: 'Rats' }, { slug: 'owls', name: 'Owls' }]) }} state={null} /></LocationProvider>);
    expect(screen.getByRole('link', { name: 'Your teams' }).getAttribute('href')).toBe('/teams');
    two.unmount();
    const none = render(<LocationProvider><Nav session={{ kind: 'active', me: me([]) }} state={null} /></LocationProvider>);
    expect(screen.queryByRole('link', { name: /Your team/ })).toBeNull();
    none.unmount();
    // The switch closed: no link, whatever the list says.
    render(<LocationProvider><Nav session={{ kind: 'active', me: me([{ slug: 'rats', name: 'Rats' }], false) }} state={null} /></LocationProvider>);
    expect(screen.queryByRole('link', { name: /Your team/ })).toBeNull();
  });

  it('offers it to a pending or banned account too, and to nobody signed out', () => {
    const me = { steamid: '1', name: 'alice', avatar: null, status: 'banned', isAdmin: false };
    const { unmount } = render(
      <LocationProvider><Nav session={{ kind: 'pending', me }} state={null} /></LocationProvider>,
    );
    expect(screen.getByRole('button', { name: 'Sign out' })).toBeTruthy();
    unmount();
    render(<LocationProvider><Nav session={{ kind: 'anonymous' }} state={null} /></LocationProvider>);
    expect(screen.queryByRole('button', { name: 'Sign out' })).toBeNull();
  });
});

describe('Nav current page', () => {
  const at = (path: string) => {
    history.replaceState(null, '', path);
    render(<LocationProvider><Nav session={{ kind: 'anonymous' }} state={null} /></LocationProvider>);
    return screen.getAllByRole('link')
      .filter((a) => a.getAttribute('aria-current') === 'page')
      .map((a) => a.textContent);
  };
  afterEach(() => history.replaceState(null, '', '/'));

  it.each(['/hud', '/crosshair', '/autoexec', '/community', '/community/7'])('marks HUD current on %s', (path) => {
    expect(at(path)).toEqual(['HUD']);
  });

  it.each(['/news', '/news/3', '/patch-notes', '/balance/values'])('marks News current on %s', (path) => {
    expect(at(path)).toEqual(['News']);
  });

  it.each(['/live', '/streams', '/clips'])('marks Watch current on %s', (path) => {
    expect(at(path)).toEqual(['Watch']);
  });

  it.each(['/matches', '/maps'])('marks Stats current on %s', (path) => {
    expect(at(path)).toEqual(['Stats']);
  });

  it('marks only the matching item elsewhere', () => {
    expect(at('/custom-campaigns')).toEqual(['Downloads']);
    cleanup();
    expect(at('/')).toEqual(['Play']);
  });
});

describe('Nav current page in the competitive section', () => {
  const at = (path: string) => {
    history.replaceState(null, '', path);
    const me = { steamid: '1', name: 'alice', avatar: null, status: 'active', isAdmin: false, teams: true, competeHome: 'events' as const };
    render(<LocationProvider><Nav session={{ kind: 'active', me }} state={null} /></LocationProvider>);
    return screen.getAllByRole('link')
      .filter((a) => a.getAttribute('aria-current') === 'page')
      .map((a) => a.textContent);
  };
  afterEach(() => history.replaceState(null, '', '/'));

  it.each([
    '/scrims', '/bookings', '/booking/7', '/teams', '/team/rats', '/team/join/abc123',
    '/events', '/event/riverside-cup', '/event/riverside-cup/draft', '/event/riverside-cup/match/12',
  ])('marks Compete current on %s', (path) => {
    expect(at(path)).toEqual(['Compete']);
  });

  it('leaves Compete alone elsewhere', () => {
    expect(at('/matches')).toEqual(['Stats']);
  });
});
