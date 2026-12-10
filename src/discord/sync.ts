import { plannedScoringRule } from '../healthRunMode.js';
import { lobbyRule } from '../healthRunPicks.js';
import type { DB } from '../db.js';
import { seasonOneLive } from '../seasonThemes.js';
import type { Matchmaker } from '../matchmaker.js';
import type { Hub } from '../ws.js';
import { QUEUE_SIZE } from '../queue.js';
import { campaignDisplayName, campaignVoteName } from '../campaignRegistry.js';
import { matchSrChange, playerSeasonState, seasonRules, srUnder } from '../seasonRules.js';
import { spectateFor } from '../spectate.js';
import { currentSeasonId } from '../players.js';
import {
  getMessage, messagesInState, rekeyMessage, saveMessage, setMessageState,
} from './messageStore.js';
import {
  renderCancelled, renderLobby, renderLobbyFailed, renderMatch, renderMatchAborted, renderPanel, renderQueueAlert,
  renderQueueAlertClosed, renderResult, type MatchCardState, type MatchView, type PlayerView, type ResultPlayer,
} from './presenter.js';
import { getSetting } from '../settings.js';
import {
  DISCORD_ID, alertKind, decideAlert, expiredClosedAlerts, lastAlertAt, openAlerts, queueAlertConfig, queueAlertRoleId, type AlertClose,
} from './queueAlert.js';
import { queueModeOfKind, unrankedQueueEnabled, type QueueMode } from '../queueMode.js';
import { sideGamesEnabled, type SidePublicView } from '../sideGames.js';
import { ABORT_REASON, abortParties, anyRequeued, type AbortCause } from '../matchAborts.js';

/** How long the "PUG #N was aborted" line stays in #queue-here. Long enough
 *  for the people watching the queue to read it, short enough that aborts do
 *  not pile up between the panel and the people queueing, which is what moved
 *  aborted cards out of the channel in the first place (owner, 2026-09-20).
 *  Was 15; the owner cut it to 5 on 2026-09-30. */
const ABORT_LINE_TTL_MIN = 5;

import type { BotTransport, MessagePayload } from './transport.js';
import { matchWinLine } from '../winProb.js';
import { formOption } from '../winForm.js';
import { winLiveOption } from '../winLive/liveState.js';

/** Team voice channels, plugged in by voice.ts. Kept as a narrow hook so this
 *  file does not depend on how channels are made. */
export interface VoiceHook {
  /** Create channels for a match that has teams, if not already done. */
  ensure(matchId: number): Promise<void>;
  /** Channel ids for a match's card, or null. */
  channelsFor(matchId: number): { teamAId: string; teamBId: string } | null;
  /** Delete channels of finished matches when due. */
  sweep(): Promise<void>;
}

export interface DiscordSyncDeps {
  db: DB;
  matchmaker: Matchmaker;
  hub: Hub;
  transport: BotTransport;
  publicUrl: string;
  channelId: string;
  voice?: VoiceHook;
  /** A side game currently running, or null. Absent in tests that do not
   *  exercise side games. */
  sideGame?: () => SidePublicView | null;
  now?: () => number;
  /** Which queue this instance keeps in step: its lobbies, its matches (the
   *  cards in its own channel), its alert and its panel. Absent is ranked.
   *  The Unranked queue runs a second instance in its own channel. */
  mode?: QueueMode;
  /** Ranked only: the channel the running Unranked sync posts in, or
   *  null/absent when none runs. Its cards are the Unranked sync's, so the
   *  ranked sync leaves every row there alone and takes the rest (a lobby
   *  channel change must not orphan a ranked card); the ranked card's
   *  Unranked line links to it. */
  unrankedChannelId?: string | null;
  /** Off in tests that drive pass() by hand. */
  autoSchedule?: boolean;
  debounceMs?: number;
  intervalMs?: number;
}

/**
 * The Unranked queue's channel, or why there is none: the setting must be a
 * Discord channel id, and not the ranked queue channel (everything Unranked
 * posts in its own channel, never in the ranked one). The one reading that
 * starting the Unranked sync and the ranked card's Unranked line share.
 */
export function unrankedChannel(db: DB, lobbyChannelId: string): { id: string } | { why: string } {
  const id = (getSetting(db, 'discord_unranked_channel_id') ?? '').trim();
  if (!id) return { why: 'discord_unranked_channel_id is not set' };
  if (!DISCORD_ID.test(id)) return { why: `discord_unranked_channel_id (${id}) is not a Discord channel id` };
  if (id === lobbyChannelId) return { why: 'discord_unranked_channel_id is the ranked queue channel; Unranked needs a channel of its own' };
  return { id };
}

