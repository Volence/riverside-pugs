/**
 * Saferoom Nights runner (design: "Runner" and "Game server control" in
 * docs/superpowers/specs/2026-12-07-saferoom-nights-design.md). While a night
 * is open it ticks every SAFEROOM_TICK_MS:
 *
 *   1. a game without a box takes the lowest-pick_order free one (its wanted
 *      box first, if free) and is set up in the background: restart, wait for
 *      startup, exec the 'standard' cfg verified, then the Saferoom, log and
 *      placement lines. No map is loaded until an admin picks a campaign.
 *   2. a game whose last campaign completed swaps who survives first;
 *   3. a ready game gets one burst (`status` plus every Saferoom line again):
 *      who is on goes into saferoom_people, and nobody on for
 *      saferoom_empty_minutes frees the game;
 *   4. a night whose games have all ended, one of them by the empty timeout,
 *      closes itself;
 *   5. voice: the night's and each game's channels, and leftovers.
 *
 * Every tick and every admin action runs on one promise chain (`work`), so
 * none of them overlap. A setup runs beside it (a restart takes a while) and
 * re-checks its game between steps; ending a game waits for its setup first.
 *
 * Nothing in memory is needed to resume: after a site restart a game with a
 * box but no ready_at is set up again, a ready one carries on, and campaign
 * completions are counted against campaigns_played. What memory holds (the
 * last map seen, who was on, when rcon started failing) only feeds the view
 * and the lost-box clock, which starts again.
 *
 * A Saferoom game never preempts anything: with no free box it waits.
 */
import type { DB } from '../db.js';
import { getPlayer } from '../players.js';
import { claimableServers, getServer, type ServerRow } from '../serverPool.js';
import { campaignRegistry, firstMapOf } from '../campaignRegistry.js';
import { isMapName } from '../campaigns.js';
import { parseStatusMap } from '../practiceLeases.js';
import { parseStatusPlayers } from '../practicePlayers.js';
import { publishAdminEvent } from '../adminFeed.js';
import { settingNumber } from '../settings.js';
import { redactSecrets } from '../redact.js';
import { execVerified, waitForStartup, type BoxRcon } from '../serverSetup.js';
import { CFG_TRIES, CLEAR_LINES, GOODBYE_MS, MAP_SETTLE_MS, SETUP_SETTLE_MS, hideAllowIds, loadsOn } from '../bookings/runner.js';
import { abortLiveMatch } from '../bookings/games.js';
import * as store from './store.js';
import type { GameRow, NightRow, Side } from './store.js';
import { connectLink, logLines, placementLines, setupLines } from './lines.js';
import type { SaferoomVoice } from './voice.js';

export const SAFEROOM_TICK_MS = 10_000;
/** Setup tries per game before it is ended as lost. */
export const SAFEROOM_SETUP_TRIES = 2;
/** A ready game's box that answers no rcon this long is lost (ended, admins
 *  told). Long enough to ride out a map change or a hitch (a changelevel
 *  drops rcon for a few seconds), short enough that a dead box does not sit
 *  in the panel all night. */
export const LOST_AFTER_MS = 3 * 60_000;
/** The game config a Saferoom box runs: the PUG rules, so newcomers learn the real game. */
const GAME_CONFIG = 'standard';

const GOODBYE_SAY = 'say [Saferoom] This game is closing. Thanks for playing!';
const GOODBYE_KICK = 'sm_kick @humans "Saferoom Night is over for this server. Thanks for playing!"';

export type EndReason = 'staff' | 'empty' | 'night' | 'lost';

/** Minutes with no human on a ready game's box before it frees itself. */
export function emptyMinutes(db: DB): number {
  return settingNumber(db, 'saferoom_empty_minutes', 15, { min: 5, max: 60, integer: true });
}

