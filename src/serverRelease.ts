import type { DB } from './db.js';
import { getServer, markOffline, release, type ServerRow } from './serverPool.js';
import { restartOutcome, restartsAfterMatch, type RestartOutcome, type ServerRestarter } from './serverRestart.js';
import { holdFor } from './serverHolds.js';

/** How a server is being freed. `teardown` is the ending that went wrong:
 *  abandon, no-show, admin abort. The roster is still on the box, possibly
 *  paused, on the match map, and the plugin is asked to empty it and change
 *  to the reset map. A clean finish, a boot-time reconcile and a failed setup
 *  all pass false: the first is already empty (the plugin kicks at the end of
 *  a backend match), and the other two may have casual players on the box
 *  who have nothing to do with any match. */
export interface ReleaseOpts {
  teardown: boolean;
  /** Restart srcds before the box goes back in the pool. Passed by the two
   *  paths where a match has just finished with it, and never by the boot
   *  reconcile, which may be looking at a box with people on it. Only acts
   *  when that box also has restart_after_match set. */
  restart: boolean;
  /** Restart even when the box does not have restart_after_match set.
   *  Only the end of a practice lease passes it: that box has run a practice
   *  config, and the restart is what guarantees none of it reaches the next
   *  PUG (src/practiceLeases.ts). Ignored without a restarter. */
  forceRestart?: boolean;
  /** The booking runner releasing its own box at the end of a booking. Every
   *  other caller is refused on a box a booking holds (plan 4b): a game
   *  played inside a booking ends with the block still running, and nothing
   *  but the booking's own end may restart that box. */
  booking?: boolean;
  /** The Saferoom runner releasing its own box when a game ends. Every other
   *  caller is refused on a box a Saferoom game holds, as for a booking: a
   *  match played there ends with the game still running (its password,
   *  Saferoom mode and sides would be wiped by the cleanup and the restart). */
  saferoom?: boolean;
  /** Set by the releaser itself, never by a caller: a release refused on a
   *  Saferoom-held box still asks the cleaner to tell the plugin its match is
   *  over (sm_pug_abort only: no password restore, no reload, no restart), so
   *  an abort path that relied on the release (staff abort, orphan reaper,
   *  result give-up, abandon) does not leave the plugin tracking it. */
  abortOnly?: boolean;
  /** The booking runner giving back a box that went down under a booking
   *  (servers.gone_since set) once it answers again (plan 5 ruling 4). Every
   *  other caller, a booking's own end included, is refused on a gone box:
   *  only that give-back may restart it and put it back in the pool. */
  gone?: boolean;
}

/** Hands a server back: restore sv_password, and tell the plugin the match whose
 *  token this is (if any) is over, with a teardown when asked. Injected so tests
 *  never dial rcon and so the reapers, which have no rcon of their own, can
 *  still do both.
 *
 *  `token` is null when no match on that box ever got one, in which case there
 *  is nothing to abort. */
export type ServerCleaner = (server: ServerRow, token: string | null, opts: ReleaseOpts) => Promise<void>;

/**
 * The single place a server stops being ours.
 *
 * Before this existed there were four: three release() calls in the
 * orchestrator and a raw `UPDATE servers SET status = 'idle'` in the orphan
 * reaper. None of them cleared sv_password, so the first completed web match
 * left the box locked to pug_<token8> and shut out every casual player. The
 * reaper is exactly the path that most needs the clear, because a crashed
 * match is the case where nobody is around to notice.
 */
export class ServerReleaser {
  private waiters: Array<() => void> = [];
  private inFlight = new Set<Promise<void>>();
  /** Boxes whose release restart has not settled yet. */
  private restartingIds = new Set<number>();

