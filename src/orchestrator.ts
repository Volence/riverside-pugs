import { randomBytes } from 'node:crypto';
import { parseAbandonStatus, type AbandonConfirm } from './abandon.js';
import { publishAdminEvent } from './adminFeed.js';
import { getSetting, settingNumber } from './settings.js';
import type { DB } from './db.js';
import type { RconClient, RconOpts } from './rcon.js';
import { RconClient as RealRcon } from './rcon.js';
import type { LogListener } from './logListener.js';
import { newToken, serverPasswordFor } from './matchToken.js';
import { parseDump, type Dump } from './dumpParse.js';
import { claimIdle, markLive, getServer, type ServerRow } from './serverPool.js';
import { pingChooser, pingPickEnabled } from './serverPick.js';
import type { ServerReleaser } from './serverRelease.js';
import { completeMatch } from './matchResult.js';
import { recordMatchDemos } from './demos.js';
import { recordMatchReplays } from './replays.js';
import { archiveAborted, clearLive } from './matchArchive.js';
import { noteMatchAborted } from './matchAborts.js';
import { redactSecrets } from './redact.js';
import { CAMPAIGNS, isMapName } from './campaigns.js';
import { campaignDisplayName, campaignRegistry, firstMapOf } from './campaignRegistry.js';
import { isInstalledEverywhere } from './campaignInstall.js';
import { stopAfterMap } from './stopPoint.js';
import { isUnknownCvar } from './leaveControl.js';
import { pushScoreMode } from './healthRunMode.js';
import { pushLogSecret } from './logAuth.js';
import { holdMaxSeconds } from './presence.js';
import { endNotes, standingSnapshot, type StandingSnapshot } from './endNotes.js';
import { seasonOneLive } from './seasonThemes.js';
import { consoleText, quoted } from './serverSetup.js';
import { planTankOrder } from './tankOrder.js';
import type { RequeueResult } from './matchRequeue.js';

/** What one attempt to collect a match came to.
 *   completed  persisted, rated and released.
 *   retry      nothing usable came back (rcon down, mangled or foreign dump);
 *              the match is still live and worth asking again.
 *   not_ended  the plugin answered, authenticated, and says the match is NOT
 *              over. Asking again will not change that, and the give-up path
 *              behind the retries aborts the match and releases its box, so
 *              the caller must stop here rather than count this as a failure.
 *   skipped    nothing to do: no such match, or it is not live. */
export type FinishOutcome = 'completed' | 'retry' | 'not_ended' | 'skipped';

/** Sub-project 2b's SourcePawn plugin is the server-side counterpart. */
export interface Orchestrator {
  setupMatch(matchId: number): Promise<void>;
  finishMatch(matchId: number): Promise<FinishOutcome | void>;
}

/** Stub used in dev mode. Makes no real server contact. */
export class DevOrchestrator implements Orchestrator {
  async setupMatch(matchId: number): Promise<void> {
    console.log(`[orchestrator-stub] match ${matchId} created; real orchestration is sub-project 2`);
  }
  async finishMatch(matchId: number): Promise<void> {
    console.log(`[orchestrator-stub] finishMatch ${matchId} no-op`);
  }
}

export interface RealOrchestratorDeps {
  db: DB;
  listener: LogListener;
  logPublicAddress: string;
  /** The single chokepoint for freeing a server, so sv_password always gets
   *  cleared. Required, not optional: an optional dep would silently skip
   *  the clear, which is the bug this exists to fix. */
  releaser: ServerReleaser;
  /** Injectable opts transform so tests can redirect the connection; production leaves opts untouched. */
  makeRcon?: (opts: RconOpts) => RconOpts;
  notify?: (msg: string) => void;
  /** Called when setupMatch finds no idle server. The match stays 'configuring'
   *  rather than aborting; the pending list is what retries it once one frees. */
  onNoServer?: (matchId: number) => void;
  /** Run on the setup connection before exec pug_match (see setupMatch for
   *  why it must come first): anything the box must have before players can
   *  join. Today
   *  that is the ban list (ServerBanSync.pushAll). Wrapped by the caller; a
   *  failure here is logged and never costs the match its server. */
  beforeLive?: (rcon: RconClient) => Promise<void>;
  /** Where srcds writes demos. Empty disables demo recording on the site. */
  demoDir?: string;
  /** Where the plugin writes replay files. Empty disables replay recording on
   *  the site, the same convention as demoDir. */
  replayDir?: string;
  /** Take a box a side game is already holding for this match (the one its
   *  popped lobby became), if the campaign can run there. Returns null when
   *  nothing is held for this match, `runsOn` says no (the side game closes
   *  itself in that case), or the take otherwise fails; the caller then
   *  falls back to claimIdle. */
  takeHeld?: (matchId: number, campaign: string, runsOn: (s: ServerRow) => boolean) => { server: ServerRow; firstCommands: string[] } | null;
  /** A game inside a booking finished (src/bookings/games.ts). finishMatch
   *  calls this instead of releasing the box, which stays with the booking. */
  onBookingGameEnded?: (matchId: number) => void;
  /** A match was just completed and rated: put the players who asked (!rq,
   *  src/matchRequeue.ts) back in the queue. Answers what each attempt came
   *  to, for their end-of-match note. */
  requeueAfterMatch?: (matchId: number) => Map<string, RequeueResult>;
}

