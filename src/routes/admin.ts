import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { DB } from '../db.js';
import { nextPickView } from '../healthRunPicks.js';
import { hasStaffFlag } from '../tickets/store.js';
import type { Matchmaker } from '../matchmaker.js';
import { makeRequireAdmin, makeRequireMod } from './guards.js';
import { queueActivity } from '../queueActivity.js';
import { lookStats } from '../mapLooks.js';
import { balanceLogSummary, recentBalanceLog, statBalanceConfig } from '../statBalance.js';
import type { ServerReleaser } from '../serverRelease.js';
import { getServer, listServers, serversMissingDlc4, setEnabled, setHasDlc4, setRestartAfterMatch, moveServer, type ServerRow } from '../serverPool.js';
import { serverHasDlc4 } from '../dlc4.js';
import { abortMatch, adminOverview, clearNoShowsOf, restoreAbandonRating, voidMatch, type BookingGameAborter } from '../admin/matches.js';
import { holdFor } from '../serverHolds.js';
import { extendNoShow } from '../noShow.js';
import { SETTINGS_SCHEMA, settingDef, validateSetting } from '../settingsSchema.js';
import { getCampaignPool, getSetting, getStickyCampaigns, setSetting } from '../settings.js';
import { recentBallots } from '../ballot.js';
import { logAdmin, recentActions } from '../admin/audit.js';
import { blockFromDuo, liftDuoBlock } from '../duos.js';
import { blockFromRanked, liftRankedBlock } from '../rankedBlocks.js';
import {
  activeBan, addNote, banPlayer, playerDetail, searchPlayers, unbanPlayer,
} from '../admin/players.js';
import { activatePlayer, getPlayer, unlinkDiscord } from '../players.js';
import { poolableCampaigns } from '../campaignRegistry.js';
import { clearPenalties, clearPenalty, liftTimeout } from '../penalties.js';
import { listSeasons, renameSeason, seasonResetPreview, startNewSeason } from '../seasons.js';
import { isSeasonTheme, parseEndsAt, setSeasonLook } from '../seasonThemes.js';
import { integrityBoard, integrityPlayer } from '../admin/integrity.js';
import { captureHealth, recentFlagFeed } from '../integrityFlags.js';
import { setReview, unanalysableCounts } from '../integrity/store.js';
import { removeAlias, resolveAlias } from '../aliases.js';
import { parseStaffAbandonStatus, type StaffAbandonStatus } from '../abandon.js';
import { MergeError, mergePlayers } from '../mergePlayers.js';
import { publishAdminEvent } from '../adminFeed.js';
import { publishBanChange } from '../banEvents.js';
import { hasActiveBan } from '../banState.js';
import { matchInFlight, pendingRoundCount, type IntegrityJobs, type JobMode } from '../integrity/job.js';
import { holdFeedAbout, reseedOrphanedTickets } from '../tickets/store.js';
import { publishTicketSignal } from '../tickets/signals.js';
import type { ServerAdminSync } from '../serverAdmins.js';
import { LOG_AUTH_MODES, newLogSecret, setLogAuthMode, setLogSecret, type LogAuth, type LogAuthMode } from '../logAuth.js';
import { endSessions } from '../session.js';
import { applyLeaveState, isRostered } from '../presence.js';
import { LEAVE_ACTIONS, LEAVE_ADD_MAX_S, leaveCommand, parseLeaveReply, type LeaveAction, type ServerQuery } from '../leaveControl.js';
import { buildLiveBoard, type VoiceLookup } from '../admin/liveBoard.js';
import { redactSecrets } from '../redact.js';
import { compareSides, metricDetail } from '../metrics/compare/compare.js';
import { memo, parseSideParams } from '../metrics/compare/cache.js';
import { METRICS } from '../metrics/registry.js';
import { SUB_PHASES, type Phase } from '../metrics/types.js';
import { scrimRecordOf } from '../scrims/reliability.js';
import { scrimReviewsOf } from '../scrims/reviews.js';
import { isTestRealm, listTestRealm, setTestRealm } from '../testRealm.js';
import { BAD_MODE, bodyQueueMode, unrankedQueueEnabled } from '../queueMode.js';
import { applyIdlePassword, hidePassword, idlePasswordBlocker, idlePasswords, parseIdlePassword, readIdlePassword, setIdlePassword, type PasswordRcon } from '../serverPasswords.js';

export interface AdminRouteOpts {
  db: DB;
  matchmaker: Matchmaker;
  releaser: ServerReleaser;
  broadcast: (event: string) => void;
  /** Absent on an install with no replay directory, where there is nothing to
   *  analyse and the panel says so rather than offering a button that cannot
   *  work. */
  integrityJobs?: IntegrityJobs;
  /** Probes one server for the dlc4 mappack. Injected in tests so the check
   *  never dials a real box; defaults to the real serverHasDlc4, which does. */
  dlc4Probe?: (server: ServerRow) => Promise<boolean>;
  /** Pushes the website's admin list to every box. Absent in tests that do
   *  not exercise it, where the route reports that rather than pretending. */
  adminSync?: ServerAdminSync;
  /** The log signature verifier, for its counters in the overview. */
  logAuth?: LogAuth;
  /** Pushes one server its log secret over rcon; true when the box knew the
   *  cvar. Absent in tests that do not exercise it, where the route says so. */
  logSecretPusher?: (server: ServerRow, secret: string) => Promise<boolean>;
  /** Runs one console command on one server and returns its reply. Absent in
   *  tests that do not exercise it, where the route says so. */
  serverQuery?: ServerQuery;
  /** One rcon connection to a server for the standing-password routes
   *  (src/serverPasswords.ts). Absent in tests that do not exercise it,
   *  where the routes save without touching a box and say so. */
  passwordRcon?: <T>(server: ServerRow, fn: (rcon: PasswordRcon) => Promise<T>) => Promise<T>;
  /** Who is in a Discord voice channel, for the live board's "not in a voice
   *  channel" reason. Null or absent when Discord is not configured, and then
   *  the board simply never gives that reason. */
  voice?: VoiceLookup | null;
  /** Asks Steam about one player now and resolves with the rows written.
   *  Absent on an install with no Steam api key, where the route says so. */
  refreshSignals?: (steamid: string) => Promise<number>;
  /** config.adminSteamIds: who is let into a ticket that becomes restricted
   *  because the player it is about was just promoted. */
  adminSteamIds: string[];
  /** Tells a booked box to drop an aborted booking game (BookingRunner.abortGame).
   *  Absent in tests that do not exercise it. */
  abortBookingGame?: BookingGameAborter;
}

/** Everything under /api/admin. Each route starts with requireAdmin, except
 *  the Live desk's board and its match-rescue actions (GET /overview,
 *  GET /live, POST /live/:matchId/players/:steamid/leave, POST
 *  /live/:matchId/noshow-extend, POST /matches/:id/abort, POST
 *  /matches/:id/clear-noshows, POST /matches/:id/void, POST /queue/remove,
 *  POST /queue/cancel-pop), which
 *  start with requireStaff and are open to a moderator (owner ruling
 *  2026-09-28); every server control stays requireAdmin. Each mutation ends
 *  with logAdmin. */