  constructor(
    private db: DB,
    private cleanServer: ServerCleaner,
    /** Absent in tests and on an install that never restarts anything, in
     *  which case `restart` is a no-op however the boxes are configured. */
    private restarter: ServerRestarter | null = null,
    /** Runs after the rcon cleanup and before the restart, for every release.
     *  The balance writer puts a pending pug_balance.cfg here, so the new
     *  values land between matches and the restart loads them. Failures are
     *  logged and never stop the release. */
    private beforeRestart: ((server: ServerRow) => Promise<void>) | null = null,
    /** A release that wrote this box in beforeRestart judges the restart:
     *  it must know quit really went out, and `after` answering true keeps
     *  the box offline. Every other restart is exactly as before. */
    private releaseRestart: { owns(serverId: number): boolean; after(serverId: number, res: RestartOutcome): boolean } | null = null,
  ) {}

  /** True while a release of this box is restarting it (offline until it
   *  answers). Staff Set idle and the booking runner's gone give-back read it
   *  so a gone box is never restarted twice over itself. */
  isRestarting(serverId: number): boolean {
    return this.restartingIds.has(serverId);
  }

  /** Called when a box frees, so a match waiting for one can claim it. */
  onFreed(fn: () => void): void {
    this.waiters.push(fn);
  }

  /**
   * Tell the waiters a box may be claimable, without releasing anything.
   *
   * For a box that joins the pool some other way than a release: an admin
   * re-enabling a disabled server. A match waiting for a server was only ever
   * woken by a release, so re-enabling an idle box next to one left the match
   * 'configuring' until some unrelated match happened to end. Runs the same
   * waiters a release does; each drains at most one match and re-checks what
   * it claims, so a wake with nothing claimable is a no-op.
   */
  wake(): void {
    for (const fn of this.waiters) {
      try {
        fn();
      } catch (err) {
        console.error('[serverRelease] waiter threw:', err);
      }
    }
  }

  /**
   * Resolves once every cleanup started BEFORE this call has settled.
   *
   * For boot, which is the one moment that frees servers outside the waiter
   * mechanism: reconcileServers releases stranded boxes and server.ts then has
   * to drain the pending list, and doing that synchronously put a setup's
   * `sv_password "pug_..."` in flight against the clear those releases had just
   * started. Awaiting this first puts the drain on the same footing as a
   * waiter. Deliberately a snapshot of what is outstanding now, not a barrier:
   * a waiter is free to release another box, and waiting on that too would
   * never finish.
   */
  async settled(): Promise<void> {
    await Promise.all([...this.inFlight]);
  }

