import type { FastifyInstance } from 'fastify';
import type { DB } from '../db.js';
import { makeRequireAdmin, makeRequireMod } from './guards.js';
import { buildAltReport, buildAltReportHr2 } from '../altScoringReport.js';
import { logAdmin } from '../admin/audit.js';
import { healthRunRealMode, isHealthRunRealMode, setHealthRunRealMode, setHrPick } from '../healthRunMode.js';
import { clearNextOnModeChange, nextPickView, setLobbyPick, setNextPick } from '../healthRunPicks.js';

/** Health-run scoring in shadow mode: the alt score beside the real one.
 *  `?rule=hr2` (the default, the rule the servers compute now) or `?rule=hr1`
 *  (the history from 2026-11-18 until the hr2 plugins, as it was reported). */
export async function adminAltScoringRoutes(app: FastifyInstance, opts: { db: DB; broadcast?: (event: string) => void; lobbies?: { isOpenLobby(lobbyId: string): boolean } }): Promise<void> {
  const { db } = opts;
  const broadcast = opts.broadcast ?? (() => {});
  const requireAdmin = makeRequireAdmin(db);
  // Staff (admins and moderators) run health-run scoring: the setting, all
  // three positions, and the per-match pick (owner 2026-12-03: "let it be
  // staff to choose it and also to turn it on permanently"). The report
  // above stays admin only, like the rest of the Balance desk.
  const requireStaff = makeRequireMod(db);

  app.get('/api/admin/balance/alt-scoring', async (req, reply) => {
    if (!requireAdmin(req, reply)) return reply;
    const rule = (req.query as { rule?: string }).rule ?? 'hr2';
    if (rule === 'hr1') return buildAltReport(db);
    if (rule === 'hr2') return buildAltReportHr2(db);
    return reply.code(400).send({ error: 'rule must be hr1 or hr2' });
  });

  // Health-run scoring real mode (src/healthRunMode.ts): off, selected (the
  // queue PUGs staff pick) or all_pugs. The orchestrator reads it when it
  // sends a match's mode to its server; a match already sent keeps its rule.
  app.get('/api/admin/balance/alt-scoring/mode', async (req, reply) => {
    if (!requireStaff(req, reply)) return reply;
    return { mode: healthRunRealMode(db) };
  });

  app.post('/api/admin/balance/alt-scoring/mode', async (req, reply) => {
    const staffId = requireStaff(req, reply);
    if (!staffId) return reply;
    const mode = (req.body as { mode?: unknown } | undefined)?.mode;
    if (!isHealthRunRealMode(mode)) return reply.code(400).send({ error: 'mode must be off, selected or all_pugs' });
    const was = healthRunRealMode(db);
    setHealthRunRealMode(db, mode);
    if (was !== mode) {
      logAdmin(db, staffId, 'health_run_mode', 'setting', { from: was, to: mode });
      // Leaving Selected clears the one-shot "Next PUG is health-run".
      clearNextOnModeChange(db, was, mode, staffId);
      broadcast('refresh');
    }
    return { mode };
  });

  // The staff pick: this queue PUG is scored with health-run scoring (setting
  // 'selected'). Allowed until the orchestrator sends the mode to the server
  // (matches.score_mode_sent_at), refused after with a plain message.
  app.post('/api/admin/live/:matchId/health-run', async (req, reply) => {
    const staffId = requireStaff(req, reply);
    if (!staffId) return reply;
    const matchId = Number((req.params as { matchId: string }).matchId);
    if (!Number.isInteger(matchId) || matchId <= 0) return reply.code(400).send({ error: 'bad match id' });
    const picked = (req.body as { picked?: unknown } | undefined)?.picked;
    if (typeof picked !== 'boolean') return reply.code(400).send({ error: 'picked must be true or false' });
    const r = setHrPick(db, matchId, picked, staffId);
    if (!r.ok) return reply.code(r.status).send({ error: r.error });
    if (r.changed) {
      logAdmin(db, staffId, 'health_run_pick', matchId, { picked });
      broadcast('refresh');
    }
    return { ok: true, picked: r.picked };
  });

  // The lobby pick (src/healthRunPicks.ts): a pop in its ready check or vote,
  // copied onto the match when it completes. Same rules as the match pick.
  app.post('/api/admin/lobbies/:lobbyId/health-run', async (req, reply) => {
    const staffId = requireStaff(req, reply);
    if (!staffId) return reply;
    const lobbyId = (req.params as { lobbyId: string }).lobbyId;
    if (!/^lob_[A-Za-z0-9_]{1,80}$/.test(lobbyId)) return reply.code(400).send({ error: 'bad lobby id' });
    const picked = (req.body as { picked?: unknown } | undefined)?.picked;
    if (typeof picked !== 'boolean') return reply.code(400).send({ error: 'picked must be true or false' });
    const r = setLobbyPick(db, lobbyId, opts.lobbies?.isOpenLobby(lobbyId) ?? false, picked, staffId);
    if (!r.ok) return reply.code(r.status).send({ error: r.error });
    if (r.changed) {
      logAdmin(db, staffId, 'health_run_lobby_pick', lobbyId, { picked });
      broadcast('refresh');
    }
    return { ok: true, picked: r.picked };
  });

  // The one-shot "Next PUG is health-run": the next queue-PUG lobby to form
  // takes it (and gives it back if it ends without a match).
  app.get('/api/admin/health-run/next', async (req, reply) => {
    if (!requireStaff(req, reply)) return reply;
    return nextPickView(db);
  });

  app.post('/api/admin/health-run/next', async (req, reply) => {
    const staffId = requireStaff(req, reply);
    if (!staffId) return reply;
    const on = (req.body as { on?: unknown } | undefined)?.on;
    if (typeof on !== 'boolean') return reply.code(400).send({ error: 'on must be true or false' });
    const r = setNextPick(db, on, staffId);
    if (!r.ok) return reply.code(r.status).send({ error: r.error });
    if (r.changed) {
      logAdmin(db, staffId, 'health_run_next', 'next', { on });
      broadcast('refresh');
    }
    return nextPickView(db);
  });
}
