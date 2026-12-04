/** Client-side tab titles matching src/seo.ts so navigating around the SPA
 *  keeps the browser tab and history entries accurate. QueueBar owns
 *  document.title for the whole app so ready-check countdowns never fight with
 *  route titles. */

const STATIC_TITLES: Record<string, string> = {
  '/': 'Riverside | Competitive Left 4 Dead 1 PUGs',
  '/how-to-play': 'How to Play Competitive L4D1 | Riverside',
  '/hud': 'L4D1 Custom HUD Editor | Riverside',
  '/crosshair': 'L4D1 Custom Crosshair Generator | Riverside',
  '/autoexec': 'L4D1 Autoexec Generator | Riverside',
  '/custom-campaigns': 'L4D2 & Mirrored Campaigns for L4D1 | Riverside',
  '/community': 'Community L4D1 HUDs & Crosshairs | Riverside',
  '/balance/values': 'L4D1 Game Values & Config | Riverside',
  '/news': 'News & Patch Notes | Riverside',
  '/patch-notes': 'Patch Notes | Riverside',
  '/leaderboard': 'L4D1 Ranked Leaderboard | Riverside',
  '/matches': 'Recent L4D1 Matches | Riverside',
  '/live': 'Live L4D1 Matches | Riverside',
  '/streams': 'Live L4D1 Streams | Riverside',
  '/clips': 'L4D1 Community Clips | Riverside',
  '/maps': 'L4D1 Maps & Campaign Stats | Riverside',
  '/events': 'L4D1 Tournaments & Events | Riverside',
  '/teams': 'Competitive L4D1 Teams | Riverside',
  '/scrims': 'L4D1 Scrims | Riverside',
  '/help/consistency': 'Fixing L4D1 Consistency Errors | Riverside',
  '/wrapped': 'Season Wrapped | Riverside',
};

/** /scoring's title follows the site setting health_run_real_mode (src/seo.ts
 *  SCORING_TITLE does the same on the server): "(in testing)" while it is
 *  off or selected (staff-picked matches only), without it once it is all_pugs. */
export const SCORING_TITLE = 'Health-run Scoring | Riverside';
export const SCORING_TITLE_TESTING = 'Health-run Scoring (in testing) | Riverside';

/** The setting as this tab last learned it (the /scoring page reads it from
 *  /api/scoring/recent `mode`), or null before it has. */
let scoringReal: boolean | null = null;
const listeners = new Set<() => void>();

/** The /scoring page tells the titles what the setting is; anything showing a
 *  title (QueueBar) is told to look again when it changes. */
export function setScoringRealMode(real: boolean): void {
  if (scoringReal === real) return;
  scoringReal = real;
  for (const fn of [...listeners]) fn();
}

/** Called whenever a title above can have changed; returns the unsubscribe. */
export function onPageTitlesChange(fn: () => void): () => void {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}

/** For tests: forget what the setting was. */
export function resetScoringRealModeForTests(): void {
  scoringReal = null;
}

function scoringTitle(): string | null {
  return scoringReal === null ? null : scoringReal ? SCORING_TITLE : SCORING_TITLE_TESTING;
}

function normalizePath(path: string): string {
  const clean = path.split('?')[0].split('#')[0];
  if (!clean || clean === '/') return '/';
  return clean.replace(/\/+$/, '') || '/';
}

/** Exact title for a static route, or null for dynamic routes where the server
 *  already injected a richer title on initial load. /scoring is null until
 *  the page has learned the setting (the server's title is right until then). */
export function staticTitleForPath(path: string): string | null {
  const p = normalizePath(path);
  if (p === '/scoring') return scoringTitle();
  return STATIC_TITLES[p] ?? null;
}

/** Fallback title when navigating client-side to a dynamic route. */
export function fallbackTitleForPath(path: string): string {
  const p = normalizePath(path);
  if (STATIC_TITLES[p]) return STATIC_TITLES[p];
  if (p === '/scoring') return scoringTitle() ?? SCORING_TITLE_TESTING;
  if (p.startsWith('/news/')) return 'News | Riverside';
  if (p.startsWith('/player/')) return 'Player Profile | Riverside';
  if (p.startsWith('/match/')) return 'Match Details | Riverside';
  if (p.startsWith('/map/')) return 'Map Stats | Riverside';
  if (p.startsWith('/community/')) return 'Community Share | Riverside';
  if (p.startsWith('/event/')) return 'Event | Riverside';
  if (p.startsWith('/team/')) return 'Team | Riverside';
  if (p.startsWith('/wrapped/')) return 'Season Wrapped | Riverside';
  return 'Riverside';
}
