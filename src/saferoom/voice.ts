/**
 * Saferoom Nights voice (design: "Discord" in
 * docs/superpowers/specs/2026-12-07-saferoom-nights-design.md). One night is
 * one OPEN Discord category, `Saferoom Night`, with a `Meetup` voice channel;
 * each game adds `Game <n> · A` and `Game <n> · B`. Open: everyone in the
 * guild can see and join; only the bot has an overwrite (to manage and move).
 *
 * Nothing here throws: voice is a convenience on top of the night, so a bot
 * that is down, lacks permissions or is an older transport without the open
 * channel calls leaves the night running without voice (logged).
 *
 * Ids are written to the row the moment each channel exists, and cleared only
 * when its delete succeeds. That makes the rows themselves the leftover list:
 * retryLeftovers deletes whatever ids an ENDED game or night still holds, so
 * no extra table is needed and a restart loses nothing.
 *
 * Every public call runs on one serial queue, so two callers (the runner's
 * tick and an admin route, say) can never both create the same channel.
 */
import type { DB } from '../db.js';
import { getSetting } from '../settings.js';
import { staffRoleIdsOf } from '../settingsSchema.js';
import type { VoiceOps } from '../discord/transport.js';
import { getGame, type GameRow, type NightRow } from './store.js';

const CATEGORY_NAME = 'Saferoom Night';
const MEETUP_NAME = 'Meetup';
const gameChannelName = (n: number, side: 'A' | 'B') => `Game ${n} · ${side}`;

type GameCol = 'voice_a_id' | 'voice_b_id';
type NightCol = 'voice_category_id' | 'voice_meetup_id';

export class SaferoomVoice {
  private queue: Promise<void> = Promise.resolve();

  constructor(private readonly deps: { db: DB; voice: () => VoiceOps | null }) {}

  /** Run `fn` after everything queued before it; log, never reject. */
  private serial(what: string, fn: () => Promise<void>): Promise<void> {
    const run = this.queue.then(fn).catch((err: unknown) => {
      console.error(`[saferoom] voice: ${what} failed:`, err);
    });
    this.queue = run;
    return run;
  }

  private night(id: number): NightRow | null {
    return (this.deps.db.prepare('SELECT * FROM saferoom_nights WHERE id = ?').get(id) as NightRow | undefined) ?? null;
  }

  /** Who may see and join the night's channels (setting
   *  saferoom_voice_role_ids); empty leaves them open to everyone. */
  private viewRoles(): string[] {
    return staffRoleIdsOf(getSetting(this.deps.db, 'saferoom_voice_role_ids'));
  }

  private setNight(id: number, col: NightCol, value: string | null): void {
    this.deps.db.prepare(`UPDATE saferoom_nights SET ${col} = ? WHERE id = ?`).run(value, id);
  }

  private setGame(id: number, col: GameCol, value: string | null): void {
    this.deps.db.prepare(`UPDATE saferoom_games SET ${col} = ? WHERE id = ?`).run(value, id);
  }

  /** Whether there is a voice transport that can make the open channels now
   *  (a bot connected, on a transport new enough). The panel says voice is
   *  off rather than that the channels failed when it is not. */
  available(): boolean {
    const voice = this.deps.voice();
    return !!voice?.createOpenCategory && !!voice.createOpenVoice;
  }

  /** The night's category and Meetup, made once while the night is open. */
  ensureNight(nightId: number): Promise<void> {
    return this.serial(`night ${nightId} ensure`, async () => { await this.doEnsureNight(nightId); });
  }

  /** The game's A and B channels (and the night's category first, if it has
   *  none yet), made once while the game is open. */
  ensureGame(gameId: number): Promise<void> {
    return this.serial(`game ${gameId} ensure`, () => this.doEnsureGame(gameId));
  }

  /** Everyone in A and B goes to Meetup (when it exists), then both are
   *  deleted. A failed delete keeps its id for retryLeftovers. */
  closeGame(gameId: number): Promise<void> {
    return this.serial(`game ${gameId} close`, () => this.doCloseGame(gameId));
  }

  /** Everyone in any of the night's channels goes to the lobby channel
   *  (setting discord_lobby_channel_id, when set), then every game channel,
   *  Meetup and last the category are deleted. The category is kept while a
   *  child would not delete, so the child is not left loose at the top of the
   *  channel list; retryLeftovers finishes the job. */
  closeNight(nightId: number): Promise<void> {
    return this.serial(`night ${nightId} close`, () => this.doCloseNight(nightId));
  }

  /** Delete whatever channels ended games and ended nights still hold ids
   *  for (a delete that failed earlier, or a close that ran with no bot). */
  retryLeftovers(): Promise<void> {
    return this.serial('leftovers', async () => {
      const { db } = this.deps;
      const games = db.prepare(
        `SELECT g.id FROM saferoom_games g JOIN saferoom_nights n ON n.id = g.night_id
         WHERE g.ended_at IS NOT NULL AND n.ended_at IS NULL
           AND (g.voice_a_id IS NOT NULL OR g.voice_b_id IS NOT NULL)`,
      ).all() as { id: number }[];
      for (const g of games) await this.doCloseGame(g.id);
      const nights = db.prepare(
        `SELECT DISTINCT n.id FROM saferoom_nights n LEFT JOIN saferoom_games g ON g.night_id = n.id
         WHERE n.ended_at IS NOT NULL
           AND (n.voice_category_id IS NOT NULL OR n.voice_meetup_id IS NOT NULL
                OR g.voice_a_id IS NOT NULL OR g.voice_b_id IS NOT NULL)`,
      ).all() as { id: number }[];
      for (const n of nights) await this.doCloseNight(n.id);
    });
  }