export interface SaferoomDeps {
  db: DB;
  rcon: BoxRcon;
  /** Give the box back with a forced restart (server.ts passes `saferoom:
   *  true`, which the releaser needs on a Saferoom-held box); resolves once it
   *  is back (true) or reported offline (false). */
  release(serverId: number): Promise<boolean>;
  /** The quit-and-wait before setup, without a release (the game still holds the box). */
  restart(server: ServerRow): Promise<boolean>;
  /** A box this runner held is back in the pool and the game's hold is gone. */
  freed?: () => void;
  voice?: SaferoomVoice;
  /** The ip:port the site's log listener receives on (as for bookings). */
  logPublicAddress?: string;
  /** Stop listening for a match token (an aborted Saferoom match). */
  unregisterToken?: (t: string) => void;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export interface Person { steamid: string; name: string; here: boolean }

export type GameState = 'waiting' | 'setting_up' | 'lobby' | 'live' | 'between' | 'ended';

export interface SaferoomGameView {
  id: number;
  number: number;
  server: { id: number; name: string } | null;
  state: GameState;
  campaign: string | null;
  map: string | null;
  connect: string | null;
  matchId: number | null;
  /** Of each side, how many are on the box right now (last tick). */
  onTeams: { a: number; b: number };
  a: Person[];
  b: Person[];
  unassigned: Person[];
  voice: { a: string | null; b: string | null };
}

export interface SaferoomView {
  nightId: number;
  startedAt: string;
  password: string;
  games: SaferoomGameView[];
  meetup: string | null;
  voiceWarning: string | null;
}

type LoadResult = { ok: true } | { ok: false; error: string };

interface MatchRef { id: number; state: string; token: string | null; created_at: string }

export class SaferoomRunner {
  private readonly db: DB;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private work: Promise<unknown> = Promise.resolve();
  private timer: ReturnType<typeof setInterval> | null = null;
  /** Setups running, by game id. */
  private readonly setups = new Map<number, Promise<void>>();
  /** Games being ended: a running setup stops at its next step. */
  private readonly closing = new Set<number>();
  /** View only: the map and the steamids seen on each game's box last tick. */
  private readonly lastMap = new Map<number, string | null>();
  private readonly here = new Map<number, Set<string>>();
  /** When rcon to a ready game's box started failing (LOST_AFTER_MS). */
  private readonly silentSince = new Map<number, number>();

  constructor(private readonly deps: SaferoomDeps) {
    this.db = deps.db;
    this.sleep = deps.sleep ?? ((ms) => new Promise((r) => { const t = setTimeout(r, ms); t.unref?.(); }));
    this.now = deps.now ?? Date.now;
  }

  private date(): Date { return new Date(this.now()); }

  /** Run `fn` after everything queued before it. The returned promise
   *  carries fn's result or error; the chain itself never breaks. */
  private serial<T>(what: string, fn: () => Promise<T>): Promise<T> {
    const run = this.work.then(fn);
    this.work = run.catch((err: unknown) => { console.error(`[saferoom] ${what} failed:`, err); });
    return run;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => { this.tick().catch(() => { /* logged by serial */ }); }, SAFEROOM_TICK_MS);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Resolves once no tick, action or setup is running. For tests and shutdown. */
  async idle(): Promise<void> {
    for (;;) {
      const w = this.work;
      await w;
      await Promise.all([...this.setups.values()]);
      if (w === this.work && this.setups.size === 0) return;
    }
  }

  tick(): Promise<void> {
    return this.serial('tick', () => this.doTick());
  }

  startNight(by: string, games: number): NightRow {
    const night = store.startNight(this.db, by, games, this.date());
    void this.tick().catch(() => {});
    return night;
  }

  addGame(nightId: number, serverId?: number | null): GameRow {
    if (serverId != null && !getServer(this.db, serverId)) throw new Error('no_such_server');
    const game = store.addGame(this.db, nightId, serverId ?? null, this.date());
    void this.tick().catch(() => {});
    return game;
  }

