import type { FastifyInstance, FastifyReply } from 'fastify';
import type { DB } from '../db.js';
import { makeRequireMod } from './guards.js';
import { logAdmin } from '../admin/audit.js';
import { NOT_HELD_SQL } from '../serverHolds.js';
import { PICK_ORDER_SQL } from '../serverPool.js';
import { getCampaignPool } from '../settings.js';
import { campaignRegistry } from '../campaignRegistry.js';
import * as store from '../saferoom/store.js';
import type { SaferoomRunner, SaferoomView } from '../saferoom/runner.js';

/** What the routes use of the runner (a fake in tests). */
export type SaferoomControl = Pick<SaferoomRunner, 'view' | 'startNight' | 'addGame' | 'endGame' | 'closeNight' | 'loadCampaign' | 'setSide'>;

export interface AdminSaferoomView {
  view: SaferoomView | null;
  /** Enabled pool boxes; free = idle and held by nothing (NOT_HELD_SQL). */
  boxes: { id: number; name: string; free: boolean }[];
  /** The PUG campaign pool, as the panel's map picker offers it: mirrors last. */
  campaigns: { slug: string; name: string }[];
  /** Open games a night may have at once (saferoom_max_games). */
  maxGames: number;
}

/** A loadCampaign refusal as an HTTP status. */
const LOAD_STATUS: Record<string, number> = {
  no_game: 404, live: 409, not_ready: 409, not_on_server: 409,
  unknown_campaign: 400, bad_map: 400, no_answer: 502, did_not_load: 502,
};

/**
 * The staff side of Saferoom Nights (design: "Admin panel"): open a night,
 * add and end games, load a campaign, move people between sides, close the
 * night. Staff = admin or mod; every write is audited with logAdmin. Ending a
 * game or the night answers at once: the wind-down (goodbye, kick, restart)
 * runs on the runner's chain and the panel's poll shows it finish.
 */
