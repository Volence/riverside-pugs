import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { DB } from '../db.js';
import { hasStaffFlag } from '../tickets/store.js';
import { makeRequireAdmin, makeRequireMod } from './guards.js';
import { logAdmin } from '../admin/audit.js';
import { addNote, searchPlayers } from '../admin/players.js';
import { captureHealth } from '../integrityFlags.js';
import { canDo, canOpenFile, fileViewer, type FileAction } from '../admin/fileAccess.js';
import { everyoneMeasured, needsALook } from '../admin/needsALook.js';
import { analyzerRanks } from '../admin/analyzerRanks.js';
import { peopleBans } from '../admin/peopleBans.js';
import { playerFile } from '../admin/playerFile.js';
import { markLookedAt } from '../admin/reviews.js';
import { getPlayer } from '../players.js';
import { resolveAlias } from '../aliases.js';
import { setDisplayName, validateDisplayName } from '../displayName.js';
import { pingPickEnabled, pingTable } from '../serverPick.js';
import { altClusters, altHolds, banFromHold, holdById, liftAltHold } from '../altHolds.js';
import { ipWatchView, unwatch, watchAddress } from '../ipWatch.js';
import { knownEvaders } from '../admin/knownEvaders.js';
import { banAsSamePerson, type BanSameResult } from '../evaderBan.js';
import {
  EvaderError, addMember, closePerson, createPerson, dismissFingerprint, personById, personOf, removeMember,
} from '../evaderPeople.js';

export interface PeopleRouteOpts {
  db: DB;
}

/**
 * The People desk: search, the Player File, Needs a look and the ban list.
 *
 * Every route is behind makeRequireMod, and every one then asks fileAccess
 * whether this particular file is open to this particular viewer. A refusal
 * is a 404 with the same body as a genuinely missing player: telling a
 * moderator that a file exists but is not theirs to read is telling them who
 * is staff and who has a case open.
 *
 * The admin-only mutations are NOT here. Ban, timeout, merge, sign out and
 * the staff flags stay on /api/admin/players behind requireAdmin, and the
 * Player File page calls them there, so this file cannot become a second,
 * looser door onto them.
 */