  endGame(gameId: number, reason: EndReason): Promise<void> {
    return this.serial(`game ${gameId} end`, () => this.windDown(gameId, reason));
  }

  closeNight(reason: 'staff' | 'empty'): Promise<void> {
    return this.serial('night close', () => this.doCloseNight(reason));
  }

  loadCampaign(gameId: number, slug: string): Promise<LoadResult> {
    return this.serial(`game ${gameId} load`, () => this.doLoad(gameId, slug));
  }

  /** Put a person on a side (null: unassigned), with gameId also in that game,
   *  and push placement to the box(es) concerned at once. Throws 'no_night'
   *  or 'unknown_person'. */
  setSide(steamid: string, side: Side | null, gameId?: number): Promise<void> {
    return this.serial(`side ${steamid}`, async () => {
      const night = store.openNight(this.db);
      if (!night) throw new Error('no_night');
      const before = this.personGame(night.id, steamid);
      if (!store.setSide(this.db, night.id, steamid, side, gameId)) throw new Error('unknown_person');
      const after = this.personGame(night.id, steamid);
      for (const id of new Set([before, after])) {
        if (id === null) continue;
        const g = store.getGame(this.db, id);
        if (g && !g.ended_at && g.ready_at && !this.setups.has(g.id)) await this.pushPlacement(night, g);
      }
    });
  }

  // ---- the tick ----

  private async doTick(): Promise<void> {
    const night = store.openNight(this.db);
    if (night) {
      for (const g of store.openGames(this.db, night.id)) if (g.server_id === null) this.allocate(g);
      for (const g of store.openGames(this.db, night.id)) {
        // A teardown a site restart cut short: finish it.
        // A lost box is not answering: nothing is said to it.
        if (g.ending_at !== null) {
          const reason = (g.end_reason ?? 'staff') as EndReason;
          if (!this.closing.has(g.id)) await this.windDown(g.id, reason, reason === 'lost');
          continue;
        }
        if (g.server_id === null) continue;
        if (g.ready_at === null) { if (!this.setups.has(g.id)) this.startSetup(g.id); continue; }
        this.countCampaigns(g);
        await this.watch(night, store.getGame(this.db, g.id)!);
      }
      const ended = store.openGames(this.db, night.id).length === 0
        && this.db.prepare("SELECT 1 FROM saferoom_games WHERE night_id = ? AND end_reason = 'empty'").get(night.id);
      if (ended) await this.doCloseNight('empty');
    }
    await this.voiceSteps();
  }

  private async voiceSteps(): Promise<void> {
    const voice = this.deps.voice;
    if (!voice) return;
    try {
      const night = store.openNight(this.db);
      if (night) {
        await voice.ensureNight(night.id);
        for (const g of store.openGames(this.db, night.id)) await voice.ensureGame(g.id);
      }
      await voice.retryLeftovers();
    } catch (err) {
      console.error('[saferoom] voice failed:', err);
    }
  }

  /** The wanted box first if it is free, else the first free box in pick
   *  order. holdBox is guarded in SQL, so a box taken in between is skipped. */
  private allocate(g: GameRow): void {
    const free = claimableServers(this.db);
    const order = [
      ...free.filter((s) => s.id === g.wanted_server_id),
      ...free.filter((s) => s.id !== g.wanted_server_id),
    ];
    for (const s of order) {
      if (store.holdBox(this.db, g.id, s.id)) {
        console.log(`[saferoom] game ${g.id} holds ${s.name}`);
        return;
      }
    }
  }

  /** Completed matches beyond campaigns_played:
   *  each swaps who survives first next time. Counted, not remembered, so a
   *  restart neither misses nor repeats one. */
  private countCampaigns(g: GameRow): void {
    const { n } = this.db.prepare(
      "SELECT COUNT(*) AS n FROM matches WHERE saferoom_game_id = ? AND state = 'completed'",
    ).get(g.id) as { n: number };
    for (let i = g.campaigns_played; i < n; i++) store.noteCampaignDone(this.db, g.id);
  }