export async function adminSaferoomRoutes(app: FastifyInstance, opts: { db: DB; runner: SaferoomControl }): Promise<void> {
  const { db, runner } = opts;
  const requireStaff = makeRequireMod(db);
  const fail = (reply: FastifyReply, status: number, error: string) => reply.code(status).send({ error });
  const body = (req: { body?: unknown }) => (req.body ?? {}) as Record<string, unknown>;
  const isId = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v > 0;
  /** An open game of the open night, or null. */
  const openGame = (raw: unknown): store.GameRow | null => {
    const id = Number(raw);
    const night = store.openNight(db);
    const g = Number.isInteger(id) && id > 0 ? store.getGame(db, id) : null;
    return night && g && g.night_id === night.id && !g.ended_at ? g : null;
  };
  const background = (what: string, p: Promise<unknown>) => {
    p.catch((err: unknown) => console.error(`[saferoom] ${what} failed:`, err));
  };

  app.get('/api/admin/saferoom', async (req, reply) => {
    if (!requireStaff(req, reply)) return;
    const boxes = (db.prepare(
      `SELECT id, name, (status = 'idle' AND ${NOT_HELD_SQL}) AS free FROM servers
        WHERE enabled = 1 AND test_realm = 0 ORDER BY ${PICK_ORDER_SQL}`,
    ).all() as { id: number; name: string; free: number }[]).map((b) => ({ id: b.id, name: b.name, free: b.free === 1 }));
    const registry = campaignRegistry(db);
    const entries = getCampaignPool(db).map((slug) => registry.get(slug)).filter((e) => e !== undefined && !e.practiceOnly);
    const campaigns = [...entries.filter((e) => e!.category !== 'mirror'), ...entries.filter((e) => e!.category === 'mirror')]
      .map((e) => ({ slug: e!.slug, name: e!.name }));
    return { view: runner.view(), boxes, campaigns, maxGames: store.maxGames(db) } satisfies AdminSaferoomView;
  });

  app.post('/api/admin/saferoom/start', async (req, reply) => {
    const me = requireStaff(req, reply);
    if (!me) return;
    const games = body(req).games;
    if (!isId(games) || games > 6) return fail(reply, 400, 'games must be a whole number from 1 to 6');
    try {
      const night = runner.startNight(me, games);
      logAdmin(db, me, 'saferoom_start', night.id, { games });
      return { ok: true, nightId: night.id };
    } catch (err) {
      if (err instanceof Error && err.message === 'night_open') return fail(reply, 409, 'night_open');
      throw err;
    }
  });

  app.post('/api/admin/saferoom/games', async (req, reply) => {
    const me = requireStaff(req, reply);
    if (!me) return;
    const serverId = body(req).serverId;
    if (serverId !== undefined && serverId !== null && !isId(serverId)) return fail(reply, 400, 'serverId must be a server id');
    const night = store.openNight(db);
    if (!night) return fail(reply, 404, 'no night is open');
    try {
      const game = runner.addGame(night.id, serverId ?? null);
      logAdmin(db, me, 'saferoom_add_game', game.id, { nightId: night.id, number: game.number, serverId: serverId ?? null });
      return { ok: true, gameId: game.id };
    } catch (err) {
      const code = err instanceof Error ? err.message : '';
      if (code === 'max_games') return fail(reply, 409, 'max_games');
      if (code === 'no_such_server') return fail(reply, 400, 'no such server');
      if (code === 'night_closed') return fail(reply, 404, 'no night is open');
      throw err;
    }
  });

  app.post('/api/admin/saferoom/games/:id/end', async (req, reply) => {
    const me = requireStaff(req, reply);
    if (!me) return;
    const g = openGame((req.params as { id: string }).id);
    if (!g) return fail(reply, 404, 'no such open game');
    logAdmin(db, me, 'saferoom_end_game', g.id, { nightId: g.night_id, number: g.number });
    background(`game ${g.id} end`, runner.endGame(g.id, 'staff'));
    return { ok: true };
  });

  app.post('/api/admin/saferoom/games/:id/campaign', async (req, reply) => {
    const me = requireStaff(req, reply);
    if (!me) return;
    const slug = body(req).slug;
    if (typeof slug !== 'string' || slug.length === 0 || slug.length > 64) return fail(reply, 400, 'slug must be a campaign');
    const g = openGame((req.params as { id: string }).id);
    if (!g) return fail(reply, 404, 'no such open game');
    const r = await runner.loadCampaign(g.id, slug);
    logAdmin(db, me, 'saferoom_load_campaign', g.id, { slug, ok: r.ok, ...(r.ok ? {} : { error: r.error }) });
    if (!r.ok) return fail(reply, LOAD_STATUS[r.error] ?? 409, r.error);
    return { ok: true };
  });

  app.post('/api/admin/saferoom/side', async (req, reply) => {
    const me = requireStaff(req, reply);
    if (!me) return;
    const b = body(req);
    const { steamid, side, gameId } = b;
    if (typeof steamid !== 'string' || !/^\d{17}$/.test(steamid)) return fail(reply, 400, 'steamid must be a SteamID64');
    if (side !== 'a' && side !== 'b' && side !== null) return fail(reply, 400, "side must be 'a', 'b' or null");
    if (gameId !== undefined && gameId !== null && !isId(gameId)) return fail(reply, 400, 'gameId must be a game id');
    if (!store.openNight(db)) return fail(reply, 404, 'no night is open');
    try {
      await runner.setSide(steamid, side, gameId ?? undefined);
    } catch (err) {
      const code = err instanceof Error ? err.message : '';
      if (code === 'no_night') return fail(reply, 404, 'no night is open');
      if (code === 'unknown_person') return fail(reply, 400, 'that person is in no game of this night');
      throw err;
    }
    logAdmin(db, me, 'saferoom_side', steamid, { side, gameId: gameId ?? null }, { quiet: true });
    return { ok: true };
  });

  app.post('/api/admin/saferoom/close', async (req, reply) => {
    const me = requireStaff(req, reply);
    if (!me) return;
    const night = store.openNight(db);
    if (!night) return fail(reply, 404, 'no night is open');
    logAdmin(db, me, 'saferoom_close', night.id);
    background('night close', runner.closeNight('staff'));
    return { ok: true };
  });
}