/** Whether this box can run the campaign: a custom one must be installed on
 *  it, a dlc4 one needs the mappack. The same two checks setupMatch has always
 *  made before changelevel. */
export function campaignRunsOn(db: DB, campaign: string, server: ServerRow): boolean {
  const entry = campaignRegistry(db).get(campaign);
  if (!entry) return false;
  if (entry.custom && !isInstalledEverywhere(db, campaign, [server.id])) return false;
  if (entry.requiresDlc4 && !server.has_dlc4) return false;
  return true;
}

/** How a box that held a side game is released when the match does not go
 *  live on it: the restart is what clears pug-sidegame's state. */
const FORCED_RESTART = { restart: true, forceRestart: true };
/** How long the first map may take to load before setup gives up. Well under
 *  the rcon turn's five minute hold, well over any load seen (5.4 s). */
const MAP_LOAD_TIMEOUT_MS = 30_000;

interface MatchRow {
  id: number;
  state: string;
  campaign: string;
  server_id: number | null;
  token: string | null;
}

export class RealOrchestrator implements Orchestrator {
  private db: DB;
  private listener: LogListener;
  private logPublicAddress: string;
  private releaser: ServerReleaser;
  private makeRcon: (opts: RconOpts) => RconOpts;
  private notify: (msg: string) => void;
  private demoDir: string;
  private replayDir: string;
  onNoServer?: (matchId: number) => void;
  private beforeLive?: (rcon: RconClient) => Promise<void>;
  private takeHeld?: RealOrchestratorDeps['takeHeld'];
  private onBookingGameEnded?: (matchId: number) => void;
  requeueAfterMatch?: RealOrchestratorDeps['requeueAfterMatch'];

  constructor(deps: RealOrchestratorDeps) {
    this.db = deps.db;
    this.listener = deps.listener;
    this.logPublicAddress = deps.logPublicAddress;
    this.releaser = deps.releaser;
    this.makeRcon = deps.makeRcon ?? ((o) => o);
    this.notify = deps.notify ?? (() => {});
    this.demoDir = deps.demoDir ?? '';
    this.replayDir = deps.replayDir ?? '';
    this.onNoServer = deps.onNoServer;
    this.beforeLive = deps.beforeLive;
    this.takeHeld = deps.takeHeld;
    this.onBookingGameEnded = deps.onBookingGameEnded;
    this.requeueAfterMatch = deps.requeueAfterMatch;
  }

  /** Give the box its log secret, when it has one. Never fatal: a match is
   *  not worth losing over this, and a box that ends up unsigned shows in the
   *  server panel's counters (and, in enforce mode, in the admin feed). */
  private async pushSecret(rcon: RconClient, server: ServerRow): Promise<void> {
    if (!server.log_secret) return;
    try {
      const known = await pushLogSecret(rcon, server.log_secret);
      if (!known) console.warn(`[orchestrator] ${server.name} does not know sm_pug_log_secret (plugins older than log signing?)`);
    } catch (err) {
      console.error(`[orchestrator] pushing the log secret to ${server.name} failed (non-fatal):`, err);
    }
  }

  private async connectRcon(server: ServerRow): Promise<RconClient> {
    const opts = this.makeRcon({ host: server.host, port: server.rcon_port, password: server.rcon_password });
    const client = new RealRcon(opts);
    await client.connect();
    return client;
  }

