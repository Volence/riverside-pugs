import type { DB } from './db.js';
import { plainExcerpt } from './news.js';
import { campaignDisplayName } from './campaignRegistry.js';
import { campaignForMap, isMapName } from './campaigns.js';
import { resolveAlias } from './aliases.js';
import { healthRunRealMode } from './healthRunMode.js';

export const SITE_NAME = 'Riverside';
export const DEFAULT_TITLE = 'Riverside | Competitive Left 4 Dead 1 PUGs';
export const DEFAULT_DESCRIPTION =
  'Ranked 4v4 Left 4 Dead 1 Versus PUGs on 128-tick servers. Live 3D match viewer, custom HUD and crosshair tools, L4D2 campaign pack, and community stats.';
export const DEFAULT_OG_IMAGE = '/og-card.png';

export interface PageMeta {
  title: string;
  description: string;
  /** Canonical path (without query/hash), or null when no canonical should be emitted. */
  canonicalPath: string | null;
  /** HTTP status code for the HTML shell (200 for known routes, 404 for unknown routes). */
  statusCode: number;
  ogType: 'website' | 'article' | 'profile';
  /** Root-relative or absolute image URL for Open Graph / Twitter cards. Defaults to /og-card.png. */
  image?: string;
  /** True for private, utility, redirect, or not-found routes. */
  noindex?: boolean;
  /** Optional structured data object embedded as JSON-LD. */
  jsonLd?: Record<string, unknown>;
  publishedTime?: string;
  modifiedTime?: string;
}

/** Static public pages included in both server-side meta resolution and /sitemap.xml. */
export interface StaticPageDef {
  path: string;
  title: string;
  description: string;
  priority: string;
  changefreq: 'always' | 'hourly' | 'daily' | 'weekly' | 'monthly';
}

