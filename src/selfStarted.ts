import type { DB } from './db.js';
import type { LogEvent } from './logParse.js';
import { resolveCampaignForMap } from './campaignRegistry.js';
import { currentSeasonId } from './players.js';
import { publishAdminEvent } from './adminFeed.js';
import { QUEUE_SIZE } from './queue.js';
import { resolveAlias } from './aliases.js';
import { hasActiveBan } from './banState.js';
import { bookingOnServer, bookingSideForTeamA, liveBookingGame } from './bookings/games.js';
import { logBookingEvent, markActive, type BookingRow } from './bookings/bookings.js';
import { holdFor } from './serverHolds.js';
import { saferoomGameOnServer, type GameRow as SaferoomGame } from './saferoom/store.js';
import { isTestRealm } from './testRealm.js';

/** How long to wait after MATCH_CREATE before committing with whatever roster
 *  lines arrived. The burst is emitted in one tick by the plugin, so this only
 *  matters when MATCH_CREATE_END is the datagram that got dropped. */
const BURST_GRACE_MS = 5_000;

/** How long a pending burst may sit before it is forgotten. A real burst is
 *  emitted in one tick and settled by the grace timer at the latest, so
 *  anything this old is never going to complete. Checked lazily, on the next
 *  line to arrive, rather than on a timer of its own. */
const PENDING_TTL_MS = 60_000;

/** Players per side. A team over this is the signature of one person on two
 *  accounts, which is what `addLateJoiner` and `reportOverfull` exist for. */
const TEAM_SIZE = QUEUE_SIZE / 2;

/** How long after a Saferoom game ends its box still refuses a go-live. The
 *  runner ends a game in this order: abort, kick, CLEAR_LINES, release (which
 *  resolves once the forced restart has completed, or the box is reported
 *  offline), then ended_at. So by ended_at the box has normally restarted
 *  already; the hold covered the restart. This is only a cheap guard for a
 *  go-live just after it (a late plugin line, a restart that never ran), which
 *  is the night's players, not a PUG. Unmeasured margin. */
const SAFEROOM_ENDED_GRACE_MS = 120_000;

export interface SelfStartedDeps {
  db: DB;
  /** Only `register` is used; typed narrowly so tests need no real socket. */
  listener: { register(token: string): void };
  /** Hand the allocated match id back to the plugin (rcon `sm_pug_setid`). */
  setMatchId: (token: string, matchId: number, serverId: number) => Promise<void>;
  /** Which server row a match from this datagram source belongs to. Null
   *  means "refuse to adopt". */
  resolveServerId: (source: string) => number | null;
  adminSteamIds?: string[];
  notify?: (msg: string) => void;
  /** A match was adopted: the server broadcasts 'refresh' here, since its
   *  roster now has a live match in /api/state. */
  adopted?: (matchId: number) => void;
}

interface Pending {
  map: string | null;
  expected: number;
  roster: Map<string, { team: 'a' | 'b'; name: string }>;
  timer: ReturnType<typeof setTimeout> | null;
  committed: boolean;
  /** Sender of the first line seen for this token. */
  source: string;
  /** When the first line for this token arrived, epoch ms. */
  seenAt: number;
}

/**
 * Adopts matches that were started from inside the game with `!load_4v4p`.
 *
 * The normal direction is backend -> plugin: we allocate a match, then tell the
 * server about it. This is the reverse. The plugin invents a token, announces a
 * roster over the lossy UDP feed, and we materialise the match rows and hand
 * back the id it could not know (`matches.id` is an autoincrement we own).
 *
 * Because the feed is UDP, the three line kinds can arrive in any order and any
 * of them can be missing. So roster lines are accumulated into a set keyed by
 * token, and a commit is triggered by whichever happens first: the expected
 * number of roster lines arriving, MATCH_CREATE_END, or a short grace timer.
 * Commit is guarded so it happens exactly once per token.
 *
 * What is adopted is rated, so it has to be a match: players on BOTH sides,
 * on a server that is not already running one. A roster with one side empty
 * is left pending, since the other side may only be late, and is refused for
 * good when the grace timer finds it still that way.
 */
export class SelfStartedMatches {
  private pending = new Map<string, Pending>();