  /** claimIdle's chooser when server_pick_by_ping is on (src/serverPick.ts),
   *  undefined (first in pick order) when it is off. The decision is kept on
   *  the match row, so the live board can say why this box. */
  private pingChooserFor(matchId: number): ((free: ServerRow[]) => ServerRow) | undefined {
    if (!pingPickEnabled(this.db)) return undefined;
    const steamids = (this.db.prepare('SELECT player_id FROM match_players WHERE match_id = ?')
      .all(matchId) as { player_id: string }[]).map((r) => r.player_id);
    return pingChooser(this.db, steamids, (c) => {
      console.log(`[orchestrator] match ${matchId} server by ping: ${c.reason}`);
      this.db.prepare('UPDATE matches SET server_pick_note = ? WHERE id = ?').run(c.reason, matchId);
    });
  }

  async setupMatch(matchId: number): Promise<void> {
    const match = this.db.prepare('SELECT id, campaign, kind FROM matches WHERE id = ?').get(matchId) as
      | { id: number; campaign: string; kind: string }
      | undefined;
    if (!match) return;

    // A held box first has to stop its side game. pug-sidegame answers PUGOK;
    // anything else (a refusal, no answer, no connection) leaves it armed,
    // swallowing sm_ready and re-asserting its password every map, so the box
    // goes back through a forced restart, which clears the plugin, and the
    // match looks for another box. The fallback is claimed before that
    // release, so the held box cannot be handed straight back.
    let rcon: RconClient | null = null;
    let heldServer: ServerRow | null = null;
    const held = this.takeHeld?.(matchId, match.campaign, (s) => campaignRunsOn(this.db, match.campaign, s)) ?? null;
    if (held) {
      try {
        rcon = await this.connectRcon(held.server);
        for (const c of held.firstCommands) await expectPugOk(rcon, c);
        heldServer = held.server;
      } catch (err) {
        console.error(`[orchestrator] handing ${held.server.name} over from its side game failed for match ${matchId}:`, err);
        rcon?.close();
        rcon = null;
      }
    }
    const server = heldServer ?? claimIdle(this.db, Date.now(), this.pingChooserFor(matchId));
    if (held && !heldServer) this.releaser.release(held.server.id, FORCED_RESTART);
    if (!server) {
      // Wait, do not abort. The match stays 'configuring' and the pending list
      // retries it when a box frees. Only the no-server case pends: an rcon
      // failure below still aborts, because retrying a broken setup forever
      // would pin the queue on a server that is not going to work.
      console.warn(`[orchestrator] no idle server for match ${matchId}; waiting`);
      this.onNoServer?.(matchId);
      return;
    }
    const roster = this.db
      .prepare('SELECT player_id, team FROM match_players WHERE match_id = ?')
      .all(matchId) as { player_id: string; team: 'a' | 'b' }[];

    const token = newToken();
    this.db.prepare('UPDATE matches SET server_id = ?, token = ? WHERE id = ?').run(server.id, token, matchId);
    this.listener.register(token);

    let live = false;
    try {
      rcon ??= await this.connectRcon(server);
      await rcon.exec(`logaddress_add ${this.logPublicAddress}`);
      await this.pushSecret(rcon, server);
      // The ban push goes BEFORE exec pug_match. That config changes the game
      // mode, so the game reloads the current map about two seconds later
      // ("Staying on original map"), and the rcon connection stops answering
      // while it loads. Everything after exec pug_match must fit inside that
      // window. The push is dozens of commands, one round trip each, and on
      // a box far from this one it outgrew the window: matches 342 to 345
      // died on Riverside #5 on 2026-09-30 with an exec timeout mid-push.
      if (this.beforeLive) {
        try {
          await this.beforeLive(rcon);
        } catch (err) {
          console.error(`[orchestrator] beforeLive hook failed for match ${matchId} (non-fatal):`, err);
        }
      }
      // Health-run scoring real mode (src/healthRunMode.ts), BEFORE exec
      // pug_match so it adds nothing to the window after it. A stock match:
      // one fire-and-forget l4d_score_mode 0 (resets a box left at 1). A
      // health-run match on a box that cannot run it (or does not answer) is
      // moved to the stock scoring here, before it goes live. Never throws.
      await pushScoreMode(this.db, rcon, matchId);
      await rcon.exec('exec pug_match');
      // The first line of the in-game ready-up panel. After pug_match, whose
      // rotoblin_pug_4v4.cfg sets the generic "Riverside PUG"; nothing on the
      // per-map config path resets it, so the line holds for the whole match.
      await rcon.exec(`l4d_ready_league_notice ${quoted(readyNotice(this.db, matchId))}`);
      // The leaver rules for this match, from the admin settings.
      await rcon.exec(`sm_pug_leave_budget ${settingNumber(this.db, 'leave_budget_seconds', 300, { integer: true, min: 0 })}`);
      await rcon.exec(`sm_pug_leave_autounpause ${getSetting(this.db, 'leave_auto_unpause') === '0' ? 0 : 1}`);
      // !rq in game (pug-match 0.3.38) answers only once Season 1 is live; an
      // older plugin does not know the cvar, which is harmless.
      await rcon.exec(`sm_pug_requeue ${seasonOneLive(this.db) ? 1 : 0}`);
      // The ceiling on an admin hold of one player's reconnect clock. The
      // plugin enforces it itself, so a release that never arrives cannot pin
      // a box paused. The reply doubles as a free capability probe: a
      // pug-match older than 0.3.4 has no such cvar and says so, and the live
      // board then greys its clock controls out with the reason. Never fatal.
      // holdMaxSeconds, the same reader the board's tooltip and the sweep
      // use, so the ceiling the plugin enforces and the ceiling the site
      // promises cannot come from two different readings of one row.
      const holdMax = await rcon.exec(`sm_pug_leave_hold_max ${holdMaxSeconds(this.db)}`);
      this.db.prepare('UPDATE matches SET leave_control = ? WHERE id = ?')
        .run(isUnknownCvar(holdMax, 'sm_pug_leave_hold_max') ? 0 : 1, matchId);
      await rcon.exec(`sv_password "${serverPasswordFor(token)}"`);
      // The map to stop after, when we know the campaign's chapters. Omitted
      // rather than guessed when we do not: the plugin then keeps using its own
      // NextMapIsFinale(), which is what every self-started match relies on and
      // what every match did before this argument existed.
      // Quoted for the same reason the roster line below is, and asserted as
      // well: the name of a community campaign's map came out of an uploaded
      // file. parseMission refuses a bad one at upload, but a row can predate
      // that, and quotes alone do not stop a newline ending the command.
      const stopMap = stopAfterMap(this.db, match.campaign);
      if (stopMap && !isMapName(stopMap)) {
        throw new Error(`${match.campaign} stops after ${JSON.stringify(stopMap)}, which is not a valid map name`);
      }
      const stopArg = stopMap ? ` "${stopMap}"` : '';
      await expectPugOk(rcon, `sm_pug_match ${matchId} ${token} ${match.campaign}${stopArg}`);
      // The steamid:team arg MUST be quoted: Source's console tokenizer splits
      // unquoted args on ':', so the plugin would receive a bare steamid, reject
      // the line, and then kick every player as non-rostered. Verified on the
      // live box 2026-08-29. The fake RCON server in tests does not tokenize.
      // The 4th field is the tank slot (src/tankOrder.ts; the 3rd, joined
      // map, is 0 = from the start). A plugin older than 0.3.45 reads
      // "0:<slot>" as joined map 0 and ignores the rest.
      const tank = planTankOrder(this.db, matchId, roster);
      for (const r of roster) {
        await expectPugOk(rcon, `sm_pug_roster "${r.player_id}:${r.team}:0:${tank.slots.get(r.player_id) ?? 0}"`);
      }
      // Never fatal: without it the plugin picks the tank its own way
      // (everyone once, random order), which is also what an older plugin does.
      try {
        const reply = await rcon.exec(`sm_pug_tankorder ${tank.order}`);
        if (!reply.includes('PUGOK')) console.warn(`[orchestrator] match ${matchId} tank order not taken: ${reply.trim().slice(0, 120)}`);
        else console.log(`[orchestrator] match ${matchId} tank order ${tank.order}`);
      } catch (err) {
        console.error(`[orchestrator] match ${matchId} tank order failed (non-fatal):`, err);
      }
      // A custom campaign lives in a VPK that must actually be on this box.
      // The pool gate already checks this when the campaign is enabled, but
      // that answer can be stale: a server rebuilt or re-imaged between the
      // vote and now has no addon, and changelevel into a map it does not have
      // strands the match on a black screen with no error anyone sees.
      //
      // A campaign missing from the registry entirely is refused outright,
      // not just an uninstalled custom one: the stock four are always in the
      // registry, so this only ever catches a campaign that was deleted (map
      // pool pruning is supposed to prevent that being voted for at all, but
      // this guard does not get to assume that held). Without this, a
      // deleted campaign's entry?.custom read is undefined, which is falsy,
      // and the check below would be skipped entirely, letting
      // firstMapOf fall back to No Mercy under the deleted campaign's name.
      const entry = campaignRegistry(this.db).get(match.campaign);
      if (!entry) {
        throw new Error(`${match.campaign} is not a known campaign`);
      }
      if (entry.custom && !isInstalledEverywhere(this.db, match.campaign, [server.id])) {
        throw new Error(`${entry.name} is not installed on ${server.name}`);
      }
      // Same staleness argument as the custom-campaign check above, applied to
      // the dlc4 mappack: a server added or re-enabled after the vote defaults
      // to has_dlc4 = 0, and map_pool is never pruned to drop it back out, so
      // the pool answer can be wrong by the time we get here. changelevel into
      // a c1m1_hotel-style map with no left4dead_dlc4 on the box strands the
      // match the same way, with no error anyone sees.
      if (entry.requiresDlc4 && !server.has_dlc4) {
        throw new Error(`${entry.name} requires the dlc4 mappack, which ${server.name} does not have`);
      }
      // Same assertion as the stop map above, and here there are no quotes
      // at all: ';' in the name would be a second command.
      const firstMap = firstMapOf(this.db, match.campaign);
      if (!isMapName(firstMap)) {
        throw new Error(`${entry.name} starts on ${JSON.stringify(firstMap)}, which is not a valid map name`);
      }
      // srcds answers changelevel once the map has LOADED, not when it starts
      // (the terminator packet is read after the load), so this wait is the
      // load time. Most first maps take about 3 s; c3m1_plankcountry takes
      // 5.4 s on Riverside #7, which the usual 5 s exec timeout turned into
      // two setup_failed aborts (matches 1272 and 1289) on a box that was fine.
      await rcon.exec(`changelevel ${firstMap}`, MAP_LOAD_TIMEOUT_MS);
      markLive(this.db, server.id);
      this.db.prepare("UPDATE matches SET state = 'live', went_live_at = datetime('now') WHERE id = ?")
        .run(matchId);
      live = true;
    } catch (err) {
      console.error(`[orchestrator] setup failed for match ${matchId}:`, err);
      this.listener.unregister(token);
      // The same ending every other abort gets, which this one used to skip:
      // ended_at (without it the match sorted as never finished), the record
      // archived, the admin feed told why, and the roster told and requeued.
      // Guarded on 'configuring' so an admin abort that landed while setup was
      // still dialling is not written over or announced twice.
      const aborted = this.db.prepare(
        "UPDATE matches SET state = 'aborted', abort_cause = 'setup_failed', ended_at = datetime('now') WHERE id = ? AND state = 'configuring'",
      ).run(matchId).changes > 0;
      if (aborted) archiveAborted(this.db, matchId);
      this.releaser.release(server.id, server === heldServer ? FORCED_RESTART : undefined);
      if (aborted) {
        // The error quotes the rcon command that failed, and two of them carry
        // secrets: the token (this match's sv_password) and the log secret.
        const why = redactSecrets(err instanceof Error ? err.message : String(err), [token, server.log_secret]);
        // Requeue first, so the line says who really went back: a banned or
        // timed-out player, or one already in another match, does not.
        const { rostered, requeued } = noteMatchAborted(this.db, { matchId, cause: 'setup_failed', requeue: true });
        const back = requeued.length === 0 ? 'Nobody went back to the queue.'
          : `${requeued.length} of ${rostered} players went back to the front of the queue.`;
        publishAdminEvent({
          kind: 'problem', matchId,
          text: `Match #${matchId} aborted: setting up ${server.name} failed (${why}). ${back}`,
        });
      }
    } finally {
      rcon?.close();
    }

    if (live) {
      this.notify(`🎮 ${feedName(match.kind)} #${matchId} is live: ${campaignDisplayName(this.db, match.campaign)} on ${server.name}`);
    }
  }