export const STATIC_PUBLIC_PAGES: readonly StaticPageDef[] = [
  {
    path: '/',
    title: DEFAULT_TITLE,
    description: DEFAULT_DESCRIPTION,
    priority: '1.0',
    changefreq: 'daily',
  },
  {
    path: '/how-to-play',
    title: 'How to Play Competitive L4D1 (Setup, Rates, Lerp & Commands) | Riverside',
    description:
      'Complete Left 4 Dead 1 competitive PUG setup guide: 128-tick rates, 10 ms lerp, autoexec config, custom HUD, in-game commands, custom campaigns, and OBS stream widgets.',
    priority: '0.9',
    changefreq: 'weekly',
  },
  {
    path: '/hud',
    title: 'L4D1 Custom HUD Editor | Riverside',
    description:
      'Design and download a custom Left 4 Dead 1 HUD in your browser with live survivor, infected, and scoreboard previews.',
    priority: '0.9',
    changefreq: 'weekly',
  },
  {
    path: '/crosshair',
    title: 'L4D1 Custom Crosshair Generator | Riverside',
    description:
      'Build custom Left 4 Dead 1 crosshairs in your browser and export ready-to-install VPK files without console guesswork.',
    priority: '0.9',
    changefreq: 'weekly',
  },
  {
    path: '/autoexec',
    title: 'L4D1 Autoexec Generator (Rates, Lerp & Glows) | Riverside',
    description:
      'Generate a competitive Left 4 Dead 1 autoexec.cfg with 10 ms lerp, custom survivor and infected glow colors, and clean network settings.',
    priority: '0.9',
    changefreq: 'weekly',
  },
  {
    path: '/custom-campaigns',
    title: 'L4D2 & Mirrored Campaigns for Left 4 Dead 1 | Riverside',
    description:
      'Download and install Left 4 Dead 2 campaigns (Dead Center, Dark Carnival, Swamp Fever, Hard Rain, The Parish) and mirrored L4D1 maps for Left 4 Dead 1.',
    priority: '0.9',
    changefreq: 'weekly',
  },
  {
    path: '/community',
    title: 'Community L4D1 HUDs & Crosshairs | Riverside',
    description:
      'Browse, preview, and download Left 4 Dead 1 custom HUDs and crosshairs shared by Riverside players.',
    priority: '0.8',
    changefreq: 'daily',
  },
  {
    path: '/balance/values',
    title: 'L4D1 Competitive Game Values & Config | Riverside',
    description:
      'Every live Left 4 Dead 1 competitive Versus setting and balance rule on Riverside, compared side by side with vanilla L4D1.',
    priority: '0.8',
    changefreq: 'weekly',
  },
  {
    path: '/news',
    title: 'News & Patch Notes | Riverside',
    description:
      'Latest Riverside announcements, seasonal updates, and Left 4 Dead 1 competitive balance patch notes.',
    priority: '0.8',
    changefreq: 'daily',
  },
  {
    path: '/patch-notes',
    title: 'Patch Notes | Riverside',
    description:
      'Left 4 Dead 1 competitive balance changes, gameplay updates, and patch notes for Riverside PUGs.',
    priority: '0.8',
    changefreq: 'weekly',
  },
  {
    path: '/leaderboard',
    title: 'L4D1 Ranked Leaderboard | Riverside',
    description:
      'Season standings, skill ratings (SR), win rates, and top Left 4 Dead 1 competitive Versus players on Riverside.',
    priority: '0.8',
    changefreq: 'daily',
  },
  {
    path: '/matches',
    title: 'Recent L4D1 Matches | Riverside',
    description:
      'Recent competitive 4v4 Left 4 Dead 1 Versus PUG matches, campaign scores, and full round-by-round stats.',
    priority: '0.7',
    changefreq: 'hourly',
  },
  {
    path: '/live',
    title: 'Live L4D1 Matches (2D & 3D Spectator) | Riverside',
    description:
      'Watch live Left 4 Dead 1 competitive PUG matches with real-time 2D and 3D spectator views, scores, and player stats.',
    priority: '0.8',
    changefreq: 'always',
  },
  {
    path: '/streams',
    title: 'Live L4D1 Streams | Riverside',
    description:
      'Watch Riverside players streaming competitive Left 4 Dead 1 Versus live on Twitch.',
    priority: '0.7',
    changefreq: 'hourly',
  },
  {
    path: '/clips',
    title: 'L4D1 Community Clips | Riverside',
    description:
      'Top Left 4 Dead 1 competitive plays, hunter skeets, tank fights, and Twitch clips from Riverside PUGs.',
    priority: '0.7',
    changefreq: 'daily',
  },
  {
    path: '/maps',
    title: 'L4D1 Maps & Campaign Stats | Riverside',
    description:
      'Left 4 Dead 1 competitive map pool, chapter breakdown, completion rates, and campaign statistics.',
    priority: '0.7',
    changefreq: 'weekly',
  },
  {
    path: '/events',
    title: 'L4D1 Tournaments & Events | Riverside',
    description:
      'Competitive Left 4 Dead 1 tournaments, draft events, brackets, and schedules on Riverside.',
    priority: '0.7',
    changefreq: 'weekly',
  },
  {
    path: '/teams',
    title: 'Competitive L4D1 Teams | Riverside',
    description:
      'Registered Left 4 Dead 1 competitive teams, rosters, and match history on Riverside.',
    priority: '0.6',
    changefreq: 'weekly',
  },
  {
    path: '/scrims',
    title: 'L4D1 Scrims | Riverside',
    description:
      'Competitive Left 4 Dead 1 scrim board and scheduled team matches on Riverside.',
    priority: '0.6',
    changefreq: 'daily',
  },
  {
    path: '/help/consistency',
    title: 'Fixing L4D1 Server Consistency Errors | Riverside',
    description:
      'How to fix Left 4 Dead 1 "Server is enforcing consistency" disconnect errors caused by addons or modified game files.',
    priority: '0.6',
    changefreq: 'monthly',
  },
  {
    path: '/scoring',
    title: 'Health-run Scoring (in testing) | Riverside',
    description:
      'Health-run scoring, a new Left 4 Dead 1 versus scoring we are testing next to the real score: points for walking, the tank and the saferoom, paid by survivor health.',
    priority: '0.5',
    changefreq: 'monthly',
  },
];