export async function peopleRoutes(app: FastifyInstance, opts: PeopleRouteOpts): Promise<void> {
  const { db } = opts;
  const requireMod = makeRequireMod(db);
  const requireAdmin = makeRequireAdmin(db);

  /** Staff, then a target whose file this viewer may act on with `action`.
   *
   *  The id is resolved first, so a merged second account names the file it
   *  was merged into, exactly as every GET here does: a note written against
   *  an alt would otherwise land on a record nobody opens. canDo resolves
   *  aliases too, so an alt of a colleague or of the viewer is still a 404. */
  const onFile = (req: FastifyRequest, reply: FastifyReply, action: FileAction) => {
    const me = requireMod(req, reply);
    if (!me) return null;
    const viewer = fileViewer(db, me);
    const steamid = resolveAlias(db, (req.params as { steamid: string }).steamid);
    if (!getPlayer(db, steamid) || !canDo(db, viewer, steamid, action)) {
      reply.code(404).send({ error: 'no such player' });
      return null;
    }
    return { me, viewer, steamid };
  };

  app.get('/api/admin/people', async (req, reply) => {
    const me = requireMod(req, reply);
    if (!me) return reply;
    const viewer = fileViewer(db, me);
    const q = String((req.query as { q?: string }).q ?? '').trim().slice(0, 100);
    return { players: searchPlayers(db, q).filter((p) => canOpenFile(db, viewer, p.steamid)) };
  });

  /**
   * Every chat line of a finished or cancelled match, for staff.
   *
   * The public replay timeline drops lines with no round clock (t_ms -1),
   * which is everything said in a ready-up, a pause or between rounds: about
   * a quarter of all chat, and where most arguments happen. A report about
   * what someone said needs all of it.
   *
   * Never a match in progress: a moderator can be playing in it, and
   * match_chat does not tell team chat from all chat.
   */
  app.get('/api/admin/people/chat/:matchId', async (req, reply) => {
    const me = requireMod(req, reply);
    if (!me) return reply;
    const id = Number((req.params as { matchId: string }).matchId);
    const match = db
      .prepare("SELECT id FROM matches WHERE id = ? AND state IN ('completed', 'aborted')")
      .get(id);
    if (!Number.isInteger(id) || !match) return reply.code(404).send({ error: 'no such match' });
    // `player` is the merged identity, so a Player File link highlights the
    // lines an alt typed as well as the main account's.
    const lines = db.prepare(
      `SELECT c.seq, c.map_ordinal AS mapOrdinal, c.half, c.t_ms AS tMs, c.steamid,
              COALESCE(a.canonical_id, c.steamid) AS player,
              COALESCE(p.name, c.steamid) AS name, c.team, c.message
       FROM match_chat c
       LEFT JOIN players p ON p.steamid = c.steamid
       LEFT JOIN player_aliases a ON a.steamid = c.steamid
       WHERE c.match_id = ? ORDER BY c.seq`,
    ).all(id);
    return { lines };
  });

  app.get('/api/admin/people/review', async (req, reply) => {
    const me = requireMod(req, reply);
    if (!me) return reply;
    const viewer = fileViewer(db, me);
    // Scored once and handed to both lists: the board reads and parses every
    // round row at the current analyzer version, and the two lists want the
    // same numbers.
    const ranks = analyzerRanks(db);
    // Capture health rides along for the same reason it rides along with the
    // board today: an empty list cannot otherwise tell "nobody flagged"
    // apart from "the pipeline is silently broken".
    return {
      players: needsALook(db, viewer, { ranks }),
      // Being measured is not evidence, so nobody here is in the queue for
      // that reason alone; this is the population the retired board listed.
      measured: everyoneMeasured(db, viewer, ranks),
      health: captureHealth(db),
    };
  });

  app.get('/api/admin/people/bans', async (req, reply) => {
    const me = requireMod(req, reply);
    if (!me) return reply;
    const { filter, q } = req.query as { filter?: string; q?: string };
    const chosen = filter === 'active' || filter === 'expired' ? filter : 'all';
    return { bans: peopleBans(db, fileViewer(db, me), { filter: chosen, q: String(q ?? '').slice(0, 64) }) };
  });

  /**
   * Alts: open alt holds, recently settled ones, and every group of accounts
   * tied together by a Discord, a merge, a lent copy of the game or a shared
   * connection. Moderators lift holds (owner ruling 2026-10-03: the player
   * appeals, a moderator lets them back). Turning a hold into a public ban
   * is an admin's call, like every other ban outside a ticket.
   */
  app.get('/api/admin/people/alts', async (req, reply) => {
    const me = requireMod(req, reply);
    if (!me) return reply;
    const viewer = fileViewer(db, me);
    return { ...altHolds(db, viewer), clusters: altClusters(db, viewer) };
  });

  /** Every player's typical ping to every server host, the numbers the
   *  ping chooser picks match servers with (src/serverPick.ts). Staff. */
  app.get('/api/admin/people/pings', async (req, reply) => {
    if (!requireMod(req, reply)) return reply;
    return { ...pingTable(db), pickByPing: pingPickEnabled(db) };
  });

  /** Staff, then an open hold on a file this viewer may act on. */
  const onHold = (req: FastifyRequest, reply: FastifyReply, action: FileAction) => {
    const me = requireMod(req, reply);
    if (!me) return null;
    const viewer = fileViewer(db, me);
    const hold = holdById(db, Number((req.params as { id: string }).id));
    if (!hold || !canDo(db, viewer, hold.steamid, action)) {
      reply.code(404).send({ error: 'no such hold' });
      return null;
    }
    if (hold.resolvedAt) {
      reply.code(409).send({ error: 'that hold has already been settled' });
      return null;
    }
    return { me, hold };
  };

  app.post('/api/admin/people/alts/:id/lift', async (req, reply) => {
    const t = onHold(req, reply, 'looked_at');
    if (!t) return reply;
    liftAltHold(db, t.hold.id, t.me);
    logAdmin(db, t.me, 'alt_lift', t.hold.steamid, { holdId: t.hold.id, other: t.hold.otherSteamid });
    return { ok: true };
  });

  app.post('/api/admin/people/alts/:id/ban', async (req, reply) => {
    const t = onHold(req, reply, 'ban');
    if (!t) return reply;
    const { reason } = (req.body ?? {}) as { reason?: unknown };
    if (reason !== undefined && (typeof reason !== 'string' || reason.length > 500)) {
      return reply.code(400).send({ error: 'a reason is up to 500 characters' });
    }
    const other = getPlayer(db, t.hold.otherSteamid)?.name ?? t.hold.otherSteamid;
    const text = (typeof reason === 'string' && reason.trim()) || `Alt account of ${other}`;
    banFromHold(db, t.hold.id, t.me, text);
    logAdmin(db, t.me, 'alt_ban', t.hold.steamid, { holdId: t.hold.id, other: t.hold.otherSteamid, reason: text });
    return { ok: true };
  });

  /**
   * The IP watch list (src/ipWatch.ts): flagged ban evaders and every
   * connection being watched. Moderators run all of it; it only ever posts
   * alerts, never acts on an account.
   */
  app.get('/api/admin/people/ipwatch', async (req, reply) => {
    if (!requireMod(req, reply)) return reply;
    return ipWatchView(db);
  });

  app.post('/api/admin/people/ipwatch', async (req, reply) => {
    const me = requireMod(req, reply);
    if (!me) return reply;
    const { ip, note } = (req.body ?? {}) as { ip?: unknown; note?: unknown };
    if (note !== undefined && (typeof note !== 'string' || note.length > 200)) {
      return reply.code(400).send({ error: 'a note is up to 200 characters' });
    }
    const text = typeof note === 'string' ? note.trim() : '';
    if (typeof ip !== 'string' || !watchAddress(db, ip, text, me)) {
      return reply.code(400).send({ error: 'that is not an IPv4 address' });
    }
    logAdmin(db, me, 'ip_watch_add', '', { note: text });
    return { ok: true };
  });

  app.post('/api/admin/people/ipwatch/:hash/remove', async (req, reply) => {
    const me = requireMod(req, reply);
    if (!me) return reply;
    const { hash } = req.params as { hash: string };
    if (!unwatch(db, hash, me)) return reply.code(404).send({ error: 'that connection is not on the watch list' });
    logAdmin(db, me, 'ip_watch_remove', '', {});
    return { ok: true };
  });

  /**
   * Known evaders (src/evaderPeople.ts): one record per person, grouping the
   * accounts they have been caught on. Moderators run it, like the watch list
   * it feeds: a member's connections are watched, and the person's pooled
   * press fingerprint is what new accounts are checked against.
   */
  app.post('/api/admin/people/evaders', async (req, reply) => {
    const me = requireMod(req, reply);
    if (!me) return reply;
    const { label, note } = (req.body ?? {}) as { label?: unknown; note?: unknown };
    if (typeof label !== 'string' || (note !== undefined && typeof note !== 'string')) {
      return reply.code(400).send({ error: 'a person needs a label' });
    }
    try {
      const id = createPerson(db, label, typeof note === 'string' ? note : '', me);
      logAdmin(db, me, 'evader_person_create', '', { personId: id, label: label.trim() });
      return { ok: true, id };
    } catch (err) {
      if (err instanceof EvaderError) return reply.code(400).send({ error: err.message });
      throw err;
    }
  });

  app.post('/api/admin/people/:steamid/evader-person', async (req, reply) => {
    const t = onFile(req, reply, 'looked_at');
    if (!t) return reply;
    const { personId, label } = (req.body ?? {}) as { personId?: unknown; label?: unknown };
    let id: number;
    if (typeof personId === 'number' && Number.isInteger(personId)) {
      id = personId;
    } else if (typeof label === 'string') {
      if (personOf(db, 'steam', t.steamid)) return reply.code(409).send({ error: 'that account already belongs to a person' });
      try {
        id = createPerson(db, label, '', t.me);
      } catch (err) {
        if (err instanceof EvaderError) return reply.code(400).send({ error: err.message });
        throw err;
      }
      logAdmin(db, t.me, 'evader_person_create', '', { personId: id, label: label.trim() });
    } else {
      return reply.code(400).send({ error: 'pick a person or name a new one' });
    }
    const r = addMember(db, id, 'steam', t.steamid, t.me, 'manual');
    if (r === 'no_person') return reply.code(404).send({ error: 'no such person' });
    if (r === 'other_person') return reply.code(409).send({ error: 'that account already belongs to another person' });
    if (r === 'invalid') return reply.code(400).send({ error: 'not a Steam account' });
    if (r === 'added') logAdmin(db, t.me, 'evader_member_add', t.steamid, { personId: id, label: personById(db, id)?.label });
    return { ok: true, personId: id };
  });

  app.post('/api/admin/people/evaders/:id/members/remove', async (req, reply) => {
    const me = requireMod(req, reply);
    if (!me) return reply;
    const id = Number((req.params as { id: string }).id);
    const { kind, ident } = (req.body ?? {}) as { kind?: unknown; ident?: unknown };
    if ((kind !== 'steam' && kind !== 'discord') || typeof ident !== 'string') {
      return reply.code(400).send({ error: 'name the account to remove' });
    }
    if (personOf(db, kind, ident)?.id !== id) return reply.code(404).send({ error: 'that account is not on this person' });
    removeMember(db, kind, ident, me);
    logAdmin(db, me, 'evader_member_remove', kind === 'steam' ? ident : '', { personId: id, kind });
    return { ok: true };
  });

  app.post('/api/admin/people/evaders/:id/close', async (req, reply) => {
    const me = requireMod(req, reply);
    if (!me) return reply;
    const id = Number((req.params as { id: string }).id);
    if (!closePerson(db, id, me)) return reply.code(404).send({ error: 'no open person with that id' });
    logAdmin(db, me, 'evader_person_close', '', { personId: id, label: personById(db, id)?.label });
    return { ok: true };
  });

  /**
   * "Not them" on a fingerprint alert: staff looked and the account is not
   * this person. The check never alerts on or holds the pair again
   * (dismissFingerprint). A moderator's call, like lifting a hold: it only
   * ever stops a message, never acts on an account. Only a pair that has
   * alerted can be dismissed, and only by someone who may open the
   * account's file (a 404 otherwise, as everywhere on this desk).
   */
  app.post('/api/admin/people/evaders/:id/dismiss', async (req, reply) => {
    const me = requireMod(req, reply);
    if (!me) return reply;
    const viewer = fileViewer(db, me);
    const personId = Number((req.params as { id: string }).id);
    const { steamid } = (req.body ?? {}) as { steamid?: unknown };
    if (typeof steamid !== 'string' || !/^\d{17}$/.test(steamid)) {
      return reply.code(400).send({ error: 'a SteamID64 is 17 digits' });
    }
    const person = Number.isInteger(personId) ? personById(db, personId) : null;
    if (!person) return reply.code(404).send({ error: 'no such person' });
    // A press fingerprint alert or a chat style alert: "Not them" silences
    // the pair for both checks.
    const alerted = db.prepare('SELECT 1 FROM fingerprint_alerts WHERE steamid = ? AND person_id = ? LIMIT 1').get(steamid, personId)
      ?? db.prepare('SELECT 1 FROM chat_style_alerts WHERE steamid = ? AND person_id = ? LIMIT 1').get(steamid, personId);
    if (!alerted || !canOpenFile(db, viewer, steamid)) {
      return reply.code(404).send({ error: 'no fingerprint or chat style alert for that account and person' });
    }
    if (dismissFingerprint(db, steamid, personId, me)) {
      logAdmin(db, me, 'evader_dismiss', steamid, { personId, label: person.label });
    }
    return { ok: true };
  });

  /** One status per refusal of banAsSamePerson, none of them a 500. */
  const sameFailure = (reply: FastifyReply, r: Exclude<BanSameResult, 'banned'>) => {
    switch (r) {
      case 'no_person': return reply.code(404).send({ error: 'no such person' });
      case 'closed': return reply.code(409).send({ error: 'that person record is closed' });
      case 'member_elsewhere': return reply.code(409).send({ error: 'that account or its Discord already belongs to another person' });
      case 'hold_mismatch': return reply.code(409).send({ error: 'that hold is on a different account' });
      case 'hold_settled': return reply.code(409).send({ error: 'that hold has already been settled' });
    }
  };

  app.get('/api/admin/people/evaders', async (req, reply) => {
    const me = requireMod(req, reply);
    if (!me) return reply;
    return { people: knownEvaders(db, fileViewer(db, me)) };
  });

  /** "Ban as same person" from a fingerprint alert: an ordinary ban, and the
   *  account (with its Discord) joins the person. An admin's call, like every
   *  ban outside a ticket, so a moderator gets a 403. */
  app.post('/api/admin/people/evaders/:id/ban-same-person', async (req, reply) => {
    const me = requireAdmin(req, reply);
    if (!me) return reply;
    const viewer = fileViewer(db, me);
    const personId = Number((req.params as { id: string }).id);
    const { steamid } = (req.body ?? {}) as { steamid?: unknown };
    if (typeof steamid !== 'string' || !/^\d{17}$/.test(steamid)) {
      return reply.code(400).send({ error: 'a SteamID64 is 17 digits' });
    }
    if (!getPlayer(db, steamid) || !canDo(db, viewer, steamid, 'ban')) {
      return reply.code(404).send({ error: 'no such player' });
    }
    const r = banAsSamePerson(db, { steamid, personId, by: me });
    if (r !== 'banned') return sameFailure(reply, r);
    logAdmin(db, me, 'evader_ban_same', steamid, { personId, label: personById(db, personId)?.label });
    return { ok: true };
  });

  app.post('/api/admin/people/alts/:id/ban-same-person', async (req, reply) => {
    if (!requireAdmin(req, reply)) return reply;
    const t = onHold(req, reply, 'ban');
    if (!t) return reply;
    if (t.hold.source !== 'fingerprint' || t.hold.personId === null) {
      return reply.code(409).send({ error: 'only a fingerprint hold names a person' });
    }
    const r = banAsSamePerson(db, { steamid: t.hold.steamid, personId: t.hold.personId, by: t.me, holdId: t.hold.id });
    if (r !== 'banned') return sameFailure(reply, r);
    logAdmin(db, t.me, 'evader_ban_same', t.hold.steamid, { personId: t.hold.personId, holdId: t.hold.id, label: personById(db, t.hold.personId)?.label });
    return { ok: true };
  });

  app.get('/api/admin/people/:steamid', async (req, reply) => {
    const me = requireMod(req, reply);
    if (!me) return reply;
    const { steamid } = req.params as { steamid: string };
    const file = playerFile(db, steamid, fileViewer(db, me));
    if (!file) return reply.code(404).send({ error: 'no such player' });
    return file;
  });

  app.post('/api/admin/people/:steamid/notes', async (req, reply) => {
    const t = onFile(req, reply, 'note');
    if (!t) return reply;
    const { text } = (req.body ?? {}) as { text?: unknown };
    if (typeof text !== 'string' || !text.trim() || text.length > 2000) {
      return reply.code(400).send({ error: 'a note needs text (up to 2000 characters)' });
    }
    addNote(db, t.steamid, t.me, text.trim());
    // The words go in the audit row (and so the admin feed), except for a note
    // about staff: they may read the log and the feed, and the note is for
    // those who can open their file.
    logAdmin(db, t.me, 'note', t.steamid, hasStaffFlag(db, t.steamid) ? {} : { text: text.trim() });
    return { ok: true };
  });

  /** Set or clear the name shown on the website and in Discord. Null (or an
   *  empty string) puts the Steam name back. In game nothing changes. */
  app.post('/api/admin/people/:steamid/display-name', async (req, reply) => {
    const t = onFile(req, reply, 'rename');
    if (!t) return reply;
    const { name } = (req.body ?? {}) as { name?: unknown };
    let next: string | null = null;
    if (name !== null && name !== undefined && !(typeof name === 'string' && name.trim() === '')) {
      const v = validateDisplayName(name);
      if (!v.ok) return reply.code(400).send({ error: v.error });
      next = v.name;
    }
    const change = setDisplayName(db, t.steamid, next)!;
    logAdmin(db, t.me, next === null ? 'clear_display_name' : 'set_display_name', t.steamid,
      { from: change.from, to: change.to, steamName: change.steamName });
    return { ok: true, name: change.to };
  });

  app.post('/api/admin/people/:steamid/looked-at', async (req, reply) => {
    const t = onFile(req, reply, 'looked_at');
    if (!t) return reply;
    const { note } = (req.body ?? {}) as { note?: unknown };
    if (note !== undefined && typeof note !== 'string') {
      return reply.code(400).send({ error: 'a note must be text' });
    }
    const review = markLookedAt(db, t.steamid, t.me, (note ?? '').toString().trim());
    logAdmin(db, t.me, 'looked_at', t.steamid, { note: review.note });
    return { ok: true, review };
  });
}