  /** Tell the plugin the match id we allocated for a match it started itself
   *  with !load_4v4p. Public because SelfStartedMatches needs rcon and this
   *  class already owns how to reach a server. Throws on failure; the caller
   *  decides whether that is fatal (it is not: the match row still exists). */
  async assignMatchId(serverId: number, token: string, matchId: number): Promise<void> {
    const server = getServer(this.db, serverId);
    if (!server) throw new Error(`assignMatchId: no server row ${serverId}`);
    let rcon: RconClient | null = null;
    try {
      rcon = await this.connectRcon(server);
      // A match started in game never goes through setupMatch, so this is the
      // one connection it gets. The box normally has its secret already (the
      // plugins keep it across restarts); this covers one that lost it.
      await this.pushSecret(rcon, server);
      await expectPugOk(rcon, `sm_pug_setid ${token} ${matchId}`);
    } finally {
      rcon?.close();
    }
  }

  /** Fetch the plugin's dump for a token, raw: no parse, no completion, no
   *  abort.
   *
   *  For the give-up path in finishWithRetry, which is about to release the
   *  box and so is about to send sm_pug_abort for this same token, and the
   *  plugin discards its result on that. Pulling the body one last time is the
   *  only chance to preserve it, and it goes to the log rather than through
   *  parseDump because parsing is precisely what has already failed; a human
   *  with scripts/recover-match.ts can still do something with the text.
   *
   *  Keyed on serverId and token rather than a match id because the caller has
   *  already flipped that match out of 'live'. Throws on failure; the caller
   *  must not let that stop the release. */
  /** Whether the plugin itself records `steamid` as having abandoned the
   *  match, and whether it judged the match decided then (STATUS gg). */
  async confirmAbandon(serverId: number, steamid: string): Promise<AbandonConfirm> {
    const server = getServer(this.db, serverId);
    if (!server) return { abandoner: false, abandoners: [], gg: null };
    let rcon: RconClient | null = null;
    try {
      rcon = await this.connectRcon(server);
      const body = await rcon.exec('sm_pug_status');
      return parseAbandonStatus(body, steamid);
    } finally {
      rcon?.close();
    }
  }