  /**
   * Free the server. The DB half is synchronous so a caller can assert on it
   * immediately. The rcon half is best effort, because a match result is
   * never allowed to fail over a password reset or an abort.
   *
   * Waiters are held back until that rcon half settles either way, and what
   * that buys is narrower than it looks, so state it exactly: a match handed
   * this box by the DRAIN path dials its own sv_password set strictly after
   * the old clear has landed, so those two round trips cannot cross and leave
   * a live ranked match unpassworded. The boot drain gets the same ordering by
   * a different route, since it runs on no waiter: server.ts sequences it
   * behind settled() below.
   *
   * That is the whole guarantee, and it is not a general one: onLobbyComplete
   * calls setupMatch directly (src/matchmaker.ts) rather than through a waiter,
   * so a lobby completing while the clear is still in flight can claim the row
   * the instant release() marks it idle and race the clear anyway. Closing that
   * would mean keeping the row unclaimable until the rcon settles, which is a
   * larger change than this class.
   */
  release(
    serverId: number,
    opts: Partial<ReleaseOpts> = {},
    /** Called once everything below has settled, with whether the box went
     *  back in the pool (false: its restart never came back and it stays
     *  offline, reported already). The practice lease manager closes its
     *  lease here rather than when this returns, so a lease keeps holding
     *  its box for the whole restart. */
    onSettled?: (backInPool: boolean) => void,
  ): void {
    const server = getServer(this.db, serverId);
    if (!server) { onSettled?.(false); return; }
    const holdKind = holdFor(this.db, serverId)?.kind;
    if (!opts.booking && holdKind === 'booking') {
      console.log(`[serverRelease] ${server.name} is held by a booking; not releasing it (the booking ends it)`);
      onSettled?.(false);
      return;
    }
    if (!opts.saferoom && holdKind === 'saferoom') {
      console.log(`[serverRelease] ${server.name} is held by a Saferoom game; not releasing it (the game's end does)`);
      // The box stays with the game, but the match this release was for is
      // over: the plugin is told, best effort. Never a live match: one that
      // went live on the box since is the game's next match, not this one.
      const newest = this.db.prepare('SELECT token, state FROM matches WHERE server_id = ? AND token IS NOT NULL ORDER BY id DESC LIMIT 1')
        .get(serverId) as { token: string; state: string } | undefined;
      const abort = newest && newest.state !== 'live'
        ? this.cleanServer(server, newest.token, { teardown: false, restart: false, abortOnly: true }).catch((err) => {
          console.error(`[serverRelease] sm_pug_abort on Saferoom box ${server.name} failed (non-fatal):`, err);
        })
        : Promise.resolve();
      const done = abort.then(() => { onSettled?.(false); });
      this.inFlight.add(done);
      void done.finally(() => this.inFlight.delete(done));
      return;
    }
    const gone = (this.db.prepare('SELECT gone_since FROM servers WHERE id = ?').get(serverId) as { gone_since: string | null } | undefined)?.gone_since ?? null;
    if (!opts.gone && gone !== null) {
      console.log(`[serverRelease] ${server.name} went down under a booking; not releasing it (it goes back once it answers again)`);
      onSettled?.(false);
      return;
    }
    const full: ReleaseOpts = {
      teardown: opts.teardown ?? false, restart: opts.restart ?? false, forceRestart: opts.forceRestart ?? false,
    };
    // A restarting box must not be claimable, and the window is now ten to
    // twenty seconds rather than one rcon round trip, so it goes OFFLINE here
    // and only becomes idle once it answers again. Without a restart the row
    // still goes straight to idle, synchronously, exactly as before.
    const restarting = this.restarter !== null
      && (full.forceRestart || (full.restart && restartsAfterMatch(this.db, serverId)));
    let backInPool = !restarting;
    // Read before the row is freed, though nothing here depends on the order:
    // release() writes only the servers table. The newest match on the box is
    // the one whose match the plugin may still be holding. A stale or already
    // aborted token is harmless: the plugin answers PUGERR and changes nothing.
    const token = lastTokenOn(this.db, serverId);
    if (restarting) { markOffline(this.db, serverId); this.restartingIds.add(serverId); }
    else release(this.db, serverId);
    const done = this.cleanServer(server, token, full)
      .catch((err) => {
        // A dead rcon target must never wedge the queue: the waiters still
        // fire below even when the cleanup fails.
        console.error(`[serverRelease] could not clean up ${server.name}:`, err);
      })
      .then(async () => {
        if (!this.beforeRestart) return;
        try {
          await this.beforeRestart(server);
        } catch (err) {
          console.error(`[serverRelease] before-restart step failed on ${server.name}:`, err);
        }
      })
      .then(async () => {
        if (!restarting) return;
        // A box that never came back stays offline on purpose: the matchmaker
        // simply uses another, and the restarter has already said so in the
        // admin feed. An admin puts it back with Set idle.
        if (this.releaseRestart?.owns(serverId)) {
          const res = await restartOutcome(this.restarter!, server);
          const park = this.releaseRestart.after(serverId, res);
          if (res.back && !park) { release(this.db, serverId); backInPool = true; }
          return;
        }
        if (await this.restarter!.restart(server)) { release(this.db, serverId); backInPool = true; }
      })
      .catch((err) => {
        // Only reachable through a restarter that throws, which the real one
        // never does; the box is then left offline, as for one that never
        // came back.
        console.error(`[serverRelease] restart of ${server.name} failed:`, err);
      })
      .then(() => {
        if (restarting) this.restartingIds.delete(serverId);
        try {
          onSettled?.(backInPool);
        } catch (err) {
          console.error('[serverRelease] onSettled threw:', err);
        }
        for (const fn of this.waiters) {
          try {
            fn();
          } catch (err) {
            console.error('[serverRelease] waiter threw:', err);
          }
        }
      });
    // Tracked only so settled() can order the boot drain behind it. Dropped
    // again on completion so a long-lived process does not accumulate one
    // entry per match it ever ran.
    this.inFlight.add(done);
    void done.finally(() => this.inFlight.delete(done));
  }
}