  constructor(private deps: SelfStartedDeps) {}

  /** For tests only. */
  get pendingCount(): number { return this.pending.size; }

  handle(ev: LogEvent, source = ''): void {
    this.sweep();
    switch (ev.kind) {
      case 'match_create': {
        const p = this.ensure(ev.token, source);
        p.map = ev.map;
        p.expected = ev.players;
        this.arm(ev.token, p);
        this.maybeCommit(ev.token);
        break;
      }
      case 'match_roster': {
        // A roster line for a match that is already live is a late joiner or
        // a sub the plugin rostered at a go-live (RosterLateJoiners). Add
        // them to the match directly; there is no burst to wait for.
        if (this.addLateJoiner(ev)) break;
        const p = this.ensure(ev.token, source);
        p.roster.set(ev.steamid, { team: ev.team, name: ev.name });
        this.maybeCommit(ev.token);
        break;
      }
      case 'match_create_end': {
        const p = this.ensure(ev.token, source);
        p.expected = ev.players;
        this.commit(ev.token);
        break;
      }
      default:
        break;
    }
  }

  /** True when the line belonged to a live match and was applied to it. A
   *  repeat of a line already applied is a no-op that still returns true. */
  private addLateJoiner(ev: Extract<LogEvent, { kind: 'match_roster' }>): boolean {
    const { db } = this.deps;
    const live = db.prepare("SELECT id FROM matches WHERE token = ? AND state = 'live'")
      .get(ev.token) as { id: number } | undefined;
    if (!live) return false;

    if (this.isBanned(ev.steamid)) {
      publishAdminEvent({
        kind: 'problem',
        matchId: live.id,
        text: `Refused to roster ${ev.name} (${ev.steamid}) onto team ${ev.team.toUpperCase()} of match #${live.id}: that account is banned. They are on the game server anyway, so check its ban list.`,
      });
      return true;
    }

    // A roster line for a team that is already full is either a sub for
    // somebody who left, or a second account belonging to somebody already
    // on it. Nothing in the line distinguishes the two, so the account
    // decides: a sub is a person this site has seen sign in, and the shape
    // that has never been anything but an alt is a SteamID with no player row
    // at all, arriving mid-match, onto a team with no room.
    //
    // Refusing matters more than it looks. Letting it through does not just
    // add a name: it invents a player row, which earns a rating, which scores
    // the team as five-a-side for the rest of the match and every match after
    // (see the over-full tests). Refusing costs that account its stats for
    // this match, which is the right trade against corrupting everyone's.
    const already = db.prepare(
      'SELECT 1 FROM match_players WHERE match_id = ? AND player_id = ?',
    ).get(live.id, ev.steamid);
    if (!already && this.teamCount(live.id, ev.team) >= TEAM_SIZE) {
      const known = db.prepare("SELECT 1 FROM players WHERE steamid = ? AND status = 'active'")
        .get(ev.steamid);
      if (!known) {
        publishAdminEvent({
          kind: 'problem',
          matchId: live.id,
          text: `Refused to roster ${ev.name} (${ev.steamid}) onto team ${ev.team.toUpperCase()} of match #${live.id}: the team already has ${TEAM_SIZE} and that account has never signed in. Likely a second account for someone already on the team.`,
        });
        return true;
      }
      publishAdminEvent({
        kind: 'problem',
        matchId: live.id,
        text: `${ev.name} (${ev.steamid}) was rostered onto team ${ev.team.toUpperCase()} of match #${live.id}, which already had ${TEAM_SIZE}. Allowed as a sub because the account has signed in, but the team is now five.`,
      });
    }

    const admins = this.deps.adminSteamIds ?? [];
    const isAdmin = admins.includes(ev.steamid);
    db.transaction(() => {
      db.prepare(
        `INSERT INTO players (steamid, name, avatar, status, is_admin)
         VALUES (?, ?, NULL, ?, ?)
         ON CONFLICT(steamid) DO NOTHING`,
      ).run(ev.steamid, ev.name, isAdmin ? 'active' : 'invited', isAdmin ? 1 : 0);
      const r = db.prepare(
        "INSERT OR IGNORE INTO match_players (match_id, player_id, team, joined_map, source) VALUES (?, ?, ?, ?, 'udp')",
      ).run(live.id, ev.steamid, ev.team, ev.joinedMap);
      if (r.changes > 0) console.log(`[selfStarted] match ${live.id}: rostered ${ev.steamid} on ${ev.team} at map ${ev.joinedMap}`);
    })();
    return true;
  }