  /** Ask the plugin to end a match its abandoner left already decided
   *  (sm_pug_abandon_end, pug-match 0.3.31). 'refused' on anything but PUGOK,
   *  which includes an older plugin that does not know the command. */
  async endDecidedAbandon(serverId: number, token: string, steamid: string): Promise<'ok' | 'refused'> {
    const server = getServer(this.db, serverId);
    if (!server) return 'refused';
    let rcon: RconClient | null = null;
    try {
      rcon = await this.connectRcon(server);
      const body = await rcon.exec(`sm_pug_abandon_end ${token} ${steamid}`);
      if (body.includes('PUGOK')) return 'ok';
      console.warn(`[orchestrator] sm_pug_abandon_end refused: ${body.trim() || '(no response)'}`);
      return 'refused';
    } finally {
      rcon?.close();
    }
  }

  /** Requeue whoever asked, then push each player's end note
   *  (sm_pug_endnote, pug-match 0.3.38; an older plugin answers unknown
   *  command and the notes are simply not shown). Never throws. */
  private async sendEndNotes(rcon: RconClient, matchId: number, token: string, before: StandingSnapshot): Promise<void> {
    // Launches with Season 1 (seasonOneLive): before then no requeue, no note.
    if (!seasonOneLive(this.db)) return;
    let requeued = new Map<string, RequeueResult>();
    try {
      requeued = this.requeueAfterMatch?.(matchId) ?? requeued;
    } catch (err) {
      console.error(`[orchestrator] requeue after match ${matchId} failed (non-fatal):`, err);
    }
    try {
      for (const n of endNotes(this.db, matchId, before, requeued)) {
        await rcon.exec(`sm_pug_endnote ${token} ${n.steamid} "${n.text}"`);
      }
    } catch (err) {
      console.error(`[orchestrator] end notes for match ${matchId} failed (non-fatal):`, err);
    }
  }