  private async watch(night: NightRow, g: GameRow): Promise<void> {
    const server = getServer(this.db, g.server_id!);
    if (!server) return;
    let st: string;
    try {
      [st = ''] = await this.deps.rcon(server, ['status', ...setupLines(night, g), ...placementLines(store.roster(this.db, g.id), g.first_side)]);
      this.silentSince.delete(g.id);
    } catch (err) {
      const since = this.silentSince.get(g.id) ?? this.now();
      this.silentSince.set(g.id, since);
      console.warn(`[saferoom] game ${g.id}: ${server.name} did not answer: ${this.why(err, server, night)}`);
      if (this.now() - since >= LOST_AFTER_MS) {
        publishAdminEvent({
          kind: 'problem',
          text: `Saferoom game ${g.number} lost its server: ${server.name} stopped answering for ${Math.round(LOST_AFTER_MS / 60_000)} minutes. `
            + 'The game is ended; add another game to carry on.',
        });
        await this.windDown(g.id, 'lost', true);
      }
      return;
    }
    const players = parseStatusPlayers(st);
    this.lastMap.set(g.id, parseStatusMap(st));
    const known = players.filter((p) => p.steamid64 !== null).map((p) => ({ steamid: p.steamid64!, name: p.name }));
    this.here.set(g.id, new Set(known.map((p) => p.steamid)));
    store.seePeople(this.db, g.id, known, this.date());
    if (players.length > 0) {
      if (g.empty_since !== null) store.setEmptySince(this.db, g.id, null);
      return;
    }
    if (g.empty_since === null) { store.setEmptySince(this.db, g.id, this.date()); return; }
    if (this.now() - Date.parse(g.empty_since) >= emptyMinutes(this.db) * 60_000) {
      console.log(`[saferoom] game ${g.id}: nobody on ${server.name} for ${emptyMinutes(this.db)} minutes; freeing it`);
      await this.windDown(g.id, 'empty');
    }
  }

  // ---- setup ----

  private stillSettingUp(gameId: number): GameRow | null {
    const g = store.getGame(this.db, gameId);
    return g && !g.ended_at && g.server_id !== null && g.ready_at === null && !this.closing.has(gameId) ? g : null;
  }

  private startSetup(gameId: number): void {
    const p = this.runSetup(gameId)
      .catch((err: unknown) => { console.error(`[saferoom] game ${gameId}: setup crashed:`, err); })
      .finally(() => { this.setups.delete(gameId); });
    this.setups.set(gameId, p);
  }

