import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { rename, rm, stat, statfs } from 'node:fs/promises';
import { join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { FastifyInstance } from 'fastify';
import multipart from '@fastify/multipart';
import type { DB } from '../db.js';
import { makeRequireAdmin } from './guards.js';
import { logAdmin } from '../admin/audit.js';
import { CAMPAIGNS, MIRROR_CAMPAIGNS } from '../campaigns.js';
import { campaignRegistry, invalidateCampaignCache, stockChaptersOf } from '../campaignRegistry.js';
import { allMapsToPlay, clearMapsToPlay, setMapsToPlay } from '../campaignRules.js';
import { transportFor } from '../addonsTransport.js';
import { installCampaign, uninstallCampaign, type InstallTarget } from '../campaignInstall.js';
import {
  chaptersOf, deleteCampaign, getCampaign, insertDraft, installsOf,
  listCampaigns, publishCampaign, setPracticeOnly, setNeedsL4d2Pack,
} from '../customCampaigns.js';
import { listVpkPaths, missionFromVpk, MissionError } from '../vpk.js';
import { collisionMessage, consistencyCollisions, loadConsistencyList } from '../consistencyList.js';
import type { ServerRow } from '../serverPool.js';
import { getCampaignPool, setSetting } from '../settings.js';
import { currentZip, sweepCampaignZips, type CampaignZipDeps } from '../campaignZip.js';
import { publicUrlFor } from '../r2.js';

/** Headroom the box must keep after an upload lands. A game server that fills
 *  its partition stops serving; a refused upload is a message, a full disk is
 *  an outage. */
const DISK_FLOOR_BYTES = 2 * 1024 * 1024 * 1024;

export interface CampaignRouteOpts {
  db: DB;
  addonsDir: string;
  /** Injectable for tests. Defaults to a real statfs on the addons directory,
   *  which would otherwise make the disk-floor test pass or fail depending on
   *  how full the machine running it happens to be. */
  freeBytes?: () => Promise<number>;
  /** Servers to push a published campaign to, or pull a deleted one from.
   *  Injectable for tests, so a background install's per-server results can
   *  be asserted against a fake transport instead of a real servers table and
   *  transportFor (which would mean touching a real filesystem or FTP config
   *  per test). Defaults to every enabled server, resolved through
   *  transportFor exactly as production does. */
  installTargets?: () => InstallTarget[];
  /** Overrides the multipart file-size limit. Production leaves this at 2 GB;
   *  tests inject a small number to exercise the truncation path without
   *  uploading gigabytes of data. */
  maxUploadBytes?: number;
  /** Where the enforced file list is read from. Production leaves this unset
   *  and gets the committed consistency/configs/l4d_consistency.cfg; tests
   *  point it at a missing file to exercise the refuse-everything path. */
  consistencyListPath?: string;
  /** Zipped downloads in R2 (campaignZip.ts), or null/absent when R2 is not
   *  configured, in which case every campaign is served as its raw VPK. */
  zips?: CampaignZipDeps | null;
}

export async function campaignRoutes(
  app: FastifyInstance, opts: CampaignRouteOpts,
): Promise<void> {
  const { db, addonsDir } = opts;
  const zips = opts.zips ?? null;
  const zipOf = (c: Parameters<typeof currentZip>[0]) => (zips ? currentZip(c) : null);
  const requireAdmin = makeRequireAdmin(db);
  const freeBytes = opts.freeBytes
    ?? (async () => { const s = await statfs(addonsDir); return s.bsize * s.bavail; });
  const maxUploadBytes = opts.maxUploadBytes ?? 2 * 1024 * 1024 * 1024;
  // Read once, at startup. The list changes only with a deploy, which
  // restarts this process anyway. Null means it could not be trusted, and the
  // upload route then refuses rather than checking nothing; the loader has
  // already said why on stderr.
  const forcedPaths = loadConsistencyList(opts.consistencyListPath);

  // throwFileSizeLimit: false keeps a too-large upload as a plain
  // part.file.truncated flag once the pipeline below settles, rather than an
  // exception thrown mid-stream that would otherwise have to be caught around
  // the pipeline call and turned back into the same 413.
  await app.register(multipart, {
    throwFileSizeLimit: false,
    limits: { fileSize: maxUploadBytes, files: 1 },
  });

  const defaultTargets = (): InstallTarget[] =>
    (db.prepare('SELECT * FROM servers WHERE enabled = 1 AND test_realm = 0').all() as ServerRow[])
      .map((s) => ({ id: s.id, transport: transportFor(s) }));
  const targets = opts.installTargets ?? defaultTargets;

  app.get('/api/campaigns/custom', async () => {
    // Every published campaign is listed, whether or not it is poolable. If it
    // is installed on the servers a player should be able to get it, and the
    // inPool flag is what tells them which ones they actually need: that is the
    // whole job of the badge, and filtering to poolable campaigns here would
    // leave it nothing to distinguish. Read once rather than per campaign.
    const pool = new Set(getCampaignPool(db));
    return {
      campaigns: listCampaigns(db, { state: 'published' }).map((c) => ({
        slug: c.slug, name: c.name, sizeBytes: c.size_bytes, sha256: c.sha256,
        // What the Download button actually hands over: the zip when there
        // is one, else null and the raw VPK at sizeBytes.
        zipBytes: zipOf(c)?.bytes ?? null,
        filename: c.vpk_filename, notes: c.notes, inPool: pool.has(c.slug),
        practiceOnly: c.practice_only === 1,
        needsL4d2Pack: c.needs_l4d2_pack === 1,
        chapters: chaptersOf(db, c.slug).map((ch) => ({
          map: ch.map, display: ch.display, included: ch.included === 1,
        })),
      })),
    };
  });

  // Every campaign's display name, for a client that has to render one
  // synchronously in twenty places. Public and tiny: names are not secret and
  // the page needs them before it can draw a match card.
  app.get('/api/campaigns/names', async () => {
    const names: Record<string, string> = {};
    for (const c of campaignRegistry(db).values()) names[c.slug] = c.name;
    return { names };
  });

  app.get('/download/campaign/:slug', async (req, reply) => {
    const { slug } = req.params as { slug: string };
    const c = getCampaign(db, slug);
    if (!c || c.state !== 'published') return reply.code(404).send({ error: 'no such campaign' });
    const zip = zipOf(c);
    if (zip && zips) return reply.redirect(publicUrlFor(zips.r2, zip.key), 302);
    // The path comes from the row, never from the URL. The slug only indexes
    // into the database; it never gets joined to addonsDir directly.
    const path = join(addonsDir, c.vpk_filename);
    let onDisk: Awaited<ReturnType<typeof stat>>;
    try {
      onDisk = await stat(path);
    } catch {
      return reply.code(404).send({ error: 'file missing' });
    }
    if (onDisk.size !== c.size_bytes) {
      req.log.error({ slug, expected: c.size_bytes, actual: onDisk.size },
        'campaign VPK on disk no longer matches its recorded size, refusing to serve');
      return reply.code(404).send({ error: 'file changed' });
    }
    return reply
      .header('content-type', 'application/octet-stream')
      .header('content-disposition', `attachment; filename="${c.vpk_filename}"`)
      .header('content-length', String(c.size_bytes))
      .send(createReadStream(path));
  });

  app.get('/api/admin/campaigns', async (req, reply) => {
    if (!requireAdmin(req, reply)) return reply;
    // statfs('') throws when addonsDir is unconfigured, and a real directory
    // can also vanish or become unreadable. The list itself doesn't depend on
    // any of that, so degrade to "can't report free space" rather than 500ing
    // the whole panel over a number nobody strictly needs to see it.
    let free: number | null = null;
    try {
      free = await freeBytes();
    } catch (err) {
      req.log.error({ err }, 'could not read free disk space for the campaigns panel');
    }
    const rules = allMapsToPlay(db);
    const registry = campaignRegistry(db);
    const custom = listCampaigns(db).map((c) => ({
      ...c, chapters: chaptersOf(db, c.slug), installs: installsOf(db, c.slug),
      mapsToPlay: rules.get(c.slug) ?? null,
      maps: registry.get(c.slug)?.maps ?? [],
      stock: false,
      practiceOnly: c.practice_only === 1,
      needsL4d2Pack: c.needs_l4d2_pack === 1,
    }));
    // The stock four have no custom_campaigns row, but an admin wants to drop
    // a stock finale for exactly the same reason as a custom one, so they get
    // a row here too: published, no installs (nothing to install), no upload
    // controls (the UI hides those behind `stock`).
    const stock = [...registry.values()].filter((c) => !c.custom).map((c) => {
      // Synthesized rather than read off a custom_campaigns-style table: the
      // stock four have none. Shaped like AdminChapter anyway so the admin
      // panel can reuse the same ChapterList component a custom card uses,
      // rather than a second rendering path for the same "map, display,
      // is this the finale" data.
      // A mirror's list is hardcoded (MIRROR_CAMPAIGNS), not read from a
      // mission file, so its chapters carry no display names.
      const missionChapters = c.mirrorOf
        ? c.maps.map((map) => ({ map, display: null }))
        : stockChaptersOf(db, c.slug);
      const chapters = missionChapters.map((ch, i) => ({
        slug: c.slug, ordinal: i, map: ch.map, display: ch.display,
        is_finale: i === missionChapters.length - 1 ? 1 : 0,
        included: 1, play_order: null,
      }));
      return {
        slug: c.slug, name: c.name, vpk_filename: '', size_bytes: 0, sha256: '',
        state: 'published' as const, enabled: 1, uploaded_by: null, uploaded_at: 0,
        notes: null, chapters, installs: [],
        mapsToPlay: rules.get(c.slug) ?? null, maps: c.maps, stock: true,
      };
    });
    return { free, campaigns: [...custom, ...stock] };
  });

  app.post('/api/admin/campaigns', async (req, reply) => {
    const adminId = requireAdmin(req, reply);
    if (!adminId) return reply;
    if (!addonsDir) return reply.code(503).send({ error: 'no addons directory configured' });

    const part = await req.file();
    if (!part) return reply.code(400).send({ error: 'no file' });

    // part.file has no length up front (multipart doesn't declare one per
    // part), but the whole request's content-length is a fair upper bound on
    // the file it carries, boundary overhead included. Without it, a 1.9 GB
    // upload onto a disk with 2.1 GB free would clear a flat 2 GB floor and
    // then nearly fill the partition that srcds also runs on. When the
    // header is missing, fall back to the flat floor rather than guessing.
    const declaredSize = Number(req.headers['content-length']);
    const floor = DISK_FLOOR_BYTES + (Number.isFinite(declaredSize) ? declaredSize : 0);
    const free = await freeBytes();
    if (free < floor) {
      return reply.code(507).send({ error: 'not enough free disk space on the server' });
    }

    // Streamed to a temp name in the addons directory itself, so the final
    // move below is a same-filesystem rename rather than a copy, and cleaned
    // up in the finally below so a failed upload never leaves a .part file
    // behind.
    const tmp = join(addonsDir, `.upload-${randomUUID()}.part`);
    try {
      const hash = createHash('sha256');
      let size = 0;
      // A Transform between the source and the file is the one and only
      // consumer of part.file. Attaching a separate 'data' listener would put
      // the stream into flowing mode and race the pipeline also reading it,
      // risking a hash that does not match what pipeline actually wrote.
      const meter = new Transform({
        transform(chunk: Buffer, _enc, cb) {
          hash.update(chunk);
          size += chunk.length;
          cb(null, chunk);
        },
      });
      await pipeline(part.file, meter, createWriteStream(tmp));
      // throwFileSizeLimit: false above means this is a flag to check, not an
      // exception the pipeline would have thrown. 413 is the honest status
      // for "your file exceeded the limit", not a 500.
      if (part.file.truncated) {
        return reply.code(413).send({ error: 'file exceeded the upload size limit' });
      }

      let mission;
      try {
        mission = missionFromVpk(tmp);
      } catch (err) {
        if (err instanceof MissionError) return reply.code(400).send({ error: err.message });
        throw err;
      }
      if (!mission) {
        return reply.code(400).send({ error: 'no versus mission found in that VPK' });
      }

      // After the mission check, so a file that is not a campaign at all gets
      // the plainer message, and before anything is renamed into place or
      // written to the database, so a refusal leaves nothing behind (the
      // finally below removes the temp file).
      if (!forcedPaths) {
        return reply.code(503).send({
          error: 'the enforced file list could not be loaded, so uploads are refused until it is; see the server log',
        });
      }
      let shipped: string[];
      try {
        shipped = listVpkPaths(tmp);
      } catch {
        // The mission entry parsed but the directory after it is cut short.
        // A rejected upload, not a crashed request, as in missionFromVpk.
        return reply.code(400).send({ error: 'that VPK has a damaged file directory' });
      }
      const collisions = consistencyCollisions(shipped, forcedPaths);
      if (collisions.length > 0) {
        return reply.code(422).send({ error: collisionMessage(collisions), collisions });
      }

      const slug = mission.name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
      if (!slug) return reply.code(400).send({ error: 'mission has no usable name' });
      if (CAMPAIGNS[slug] || MIRROR_CAMPAIGNS[slug] || getCampaign(db, slug)) {
        return reply.code(409).send({ error: `a campaign named ${slug} already exists` });
      }

      const sha256 = hash.digest('hex');
      const filename = `${slug}.vpk`;
      await rename(tmp, join(addonsDir, filename));
      insertDraft(db, {
        slug, name: mission.displayTitle, vpkFilename: filename,
        sizeBytes: size, sha256, uploadedBy: adminId,
      }, mission.chapters.map((c) => ({ map: c.map, display: c.display, isFinale: false })));
      logAdmin(db, adminId, 'campaign_upload', slug, { name: mission.displayTitle, sizeBytes: size });
      invalidateCampaignCache();

      return {
        slug, name: mission.displayTitle, sizeBytes: size, sha256,
        chapters: chaptersOf(db, slug),
      };
    } finally {
      await rm(tmp, { force: true });
    }
  });

  app.post('/api/admin/campaigns/:slug/publish', async (req, reply) => {
    const adminId = requireAdmin(req, reply);
    if (!adminId) return reply;
    const { slug } = req.params as { slug: string };
    const c = getCampaign(db, slug);
    if (!c) return reply.code(404).send({ error: 'no such campaign' });
    const name = String((req.body as { name?: string } | undefined)?.name ?? c.name).trim().slice(0, 80);
    if (!name) return reply.code(400).send({ error: 'name cannot be empty' });
    publishCampaign(db, slug, name);
    invalidateCampaignCache();
    logAdmin(db, adminId, 'campaign_publish', slug, { from: c.name, to: name });
    // Not awaited: a 300 MB FTP upload must not hold the request open, and
    // every result is recorded per server (setInstall) for the panel to show.
    // installCampaign is contracted not to throw, but this process also runs
    // the matchmaker queue and match orchestration, and Node exits on an
    // unhandled rejection: the .catch is a backstop against that contract
    // ever being violated, not an expectation that it will be.
    void installCampaign(db, slug, {
      sourcePath: join(addonsDir, c.vpk_filename), servers: targets(),
    }).catch((err) => req.log.error({ err, slug }, 'installCampaign rejected unexpectedly'));
    // Its zipped download, in the background; served raw until that lands.
    if (zips) void sweepCampaignZips(db, zips);
    return { ok: true };
  });

  app.post('/api/admin/campaigns/:slug/reinstall', async (req, reply) => {
    const adminId = requireAdmin(req, reply);
    if (!adminId) return reply;
    const { slug } = req.params as { slug: string };
    const c = getCampaign(db, slug);
    if (!c) return reply.code(404).send({ error: 'no such campaign' });
    // Reinstall changes no row the registry reads (only install state, which
    // the registry doesn't cache), but every admin mutation here invalidates
    // unconditionally rather than each one reasoning about whether it needs to.
    invalidateCampaignCache();
    logAdmin(db, adminId, 'campaign_reinstall', slug);
    // See the .catch note on the publish route above: same backstop, same
    // reason.
    void installCampaign(db, slug, {
      sourcePath: join(addonsDir, c.vpk_filename), servers: targets(),
    }).catch((err) => req.log.error({ err, slug }, 'installCampaign rejected unexpectedly'));
    return { ok: true };
  });

  app.post('/api/admin/campaigns/:slug/maps-to-play', async (req, reply) => {
    const adminId = requireAdmin(req, reply);
    if (!adminId) return reply;
    const { slug } = req.params as { slug: string };
    // Stock campaigns are configurable here too and have no custom_campaigns
    // row, so validate against the registry rather than that table.
    if (!campaignRegistry(db).has(slug)) return reply.code(404).send({ error: 'no such campaign' });

    // No invalidateCampaignCache() below. The rule is read per match by
    // stopAfterMap, not cached in the registry, so invalidating would just be
    // cache churn on every save.
    const raw = (req.body as { maps?: number | null } | undefined)?.maps ?? null;
    if (raw === null) {
      clearMapsToPlay(db, slug);
      logAdmin(db, adminId, 'campaign_maps_to_play', slug, { maps: null });
      return { ok: true };
    }
    if (!Number.isInteger(raw) || raw < 1) {
      return reply.code(400).send({ error: 'maps must be a whole number of at least 1' });
    }
    setMapsToPlay(db, slug, raw);
    logAdmin(db, adminId, 'campaign_maps_to_play', slug, { maps: raw });
    return { ok: true };
  });

  // A practice map (Hunter Training) installs and downloads like any custom
  // campaign but is never offered for the PUG pool (poolableCampaigns).
  app.post('/api/admin/campaigns/:slug/practice-only', async (req, reply) => {
    const adminId = requireAdmin(req, reply);
    if (!adminId) return reply;
    const { slug } = req.params as { slug: string };
    const raw = (req.body as { practiceOnly?: unknown } | undefined)?.practiceOnly;
    if (typeof raw !== 'boolean') return reply.code(400).send({ error: 'practiceOnly must be true or false' });
    const c = getCampaign(db, slug);
    if (!c) return reply.code(404).send({ error: 'no such campaign' });
    // poolableCampaigns hides a practice map from the pool editor, and the
    // lobby reads map_pool as saved, so a flagged campaign still sitting in
    // the pool would stay a vote option nobody could see to untick. Pruned
    // here, with the same "only campaign in the pool" refusal as DELETE.
    if (raw) {
      const pool = getCampaignPool(db);
      if (pool.includes(slug)) {
        const pruned = pool.filter((s) => s !== slug);
        if (pruned.length === 0) {
          return reply.code(409).send({
            error: `${c.name} is the only campaign in the pool; add another to the pool before making it practice only`,
          });
        }
        setSetting(db, 'map_pool', JSON.stringify(pruned));
      }
    }
    setPracticeOnly(db, slug, raw);
    invalidateCampaignCache();
    logAdmin(db, adminId, 'campaign_practice_only', slug, { practiceOnly: raw });
    return { ok: true };
  });

  // Only changes what the public campaigns page says: a converted L4D2
  // campaign is missing models and textures without the L4D2 pack.
  app.post('/api/admin/campaigns/:slug/needs-l4d2-pack', async (req, reply) => {
    const adminId = requireAdmin(req, reply);
    if (!adminId) return reply;
    const { slug } = req.params as { slug: string };
    const raw = (req.body as { needsL4d2Pack?: unknown } | undefined)?.needsL4d2Pack;
    if (typeof raw !== 'boolean') return reply.code(400).send({ error: 'needsL4d2Pack must be true or false' });
    if (!setNeedsL4d2Pack(db, slug, raw)) return reply.code(404).send({ error: 'no such campaign' });
    logAdmin(db, adminId, 'campaign_needs_l4d2_pack', slug, { needsL4d2Pack: raw });
    return { ok: true };
  });

  app.delete('/api/admin/campaigns/:slug', async (req, reply) => {
    const adminId = requireAdmin(req, reply);
    if (!adminId) return reply;
    const { slug } = req.params as { slug: string };
    const c = getCampaign(db, slug);
    if (!c) return reply.code(404).send({ error: 'no such campaign' });

    // map_pool is a persisted setting nothing else prunes. Left alone, a
    // deleted campaign stays a vote option: the orchestrator's own guard
    // (src/orchestrator.ts) now refuses to changelevel into a campaign the
    // registry has lost, but that guard is a last resort at match start, not
    // a substitute for keeping the pool itself honest. Refusing the delete
    // outright when this is the only pooled campaign, rather than silently
    // falling back to the stock four: an admin who narrowed the pool on
    // purpose (a custom-only event, say) did not ask for four campaigns they
    // did not pick to reappear the moment they delete one file.
    const pool = getCampaignPool(db);
    if (pool.includes(slug)) {
      const pruned = pool.filter((s) => s !== slug);
      if (pruned.length === 0) {
        return reply.code(409).send({
          error: `${c.name} is the only campaign in the pool; add another to the pool before deleting it`,
        });
      }
      setSetting(db, 'map_pool', JSON.stringify(pruned));
    }

    await uninstallCampaign(db, slug, { servers: targets() });
    await rm(join(addonsDir, c.vpk_filename), { force: true });
    deleteCampaign(db, slug);
    // campaign_play_rules has no foreign key on slug (deliberately, so a stock
    // slug can be stored there too), so nothing else prunes this row. Without
    // this, re-uploading a VPK that resolves to the same slug would silently
    // inherit the deleted campaign's stop point.
    clearMapsToPlay(db, slug);
    invalidateCampaignCache();
    logAdmin(db, adminId, 'campaign_delete', slug, { name: c.name });
    return { ok: true };
  });
}