/** /scoring once health-run scoring is how PUGs are scored (the site setting
 *  health_run_real_mode is 'all_pugs'); the entry above is the testing text,
 *  kept for 'off' and for 'selected' (only staff-picked matches). web/src/
 *  pageTitle.ts keeps the tab title the same way. */
const SCORING_REAL = {
  title: 'Health-run Scoring | Riverside',
  description:
    'Health-run scoring, how Riverside scores Left 4 Dead 1 versus PUGs: points for walking, the tank and the saferoom, paid by survivor health.',
} as const;

/** Whether /scoring should say health-run scoring is the real scoring. Any
 *  read failure (no settings table yet) keeps the testing text. */
function scoringIsReal(db: DB): boolean {
  try { return healthRunRealMode(db) === 'all_pugs'; } catch { return false; }
}

const STATIC_BY_PATH = new Map(STATIC_PUBLIC_PAGES.map((p) => [p.path, p]));

/** Private/utility routes that should serve the app shell with 200 and noindex,
 *  using identical generic head tags (this also matches the malformed-URL shell
 *  in src/server.ts). */
export const NOINDEX_SHELL_META: PageMeta = {
  title: SITE_NAME,
  description: DEFAULT_DESCRIPTION,
  canonicalPath: null,
  statusCode: 200,
  ogType: 'website',
  noindex: true,
};

function normalizeBaseUrl(publicUrl: string): string {
  return publicUrl.replace(/\/+$/, '');
}

function normalizePath(rawUrl: string): string {
  const withoutQuery = rawUrl.split('?')[0].split('#')[0];
  if (!withoutQuery || withoutQuery === '/') return '/';
  const collapsed = withoutQuery.replace(/\/+$/, '');
  return collapsed || '/';
}

function isPrivateOrUtilityPath(path: string): boolean {
  if (
    path === '/admin' || path.startsWith('/admin/') ||
    path === '/bans' ||
    path === '/cast' || path.startsWith('/cast/') ||
    path === '/clearance' || path.startsWith('/clearance/') ||
    path === '/link/discord' ||
    path === '/appeal' ||
    path === '/bookings' || path.startsWith('/booking/') ||
    path.startsWith('/practice/') ||
    path.startsWith('/replay/file/') ||
    path.startsWith('/team/join/') ||
    path.startsWith('/wrapped/preview/')
  ) {
    return true;
  }
  return false;
}

function trimSnippet(text: string, max = 160): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  if (flat.length <= max) return flat;
  const cut = flat.slice(0, max - 3);
  const space = cut.lastIndexOf(' ');
  return `${space > max * 0.6 ? cut.slice(0, space) : cut}...`;
}

function resolveNewsMeta(db: DB, idStr: string, base: string): PageMeta | null {
  if (!/^\d+$/.test(idStr)) return null;
  const id = Number(idStr);
  const row = db.prepare(
    'SELECT id, kind, title, body, published_at, updated_at FROM news_posts WHERE id = ? AND published_at IS NOT NULL AND deleted_at IS NULL',
  ).get(id) as
    | { id: number; kind: string; title: string; body: string; published_at: string; updated_at: string }
    | undefined;
  if (!row) return null;
  const desc = plainExcerpt(row.body, 160) || DEFAULT_DESCRIPTION;
  const canonicalPath = `/news/${row.id}`;
  return {
    title: `${row.title} | ${SITE_NAME}`,
    description: desc,
    canonicalPath,
    statusCode: 200,
    ogType: 'article',
    publishedTime: row.published_at,
    modifiedTime: row.updated_at,
    jsonLd: {
      '@context': 'https://schema.org',
      '@type': 'Article',
      headline: row.title,
      description: desc,
      datePublished: row.published_at,
      dateModified: row.updated_at,
      url: `${base}${canonicalPath}`,
      image: `${base}${DEFAULT_OG_IMAGE}`,
      publisher: { '@type': 'Organization', name: SITE_NAME, url: base },
    },
  };
}

