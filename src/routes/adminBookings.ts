import type { FastifyInstance, FastifyReply } from 'fastify';
import type { DB } from '../db.js';
import { makeRequireMod } from './guards.js';
import { logAdmin } from '../admin/audit.js';
import { getServer } from '../serverPool.js';
import * as B from '../bookings/bookings.js';
import type { BookingRunner } from '../bookings/runner.js';
import { toxicFlag } from '../scrims/reviews.js';
import { bookingLimits, scrimsHolding } from '../bookings/rules.js';

export interface AdminBookingRow {
  id: number; purpose: 'scrim' | 'tournament'; state: string; ending: boolean; startsAt: string; endsAt: string; aName: string; bName: string;
  server: string | null; peak: { a: number; b: number }; endReason: string | null;
  /** Plan 2 Ruling 6: a side whose team (or pickup captain) carries the toxic flag. */
  toxic: { a: boolean; b: boolean };
  /** A tournament booking's event, so the row can point at the event desk
   *  (its tools run the match there, not Cancel/+1/End here). */
  eventId: number | null;
}

/** Server priority (Ruling 9): the scrim cap and the PUG reserve, both per
 *  region, and the scrims holding a box in each region with an enabled
 *  server or a scrim holding one (final review: the cap is per region, so
 *  is the count). */
export interface AdminBookingPriority { scrimMax: number; pugReserve: number; regions: { region: string; scrimsHolding: number }[] }

/**
 * The staff side of bookings (plan 4a): every open booking and those that
 * ended in the last day, with Cancel, Extend and End. Staff = admin or mod.
 * Not behind the competitive switch, so staff can always clean up after it
 * has been turned off. Every action is audited with logAdmin; a staff cancel
 * belongs to no side (scrim spec 3a: never counted against anyone).
 */