/**
 * The token of the most recent match to hold this server, or null.
 *
 * The releaser looks this up itself rather than taking it as an argument
 * because three of its four callers (both reapers and reconcileServers) know
 * only a server id, and threading a token through them would spread knowledge
 * of the plugin protocol into code that has no other reason to hold it. One
 * narrow read of a column the releaser is already keyed on is cheaper.
 */
function lastTokenOn(db: DB, serverId: number): string | null {
  const row = db
    .prepare('SELECT token FROM matches WHERE server_id = ? AND token IS NOT NULL ORDER BY id DESC LIMIT 1')
    .get(serverId) as { token: string } | undefined;
  return row?.token ?? null;
}

/**
 * Free servers that no live match owns any more.
 *
 * Marking a match aborted and freeing its server are two separate writes, and
 * deliberately not one transaction: the releaser notifies waiters that go on to
 * claim a server, which would be a nested write inside an open transaction. A
 * crash between the two therefore strands a server that no reaper can re-find,
 * since they all select on the match being live. Reconciling at boot is the
 * self-healing answer, and it covers strand paths a transaction never would.
 *
 * Only 'reserved' and 'live' qualify as stranded: those are exactly the
 * statuses a crash mid-match can leave behind with no owning row. 'offline'
 * is deliberately excluded even though it is not 'idle': it is the schema's
 * DEFAULT for every newly inserted server row, and nothing in production ever
 * calls markOffline, so it means "not yet verified reachable", not "a match
 * used to own this". Reconciling it to idle would silently make an unverified
 * server claimable the moment it boots.
 *
 * Only a 'live' match protects its server, and 'configuring' deliberately does
 * NOT. A configuring match can only hold a server_id because setupMatch wrote
 * one after a successful claimIdle and the process then died before flipping
 * the match to 'live' (setupMatch and SelfStartedMatches, which inserts rows
 * that are already 'live', are the only two writers of that column). Excluding it
 * meant boot left that server reserved and skipped: rebuildFromDb re-pended
 * the match, drain called setupMatch, claimIdle found nothing because the only
 * box was the one the match itself was holding, onNoServer re-pended it, and
 * the match was immortal in a state hasOpenMatch counts, locking all eight
 * players out of the queue for good. A match that is merely WAITING for a box
 * has server_id IS NULL, so it can never be reconciled by accident.
 *
 * `keep` is boxes held on purpose with no match: the ones the release engine's
 * recover() has just held again for a restart a site restart lost. Freeing
 * one would put it back in the pool without that restart, running the old
 * binaries over the new files.
 *
 * A test realm is never reconciled: a release dials the box (sm_pug_abort,
 * exec secrets.cfg), and a site restart must not reach into a playtest.
 */
export function reconcileServers(db: DB, releaser: ServerReleaser, keep: readonly number[] = []): number[] {
  const rows = db
    .prepare(
      `SELECT id FROM servers
       WHERE status IN ('reserved', 'live')
       AND test_realm = 0
       AND id NOT IN (
         SELECT server_id FROM matches
         WHERE state = 'live' AND server_id IS NOT NULL
       )`,
    )
    .all() as { id: number }[];
  const stranded = rows.filter((r) => !keep.includes(r.id));

  for (const r of stranded) {
    console.warn(`[serverRelease] reconciling stranded server ${r.id}: no live match owns it`);
    releaser.release(r.id);
  }
  return stranded.map((r) => r.id);
}