function resolvePlayerMeta(db: DB, rawId: string): PageMeta | null {
  if (!/^\d{17}$/.test(rawId)) return null;
  const canonicalId = resolveAlias(db, rawId);
  const row = db.prepare('SELECT steamid, name FROM players WHERE steamid = ?').get(canonicalId) as
    | { steamid: string; name: string }
    | undefined;
  if (!row) return null;
  const rating = db.prepare(`
    SELECT pr.wins, pr.losses
    FROM player_ratings pr
    JOIN seasons s ON s.id = pr.season_id
    WHERE pr.player_id = ?
    ORDER BY s.ended_at IS NULL DESC, s.id DESC
    LIMIT 1
  `).get(row.steamid) as { wins: number; losses: number } | undefined;
  const record = rating && (rating.wins > 0 || rating.losses > 0)
    ? ` (${rating.wins}W-${rating.losses}L this season)`
    : '';
  return {
    title: `${row.name} | L4D1 Stats | ${SITE_NAME}`,
    description: `${row.name}'s competitive Left 4 Dead 1 profile, match history, and statistics on ${SITE_NAME}${record}.`,
    canonicalPath: `/player/${row.steamid}`,
    statusCode: 200,
    ogType: 'profile',
  };
}

function resolveMatchMeta(db: DB, idStr: string): PageMeta | null {
  if (!/^\d+$/.test(idStr)) return null;
  const id = Number(idStr);
  const row = db.prepare(
    'SELECT id, state, campaign, team_a_score, team_b_score FROM matches WHERE id = ?',
  ).get(id) as
    | { id: number; state: string; campaign: string; team_a_score: number; team_b_score: number }
    | undefined;
  if (!row) return null;
  const campaign = campaignDisplayName(db, row.campaign);
  const score = row.state === 'completed' || row.state === 'live'
    ? ` (${row.team_a_score} - ${row.team_b_score})`
    : '';
  return {
    title: `Match #${row.id}: ${campaign}${score} | ${SITE_NAME}`,
    description: `Competitive 4v4 Left 4 Dead 1 Versus match #${row.id} on ${campaign}${score}. Full scoreboard, round progression, and player stats on ${SITE_NAME}.`,
    canonicalPath: `/match/${row.id}`,
    statusCode: 200,
    ogType: 'website',
  };
}

function resolveEventMeta(db: DB, slug: string): PageMeta | null {
  const row = db.prepare(
    "SELECT slug, name, description, banner_key FROM events WHERE slug = ? AND status != 'draft'",
  ).get(slug) as
    | { slug: string; name: string; description: string; banner_key: string | null }
    | undefined;
  if (!row) return null;
  const desc = row.description.trim()
    ? plainExcerpt(row.description, 160)
    : `${row.name}: competitive Left 4 Dead 1 event on ${SITE_NAME}.`;
  return {
    title: `${row.name} | ${SITE_NAME}`,
    description: desc,
    canonicalPath: `/event/${encodeURIComponent(row.slug)}`,
    statusCode: 200,
    ogType: 'website',
    ...(row.banner_key ? { image: `/api/events/banners/${row.banner_key}` } : {}),
  };
}

function resolveTeamMeta(db: DB, slug: string): PageMeta | null {
  const row = db.prepare(
    'SELECT slug, name, tag FROM teams WHERE slug = ?',
  ).get(slug) as { slug: string; name: string; tag: string } | undefined;
  if (!row) return null;
  return {
    title: `${row.name} [${row.tag}] | ${SITE_NAME}`,
    description: `Competitive Left 4 Dead 1 team ${row.name} ([${row.tag}]) roster, matches, and event results on ${SITE_NAME}.`,
    canonicalPath: `/team/${encodeURIComponent(row.slug)}`,
    statusCode: 200,
    ogType: 'website',
  };
}