  async pullDump(serverId: number, token: string): Promise<string> {
    const server = getServer(this.db, serverId);
    if (!server) throw new Error(`pullDump: no server row ${serverId}`);
    let rcon: RconClient | null = null;
    try {
      rcon = await this.connectRcon(server);
      return await rcon.exec(`sm_pug_dump ${token}`);
    } finally {
      rcon?.close();
    }
  }

  async finishMatch(matchId: number): Promise<FinishOutcome> {
    const match = this.db
      .prepare('SELECT id, state, campaign, server_id, token, booking_id, saferoom_game_id, kind FROM matches WHERE id = ?')
      .get(matchId) as (MatchRow & { booking_id: number | null; saferoom_game_id: number | null; kind: string }) | undefined;
    if (!match || match.state !== 'live' || match.server_id === null || match.token === null) return 'skipped';
    const server = getServer(this.db, match.server_id);
    if (!server) return 'skipped';

    let rcon: RconClient | null = null;
    let persisted = false;
    let dump: Dump | null = null;
    try {
      rcon = await this.connectRcon(server);
      // A fresh nonce per pull, as a second argument. pug-match 0.3.3 echoes it
      // (and its match state) on the DUMP and END lines, which is what ties
      // the block we parse to THIS request. Older plugins read argument 1
      // only (TokenArgOk) and ignore the rest, so this costs them nothing, and
      // parseDump reads their nonce-less answer exactly as before.
      const nonce = randomBytes(8).toString('hex');
      const body = await rcon.exec(`sm_pug_dump ${match.token} ${nonce}`);
      dump = parseDump(body, { nonce });
      if (!dump) {
        console.error(`[orchestrator] unparseable dump for match ${matchId}; leaving live for retry`);
        return 'retry';
      }
      if (dump.matchId !== matchId) {
        console.error(`[orchestrator] dump match id ${dump.matchId} != expected ${matchId}; leaving live for retry`);
        return 'retry';
      }
      // WriteDump answers in ANY match state, and we only get here because a
      // MATCH_END line arrived over UDP. That line needs the token, but the
      // token crosses the same cleartext stream, so a forged one used to
      // complete and rate a match at whatever the score was at that moment.
      // A plugin that echoes our nonce also says what state it is in, and only
      // `ended` is a result. Nothing is persisted, nothing is aborted, and the
      // box is not released: the match carries on, and the real MATCH_END
      // collects it. An older plugin says nothing and is believed as before.
      if (dump.nonce && dump.state !== 'ended') {
        console.error(`[orchestrator] match ${matchId}: MATCH_END arrived but the plugin says state=${dump.state}; NOT completing`);
        publishAdminEvent({
          kind: 'problem', matchId,
          text: `Match #${matchId}: a MATCH_END line arrived, but ${server.name} itself says the match is ${dump.state}, not ended. Nothing was completed or rated and the match carries on. A real end cannot look like this, so treat that line as forged and the match token as known to someone.`,
        });
        return 'not_ended';
      }
      // Each player's standing before the match is rated, for the end note.
      let before: StandingSnapshot = new Map();
      try { before = standingSnapshot(this.db, matchId); } catch (err) { console.error(`[orchestrator] standing snapshot failed for match ${matchId} (non-fatal):`, err); }
      persisted = completeMatch(this.db, matchId, dump);
      if (!persisted) {
        console.error(`[orchestrator] match ${matchId} was not completable (state changed?); skipping`);
        return 'skipped';
      }
      // Before sm_pug_abort, which forgets the token, and inside the plugin's
      // eight seconds before it kicks everyone: !rq requeues, then each
      // player's own note (SR change, rank, requeue) goes to their chat and
      // their disconnect dialog. Neither may cost the match its result.
      await this.sendEndNotes(rcon, matchId, match.token, before);
      try {
        await rcon.exec(`sm_pug_abort ${match.token}`);
      } catch (abortErr) {
        console.error(`[orchestrator] sm_pug_abort failed for match ${matchId} (non-fatal):`, abortErr);
      }
    } catch (err) {
      console.error(`[orchestrator] finish failed for match ${matchId}:`, err);
    } finally {
      rcon?.close();
    }

    if (persisted) {
      // After completion, never before: the demo for the last map is still
      // being written until the match ends. Wrapped because a match result is
      // not allowed to fail over a download link.
      try {
        const n = recordMatchDemos(this.db, matchId, match.token, this.demoDir);
        if (n > 0) console.log(`[orchestrator] recorded ${n} demo(s) for match ${matchId}`);
      } catch (err) {
        console.error(`[orchestrator] demo scan failed for match ${matchId} (non-fatal):`, err);
      }
      // Same discipline as the demo scan above: after completion, never
      // before, and wrapped because a match result is not allowed to fail over
      // a replay link. excludeOpen is off here: every round has ended, so a
      // file still showing no frame count is a crash worth recording rather
      // than an unfinished write.
      try {
        const rn = recordMatchReplays(this.db, matchId, match.token, this.replayDir);
        if (rn > 0) console.log(`[orchestrator] recorded ${rn} replay(s) for match ${matchId}`);
      } catch (err) {
        console.error(`[orchestrator] replay scan failed for match ${matchId} (non-fatal):`, err);
      }
      // The match is no longer live, so the spectator scratch rows are done.
      // The authoritative match_maps rows were just written by completeMatch.
      clearLive(this.db, matchId);
      this.listener.unregister(match.token);
      if (match.booking_id !== null) {
        // A game inside a booking: the block carries on, so the box is the
        // booking's to keep and the result is private (participants only).
        // Wrapped: the match is already completed, and a throw here would
        // read to the caller as a finish that failed.
        try {
          this.onBookingGameEnded?.(matchId);
        } catch (err) {
          console.error(`[orchestrator] booking game end hook failed for match ${matchId} (non-fatal):`, err);
        }
        return 'completed';
      }
      // restart: the match is over, the plugin has already kicked everyone
      // with the result, and the demo and replay scans above have run. A box
      // set to restart cycles here, before it can be claimed again.
      // A Saferoom game's box: the releaser refuses it (the game keeps its box).
      this.releaser.release(match.server_id, { restart: true });
      // A Saferoom game is public but not a PUG: no line in the PUG feed,
      // as for its start (src/selfStarted.ts). Its match page stays public.
      if (dump && match.saferoom_game_id === null) {
        const winnerText = dump.winner === 'draw' ? 'Draw' : dump.winner === 'a' ? 'Team A wins' : 'Team B wins';
        this.notify(`🏁 ${feedName(match.kind)} #${matchId} final: Team A ${dump.totalA}, Team B ${dump.totalB}. ${winnerText}!`);
      }
      return 'completed';
    }
    return 'retry';
  }
}