export async function adminRoutes(app: FastifyInstance, opts: AdminRouteOpts): Promise<void> {
  const { db, matchmaker, releaser, broadcast, integrityJobs, adminSync, logAuth, logSecretPusher, serverQuery, adminSteamIds, passwordRcon } = opts;
  const requireAdmin = makeRequireAdmin(db);
  // The Live desk is open to moderators (owner ruling 2026-09-28): the board
  // itself and the match-rescue actions. Server controls stay requireAdmin.
  const requireStaff = makeRequireMod(db);
  const dlc4Probe = opts.dlc4Probe ?? serverHasDlc4;

  app.get('/api/admin/players', async (req, reply) => {
    if (!requireAdmin(req, reply)) return reply;
    const q = String((req.query as { q?: string }).q ?? '').trim().slice(0, 100);
    return { players: searchPlayers(db, q) };
  });

  app.get('/api/admin/players/:steamid', async (req, reply) => {
    const adminId = requireAdmin(req, reply);
    if (!adminId) return reply;
    const detail = playerDetail(db, (req.params as { steamid: string }).steamid, adminId);
    if (!detail) return reply.code(404).send({ error: 'no such player' });
    // Plan 2: their scrim record, review aggregates and toxic flags as a
    // pickup captain and each current team's.
    return { ...detail, scrimRecord: scrimRecordOf(db, detail.steamid), scrimReviews: scrimReviewsOf(db, detail.steamid) };
  });

  /** Shared preamble for per-player mutations: admin, then the target exists. */
  const target = (req: FastifyRequest, reply: FastifyReply) => {
    const adminId = requireAdmin(req, reply);
    if (!adminId) return null;
    const steamid = (req.params as { steamid: string }).steamid;
    if (!getPlayer(db, steamid)) {
      reply.code(404).send({ error: 'no such player' });
      return null;
    }
    return { adminId, steamid };
  };

  app.post('/api/admin/players/:steamid/ban', async (req, reply) => {
    const t = target(req, reply);
    if (!t) return reply;
    const { reason, minutes } = (req.body ?? {}) as { reason?: unknown; minutes?: unknown };
    if (t.steamid === t.adminId) return reply.code(400).send({ error: 'you cannot ban yourself' });
    if (typeof reason !== 'string' || !reason.trim() || reason.length > 500) {
      return reply.code(400).send({ error: 'a reason is required (up to 500 characters)' });
    }
    let mins: number | null = null;
    if (minutes !== undefined && minutes !== null && minutes !== '') {
      mins = Number(minutes);
      if (!Number.isInteger(mins) || mins <= 0 || mins > 60 * 24 * 365) {
        return reply.code(400).send({ error: 'minutes must be a whole number between 1 and 525600' });
      }
    }
    banPlayer(db, t.steamid, t.adminId, reason.trim(), mins);
    // Out of the queue AND out of any ready check or vote in progress.
    matchmaker.remove(t.steamid);
    logAdmin(db, t.adminId, 'ban', t.steamid, { reason: reason.trim(), minutes: mins });
    return { ok: true };
  });

  app.post('/api/admin/players/:steamid/unban', async (req, reply) => {
    const t = target(req, reply);
    if (!t) return reply;
    unbanPlayer(db, t.steamid, t.adminId);
    logAdmin(db, t.adminId, 'unban', t.steamid);
    return { ok: true };
  });

  // A block from the duo queue (owner 2026-11-03): ban's permission and
  // ban's lengths, but they can still queue solo.
  app.post('/api/admin/players/:steamid/duo-block', async (req, reply) => {
    const t = target(req, reply);
    if (!t) return reply;
    const { reason, minutes } = (req.body ?? {}) as { reason?: unknown; minutes?: unknown };
    if (typeof reason !== 'string' || !reason.trim() || reason.length > 500) {
      return reply.code(400).send({ error: 'a reason is required (up to 500 characters)' });
    }
    let mins: number | null = null;
    if (minutes !== undefined && minutes !== null && minutes !== '') {
      mins = Number(minutes);
      if (!Number.isInteger(mins) || mins <= 0 || mins > 60 * 24 * 365) {
        return reply.code(400).send({ error: 'minutes must be a whole number between 1 and 525600' });
      }
    }
    blockFromDuo(db, t.steamid, t.adminId, reason.trim(), mins);
    matchmaker.duoBlocked(t.steamid, t.adminId);
    logAdmin(db, t.adminId, 'duo_block', t.steamid, { reason: reason.trim(), minutes: mins });
    return { ok: true };
  });

  app.post('/api/admin/players/:steamid/duo-unblock', async (req, reply) => {
    const t = target(req, reply);
    if (!t) return reply;
    if (!liftDuoBlock(db, t.steamid, t.adminId)) return reply.code(409).send({ error: 'player is not blocked from duo' });
    logAdmin(db, t.adminId, 'duo_unblock', t.steamid);
    return { ok: true };
  });

  // A block from the ranked queue: ban's permission and ban's lengths, but
  // Saferoom Nights and the Unranked queue remain open to them.
  app.post('/api/admin/players/:steamid/ranked-block', async (req, reply) => {
    const t = target(req, reply);
    if (!t) return reply;
    const { reason, minutes } = (req.body ?? {}) as { reason?: unknown; minutes?: unknown };
    if (typeof reason !== 'string' || !reason.trim() || reason.length > 500) {
      return reply.code(400).send({ error: 'a reason is required (up to 500 characters)' });
    }
    let mins: number | null = null;
    if (minutes !== undefined && minutes !== null && minutes !== '') {
      mins = Number(minutes);
      if (!Number.isInteger(mins) || mins <= 0 || mins > 60 * 24 * 365) {
        return reply.code(400).send({ error: 'minutes must be a whole number between 1 and 525600' });
      }
    }
    blockFromRanked(db, t.steamid, t.adminId, reason.trim(), mins);
    matchmaker.rankedBlocked(t.steamid);
    logAdmin(db, t.adminId, 'ranked_block', t.steamid, { reason: reason.trim(), minutes: mins });
    return { ok: true };
  });

  app.post('/api/admin/players/:steamid/ranked-unblock', async (req, reply) => {
    const t = target(req, reply);
    if (!t) return reply;
    if (!liftRankedBlock(db, t.steamid, t.adminId)) return reply.code(409).send({ error: 'player is not blocked from ranked' });
    matchmaker.rankedUnblocked();
    logAdmin(db, t.adminId, 'ranked_unblock', t.steamid);
    return { ok: true };
  });

  app.post('/api/admin/players/:steamid/activate', async (req, reply) => {
    const t = target(req, reply);
    if (!t) return reply;
    if (activeBan(db, t.steamid) || getPlayer(db, t.steamid)?.status === 'banned') {
      return reply.code(409).send({ error: 'player is banned; unban instead' });
    }
    activatePlayer(db, t.steamid);
    logAdmin(db, t.adminId, 'activate', t.steamid);
    return { ok: true };
  });

  app.post('/api/admin/players/:steamid/admin', async (req, reply) => {
    const t = target(req, reply);
    if (!t) return reply;
    const { isAdmin } = (req.body ?? {}) as { isAdmin?: unknown };
    if (typeof isAdmin !== 'boolean') return reply.code(400).send({ error: 'isAdmin must be true or false' });
    if (t.steamid === t.adminId && !isAdmin) return reply.code(400).send({ error: 'you cannot remove your own admin' });
    const was = getPlayer(db, t.steamid)?.is_admin === 1;
    db.transaction(() => {
      db.prepare('UPDATE players SET is_admin = ? WHERE steamid = ?').run(isAdmin ? 1 : 0, t.steamid);
      if (isAdmin) {
        holdFeedAbout(db, t.steamid);
        // A restricted ticket nobody could be given is given to the first
        // admin who could take it, which may be this one.
        reseedOrphanedTickets(db, adminSteamIds);
      }
      // A change of rights starts from a fresh sign-in: a session that was open
      // while somebody was an admin does not outlive their being one. Only on
      // a real change, so re-saving the same value signs nobody out.
      if (was !== isAdmin) endSessions(db, t.steamid);
    })();
    logAdmin(db, t.adminId, 'set_admin', t.steamid, { isAdmin });
    publishTicketSignal({ kind: 'staff' });
    return { ok: true };
  });

  /** Sign a player out everywhere: every cookie they hold stops working, on
   *  every device, and they sign in again. For an account that may be in
   *  somebody else's hands, where waiting out a 30 day session is not on. */
  app.post('/api/admin/players/:steamid/sign-out', async (req, reply) => {
    const t = target(req, reply);
    if (!t) return reply;
    endSessions(db, t.steamid);
    logAdmin(db, t.adminId, 'sign_out', t.steamid);
    return { ok: true };
  });

  app.post('/api/admin/players/:steamid/mod', async (req, reply) => {
    const t = target(req, reply);
    if (!t) return reply;
    const { isMod } = (req.body ?? {}) as { isMod?: unknown };
    if (typeof isMod !== 'boolean') return reply.code(400).send({ error: 'isMod must be true or false' });
    const was = getPlayer(db, t.steamid)?.is_mod === 1;
    db.transaction(() => {
      db.prepare('UPDATE players SET is_mod = ? WHERE steamid = ?').run(isMod ? 1 : 0, t.steamid);
      if (isMod) holdFeedAbout(db, t.steamid);
      // The same rule as the admin flag above: a demoted moderator loses the
      // tickets now, not when a 30 day session runs out, and a promoted one
      // starts from a fresh sign-in. Only on a real change.
      if (was !== isMod) endSessions(db, t.steamid);
    })();
    logAdmin(db, t.adminId, 'set_mod', t.steamid, { isMod });
    publishTicketSignal({ kind: 'staff' });
    return { ok: true };
  });

  /** Casters may read live match connect lines on /cast. Not staff: no
   *  tickets, no files, nothing on the game servers. Signed out on a change,
   *  like the two staff flags, so a removal takes the page away now. */
  app.post('/api/admin/players/:steamid/caster', async (req, reply) => {
    const t = target(req, reply);
    if (!t) return reply;
    const { isCaster } = (req.body ?? {}) as { isCaster?: unknown };
    if (typeof isCaster !== 'boolean') return reply.code(400).send({ error: 'isCaster must be true or false' });
    const was = getPlayer(db, t.steamid)?.is_caster === 1;
    db.transaction(() => {
      db.prepare('UPDATE players SET is_caster = ? WHERE steamid = ?').run(isCaster ? 1 : 0, t.steamid);
      if (was !== isCaster) endSessions(db, t.steamid);
    })();
    logAdmin(db, t.adminId, 'set_caster', t.steamid, { isCaster });
    return { ok: true };
  });

  app.post('/api/admin/players/:steamid/unlink-discord', async (req, reply) => {
    const t = target(req, reply);
    if (!t) return reply;
    const before = getPlayer(db, t.steamid)?.discord_name ?? null;
    unlinkDiscord(db, t.steamid, t.adminId);
    logAdmin(db, t.adminId, 'unlink_discord', t.steamid, { was: before });
    return { ok: true };
  });

  /**
   * Fold this account into another one: one person, one identity, one rating.
   *
   * `dryRun` first, always, from the panel. The merge rewrites rating history
   * for everyone who played in the affected matches, not just the two
   * accounts, because ratings are sequential and a roster corrected four
   * matches back changes every rating computed since. The plan says how much
   * it is about to move before anyone commits to it.
   */
  app.post('/api/admin/players/:steamid/merge', async (req, reply) => {
    const t = target(req, reply);
    if (!t) return reply;
    const { into, dryRun } = (req.body ?? {}) as { into?: unknown; dryRun?: unknown };
    if (typeof into !== 'string' || !/^\d{17}$/.test(into)) {
      return reply.code(400).send({ error: 'into must be a SteamID64' });
    }
    try {
      const plan = mergePlayers(db, {
        from: t.steamid, into, dryRun: dryRun === true, by: t.adminId, adminSteamIds,
      });
      if (dryRun === true) return { plan };
      logAdmin(db, t.adminId, 'merge_player', t.steamid, { ...plan });
      publishAdminEvent({
        kind: 'problem',
        text: `${t.steamid} was merged into ${into}: ${plan.matchesMoved} matches moved, ${plan.matchesCollapsed} collapsed, season ${plan.seasons.join(', ')} recomputed.`,
      });
      return { ok: true, plan };
    } catch (err) {
      // Only what the merge itself rejects becomes a 400: same account,
      // unknown account, an alias chain. Anything else is a fault on our side
      // and must surface as a 500 rather than be dressed up as bad input.
      if (err instanceof MergeError) return reply.code(400).send({ error: err.message });
      throw err;
    }
  });

  /** Undo the alias a merge left behind. The history stays merged; this only
   *  frees the SteamID to be its own account again.
   *
   *  Does NOT go through `target`: a merged alt has no player row by
   *  definition, so requiring one here would 404 on every id this route
   *  exists to act on. The alias row is the thing that must exist. */
  app.post('/api/admin/players/:steamid/unalias', async (req, reply) => {
    const adminId = requireAdmin(req, reply);
    if (!adminId) return reply;
    const { steamid } = req.params as { steamid: string };
    const canonical = resolveAlias(db, steamid);
    if (canonical === steamid) {
      return reply.code(404).send({ error: 'that account is not an alias' });
    }
    removeAlias(db, steamid);
    // While it was an alias this id carried its main's engine ban, which is
    // permanent on the box and which the sweep will never lift now that the
    // two are no longer connected. The main stays banned; only this id is
    // freed, because on the website it is now an account with no ban at all.
    if (hasActiveBan(db, canonical)) publishBanChange({ kind: 'unban', steamid });
    logAdmin(db, adminId, 'unalias_player', steamid);
    return { ok: true };
  });

  /** One offense, for the per-row button: clear the no-show our server
   *  caused without also wiping the ready checks they really missed. */
  app.post('/api/admin/players/:steamid/penalties/:id/clear', async (req, reply) => {
    const t = target(req, reply);
    if (!t) return reply;
    const id = Number((req.params as { id: string }).id);
    if (!Number.isInteger(id) || !clearPenalty(db, t.steamid, id, t.adminId)) {
      return reply.code(404).send({ error: 'no such uncleared penalty on this player' });
    }
    logAdmin(db, t.adminId, 'clear_penalty', t.steamid, { penaltyId: id });
    return { ok: true };
  });

  /** The banner's Lift timeout: the offenses keeping them out of the queue
   *  right now, and only those. 404 when no timeout is running. */
  app.post('/api/admin/players/:steamid/lift-timeout', async (req, reply) => {
    const t = target(req, reply);
    if (!t) return reply;
    const r = liftTimeout(db, t.steamid, t.adminId);
    if (r.kinds.length === 0) return reply.code(404).send({ error: 'no queue timeout is running' });
    logAdmin(db, t.adminId, 'lift_timeout', t.steamid, r);
    return { ok: true, cleared: r.cleared };
  });

  app.post('/api/admin/players/:steamid/clear-penalties', async (req, reply) => {
    const t = target(req, reply);
    if (!t) return reply;
    const n = clearPenalties(db, t.steamid, t.adminId);
    logAdmin(db, t.adminId, 'clear_penalties', t.steamid, { cleared: n });
    return { ok: true, cleared: n };
  });

  /** Ask Steam about this account now, rather than wait for the weekly pass.
   *  Not audited: it changes nothing an admin did, only how fresh the panel is. */
  app.post('/api/admin/players/:steamid/steam-refresh', async (req, reply) => {
    const t = target(req, reply);
    if (!t) return reply;
    if (!opts.refreshSignals) return reply.code(503).send({ error: 'no Steam api key is configured' });
    return { ok: true, refreshed: await opts.refreshSignals(t.steamid) };
  });

  app.post('/api/admin/players/:steamid/notes', async (req, reply) => {
    const t = target(req, reply);
    if (!t) return reply;
    const { text } = (req.body ?? {}) as { text?: unknown };
    if (typeof text !== 'string' || !text.trim() || text.length > 2000) {
      return reply.code(400).send({ error: 'a note needs text (up to 2000 characters)' });
    }
    addNote(db, t.steamid, t.adminId, text.trim());
    // The words go in the audit row (and so the admin feed), except for a note
    // about staff: they may read the log and the feed, and the note is for
    // those who can open their file.
    logAdmin(db, t.adminId, 'note', t.steamid, hasStaffFlag(db, t.steamid) ? {} : { text: text.trim() });
    return { ok: true };
  });

  /** When people play (queue pops by UTC weekday and hour over four weeks)
   *  and how long the queue takes to pop. Admin only, by the owner's ruling
   *  (2026-09-30): shown to players it told them when not to bother queueing,
   *  which keeps the quiet hours quiet. Cached a minute. */
  let activityCache: { at: number; body: ReturnType<typeof queueActivity> } | null = null;
  app.get('/api/admin/activity', async (req, reply) => {
    if (!requireAdmin(req, reply)) return reply;
    if (!activityCache || Date.now() - activityCache.at > 60_000) activityCache = { at: Date.now(), body: queueActivity(db) };
    return activityCache.body;
  });

  app.get('/api/admin/overview', async (req, reply) => {
    if (!requireStaff(req, reply)) return reply;
    // open[].connect.password is a live match's sv_password. Staff open by
    // the same 2026-09-28 ruling that opened this route: a moderator already
    // sees it on the mod call card's Join line.
    return {
      ...adminOverview(db, logAuth), queue: matchmaker.publicQueue().players, lobbies: matchmaker.adminLobbies(),
      // Null while its switch is off (AdminLive then shows no panel).
      unrankedQueue: unrankedQueueEnabled(db) ? matchmaker.publicQueue('unranked').players : null,
      // The one-shot "Next PUG is health-run" (src/healthRunPicks.ts), with
      // the setter's name for the board.
      healthRunNext: (() => {
        const v = nextPickView(db);
        return { ...v, byName: v.by ? (getPlayer(db, v.by)?.name ?? v.by) : null };
      })(),
    };
  });

  /** `leaveOut` is the dialog's ticked "Leave X out of the queue" boxes, as
   *  for Cancel pop: told, but not put back at the front.
   *
   *  `abandonedBy` is its "abandoned the match" boxes: the players staff say
   *  left. Without them an abort skipped the abandon rules entirely (match
   *  642, 2026-10-11: staff aborted inside the reconnect window, so no ban and
   *  no loss). With them, the same rules as a real abandon (owner rulings
   *  2026-10-10, src/abandon.ts), judged from sm_pug_status read now:
   *   - Not decided by the !gg rule, a booked box aside, or a box that could
   *     not be read: aborted as before, and each quitter gets a match_abandons
   *     row, an abandon ban on their ladder and the quitter's rating loss.
   *   - Decided: the result stands for the leading team, so the match is NOT
   *     aborted here. The server ends their reconnect clocks (sm_pug_leave
   *     end), its ABANDON lines then take the ordinary path (handleAbandon:
   *     bans, losses, the decided end, collected and rated). Every quitter
   *     must be dropped for that; a connected one is refused, with nothing
   *     changed, so staff can untick them. */
  app.post('/api/admin/matches/:id/abort', async (req, reply) => {
    const adminId = requireStaff(req, reply);
    if (!adminId) return reply;
    const id = Number((req.params as { id: string }).id);
    const { leaveOut = [], abandonedBy = [] } = (req.body ?? {}) as { leaveOut?: unknown; abandonedBy?: unknown };
    if (!Array.isArray(leaveOut) || leaveOut.length > 8 || !leaveOut.every((x) => typeof x === 'string')) {
      return reply.code(400).send({ error: 'leaveOut must be a list of up to 8 steamids' });
    }
    if (!Array.isArray(abandonedBy) || abandonedBy.length > 8 || !abandonedBy.every((x) => typeof x === 'string' && /^\d{17}$/.test(x))) {
      return reply.code(400).send({ error: 'abandonedBy must be a list of up to 8 steamids' });
    }
    const quitters = [...new Set(abandonedBy as string[])];
    if (quitters.length === 0) {
      const r = abortMatch(db, releaser, id, leaveOut, opts.abortBookingGame);
      if (!r.ok) return reply.code(r.status).send({ error: r.error });
      logAdmin(db, adminId, 'abort_match', id, { leftOut: leaveOut, booking: r.bookingContinues === true, ...(r.saferoomContinues ? { saferoom: true } : {}) });
      broadcast('refresh');
      if (r.bookingContinues) return { ok: true, message: 'This was a booking game: it is aborted and the booking continues on its server.' };
      if (r.saferoomContinues) return { ok: true, message: 'This was a Saferoom game match: it is aborted and the Saferoom game carries on on its server.' };
      return { ok: true };
    }

    const m = db.prepare('SELECT state, server_id, booking_id, saferoom_game_id, token, kind FROM matches WHERE id = ?').get(id) as
      | { state: string; server_id: number | null; booking_id: number | null; saferoom_game_id: number | null; token: string | null; kind: string } | undefined;
    if (!m) return reply.code(404).send({ error: 'no such match' });
    if (m.state !== 'configuring' && m.state !== 'live') return reply.code(409).send({ error: `match is ${m.state}` });
    if (m.booking_id !== null) return reply.code(409).send({ error: 'a booked game is never ended as an abandon; abort it without ticking anyone' });
    if (m.saferoom_game_id !== null) return reply.code(409).send({ error: 'a Saferoom game is never ended as an abandon; abort it without ticking anyone' });
    const nameOf = (sid: string) => (db.prepare('SELECT COALESCE(p.name, mp.player_id) AS name FROM match_players mp LEFT JOIN players p ON p.steamid = mp.player_id WHERE mp.match_id = ? AND mp.player_id = ?')
      .get(id, sid) as { name: string } | undefined)?.name;
    const stranger = quitters.find((q) => nameOf(q) === undefined);
    if (stranger) return reply.code(400).send({ error: `${stranger} is not on that match's roster` });
    const names = quitters.map((q) => nameOf(q)!).join(', ');

    // The box's own view, read now: the !gg judgement, and who it has dropped.
    const server = m.server_id !== null ? getServer(db, m.server_id) : undefined;
    let status: StaffAbandonStatus | null = null;
    let statusError: string | null = null;
    if (server && m.token && serverQuery) {
      try {
        status = parseStaffAbandonStatus(await serverQuery(server, 'sm_pug_status'));
        status = {
          ...status,
          abandoners: status.abandoners.map((x) => resolveAlias(db, x)),
          absent: status.absent.map((x) => resolveAlias(db, x)),
        };
      } catch (err) {
        statusError = redactSecrets(err instanceof Error ? err.message : String(err), [m.token]);
      }
    }
    const decided = m.kind === 'pug' && m.state === 'live' ? status?.gg?.decided ?? null : null;
    const gg = status?.gg && status.gg.known ? { gap: status.gg.gap, ceiling: status.gg.ceiling } : null;

    if (decided && server && m.token && serverQuery) {
      const team = decided.toUpperCase();
      const connected = quitters.filter((q) => !status!.absent.includes(q) && !status!.abandoners.includes(q));
      if (connected.length > 0) {
        return reply.code(409).send({
          error: `Team ${team} leads and the match is already decided, so the result stands and the server has to end it. `
            + `${connected.map((q) => nameOf(q)).join(', ')} ${connected.length === 1 ? 'is' : 'are'} still connected, so the server cannot count `
            + `${connected.length === 1 ? 'that' : 'those'} as an abandon. Untick ${connected.length === 1 ? 'them' : 'those players'}, or wait until they drop.`,
        });
      }
      // Ending a quitter's clock makes the plugin record them and send ABANDON,
      // which handleAbandon confirms, records, and ends as decided. Ones the
      // plugin already records are on that path already.
      const ended: string[] = [];
      const refused: { steamid: string; error: string }[] = [];
      for (const q of quitters) {
        if (status!.abandoners.includes(q)) { ended.push(q); continue; }
        try {
          const ans = parseLeaveReply(await serverQuery(server, leaveCommand(m.token, q, 'end')));
          if (ans.ok) ended.push(q);
          else refused.push({ steamid: q, error: redactSecrets(ans.error, [m.token]) });
        } catch (err) {
          refused.push({ steamid: q, error: redactSecrets(err instanceof Error ? err.message : String(err), [m.token]) });
        }
      }
      logAdmin(db, adminId, 'abort_match', id, {
        leftOut: leaveOut, abandonedBy: quitters, decided, ended, refused, outcome: ended.length > 0 ? 'decided_end' : 'refused',
      });
      if (ended.length === 0) {
        return reply.code(502).send({ error: `Team ${team} leads and the match is already decided, but ${server.name} would not end it: ${refused.map((r) => r.error).join('; ')}` });
      }
      broadcast('refresh');
      const endedNames = ended.map((q) => nameOf(q)).join(', ');
      return {
        ok: true, decided,
        message: `Not aborted: Team ${team} leads and the match was already decided, so the result stands. ${server.name} is ending it now; `
          + `Team ${team} wins and it is rated. ${endedNames} ${ended.length === 1 ? 'takes' : 'take'} an abandon ban and a rating loss.`
          + (refused.length > 0 ? ` ${server.name} refused ${refused.map((r) => `${nameOf(r.steamid)} (${r.error})`).join(', ')}.` : ''),
      };
    }

    const r = abortMatch(db, releaser, id, leaveOut, opts.abortBookingGame, { quitters, gg });
    if (!r.ok) return reply.code(r.status).send({ error: r.error });
    logAdmin(db, adminId, 'abort_match', id, {
      leftOut: leaveOut, abandonedBy: quitters, decided: null, outcome: 'aborted',
      recorded: (r.recorded ?? []).map((x) => ({ steamid: x.steamid, banMinutes: x.minutes })),
      ...(statusError ? { statusError } : {}),
    });
    broadcast('refresh');
    return { ok: true, message: `Aborted as an abandon by ${names}: abandon ban and rating loss for each, nobody else rated.` };
  });

  /** Clear every no-show one match handed out, after the fact: the no-show
   *  reaper records them as it aborts, so an aborted match is where they are. */
  app.post('/api/admin/matches/:id/clear-noshows', async (req, reply) => {
    const adminId = requireStaff(req, reply);
    if (!adminId) return reply;
    const id = Number((req.params as { id: string }).id);
    const r = clearNoShowsOf(db, id, adminId);
    if (!r.ok) return reply.code(r.status).send({ error: r.error });
    logAdmin(db, adminId, 'clear_noshows', id, { cleared: r.cleared.length, players: r.cleared });
    broadcast('refresh');
    return { ok: true, cleared: r.cleared };
  });

  /** "+5 min" for players who never connected: moves this match's no-show
   *  deadline five minutes later for all of them (src/noShow.ts). Nothing
   *  goes to the game server; the reaper that would abort is ours. */
  app.post('/api/admin/live/:matchId/noshow-extend', async (req, reply) => {
    const adminId = requireStaff(req, reply);
    if (!adminId) return reply;
    const matchId = Number((req.params as { matchId: string }).matchId);
    const r = extendNoShow(db, matchId);
    if (!r.ok) return reply.code(r.status).send({ error: r.error });
    logAdmin(db, adminId, 'noshow_extend', matchId, { extraMinutes: r.extraMinutes });
    broadcast('refresh');
    return { ok: true, extraMinutes: r.extraMinutes };
  });

  app.post('/api/admin/matches/:id/void', async (req, reply) => {
    const adminId = requireStaff(req, reply);
    if (!adminId) return reply;
    const id = Number((req.params as { id: string }).id);
    const { reason } = (req.body ?? {}) as { reason?: unknown };
    if (typeof reason !== 'string' || !reason.trim() || reason.length > 500) {
      return reply.code(400).send({ error: 'a reason is required (up to 500 characters)' });
    }
    const r = voidMatch(db, id, reason.trim());
    if (!r.ok) return reply.code(r.status).send({ error: r.error });
    logAdmin(db, adminId, 'void_match', id, { reason: reason.trim() });
    broadcast('refresh');
    return { ok: true };
  });

  /** Give an abandoner back the rating loss of one abandon (owner ruling
   *  2026-10-10). Admin only, with a reason, and recomputed at once. Lifting
   *  the ban never does this by itself. The audit row targets the player, so
   *  it shows on their file as well as in the log. */
  app.post('/api/admin/matches/:id/restore-abandon-rating', async (req, reply) => {
    const adminId = requireAdmin(req, reply);
    if (!adminId) return reply;
    const id = Number((req.params as { id: string }).id);
    const { reason, steamid } = (req.body ?? {}) as { reason?: unknown; steamid?: unknown };
    if (typeof reason !== 'string' || !reason.trim() || reason.length > 500) {
      return reply.code(400).send({ error: 'a reason is required (up to 500 characters)' });
    }
    if (steamid !== undefined && (typeof steamid !== 'string' || !/^\d{17}$/.test(steamid))) {
      return reply.code(400).send({ error: 'steamid must be a SteamID64' });
    }
    const r = restoreAbandonRating(db, id, steamid ?? null, adminId, reason.trim());
    if (!r.ok) return reply.code(r.status).send({ error: r.error });
    logAdmin(db, adminId, 'restore_abandon_rating', r.steamid, { matchId: id, reason: reason.trim() });
    broadcast('refresh');
    return { ok: true };
  });

  app.get('/api/admin/live', async (req, reply) => {
    if (!requireStaff(req, reply)) return reply;
    return buildLiveBoard(db, { voice: opts.voice ?? null });
  });

  /**
   * Hold, release, extend or end one dropped player's reconnect allowance.
   *
   * The allowance lives in the plugin, so this is an rcon command and its
   * answer. Only a PUGOK changes the board. A refusal, an old plugin, an
   * unreachable box and an unreadable answer all leave presence exactly as it
   * was and come back as the error the card shows. The attempt is audited
   * either way, the same way the log secret push is.
   */
  app.post('/api/admin/live/:matchId/players/:steamid/leave', async (req, reply) => {
    const adminId = requireStaff(req, reply);
    if (!adminId) return reply;
    const { matchId: rawId, steamid } = req.params as { matchId: string; steamid: string };
    const matchId = Number(rawId);
    const { action, seconds } = (req.body ?? {}) as { action?: unknown; seconds?: unknown };
    if (typeof action !== 'string' || !(LEAVE_ACTIONS as readonly string[]).includes(action)) {
      return reply.code(400).send({ error: 'action must be hold, release, add or end' });
    }
    let secs: number | undefined;
    if (action === 'add') {
      secs = Number(seconds);
      if (!Number.isInteger(secs) || secs < 1 || secs > LEAVE_ADD_MAX_S) {
        return reply.code(400).send({ error: `seconds must be a whole number between 1 and ${LEAVE_ADD_MAX_S}` });
      }
    }
    const match = db.prepare('SELECT state, token, server_id FROM matches WHERE id = ?').get(matchId) as
      | { state: string; token: string | null; server_id: number | null } | undefined;
    if (!match) return reply.code(404).send({ error: 'no such match' });
    if (match.state !== 'configuring' && match.state !== 'live') return reply.code(409).send({ error: `match is ${match.state}` });
    if (!isRostered(db, matchId, steamid)) return reply.code(404).send({ error: 'not on that match\'s roster' });
    const server = match.server_id !== null ? getServer(db, match.server_id) : undefined;
    if (!match.token || !server) return reply.code(409).send({ error: 'that match has no server yet' });
    if (!serverQuery) return reply.code(503).send({ error: 'clock control is not available here' });

    const detail = { matchId, action, ...(secs === undefined ? {} : { seconds: secs }) };
    // Built OUTSIDE the try. leaveCommand asserts its arguments, and a throw
    // from it means our own tables hold something that must never become a
    // console line; reported as a 502 "could not reach Dallas" it would read
    // as a box being down, and someone would go and look at the box.
    const command = leaveCommand(match.token, steamid, action as LeaveAction, secs);
    // Anything the box says back can quote the command, and the command holds
    // the token, which is this match's sv_password.
    const hide = (text: string): string => redactSecrets(text, [match.token]);
    let body: string;
    try {
      body = await serverQuery(server, command);
    } catch (err) {
      const message = hide(err instanceof Error ? err.message : String(err));
      logAdmin(db, adminId, 'leave_clock', steamid, { ...detail, ok: false, error: message });
      return reply.code(502).send({ error: `could not reach ${server.name}: ${message}` });
    }
    let answer = parseLeaveReply(body);
    // An rcon response carries whatever else was on the console. An answer
    // about another player is somebody else's answer, and leave_control is
    // deliberately NOT set to 1 on it: an answer we are not reading tells us
    // nothing about the plugin this command reached.
    if (answer.ok && answer.steamid !== steamid) answer = { ok: false, oldPlugin: false, error: 'the answer was about another player' };
    if (!answer.ok) {
      if (answer.oldPlugin) {
        db.prepare('UPDATE matches SET leave_control = 0 WHERE id = ?').run(matchId);
        broadcast('refresh');
      }
      const error = hide(answer.error);
      logAdmin(db, adminId, 'leave_clock', steamid, { ...detail, ok: false, error });
      return reply.code(409).send({
        error: answer.oldPlugin ? error : `${server.name} refused: ${error}`,
        code: answer.oldPlugin ? 'old_plugin' : 'refused',
      });
    }
    db.prepare('UPDATE matches SET leave_control = 1 WHERE id = ?').run(matchId);
    applyLeaveState(db, matchId, steamid, answer.state);
    logAdmin(db, adminId, 'leave_clock', steamid, { ...detail, ok: true, remaining: answer.state.remaining, held: answer.state.held });
    broadcast('refresh');
    return { ok: true, reply: answer.line, state: answer.state };
  });

  app.post('/api/admin/servers/:id/idle', async (req, reply) => {
    const adminId = requireAdmin(req, reply);
    if (!adminId) return reply;
    const id = Number((req.params as { id: string }).id);
    if (!getServer(db, id)) return reply.code(404).send({ error: 'no such server' });
    // The releaser refuses a booked box; say so rather than answer ok.
    if (holdFor(db, id)?.kind === 'booking') return reply.code(409).send({ error: 'held by a booking; end the booking instead' });
    if (holdFor(db, id)?.kind === 'saferoom') return reply.code(409).send({ error: 'held by a Saferoom game; end the game instead' });
    // Staff Set idle is the explicit override for a box that went down under
    // a booking (plan 5 ruling 4: the gone alert sends staff here), so it
    // passes the gone give-back the releaser otherwise refuses, with the same
    // forced restart the booking runner's give-back uses: a box cut off
    // rather than crashed still has the booking's password, notice and
    // allowlist cvars, which l4d_booking re-applies on every map. gone_since
    // clears once the restart has settled with the box back in the pool; a
    // restart that never comes back leaves it offline and gone.
    const gone = (db.prepare('SELECT gone_since FROM servers WHERE id = ?').get(id) as { gone_since: string | null }).gone_since !== null;
    if (gone) {
      if (releaser.isRestarting(id)) return reply.code(409).send({ error: 'already restarting; it goes idle once it answers' });
      releaser.release(id, { restart: true, forceRestart: true, gone: true }, (back) => {
        if (back) db.prepare('UPDATE servers SET gone_since = NULL WHERE id = ?').run(id);
        broadcast('refresh');
      });
      logAdmin(db, adminId, 'server_idle', id, { gone: true });
      broadcast('refresh');
      return reply.code(202).send({ ok: true, restarting: true });
    }
    // Any other box: with no restart asked the release is synchronous, so the
    // row says at once whether it took; a refused release never answers ok.
    releaser.release(id);
    if (getServer(db, id)?.status !== 'idle') return reply.code(409).send({ error: 'the release was refused; see the server log' });
    logAdmin(db, adminId, 'server_idle', id);
    broadcast('refresh');
    return { ok: true };
  });

  /** Take a server in or out of the matchmaker's pool.
   *
   *  Separate from /idle, which changes where a box is in a match's lifecycle.
   *  This changes whether it is eligible at all, and deliberately leaves a
   *  running match alone: disabling mid-match lets that match finish. */
  app.post('/api/admin/servers/:id/enabled', async (req, reply) => {
    const adminId = requireAdmin(req, reply);
    if (!adminId) return reply;
    const id = Number((req.params as { id: string }).id);
    if (!getServer(db, id)) return reply.code(404).send({ error: 'no such server' });
    const { enabled } = (req.body ?? {}) as { enabled?: unknown };
    if (typeof enabled !== 'boolean') return reply.code(400).send({ error: 'enabled must be true or false' });
    if (enabled && isTestRealm(db, id)) return reply.code(409).send({ error: 'a test realm stays out of the pool; turn the test realm off first' });
    setEnabled(db, id, enabled);
    // A match may be waiting for exactly this box. Only a release used to wake
    // one, so re-enabling an idle server left it sitting there unclaimed.
    if (enabled) releaser.wake();
    logAdmin(db, adminId, enabled ? 'server_enable' : 'server_disable', id);
    broadcast('refresh');
    return { ok: true };
  });

  /** Move a server one place up or down the order free servers are claimed
   *  in (claimIdle takes the first; with server_pick_by_ping on, the order
   *  is the fallback and the tie break). */
  app.post('/api/admin/servers/:id/move', async (req, reply) => {
    const adminId = requireAdmin(req, reply);
    if (!adminId) return reply;
    const id = Number((req.params as { id: string }).id);
    if (!getServer(db, id)) return reply.code(404).send({ error: 'no such server' });
    const { dir } = (req.body ?? {}) as { dir?: unknown };
    if (dir !== 'up' && dir !== 'down') return reply.code(400).send({ error: 'dir must be up or down' });
    if (!moveServer(db, id, dir === 'up' ? -1 : 1)) return reply.code(409).send({ error: `already at the ${dir === 'up' ? 'top' : 'bottom'}` });
    logAdmin(db, adminId, 'server_move', id, { dir });
    broadcast('refresh');
    return { ok: true };
  });

  /** Restart srcds after every match on this box.
   *
   *  Per server and off by default. The lever is `quit` over rcon and the
   *  box's own supervisor starting it again; on a box where nothing does, the
   *  server is gone until someone opens its host's control panel. So this is
   *  turned on one box at a time by an admin who can watch the first cycle,
   *  never as a global default. */
  app.post('/api/admin/servers/:id/restart-after-match', async (req, reply) => {
    const adminId = requireAdmin(req, reply);
    if (!adminId) return reply;
    const id = Number((req.params as { id: string }).id);
    if (!getServer(db, id)) return reply.code(404).send({ error: 'no such server' });
    const { on } = (req.body ?? {}) as { on?: unknown };
    if (typeof on !== 'boolean') return reply.code(400).send({ error: 'on must be true or false' });
    setRestartAfterMatch(db, id, on);
    logAdmin(db, adminId, 'server_restart_after_match', id, { on });
    broadcast('refresh');
    return { ok: true };
  });

  /**
   * Give a server its log secret, which its plugins sign every log line with
   * (src/logAuth.ts). One button for three cases:
   *
   *   no secret yet   generate one, store it, push it. Stored even when the
   *                   push does not land (plugins not staged yet): setupMatch
   *                   pushes it again with every match.
   *   has one         push the SAME one again. The repair for a box that lost
   *                   it: rebuilt, or its data/ directory wiped.
   *   rotate: true    a new one, stored ONLY once the box has it. The other
   *                   order would leave an enforcing server signing with a
   *                   secret the backend had already thrown away.
   *
   * The secret never goes to the browser or into the audit log.
   */
  app.post('/api/admin/servers/:id/log-secret', async (req, reply) => {
    const adminId = requireAdmin(req, reply);
    if (!adminId) return reply;
    const id = Number((req.params as { id: string }).id);
    const server = getServer(db, id);
    if (!server) return reply.code(404).send({ error: 'no such server' });
    if (!logSecretPusher) return reply.code(503).send({ error: 'pushing a log secret is not available here' });
    const rotate = (req.body as { rotate?: unknown } | null)?.rotate === true && server.log_secret !== null;
    const secret = rotate || server.log_secret === null ? newLogSecret() : server.log_secret;
    if (server.log_secret === null) setLogSecret(db, id, secret);
    let pushed = false;
    try {
      pushed = await logSecretPusher(server, secret);
    } catch (err) {
      // The push is `sm_pug_log_secret "<secret>"`, and an rcon timeout names
      // the command it gave up on, so the failure message is the secret.
      const message = redactSecrets(err instanceof Error ? err.message : String(err), [secret]);
      logAdmin(db, adminId, 'server_log_secret', id, { rotated: false, pushed: false, error: message });
      return reply.code(502).send({ error: `could not reach ${server.name}: ${message}` });
    }
    const rotated = rotate && pushed;
    if (rotated) setLogSecret(db, id, secret);
    logAdmin(db, adminId, 'server_log_secret', id, { rotated, pushed });
    broadcast('refresh');
    return { ok: true, pushed, rotated };
  });

  /** What happens to a log line that fails its signature: off, log (count it,
   *  accept it) or enforce (drop it). Per server, because plugins roll out a
   *  box at a time. Refused without a secret, since there would be nothing to
   *  check a line against and `enforce` would read as protection it is not. */
  app.post('/api/admin/servers/:id/log-auth', async (req, reply) => {
    const adminId = requireAdmin(req, reply);
    if (!adminId) return reply;
    const id = Number((req.params as { id: string }).id);
    const server = getServer(db, id);
    if (!server) return reply.code(404).send({ error: 'no such server' });
    const { mode } = (req.body ?? {}) as { mode?: unknown };
    if (typeof mode !== 'string' || !(LOG_AUTH_MODES as readonly string[]).includes(mode)) {
      return reply.code(400).send({ error: `mode must be one of ${LOG_AUTH_MODES.join(', ')}` });
    }
    if (mode !== 'off' && server.log_secret === null) {
      return reply.code(409).send({ error: 'give this server a log secret first' });
    }
    setLogAuthMode(db, id, mode as LogAuthMode);
    logAdmin(db, adminId, 'server_log_auth', id, { mode });
    broadcast('refresh');
    return { ok: true };
  });

  /** The Test realm group (src/testRealm.ts, docs/test-realm.md): every test
   *  realm with its ignored-line counter, and the servers that could be
   *  marked. Admin only, moderators included in the 403: this is the one
   *  place a test realm is named. */
  app.get('/api/admin/test-realm', async (req, reply) => {
    if (!requireAdmin(req, reply)) return reply;
    return listTestRealm(db);
  });

  /** Mark a server as a test realm or unmark it. Refused while it has a live
   *  or pending match or a hold. Audited quietly: the admin feed, and with it
   *  Discord, never hears of a test realm. */
  app.post('/api/admin/servers/:id/test-realm', async (req, reply) => {
    const adminId = requireAdmin(req, reply);
    if (!adminId) return reply;
    const id = Number((req.params as { id: string }).id);
    if (!Number.isInteger(id) || id <= 0) return reply.code(404).send({ error: 'no such server' });
    const { on } = (req.body ?? {}) as { on?: unknown };
    if (typeof on !== 'boolean') return reply.code(400).send({ error: 'on must be true or false' });
    const r = setTestRealm(db, id, on);
    if (!r.ok) return reply.code(r.status).send({ error: r.error });
    if (r.changed) logAdmin(db, adminId, 'server_test_realm', id, { on }, { quiet: true });
    broadcast('refresh');
    return { ok: true, changed: r.changed };
  });

  /** Every server's standing join password (src/serverPasswords.ts), for the
   *  admin Live board's Join password column. Admin only: the board's own
   *  overview is staff, so this is a request of its own, which a moderator's
   *  page never makes and the route answers 403 anyway. */
  app.get('/api/admin/server-passwords', async (req, reply) => {
    if (!requireAdmin(req, reply)) return reply;
    return { servers: idlePasswords(db) };
  });

  /**
   * Save a server's standing join password, and set it on the box when that
   * is safe: idle, no configuring or live match, nothing holding it. Under a
   * match or a hold it is saved only, and the release that ends that use
   * sets it (src/serverCleaner.ts). An empty value stops the site managing it.
   *
   * The value goes nowhere but the row and the box: not the reply, the audit
   * detail, the admin feed or a log line (rcon errors are redacted).
   */
  app.post('/api/admin/servers/:id/idle-password', async (req, reply) => {
    const adminId = requireAdmin(req, reply);
    if (!adminId) return reply;
    const id = Number((req.params as { id: string }).id);
    const server = Number.isInteger(id) && id > 0 ? getServer(db, id) : undefined;
    if (!server) return reply.code(404).send({ error: 'no such server' });
    const parsed = parseIdlePassword((req.body as { password?: unknown } | null)?.password);
    if (!parsed.ok) return reply.code(400).send({ error: parsed.error });
    setIdlePassword(db, id, parsed.value);
    let applied = false;
    let note: string;
    const blocker = parsed.value === null ? null : idlePasswordBlocker(db, id);
    if (parsed.value === null) {
      note = 'Cleared. The box keeps whatever its secrets.cfg sets.';
    } else if (blocker) {
      note = `Saved. Not set on the box now (${blocker}); it is set when the server is next released.`;
    } else if (!passwordRcon) {
      note = 'Saved. Setting it on the box is not available here.';
    } else {
      const value = parsed.value;
      try {
        applied = await passwordRcon(server, (rcon) => applyIdlePassword(rcon, value));
        note = applied
          ? 'Saved and set on the box. Its secrets.cfg puts its own back on the next map load until the box change in docs/server-passwords.md is made.'
          : 'Saved, but the box did not read back the new value. Check the server.';
      } catch (err) {
        console.error(`[serverPasswords] could not set the password on ${server.name}: ${hidePassword(err, value)}`);
        note = `Saved, but ${server.name} could not be reached; it is set when the server is next released.`;
      }
    }
    logAdmin(db, adminId, 'server_idle_password', id, { cleared: parsed.value === null, applied }, { quiet: true });
    broadcast('refresh');
    return { ok: true, applied, note };
  });

  /** Fill the site's value from what the box has now, the one-click way to
   *  seed it from secrets.cfg. Only from an idle box nothing holds: under a
   *  match or a hold sv_password is that use's own password, not the standing one. */
  app.post('/api/admin/servers/:id/idle-password/read', async (req, reply) => {
    const adminId = requireAdmin(req, reply);
    if (!adminId) return reply;
    const id = Number((req.params as { id: string }).id);
    const server = Number.isInteger(id) && id > 0 ? getServer(db, id) : undefined;
    if (!server) return reply.code(404).send({ error: 'no such server' });
    const blocker = idlePasswordBlocker(db, id);
    if (blocker) return reply.code(409).send({ error: `Not now: ${blocker}. Its password is not the standing one.` });
    if (!passwordRcon) return reply.code(503).send({ error: 'reading from the box is not available here' });
    let value: string | null;
    try {
      value = await passwordRcon(server, (rcon) => readIdlePassword(rcon));
    } catch (err) {
      console.error(`[serverPasswords] could not read the password on ${server.name}: ${hidePassword(err, server.idle_password)}`);
      return reply.code(502).send({ error: `could not reach ${server.name}` });
    }
    const parsed = parseIdlePassword(value ?? '');
    if (value === null || !parsed.ok || parsed.value === null) {
      return reply.code(409).send({ error: `${server.name} has no password the site can store (empty or unusual characters).` });
    }
    setIdlePassword(db, id, parsed.value);
    logAdmin(db, adminId, 'server_idle_password', id, { read: true }, { quiet: true });
    broadcast('refresh');
    return { ok: true };
  });

  app.post('/api/admin/servers/:id/sourcetv', async (req, reply) => {
    const adminId = requireAdmin(req, reply);
    if (!adminId) return reply;
    const id = Number((req.params as { id: string }).id);
    if (!getServer(db, id)) return reply.code(404).send({ error: 'no such server' });
    const { enabled, port, password } = (req.body ?? {}) as { enabled?: unknown; port?: unknown; password?: unknown };
    if (typeof enabled !== 'boolean') return reply.code(400).send({ error: 'enabled must be true or false' });
    let tvPort: number | null = null;
    if (port !== undefined && port !== null && port !== '') {
      tvPort = Number(port);
      if (!Number.isInteger(tvPort) || tvPort < 1024 || tvPort > 65535) {
        return reply.code(400).send({ error: 'port must be between 1024 and 65535' });
      }
    }
    if (enabled && tvPort === null) return reply.code(400).send({ error: 'a port is needed to enable SourceTV' });
    const pw = typeof password === 'string' ? password.trim().slice(0, 64) : '';
    db.prepare('UPDATE servers SET tv_enabled = ?, tv_port = ?, tv_password = ? WHERE id = ?')
      .run(enabled ? 1 : 0, tvPort, pw, id);
    logAdmin(db, adminId, 'server_sourcetv', id, { enabled, port: tvPort });
    broadcast('refresh');
    return { ok: true };
  });

  // Probing is a network round trip per server, so this is an explicit admin
  // action rather than something that runs on page load. The result is
  // stored, and the pool gate (serversMissingDlc4) reads that stored value
  // rather than probing again.
  app.post('/api/admin/servers/dlc4-check', async (req, reply) => {
    const adminId = requireAdmin(req, reply);
    if (!adminId) return reply;
    const results = [];
    for (const s of listServers(db)) {
      const hasDlc4 = await dlc4Probe(s);
      setHasDlc4(db, s.id, hasDlc4);
      results.push({ id: s.id, name: s.name, hasDlc4 });
    }
    // 'all': this action is about every server at once and has no single
    // target id, unlike server_idle/server_enable which target one.
    logAdmin(db, adminId, 'server_dlc4_check', 'all', { results });
    broadcast('refresh');
    return { results };
  });

  /**
   * Put every website admin on every box now.
   *
   * There is a sweep and a push on every `set_admin`, so this is the manual
   * repair: an admin who has just been told "I still have no admin on
   * Chicago" wants to fix it and see per-box confirmation, not wait fifteen
   * minutes and hope. Returns a row per server, failures included, because
   * "it worked on three of four" is the answer that actually needs showing.
   */
  app.post('/api/admin/servers/admins-sync', async (req, reply) => {
    const adminId = requireAdmin(req, reply);
    if (!adminId) return reply;
    if (!adminSync) return reply.code(503).send({ error: 'admin sync is not configured on this server' });
    const results = await adminSync.sync();
    logAdmin(db, adminId, 'server_admins_sync', 'all', { results });
    return { results };
  });

  /**
   * Cancel a pop at any phase, ready check or campaign vote. `exclude` are
   * players not to put back in the queue (the one being removed); everyone
   * else goes back to the front. Staff, like the other match-rescue actions:
   * the case it exists for is a moderator watching a player who has to be
   * banned slip into a full lobby.
   */
  app.post('/api/admin/queue/cancel-pop', async (req, reply) => {
    const adminId = requireStaff(req, reply);
    if (!adminId) return reply;
    const { lobbyId, exclude } = (req.body ?? {}) as { lobbyId?: unknown; exclude?: unknown };
    if (lobbyId !== undefined && typeof lobbyId !== 'string') return reply.code(400).send({ error: 'lobbyId must be a string' });
    if (exclude !== undefined && (!Array.isArray(exclude) || exclude.length > 8 || !exclude.every((x) => typeof x === 'string'))) {
      return reply.code(400).send({ error: 'exclude must be a list of steamids' });
    }
    const r = matchmaker.cancelLobby(lobbyId, (exclude as string[] | undefined) ?? []);
    if (!r.ok) return reply.code(409).send({ error: r.error });
    logAdmin(db, adminId, 'cancel_pop', r.lobbyId, { requeued: r.requeued.length, excluded: r.excluded });
    return { ok: true, requeued: r.requeued, excluded: r.excluded };
  });

  app.post('/api/admin/queue/remove', async (req, reply) => {
    const adminId = requireStaff(req, reply);
    if (!adminId) return reply;
    const { steamid } = (req.body ?? {}) as { steamid?: unknown };
    if (typeof steamid !== 'string') return reply.code(400).send({ error: 'steamid required' });
    // Which queue: ranked unless the body says otherwise.
    const queue = bodyQueueMode(req.body);
    if (!queue) return reply.code(400).send({ error: BAD_MODE });
    matchmaker.staffRemoveFromQueue(steamid, queue);
    logAdmin(db, adminId, 'queue_remove', steamid, queue === 'unranked' ? { mode: queue } : {});
    return { ok: true };
  });

  // The map_pool value as it stands right now, tolerating anything that is
  // not a clean JSON string array rather than 500ing the settings page over
  // a setting no admin can otherwise see or fix from here.

  app.get('/api/admin/settings', async (req, reply) => {
    if (!requireAdmin(req, reply)) return reply;
    return {
      settings: SETTINGS_SCHEMA.map((d) => ({ ...d, value: getSetting(db, d.key) ?? '' })),
      // alsoAllow keeps an already-pooled campaign in the list even after it
      // stops qualifying on its own (disabled, or a server lost its VPK), so
      // the panel does not make its own already-saved setting look invalid.
      campaigns: poolableCampaigns(db, { alsoAllow: [...getCampaignPool(db), ...getStickyCampaigns(db)] })
        .map((c) => ({ slug: c.slug, name: c.name, custom: c.custom })),
      // Named servers, not just a boolean, so the panel can say which box is
      // holding the dlc4 campaigns out of the pool instead of leaving an
      // admin to guess.
      serversMissingDlc4: serversMissingDlc4(db),
    };
  });

  // The four-slot ballots (src/ballot.ts) with their weights and votes, for
  // the owner to review. Data only; no panel yet.
  app.get('/api/admin/ballots', async (req, reply) => {
    if (!requireAdmin(req, reply)) return reply;
    const raw = Number((req.query as { limit?: string }).limit ?? 50);
    const limit = Number.isInteger(raw) && raw > 0 ? Math.min(raw, 500) : 50;
    return { ballots: recentBallots(db, limit) };
  });

  app.put('/api/admin/settings/:key', async (req, reply) => {
    const adminId = requireAdmin(req, reply);
    if (!adminId) return reply;
    const { key } = req.params as { key: string };
    const def = settingDef(key);
    if (!def) return reply.code(404).send({ error: 'unknown setting' });
    // Same alsoAllow reasoning as the GET above: this must accept whatever
    // it is about to offer as a candidate, or saving any other campaigns
    // setting unrelated to this exact key could reject on a slug the panel
    // itself still shows as checked.
    const v = validateSetting(key, (req.body as { value?: unknown } | undefined)?.value, {
      campaignSlugs: new Set(poolableCampaigns(db, { alsoAllow: [...getCampaignPool(db), ...getStickyCampaigns(db)] }).map((c) => c.slug)),
    });
    if (!v.ok) return reply.code(400).send({ error: `${def.label} ${v.error}` });
    const from = getSetting(db, key) ?? '';
    setSetting(db, key, v.value);
    logAdmin(db, adminId, 'setting', key, def.secret ? { changed: true } : { from, to: v.value });
    return { ok: true, value: v.value };
  });

  const REVIEW_STATES = new Set(['new', 'reviewed', 'dismissed']);

  app.get('/api/admin/integrity', async (req, reply) => {
    if (!requireAdmin(req, reply)) return reply;
    const raw = (req.query as { season?: string }).season;
    const seasonId = raw === undefined || raw === '' ? null : Number(raw);
    if (seasonId !== null && !Number.isInteger(seasonId)) return reply.code(400).send({ error: 'bad season' });
    // The feed and the health line ship with the board so the panel can show
    // them before anyone clicks a player. Without them an empty page cannot
    // distinguish "nothing suspicious" from "silently broken".
    return {
      players: integrityBoard(db, seasonId),
      flags: recentFlagFeed(db),
      health: captureHealth(db),
    };
  });

  /**
   * The analysis job: its state, and starting one.
   *
   * GET is safe to poll; the panel does while a run is going. `pending` is the
   * count of indexed rounds nothing has measured, which is what tells an admin
   * whether pressing the button would do anything. `unanalysable` is the rounds
   * the current analyzer tried and gave up on, which are NOT pending and would
   * otherwise be invisible.
   */
  app.get('/api/admin/integrity/backfill', async (req, reply) => {
    if (!requireAdmin(req, reply)) return reply;
    if (!integrityJobs) return { available: false as const };
    return {
      available: true as const,
      job: integrityJobs.snapshot(),
      pending: pendingRoundCount(db),
      unanalysable: unanalysableCounts(db),
      matchInFlight: matchInFlight(db),
    };
  });

  app.post('/api/admin/integrity/backfill', async (req, reply) => {
    const adminId = requireAdmin(req, reply);
    if (!adminId) return reply;
    if (!integrityJobs) return reply.code(409).send({ error: 'no replay directory is configured' });
    const body = (req.body ?? {}) as { mode?: string; force?: boolean };
    const mode: JobMode = body.mode === 'pending' ? 'pending' : 'full';
    const started = integrityJobs.start(mode, { force: body.force === true });
    if (!started.ok) return reply.code(409).send({ error: started.reason });
    // Logged with the force flag: overriding the in-flight guard is exactly
    // the decision someone will later want to know was made deliberately.
    logAdmin(db, adminId, 'integrity_backfill', mode, { force: body.force === true });
    return { job: integrityJobs.snapshot() };
  });

  app.get('/api/admin/integrity/:steamid', async (req, reply) => {
    if (!requireAdmin(req, reply)) return reply;
    const { steamid } = req.params as { steamid: string };
    return integrityPlayer(db, steamid);
  });

  app.post('/api/admin/integrity/:matchId/:ordinal/:half/:slot/review', async (req, reply) => {
    // requireAdmin RETURNS the acting admin steamid (src/routes/guards.ts:47), or
    // null having already sent the 401/403. That id is what the audit log needs.
    const adminId = requireAdmin(req, reply);
    if (!adminId) return reply;
    const p = req.params as { matchId: string; ordinal: string; half: string; slot: string };
    const body = (req.body ?? {}) as { state?: string; note?: string };
    const state = String(body.state ?? '');
    if (!REVIEW_STATES.has(state)) return reply.code(400).send({ error: 'unknown review state' });
    const key = { matchId: Number(p.matchId), ordinal: Number(p.ordinal), half: Number(p.half) };
    const slot = Number(p.slot);
    if (![key.matchId, key.ordinal, key.half, slot].every(Number.isInteger)) {
      return reply.code(400).send({ error: 'bad round' });
    }
    const note = String(body.note ?? '').slice(0, 500);
    setReview(db, key, slot, state, note, adminId);
    logAdmin(db, adminId, 'integrity_review', `${key.matchId}/${key.ordinal}/${key.half}/${slot}`, { state, note });
    return { ok: true };
  });

  const seasonName = (raw: unknown): string | null =>
    typeof raw === 'string' && raw.trim() && raw.trim().length <= 60 ? raw.trim() : null;

  app.get('/api/admin/seasons', async (req, reply) => {
    if (!requireAdmin(req, reply)) return reply;
    return { seasons: listSeasons(db) };
  });

  // What starting a new season would do to everyone (src/seasons.ts
  // seasonResetPreview): staff check it before pressing the button.
  app.get('/api/admin/seasons/preview', async (req, reply) => {
    if (!requireAdmin(req, reply)) return reply;
    return seasonResetPreview(db);
  });

  app.post('/api/admin/seasons/:id/rename', async (req, reply) => {
    const adminId = requireAdmin(req, reply);
    if (!adminId) return reply;
    const id = Number((req.params as { id: string }).id);
    const name = seasonName((req.body as { name?: unknown } | undefined)?.name);
    if (!name) return reply.code(400).send({ error: 'a season name of up to 60 characters is required' });
    if (!renameSeason(db, id, name)) return reply.code(404).send({ error: 'no such season' });
    logAdmin(db, adminId, 'rename_season', id, { name });
    broadcast('refresh');
    return { ok: true };
  });

  /** body.theme: a SEASON_THEMES id or null; body.endsAt: YYYY-MM-DD or null. */
  const seasonLook = (body: { theme?: unknown; endsAt?: unknown } | undefined) => {
    const theme = body?.theme == null || body.theme === '' ? null : isSeasonTheme(body.theme) ? body.theme : undefined;
    const endsAt = parseEndsAt(body?.endsAt ?? null);
    return theme === undefined || endsAt === undefined ? null : { theme, endsAt };
  };

  app.post('/api/admin/seasons/:id/look', async (req, reply) => {
    const adminId = requireAdmin(req, reply);
    if (!adminId) return reply;
    const id = Number((req.params as { id: string }).id);
    const look = seasonLook(req.body as { theme?: unknown; endsAt?: unknown } | undefined);
    if (!look) return reply.code(400).send({ error: 'theme must be a known season theme or empty, and the end date YYYY-MM-DD or empty' });
    if (!setSeasonLook(db, id, look)) return reply.code(404).send({ error: 'no such season' });
    logAdmin(db, adminId, 'season_look', id, look);
    broadcast('refresh');
    return { ok: true };
  });

  app.post('/api/admin/seasons/new', async (req, reply) => {
    const adminId = requireAdmin(req, reply);
    if (!adminId) return reply;
    const body = req.body as { name?: unknown; theme?: unknown; endsAt?: unknown } | undefined;
    const name = seasonName(body?.name);
    if (!name) return reply.code(400).send({ error: 'a season name of up to 60 characters is required' });
    const look = seasonLook(body);
    if (!look) return reply.code(400).send({ error: 'theme must be a known season theme or empty, and the end date YYYY-MM-DD or empty' });
    const r = startNewSeason(db, name, new Date(), look);
    if (!r.ok) return reply.code(409).send({ error: r.error });
    logAdmin(db, adminId, 'new_season', r.id, { name, ...look });
    broadcast('refresh');
    return { ok: true, id: r.id };
  });

  app.get('/api/admin/audit', async (req, reply) => {
    const adminId = requireAdmin(req, reply);
    if (!adminId) return reply;
    return { actions: recentActions(db, adminId) };
  });

  app.get('/api/admin/balance/compare', async (req, reply) => {
    if (!requireAdmin(req, reply)) return reply;
    const q = req.query as Record<string, unknown>;
    const sides = parseSideParams(q);
    if (typeof sides === 'string') return reply.code(400).send({ error: sides });
    const phases = q.phases === 'split' ? 'split' : 'all';
    const key = `compare|${JSON.stringify(sides)}|${phases}`;
    return memo(db, key, () => {
      const result = compareSides(db, sides.a, sides.b, { phases });
      if (result.ms > 2000) console.warn(`[balance] compare took ${result.ms} ms for ${key}`);
      return result;
    });
  });

  // Survival by look (src/mapLooks.ts): how survivors fared under each look
  // l4d_nightmode rolled, per campaign, so the storm and midnight arguments
  // can be settled with rounds rather than chat.
  app.get('/api/admin/balance/looks', async (req, reply) => {
    if (!requireAdmin(req, reply)) return reply;
    const q = req.query as Record<string, unknown>;
    const asked = Number(q.days);
    const days = Number.isFinite(asked) && asked >= 1 ? Math.min(365, Math.floor(asked)) : 30;
    const since = new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 19).replace('T', ' ');
    return { days, since, rows: lookStats(db, since) };
  });

  // Stat-aware team balance (src/statBalance.ts): the switch as it stands,
  // the running summary and the newest logged queue matches.
  app.get('/api/admin/balance/teams', async (req, reply) => {
    if (!requireAdmin(req, reply)) return reply;
    return { config: statBalanceConfig(db), summary: balanceLogSummary(db), rows: recentBalanceLog(db, 50) };
  });

  app.get('/api/admin/balance/metric', async (req, reply) => {
    if (!requireAdmin(req, reply)) return reply;
    const q = req.query as Record<string, unknown>;
    const sides = parseSideParams(q);
    if (typeof sides === 'string') return reply.code(400).send({ error: sides });
    const metric = typeof q.metric === 'string' ? q.metric : '';
    if (!METRICS.some((m) => m.id === metric)) return reply.code(400).send({ error: 'unknown metric' });
    const phase = q.phase as Phase;
    if (!(['all', ...SUB_PHASES] as string[]).includes(String(phase))) return reply.code(400).send({ error: 'unknown phase' });
    return memo(db, `metric|${metric}|${phase}|${JSON.stringify(sides)}`, () => metricDetail(db, metric, phase, sides.a, sides.b));
  });
}
