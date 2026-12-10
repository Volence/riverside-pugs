import type { DB } from './db.js';
import { claimableServers } from './serverPool.js';

/**
 * Matches that could not claim a server and are waiting for one.
 *
 * The owner's rule: a box running a pug is not claimable, a free one is, and
 * if none are free the pug waits rather than dying. Drained by the
 * ServerReleaser when a match frees a box, and swept on a timer (sweep) for a
 * box that becomes claimable any other way, such as an enabled=1 by hand.
 *
 * Held in memory but rebuilt from state='configuring' at boot. The same shape
 * of bug bit once already: registered match tokens lived only in memory, so
 * every deploy deafened the matches in flight until server.ts learned to
 * re-register them on startup.
 */
export class PendingMatches {
  private waiting: number[] = [];

  constructor(private db: DB, private setup: (matchId: number) => Promise<void>) {}

  add(matchId: number): void {
    if (!this.waiting.includes(matchId)) this.waiting.push(matchId);
  }

  size(): number {
    return this.waiting.length;
  }

  /** Re-read the waiting set from the database. Call once at startup. */
  rebuildFromDb(): void {
    const rows = this.db
      .prepare("SELECT id FROM matches WHERE state = 'configuring' ORDER BY id")
      .all() as { id: number }[];
    this.waiting = rows.map((r) => r.id);
  }

  /**
   * Retry one waiting match if a box is claimable right now. drain() only
   * runs when a release frees a box, but a box also becomes claimable when
   * someone sets enabled=1 (the admin panel or straight in the database, as
   * after the 2026-11-30 watchdog drain that left match 1346 waiting until
   * the site restarted) or a hold ends without its callback. server.ts calls
   * this on a short timer. It checks for a free box first, so a waiting match
   * is not re-run (and practice leases not re-asked) every tick for nothing.
   */
  sweep(): void {
    if (this.waiting.length > 0 && claimableServers(this.db).length > 0) this.drain();
  }

  /**
   * One box freed, so retry one match, and only one: a second waiting match
   * has no server to go to and would just abort itself. Ranked wins the box:
   * the oldest waiting match that is not Unranked goes first, and only when
   * none is waiting does the oldest Unranked one get it. Among ranked matches
   * the order stays oldest first.
   */
  drain(): void {
    const stmt = this.db.prepare('SELECT state, kind FROM matches WHERE id = ?');
    const configuring: { id: number; kind: string }[] = [];
    for (const id of this.waiting) {
      const row = stmt.get(id) as { state: string; kind: string } | undefined;
      // Aborted or already live while it waited: drop it.
      if (row && row.state === 'configuring') configuring.push({ id, kind: row.kind });
    }
    const pick = configuring.find((m) => m.kind !== 'unranked') ?? configuring[0];
    this.waiting = configuring.map((m) => m.id).filter((id) => id !== pick?.id);
    if (!pick) return;
    const matchId = pick.id;
    void this.setup(matchId).catch((err) => {
      console.error(`[pendingMatches] retry failed for match ${matchId}:`, err);
    });
  }
}