/** What the PUG feed calls a match: an Unranked game says so, anything
 *  else keeps the line it always had. */
function feedName(kind: string): string {
  return kind === 'unranked' ? 'Unranked' : 'Match';
}

/** Run a pug-match server command and require it to answer PUGOK. The plugin
 *  reports refusals as `PUGERR ...` on stdout rather than failing the RCON call,
 *  so without this check a malformed match/roster setup looks like success and
 *  only surfaces in-game as every player being kicked. */
async function expectPugOk(rcon: RconClient, cmd: string): Promise<string> {
  const res = await rcon.exec(cmd);
  if (!res.includes('PUGOK')) throw new Error(`${cmd.split(' ')[0]} rejected: ${res.trim() || '(no response)'}`);
  return res;
}

/** The ready-up panel's first line: the match's season and number, so the
 *  season name an admin sets on the site reaches the game without a cfg
 *  change. l4dready reads it into a 64-byte buffer (63 bytes kept) and adds
 *  "  ·  riversidepug.com" in a separate, larger one. An Unranked game is
 *  "Unranked #N", with no season name.
 *
 *  A health-run scored match (the rule is decided before this is sent) gets
 *  " - Health-run scoring" right after the stock line, the season name
 *  shortened when the whole would pass 63 bytes. Known cut: the !info panel
 *  (l4d_Harry_Roto2-AZ_mod_info.sp, Config[25]) keeps only 24 bytes, so it
 *  shows "S1 - PUG #1234 - Health-". The clean fix is widening Config[25] in
 *  that plugin in the deploy repo. */