/** What a box says when asked whether it is free: whether pug-match holds no
 *  match (sm_pug_status state=none) and how many humans are on it. Null when
 *  it did not answer. */
export type IdleProbe = (server: ServerRow) => Promise<{ idle: boolean; humans: number } | null>;

/** Boxes a recovery pass is probing now, so a slow probe and the next sweep
 *  never both act on one box. */
const probing = new Set<number>();

/**
 * Put back in the pool a box a site restart left 'offline' after its
 * after-match restart (pug-offline-strand-on-web-restart, 2026-09-26: Chicago
 * sat out of matchmaking 4.5 h).
 *
 * release() marks a restart_after_match box offline and only flips it idle in
 * the same process once the box answers again; a web restart in that window
 * loses the flip, and reconcileServers leaves 'offline' alone on purpose. So
 * this looks only at the boxes that strand can produce: enabled, not retired,
 * offline, restart_after_match set, no gone flag (a booking's, which only its
 * give-back clears), no hold (booking, practice, side game), no configuring or
 * live match, not mid-restart in this process, the newest match that held it
 * over, and no release engine write or park newer than that match (a parked box
 * is offline on purpose until staff Set idle). Each is asked over rcon, and
 * only one that answers with no match and no humans goes back to idle, with a
 * guarded write that re-checks the same conditions. Returns the ids freed.
 */
export async function recoverOfflineServers(db: DB, releaser: ServerReleaser, probe: IdleProbe): Promise<number[]> {
  const sql = `SELECT s.id FROM servers s
     WHERE s.status = 'offline' AND s.enabled = 1 AND s.retired = 0 AND s.restart_after_match = 1
       AND s.gone_since IS NULL
       AND s.id NOT IN (SELECT server_id FROM open_server_holds)
       AND NOT EXISTS (SELECT 1 FROM matches m WHERE m.server_id = s.id AND m.state IN ('configuring', 'live'))
       AND EXISTS (SELECT 1 FROM matches m WHERE m.server_id = s.id AND m.ended_at IS NOT NULL
                     AND m.id = (SELECT MAX(id) FROM matches WHERE server_id = s.id))
       AND NOT EXISTS (SELECT 1 FROM release_boxes b WHERE b.server_id = s.id AND (b.state = 'writing'
             OR (b.state = 'written' AND b.updated_at >= (SELECT MAX(ended_at) FROM matches WHERE server_id = s.id))))`;
  const ids = (db.prepare(sql).all() as { id: number }[]).map((r) => r.id)
    .filter((id) => !releaser.isRestarting(id) && !probing.has(id));
  const freed: number[] = [];
  for (const id of ids) {
    const server = getServer(db, id);
    if (!server) continue;
    probing.add(id);
    try {
      let answer: { idle: boolean; humans: number } | null = null;
      try {
        answer = await probe(server);
      } catch {
        answer = null;
      }
      if (!answer) continue;
      if (!answer.idle || answer.humans > 0) {
        console.log(`[serverRelease] ${server.name} is offline after a restart and answers, but ${answer.idle ? `has ${answer.humans} human(s) on it` : 'its plugin holds a match'}; leaving it offline`);
        continue;
      }
      if (releaser.isRestarting(id)) continue;
      // The same conditions again, in the write: the probe took time, and a
      // release, a hold or a match may have taken the box meanwhile.
      const still = (db.prepare(`${sql} AND s.id = ?`).get(id) as { id: number } | undefined) !== undefined;
      if (!still) continue;
      const n = db.prepare("UPDATE servers SET status = 'idle' WHERE id = ? AND status = 'offline'").run(id).changes;
      if (n === 1) {
        console.warn(`[serverRelease] ${server.name} was left offline after its after-match restart (a site restart lost the flip); it answers idle with no humans, so it is back in the pool`);
        freed.push(id);
      }
    } finally {
      probing.delete(id);
    }
  }
  if (freed.length > 0) releaser.wake();
  return freed;
}