interface MatchRow {
  id: number;
  state: string;
  abort_cause: AbortCause | null;
  campaign: string;
  server_id: number | null;
  kind: string;
  booking_id: number | null;
  winner: 'a' | 'b' | 'draw' | null;
  forfeit_team: 'a' | 'b' | null;
  team_a_score: number;
  team_b_score: number;
}

/**
 * Keeps the bot's messages in #queue-here in step with the site.
 *
 * Driven by the same hub broadcast the browsers get (debounced), plus a slow
 * interval as a backstop for state changes that do not broadcast (the reapers).
 * Each pass re-renders everything and edits only messages whose payload changed.
 *
 * The queue panel is kept as the channel's last message: whenever a pass posts
 * anything new, the panel is deleted and posted again below it.
 *
 * One instance per queue (deps.mode). Each renders only its own queue's
 * lobbies, the match cards in its own channel, its own alert and its own
 * panel, so a ranked pop never shows in the Unranked channel or the reverse.
 */
export class DiscordSync {
  private hashes = new Map<string, string>();
  private unsubscribe: (() => void) | null = null;
  private debounce: NodeJS.Timeout | null = null;
  private interval: NodeJS.Timeout | null = null;
  private running: Promise<void> | null = null;
  private dirty = false;
  /** Matches born from a lobby whose card was never posted (the whole lobby
   *  ran between two passes). The next pass posts their card. */
  private needCard = new Set<number>();
  /** A lobby became a match since the last pass, which is what closes the
   *  open queue alert as "match started". A failed ready check is not one:
   *  its players are put back in the queue and the alert carries on. */
  private poppedSinceLastPass = false;
  /** The count the open queue alert shows, by message id, so an unchanged
   *  queue does not re-edit it every pass. Unknown after a restart, which
   *  costs one harmless edit. */
  private alertShows = new Map<string, number>();

  constructor(private deps: DiscordSyncDeps) {}

  private get mode(): QueueMode {
    return this.deps.mode ?? 'ranked';
  }

  private get unranked(): boolean {
    return this.mode === 'unranked';
  }

  /** The panel's discord_messages ref: 'queue' for ranked, as it always was. */
  private get panelRef(): string {
    return this.unranked ? 'unranked' : 'queue';
  }

  /** A listener event is this instance's: an event without a mode (an older
   *  test double) is ranked. */
  private mine(mode: QueueMode | undefined): boolean {
    return (mode ?? 'ranked') === this.mode;
  }

  /** Whether a stored message is this instance's: the Unranked sync owns
   *  what is in its channel; ranked owns everything else, wherever its lobby
   *  channel was when the card went up. */
  private owns(channelId: string): boolean {
    return this.unranked ? channelId === this.deps.channelId : channelId !== this.deps.unrankedChannelId;
  }

  /** This instance's open messages of a kind (see owns). */
  private ownOpen(kind: string): ReturnType<typeof messagesInState> {
    return messagesInState(this.deps.db, kind, 'open').filter((m) => this.owns(m.channel_id));
  }

  async start(): Promise<void> {
    const { db } = this.deps;
    // A lobby card whose lobby was not restored belongs to a process that is
    // gone. Restored lobbies (Matchmaker.restore) keep their card.
    const restored = new Set(this.deps.matchmaker.lobbies(this.mode).map((l) => l.id));
    for (const m of this.ownOpen('match')) {
      if (!m.ref.startsWith('lob_') || restored.has(m.ref)) continue;
      await this.closeLobbyCard(m, renderCancelled(), 'cancelled');
    }

    this.deps.matchmaker.on({
      // Synchronous, so by the time any pass runs the card is already keyed by
      // the match it became.
      lobbyCompleted: (lobbyId, matchId, mode) => {
        if (!this.mine(mode)) return;
        this.poppedSinceLastPass = true;
        if (getMessage(db, 'match', lobbyId)) rekeyMessage(db, 'match', lobbyId, String(matchId));
        else this.needCard.add(matchId);
      },
    });

    if (this.deps.autoSchedule !== false) {
      this.unsubscribe = this.deps.hub.subscribe(() => this.schedule());
      this.deps.matchmaker.on({
        lobbyStarted: (_id, _players, mode) => { if (this.mine(mode)) this.schedule(); },
        lobbyFailed: (_id, _ready, _notReady, mode) => { if (this.mine(mode)) this.schedule(); },
      });
      this.interval = setInterval(() => this.schedule(), this.deps.intervalMs ?? 15_000);
    }
    await this.pass();
  }

  stop(): void {
    this.unsubscribe?.();
    if (this.debounce) clearTimeout(this.debounce);
    if (this.interval) clearInterval(this.interval);
  }