export async function adminBookingRoutes(app: FastifyInstance, opts: { db: DB; runner: BookingRunner | null }): Promise<void> {
  const { db, runner } = opts;
  const requireStaff = makeRequireMod(db);
  const refuse = (reply: FastifyReply, error: B.BookingError) =>
    reply.code(B.BOOKING_ERRORS[error].status).send({ error: B.BOOKING_ERRORS[error].text });
  const idOf = (params: unknown): number => Number((params as { id: string }).id);

  app.get('/api/admin/bookings', async (req, reply) => {
    if (!requireStaff(req, reply)) return;
    const nowMs = Date.now();
    const since = new Date(nowMs - 86_400_000).toISOString();
    const party = (s: B.SideRow) => (s.team_id !== null ? { teamId: s.team_id } : { captain: s.captain_steamid });
    const rows = db.prepare('SELECT * FROM bookings WHERE ended_at IS NULL OR ended_at > ? ORDER BY starts_at, id').all(since) as B.BookingRow[];
    const bookings: AdminBookingRow[] = rows.map((b) => {
      const [a, s] = B.sidesOf(db, b.id);
      return {
        id: b.id, purpose: b.purpose, state: b.state, ending: b.ending_at !== null, startsAt: b.starts_at, endsAt: b.ends_at,
        aName: B.sideName(db, a), bName: B.sideName(db, s),
        server: b.server_id !== null ? getServer(db, b.server_id)?.name ?? null : null,
        peak: { a: a.peak_present, b: s.peak_present }, endReason: b.end_reason,
        toxic: { a: toxicFlag(db, party(a), nowMs), b: toxicFlag(db, party(s), nowMs) },
        eventId: b.purpose === 'tournament'
          ? (db.prepare('SELECT event_id FROM event_matches WHERE booking_id = ? ORDER BY id DESC LIMIT 1').get(b.id) as { event_id: number } | undefined)?.event_id ?? null
          : null,
      };
    });
    const limits = bookingLimits(db);
    const regions = (db.prepare(
      `SELECT region FROM servers WHERE enabled = 1 AND test_realm = 0
        UNION SELECT region FROM bookings WHERE purpose = 'scrim' AND server_id IS NOT NULL AND ended_at IS NULL
        ORDER BY region`,
    ).all() as { region: string }[]).map(({ region }) => ({ region, scrimsHolding: scrimsHolding(db, region) }));
    return { bookings, priority: { scrimMax: limits.scrimMax, pugReserve: limits.reserve, regions } satisfies AdminBookingPriority };
  });

  app.post('/api/admin/bookings/:id/cancel', async (req, reply) => {
    const me = requireStaff(req, reply);
    if (!me) return;
    const id = idOf(req.params);
    const reason = (req.body as { reason?: unknown } | undefined)?.reason;
    const r = B.cancelBooking(db, { bookingId: id, by: me, staff: true, reason });
    if (!r.ok) return refuse(reply, r.error);
    logAdmin(db, me, 'booking_cancel', id, { reason: typeof reason === 'string' ? reason : null });
    runner?.onCancelled(id, me, B.getBooking(db, id)?.cancel_reason ?? null);
    return { ok: true };
  });

  /** Excuse a side's late cancel or no-show (plan 2 Ruling 2); answers the
   *  refreshed booking view, as the player actions do. */
  app.post('/api/admin/bookings/:id/excuse', async (req, reply) => {
    const me = requireStaff(req, reply);
    if (!me) return;
    const id = idOf(req.params);
    const b = (req.body ?? {}) as { side?: unknown; note?: unknown };
    const r = B.excuseMark(db, { bookingId: id, by: me, staff: true, side: b.side, note: b.note });
    if (!r.ok) return refuse(reply, r.error);
    logAdmin(db, me, 'booking_excuse', id, { side: r.value.side, note: typeof b.note === 'string' ? b.note.trim().slice(0, 200) : null });
    return B.bookingView(db, id, { steamid: me, staff: true });
  });

  app.post('/api/admin/bookings/:id/extend', async (req, reply) => {
    const me = requireStaff(req, reply);
    if (!me) return;
    const id = idOf(req.params);
    // A tournament match plays the campaigns its veto picked; the event runs
    // it, so a +1 here would only move a booked end tournaments never use.
    if (B.getBooking(db, id)?.purpose === 'tournament') {
      return reply.code(409).send({ error: 'The event runs this tournament match. Use the event desk.' });
    }
    const r = B.addCampaign(db, { bookingId: id, by: me, staff: true, campaign: ((req.body ?? {}) as { campaign?: unknown }).campaign });
    if (!r.ok) return refuse(reply, r.error);
    logAdmin(db, me, 'booking_extend', id, { endsAt: r.value.endsAt, gamesAllowed: r.value.gamesAllowed, campaign: r.value.campaign });
    runner?.onExtended(id);
    return { ok: true };
  });

  /** Add someone to a side (owner 2026-11-17: a sub turned up and only the
   *  captain could add them). Staff vouch, so they are accepted at once and
   *  on the box's list at the next minute's push. Answers the booking view. */
  app.post('/api/admin/bookings/:id/people', async (req, reply) => {
    const me = requireStaff(req, reply);
    if (!me) return;
    const id = idOf(req.params);
    if (B.getBooking(db, id)?.purpose === 'tournament') {
      return reply.code(409).send({ error: 'The event runs this tournament match. Use the event desk.' });
    }
    const b = (req.body ?? {}) as { side?: unknown; steamid?: unknown; role?: unknown };
    const r = B.addPerson(db, { bookingId: id, by: me, staff: true, side: b.side, steamid: b.steamid, role: b.role });
    if (!r.ok) return refuse(reply, r.error);
    logAdmin(db, me, 'booking_person_add', id, { side: b.side, steamid: b.steamid, role: b.role });
    runner?.onPersonAdded(id, String(b.steamid), me);
    return B.bookingView(db, id, { steamid: me, staff: true });
  });

  app.post('/api/admin/bookings/:id/people/:steamid/remove', async (req, reply) => {
    const me = requireStaff(req, reply);
    if (!me) return;
    const id = idOf(req.params);
    if (B.getBooking(db, id)?.purpose === 'tournament') {
      return reply.code(409).send({ error: 'The event runs this tournament match. Use the event desk.' });
    }
    const steamid = (req.params as { steamid: string }).steamid;
    const r = B.removePerson(db, { bookingId: id, by: me, staff: true, steamid });
    if (!r.ok) return refuse(reply, r.error);
    logAdmin(db, me, 'booking_person_remove', id, { steamid });
    return B.bookingView(db, id, { steamid: me, staff: true });
  });

  app.post('/api/admin/bookings/:id/end', async (req, reply) => {
    const me = requireStaff(req, reply);
    if (!me) return;
    const id = idOf(req.params);
    const r = B.endBooking(db, { bookingId: id, by: me, staff: true });
    if (!r.ok) return refuse(reply, r.error);
    logAdmin(db, me, 'booking_end', id);
    runner?.settle(id);
    return { ok: true };
  });
}