export function readyNotice(db: DB, matchId: number): string {
  const row = db.prepare('SELECT s.name, m.scoring_rule, m.kind FROM matches m LEFT JOIN seasons s ON s.id = m.season_id WHERE m.id = ?')
    .get(matchId) as { name: string | null; scoring_rule: string; kind: string } | undefined;
  // An Unranked game is no part of the season: no season name, and the
  // line is short enough that the health-run mark always fits.
  if (row?.kind === 'unranked') return `Unranked #${matchId}${row.scoring_rule === 'hr2' ? READY_NOTICE_HR : ''}`;
  const season = row?.name ? consoleText(row.name, 40).trim() : '';
  const line = (name: string) => (name ? `${name} - PUG #${matchId}` : `Riverside PUG #${matchId}`);
  if (row?.scoring_rule !== 'hr2') return line(season);
  const marked = (name: string) => `${line(name)}${READY_NOTICE_HR}`;
  let name = season;
  while (name && Buffer.byteLength(marked(name)) > READY_NOTICE_BYTES) name = name.slice(0, -1).trimEnd();
  return marked(name);
}

const READY_NOTICE_HR = ' - Health-run scoring';
/** l4dready's `decl String:Notice[64]` (deploy/plugins-src/l4dready.sp). */
export const READY_NOTICE_BYTES = 63;