  schedule(): void {
    if (this.debounce) return;
    this.debounce = setTimeout(() => {
      this.debounce = null;
      void this.pass();
    }, this.deps.debounceMs ?? 1000);
  }

  /** One full render. Serialised: a pass requested while one runs is folded
   *  into a single follow-up pass. */
  async pass(): Promise<void> {
    if (this.running) {
      this.dirty = true;
      return this.running;
    }
    this.running = (async () => {
      do {
        this.dirty = false;
        try {
          await this.passOnce();
        } catch (err) {
          console.error('[discord] sync pass failed:', err);
        }
      } while (this.dirty);
    })();
    try {
      await this.running;
    } finally {
      this.running = null;
    }
  }

  private async passOnce(): Promise<void> {
    const { db, matchmaker: mm } = this.deps;
    if (this.unranked && !unrankedQueueEnabled(db)) {
      // Off: the queue card and the alert go, but a pop or a match already
      // under way keeps its cards to the end. With nothing running this
      // posts nothing.
      await this.switchedOff();
      await this.games();
      return;
    }
    const posted = await this.games();

    // 4. The queue-filling alert, before the panel so the panel still ends up
    //    last in the channel.
    const q = mm.publicQueue(this.mode);
    // Each queued pair's number, by its order in the queue.
    const pairNo = new Map(q.duos.flatMap((pair, i) => pair.map((id) => [id, i + 1] as const)));
    const alerted = await this.maybeAlert(q.count);

    // 5. The panel, kept last in the channel.
    const panel = renderPanel({
      publicUrl: this.deps.publicUrl,
      size: QUEUE_SIZE,
      players: q.players.map((p) => ({ ...this.player(p.steamid), duo: pairNo.get(p.steamid) })),
      phase: q.phase,
      alertRoleId: queueAlertRoleId(db, this.mode) ?? undefined,
      // Side games come from the ranked queue only.
      sideGame: this.unranked ? null : this.deps.sideGame?.() ?? null,
      sideGamesEnabled: !this.unranked && sideGamesEnabled(db),
      mode: this.mode,
      unrankedLine: this.unranked ? null : this.unrankedLine(),
    });
    const ref = this.panelRef;
    const stored = getMessage(db, 'panel', ref);
    if (stored?.state === 'removed') {
      // Taken down while the Unranked switch was off: a fresh card.
      await this.post('panel', ref, panel);
    } else if (stored && (posted || alerted)) {
      await this.deps.transport.remove(stored.channel_id, stored.message_id).catch(() => {});
      this.hashes.delete(stored.message_id);
      await this.post('panel', ref, panel);
    } else {
      await this.upsert('panel', ref, panel);
    }
  }

