import type { FastifyInstance } from 'fastify';
import type { DB } from '../db.js';
import { makeRequireAdmin } from './guards.js';
import { buildAltReport, buildAltReportHr2 } from '../altScoringReport.js';
import { logAdmin } from '../admin/audit.js';
import { healthRunRealMode, setHealthRunRealMode } from '../healthRunMode.js';

/** Health-run scoring in shadow mode: the alt score beside the real one.
 *  `?rule=hr2` (the default, the rule the servers compute now) or `?rule=hr1`
 *  (the history from 2026-11-18 until the hr2 plugins, as it was reported). */
export async function adminAltScoringRoutes(app: FastifyInstance, opts: { db: DB }): Promise<void> {
  const { db } = opts;
  const requireAdmin = makeRequireAdmin(db);

  app.get('/api/admin/balance/alt-scoring', async (req, reply) => {
    if (!requireAdmin(req, reply)) return reply;
    const rule = (req.query as { rule?: string }).rule ?? 'hr2';
    if (rule === 'hr1') return buildAltReport(db);
    if (rule === 'hr2') return buildAltReportHr2(db);
    return reply.code(400).send({ error: 'rule must be hr1 or hr2' });
  });

  // Health-run scoring real mode (src/healthRunMode.ts): what NEW queue PUGs
  // are scored by. A match keeps the rule it was created with.
  app.get('/api/admin/balance/alt-scoring/mode', async (req, reply) => {
    if (!requireAdmin(req, reply)) return reply;
    return { mode: healthRunRealMode(db) };
  });

  app.post('/api/admin/balance/alt-scoring/mode', async (req, reply) => {
    const adminId = requireAdmin(req, reply);
    if (!adminId) return reply;
    const mode = (req.body as { mode?: unknown } | undefined)?.mode;
    if (mode !== 'off' && mode !== 'all_pugs') return reply.code(400).send({ error: 'mode must be off or all_pugs' });
    const was = healthRunRealMode(db);
    setHealthRunRealMode(db, mode);
    if (was !== mode) logAdmin(db, adminId, 'health_run_mode', 'setting', { from: was, to: mode });
    return { mode };
  });
}