  /** Whether this SteamID, or the account it was merged into, is under a ban
   *  right now. A match started in game never passed through the queue, which
   *  is where a ban is otherwise enforced, so this is the only check it gets.
   *  The listener has normally resolved the alias already; resolving again is
   *  one indexed read and means this does not depend on who called handle(). */
  private isBanned(steamid: string): boolean {
    return hasActiveBan(this.deps.db, resolveAlias(this.deps.db, steamid));
  }

  /** How many players are rostered on one side of a match. */
  private teamCount(matchId: number, team: 'a' | 'b'): number {
    const row = this.deps.db.prepare(
      'SELECT COUNT(*) AS n FROM match_players WHERE match_id = ? AND team = ?',
    ).get(matchId, team) as { n: number };
    return row.n;
  }

  /** Raise a problem for any side of a freshly adopted match that came in
   *  over TEAM_SIZE, naming the members so an admin can tell at a glance
   *  which two are one person. Published after the transaction commits, so a
   *  listener that throws cannot roll the match back. */
  private reportOverfull(matchId: number, p: Pending): void {
    for (const team of ['a', 'b'] as const) {
      const members = [...p.roster.entries()].filter(([, v]) => v.team === team);
      if (members.length <= TEAM_SIZE) continue;
      const who = members.map(([id, v]) => `${v.name} (${id})`).join(', ');
      publishAdminEvent({
        kind: 'problem',
        matchId,
        text: `Match #${matchId} was adopted with ${members.length} players on team ${team.toUpperCase()}, not ${TEAM_SIZE}: ${who}. Check for one person on two accounts before this match is rated.`,
      });
    }
  }

  private ensure(token: string, source: string): Pending {
    let p = this.pending.get(token);
    if (!p) {
      p = { map: null, expected: 0, roster: new Map(), timer: null, committed: false, source, seenAt: Date.now() };
      this.pending.set(token, p);
    }
    return p;
  }

  /** Forget bursts that never completed. Roster lines whose MATCH_CREATE was
   *  lost have no grace timer, and a create with no roster outlives its own,
   *  so without this the map grows by one entry per token for the life of the
   *  process, and a token costs whoever is sending them nothing. */
  private sweep(): void {
    const cutoff = Date.now() - PENDING_TTL_MS;
    for (const [token, p] of this.pending) {
      if (p.seenAt < cutoff) this.finish(token, p);
    }
  }

  /** Commit on the grace timer too, so a dropped MATCH_CREATE_END cannot strand
   *  a match that is already being played. */
  private arm(token: string, p: Pending): void {
    if (p.timer) return;
    p.timer = setTimeout(() => this.commit(token, true), BURST_GRACE_MS);
    // Never hold the process open for this.
    if (typeof p.timer === 'object' && 'unref' in p.timer) p.timer.unref();
  }

  private maybeCommit(token: string): void {
    const p = this.pending.get(token);
    if (!p || !p.map) return;
    if (p.expected > 0 && p.roster.size >= p.expected) this.commit(token);
  }