  /**
   * Steps 1 to 3 of a pass: lobby cards, dead lobby cards, match cards (with
   * the live ping, the result and the aborted line), then the aborted lines
   * past their time. True when anything new was posted in the channel.
   */
  private async games(): Promise<boolean> {
    const { db, matchmaker: mm, channelId } = this.deps;
    let posted = false;

    // 1. Open lobbies.
    const lobbies = mm.lobbies(this.mode);
    for (const { id, snapshot } of lobbies) {
      if (snapshot.phase !== 'ready_check' && snapshot.phase !== 'map_vote') continue;
      const payload = renderLobby({
        lobbyId: id,
        phase: snapshot.phase,
        deadlineMs: snapshot.deadline,
        players: snapshot.players.map((p) => ({
          ...this.player(p), ready: snapshot.ready.includes(p), blocked: mm.readyBlock(p) !== null,
        })),
        options: snapshot.options.map((c) => ({ campaign: c, name: campaignVoteName(this.deps.db, c), votes: snapshot.votes[c] ?? 0 })),
        voiceRequired: getSetting(db, 'require_voice_to_ready') === '1',
        healthRun: lobbyRule(db, id) === 'hr2',
        publicUrl: this.deps.publicUrl,
        unranked: this.unranked,
      });
      // A pass awaits Discord between lobbies, and a lobby can complete in
      // that gap. Posting a card for it then would orphan a second card, since
      // the completion already re-keyed (or queued) the real one.
      if (!getMessage(db, 'match', id) && !mm.lobbies(this.mode).some((l) => l.id === id)) continue;
      if (await this.upsert('match', id, payload)) posted = true;
    }

    // 2. Lobby cards whose lobby is gone and did not become a match.
    const live = new Set(lobbies.map((l) => l.id));
    for (const m of this.ownOpen('match')) {
      if (!m.ref.startsWith('lob_') || live.has(m.ref)) continue;
      const failure = mm.lastFailure(m.ref);
      const payload = failure
        ? renderLobbyFailed({
          ready: failure.ready.map((p) => this.player(p)), notReady: failure.notReady.map((p) => this.player(p)), unranked: this.unranked,
        })
        : renderCancelled();
      await this.closeLobbyCard(m, payload, failure ? 'failed' : 'cancelled');
    }

    // 3. Match cards. A match that never had a lobby card gets one posted
    // first, with the roster pinged, since nobody saw the pop.
    for (const matchId of [...this.needCard]) {
      this.needCard.delete(matchId);
      if (getMessage(db, 'match', String(matchId))) continue;
      const { teamA, teamB } = this.roster(matchId);
      const ids = [...teamA, ...teamB].map((p) => this.player(p).discordId).filter((x): x is string => !!x);
      await this.post('match', String(matchId), {
        content: ids.map((id) => `<@${id}>`).join(' ') || undefined,
        embeds: [{ title: `Riverside ${this.unranked ? 'Unranked' : 'PUG'} #${matchId}`, description: 'Teams are set.' }],
        components: [],
        mentionUserIds: ids,
      });
      posted = true;
    }
    for (const m of this.ownOpen('match')) {
      if (m.ref.startsWith('lob_')) continue;
      const matchId = Number(m.ref);
      const row = db.prepare(
        'SELECT id, state, abort_cause, campaign, server_id, kind, booking_id, winner, forfeit_team, team_a_score, team_b_score FROM matches WHERE id = ?',
      ).get(matchId) as MatchRow | undefined;
      if (!row) {
        setMessageState(db, 'match', m.ref, 'done');
        continue;
      }
      if (this.deps.voice && (row.state === 'configuring' || row.state === 'live')) {
        await this.deps.voice.ensure(matchId).catch((err) => console.error('[discord] voice ensure failed:', err));
      }
      const { teamA, teamB } = this.roster(matchId);
      // By the match's own kind: an Unranked match never gets a ranked word
      // (SR, a forfeit or a decided abandon). Health-run scoring it can have:
      // it takes the same scoring rule as a queue PUG.
      const unranked = row.kind === 'unranked';
      const state: MatchCardState = row.state === 'completed' ? 'finished'
        : row.state === 'aborted' ? 'aborted'
          : row.state === 'live' ? 'live'
            : row.server_id === null ? 'waiting' : 'configuring';
      const view: MatchView = {
        matchId,
        campaignName: campaignDisplayName(this.deps.db, row.campaign),
        publicUrl: this.deps.publicUrl,
        state,
        teamA: teamA.map((p) => this.player(p)),
        teamB: teamB.map((p) => this.player(p)),
        voice: this.deps.voice?.channelsFor(matchId) ?? null,
        unlinked: [...teamA, ...teamB].map((p) => this.player(p)).filter((p) => !p.discordId).map((p) => p.name),
        canSpectate: spectateFor(db, row.server_id) !== null,
        // Either queue's match: requeue puts them back in the queue it came from.
        canRequeue: queueModeOfKind(row.kind) !== null && row.booking_id === null && seasonOneLive(db),
        healthRun: plannedScoringRule(db, matchId) === 'hr2',
        unranked,
      };
      const payload = renderMatch(view);
      // Skipped for 'aborted': closeMatchCard below moves the card to the
      // admin channel, and editing it in place first would both cost an extra
      // Discord call and flash the outcome in #queue-here on the way out.
      if (state !== 'aborted') await this.upsert('match', m.ref, payload);

      if (state === 'live' && !getMessage(db, 'live', m.ref)) {
        const players = [...teamA, ...teamB].map((p) => this.player(p));
        const ids = players.filter((p) => p.discordId).map((p) => p.discordId!);
        // No button of its own: the match card right above it already has
        // Connect, and two of them a few lines apart is the clutter. This
        // message exists purely to notify, because an edit never pings.
        const ping: MessagePayload = {
          content: `${ids.map((id) => `<@${id}>`).join(' ')}\n${unranked ? 'Unranked' : 'PUG'} #${matchId}: the server is ready. Press **Connect** on the match card above.`.trim(),
          embeds: [],
          components: [],
          mentionUserIds: ids,
        };
        const messageId = await this.deps.transport.send(channelId, ping);
        saveMessage(db, { kind: 'live', ref: m.ref, channelId, messageId, state: 'done' });
        posted = true;
      }

      if (state === 'finished' && row.winner) {
        if (!getMessage(db, 'result', m.ref)) {
          const resultsChannel = getSetting(db, 'discord_results_channel_id') || channelId;
          const messageId = await this.deps.transport.send(resultsChannel, renderResult({
            matchId,
            campaignName: campaignDisplayName(this.deps.db, row.campaign),
            publicUrl: this.deps.publicUrl,
            scoreA: row.team_a_score,
            scoreB: row.team_b_score,
            winner: row.winner,
            // Unranked has no decided end (no !gg forfeit, no decided
            // abandon), whatever the row says.
            forfeit: unranked ? null : row.forfeit_team,
            // Every quitter, "X and Y", for a match left already decided.
            abandonedBy: unranked ? null : (db.prepare(
              `SELECT GROUP_CONCAT(n, ' and ') AS names FROM (SELECT COALESCE(p.name, a.player_id) AS n FROM match_abandons a
               LEFT JOIN players p ON p.steamid = a.player_id
               WHERE a.match_id = ? AND a.decided IS NOT NULL ORDER BY a.player_id)`,
            ).get(matchId) as { names: string | null } | undefined)?.names ?? null,
            teamA: teamA.map((p) => this.resultPlayer(p, matchId, unranked)),
            teamB: teamB.map((p) => this.resultPlayer(p, matchId, unranked)),
            comebackFrom: comebackFrom(db, matchId),
            unranked,
          }));
          saveMessage(db, { kind: 'result', ref: m.ref, channelId: resultsChannel, messageId, state: 'done' });
          posted = true;
        }
        setMessageState(db, 'match', m.ref, 'done');
        // The result card is the record from here on, and it links to the
        // match page. What is left in the queue channel is a ready check, a
        // vote and two dead buttons, so it goes.
        await this.drop('live', m.ref);
        await this.drop('match', m.ref);
      } else if (state === 'aborted') {
        // The admin channel's copy says why, and who never got in or walked
        // with what it cost them. Only that copy: the public fallback in
        // closeMatchCard keeps ABORT_REASON's rule of naming nobody.
        await this.closeMatchCard(m, payload, renderMatch({
          ...view,
          abort: {
            reason: row.abort_cause ? ABORT_REASON[row.abort_cause] : null,
            parties: abortParties(db, matchId),
          },
        }));
        await this.drop('live', m.ref);
        // Only for an abort that says why: one from before the cause was
        // recorded, or written by hand, gets no line rather than a vague one.
        if (row.abort_cause && !getMessage(db, 'aborted', m.ref)) {
          try {
            const messageId = await this.deps.transport.send(channelId, renderMatchAborted({
              matchId, reason: ABORT_REASON[row.abort_cause], requeued: anyRequeued(db, matchId), unranked,
            }));
            saveMessage(db, { kind: 'aborted', ref: m.ref, channelId, messageId, state: 'open' });
            posted = true;
          } catch (err) {
            console.error('[discord] posting the aborted line failed:', err);
          }
        }
      }
    }

    // Aborted lines past their time go, so they never pile up in the channel.
    const stale = (db.prepare(
      `SELECT ref, channel_id FROM discord_messages WHERE kind = 'aborted' AND state = 'open'
       AND created_at <= datetime('now', ?)`,
    ).all(`-${ABORT_LINE_TTL_MIN} minutes`) as { ref: string; channel_id: string }[]).filter((s) => this.owns(s.channel_id));
    for (const s of stale) await this.drop('aborted', s.ref);

    // One sweep for every match's channels: the hook is shared by both
    // instances, so only ranked runs it.
    if (this.deps.voice && !this.unranked) await this.deps.voice.sweep().catch((err) => console.error('[discord] voice sweep failed:', err));
    return posted;
  }

