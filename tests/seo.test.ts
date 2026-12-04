import { describe, it, expect, beforeEach } from 'vitest';
import { openDb, type DB } from '../src/db.js';
import { ensureCommunitySchema } from '../src/community/schema.js';
import { loadConfig } from '../src/config.js';
import { buildServer } from '../src/server.js';
import { stubOrchestrator } from './helpers.js';
import { buildRobotsTxt, buildSitemapXml, injectPageMeta, resolvePageMeta } from '../src/seo.js';
import { setHealthRunRealMode } from '../src/healthRunMode.js';

const BASE = 'https://riverside.example';
const SHELL = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <!-- seo:start -->
  <title>Riverside</title>
  <!-- seo:end -->
</head>
<body><div id="app"></div></body>
</html>`;

let db: DB;

beforeEach(() => {
  db = openDb(':memory:');
  ensureCommunitySchema(db);
});

describe('resolvePageMeta & injectPageMeta', () => {
  it('resolves homepage metadata with WebSite JSON-LD and canonical URL', () => {
    const meta = resolvePageMeta(db, '/', BASE);
    expect(meta.statusCode).toBe(200);
    expect(meta.canonicalPath).toBe('/');
    expect(meta.noindex).toBeUndefined();
    expect(meta.jsonLd).toMatchObject({ '@type': 'WebSite', name: 'Riverside', url: `${BASE}/` });

    const html = injectPageMeta(SHELL, meta, BASE);
    expect(html).toContain(`<link rel="canonical" href="${BASE}/">`);
    expect(html).toContain(`<meta property="og:image" content="${BASE}/og-card.png">`);
    expect(html).toContain('application/ld+json');
    expect(html).not.toContain('noindex');
  });

  it('gives dedicated titles and descriptions to key static tool and info pages', () => {
    for (const [path, fragment] of [
      ['/hud', 'Custom HUD Editor'],
      ['/crosshair', 'Crosshair Generator'],
      ['/autoexec', 'Autoexec Generator'],
      ['/custom-campaigns', 'L4D2'],
      ['/how-to-play', 'How to Play'],
      ['/balance/values', 'Game Values'],
      ['/scoring', 'Health-run Scoring'],
    ] as const) {
      const meta = resolvePageMeta(db, path, BASE);
      expect(meta.statusCode).toBe(200);
      expect(meta.canonicalPath).toBe(path);
      expect(meta.title).toContain(fragment);
      expect(meta.description.length).toBeGreaterThan(40);
    }
  });

  it('/scoring says in testing while health_run_real_mode is off, and drops it once it is all_pugs', () => {
    expect(resolvePageMeta(db, '/scoring', BASE).title).toBe('Health-run Scoring (in testing) | Riverside');
    setHealthRunRealMode(db, 'all_pugs');
    const real = resolvePageMeta(db, '/scoring', BASE);
    expect(real.title).toBe('Health-run Scoring | Riverside');
    expect(real.description).not.toMatch(/testing/);
    expect(real.canonicalPath).toBe('/scoring');
    setHealthRunRealMode(db, 'off');
    expect(resolvePageMeta(db, '/scoring', BASE).title).toBe('Health-run Scoring (in testing) | Riverside');
    // Staff-picked matches only: still in testing.
    setHealthRunRealMode(db, 'selected');
    expect(resolvePageMeta(db, '/scoring', BASE).title).toBe('Health-run Scoring (in testing) | Riverside');
  });

  it('resolves published news posts as Article metadata and hides drafts as 404', () => {
    db.prepare(
      `INSERT INTO news_posts (id, kind, title, body, author_id, created_at, updated_at, published_at)
       VALUES (10, 'patch', 'Tank & Skeet Update', 'Adjusted **tank** punch and shotgun spread.', '76561198000000001', '2026-10-01T00:00:00Z', '2026-10-02T00:00:00Z', '2026-10-01T12:00:00Z')`,
    ).run();
    db.prepare(
      `INSERT INTO news_posts (id, kind, title, body, author_id, created_at, updated_at, published_at)
       VALUES (11, 'news', 'Secret Draft', 'Not live yet.', '76561198000000001', '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z', NULL)`,
    ).run();

    const pub = resolvePageMeta(db, '/news/10', BASE);
    expect(pub.statusCode).toBe(200);
    expect(pub.ogType).toBe('article');
    expect(pub.title).toBe('Tank & Skeet Update | Riverside');
    expect(pub.description).toContain('Adjusted tank punch');
    expect(pub.jsonLd).toMatchObject({ '@type': 'Article', headline: 'Tank & Skeet Update' });

    const html = injectPageMeta(SHELL, pub, BASE);
    expect(html).toContain('Tank &amp; Skeet Update | Riverside');
    expect(html).toContain('article:published_time');

    const draft = resolvePageMeta(db, '/news/11', BASE);
    expect(draft.statusCode).toBe(404);
    expect(draft.noindex).toBe(true);
  });

  it('resolves players, matches, events, teams, community shares, and maps from SQLite', () => {
    const sid = '76561198000000001';
    db.prepare("INSERT INTO players (steamid, name, status) VALUES (?, 'ZoeyMain', 'active')").run(sid);
    db.prepare("INSERT OR IGNORE INTO seasons (id, name) VALUES (1, 'Season 1')").run();
    db.prepare('INSERT INTO player_ratings (player_id, season_id, mu, sigma, wins, losses) VALUES (?, 1, 25, 5, 14, 6)').run(sid);
    db.prepare(
      `INSERT INTO matches (id, season_id, state, campaign, team_a_score, team_b_score)
       VALUES (42, 1, 'completed', 'no_mercy', 2410, 1980)`,
    ).run();
    db.prepare(
      `INSERT INTO events (slug, name, banner_key, organizer_steamid, entry_kind, status, starts_at, description, eligibility_json, checkin_json, roster_json, created_at, updated_at)
       VALUES ('autumn-cup', 'Autumn Cup', 'abc123', ?, 'team', 'announced', '2026-11-01T18:00:00Z', 'Eight teams battle on 128-tick.', '{}', '{}', '{}', '2026-10-01T00:00:00Z', '2026-10-02T00:00:00Z')`,
    ).run(sid);
    db.prepare(
      `INSERT INTO teams (name, name_key, tag, tag_key, slug, captain_steamid, created_by)
       VALUES ('Safe Room', 'safe room', 'SR', 'sr', 'safe-room', ?, ?)`,
    ).run(sid, sid);
    db.prepare(
      `INSERT INTO community_entries (id, kind, author_id, title, description, payload, preview, created_at)
       VALUES (7, 'hud', ?, 'Clean Minimal HUD', 'High-contrast health bars.', '{}', 'deadbeef', '2026-10-05T00:00:00Z')`,
    ).run(sid);

    const player = resolvePageMeta(db, `/player/${sid}`, BASE);
    expect(player.statusCode).toBe(200);
    expect(player.ogType).toBe('profile');
    expect(player.title).toContain('ZoeyMain');
    expect(player.description).toContain('14W-6L');

    const match = resolvePageMeta(db, '/match/42', BASE);
    expect(match.statusCode).toBe(200);
    expect(match.title).toContain('Match #42');
    expect(match.title).toContain('No Mercy');
    expect(match.title).toContain('2410 - 1980');

    const ev = resolvePageMeta(db, '/event/autumn-cup', BASE);
    expect(ev.statusCode).toBe(200);
    expect(ev.title).toBe('Autumn Cup | Riverside');
    expect(ev.image).toBe('/api/events/banners/abc123');

    const team = resolvePageMeta(db, '/team/safe-room', BASE);
    expect(team.statusCode).toBe(200);
    expect(team.title).toBe('Safe Room [SR] | Riverside');

    const share = resolvePageMeta(db, '/community/7', BASE);
    expect(share.statusCode).toBe(200);
    expect(share.title).toContain('Clean Minimal HUD');
    expect(share.image).toBe('/api/community/files/previews/deadbeef.png');

    const map = resolvePageMeta(db, '/map/l4d_vs_hospital01_apartment', BASE);
    expect(map.statusCode).toBe(200);
    expect(map.title).toContain('l4d_vs_hospital01_apartment');
    expect(map.title).toContain('No Mercy');
  });

  it('marks private/utility routes as 200 noindex and unknown paths as 404 noindex', () => {
    for (const p of ['/admin', '/admin/people/76561198000000001', '/cast/studio', '/clearance', '/clearance/0x686167', '/clearance/anything', '/link/discord', '/appeal']) {
      const m = resolvePageMeta(db, p, BASE);
      expect(m.statusCode, p).toBe(200);
      expect(m.noindex, p).toBe(true);
      expect(m.canonicalPath, p).toBeNull();
    }

    const missing = resolvePageMeta(db, '/not-a-real-route', BASE);
    expect(missing.statusCode).toBe(404);
    expect(missing.noindex).toBe(true);
  });

  it('escapes HTML special characters and script closings in injected tags', () => {
    const html = injectPageMeta(
      SHELL,
      {
        title: 'Test "</script><img src=x>',
        description: 'Desc & "quotes"',
        canonicalPath: '/test',
        statusCode: 200,
        ogType: 'website',
        jsonLd: { '@type': 'Thing', name: '</script><script>alert(1)</script>' },
      },
      BASE,
    );
    expect(html).not.toContain('</script><script>');
    expect(html).toContain('\\u003c/script>');
    expect(html).toContain('&lt;img src=x&gt;');
    expect(html).toContain('Desc &amp; &quot;quotes&quot;');
  });
});

describe('robots.txt & sitemap.xml', () => {
  it('builds robots.txt with disallowed private paths and sitemap pointer', () => {
    const robots = buildRobotsTxt(BASE);
    expect(robots).toContain('Disallow: /admin');
    expect(robots).toContain('Disallow: /widget/');
    expect(robots).toContain(`Sitemap: ${BASE}/sitemap.xml`);
  });

  it('builds sitemap.xml with static pages and published dynamic entries only', () => {
    const sid = '76561198000000001';
    db.prepare("INSERT INTO players (steamid, name, status) VALUES (?, 'Bill', 'active')").run(sid);
    db.prepare(
      `INSERT INTO news_posts (id, kind, title, body, author_id, created_at, updated_at, published_at)
       VALUES (1, 'news', 'Published', 'Body', ?, '2026-10-01T00:00:00Z', '2026-10-02T00:00:00Z', '2026-10-01T00:00:00Z'),
              (2, 'news', 'Draft', 'Body', ?, '2026-10-01T00:00:00Z', '2026-10-02T00:00:00Z', NULL)`,
    ).run(sid, sid);
    db.prepare(
      `INSERT INTO events (slug, name, organizer_steamid, entry_kind, status, starts_at, description, eligibility_json, checkin_json, roster_json, created_at, updated_at)
       VALUES ('pub-ev', 'Public Event', ?, 'team', 'announced', '2026-11-01T00:00:00Z', '', '{}', '{}', '{}', '2026-10-01T00:00:00Z', '2026-10-03T00:00:00Z'),
              ('draft-ev', 'Draft Event', ?, 'team', 'draft', '2026-11-01T00:00:00Z', '', '{}', '{}', '{}', '2026-10-01T00:00:00Z', '2026-10-03T00:00:00Z')`,
    ).run(sid, sid);

    const xml = buildSitemapXml(db, BASE);
    expect(xml).toContain(`<loc>${BASE}/</loc>`);
    expect(xml).toContain(`<loc>${BASE}/hud</loc>`);
    expect(xml).toContain(`<loc>${BASE}/news/1</loc>`);
    expect(xml).not.toContain(`/news/2`);
    expect(xml).toContain(`<loc>${BASE}/event/pub-ev</loc>`);
    expect(xml).not.toContain(`/event/draft-ev`);
  });

  it('serves /robots.txt, /sitemap.xml, and SEO-injected HTML from Fastify', async () => {
    const app = await buildServer({
      config: loadConfig({ PUBLIC_URL: BASE }),
      db,
      orchestrator: stubOrchestrator(),
      serverExec: async () => {},
    });
    try {
      const robots = await app.inject({ url: '/robots.txt' });
      expect(robots.statusCode).toBe(200);
      expect(robots.headers['content-type']).toContain('text/plain');
      expect(robots.body).toContain(`Sitemap: ${BASE}/sitemap.xml`);

      const sitemap = await app.inject({ url: '/sitemap.xml' });
      expect(sitemap.statusCode).toBe(200);
      expect(sitemap.headers['content-type']).toContain('application/xml');
      expect(sitemap.body).toContain(`<loc>${BASE}/how-to-play</loc>`);

      const home = await app.inject({ url: '/' });
      expect(home.statusCode).not.toBe(403);
      expect(home.headers['content-type']).toContain('text/html');
      if (home.statusCode === 200) {
        expect(home.body).toContain('<title>Riverside | Competitive Left 4 Dead 1 PUGs</title>');
        expect(home.body).toContain(`<link rel="canonical" href="${BASE}/">`);
      }

      const missing = await app.inject({ url: '/totally-missing-page' });
      expect(missing.statusCode).toBe(404);
      expect(missing.headers['content-type']).toContain('text/html');
    } finally {
      await app.close();
    }
  });
});