function resolveCommunityEntryMeta(db: DB, idStr: string): PageMeta | null {
  if (!/^\d+$/.test(idStr)) return null;
  try {
    const row = db.prepare(`
      SELECT e.id, e.kind, e.title, e.description, e.preview, p.name AS author_name
      FROM community_entries e
      LEFT JOIN players p ON p.steamid = e.author_id
      WHERE e.id = ? AND e.deleted_at IS NULL
    `).get(Number(idStr)) as
      | { id: number; kind: string; title: string; description: string; preview: string | null; author_name: string | null }
      | undefined;
    if (!row) return null;
    const kindLabel = row.kind === 'hud' ? 'L4D1 Custom HUD' : row.kind === 'crosshair' ? 'L4D1 Crosshair' : 'L4D1 Share';
    const by = row.author_name ? ` by ${row.author_name}` : '';
    const desc = row.description.trim()
      ? trimSnippet(row.description, 160)
      : `${row.title} (${kindLabel}${by}) on ${SITE_NAME}. Preview and download in one click.`;
    return {
      title: `${row.title} (${kindLabel}) | ${SITE_NAME}`,
      description: desc,
      canonicalPath: `/community/${row.id}`,
      statusCode: 200,
      ogType: 'website',
      ...(row.preview ? { image: `/api/community/files/previews/${row.preview}.png` } : {}),
    };
  } catch {
    return null;
  }
}

function resolveMapMeta(db: DB, rawMap: string): PageMeta | null {
  let map: string;
  try { map = decodeURIComponent(rawMap); } catch { return null; }
  if (!isMapName(map)) return null;
  const campSlug = campaignForMap(map);
  const campName = campSlug ? campaignDisplayName(db, campSlug) : null;
  const titlePart = campName ? `${map} (${campName})` : map;
  return {
    title: `${titlePart} | L4D1 Map Stats | ${SITE_NAME}`,
    description: `Competitive Left 4 Dead 1 map stats, saferoom rates, tank data, and match breakdown for ${titlePart} on ${SITE_NAME}.`,
    canonicalPath: `/map/${encodeURIComponent(map)}`,
    statusCode: 200,
    ogType: 'website',
  };
}