  /** The ranked card's line about the Unranked queue: its count and a link
   *  to the channel its sync runs in (deps.unrankedChannelId, so the link is
   *  always where the card is), while it is on. */
  private unrankedLine(): { count: number; size: number; channelId: string } | null {
    const ch = this.deps.unrankedChannelId;
    if (!ch || !unrankedQueueEnabled(this.deps.db)) return null;
    return { count: this.deps.matchmaker.publicQueue('unranked').count, size: QUEUE_SIZE, channelId: ch };
  }

  /**
   * The Unranked instance while its switch is off: its card comes down and a
   * standing alert is closed as 'off' (passOnce still runs the games). On
   * again, a fresh card is posted. Only Discord calls that change something:
   * a card already taken down is not removed again every pass.
   */
  private async switchedOff(): Promise<void> {
    const { db } = this.deps;
    const panel = getMessage(db, 'panel', this.panelRef);
    if (panel && panel.state !== 'removed') await this.drop('panel', this.panelRef);
    await this.sweepClosedAlerts();
    for (const a of openAlerts(db, this.mode)) await this.closeAlert(a, 'off', 0);
    this.poppedSinceLastPass = false;
  }

  /**
   * The "queue is almost full" alert: post it, keep it current, close it.
   * The rules are decideAlert's (queueAlert.ts); this does the Discord side.
   *
   * Returns whether a message was posted in the queue channel, so the caller
   * knows to re-post the panel below it. An alert in a channel of its own
   * does not move the panel.
   */
  private async maybeAlert(count: number): Promise<boolean> {
    const { db } = this.deps;
    const { mode } = this;
    const kind = alertKind(mode);
    // Only this queue's pop holds its alert: an Unranked ready check says
    // nothing about the ranked queue, and the reverse.
    const popping = this.deps.matchmaker.lobbies(mode).length > 0;
    const popped = this.poppedSinceLastPass;
    this.poppedSinceLastPass = false;
    const cfg = queueAlertConfig(db, this.deps.channelId, mode);
    await this.sweepClosedAlerts();
    const open = openAlerts(db, mode);
    // Older open alerts than the newest should not exist; close any found as
    // the newest would be, so none is left inviting people in.
    for (const stale of open.slice(1)) await this.closeAlert(stale, popped ? 'popped' : 'emptied', count);
    const current = open[0] ?? null;
    if (!cfg) {
      // Turned off with an alert standing: close it rather than strand it,
      // saying only that, since the queue itself did nothing.
      if (current) await this.closeAlert(current, 'off', count);
      return false;
    }

    const now = this.deps.now?.() ?? Date.now();
    const decision = decideAlert({
      count, popping, popped, threshold: cfg.threshold, cooldownMs: cfg.cooldownMs, now,
      lastAt: lastAlertAt(db, mode),
      open: current ? { count: this.alertShows.get(current.message_id) ?? null } : null,
    });

    if (decision.kind === 'close') {
      await this.closeAlert(current!, decision.why, count);
      return false;
    }
    if (decision.kind === 'update') {
      const result = await this.safeEdit(current!.channel_id, current!.message_id, renderQueueAlert({
        count, size: QUEUE_SIZE, roleId: cfg.roleId, publicUrl: this.deps.publicUrl, ping: false,
        inQueueChannel: current!.channel_id === this.deps.channelId, unranked: this.unranked,
      }));
      if (result === 'ok') this.alertShows.set(current!.message_id, count);
      // Deleted by hand: it is gone, and re-posting it would ping again.
      if (result === 'gone') setMessageState(db, kind, current!.ref, 'removed');
      return false;
    }
    if (decision.kind !== 'post') return false;

    const ref = String(now);
    // Outside the try, so whatever fails after a successful send still knows
    // which message is out there: an alert that posted must be recorded as
    // open, or nothing would ever close it.
    let messageId: string | null = null;
    try {
      messageId = await this.deps.transport.send(cfg.channelId, renderQueueAlert({
        count, size: QUEUE_SIZE, roleId: cfg.roleId, publicUrl: this.deps.publicUrl,
        inQueueChannel: cfg.channelId === this.deps.channelId, unranked: this.unranked,
      }));
      saveMessage(db, { kind, ref, channelId: cfg.channelId, messageId, state: 'open' });
      this.alertShows.set(messageId, count);
      return cfg.channelId === this.deps.channelId;
    } catch (err) {
      // Never fatal, and recorded all the same: the cooldown counts from a
      // failed attempt too, or a Discord outage would retry on every pass for
      // the rest of the evening. A post that went out but whose save threw is
      // saved again as open, with its id, so a later pass can still close it.
      console.error('[discord] queue alert failed:', err);
      try {
        saveMessage(db, {
          kind, ref, channelId: cfg.channelId, messageId: messageId ?? '', state: messageId ? 'open' : 'failed',
        });
        if (messageId) this.alertShows.set(messageId, count);
      } catch (saveErr) {
        console.error('[discord] recording the queue alert failed:', saveErr);
      }
      return messageId !== null && cfg.channelId === this.deps.channelId;
    }
  }