  /** The category id once it exists (made now if needed), else null. */
  private async doEnsureNight(nightId: number): Promise<string | null> {
    const night = this.night(nightId);
    if (!night || night.ended_at) return null;
    if (night.voice_category_id) return night.voice_category_id;
    const voice = this.deps.voice();
    if (!voice?.createOpenCategory) return null;
    try {
      const made = await voice.createOpenCategory(CATEGORY_NAME, MEETUP_NAME, this.viewRoles());
      this.setNight(nightId, 'voice_category_id', made.categoryId);
      this.setNight(nightId, 'voice_meetup_id', made.channelId);
      return made.categoryId;
    } catch (err) {
      console.error(`[saferoom] night ${nightId}: creating the voice category failed:`, err);
      return null;
    }
  }

  private async doEnsureGame(gameId: number): Promise<void> {
    const game = getGame(this.deps.db, gameId);
    if (!game || game.ended_at) return;
    const voice = this.deps.voice();
    if (!voice?.createOpenVoice) return;
    const categoryId = await this.doEnsureNight(game.night_id);
    if (!categoryId) return;
    for (const [col, side] of [['voice_a_id', 'A'], ['voice_b_id', 'B']] as const) {
      if (game[col]) continue;
      try {
        this.setGame(gameId, col, await voice.createOpenVoice(categoryId, gameChannelName(game.number, side), this.viewRoles()));
      } catch (err) {
        console.error(`[saferoom] game ${gameId}: creating voice ${side} failed:`, err);
        return;
      }
    }
  }

  /** Move everyone in `from` to `to`; best effort per person. */
  private async moveAll(voice: VoiceOps, from: string, to: string): Promise<void> {
    const ids = await voice.channelMemberIds(from).catch((err: unknown) => {
      console.error(`[saferoom] voice: reading who is in ${from} failed:`, err);
      return null;
    });
    for (const userId of ids ?? []) {
      await voice.move(userId, to).catch((err: unknown) => {
        console.error(`[saferoom] voice: moving ${userId} to ${to} failed:`, err);
      });
    }
  }

  /** Delete one channel; true when it is gone (deleteChannel counts an
   *  already-missing channel as deleted). */
  private async remove(voice: VoiceOps, channelId: string): Promise<boolean> {
    try {
      await voice.deleteChannel(channelId);
      return true;
    } catch (err) {
      console.error(`[saferoom] voice: deleting ${channelId} failed:`, err);
      return false;
    }
  }

  /** Delete the game's channels after moving their people to `to` (when
   *  given); clears each id that went. True when none are left. */
  private async clearGame(voice: VoiceOps, game: GameRow, to: string | null): Promise<boolean> {
    const cols = (['voice_a_id', 'voice_b_id'] as const).filter((c) => game[c]);
    if (to) for (const c of cols) await this.moveAll(voice, game[c]!, to);
    let all = true;
    for (const c of cols) {
      if (await this.remove(voice, game[c]!)) this.setGame(game.id, c, null);
      else all = false;
    }
    return all;
  }

  private async doCloseGame(gameId: number): Promise<void> {
    const game = getGame(this.deps.db, gameId);
    if (!game || (!game.voice_a_id && !game.voice_b_id)) return;
    const voice = this.deps.voice();
    if (!voice) return;
    const meetup = this.night(game.night_id)?.voice_meetup_id ?? null;
    await this.clearGame(voice, game, meetup);
  }

  private async doCloseNight(nightId: number): Promise<void> {
    const night = this.night(nightId);
    if (!night) return;
    const voice = this.deps.voice();
    if (!voice) return;
    const lobby = getSetting(this.deps.db, 'discord_lobby_channel_id') || null;
    const games = this.deps.db.prepare(
      'SELECT * FROM saferoom_games WHERE night_id = ? AND (voice_a_id IS NOT NULL OR voice_b_id IS NOT NULL) ORDER BY number',
    ).all(nightId) as GameRow[];
    let childrenGone = true;
    for (const g of games) if (!(await this.clearGame(voice, g, lobby))) childrenGone = false;
    if (night.voice_meetup_id) {
      if (lobby) await this.moveAll(voice, night.voice_meetup_id, lobby);
      if (await this.remove(voice, night.voice_meetup_id)) this.setNight(nightId, 'voice_meetup_id', null);
      else childrenGone = false;
    }
    if (childrenGone && night.voice_category_id && await this.remove(voice, night.voice_category_id)) {
      this.setNight(nightId, 'voice_category_id', null);
    }
  }
}
