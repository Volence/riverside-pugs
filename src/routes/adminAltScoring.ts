import type { FastifyInstance } from 'fastify';
import type { DB } from '../db.js';
import { makeRequireAdmin } from './guards.js';
import { buildAltReport, buildAltReportHr2 } from '../altScoringReport.js';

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
}