  /** Delete every closed alert whose linger has run out (ALERT_LINGER_MINUTES).
   *  Marked removed first, so a failed delete (already gone by hand, missing
   *  permissions) is not retried every pass. Never throws. */
  private async sweepClosedAlerts(): Promise<void> {
    const { db } = this.deps;
    for (const a of expiredClosedAlerts(db, this.deps.now?.() ?? Date.now(), this.mode)) {
      setMessageState(db, alertKind(this.mode), a.ref, 'removed');
      await this.deps.transport.remove(a.channel_id, a.message_id).catch((err: unknown) => {
        console.error(`[discord] deleting closed queue alert ${a.message_id} failed:`, err);
      });
    }
  }

  /** Edit an alert to say it is over, and why. State first, as in
   *  closeLobbyCard: a failed edit must not leave it 'open' to be retried
   *  forever. */
  private async closeAlert(
    a: { ref: string; channel_id: string; message_id: string }, why: AlertClose, count: number,
  ): Promise<void> {
    setMessageState(this.deps.db, alertKind(this.mode), a.ref, why);
    this.alertShows.delete(a.message_id);
    await this.safeEdit(a.channel_id, a.message_id, renderQueueAlertClosed({ why, count, size: QUEUE_SIZE, unranked: this.unranked }));
  }

