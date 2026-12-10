import type { FastifyInstance } from 'fastify';
import type { DB } from '../db.js';
import type { Matchmaker } from '../matchmaker.js';
import { makeRequireActive, makeRequireAdmin } from './guards.js';
import { publicBans } from '../admin/players.js';
import { fileReport, matchReportTargets } from '../tickets/filing.js';
import { streamsView } from '../streamsView.js';
import { sideGamesEnabled } from '../sideGames.js';
import { dismissAbortNotices } from '../matchAborts.js';
import { isQueueMode, unrankedQueueEnabled, type QueueMode } from '../queueMode.js';

export interface ApiRouteOpts {
  db: DB;
  matchmaker: Matchmaker;
  adminSteamIds: string[];
  broadcast: (event: string) => void;
  /** Queue again when this match ends (src/matchRequeue.ts). */
  requeue?: (matchId: number, steamid: string, on: boolean) => { ok: true } | { ok: false; error: string };
}

/** The queue a join or leave is for: `{ mode }` in the body, ranked when
 *  absent (the body a ranked-only page has always sent: none). Null for
 *  anything else, which the route refuses with a 400. */
export function bodyQueueMode(body: unknown): QueueMode | null {
  const mode = (body ?? {}) as { mode?: unknown };
  if (mode.mode === undefined) return 'ranked';
  return isQueueMode(mode.mode) ? mode.mode : null;
}

export const BAD_MODE = 'mode must be ranked or unranked';

export async function apiRoutes(app: FastifyInstance, opts: ApiRouteOpts): Promise<void> {
  const { db, matchmaker, adminSteamIds, broadcast } = opts;
  const requireActive = makeRequireActive(db);

  /** Who is streaming, in three tiers. Public: a page anyone can open is the
   *  point, and no session changes what it shows. Serialises the Twitch login
   *  and never the Twitch id, because the login is the only Twitch identifier
   *  that is already public. */
  app.get('/api/streams', async (req) => {
    const { all } = req.query as { all?: string };
    return streamsView(db, { engaged: matchmaker.engagedIds(), all: all === '1' });
  });

  app.post('/api/queue/join', async (req, reply) => {
    const steamid = requireActive(req, reply);
    if (!steamid) return;
    const mode = bodyQueueMode(req.body);
    if (!mode) return reply.code(400).send({ error: BAD_MODE });
    const result = matchmaker.join(steamid, mode, 'site');
    if (!result.ok) return reply.code(409).send({ error: result.error });
    return { ok: true };
  });

  /** The "Queue again when this match ends" toggle, the site's twin of !rq. */
  app.post('/api/queue/requeue', async (req, reply) => {
    const steamid = requireActive(req, reply);
    if (!steamid) return;
    const body = (req.body ?? {}) as { matchId?: unknown; on?: unknown };
    if (typeof body.matchId !== 'number' || !Number.isInteger(body.matchId) || typeof body.on !== 'boolean') {
      return reply.code(400).send({ error: 'matchId and on are required' });
    }
    const r = opts.requeue?.(body.matchId, steamid, body.on) ?? { ok: false as const, error: 'not available' };
    if (!r.ok) return reply.code(409).send({ error: r.error });
    return { ok: true };
  });

  app.post('/api/queue/leave', async (req, reply) => {
    const steamid = requireActive(req, reply);
    if (!steamid) return;
    const mode = bodyQueueMode(req.body);
    if (!mode) return reply.code(400).send({ error: BAD_MODE });
    matchmaker.leave(steamid, mode);
    return { ok: true };
  });

  app.post('/api/queue/side', async (req, reply) => {
    const steamid = requireActive(req, reply);
    if (!steamid) return;
    const { on } = (req.body ?? {}) as { on?: unknown };
    if (typeof on !== 'boolean') return reply.code(400).send({ error: 'on must be true or false' });
    // Opting out always works, so an opt-in from before the switch went off
    // can still be cleared.
    if (on && !sideGamesEnabled(db)) return reply.code(409).send({ error: 'side games are off' });
    const r = matchmaker.setSideOptIn(steamid, on);
    if (!r.ok) return reply.code(409).send({ error: r.error });
    return { ok: true };
  });

  /** Dismiss the "your ready check failed" notice on the Play page. */
  app.post('/api/lobby/dismiss-notice', async (req, reply) => {
    const steamid = requireActive(req, reply);
    if (!steamid) return;
    matchmaker.dismissNotice(steamid);
    return { ok: true };
  });

  /** Dismiss the "your match was aborted" notice on the Play page. Stored
   *  (src/matchAborts.ts), so this is what clears it, not a reload. */
  app.post('/api/match/dismiss-abort-notice', async (req, reply) => {
    const steamid = requireActive(req, reply);
    if (!steamid) return;
    dismissAbortNotices(db, steamid);
    return { ok: true };
  });

  app.post('/api/lobby/ready', async (req, reply) => {
    const steamid = requireActive(req, reply);
    if (!steamid) return;
    const result = matchmaker.ready(steamid);
    if (!result.ok) return reply.code(409).send({ error: result.error });
    return { ok: true };
  });

  app.post('/api/lobby/vote', async (req, reply) => {
    const steamid = requireActive(req, reply);
    if (!steamid) return;
    const { campaign } = (req.body ?? {}) as { campaign?: string };
    if (!campaign || !matchmaker.vote(steamid, campaign)) {
      return reply.code(409).send({ error: 'invalid vote' });
    }
    return { ok: true };
  });

  app.get('/api/state', async (req, reply) => {
    const steamid = requireActive(req, reply);
    if (!steamid) return;
    return { ...matchmaker.stateFor(steamid), sideGame: app.sideGames?.view(steamid) ?? null, sideGamesEnabled: sideGamesEnabled(db) };
  });

  app.get('/api/matches/:id/report-eligibility', async (req, reply) => {
    const steamid = requireActive(req, reply);
    if (!steamid) return;
    const e = matchReportTargets(db, Number((req.params as { id: string }).id), steamid);
    return e.canReport ? e : { canReport: false, reason: e.reason };
  });

  app.post('/api/matches/:id/reports', async (req, reply) => {
    const steamid = requireActive(req, reply);
    if (!steamid) return;
    const body = (req.body ?? {}) as Record<string, unknown>;
    const r = fileReport(db, steamid, { ...body, matchId: Number((req.params as { id: string }).id) }, { adminSteamIds });
    if (!r.ok) return reply.code(r.status).send({ error: r.error });
    broadcast('refresh');
    return { ok: true };
  });

  // Public on purpose: the point is that people can watch the queue fill
  // without signing in. Carries nothing viewer-relative and no connect block.
  // `unranked` is the Unranked queue in the same public shape, null while its
  // switch (unranked_queue_enabled) is off.
  app.get('/api/queue', async () => ({
    ...matchmaker.publicQueue(), sideGame: app.sideGames?.publicView() ?? null, sideGamesEnabled: sideGamesEnabled(db),
    unranked: unrankedQueueEnabled(db) ? matchmaker.publicQueue('unranked') : null,
  }));

  /** The ban list. Admins only for now (owner's ruling, 2026-09-20): it was
   *  built to be public and publicBans still returns nothing an ordinary
   *  player should not see, so opening it up again is this one guard. */
  app.get('/api/bans', async (req, reply) => {
    const adminId = makeRequireAdmin(db)(req, reply);
    if (!adminId) return reply;
    const { q } = req.query as { q?: string };
    return { bans: publicBans(db, adminId, typeof q === 'string' ? q.slice(0, 64) : '') };
  });
}