  private async runSetup(gameId: number): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      const g = this.stillSettingUp(gameId);
      if (!g) return;
      const server = getServer(this.db, g.server_id!);
      if (!server) return;
      try {
        await this.setupOnce(gameId, server);
        return;
      } catch (err) {
        const why = this.why(err, server, this.nightOf(g));
        console.warn(`[saferoom] game ${gameId}: setup try ${attempt} on ${server.name} failed: ${why}`);
        if (!this.stillSettingUp(gameId)) return;
        if (attempt < SAFEROOM_SETUP_TRIES) continue;
        publishAdminEvent({
          kind: 'problem',
          text: `Saferoom game ${g.number} could not be set up on ${server.name} (${why}). The game is ended and the box is going back to the pool; add another game to carry on.`,
        });
        // Marked ending now, synchronously: a tick already queued ahead of the
        // end below then takes the teardown branch rather than start a third
        // setup (a third restart). Queued, not awaited: ending a game waits
        // for this setup to finish.
        this.closing.add(gameId);
        store.markEnding(this.db, gameId, this.date(), 'lost');
        void this.endGame(gameId, 'lost').catch(() => {});
        return;
      }
    }
  }

  private async setupOnce(gameId: number, server: ServerRow): Promise<void> {
    if (!(await this.deps.restart(server))) throw new Error('the box did not come back from its restart');
    if (!this.stillSettingUp(gameId)) return;
    await waitForStartup(this.deps.rcon, server, this.sleep);
    if (!this.stillSettingUp(gameId)) return;
    const row = this.db.prepare('SELECT cfg FROM game_configs WHERE key = ?').get(GAME_CONFIG) as { cfg: string } | undefined;
    if (!row) throw new Error(`game config ${GAME_CONFIG} is missing`);
    await execVerified(this.deps.rcon, server, row.cfg, this.sleep, CFG_TRIES, SETUP_SETTLE_MS);
    const g = this.stillSettingUp(gameId);
    if (!g) return;
    const night = this.nightOf(g);
    await this.deps.rcon(server, [
      ...setupLines(night, g), ...logLines(server, this.deps.logPublicAddress), ...placementLines(store.roster(this.db, g.id), g.first_side),
    ]);
    // pug-match 0.3.57 has Saferoom mode; an older one would show booking wording and allow ready-up below 4v4.
    const [mode] = await this.deps.rcon(server, ['sm_pug_book_mode']);
    if (!/"sm_pug_book_mode"\s*=\s*"saferoom"/.test(mode ?? '')) throw new Error('pug-match on this box has no Saferoom mode (needs 0.3.57)');
    if (!this.stillSettingUp(gameId)) return;
    store.markReady(this.db, gameId, this.date());
    console.log(`[saferoom] game ${gameId} ready on ${server.name}`);
  }

  // ---- admin actions ----

  private async doLoad(gameId: number, slug: string): Promise<LoadResult> {
    const g = store.getGame(this.db, gameId);
    if (!g || g.ended_at) return { ok: false, error: 'no_game' };
    if (g.server_id === null || g.ready_at === null) return { ok: false, error: 'not_ready' };
    if (this.matchesOf(gameId).some((m) => m.state === 'live')) return { ok: false, error: 'live' };
    const server = getServer(this.db, g.server_id);
    if (!server) return { ok: false, error: 'not_ready' };
    const entry = campaignRegistry(this.db).get(slug);
    if (!entry || entry.practiceOnly) return { ok: false, error: 'unknown_campaign' };
    if (!loadsOn(this.db, entry, server)) return { ok: false, error: 'not_on_server' };
    const firstMap = firstMapOf(this.db, slug);
    if (!isMapName(firstMap)) return { ok: false, error: 'bad_map' };
    const night = this.nightOf(g);
    try {
      await this.deps.rcon(server, [...setupLines(night, g), ...placementLines(store.roster(this.db, g.id), g.first_side)]);
    } catch (err) {
      console.warn(`[saferoom] game ${gameId}: placement before ${slug} failed: ${this.why(err, server, night)}`);
      return { ok: false, error: 'no_answer' };
    }
    try {
      await this.deps.rcon(server, [`changelevel ${firstMap}`]);
    } catch {
      // A changelevel can drop the connection it came in on; the map check decides.
    }
    await this.sleep(MAP_SETTLE_MS);
    let map: string | null;
    try {
      const [st] = await this.deps.rcon(server, ['status']);
      map = parseStatusMap(st ?? '');
    } catch {
      return { ok: false, error: 'no_answer' };
    }
    this.lastMap.set(gameId, map);
    if (map !== firstMap) return { ok: false, error: 'did_not_load' };
    store.setCampaign(this.db, gameId, slug, this.date());
    return { ok: true };
  }

  /** Free one game: a live match aborted first (left live, the orphan reaper
   *  would later act on a box that may by then run a PUG), the plugin told,
   *  goodbye and kick, voice closed, the Saferoom cvars cleared, the box
   *  released with a restart, then the game ends. `silent`: the box is not
   *  answering, so nothing is said to it. */
  private async windDown(gameId: number, reason: EndReason, silent = false): Promise<void> {
    const g = store.getGame(this.db, gameId);
    if (!g || g.ended_at) return;
    this.closing.add(gameId);
    // First of all: a go-live from here on is not adopted as this game's match.
    store.markEnding(this.db, gameId, this.date(), reason);
    try {
      const setup = this.setups.get(gameId);
      if (setup) await setup;
      const tokens: string[] = [];
      for (const m of this.matchesOf(gameId).filter((x) => x.state === 'live')) {
        const token = abortLiveMatch(this.db, m.id, this.date(), reason === 'lost' ? 'server_lost' : 'saferoom_ended');
        if (token === null) continue;
        tokens.push(token);
        try {
          this.deps.unregisterToken?.(token);
        } catch (err) {
          console.error(`[saferoom] game ${gameId}: unregistering match ${m.id}'s token failed:`, err);
        }
      }
      const server = g.server_id !== null ? getServer(this.db, g.server_id) ?? null : null;
      if (server && !silent) {
        for (const token of tokens) await this.bestEffort(gameId, server, 'sm_pug_abort', [`sm_pug_abort ${token}`], [token]);
        await this.bestEffort(gameId, server, 'goodbye', [GOODBYE_SAY]);
        await this.sleep(GOODBYE_MS);
        await this.bestEffort(gameId, server, 'kick', [GOODBYE_KICK]);
      }
      try {
        await this.deps.voice?.closeGame(gameId);
      } catch (err) {
        console.error(`[saferoom] game ${gameId}: voice close failed:`, err);
      }
      if (server && !silent) await this.bestEffort(gameId, server, 'clearing the Saferoom cvars', [...CLEAR_LINES]);
      if (g.server_id !== null) {
        try {
          await this.deps.release(g.server_id);
        } catch (err) {
          console.error(`[saferoom] game ${gameId}: releasing server ${g.server_id} failed:`, err);
        }
      }
      store.endGame(this.db, gameId, reason, this.date());
      console.log(`[saferoom] game ${gameId} ended (${reason})`);
      if (g.server_id !== null) {
        try {
          this.deps.freed?.();
        } catch (err) {
          console.error(`[saferoom] game ${gameId}: the freed hook failed:`, err);
        }
      }
    } finally {
      this.closing.delete(gameId);
      this.lastMap.delete(gameId);
      this.here.delete(gameId);
      this.silentSince.delete(gameId);
    }
  }

  private async doCloseNight(reason: 'staff' | 'empty'): Promise<void> {
    const night = store.openNight(this.db);
    if (!night) return;
    for (const g of store.openGames(this.db, night.id)) await this.windDown(g.id, 'night');
    try {
      await this.deps.voice?.closeNight(night.id);
    } catch (err) {
      console.error(`[saferoom] night ${night.id}: voice close failed:`, err);
    }
    store.closeNight(this.db, night.id, reason, this.date());
    console.log(`[saferoom] night ${night.id} closed (${reason})`);
  }

  // ---- helpers ----

  private async pushPlacement(night: NightRow, g: GameRow): Promise<void> {
    const server = g.server_id !== null ? getServer(this.db, g.server_id) : undefined;
    if (!server) return;
    await this.bestEffort(g.id, server, 'placement', placementLines(store.roster(this.db, g.id), g.first_side), [night.password]);
  }

  private async bestEffort(gameId: number, server: ServerRow, what: string, cmds: string[], secrets: (string | null)[] = []): Promise<void> {
    try {
      await this.deps.rcon(server, cmds);
    } catch (err) {
      console.warn(`[saferoom] game ${gameId}: ${what} on ${server.name} failed:`,
        hideAllowIds(redactSecrets(err instanceof Error ? err.message : String(err), [server.log_secret, ...secrets])));
    }
  }

  /** An rcon error, safe to log: it can name a line carrying the log secret,
   *  the night password or steamids. */
  private why(err: unknown, server: ServerRow, night: NightRow | null): string {
    return hideAllowIds(redactSecrets(err instanceof Error ? err.message : String(err), [server.log_secret, night?.password ?? null]));
  }

  private nightOf(g: GameRow): NightRow {
    return this.db.prepare('SELECT * FROM saferoom_nights WHERE id = ?').get(g.night_id) as NightRow;
  }

  private personGame(nightId: number, steamid: string): number | null {
    return (this.db.prepare('SELECT game_id FROM saferoom_people WHERE night_id = ? AND steamid = ?')
      .get(nightId, steamid) as { game_id: number } | undefined)?.game_id ?? null;
  }

  private matchesOf(gameId: number): MatchRef[] {
    return this.db.prepare('SELECT id, state, token, created_at FROM matches WHERE saferoom_game_id = ? ORDER BY id')
      .all(gameId) as MatchRef[];
  }

  // ---- the panel ----

  view(): SaferoomView | null {
    const night = store.openNight(this.db);
    if (!night) return null;
    const games = this.db.prepare('SELECT * FROM saferoom_games WHERE night_id = ? ORDER BY number').all(night.id) as GameRow[];
    let voiceWarning: string | null = null;
    if (!this.deps.voice) voiceWarning = 'Discord voice is off (no bot configured); the night runs without channels.';
    else if (!night.voice_category_id && this.now() - Date.parse(night.started_at) > 60_000) {
      voiceWarning = 'The Discord channels could not be made (see the site log); the night runs without them.';
    }
    return {
      nightId: night.id, startedAt: night.started_at, password: night.password,
      games: games.map((g) => this.gameView(night, g)),
      meetup: night.voice_meetup_id, voiceWarning,
    };
  }

  private gameView(night: NightRow, g: GameRow): SaferoomGameView {
    const server = g.server_id !== null ? getServer(this.db, g.server_id) ?? null : null;
    const matches = this.matchesOf(g.id);
    const last = matches.at(-1) ?? null;
    const here = this.here.get(g.id) ?? new Set<string>();
    const rows = g.ended_at ? [] : this.db.prepare('SELECT steamid, name, side FROM saferoom_people WHERE game_id = ? ORDER BY rowid')
      .all(g.id) as { steamid: string; name: string | null; side: Side | null }[];
    const person = (r: { steamid: string; name: string | null }): Person => ({
      steamid: r.steamid, name: r.name ?? getPlayer(this.db, r.steamid)?.name ?? r.steamid, here: here.has(r.steamid),
    });
    const a = rows.filter((r) => r.side === 'a').map(person);
    const b = rows.filter((r) => r.side === 'b').map(person);
    let state: GameState;
    if (g.ended_at) state = 'ended';
    else if (g.server_id === null) state = 'waiting';
    else if (g.ready_at === null) state = 'setting_up';
    else if (last?.state === 'live') state = 'live';
    else if (last?.state === 'completed' && (g.map_requested_at === null || last.created_at >= sqlTime(g.map_requested_at))) state = 'between';
    else state = 'lobby';
    return {
      id: g.id, number: g.number,
      server: server ? { id: server.id, name: server.name } : null,
      state, campaign: g.campaign,
      map: this.lastMap.get(g.id) ?? null,
      connect: server && !g.ended_at ? connectLink(server, night.password) : null,
      matchId: last?.id ?? null,
      onTeams: { a: a.filter((p) => p.here).length, b: b.filter((p) => p.here).length },
      a, b, unassigned: rows.filter((r) => r.side === null).map(person),
      voice: { a: g.voice_a_id, b: g.voice_b_id },
    };
  }
}

/** An ISO time in matches.created_at's `YYYY-MM-DD HH:MM:SS` form, so the two compare as strings. */
function sqlTime(iso: string): string {
  return iso.replace('T', ' ').slice(0, 19);
}