  /** Send when there is no stored message, edit when the payload changed,
   *  re-send when the stored message was deleted. True when a new message was
   *  posted. */
  private async upsert(kind: string, ref: string, payload: MessagePayload): Promise<boolean> {
    const stored = getMessage(this.deps.db, kind, ref);
    if (!stored) {
      await this.post(kind, ref, payload);
      return true;
    }
    const hash = JSON.stringify(payload);
    if (this.hashes.get(stored.message_id) === hash) return false;
    // An edit never pings, whatever the content says, so it is always safe to
    // re-render a card that names players.
    const result = await this.safeEdit(stored.channel_id, stored.message_id, { ...payload, mentionUserIds: [] });
    if (result === 'ok') {
      this.hashes.set(stored.message_id, hash);
      return false;
    }
    // Leave the cache alone on a failure: it records what Discord is showing,
    // and caching a payload that never arrived is what froze match 82's card
    // at "Setting up the server..." on 2026-09-20 while the match ran. Every
    // later pass then matched the hash and skipped the edit, so the retry the
    // catch promises never happened. Untouched, the next pass tries again.
    if (result === 'failed') return false;
    await this.post(kind, ref, payload, stored.state);
    return true;
  }

  private async post(kind: string, ref: string, payload: MessagePayload, state = 'open'): Promise<void> {
    const messageId = await this.deps.transport.send(this.deps.channelId, payload);
    saveMessage(this.deps.db, { kind, ref, channelId: this.deps.channelId, messageId, state });
    this.hashes.set(messageId, JSON.stringify(payload));
  }

  /** Remove one of our messages from its channel. The row is kept, marked
   *  'removed', so nothing reposts it and the history stays readable. */
  private async drop(kind: string, ref: string): Promise<void> {
    const stored = getMessage(this.deps.db, kind, ref);
    if (!stored) return;
    await this.deps.transport.remove(stored.channel_id, stored.message_id).catch(() => {});
    this.hashes.delete(stored.message_id);
    setMessageState(this.deps.db, kind, ref, 'removed');
  }

  /**
   * Close out a lobby card that will never become a match.
   *
   * The outcome used to be edited onto the card, which left a growing pile of
   * "ready check failed" and "lobby cancelled" embeds in #queue-here between
   * the live queue panel and the people trying to read it (owner,
   * 2026-09-20). It goes to the admin channel instead: naming who missed a
   * ready check is something an admin acts on, and the players who were in
   * the lobby are told on the site rather than in the channel.
   *
   * The edit is still the fallback when no admin channel is set, because the
   * alternative there is deleting the card and saying nothing anywhere.
   */
  private async closeLobbyCard(
    m: { ref: string; channel_id: string; message_id: string },
    payload: MessagePayload,
    state: 'failed' | 'cancelled',
  ): Promise<void> {
    const admin = getSetting(this.deps.db, 'discord_admin_channel_id') || '';
    if (!admin) {
      await this.safeEdit(m.channel_id, m.message_id, payload);
      setMessageState(this.deps.db, 'match', m.ref, state);
      return;
    }
    // State first. A Discord failure below must not leave the row 'open', or
    // the next pass finds the lobby gone again and posts a second copy.
    setMessageState(this.deps.db, 'match', m.ref, state);
    await this.deps.transport.remove(m.channel_id, m.message_id).catch((err) => {
      console.error('[discord] removing a dead lobby card failed:', err);
    });
    this.hashes.delete(m.message_id);
    await this.deps.transport.send(admin, payload).catch((err) => {
      console.error('[discord] posting a lobby outcome to the admin channel failed:', err);
    });
  }