  /** `final` is the grace timer's attempt: the burst is over, so a roster
   *  that is still not a match now never will be. */
  private commit(token: string, final = false): void {
    const p = this.pending.get(token);
    if (!p || p.committed) return;
    if (!p.map || p.roster.size === 0) return;

    // A test realm is never adopted, whatever let the burst this far: the
    // listener drops its lines at the door, and this is the second lock
    // (src/testRealm.ts). First, before anything below can post about the
    // roster, and quietly: an admin feed post would name a playtest to
    // everyone who reads the feed.
    const realm = this.deps.resolveServerId(p.source);
    if (realm !== null && isTestRealm(this.deps.db, realm)) {
      console.log(`[selfStarted] server ${realm} is a test realm; not adopting`);
      this.finish(token, p);
      return;
    }

    // Banned accounts come off the roster before anything else looks at it,
    // so the both-sides rule below judges the match that will actually be
    // rated. Deleted rather than skipped, so a second pass through here (the
    // end line, then the grace timer) does not report the same account twice.
    for (const [steamid, { name, team }] of p.roster) {
      if (!this.isBanned(steamid)) continue;
      p.roster.delete(steamid);
      publishAdminEvent({
        kind: 'problem',
        text: `Dropped ${name} (${steamid}) from team ${team.toUpperCase()} of a match started in-game on ${p.map}: that account is banned, so it is not rostered or rated. They are on the game server anyway, so check its ban list.`,
      });
    }
    if (p.roster.size === 0) return;

    // Both sides, or it is not a match. It used to be adopted with whatever
    // had arrived, so a roster of one was a live match that went on to be
    // rated. Not final until the timer says so: over UDP one side's lines
    // being behind MATCH_CREATE_END looks exactly like this.
    const empty = (['a', 'b'] as const).find((t) => ![...p.roster.values()].some((r) => r.team === t));
    if (empty) {
      if (!final) return;
      const who = [...p.roster.entries()].map(([id, v]) => `${v.name} (${id})`).join(', ');
      publishAdminEvent({
        kind: 'problem',
        text: `Refused to adopt a match started in-game on ${p.map}: nobody was rostered on team ${empty.toUpperCase()}. Roster as received: ${who}.`,
      });
      this.finish(token, p);
      return;
    }

    // A Dead Center map started in game is Crash Center: our garage.txt
    // claims every c1m map, so the game chains Mall into Crash Course's
    // Alleys whatever the site would call it. Only a site-started match can be
    // Dead Center, because only the site stops it after Mall.
    const resolved = resolveCampaignForMap(this.deps.db, p.map);
    const campaign = resolved === 'dead_center' ? 'crash_center' : resolved;
    if (!campaign) {
      // Better to drop the match than to file a custom or L4D2 map under a
      // real campaign and pollute that campaign's history.
      console.error(`[selfStarted] unknown map ${p.map}; refusing to adopt match ${token}`);
      this.finish(token, p);
      return;
    }

    const serverId = this.deps.resolveServerId(p.source);
    if (serverId === null) {
      console.error(`[selfStarted] no server row resolved; refusing to adopt match ${token}`);
      this.finish(token, p);
      return;
    }

    const { db } = this.deps;
    const existing = db.prepare('SELECT id FROM matches WHERE token = ?').get(token) as { id: number } | undefined;
    if (existing) {
      this.finish(token, p);
      return;
    }

    // After the token check, so a repeat of the burst that was just adopted
    // is a duplicate and not a second match. One box cannot be playing two
    // matches: adopting this one would put two live rows on the server, and
    // whichever ended first would release the box under the other.
    const busy = db.prepare(
      "SELECT id, state FROM matches WHERE server_id = ? AND state IN ('configuring', 'live') ORDER BY id DESC LIMIT 1",
    ).get(serverId) as { id: number; state: string } | undefined;
    if (busy) {
      publishAdminEvent({
        kind: 'problem',
        matchId: busy.id,
        text: `Refused to adopt a match started in-game on ${p.map} with ${p.roster.size} players: that server already has match #${busy.id} (${busy.state}). If #${busy.id} is stale, void it and have the players start again.`,
      });
      this.finish(token, p);
      return;
    }

    // A booking holding this box makes the match one of its games: a private
    // match filed under the booking, on a box the booking keeps throughout,
    // so servers.status is left alone and nothing is announced in public.
    // Read inside the transaction below, so a booking that starts ending
    // between this read and the insert cannot slip a game through as a PUG.
    let booking = null as BookingRow | null;
    // Likewise a Saferoom game holding the box makes the match that game's:
    // a public scrim filed under the night, never a rated PUG, on a box the
    // game keeps (idle and held). Read inside the transaction for the same
    // reason as the booking.
    let saferoom = null as SaferoomGame | null;
    let refusal = 'on a booked server whose booking is not running (it is still being set up or is ending)';

    p.committed = true;
    let matchId: number | null;
    try {
      matchId = db.transaction((): number | null => {
        booking = bookingOnServer(db, serverId);
        saferoom = booking ? null : saferoomGameOnServer(db, serverId);
        const hold = booking || saferoom ? null : holdFor(db, serverId);
        // A box a booking holds while that booking is not running (still
        // being set up, or ending) is nobody's to play a PUG on: adopting
        // would make a public, rated match on a box the booking keeps.
        if (hold?.kind === 'booking') return null;
        // The same for a Saferoom game still setting its box up, or being
        // ended (ending_at set: saferoomGameOnServer no longer returns it).
        if (hold?.kind === 'saferoom') {
          refusal = 'on a Saferoom server whose game is still being set up or is ending';
          return null;
        }
        // A Saferoom game's hold drops when it ends. The runner releases the
        // box (the forced restart completes) and only then writes ended_at, so
        // the hold covers the restart itself; this window is a cheap guard
        // for a go-live just after (a slow plugin line, a restart that was
        // skipped), which is still the night's players, not a PUG.
        if (!booking && !saferoom && !hold && saferoomEndedRecently(db, serverId)) {
          refusal = 'on a Saferoom server whose game has just ended';
          return null;
        }

        // Plan 5: a booking being set up again after a restart already has a
        // game to restore; a fresh go-live on the box must not become a second one.
        if (booking && booking.recovering_at !== null && liveBookingGame(db, booking.id)) return null;

        // Insert-if-absent, never update: a player who has signed in already
        // has a real Steam persona and avatar, and an in-game nickname must
        // not overwrite them.
        const insPlayer = db.prepare(
          `INSERT INTO players (steamid, name, avatar, status, is_admin)
           VALUES (?, ?, NULL, ?, ?)
           ON CONFLICT(steamid) DO NOTHING`,
        );
        const admins = this.deps.adminSteamIds ?? [];
        for (const [steamid, { name }] of p.roster) {
          const isAdmin = admins.includes(steamid);
          insPlayer.run(steamid, name, isAdmin ? 'active' : 'invited', isAdmin ? 1 : 0);
        }

        // went_live_at is deliberately NOT stamped. It is the no-show reaper's
        // scope guard (src/noShow.ts), and an adopted match can never satisfy
        // that reaper: its rule 1 counts match_players.connected_at, which is
        // fed only by `PLAYER ... event=connect`, which the plugin emits only
        // from OnClientPostAdminCheck for a client joining a match that
        // already holds a roster. SnapshotRoster builds an adopted roster from
        // players who are ALREADY in game, so the forward never fires for any
        // of them and all eight stay NULL forever. Stamping this column here
        // would enrol the match in the reaper and get it aborted ten minutes
        // after go-live while it was being played, with the box handed to the
        // next queue pop to changelevel everyone out of. The reaper exists for
        // web-driven matches, which setupMatch stamps.
        let id: number;
        if (saferoom) {
          id = Number(db.prepare(
            `INSERT INTO matches (season_id, state, campaign, server_id, token, origin, kind, visibility, rules_json, game_config,
                                  booking_id, saferoom_night_id, saferoom_game_id, scoring_rule)
             VALUES (?, 'live', ?, ?, ?, 'in_game', 'scrim', 'public', NULL, 'standard', NULL, ?, ?, ?)`,
          ).run(currentSeasonId(db), campaign, serverId, token, saferoom.night_id, saferoom.id, saferoom.scoring_rule).lastInsertRowid);
        } else if (booking) {
          const teamA = [...p.roster].filter(([, v]) => v.team === 'a').map(([s]) => s);
          const teamB = [...p.roster].filter(([, v]) => v.team === 'b').map(([s]) => s);
          id = Number(db.prepare(
            `INSERT INTO matches (season_id, state, campaign, server_id, token, origin, kind, visibility, rules_json, game_config, booking_id, booking_side_a)
             VALUES (?, 'live', ?, ?, ?, 'in_game', ?, 'participants', ?, ?, ?, ?)`,
          ).run(currentSeasonId(db), campaign, serverId, token, booking.purpose, booking.rules_json, booking.game_config, booking.id,
            bookingSideForTeamA(db, booking.id, teamA, teamB)).lastInsertRowid);
        } else {
          id = Number(
            db
              .prepare(
                `INSERT INTO matches (season_id, state, campaign, server_id, token, origin)
                 VALUES (?, 'live', ?, ?, ?, 'in_game')`,
              )
              .run(currentSeasonId(db), campaign, serverId, token).lastInsertRowid,
          );
        }

        const insMp = db.prepare("INSERT INTO match_players (match_id, player_id, team, source) VALUES (?, ?, ?, 'udp')");
        for (const [steamid, { team }] of p.roster) insMp.run(id, steamid, team);

        // A booked box stays as the booking holds it (idle, held through
        // open_server_holds): the hold already keeps claimIdle off it, and the
        // booking's own end is what gives it back. A Saferoom game's box the same.
        if (booking || saferoom) return id;

        // The box is now busy. Without this, claimIdle could hand the same
        // server to a match queued on the website while a PUG is being played
        // on it. finishMatch releases it again.
        db.prepare("UPDATE servers SET status = 'live' WHERE id = ?").run(serverId);
        return id;
      })();
    } catch (err) {
      console.error(`[selfStarted] failed to adopt match ${token}:`, err);
      p.committed = false;
      this.finish(token, p);
      return;
    }
    if (matchId === null) {
      p.committed = false;
      publishAdminEvent({
        kind: 'problem',
        text: `Refused to adopt a game started on ${p.map} ${refusal}.`,
      });
      this.finish(token, p);
      return;
    }

    // Nobody is dropped, unlike the late-joiner path. These players were all
    // on the server when the match was adopted, and which of a team's five is
    // the extra one is not knowable from the burst: the duplicate account may
    // well be the one that goes on to play. Losing a real player's whole match
    // is worse than an over-full roster, so the match is taken as reported and
    // the problem is raised instead. Outside the transaction, so that a
    // subscriber cannot roll back a match that is already being played.
    this.reportOverfull(matchId, p);

    if (booking) {
      // Outside the adoption transaction for the same reason: the audit row
      // and the ready -> active step must not be able to undo the match.
      try {
        const now = new Date();
        logBookingEvent(db, booking.id, null, 'game_started', { matchId }, now);
        markActive(db, booking.id, now);
      } catch (err) {
        console.error(`[selfStarted] booking ${booking.id} bookkeeping failed for match ${matchId}:`, err);
      }
    }

    // Register before the rcon round trip: MATCH_START can arrive immediately.
    this.deps.listener.register(token);

    // Fire and forget. If this fails the match is still recorded; the dump will
    // later mismatch on match id and finishMatch logs it rather than corrupting
    // anything. Losing the row entirely would be the worse outcome.
    void this.deps.setMatchId(token, matchId, serverId).catch((err) => {
      console.error(`[selfStarted] sm_pug_setid failed for match ${matchId}:`, err);
    });

    // A booking game is private (participants only), so no public line. A
    // Saferoom game is public but not a PUG; the night has its own channels.
    if (!booking && !saferoom) {
      this.deps.notify?.(
        `🎮 Match #${matchId} started in-game: ${campaign} with ${p.roster.size} players`,
      );
    }
    try {
      this.deps.adopted?.(matchId);
    } catch (err) {
      console.error(`[selfStarted] adopted hook failed for match ${matchId}:`, err);
    }
    this.finish(token, p);
  }

  private finish(token: string, p: Pending): void {
    if (p.timer) clearTimeout(p.timer);
    this.pending.delete(token);
  }
}

/** Whether the latest Saferoom game on this box ended within
 *  SAFEROOM_ENDED_GRACE_MS (store timestamps are ISO, so Date.parse is UTC). */
function saferoomEndedRecently(db: DB, serverId: number): boolean {
  const row = db.prepare(
    'SELECT ended_at FROM saferoom_games WHERE server_id = ? AND ended_at IS NOT NULL ORDER BY ended_at DESC LIMIT 1',
  ).get(serverId) as { ended_at: string } | undefined;
  if (!row) return false;
  const endedMs = Date.parse(row.ended_at);
  return Number.isFinite(endedMs) && Date.now() - endedMs < SAFEROOM_ENDED_GRACE_MS;
}