/** Resolve page-level SEO metadata and HTTP status code for a page request. */
export function resolvePageMeta(db: DB, rawUrl: string, publicUrl: string): PageMeta {
  const base = normalizeBaseUrl(publicUrl);
  const path = normalizePath(rawUrl);

  if (isPrivateOrUtilityPath(path)) return NOINDEX_SHELL_META;

  // Redirect route kept for old bookmarks: canonical points at /balance/values.
  if (path === '/balance') {
    const target = STATIC_BY_PATH.get('/balance/values')!;
    return {
      title: target.title,
      description: target.description,
      canonicalPath: '/balance/values',
      statusCode: 200,
      ogType: 'website',
      noindex: true,
    };
  }

  const found = STATIC_BY_PATH.get(path);
  const staticPage = found && found.path === '/scoring' && scoringIsReal(db) ? { ...found, ...SCORING_REAL } : found;
  if (staticPage) {
    return {
      title: staticPage.title,
      description: staticPage.description,
      canonicalPath: staticPage.path,
      statusCode: 200,
      ogType: 'website',
      ...(staticPage.path === '/' ? {
        jsonLd: {
          '@context': 'https://schema.org',
          '@type': 'WebSite',
          name: SITE_NAME,
          alternateName: 'Riverside L4D1 PUG',
          url: `${base}/`,
          description: staticPage.description,
        },
      } : {}),
    };
  }

  // Wrapped routes (/wrapped, /wrapped/:season, /wrapped/:season/:steamid).
  if (path === '/wrapped' || /^\/wrapped\/[^/]+(\/[^/]+)?$/.test(path)) {
    return {
      title: `Season Wrapped | ${SITE_NAME}`,
      description: `Season Wrapped highlights, stats, and milestones for competitive Left 4 Dead 1 players on ${SITE_NAME}.`,
      canonicalPath: path,
      statusCode: 200,
      ogType: 'website',
    };
  }

  let m: RegExpMatchArray | null;
  if ((m = path.match(/^\/news\/([^/]+)$/))) {
    const meta = resolveNewsMeta(db, m[1], base);
    if (meta) return meta;
  } else if ((m = path.match(/^\/player\/([^/]+)$/))) {
    const meta = resolvePlayerMeta(db, m[1]);
    if (meta) return meta;
  } else if ((m = path.match(/^\/match\/([^/]+)$/))) {
    const meta = resolveMatchMeta(db, m[1]);
    if (meta) return meta;
  } else if ((m = path.match(/^\/map\/([^/]+)$/))) {
    const meta = resolveMapMeta(db, m[1]);
    if (meta) return meta;
  } else if ((m = path.match(/^\/community\/([^/]+)$/))) {
    const meta = resolveCommunityEntryMeta(db, m[1]);
    if (meta) return meta;
  } else if ((m = path.match(/^\/team\/([^/]+)$/))) {
    const meta = resolveTeamMeta(db, m[1]);
    if (meta) return meta;
  } else if ((m = path.match(/^\/event\/([^/]+)$/))) {
    const meta = resolveEventMeta(db, m[1]);
    if (meta) return meta;
  } else if ((m = path.match(/^\/event\/([^/]+)\/(draft|match\/\d+)$/))) {
    const meta = resolveEventMeta(db, m[1]);
    if (meta) return { ...meta, canonicalPath: null, noindex: true };
  }

  return {
    title: `Page not found | ${SITE_NAME}`,
    description: DEFAULT_DESCRIPTION,
    canonicalPath: null,
    statusCode: 404,
    ogType: 'website',
    noindex: true,
  };
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function escapeJsonLd(obj: Record<string, unknown>): string {
  return JSON.stringify(obj).replace(/</g, '\\u003c');
}

function absoluteUrl(base: string, pathOrUrl: string): string {
  if (/^https?:\/\//i.test(pathOrUrl)) return pathOrUrl;
  return `${base}${pathOrUrl.startsWith('/') ? pathOrUrl : `/${pathOrUrl}`}`;
}

const SEO_BLOCK_RE = /<!--\s*seo:start\s*-->[\s\S]*?<!--\s*seo:end\s*-->/;

/** Inject resolved SEO, Open Graph, Twitter Card, canonical, and JSON-LD tags
 *  into the built index.html shell. */
export function injectPageMeta(shellHtml: string, meta: PageMeta, publicUrl: string): string {
  const base = normalizeBaseUrl(publicUrl);
  const title = escapeHtml(meta.title);
  const desc = escapeHtml(meta.description);
  const imageUrl = escapeHtml(absoluteUrl(base, meta.image ?? DEFAULT_OG_IMAGE));
  const canonicalUrl = meta.canonicalPath !== null ? escapeHtml(`${base}${meta.canonicalPath}`) : null;

  const lines: string[] = [
    '<!-- seo:start -->',
    `  <title>${title}</title>`,
    `  <meta name="description" content="${desc}">`,
  ];
  if (meta.noindex) {
    lines.push('  <meta name="robots" content="noindex, nofollow">');
  }
  if (canonicalUrl) {
    lines.push(`  <link rel="canonical" href="${canonicalUrl}">`);
  }
  lines.push(
    `  <meta property="og:site_name" content="${escapeHtml(SITE_NAME)}">`,
    `  <meta property="og:type" content="${meta.ogType}">`,
    `  <meta property="og:title" content="${title}">`,
    `  <meta property="og:description" content="${desc}">`,
    `  <meta property="og:image" content="${imageUrl}">`,
  );
  if (canonicalUrl) {
    lines.push(`  <meta property="og:url" content="${canonicalUrl}">`);
  }
  if (meta.publishedTime) {
    lines.push(`  <meta property="article:published_time" content="${escapeHtml(meta.publishedTime)}">`);
  }
  if (meta.modifiedTime) {
    lines.push(`  <meta property="article:modified_time" content="${escapeHtml(meta.modifiedTime)}">`);
  }
  lines.push(
    '  <meta name="twitter:card" content="summary_large_image">',
    `  <meta name="twitter:title" content="${title}">`,
    `  <meta name="twitter:description" content="${desc}">`,
    `  <meta name="twitter:image" content="${imageUrl}">`,
  );
  if (meta.jsonLd) {
    lines.push(`  <script type="application/ld+json">${escapeJsonLd(meta.jsonLd)}</script>`);
  }
  lines.push('  <!-- seo:end -->');

  const block = lines.join('\n');
  if (SEO_BLOCK_RE.test(shellHtml)) {
    return shellHtml.replace(SEO_BLOCK_RE, block);
  }
  // Fallback if an older/custom shell lacks the markers.
  if (/<title>[\s\S]*?<\/title>/i.test(shellHtml)) {
    return shellHtml.replace(/<title>[\s\S]*?<\/title>/i, block);
  }
  return shellHtml.replace('</head>', `  ${block}\n</head>`);
}

export function buildRobotsTxt(publicUrl: string): string {
  const base = normalizeBaseUrl(publicUrl);
  return [
    'User-agent: *',
    'Disallow: /admin',
    'Disallow: /api/',
    'Disallow: /auth/',
    'Disallow: /cast',
    'Disallow: /overlay/',
    'Disallow: /widget/',
    'Disallow: /link/',
    'Disallow: /appeal',
    'Disallow: /practice/',
    'Disallow: /replay/',
    'Disallow: /bookings',
    'Disallow: /booking/',
    'Disallow: /team/join/',
    '',
    `Sitemap: ${base}/sitemap.xml`,
    '',
  ].join('\n');
}

function escapeXml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function isoDate(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const d = new Date(raw.includes('T') ? raw : `${raw.replace(' ', 'T')}Z`);
  return Number.isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10);
}

interface SitemapEntry {
  loc: string;
  lastmod?: string | null;
  changefreq?: string;
  priority?: string;
}

/** Generate a dynamic XML sitemap of public static pages, published news/patch
 *  notes, public events, and recent shared community HUDs/crosshairs. */
export function buildSitemapXml(db: DB, publicUrl: string): string {
  const base = normalizeBaseUrl(publicUrl);
  const entries: SitemapEntry[] = STATIC_PUBLIC_PAGES.map((p) => ({
    loc: `${base}${p.path}`,
    changefreq: p.changefreq,
    priority: p.priority,
  }));

  try {
    const posts = db.prepare(
      'SELECT id, updated_at, published_at FROM news_posts WHERE published_at IS NOT NULL AND deleted_at IS NULL ORDER BY published_at DESC LIMIT 200',
    ).all() as { id: number; updated_at: string | null; published_at: string | null }[];
    for (const p of posts) {
      entries.push({
        loc: `${base}/news/${p.id}`,
        lastmod: isoDate(p.updated_at ?? p.published_at),
        priority: '0.7',
      });
    }
  } catch { /* table not present in minimal test db */ }

  try {
    const events = db.prepare(
      "SELECT slug, updated_at FROM events WHERE status != 'draft' ORDER BY starts_at DESC LIMIT 100",
    ).all() as { slug: string; updated_at: string | null }[];
    for (const ev of events) {
      entries.push({
        loc: `${base}/event/${encodeURIComponent(ev.slug)}`,
        lastmod: isoDate(ev.updated_at),
        priority: '0.7',
      });
    }
  } catch { /* table not present */ }

  try {
    const shares = db.prepare(
      'SELECT id, created_at FROM community_entries WHERE deleted_at IS NULL ORDER BY id DESC LIMIT 200',
    ).all() as { id: number; created_at: string | null }[];
    for (const s of shares) {
      entries.push({
        loc: `${base}/community/${s.id}`,
        lastmod: isoDate(s.created_at),
        priority: '0.6',
      });
    }
  } catch { /* table not present */ }

  const xmlEntries = entries.map((e) => {
    const parts = [`    <loc>${escapeXml(e.loc)}</loc>`];
    if (e.lastmod) parts.push(`    <lastmod>${e.lastmod}</lastmod>`);
    if (e.changefreq) parts.push(`    <changefreq>${e.changefreq}</changefreq>`);
    if (e.priority) parts.push(`    <priority>${e.priority}</priority>`);
    return `  <url>\n${parts.join('\n')}\n  </url>`;
  });

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
    ...xmlEntries,
    '</urlset>',
    '',
  ].join('\n');
}