  /**
   * Close out a match card for a match that ended with no result.
   *
   * Same reasoning as closeLobbyCard above, one step later in the lifecycle.
   * The aborted card used to stay in #queue-here because with no result posted
   * it was the only trace the match happened; three abandons in a row on
   * 2026-09-20 put three dead rosters between the queue panel and the people
   * trying to queue (owner). It is an admin's business anyway: who was in it
   * and how far it got is what an admin checks after a leaver, and the match
   * page it links to now serves an aborted match rather than 404ing.
   *
   * Editing in place stays the fallback when no admin channel is set, because
   * the alternative there is deleting the card and saying nothing anywhere.
   */
  private async closeMatchCard(
    m: { ref: string; channel_id: string; message_id: string },
    payload: MessagePayload,
    adminPayload: MessagePayload,
  ): Promise<void> {
    const db = this.deps.db;
    const admin = getSetting(db, 'discord_admin_channel_id') || '';
    if (!admin) {
      await this.upsert('match', m.ref, payload);
      setMessageState(db, 'match', m.ref, 'done');
      return;
    }
    // State first, as in closeLobbyCard: a Discord failure below must not
    // leave the row 'open', or the next pass finds it again and posts a
    // second copy into the admin channel.
    setMessageState(db, 'match', m.ref, 'done');
    await this.deps.transport.remove(m.channel_id, m.message_id).catch((err) => {
      console.error('[discord] removing an aborted match card failed:', err);
    });
    this.hashes.delete(m.message_id);
    await this.deps.transport.send(admin, adminPayload).catch((err) => {
      console.error('[discord] posting an aborted match to the admin channel failed:', err);
    });
  }

  /**
   * 'ok' when Discord has the payload, 'gone' when the message no longer
   * exists and the caller should repost, 'failed' when the edit did not land
   * and the caller must not record it as applied.
   */
  private async safeEdit(
    channelId: string, messageId: string, payload: MessagePayload,
  ): Promise<'ok' | 'gone' | 'failed'> {
    try {
      return await this.deps.transport.edit(channelId, messageId, payload) ? 'ok' : 'gone';
    } catch (err) {
      console.error('[discord] edit failed:', err);
      return 'failed'; // transient: keep the message, retry on a later pass
    }
  }

  private roster(matchId: number): { teamA: string[]; teamB: string[] } {
    const rows = this.deps.db.prepare('SELECT player_id, team FROM match_players WHERE match_id = ? ORDER BY rowid')
      .all(matchId) as { player_id: string; team: 'a' | 'b' }[];
    return {
      teamA: rows.filter((r) => r.team === 'a').map((r) => r.player_id),
      teamB: rows.filter((r) => r.team === 'b').map((r) => r.player_id),
    };
  }

  private player(steamid: string): PlayerView {
    const { db } = this.deps;
    const p = db.prepare('SELECT name, discord_id, discord_name FROM players WHERE steamid = ?').get(steamid) as
      | { name: string; discord_id: string | null; discord_name: string | null } | undefined;
    // Null while placing: the SR is not theirs to show yet.
    const season = currentSeasonId(db);
    const state = playerSeasonState(db, season, steamid);
    return {
      name: p?.name ?? steamid, discordId: p?.discord_id ?? null, discordName: p?.discord_name ?? null,
      sr: state?.placed ? state.sr : null,
    };
  }

  /** `unranked`: the player by name alone, never a rating read (an Unranked
   *  match writes no rating_history, and the card shows no SR anyway). */
  private resultPlayer(steamid: string, matchId: number, unranked = false): ResultPlayer {
    const { db } = this.deps;
    if (unranked) return { ...this.player(steamid), sr: null, srBefore: null, srAfter: null };
    const h = db.prepare(
      `SELECT season_id, mu_before, sigma_before, mu_after, sigma_after,
              (SELECT COUNT(*) FROM rating_history x
                WHERE x.player_id = rh.player_id AND x.season_id = rh.season_id AND x.id <= rh.id) AS game_no
       FROM rating_history rh WHERE match_id = ? AND player_id = ?`,
    ).get(matchId, steamid) as { season_id: number; mu_before: number; sigma_before: number; mu_after: number; sigma_after: number; game_no: number } | undefined;
    const base = this.player(steamid);
    if (!h) return { ...base, sr: null, srBefore: null, srAfter: null };
    const rules = seasonRules(db, h.season_id);
    const change = matchSrChange(rules, h.game_no, h);
    return {
      ...base,
      sr: null,
      srBefore: srUnder(rules, h.mu_before, h.sigma_before),
      srAfter: srUnder(rules, h.mu_after, h.sigma_after),
      placing: change.placement?.kind === 'placing' ? { played: change.placement.played, of: change.placement.of } : null,
      placed: change.placement?.kind === 'placed',
      placedRank: change.placedRank,
    };
  }
}

/** The winner's lowest win chance along the way when it was a real comeback
 *  (under 25%), else null. Never lets a fault in the odds stop a result card.
 *  Exported for its test. */
export function comebackFrom(db: DB, matchId: number): number | null {
  try {
    // Team form only once win_chance_form is on, and the low during a half
    // only once win_chance_live is: the card is public, so neither takes the
    // admin preview.
    const low = matchWinLine(db, matchId, undefined, { form: formOption(db), live: winLiveOption(db) })?.winnerLow;
    return low && low.p < 0.25 ? low.p : null;
  } catch {
    return null;
  }
}
