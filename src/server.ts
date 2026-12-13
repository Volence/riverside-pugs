import { spawn } from 'node:child_process';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { pruneDemos } from './demoPrune.js';
import { sweepDemos } from './demoOffload.js';
import { sweepReplays } from './replayOffload.js';
import { r2FromEnv, publicUrlFor } from './r2.js';
import { vaultRoutes } from './routes/vault.js';
import { diskVaultStore, r2VaultStore, type VaultStore } from './vault.js';
import { reindexRecentMatches } from './reindex.js';
import { claimNewcomerPosts } from './integrity/newcomer.js';
import { recordInputStall } from './inputStalls.js';
import { IntegrityJobs, matchInFlight, pendingRoundCount } from './integrity/job.js';
import { reaperRoundLimit, runMetricsPass } from './metrics/job.js';
import { handleAbandon } from './abandon.js';
import { AdminFeedPoster } from './discord/adminFeedPoster.js';
import { AppealSync } from './discord/appealSync.js';
import { TicketSync } from './discord/ticketSync.js';
import { TicketMirror } from './discord/ticketMirror.js';
import { ReporterChats } from './discord/reporterChats.js';
import { AttachmentStore, httpFetcher } from './tickets/attachments.js';
import { handleTicketButton, handleTicketModal, opensTicketModal } from './discord/ticketButtons.js';
import { ReportButton, handleReportButton, handleReportModal, opensReportModal } from './discord/reportButton.js';
import { AppealButton, handleAppealButton, handleAppealModal, opensAppealModal } from './discord/appealButton.js';
import { handleRemoveCommand, REMOVE_COMMAND } from './discord/ticketRemove.js';
import { purgeRemovedFiles } from './tickets/removal.js';
import { playerByDiscordId } from './players.js';
import { applyGate } from './discord/gate.js';
import { GuildMembership } from './discord/membership.js';
import { VoicePresence } from './discord/voicePresence.js';
import { makeQueueGate } from './queueGate.js';
import { makeReadyGate } from './readyGate.js';
import { canonicalise } from './aliases.js';
import { recordPlayerNet } from './playerNetworks.js';
import { checkConnection } from './ipWatch.js';
import { onSourceTv } from './sourcetvSessions.js';
import { publishAdminEvent } from './adminFeed.js';
import { activeTimeout, timeoutCause } from './penalties.js';
import { adminRoutes } from './routes/admin.js';
import { adminBalanceKnobRoutes } from './routes/adminBalanceKnobs.js';
import { adminBalancePatchRoutes } from './routes/adminBalancePatches.js';
import { adminAltScoringRoutes } from './routes/adminAltScoring.js';
import { scoringRecentRoutes } from './routes/scoringRecent.js';
import { isWheel } from './inputStats.js';
import { peopleRoutes } from './routes/people.js';
import { appealRoutes } from './routes/appeals.js';
import { banMessage, liftExpiredBans } from './admin/players.js';
import { sweepAppeals } from './appeals/store.js';
import { botEnabled, startBot, type RunningBot } from './discord/index.js';
import { createDjsTransport } from './discord/djsTransport.js';
import { VoiceChannels } from './discord/voice.js';
import { COMMAND_DEFS, handleCommand } from './discord/commands.js';
import { fetchDiscordApi, type DiscordApi } from './discord/api.js';
import type { BotTransport, MessagePayload, ModerationOps } from './discord/transport.js';
import { discordAuthRoutes } from './routes/discordAuth.js';
import { twitchAuthRoutes } from './routes/twitchAuth.js';
import { makeTwitchApi, type TwitchApi } from './twitch/api.js';
import { startTwitchPoll } from './twitchPoll.js';
import Fastify, { type FastifyInstance, type FastifyReply } from 'fastify';
import cookie from '@fastify/cookie';
import fastifyStatic from '@fastify/static';
import websocket from '@fastify/websocket';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { STATUS_CODES } from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import type { Config } from './config.js';
import type { DB } from './db.js';
import { BalanceRolloutWriter } from './balanceWriter.js';
import { BalanceWatchWriter, renderWatchFile } from './balanceWatch.js';
import { loadCatalogue, watchKnobs as watchKnobsWithCatalogue, type Catalogue } from './balanceCatalogue.js';
import { FleetReader } from './fleetReader.js';
import { recordGgLine } from './ggVotes.js';
import { adminFleetRoutes } from './routes/adminFleet.js';
import { buildRobotsTxt, buildSitemapXml, injectPageMeta, NOINDEX_SHELL_META, resolvePageMeta } from './seo.js';
import type { AddonsTransport } from './addonsTransport.js';
import { verifyLogin as realVerifyLogin, fetchPersona as realFetchPersona } from './steamAuth.js';
import { backfillPersonas } from './personaBackfill.js';
import { handleConduct } from './conductFlags.js';
import { sendConductNotice } from './conductNotice.js';
import { noteInGameName, takeRenameDigest } from './playerNames.js';
import { handleServerChatEvent, isActiveStaff } from './serverChat.js';
import { recordLook } from './mapLooks.js';
import { handleModCall } from './modCalls.js';
import { ModCallPoster } from './discord/modCallPoster.js';
import { WeeklyPoster } from './discord/weeklyPoster.js';
import { SkeetStreakPoster } from './discord/skeetStreakPoster.js';
import { NewsPoster } from './discord/newsPoster.js';
import { newsRoutes } from './routes/news.js';
import { MOD_CALL_PREFIX } from './discord/modCallCard.js';
import { refreshSteamSignals, startSteamSignalRefresh, type SignalDeps } from './steamSignals.js';
import { authRoutes } from './routes/auth.js';
import { renewSession } from './session.js';
import { Hub } from './ws.js';
import { wsRoutes } from './routes/ws.js';
import { ticketNudger } from './tickets/nudge.js';
import { subscribeTicketSignals } from './tickets/signals.js';
import { Matchmaker } from './matchmaker.js';
import { requeueMatchFor, setRequeue, type RequeueResult } from './matchRequeue.js';
import { seasonOneLive } from './seasonThemes.js';
import { DevOrchestrator, RealOrchestrator, type Orchestrator } from './orchestrator.js';
import { ServerReleaser, reconcileServers, recoverOfflineServers, type IdleProbe, type ServerCleaner } from './serverRelease.js';
import { lilacSeverity, recordSiKill, scanAimMatches } from './aimRules.js';
import { cheatName, cvarActOf, liveMatchOf, recordIntegrityFlag } from './integrityFlags.js';
import { lilacReasonDetail } from './logParse.js';
import { ignoredOf, markIgnoredLilac } from './lilacIgnore.js';
import { inputThresholds, recordInputBurst, recordInputCap, scanEndedMatches } from './inputBursts.js';
import { runFingerprintCheck } from './fingerprintCheck.js';
import { runChatStyleCheck } from './chatStyleCheck.js';
import { getServer, resolveServerBySource, isKnownServerAddress, type ServerRow } from './serverPool.js';
import { resetMap, problemText } from './matchTeardown.js';
import { makeServerCleaner } from './serverCleaner.js';
import { PendingMatches } from './pendingMatches.js';
import { SideGames } from './sideGames.js';
import { RconClient as RealRcon } from './rcon.js';
import type { ServerQuery } from './leaveControl.js';
import { ServerBanSync, type ServerExec } from './serverBans.js';
import { ServerAdminSync } from './serverAdmins.js';
import { kickThenQuit, parseHumans, QuitNotSentError, rconRestarter, type ServerRestarter } from './serverRestart.js';
import { DeployRepo } from './deployRepo.js';
import { ReleaseEngine } from './releaseEngine.js';
import { ServerHolds } from './serverHolds.js';
import { ReleaseService } from './releaseService.js';
import { adminReleaseRoutes } from './routes/adminReleases.js';
import type { TreeWriter } from './fleetWrite.js';
import { LogListener, type LogMeta } from './logListener.js';
import { LogAuth, pushLogSecret } from './logAuth.js';
import { SelfStartedMatches } from './selfStarted.js';
import { noteDropped, testRealmByName, testRealmForDatagram } from './testRealm.js';
import type { PasswordRcon } from './serverPasswords.js';
import { SignonDropNotifier } from './signonDropNotify.js';
import { runScoreCheck, recordScoreCheckLine, recordRoundParts, recordScoreNote } from './scoreCheck.js';
import {
  recordMatchStart, recordMapResult, recordHeartbeat, recordLiveStat, recordLiveEvent, recordChat,
  recordRoundStart, recordRoundEnd, ordinalForRoundEnd, recordAltRound,
  reapOrphanedMatches,
  recordPhase,
  currentOrdinal,
  roundInProgress,
} from './liveView.js';
import { BalanceAssembler } from './balanceAssembler.js';
import { loadBalanceKnobs, BALANCE_KNOBS_PATH, type BalanceKnobs } from './balanceKnobs.js';
import { recordBalanceSighting, refingerprintPatches } from './balancePatches.js';
import { effectiveIgnored } from './balanceIgnore.js';
import { linkReleaseSighting } from './releaseBalance.js';
import { expectedPatchFor, confirmOnSighting } from './balanceRollouts.js';
import { recordRoundMark, recordRoundStat, recordRoundStatsEnd, resetRoundLines, roundOrdinal } from './roundStatLines.js';
import { isDataFeedEvent } from './dataFeedParse.js';
import { recordDataFeed, resetRoundFeeds } from './dataFeeds.js';
import { recordPing } from './serverPick.js';
import { recordPlayerConnect, reapNoShowMatches } from './noShow.js';
import { noteMatchAborted, subscribeMatchAborts } from './matchAborts.js';
import { queueModeOfMatch } from './queueMode.js';
import { recordPresenceLine, sweepPresence } from './presence.js';
import { sweepSlowReadyups } from './slowReadyup.js';
import { recordMatchDemos } from './demos.js';
import { recordMatchReplays } from './replays.js';
import { pruneReplays } from './replayPrune.js';
import { pruneLiveFilesSafely } from './replayPush.js';
import { apiRoutes } from './routes/api.js';
import { duoRoutes } from './routes/duo.js';
import { ticketRoutes } from './routes/tickets.js';
import { modCallRoutes } from './routes/modCalls.js';
import { serverChatRoutes } from './routes/serverChat.js';
import { castRoutes } from './routes/cast.js';
import { liveHudStore } from './cast/liveHud.js';
import { clearProgressSamples, configureLiveWin, forgetLiveWin, resetLiveWin, writeProgressSamples } from './winLive/liveState.js';
import { runWinPointsPass } from './winLive/finishedLine.js';
import { NoTankWatch, noTankText } from './noTankWatch.js';
import { castStudioRoutes } from './routes/castStudio.js';
import { statsRoutes } from './routes/stats.js';
import { weeklyRoutes } from './routes/weekly.js';
import { wrappedRoutes } from './routes/wrapped.js';
import { balancePublicRoutes } from './routes/balancePublic.js';
import { replayRoutes } from './routes/replays.js';
import { demoLiveRoutes } from './routes/demoLive.js';
import { clipRoutes } from './routes/clips.js';
import { scanClips } from './clips.js';
import { DemoFeed } from './demoLive.js';
import { practiceRoutes } from './routes/practice.js';
import { PracticeLeases, TICK_MS as PRACTICE_TICK_MS, type LeaseRcon } from './practiceLeases.js';
import { devRoutes } from './routes/dev.js';
import { campaignRoutes } from './routes/campaigns.js';
import { sweepCampaignZips, type CampaignZipDeps } from './campaignZip.js';
import { communityRoutes } from './routes/community.js';
import { CommunityStore } from './community/store.js';
import { sweepCommunity } from './community/sweep.js';
import { teamRoutes } from './routes/teams.js';
import { eventRoutes } from './routes/events.js';
import { keepRoutes } from './routes/keepTeam.js';
import { handleTeamButton, TEAM_BUTTON_PREFIX } from './discord/teamButtons.js';
import { handleDuoButton, DUO_BUTTON_PREFIX } from './discord/duoButtons.js';
import { handleStandinButton } from './discord/standinButtons.js';
import { handleKeepButton } from './discord/keepButtons.js';
import { BookingRunner, TICK_MS as BOOKING_TICK_MS } from './bookings/runner.js';
import { BookingVoice } from './bookings/voice.js';
import { Notifier } from './notify/notify.js';
import { bookingRoutes } from './routes/bookings.js';
import { adminBookingRoutes } from './routes/adminBookings.js';
import { adminSaferoomRoutes } from './routes/adminSaferoom.js';
import { SaferoomRunner } from './saferoom/runner.js';
import { SaferoomVoice } from './saferoom/voice.js';
import { adminEventRoutes } from './routes/adminEvents.js';
import { adminRulesetRoutes } from './routes/adminRulesets.js';
import { ScrimBoard, TICK_MS as SCRIM_TICK_MS } from './scrims/board.js';
import { EventRunner, TICK_MS as EVENT_TICK_MS } from './events/runner.js';
import { TeamVoice } from './events/teamVoice.js';
import { RoomClock, ROOM_TICK_MS } from './events/roomClock.js';
import { STANDIN_TICK_MS, Standins } from './events/standinFlow.js';
import { standinRoutes } from './routes/standins.js';
import { KEEP_BUTTON_PREFIX, STANDIN_BUTTON_PREFIX } from './events/draftRules.js';
import { DraftClock, DRAFT_TICK_MS } from './events/draftClock.js';
import { draftRoomRoutes } from './routes/draftRoom.js';
import { SeriesEngine, lateHooks } from './events/series.js';
import { getMatch as getEventMatch } from './events/play.js';
import { isParticipant as isRoomParticipant } from './events/room.js';
import { ScrimPoster } from './scrims/poster.js';
import { scrimRoutes } from './routes/scrims.js';
import { settingNumber } from './settings.js';
import type { InstallTarget } from './campaignInstall.js';
import { notifyDiscord } from './discord.js';
import { campaignRegistry, setMissionsDirs } from './campaignRegistry.js';
import { a2sInfo } from './a2s.js';
import { ServerLostWatch } from './serverLost.js';
import { EndWatch } from './endWatch.js';
import { opsReportRoutes } from './opsReport.js';
import { mapiShadowRoutes } from './mapiShadowIngest.js';
import { boxKeyringFromEnv } from './mapiBoxKeys.js';
import { LIVE_DEFAULT_DELAY_MS, LIVE_MAX_DELAY_MS, MapiLiveFeed } from './mapiLiveFeed.js';
import { mapiLiveRoutes } from './mapiLiveIngest.js';
import { SqliteShadowStore, shadowRetentionFromEnv } from './mapiShadowStore.js';
import { makePugShadowContext } from './mapiShadowPugContext.js';

export interface ServerDeps {
  config: Config;
  db: DB;
  /** The live demo feed; tests pass their own and drive its clock. */
  demoFeed?: DemoFeed;
  verifyLogin?: typeof realVerifyLogin;
  fetchPersona?: typeof realFetchPersona;
  hub?: Hub;
  orchestrator?: Orchestrator;
  /** Injected in tests; built from config.discord otherwise. */
  discordApi?: DiscordApi;
  /** Injected in tests; built from config.twitch otherwise. Explicit null
   *  means "no Twitch even though it is configured", which is how a test keeps
   *  the poller from starting. */
  twitchApi?: TwitchApi | null;
  /** Every Steam Web API call the signals and the persona backfill make.
   *  Injected in tests, which also keeps the background refresher from
   *  starting; production leaves it out and gets the real fetch. */
  steamFetch?: (url: string, init?: RequestInit) => Promise<Response>;
  /** Injected in tests so releasing a server never dials rcon. */
  serverCleaner?: ServerCleaner;
  /** Runs a batch of console commands on one server, for the ban sync.
   *  Injected in tests so a ban never dials rcon. */
  serverExec?: ServerExec;
  /** Injected in tests so nothing ever asks a real box to quit. */
  serverRestarter?: ServerRestarter;
  /** Tests stand in for the game servers a practice lease talks to. */
  practiceRcon?: LeaseRcon;
  /** Booking runner rcon; the real one when absent. Tests inject a fake. */
  bookingRcon?: LeaseRcon;
  /** Staff chat sends (src/routes/serverChat.ts). Tests inject a fake. */
  chatRcon?: LeaseRcon;
  /** Tests inject a fake box writer for releases. */
  releaseWriter?: (s: ServerRow) => TreeWriter | null;
  /** Tests inject the player count a release waits on before restarting. */
  releaseHumans?: (s: ServerRow) => Promise<number>;
  /** Tests inject the player count the balance writer checks before a write. */
  balanceHumans?: (s: ServerRow) => Promise<number>;
  /** Tests inject the probe that decides whether a box left offline by a lost
   *  after-match restart flip may go back in the pool (recoverOfflineServers). */
  idleProbe?: IdleProbe;
  /** Free bytes on the addons filesystem, for the campaign upload disk-floor
   *  check. Injected in tests; built from a real statfs on config.addonsDir
   *  otherwise, same as orchestrator and serverCleaner. */
  freeBytes?: () => Promise<number>;
  /** Servers a published or reinstalled campaign is pushed to, or a deleted
   *  one is pulled from. Injected in tests so a fake transport's per-server
   *  results can be asserted without a real servers table. Defaults to every
   *  enabled server, resolved through transportFor. */
  installTargets?: () => InstallTarget[];
  /** The clearance vault's storage; tests pass an in-memory one. */
  vaultStore?: VaultStore;
  /** Overrides the vault upload cap (src/vault.ts VAULT_MAX_BYTES). */
  vaultMaxUploadBytes?: number;
  /** Overrides the campaign upload's multipart file-size limit. Injected in
   *  tests to exercise the truncation path without a multi-gigabyte body. */
  maxUploadBytes?: number;
  /** Overrides where the campaign uploader reads the enforced file list from.
   *  Injected in tests only; production reads the committed cfg. */
  consistencyListPath?: string;
  /** Zipped campaign downloads. Injected in tests (null turns them off);
   *  production builds them from R2 and config.campaignZipDir, and sweeps. */
  campaignZips?: CampaignZipDeps | null;
  /** Probes one server for the dlc4 mappack, for the admin's dlc4-check
   *  route. Injected in tests so the check never dials a real box; defaults
   *  to the real serverHasDlc4 otherwise. */
  dlc4Probe?: (server: ServerRow) => Promise<boolean>;
  /** Pushes one server its log secret, for the admin's log-secret route.
   *  Injected in tests so it never dials a real box. */
  logSecretPusher?: (server: ServerRow, secret: string) => Promise<boolean>;
  /** Runs one console command on one server and returns the reply, for the
   *  live board's clock actions. Injected in tests so they never dial a box. */
  serverQuery?: ServerQuery;
  /** One rcon connection for the standing-password routes. Injected in tests
   *  so they never dial a box. */
  passwordRcon?: <T>(server: ServerRow, fn: (rcon: PasswordRcon) => Promise<T>) => Promise<T>;
  /** Test seam: stands in for the running bot's moderation surface, so a
   *  ticket-discord-sanction route can be tested without a real bot. When
   *  set, it wins over whatever the bot (if any) is actually running. */
  discordModeration?: ModerationOps;
  /** Test seam: stands in for the running bot's reporter chats, so the
   *  chat routes can be tested without a real bot. Wins when set. */
  reporterChats?: ReporterChats;
  /** Tests: what the routes use to DM a Discord member. Production uses the bot. */
  discordDm?: (userId: string, payload: MessagePayload) => Promise<void>;
  /** Tests: a transport the news poster runs on from the start, so the news
   *  routes' Discord side can be tested without a bot. Production builds the
   *  poster on the bot's own transport once it has connected. */
  newsTransport?: BotTransport;
  /** Overrides where balance knobs are read from. Injected in tests to
   *  exercise a missing or invalid balance/knobs.json without touching the
   *  checked-in file; production reads BALANCE_KNOBS_PATH otherwise. */
  balanceKnobsPath?: string;
  /** Transport the balance writer uses for pug_balance.cfg. Injected in tests
   *  so a rollout never touches a real box; transportFor otherwise. */
  balanceTransport?: (s: ServerRow, dir: string) => AddonsTransport | null;
  /** Injected by tests; built from the servers table otherwise. */
  fleetReader?: FleetReader;
  /** Free bytes on the community store's disk, for its 12 GB floor. Injected
   *  in tests; a real statfs on config.communityDir otherwise. */
  communityFreeBytes?: () => Promise<number>;
  /** How long a HUD share may take to upload. Injected in tests; two minutes otherwise. */
  communityUploadTimeoutMs?: number;
}

/** A minute whose worst event-loop stall reaches this is logged (see the reaper). */
const LOOP_STALL_LOG_MS = 250;
/** How often a waiting match looks for a box that became claimable without a release (PendingMatches.sweep). */
const PENDING_SWEEP_MS = 30_000;

/** Delays between attempts to collect a finished match, in ms.
 *
 *  MATCH_END is emitted from the plugin's OnMapStart when the finale loads,
 *  which is the single worst moment to dial rcon: srcds is mid-changelevel and
 *  the connection times out. That is exactly what happened to match 8 on
 *  2026-09-11, and because nothing retried, a fully played four-map match sat
 *  unrecorded until it was collected by hand.
 *
 *  Every failure path in finishMatch deliberately leaves the match 'live' and
 *  logs "leaving live for retry" -- this is the thing that was supposed to be
 *  doing the retrying. Spaced to cover a slow map load and then some.
 *
 *  Roughly four minutes end to end. When they run out the match is aborted and
 *  its server released; see the give-up block at the end of finishWithRetry for
 *  why leaving it live is not an option. */
const FINISH_RETRY_MS = [5_000, 15_000, 30_000, 60_000, 120_000];

/** Injection seam for the tests only; production passes nothing. */
export interface FinishRetryOpts {
  delays?: number[];
  sleep?: (ms: number) => Promise<void>;
}

/** Someone joined the Discord server. A linked player who was only invited
 *  goes through the gate (and may become active), and either way their queue
 *  block ("join the Riverside Discord") has just cleared, so browsers get a
 *  'refresh'. Someone not linked to any player wakes nobody. */
export async function onGuildMemberAdd(
  db: DB, userId: string, gate: ((steamid: string) => Promise<unknown>) | null, broadcast: () => void,
): Promise<void> {
  const p = playerByDiscordId(db, userId);
  if (!p) return;
  try {
    if (p.status === 'invited' && gate) await gate(p.steamid);
  } finally {
    broadcast();
  }
}

/** Whether a Discord user joining voice is worth a 'refresh': only when they
 *  are linked to someone in a lobby right now, whose Ready button the voice
 *  gate may be holding. Everyone else's voice traffic wakes nobody. */
export function voiceJoinWakes(db: DB, lobbyMembers: readonly string[], userId: string): boolean {
  const p = playerByDiscordId(db, userId);
  return p !== undefined && lobbyMembers.includes(p.steamid);
}

export async function finishWithRetry(
  db: DB, orchestrator: RealOrchestrator, matchId: number, releaser: ServerReleaser,
  opts: FinishRetryOpts = {},
): Promise<void> {
  const delays = opts.delays ?? FINISH_RETRY_MS;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => { setTimeout(r, ms); }));
  const stillLive = () =>
    (db.prepare('SELECT state FROM matches WHERE id = ?').get(matchId) as
      { state: string } | undefined)?.state === 'live';

  // `not_ended` is not a failed collection, and must not be treated as one:
  // the plugin answered, and what it said is that the match is still being
  // played. Everything below this loop aborts the match and releases its box,
  // which sends sm_pug_abort, so falling through would let the forged
  // MATCH_END that got us here kill the match it could no longer rate.
  if (await orchestrator.finishMatch(matchId) === 'not_ended') return;
  for (const wait of delays) {
    if (!stillLive()) return;
    await sleep(wait);
    // Re-check after the wait: another path may have completed it meanwhile.
    if (!stillLive()) return;
    console.warn(`[orchestrator] retrying collection of match ${matchId}`);
    if (await orchestrator.finishMatch(matchId) === 'not_ended') return;
  }
  if (!stillLive()) return;

  // Out of retries. Leaving the match 'live' was the old behaviour and it pins
  // the box forever, because nothing can ever find it again: the plugin's
  // Timer_Heartbeat emits for any state that is not MS_None and MS_Ended
  // qualifies, so an ended-but-uncollected match keeps heartbeating and
  // reapOrphanedMatches, which needs heartbeat LOSS, never fires; and
  // reapNoShowMatches matches neither of its rules, because these players did
  // connect and rounds were recorded. Before the web queue that cost a manual
  // cleanup (match 8, 2026-09-11). With it, every later queue pop pends behind
  // the pinned server and the queue is dead.
  //
  // Guarded on state = 'live' so a completion that lands in the same tick as
  // this write is never clobbered. The cause goes in the same write: the dump
  // pull below is an await, and a Discord sync in it would otherwise close
  // the card with no cause and never post the #queue-here line.
  const row = db.prepare('SELECT server_id, token FROM matches WHERE id = ?').get(matchId) as
    { server_id: number | null; token: string | null } | undefined;
  const changed = db
    .prepare("UPDATE matches SET state = 'aborted', abort_cause = 'uncollected', ended_at = datetime('now') WHERE id = ? AND state = 'live'")
    .run(matchId).changes;
  if (changed === 0) return;

  // Collect the dump HERE, before the release, because the release is what
  // destroys it: releaser.release sends sm_pug_abort for this same token and
  // the plugin drops its result on that. This block used to tell the operator
  // to run sm_pug_dump afterwards, which by then answers PUGERR every time, so
  // a case that was recoverable by hand (match 8, 2026-09-11, the incident
  // that motivated these retries) had become guaranteed unrecoverable.
  //
  // Best effort on purpose: a dump we cannot fetch is a worse incident, never
  // a reason to keep the box, since giving up exists precisely so a lost
  // result cannot wedge the queue.
  let dump: string | null = null;
  if (row?.server_id != null && row.token) {
    try {
      dump = await orchestrator.pullDump(row.server_id, row.token);
    } catch (err) {
      console.error(
        `[orchestrator] could not pull the dump for match ${matchId} before releasing:`, err,
      );
    }
  }

  // Loud, and worded as an incident rather than a routine sweep: a played
  // match whose result was lost costs everyone on it their rating movement,
  // and the dump is the only copy. It is inlined below rather than left on the
  // box, so it survives in the log whether or not anyone reaches the server in
  // time, and whether or not the plugin is reloaded first.
  publishAdminEvent({
    kind: 'problem', matchId,
    text: `Match #${matchId} was played but its result could not be collected, so it was aborted with no rating change. ${dump ? 'The dump is in the server log for scripts/recover-match.ts.' : 'The dump could not be collected either.'}`,
  });
  console.error(
    `[orchestrator] INCIDENT: match ${matchId} was played but never collected after ` +
    `${delays.length} retries. It has been aborted and its server released so the queue can ` +
    `move on, which means NO result and NO rating change was recorded. ` +
    (dump
      ? 'Its final dump follows; feed it to scripts/recover-match.ts to close the match by ' +
        `hand.\n${dump}`
      : 'Its dump could NOT be collected either, so there is nothing left to recover from ' +
        'and scripts/recover-match.ts has no input.'),
  );
  // Through the releaser rather than a raw status write, and this is the half
  // that also stops the heartbeat: the releaser clears sv_password AND sends
  // sm_pug_abort for this token, so the plugin drops back to MS_None instead
  // of holding a match nobody is collecting. It also wakes the waiters.
  //
  // Deliberately no clearLive() here, unlike reapOrphanedMatches: the live
  // scratch rows are now the only surviving trace of a match whose
  // authoritative dump was lost, and they cost nothing, since every reader
  // filters on state = 'live'.
  if (row?.server_id != null) releaser.release(row.server_id);
  // Told, not requeued: they played the match out, so putting all eight back
  // at the front of the queue would be a second match nobody asked for.
  noteMatchAborted(db, { matchId, cause: 'uncollected', requeue: false });
}

/** Vite builds web/ to dist/public (see vite.config.ts). In dev the Vite
 *  server owns the browser and proxies here, so this path only matters in
 *  production. */
const STATIC_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'public');

/** The app shell as UTF-8 text, or null when there is no built frontend to serve.
 *
 *  Used by both the SPA fallback and the malformed-URL handler so every page
 *  response reads the exact same file and injects consistent SEO metadata. */
function readShell(): string | null {
  try {
    return readFileSync(join(STATIC_ROOT, 'index.html'), 'utf8');
  } catch {
    return null;
  }
}

/**
 * Whether this is a browser navigating to a page, rather than something
 * asking this server for one of the things it owns.
 *
 * One list, asked by both the SPA fallback and the malformed-URL handler
 * above it: two copies of "what counts as a page" would drift, and the one
 * that drifted would start answering a typo'd endpoint with a 200 full of
 * HTML that fails somewhere much less obvious. Non-GET methods are never a
 * page navigation. The list is what the fallback has always used: a mistyped
 * `/download/...` link still lands on the site's own not-found page rather
 * than a JSON body, which is what somebody following a link from Discord
 * should see.
 */
function isPageRequest(method: string, url: string): boolean {
  if (method !== 'GET' && method !== 'HEAD') return false;
  // /theatre/ is the 3D viewer's static folder (docs/theatre-3d.md). The viewer
  // probes for optional files (a map's .lit.low.glb, its ladders.json, a local
  // bookmark file) and takes any 200 as "there": the app shell for a missing
  // one would be parsed as a glb or as JSON. A missing file there is a 404.
  return !['/api/', '/auth/', '/ws', '/theatre/'].some((prefix) => url.startsWith(prefix));
}

/**
 * Which server a signed PUGBOOK line is from, or null to drop it.
 *
 * A booking command changes box state (the map, the booking's end time) on a
 * captain's say-so, so it is acted on only when the line's signature
 * verified: `meta.serverId` is set by LogAuth (src/logAuth.ts) only in that
 * case, never from the sender's address and port alone, which is the
 * fallback `serverOf` uses for every other kind. An unsigned or badly signed
 * PUGBOOK line is logged once and otherwise ignored.
 */
export function bookingCommandServerId(meta: LogMeta, steamid: string, cmd: string): number | null {
  if (meta.serverId === null) {
    console.warn(`[booking] unsigned PUGBOOK ignored (steamid ${steamid}, cmd ${cmd})`);
    return null;
  }
  return meta.serverId;
}

export async function buildServer(deps: ServerDeps): Promise<FastifyInstance> {
  const app = Fastify({
    logger: false,
    // A URL fastify cannot even parse, which is almost always a percent
    // escape truncated by a paste or a chat client, is refused here, before
    // routing, so the SPA fallback at the bottom of this file never sees it.
    // On a page path that handed the reader a bare 400 JSON body for what is
    // otherwise an ordinary page URL, so the same answer the fallback gives
    // is given here. Everything else is answered exactly as fastify would:
    // this replaces the framework's own handler rather than wrapping it, so
    // the default response is rebuilt rather than inherited.
    frameworkErrors: (err, req, reply) => {
      const e = err as Error & { code?: string; statusCode?: number };
      // The reply handed to this hook is typed against a route that does not
      // exist yet, so its send() accepts nothing; it is an ordinary reply.
      const res = reply as unknown as FastifyReply;
      if (e.code === 'FST_ERR_BAD_URL' && isPageRequest(req.method, req.raw.url ?? '')) {
        const shell = readShell();
        if (shell !== null) {
          const html = injectPageMeta(shell, NOINDEX_SHELL_META, deps.config.publicUrl);
          void res.type('text/html; charset=utf-8').send(html);
          return;
        }
        // No built shell (a checkout that never ran the build, as in the
        // tests): answer as the not-found handler then answers any other page
        // path, which is @fastify/static's own 404 for a missing index.html.
        // (callNotFound would reach fastify's default handler from this hook,
        // not ours.) tests/server.test.ts pins that the two stay the same.
        void res.code(404).type('text/html').send('404 Not Found');
        return;
      }
      const statusCode = e.statusCode ?? 500;
      void res.code(statusCode).send({
        error: STATUS_CODES[statusCode] ?? 'Error',
        code: e.code,
        message: e.message,
        statusCode,
      });
    },
  });

  // Module state rather than a constructor argument: campaignRegistry(db) is
  // called from a dozen places that have no business knowing about the game
  // directory, so this is set once here instead of threaded through all of them.
  setMissionsDirs([deps.config.missionsDir, deps.config.dlc4MissionsDir]);

  // Null unless all five R2 variables are set, which turns the whole offload
  // off: demos then stay on disk and are served from there, exactly as before.
  // Read once here rather than per request so a half-edited .env cannot change
  // behaviour mid-process.
  const r2 = r2FromEnv();
  if (r2) console.log(`[demoOffload] R2 configured: bucket ${r2.bucket}`);
  const campaignZips: CampaignZipDeps | null = deps.campaignZips !== undefined
    ? deps.campaignZips
    : r2 && deps.config.addonsDir
      ? { r2, addonsDir: deps.config.addonsDir, workDir: deps.config.campaignZipDir }
      : null;

  // logger: false above means Fastify's own default error handler is the only
  // thing that would otherwise put err.message on the wire in a 500 body. For
  // a route error that carries an explicit statusCode, that message is a
  // deliberate, deliberately-worded HTTP error and is fine to show. Anything
  // else is a bug, not a chosen response, and its message can carry things
  // that must never reach an anonymous caller: an ENOENT raised while reading
  // a ranked replay carries the absolute path, and that filename contains the
  // match token that seeds the game server's sv_password. Log the real error
  // here, the same way the rest of this codebase reports errors, and send
  // back nothing but a fixed, generic message.
  app.setErrorHandler((err: Error & { statusCode?: number }, _req, reply) => {
    const statusCode = err.statusCode;
    if (typeof statusCode === 'number') {
      reply.code(statusCode).send({
        statusCode,
        error: STATUS_CODES[statusCode] ?? 'Error',
        message: err.message,
      });
      return;
    }
    console.error('[server] unhandled error:', err);
    reply.code(500).send({
      statusCode: 500,
      error: 'Internal Server Error',
      message: 'internal server error',
    });
  });

  // Best effort and never awaited: a Steam outage must not delay boot.
  void backfillPersonas(deps.db, deps.config.steamApiKey, deps.steamFetch)
    .then((n) => { if (n > 0) console.log(`[persona] backfilled ${n} player(s)`); })
    .catch((err) => console.error('[persona] backfill failed:', err));

  // What Steam says about each account, for the admin player page. Without an
  // api key every call below is a no-op, so nothing here is conditional on it.
  const signalDeps: SignalDeps = { db: deps.db, apiKey: deps.config.steamApiKey, fetchFn: deps.steamFetch };
  // Fire and forget, always: a caller is a login or a log event, and neither
  // may wait on Steam or fail because of it. refreshSteamSignals does not
  // throw; the catch is for whatever it has not thought of.
  const refreshSignals = (steamids: string[], opts: Parameters<typeof refreshSteamSignals>[2] = {}): void => {
    void refreshSteamSignals(signalDeps, steamids, opts)
      .catch((err) => console.error('[steamSignals] refresh failed:', err));
  };
  // Same rule as the Twitch poller below: tests inject the fetch and drive the
  // refresh directly, so a timer started for them would only outlive the test.
  const stopSignalRefresh = deps.steamFetch === undefined ? startSteamSignalRefresh(signalDeps) : null;

  await app.register(cookie, { secret: deps.config.cookieSecret });
  // Sliding renewal. After the cookie plugin, whose own onRequest hook is
  // what parses the header this reads. Not on the way out: renewing a
  // session in the same response that clears it would send both cookies.
  const secureCookies = deps.config.publicUrl.startsWith('https://');
  app.addHook('onRequest', async (req, reply) => {
    if (req.url.split('?')[0] === '/auth/logout') return;
    renewSession(req, reply, deps.db, secureCookies);
  });
  const sendPageShell = (url: string, reply: FastifyReply) => {
    const shell = readShell();
    if (shell === null) return reply.code(404).type('text/html').send('404 Not Found');
    const meta = resolvePageMeta(deps.db, url, deps.config.publicUrl);
    const html = injectPageMeta(shell, meta, deps.config.publicUrl);
    return reply.code(meta.statusCode).type('text/html; charset=utf-8').send(html);
  };

  await app.register(websocket);
  // index: false so @fastify/static does not register GET / for raw index.html;
  // our explicit GET / route below serves the SEO-injected app shell instead
  // (without an explicit GET /, @fastify/static returns 403 for the root dir).
  await app.register(fastifyStatic, { root: STATIC_ROOT, index: false });

  app.get('/', async (req, reply) => sendPageShell(req.url, reply));

  app.get('/robots.txt', async (_req, reply) => {
    return reply
      .type('text/plain; charset=utf-8')
      .header('Cache-Control', 'public, max-age=3600')
      .send(buildRobotsTxt(deps.config.publicUrl));
  });

  app.get('/sitemap.xml', async (_req, reply) => {
    return reply
      .type('application/xml; charset=utf-8')
      .header('Cache-Control', 'public, max-age=300')
      .send(buildSitemapXml(deps.db, deps.config.publicUrl));
  });

  const membership = new GuildMembership();
  const presence = new VoicePresence();
  const discordApi: DiscordApi | null = deps.config.discord
    ? deps.discordApi ?? fetchDiscordApi(deps.config.discord)
    : null;
  await app.register(authRoutes, {
    config: deps.config,
    db: deps.db,
    verifyLogin: deps.verifyLogin ?? realVerifyLogin,
    fetchPersona: deps.fetchPersona ?? realFetchPersona,
    refreshSignals: (steamid) => refreshSignals([steamid]),
    discordApi,
    membership,
  });
  await app.register(discordAuthRoutes, {
    config: deps.config, db: deps.db, api: discordApi,
    // The matchmaker is built further down; by the time a request can arrive
    // it exists.
    engaged: () => matchmaker.engagedIds(),
  });

  // Injectable for tests, built from config otherwise. Null when unconfigured,
  // which makes every twitch route 404 rather than half-work.
  const twitchApi: TwitchApi | null = deps.twitchApi !== undefined
    ? deps.twitchApi
    : (deps.config.twitch ? makeTwitchApi(deps.config.twitch) : null);
  await app.register(twitchAuthRoutes, { config: deps.config, db: deps.db, api: twitchApi });

  // Only when Twitch is configured AND a real API exists. Tests inject a fake
  // and drive pollTwitch directly, so a timer started for them would be noise
  // that outlives the test.
  const stopTwitchPoll = deps.twitchApi === undefined && twitchApi
    ? startTwitchPoll(deps.db, twitchApi)
    : null;

  const hub = deps.hub ?? new Hub();
  await app.register(wsRoutes, { hub, db: deps.db });

  // Every ticket mutation and every filing publishes a ticket signal after
  // its commit (phase 2a). Open ticket pages of people who may see that
  // ticket refetch on it; nobody else hears a thing.
  const nudgeTicket = ticketNudger(deps.db, hub);
  const offTicketNudge = subscribeTicketSignals((s) => {
    if (s.kind === 'ticket') nudgeTicket(s.ticketId);
  });
  // Files of removed messages that could not be unlinked last time (a full
  // disk, a permissions fault). Rows only: with none owed this touches nothing.
  purgeRemovedFiles(deps.db, deps.config.ticketAttachmentsDir);

  // With the bot running, the bot's own cards say everything the webhook did
  // (and more), so the webhook would only duplicate them.
  const notify = botEnabled(deps.config) ? () => {} : (msg: string) => notifyDiscord(deps.db, msg);

  // Built unconditionally, not just in the RealOrchestrator branch: the orphan
  // reaper below needs it too, and construction itself dials no rcon.
  // Cycling srcds between matches, for boxes that have it turned on. `quit`
  // rather than ssh and systemctl: every box is supervised, and quit is the
  // one lever that works on all of them, Chicago included, over the rcon we
  // already have. See src/serverRestart.ts.
  const restarter = deps.serverRestarter ?? rconRestarter({
    quit: async (server) => {
      const rcon = new RealRcon({ host: server.host, port: server.rcon_port, password: server.rcon_password });
      try {
        // A failed connect means quit never went out: typed, so the restarter
        // retries it rather than read it as the box dying mid-quit.
        try {
          await rcon.connect();
        } catch (err) {
          throw new QuitNotSentError(err);
        }
        await kickThenQuit(rcon, server.name);
      } finally {
        rcon.close();
      }
    },
    // sm_pug_status, not the engine's `status`: rcon answers as soon as the
    // engine is up, which is before SourceMod has loaded the plugin, and a
    // match set up in that gap would fail on its first sm_pug_match. Seeing
    // the plugin's own STATUS block come back means it is loaded and ready to
    // be handed a match.
    //
    // The body is matched, not merely measured. An rcon response carries
    // whatever is sitting in the console buffer, so the FIRST call after a
    // boot comes back full of unrelated plugin chatter (verified on the local
    // test server 2026-09-21: the first sm_pug_status returned another
    // plugin's bhop table and nothing else). A length check would read that as
    // ready on a box where pug-match had not loaded at all.
    ready: async (server) => {
      const rcon = new RealRcon({ host: server.host, port: server.rcon_port, password: server.rcon_password });
      try {
        await rcon.connect();
        return (await rcon.exec('sm_pug_status')).includes('STATUS state=');
      } finally {
        rcon.close();
      }
    },
  });

  // Writes the active rollout's pug_balance.cfg to a box on release, so the
  // new values land between matches; see src/balanceWriter.ts. Not wired in
  // dev mode, where a release must never write through a real transport.
  // It holds an idle box out of the pool while it writes and counts its
  // players first (humansOn is defined below, called only later). When a
  // hold ends the pending list drains, as it does when a match frees a box.
  // The release engine below holds boxes the same way; the two share one
  // record of whose hold a reserved box is (src/serverHolds.ts).
  let holdFreed: () => void = () => {};
  let pendingSweep: ReturnType<typeof setInterval> | null = null;
  const serverHolds = new ServerHolds();
  const balanceWriter = new BalanceRolloutWriter({
    db: deps.db, transport: deps.balanceTransport, holds: serverHolds,
    humans: (s) => (deps.balanceHumans ?? humansOn)(s), onFreed: () => holdFreed(),
  });
  // The balance watch list as a file pug-match 0.3.14+ reads at map start
  // (sub-project 3). Knobs loaded here for the file only; a broken knobs.json
  // writes nothing, and every box keeps its compiled list.
  let watchKnobs: BalanceKnobs | null = null;
  try { watchKnobs = loadBalanceKnobs(deps.balanceKnobsPath); } catch { watchKnobs = null; }
  // The catalogue's values join the watch list; a broken catalogue only
  // drops them (the knobs.json list still goes out).
  let watchCatalogue: Catalogue | null = null;
  try { watchCatalogue = loadCatalogue(); } catch { watchCatalogue = null; }
  const watchWriter = new BalanceWatchWriter({
    db: deps.db, content: () => (watchKnobs ? renderWatchFile(watchKnobsWithCatalogue(watchKnobs, watchCatalogue)) : null), transport: deps.balanceTransport,
  });
  // Fleet view: read-only readings of every box's managed files.
  const fleetReader = deps.fleetReader ?? new FleetReader({ db: deps.db });
  // Releases (2b): the deploy repo's commits sent to the boxes from the site.
  // Built before the releaser, whose between-matches hook gives a box waiting
  // for a release its turn. The engine refuses every deploy in dev mode.
  const deployRepo = new DeployRepo({ url: deps.config.deployRepoUrl, dir: deps.config.deployRepoDir, keyPath: deps.config.deployRepoKey });
  const humansOn = async (server: ServerRow): Promise<number> => {
    const rcon = new RealRcon({ host: server.host, port: server.rcon_port, password: server.rcon_password });
    try {
      await rcon.connect();
      return parseHumans(await rcon.exec('status'));
    } finally {
      rcon.close();
    }
  };
  // One rcon session per box: pug-match holds no match, and nobody is on it.
  // Only for recoverOfflineServers, which asks boxes with no match on them.
  const idleProbe: IdleProbe = deps.idleProbe ?? (async (server) => {
    const rcon = new RealRcon({ host: server.host, port: server.rcon_port, password: server.rcon_password });
    try {
      await rcon.connect();
      const st = await rcon.exec('sm_pug_status');
      if (!st.includes('STATUS state=')) return null;
      return { idle: /STATUS state=none\b/.test(st), humans: parseHumans(await rcon.exec('status')) };
    } finally {
      rcon.close();
    }
  });
  let offlineSweepBusy = false;
  const sweepOffline = (): void => {
    if (offlineSweepBusy) return;
    offlineSweepBusy = true;
    void recoverOfflineServers(deps.db, releaser, idleProbe)
      .then((freed) => { if (freed.length > 0) hub.broadcast('refresh'); })
      .catch((err) => console.error('[serverRelease] offline recovery failed:', err))
      .finally(() => { offlineSweepBusy = false; });
  };
  const releaseEngine = new ReleaseEngine({
    db: deps.db, blob: (id) => deployRepo.blob(id), writer: deps.releaseWriter, restarter, humans: deps.releaseHumans ?? humansOn,
    releasesDir: deps.config.releasesDir, devMode: deps.config.devMode,
    holds: serverHolds, onFreed: () => holdFreed(),
  });

  // The rcon side of a release lives in src/serverCleaner.ts, where it can be
  // tested against a fake rcon; this only hands it a real client.
  const releaser = new ServerReleaser(deps.db, deps.serverCleaner ?? makeServerCleaner({
    rcon: (server) => new RealRcon({ host: server.host, port: server.rcon_port, password: server.rcon_password }),
    resetMap: () => resetMap(deps.db),
  }), restarter, deps.config.devMode ? null : async (server) => {
    await balanceWriter.writeForRelease(server.id);
    await watchWriter.writeForRelease(server.id);
    await releaseEngine.forRelease(server.id);
  }, { owns: (id) => releaseEngine.ownsRestart(id), after: (id, res) => releaseEngine.afterReleaserRestart(id, res) });

  // Practice server leases (src/practiceLeases.ts). Built next to the
  // releaser because ending a lease IS a release, with a forced restart so no
  // practice cvar reaches the next PUG, and the lease holds its box until
  // that restart settles. Unlike the syncs below it runs in dev mode too: it
  // only ever touches a box somebody leased, and a dev database's servers are
  // disabled or local.
  // One short rcon connection per burst, never one held across the setup's
  // twenty second wait (see src/rcon.ts on turns). Shared by practice leases
  // and staff chat.
  const realServerRcon: LeaseRcon = async (server, commands) => {
    const rcon = new RealRcon({ host: server.host, port: server.rcon_port, password: server.rcon_password });
    try {
      await rcon.connect();
      const out: string[] = [];
      for (const c of commands) out.push(await rcon.exec(c));
      return out;
    } finally {
      rcon.close();
    }
  };
  const practiceLeases = new PracticeLeases({
    db: deps.db,
    publicUrl: deps.config.publicUrl,
    rcon: deps.practiceRcon ?? realServerRcon,
    release: (serverId) => new Promise<boolean>((resolve) => {
      releaser.release(serverId, { restart: true, forceRestart: true }, resolve);
    }),
    // The clean slate before a lease's setup: the same quit-and-wait a
    // release uses, without the release (the lease still holds the box).
    restart: (server) => restarter.restart(server),
    // The releaser's waiters run while the lease still holds the box; the
    // pending-match drain runs again once ended_at is written (as side games).
    freed: () => holdFreed(),
  });
  // A lease that was winding down when this process stopped has its box
  // offline mid-restart; nothing else would ever bring that box back.
  practiceLeases.resume();
  const practiceTick = setInterval(() => { void practiceLeases.tick(); }, PRACTICE_TICK_MS);
  practiceTick.unref();

  // Every enabled box mirrors the website's bans. Built here, next to the
  // releaser, because both are the backend reaching into a game server
  // outside a match; started below once the server list has been reconciled.
  const banSync = new ServerBanSync({
    db: deps.db,
    // Returns the replies: the sweep reads the box's own list (listid) and
    // sends only the difference.
    exec: deps.serverExec ?? (async (server, commands) => {
      const rcon = new RealRcon({ host: server.host, port: server.rcon_port, password: server.rcon_password });
      const replies: string[] = [];
      try {
        await rcon.connect();
        for (const c of commands) replies.push(await rcon.exec(c));
      } finally {
        rcon.close();
      }
      return replies;
    }),
  });

  // Website admins get the same rights on every box. Same replica model as
  // banSync above and the same injected exec, but it writes a file (SourceMod
  // has no console command that adds an admin) and then asks for a reload.
  const adminSync = new ServerAdminSync({
    db: deps.db,
    exec: deps.serverExec ?? (async (server, commands) => {
      const rcon = new RealRcon({ host: server.host, port: server.rcon_port, password: server.rcon_password });
      try {
        await rcon.connect();
        for (const c of commands) await rcon.exec(c);
      } finally {
        rcon.close();
      }
    }),
  });

  // Built whether or not there is a listener to feed it: the admin overview
  // reads its counters either way. See src/logAuth.ts.
  const logAuth = new LogAuth(deps.db, deps.config.logPublicAddress.split(':')[0]);

  // Admin 'problem' events raised during boot, before anything is listening
  // on the admin feed (the Discord poster subscribes only once the bot has
  // connected). Posted from onConnected below, once.
  const bootProblems: string[] = [];

  let orchestrator = deps.orchestrator;
  let logListener: LogListener | null = null;
  /** Collects a match whose MATCH_END datagram was lost (src/endWatch.ts).
   *  Built with the real orchestrator; the minute reaper drives its sweep. */
  let endWatch: EndWatch | null = null;
  // Assigned further down, once the bot variable it reads exists: the same
  // forward reference selfStarted uses, null-safe for the same reason.
  let signonDrops: SignonDropNotifier | null = null;
  // Forward reference, same shape as `pending` below: RealOrchestrator's
  // takeHeld and onNoServer close over this before it has a value (the
  // matchmaker, and so SideGames, only exist once this whole block has run),
  // and it is read again once the actual SideGames is built after the
  // matchmaker (or left null in dev mode).
  let sideGamesRef: SideGames | null = null;
  // Set once the matchmaker exists, below; the log listener and the
  // orchestrator are built before it.
  let matchmakerRef: Matchmaker | null = null;
  /** !rq in game or the site's toggle: remember it for the match end, or,
   *  when the match has only just ended, requeue at once. `serverId` pins an
   *  in-game request to the box the match is on; null for the site, which
   *  has already checked who is asking. */
  const onRequeueRequest = (matchId: number, steamid: string, on: boolean, serverId: number | null): RequeueResult => {
    if (!seasonOneLive(deps.db)) return { ok: false, error: 'requeue starts with Season 1' };
    const m = requeueMatchFor(deps.db, matchId, steamid, serverId);
    if (!m) return { ok: false, error: 'not on a live queue match' };
    setRequeue(deps.db, matchId, steamid, on);
    let r: RequeueResult = { ok: true };
    if (on && m.state === 'completed' && matchmakerRef) r = matchmakerRef.requeueOne(steamid, matchId);
    hub.broadcast('refresh');
    return r;
  };
  // Forward reference, same shape again: the booking runner is built near the
  // end of buildServer, and the orchestrator hands it each finished booking
  // game. Null until then, so an early call no-ops.
  let bookingRunnerRef: BookingRunner | null = null;
  // Forward reference again (tournaments plan T3b): the series engine is
  // built after the booking runner, whose tournament hooks and the
  // match_start line below reach it through this. Null until then.
  let seriesRef: SeriesEngine | null = null;
  if (!orchestrator) {
    if (deps.config.devMode) {
      orchestrator = new DevOrchestrator();
    } else {
      // Declared before the listener so the message handler can close over it;
      // assigned just below, once the orchestrator it needs exists.
      let selfStarted: SelfStartedMatches | null = null;
      // Which server row a datagram belongs to. The server whose secret
      // signed the line, when one did: that cannot be forged or confused.
      // Otherwise address AND port, because two srcds on one machine share an
      // address (Riverside #3 and #4).
      const serverOf = (source: string, meta: LogMeta): number | null =>
        meta.serverId ?? resolveServerBySource(deps.db, source, feedHost, meta.port);
      const balanceAssembler = new BalanceAssembler();
      // A missing or invalid balance/knobs.json must never crash the whole
      // site at boot: it is one small feature's config, not core to serving
      // the app. Guarded here rather than left to throw; balance recording is
      // simply disabled (see the balance_end handler below) until the file is
      // fixed and the process restarted. Deliberately no empty-list fallback:
      // that would change every fingerprint computed while it was in effect.
      let balanceKnobs: BalanceKnobs | null;
      try {
        balanceKnobs = loadBalanceKnobs(deps.balanceKnobsPath);
      } catch (err) {
        console.error(
          `[balance] failed to load balance knobs from ${deps.balanceKnobsPath ?? BALANCE_KNOBS_PATH}, ` +
          'balance patch recording is disabled until this is fixed:', err,
        );
        balanceKnobs = null;
      }
      // Bring stored fingerprints in line with the versionless/ignored lists
      // just loaded, before the first sighting can hash against them. Here,
      // not in openDb, because this is the one place the knobs are known.
      if (balanceKnobs) {
        try {
          refingerprintPatches(deps.db, balanceKnobs.versionless, effectiveIgnored(deps.db, balanceKnobs.ignored), (e) => bootProblems.push(e.text));
        } catch (err) {
          console.error('[balance] refingerprinting patches failed:', err);
        }
      }
      const liveMatchRow = (token: string) =>
        deps.db.prepare("SELECT id, server_id FROM matches WHERE token = ? AND state = 'live'")
          .get(token) as { id: number; server_id: number | null } | undefined;
      // A call's card names the map it happened on. Keyed off the packet's own
      // server id (serverOf's result), not the plugin-reported ev.matchId,
      // which is the plugin's own tracked match and can be stale. Same join
      // getLiveMatches (liveView.ts) uses to pair a server with its live
      // match's current map, which recordRoundStart keeps current. Only the
      // fallback: the plugin names its own map on the line, which also covers
      // a call outside a match; this fills in for an older plugin.
      const currentMapOf = (serverId: number | null): string | null => {
        if (serverId === null) return null;
        return (deps.db.prepare(
          `SELECT l.current_map AS currentMap FROM matches m
             JOIN match_live l ON l.match_id = m.id
            WHERE m.server_id = ? AND m.state = 'live'
            ORDER BY m.id DESC LIMIT 1`,
        ).get(serverId) as { currentMap: string | null } | undefined)?.currentMap ?? null;
      };
      // Per listener, so tests that build several servers do not share it.
      const noTankWatch = new NoTankWatch();
      // One collection per match at a time, whoever asks: the MATCH_END line
      // or endWatch noticing the plugin ended a match whose line was lost.
      const collecting = new Set<number>();
      const collectMatch = (matchId: number): void => {
        if (collecting.has(matchId)) return;
        collecting.add(matchId);
        forgetLiveWin(matchId);
        void finishWithRetry(deps.db, orchestrator as RealOrchestrator, matchId, releaser)
          .finally(() => { collecting.delete(matchId); hub.broadcast('refresh'); });
      };
      endWatch = deps.config.devMode ? null : new EndWatch({
        db: deps.db,
        status: async (server) => {
          const exec = deps.serverExec ?? (async (s: ServerRow, commands: string[]) => {
            const rcon = new RealRcon({ host: s.host, port: s.rcon_port, password: s.rcon_password });
            const replies: string[] = [];
            try {
              await rcon.connect();
              for (const c of commands) replies.push(await rcon.exec(c));
            } finally {
              rcon.close();
            }
            return replies;
          });
          const replies = await exec(server, ['sm_pug_status']);
          return Array.isArray(replies) ? (replies[0] ?? '') : '';
        },
        collect: collectMatch,
      });
      logListener = new LogListener((raw, source, meta) => {
        // One rewrite at the door, before anything reads a SteamID off this
        // event. A player who connects on a second account that has been
        // merged into their main arrives here as the main, so the roster,
        // the stats, the events and the rating all agree without a dozen
        // call sites each remembering to resolve. See src/aliases.ts.
        const ev = canonicalise(deps.db, raw);
        // The two token-less kinds. LogListener has already pinned them to a
        // game server's address. Handled first so nothing below is ever
        // asked for a token they do not have, and guarded so a database error
        // cannot take down the listener that also carries match_end.
        if (ev.kind === 'signon_drop') {
          // The server only picks the wording (custom campaign or modified
          // file); a lookup failure must not lose the drop itself.
          let dropServer: number | null = null;
          try { dropServer = serverOf(source, meta); } catch { /* unknown server */ }
          signonDrops?.onDrop(ev, new Date(), dropServer).catch((err) => console.error('[consistency] failed to record a connect drop:', err));
          return;
        }
        if (ev.kind === 'lilac_flag') {
          // Evidence only, and never on the critical path: a failure here must
          // not take down the listener that also carries match_end.
          try {
            const serverId = serverOf(source, meta);
            const matchId = liveMatchOf(deps.db, serverId, ev.steamid);
            const kind = cheatName(ev.cheat);
            // Rule B (src/aimRules.ts): an aimbot flag with a 60+ degree
            // aim-snap is stored high. Always on.
            const severity = lilacSeverity(kind, ev.banned, ev.reason);
            // Stored whether or not the player is in a live match: unlike an
            // input burst, a LilAC flag is worth keeping in warmup or on a
            // spectator, and there is one row per event rather than thousands.
            const stored = recordIntegrityFlag(deps.db, {
              matchId, serverId, steamid: ev.steamid, source: 'lilac',
              kind, severity,
              detail: ev.reason ? lilacReasonDetail(ev.reason) : '',
            });
            // An aimlock in a ready-up or on an infected player is kept but
            // is not a cheat signal (src/lilacIgnore.ts): no admin alert.
            if (stored && kind === 'aimlock') markIgnoredLilac(deps.db, stored.id);
            if (stored && ignoredOf(deps.db, stored.id) === null) {
              publishAdminEvent({
                kind: 'lilac_flag', steamid: ev.steamid, cheat: kind,
                banned: ev.banned, matchId,
                ...(severity === 'high' ? { bigSnap: ev.reason!.ldelta! } : {}),
              });
            }
          } catch (err) {
            console.error('[lilac] failed to record a flag:', err);
          }
          return;
        }
        if (ev.kind === 'spray_exploit') {
          // A crash spray. The server already blocked it; this is the record
          // of the attempt. Every detection is stored (the plugin reports once
          // per upload and once per spray), but staff hear about a given file
          // from a given player at most once an hour. Never on the critical
          // path, same as LilAC.
          try {
            let serverId: number | null = null;
            try { serverId = serverOf(source, meta); } catch { /* unknown server */ }
            const matchId = serverId === null ? null : liveMatchOf(deps.db, serverId, ev.steamid);
            const detail = `crc=${ev.crc} off=${ev.off} val=${ev.val}`;
            const hourAgo = new Date(Date.now() - 3_600_000).toISOString();
            const announced = deps.db.prepare(
              "SELECT 1 FROM integrity_flags WHERE source = 'spray' AND steamid = ? AND detail LIKE ? AND at > ? LIMIT 1",
            ).get(ev.steamid, `crc=${ev.crc} %`, hourAgo);
            const stored = recordIntegrityFlag(deps.db, {
              matchId, serverId, steamid: ev.steamid, source: 'spray',
              kind: 'crash_spray', severity: 'suspected', detail,
            }, new Date(), { dedupeOnDetail: true });
            if (stored && !announced) {
              publishAdminEvent({ kind: 'spray_exploit', steamid: ev.steamid, crc: ev.crc, matchId, serverId });
            }
          } catch (err) {
            console.error('[spray] failed to record a crash spray:', err);
          }
          return;
        }
        if (ev.kind === 'cvar_flag') {
          // Evidence only, never on the critical path. Stored in or out of a
          // match, like a LilAC flag; the admin channel hears about each act
          // once per player per live match, since the plugin reports every
          // connection and every ready-up. The act rides in detail, after the
          // value, so rows from before it existed read as `live`.
          try {
            const serverId = serverOf(source, meta);
            const matchId = liveMatchOf(deps.db, serverId, ev.steamid);
            const seenThisMatch = matchId !== null && (deps.db.prepare(
              "SELECT detail FROM integrity_flags WHERE source = 'cvar' AND kind = ? AND steamid = ? AND match_id = ?",
            ).all(ev.cvar, ev.steamid, matchId) as { detail: string }[]).some((r) => cvarActOf(r.detail) === ev.act);
            // Deduped on detail too: a `fixed` a few seconds after a `held` is
            // the whole story, not a repeat of it.
            const stored = recordIntegrityFlag(deps.db, {
              matchId, serverId, steamid: ev.steamid, source: 'cvar',
              kind: ev.cvar, severity: 'suspected', detail: `value=${ev.value} act=${ev.act}`,
            }, new Date(), { dedupeOnDetail: true });
            if (stored && matchId !== null && !seenThisMatch) {
              publishAdminEvent({ kind: 'cvar_flag', steamid: ev.steamid, matchId, cvar: ev.cvar, value: ev.value, act: ev.act });
            }
          } catch (err) {
            console.error('[cvarwatch] failed to record a client setting:', err);
          }
          return;
        }
        if (ev.kind === 'input_cap') {
          // Same rules as a burst: evidence only, live matches only, and never
          // allowed to take the listener down.
          try {
            const serverId = serverOf(source, meta);
            // The player's own match, like a burst: two live matches can share
            // a server id while the Riverside boxes share an address.
            const matchId = liveMatchOf(deps.db, serverId, ev.steamid);
            if (matchId === null) return;
            recordInputCap(deps.db, {
              matchId, serverId, steamid: ev.steamid, kind: ev.burstKind, serverTick: ev.serverTick,
            });
          } catch (err) {
            console.error('[inputstats] failed to record a capture cap:', err);
          }
          return;
        }
        if (ev.kind === 'input_stall') {
          // Same rules as a burst: evidence only, live matches only, never on
          // the critical path.
          try {
            const serverId = serverOf(source, meta);
            const matchId = liveMatchOf(deps.db, serverId, ev.steamid);
            if (matchId === null) return;
            const { created } = recordInputStall(deps.db, {
              matchId, serverId, steamid: ev.steamid, serverTick: ev.serverTick, gap: ev.gap, missed: ev.missed,
              cmds: ev.cmds, team: ev.team, cls: ev.cls, lunging: ev.lunging, tickrate: ev.tickrate ?? null,
            });
            if (created) {
              publishAdminEvent({ kind: 'input_flag', steamid: ev.steamid, matchId, signature: 'fakelag', detail: created });
            }
          } catch (err) {
            console.error('[inputstats] failed to record a stall:', err);
          }
          return;
        }
        if (ev.kind === 'si_kill') {
          // The aim rules' raw material (src/aimRules.ts). Same rules as a
          // burst: evidence only, rostered players in a live match only, and
          // never on the critical path.
          try {
            const serverId = serverOf(source, meta);
            const matchId = liveMatchOf(deps.db, serverId, ev.steamid);
            if (matchId === null) return;
            recordSiKill(deps.db, {
              matchId, serverId, steamid: ev.steamid, weapon: ev.weapon, headshot: ev.headshot,
              dist: ev.dist, pre: ev.pre, back: ev.back, victimClass: ev.victimClass,
            });
          } catch (err) {
            console.error('[aim] failed to record an SI kill:', err);
          }
          return;
        }
        if (ev.kind === 'input_burst') {
          // Evidence only, and never on the critical path: a failure here must
          // not take down the listener that also carries match_end.
          try {
            const serverId = serverOf(source, meta);
            const matchId = liveMatchOf(deps.db, serverId, ev.steamid);
            // Rostered players in a live match only: a burst that belongs to
            // no match is not evidence about a ranked game, and storing warmup
            // and spectators would grow the table for nothing. Dropped rather
            // than stored with a null match.
            if (matchId === null) return;
            const stored = recordInputBurst(deps.db, {
              matchId, serverId, steamid: ev.steamid, kind: ev.burstKind, weapon: ev.weapon,
              airPresses: ev.airPresses, groundTicks: ev.groundTicks,
              serverTick: ev.serverTick, clientTick: ev.clientTick, intervals: ev.intervals,
              wire: ev.wire, serverSpan: ev.serverSpan, holds: ev.holds, tickrate: ev.tickrate ?? null,
            }, inputThresholds(deps.db));
            // `detections` names a signature only on the burst that completed
            // its repeat count, so this posts once per player, match and
            // signature however many bursts qualify afterwards.
            for (const { signature, note } of stored.created) {
              // A scroll wheel bind is allowed; the file keeps the row, the
              // admin channel does not need telling.
              if (isWheel(note)) continue;
              publishAdminEvent({
                kind: 'input_flag', steamid: ev.steamid, matchId, signature,
                detail: `repeated across separate ${ev.burstKind} bursts this match; holds: ${note}`,
              });
            }
          } catch (err) {
            console.error('[inputstats] failed to record an input burst:', err);
          }
          return;
        }
        if (ev.kind === 'say' || ev.kind === 'name' || ev.kind === 'staff_in' || ev.kind === 'staff_sent') {
          // Same guard as SIGNON_DROP's dropServer above: a lookup failure
          // must not lose the line, and must not take down the listener that
          // also carries match_end. handleConduct and handleServerChatEvent
          // both accept a null server.
          let sid: number | null = null;
          try { sid = serverOf(source, meta); } catch { /* unknown server */ }
          // Conduct alerts first, then the staff chat store. Neither is on
          // the critical path: a failure here must not take down the
          // listener that also carries match_end.
          if (ev.kind === 'say' || ev.kind === 'name') {
            try {
              const post = handleConduct(deps.db, ev, sid);
              // The player hears once per staff post (src/conductNotice.ts),
              // in the background: the box may be slow or gone.
              if (post) {
                void sendConductNotice(deps.db, deps.chatRcon ?? realServerRcon, post,
                  () => hub.sendTo('server_chat', (id) => isActiveStaff(deps.db, id)));
              }
            } catch (err) {
              console.error('[conduct] failed to check a line:', err);
            }
          }
          // Name history. Every name is kept as the player's latest, and
          // counted against their match when they are rostered in a live
          // one on this server (src/playerNames.ts).
          if (ev.kind === 'name') {
            try {
              noteInGameName(deps.db, ev.steamid, ev.name, liveMatchOf(deps.db, sid, ev.steamid));
            } catch (err) {
              console.error('[playerNames] failed to record a name:', err);
            }
          }
          try {
            handleServerChatEvent(deps.db, ev, sid, () => hub.sendTo('server_chat', (id) => isActiveStaff(deps.db, id)));
          } catch (err) {
            console.error('[serverchat] failed to store a line:', err);
          }
          return;
        }
        if (ev.kind === 'call') {
          // In-game /mod calls. Never on the critical path: a failure here
          // must not take down the listener that also carries match_end.
          try {
            const sid = serverOf(source, meta);
            handleModCall(deps.db, ev, sid, { adminSteamIds: deps.config.adminSteamIds, map: ev.map ?? currentMapOf(sid) });
          } catch (err) {
            console.error('[modcall] failed to handle a call:', err);
          }
          return;
        }
        if (ev.kind === 'requeue') {
          // !rq in game (src/matchRequeue.ts). Same guard as the lines
          // around it.
          try {
            const sid = serverOf(source, meta);
            if (sid !== null) onRequeueRequest(ev.matchId, ev.steamid, ev.on, sid);
          } catch (err) {
            console.error('[requeue] failed to handle !rq:', err);
          }
          return;
        }
        if (ev.kind === 'side') {
          try { sideGamesRef?.onLog(ev); } catch (err) { console.error('[sidegame] log line failed:', err); }
          return;
        }
        if (ev.kind === 'player_net') {
          // Cosmetic-adjacent and never on the critical path: a failure here
          // must not take down the listener that also carries match_end.
          try {
            const ipHash = recordPlayerNet(deps.db, ev);
            if (ipHash) checkConnection(deps.db, ev.steamid, ipHash);
          } catch (err) {
            console.error('[networks] failed to record a connect address:', err);
          }
          return;
        }
        if (ev.kind === 'sourcetv') {
          try {
            const sid = serverOf(source, meta);
            if (sid !== null) onSourceTv(deps.db, sid, ev);
          } catch (err) {
            console.error('[sourcetv] failed to record:', err);
          }
          return;
        }
        if (ev.kind === 'booking_cmd') {
          try {
            const sid = bookingCommandServerId(meta, ev.steamid, ev.cmd);
            if (sid !== null) bookingRunnerRef?.onCommand(sid, ev.steamid, ev.cmd, ev.arg);
          } catch (err) {
            console.error('[booking] command line failed:', err);
          }
          return;
        }
        if (ev.kind === 'entered') {
          try {
            signonDrops?.onEntered(ev.steamid);
          } catch (err) {
            console.error('[consistency] failed to record an entry:', err);
          }
          return;
        }
        if (isDataFeedEvent(ev)) {
          // pug-match's data feeds (src/dataFeeds.ts): funnel, downs, round
          // flow, SI lives. Staff-side data only; a funnel stage nudges the
          // admin live board. Same guard as the lines around it.
          try {
            if (recordDataFeed(deps.db, ev)) hub.broadcast('refresh');
          } catch (err) {
            console.error('[datafeeds] failed to record', ev.kind, err);
          }
          return;
        }
        if (ev.kind === 'look') {
          // l4d_nightmode's look for the round (src/mapLooks.ts). Same guard
          // as the chat lines: an unknown source must not take down the
          // listener that also carries match_end.
          try {
            const sid = serverOf(source, meta);
            if (sid !== null) recordLook(deps.db, sid, ev);
          } catch (err) {
            console.error('[looks] failed to record a look:', err);
          }
          return;
        }
        if (ev.kind === 'match_end') {
          noTankWatch.forget(ev.token);
          const row = deps.db.prepare('SELECT id FROM matches WHERE token = ?').get(ev.token) as { id: number } | undefined;
          // pug-match 0.3.53 scoring= is NOT stored from here: MATCH_END is a
          // UDP line that may be forged. The dump's END line, read over rcon
          // at completion, is the only source (src/matchResult.ts).
          // 'refresh' once collection settles: browsers no longer refetch the
          // queue state on 'live' (web/src/hooks/useLiveState.ts), and the
          // match leaving 'live' changes what /api/state shows its roster.
          if (row) collectMatch(row.id);
          return;
        }
        if (ev.kind === 'abandon') {
          // Ends a match and bans someone, so it is handled here with the
          // result path rather than in the cosmetic feed below. handleAbandon
          // confirms over rcon before acting.
          const orch = orchestrator as RealOrchestrator;
          void handleAbandon(
            {
              db: deps.db, releaser,
              confirm: (serverId, steamid) => orch.confirmAbandon(serverId, steamid),
              // Owner ruling 2026-10-10: a decided match ends with the leader
              // winning, collected exactly as a MATCH_END would be.
              endDecided: (serverId, token, steamid) => orch.endDecidedAbandon(serverId, token, steamid),
              // 'refresh' once collection settles, like the MATCH_END path:
              // the decided match leaving 'live' changes its roster's state.
              // Through collectMatch, so endWatch seeing the same ended
              // match cannot start a second collection beside this one.
              finish: (matchId) => collectMatch(matchId),
            },
            ev.token, ev.steamid,
          ).then((id) => { if (id !== null) hub.broadcast('refresh'); })
            .catch((err) => console.error('[abandon] failed:', err));
          return;
        }
        if (ev.kind === 'leave' || ev.kind === 'return') {
          // The live board's view of who is missing. Guarded like everything
          // here that is not the result path: a database error must not take
          // down the listener that also carries match_end.
          try {
            const change = recordPresenceLine(deps.db, ev);
            if (change?.changed) hub.broadcast('refresh');
            // The plugin released a hold at its ceiling. Announced only on the
            // held to not held transition, so whichever of this line and the
            // sweep below gets there first is the one that speaks.
            if (change?.holdReleased && ev.kind === 'leave' && ev.auto) {
              publishAdminEvent({ kind: 'clock', what: 'hold_expired', steamid: ev.steamid, matchId: change.matchId, remainingS: ev.remaining });
            }
          } catch (err) {
            console.error('[presence] failed to record', ev.kind, err);
          }
          return;
        }
        if (ev.kind === 'gg') {
          // A record of !gg attempts. Never on the result path: the forfeit
          // itself arrives as MATCH_END like any other end.
          try {
            const { kind: _k, ...line } = ev;
            recordGgLine(deps.db, line);
          } catch (err) {
            console.error('[gg] failed to record a vote line:', err);
          }
          return;
        }
        if (ev.kind === 'sub_request') {
          // A captain's !sub on a tournament box (plan T3c): the series engine decides and answers on the box.
          seriesRef?.subRequested(ev.token, ev.by, ev.out, ev.in, ev.emergency === true).catch((err) => { console.error('[series] sub request failed:', err); });
          return;
        }
        if (ev.kind === 'admin_pause') {
          try { seriesRef?.adminPauseLine(ev.token, ev.on, ev.by, ev.cause); } catch (err) { console.error('[series] admin pause line failed:', err); }
          return;
        }
        if (ev.kind === 'tech') {
          // A technical pause on a tournament box (plan T5): the match log, the room, the desk.
          try { seriesRef?.techLine(ev.token, ev); } catch (err) { console.error('[series] TECH line failed:', err); }
          return;
        }
        if (ev.kind === 'problem') {
          // The plugin could not do part of a teardown (today: the game never
          // unpaused). The match is already aborted; this is for the admin
          // channel, so someone knows the box may need a hand.
          const row = deps.db.prepare('SELECT id FROM matches WHERE token = ?').get(ev.token) as { id: number } | undefined;
          publishAdminEvent({ kind: 'problem', matchId: row?.id, text: problemText(ev.code, row?.id ?? null) });
          return;
        }
        if (ev.kind === 'match_create' || ev.kind === 'match_roster' || ev.kind === 'match_create_end') {
          // SelfStartedMatches keeps the sender of a burst's first line as an
          // opaque string and hands it back to resolveServerId below, so the
          // port, and the server a signature named, ride along inside it.
          selfStarted?.handle(ev, `${source}|${meta.port}|${meta.serverId ?? ''}`);
          // A roster line for a match that is already live is a sub being put
          // on a team, in game by definition, and the plugin sends no connect
          // event for them. During the opening burst the match is not live
          // yet, so this stays quiet and MATCH_START does the whole roster.
          // Guarded like everything else here that is not the result path.
          if (ev.kind === 'match_roster') {
            try {
              const rostered = deps.db.prepare(
                `SELECT m.id FROM matches m JOIN match_players mp ON mp.match_id = m.id
                  WHERE m.token = ? AND m.state = 'live' AND mp.player_id = ?`,
              ).get(ev.token, ev.steamid) as { id: number } | undefined;
              if (rostered) refreshSignals([ev.steamid], { sharing: true, matchId: rostered.id, freshMs: 60 * 60 * 1000 });
              // The roster line carries the name the sub is playing under,
              // and no PUGNAME connect follows it. Only for a row that
              // exists: a refused roster line names nobody we rostered.
              if (rostered) noteInGameName(deps.db, ev.steamid, ev.name, rostered.id);
            } catch (err) {
              console.error('[steamSignals] could not check a late joiner:', err);
            }
          }
          return;
        }
        // Spectator feed. Cosmetic by design, so a throw here must never take
        // down the listener that also carries match_end.
        try {
          if (ev.kind === 'match_start') {
            recordMatchStart(deps.db, ev.token, ev.map);
            // Everyone has readied up, so everyone rostered is in game: the one
            // moment the Family Sharing question means anything, and the point
            // at which a ban elsewhere is worth an admin's attention.
            const started = deps.db.prepare("SELECT id FROM matches WHERE token = ? AND state = 'live'")
              .get(ev.token) as { id: number } | undefined;
            if (started) {
              const roster = deps.db.prepare('SELECT player_id FROM match_players WHERE match_id = ?')
                .all(started.id) as { player_id: string }[];
              refreshSignals(roster.map((r) => r.player_id), { sharing: true, matchId: started.id });
              // T3b: the first game of a tournament match going live makes the match live.
              seriesRef?.gameStarted(started.id);
            }
          }
          else if (ev.kind === 'heartbeat') {
            recordHeartbeat(deps.db, ev.token);
            // The heartbeat repeats the phase so a lost PHASE datagram is
            // corrected within thirty seconds; recordPhase treats a repeat
            // as confirmation and does not restart anything.
            if (ev.phase) recordPhase(deps.db, ev.token, ev.phase);
            // Demos are also scanned here, not only on MAP_RESULT. A map's
            // demo is not closed until the NEXT map's tv_record replaces it,
            // so at MAP_RESULT time it is still the newest file and is
            // excluded as in-progress: scanning only there meant map N's demo
            // appeared one whole map late. The heartbeat is every 30s and a
            // readdir is cheap, so it picks the demo up shortly after the next
            // map loads.
            const hb = deps.db.prepare("SELECT id FROM matches WHERE token = ? AND state = 'live'")
              .get(ev.token) as { id: number } | undefined;
            if (hb) {
              recordMatchDemos(deps.db, hb.id, ev.token, deps.config.demoDir,
                { excludeInProgress: true });
            }
          }
          else if (ev.kind === 'player' && ev.event === 'connect') {
            recordPlayerConnect(deps.db, ev.token, ev.steamid);
            // A 'refresh' on top of the 'live' every feed line ends with: the
            // admin board listens for refresh only, because 'live' fires ten
            // times a second. Only a real change, so the connect pulse of a map
            // change wakes nobody.
            if (recordPresenceLine(deps.db, ev)?.changed) hub.broadcast('refresh');
            // The plugin emits this from OnClientPostAdminCheck, which only
            // fires once the client is fully in game, so it is an entry too.
            // The engine's own "entered the game" line normally gets here
            // first; this is the second chance when that datagram was lost.
            signonDrops?.onEntered(ev.steamid);
            // Covers whoever the match-start pass cannot: a late joiner, and a
            // reconnect on a different copy of the game. Someone checked
            // within the hour is only asked whose copy they are playing on.
            const joined = deps.db.prepare("SELECT id FROM matches WHERE token = ? AND state = 'live'")
              .get(ev.token) as { id: number } | undefined;
            if (joined) refreshSignals([ev.steamid], { sharing: true, matchId: joined.id, freshMs: 60 * 60 * 1000 });
          }
          else if (ev.kind === 'live_stat') recordLiveStat(deps.db, ev.token, ev.steamid, ev.stats);
          else if (ev.kind === 'tank_done') {
            liveHudStore.recordTank(ev.token, ev.recap);
            return;
          }
          else if (ev.kind === 'witch_done') {
            liveHudStore.recordWitch(ev.token, ev.recap);
            return;
          }
          else if (ev.kind === 'live_hud') {
            // Caster studio only, in memory (src/cast/liveHud.ts). Every 2 s
            // per live match, and nothing public changed: no broadcast.
            const hm = liveMatchRow(ev.token);
            const rip = hm ? roundInProgress(deps.db, hm.id) : null;
            liveHudStore.record(ev.token, ev.line, Date.now(), rip ? { ordinal: rip.ordinal, half: rip.half } : null);
            const noTank = hm ? noTankWatch.hud(ev.token, ev.line.prog, ev.line.tank, Date.now()) : null;
            if (hm && noTank) publishAdminEvent({ kind: 'problem', matchId: hm.id, text: noTankText(hm.id, noTank), link: { label: 'Live board', path: `/admin/live?live=${hm.id}` } });
            return;
          }
          else if (ev.kind === 'live_event') {
            recordLiveEvent(deps.db, ev.token, ev);
            noTankWatch.event(ev.token, ev.event);
          }
          else if (ev.kind === 'chat') recordChat(deps.db, ev.token, ev);
          else if (ev.kind === 'phase') {
            recordPhase(deps.db, ev.token, ev.phase);
            // A map load is the line right after a lost MATCH_END (the plugin
            // moves on to the next map): ask whether the match is over.
            if (ev.phase.state === 'loading') endWatch?.nudge(ev.token);
          }
          else if (ev.kind === 'round_start') {
            recordRoundStart(deps.db, ev.token, ev);
            noTankWatch.roundStart(ev.token, ev.map, ev.half);
            // A replayed half re-sends ROUND_START, and its per-round stats
            // and markers belong to the PREVIOUS attempt, so clear them now
            // that the round row (and its ordinal) is settled.
            const rs = liveMatchRow(ev.token);
            if (rs) resetRoundLines(deps.db, rs.id, currentOrdinal(deps.db, rs.id), ev.half as 1 | 2);
            if (rs) resetRoundFeeds(deps.db, rs.id, currentOrdinal(deps.db, rs.id), ev.half as 1 | 2);
            // The caster studio's opponent mark starts over with the half, and
            // so does the live win chance: the LIVEHUD history, the points
            // made during the half and its stored progress samples all belong
            // to the previous attempt.
            if (rs) {
              const ord = currentOrdinal(deps.db, rs.id);
              liveHudStore.resetReach(ev.token, ord, ev.half);
              // Garnish: a failure here must not skip what follows.
              try { resetLiveWin(rs.id, ord, ev.half); } catch (err) { console.error('[winlive] reset on half restart failed:', err); }
              try { clearProgressSamples(deps.db, rs.id, ord, ev.half); } catch (err) { console.error('[winlive] clearing progress samples failed:', err); }
            }
          }
          else if (ev.kind === 'balance_part') {
            balanceAssembler.part(ev.token, ev.half, ev.part, ev.items, Date.now(), ev.sent);
            return; // nothing visible changed yet; no broadcast
          }
          else if (ev.kind === 'balance_end') {
            const inv = balanceAssembler.end(ev.token, ev.half, ev.parts, ev.items);
            const m = liveMatchRow(ev.token);
            // balanceKnobs is null when balance/knobs.json failed to load at
            // boot (see above); recording is disabled until that is fixed.
            if (!inv || !m || !balanceKnobs) return;
            // The match knows its server; the source address is the fallback
            // (Riverside #3 and #4 share one IP, see resolveServerBySource).
            const serverId = m.server_id ?? serverOf(source, meta);
            const r = recordBalanceSighting(deps.db, {
              matchId: m.id, serverId, half: ev.half,
              inventory: inv, versionless: balanceKnobs.versionless, ignored: effectiveIgnored(deps.db, balanceKnobs.ignored), watch: ev.watch ?? null,
              expectedPatchId: serverId !== null ? expectedPatchFor(deps.db, serverId) : null,
            });
            if (serverId !== null) confirmOnSighting(deps.db, { serverId, matchId: m.id, patchId: r.patchId });
            if (serverId !== null) linkReleaseSighting(deps.db, { serverId, patchId: r.patchId, previousPatchId: r.previousPatchId });
            return;
          }
          else if (ev.kind === 'round_stat' || ev.kind === 'round_stats_end' || ev.kind === 'round_mark') {
            const m = liveMatchRow(ev.token);
            if (!m) return;
            if (ev.kind === 'round_stat') recordRoundStat(deps.db, m.id, ev);
            else if (ev.kind === 'round_stats_end') recordRoundStatsEnd(deps.db, m.id, ev);
            else recordRoundMark(deps.db, m.id, ev);
            return;
          }
          else if (ev.kind === 'ping') {
            // The match's own server, never the source address: the sample is
            // about the route to the box this match is on.
            const m = liveMatchRow(ev.token);
            const server = m?.server_id != null ? getServer(deps.db, m.server_id) : undefined;
            if (!m || !server) return;
            recordPing(deps.db, m.id, roundOrdinal(deps.db, m.id, ev.half), server, ev);
            return;
          }
          else if (ev.kind === 'round_end') {
            recordRoundEnd(deps.db, ev.token, ev);
            // The half is over, so its LIVEHUD progress may now be stored
            // (src/winLive/liveState.ts): never while it was live.
            const pe = liveMatchRow(ev.token);
            if (pe) {
              // Garnish: the replay indexing and the broadcast below must
              // still happen when this fails.
              try {
                const ord = ordinalForRoundEnd(deps.db, pe.id, ev.map);
                writeProgressSamples(deps.db, pe.id, ord, ev.half,
                  liveHudStore.history(ev.token, ord, ev.half), liveHudStore.halfStartedAt(ev.token, ord, ev.half));
              } catch (err) { console.error('[winlive] storing progress samples failed:', err); }
            }
            // A round just closed, so the plugin has finished its replay file.
            // Rounds are the unit here, unlike demos which are per map, so this
            // is the earliest honest moment to index one. excludeOpen skips the
            // half that is already recording. Upserts, so an early scan is
            // corrected by the next one.
            const rr = deps.db.prepare("SELECT id FROM matches WHERE token = ? AND state = 'live'")
              .get(ev.token) as { id: number } | undefined;
            if (rr) {
              recordMatchReplays(deps.db, rr.id, ev.token, deps.config.replayDir,
                { excludeOpen: true });
            }
          }
          else if (ev.kind === 'alt_round') {
            // Shadow scoring: stored, never shown, so nothing to broadcast.
            // Garnish: a failure here must not reach the real round path.
            try { recordAltRound(deps.db, ev.token, ev); }
            catch (err) { console.error('[alt] storing ALT_ROUND failed:', err); }
            return;
          }
          else if (ev.kind === 'round_parts') {
            // pug-match 0.3.51: the half's score parts, for the formula check.
            // Staff-only; recordRoundParts never throws.
            recordRoundParts(deps.db, ev);
            return;
          }
          else if (ev.kind === 'score_note') {
            // pug-match 0.3.53, health-run real mode: staff alert only.
            // recordScoreNote never throws.
            recordScoreNote(deps.db, ev);
            return;
          }
          else if (ev.kind === 'score_check' || ev.kind === 'score_seed') {
            // pug-match 0.3.50: the score keepers compared. Staff-only, so
            // nothing to broadcast; recordScoreCheckLine never throws.
            recordScoreCheckLine(deps.db, ev);
            return;
          }
          else if (ev.kind === 'map_result') {
            recordMapResult(deps.db, ev.token, ev.map, ev.a, ev.b);
            // Score cross-check (src/scoreCheck.ts): alerts staff when the
            // rounds, the players and this result disagree. Mid match it only
            // speaks about data that is all present; runScoreCheck never throws.
            const sc = liveMatchRow(ev.token);
            if (sc) runScoreCheck(deps.db, sc.id, { final: false });
            // MATCH_END rides in the same burst as the last map's result;
            // if it was lost, this is how the match still gets collected.
            endWatch?.nudge(ev.token);
            // A map just ended, so its demo is finished (or about to be, when
            // the next map's tv_record replaces it). Scan now so demos are
            // linkable during the match instead of only at the very end.
            // recordMatchDemos upserts, so a size captured slightly early is
            // corrected by the next scan.
            const row = deps.db.prepare("SELECT id FROM matches WHERE token = ? AND state = 'live'")
              .get(ev.token) as { id: number } | undefined;
            if (row) {
              recordMatchDemos(deps.db, row.id, ev.token, deps.config.demoDir,
                { excludeInProgress: true });
            }
          }
          else return;
          // Same protocol as the rest of the app: broadcast a name, let
          // clients re-fetch. No per-client diffing on the server.
          hub.broadcast('live');
        } catch (err) {
          console.error('[live] failed to record', ev.kind, err);
        }
      });
      // A test realm's lines go nowhere: dropped before the verifier and
      // before every handler above, counted for its admin group only.
      // The feed host read here, not from the const below: a datagram can
      // arrive while listen() is awaited, before that line has run.
      const gateFeedHost = deps.config.logPublicAddress.split(':')[0];
      logListener.setDropGate((address, port) => {
        const realm = testRealmForDatagram(deps.db, address, gateFeedHost, port);
        if (realm === null) return false;
        noteDropped(realm);
        return true;
      });
      logListener.setAuthenticator((input) => logAuth.check(input));
      await logListener.listen(deps.config.logListenPort);
      // pending is declared before the orchestrator it depends on and assigned
      // after: the same forward-reference the selfStarted callback above uses,
      // including the null default and optional call so a read before
      // assignment no-ops instead of throwing. Nothing today can reach
      // onNoServer before pending is assigned (every statement in between is
      // synchronous), but the null-safe form keeps a future await inserted in
      // that stretch from turning this into a crash instead of a silent no-op.
      let pending: PendingMatches | null = null;
      orchestrator = new RealOrchestrator({
        db: deps.db,
        listener: logListener,
        logPublicAddress: deps.config.logPublicAddress,
        releaser,
        notify,
        demoDir: deps.config.demoDir,
        replayDir: deps.config.replayDir,
        // Ranked always wins: a PUG with no box takes one back from practice
        // (the newest lease, after a 60 second warning in game). The pending
        // list then gets it when the lease's release frees the box.
        onNoServer: (id) => { pending?.add(id); practiceLeases.needServer(); sideGamesRef?.needServer(); },
        beforeLive: (rcon) => banSync.pushAll((c) => rcon.exec(c)),
        // A side game's own pop takes the box it is already holding, rather
        // than waiting on a fresh idle one.
        takeHeld: (id, c, runsOn) => sideGamesRef?.takeForMatch(id, c, runsOn) ?? null,
        // A game inside a booking keeps its box; the runner moves the block on.
        onBookingGameEnded: (id) => bookingRunnerRef?.onGameEnded(id),
        requeueAfterMatch: (id) => {
          const r = matchmakerRef?.requeueAfterMatch(id) ?? new Map();
          if (r.size > 0) hub.broadcast('refresh');
          return r;
        },
      });

      // Re-arm the listener for matches that were already running when this
      // process started. Registered tokens live only in memory, so without
      // this EVERY restart silently deafens the backend to an in-flight match:
      // no scores, no live stats, no MATCH_END, and the match eventually gets
      // reaped as orphaned despite the game still going. Bit us repeatedly
      // while iterating on 2026-09-11.
      const running = deps.db
        .prepare("SELECT token FROM matches WHERE state = 'live' AND token IS NOT NULL")
        .all() as { token: string }[];
      for (const r of running) logListener.register(r.token);
      if (running.length > 0) {
        console.log(`[server] re-registered ${running.length} in-flight match token(s)`);
      }

      // Same discipline as the token re-registration above: reapOrphanedMatches
      // only ever finds a match that is still 'live', so a crash between the
      // abort write and the release write in a previous run leaves a server
      // stranded non-idle forever with nothing left pointing at it. Boot is
      // the one moment that can self-heal that, since it is not scoped to
      // matches at all.
      // Before the reconcile: a box a release held mid-write or mid-restart
      // is 'reserved' with no match, which the reconcile would make idle.
      // The boxes recover holds again for their lost restart are kept out of
      // it by id.
      const releaseHeld = deps.config.devMode ? [] : releaseEngine.recover();
      const stranded = reconcileServers(deps.db, releaser, releaseHeld);
      if (stranded.length > 0) {
        console.log(`[server] reconciled ${stranded.length} stranded server(s) at boot`);
      }
      // A box this process's predecessor took offline for its after-match
      // restart and never got to flip back (the reaper sweep repeats this).
      // Behind the releases above, so it never probes a box they are cleaning.
      if (!deps.config.devMode) void releaser.settled().then(sweepOffline);

      // Rebuilt from state='configuring' rather than trusted to survive in
      // memory: the same class of bug already deafened in-flight matches once
      // (see the token re-registration above), and a deploy while a match is
      // waiting on a box must not strand it. Registered after reconcileServers
      // so a server it just freed can drain straight into a waiting match.
      // 'refresh' once setup settles, for the same reason as in the
      // matchmaker: the connect block appears when the match goes live.
      pending = new PendingMatches(deps.db, (id) => (orchestrator as RealOrchestrator).setupMatch(id)
        .finally(() => hub.broadcast('refresh')));
      pending.rebuildFromDb();
      releaser.onFreed(() => pending.drain());
      holdFreed = () => pending?.drain();
      // Drain once at boot, because the pending list is otherwise driven
      // entirely by servers being freed and an already-idle box frees nothing:
      // a match that was waiting when the process died and an idle server
      // sitting next to it would never meet, and the match would sit
      // 'configuring' forever, which hasOpenMatch counts, locking its eight
      // players out of the queue. This is also the path an operator takes when
      // Step 1 of the runbook tells them to set a server back to idle by hand.
      //
      // Sequenced behind the reconcile above rather than fired synchronously
      // alongside it: this drain calls setupMatch, which dials
      // `sv_password "pug_..."`, and reconcileServers has rcon sessions of its
      // own in flight clearing that same cvar. Run concurrently the clear can
      // land last and leave a recovered ranked match sitting unpassworded.
      // Not awaited, so an unreachable box delays only the drain, not boot.
      void releaser.settled().then(() => pending.drain());
      // And a sweep every 30 s, for a box that becomes claimable without being
      // freed: enabled=1 set by hand or by the admin panel, a hold ending
      // without its callback. Match 1346 (2026-11-30) waited on five enabled,
      // idle boxes until the site was restarted.
      pendingSweep = setInterval(() => pending?.sweep(), PENDING_SWEEP_MS);
      pendingSweep.unref();

      // Day one is a single game server, so the self-start burst is admitted
      // from each known server's address and adopted onto the first server row.
      // When there is more than one box this must key on rinfo.address instead.
      const servers = deps.db.prepare('SELECT id, host FROM servers ORDER BY id').all() as Array<{
        id: number;
        host: string;
      }>;
      // Two different addresses, and conflating them breaks one or the other.
      // servers.host is where WE dial rcon (srcds binds rcon to its public IP,
      // not loopback, so this is the public IP even for a server on this box).
      // The datagram source is decided by where we told srcds to send, i.e. the
      // host half of logPublicAddress: a loopback target is sourced from
      // 127.0.0.1, not from the public IP. Allow both.
      for (const s of servers) logListener.allowMatchCreateFrom(s.host);
      const feedHost = deps.config.logPublicAddress.split(':')[0];
      if (feedHost) logListener.allowMatchCreateFrom(feedHost);
      logListener.allowMatchCreateWhen((address) => isKnownServerAddress(deps.db, address, feedHost));
      selfStarted = new SelfStartedMatches({
        db: deps.db,
        listener: logListener,
        resolveServerId: (key) => {
          const [address, port, signedBy] = key.split('|');
          if (signedBy) return Number(signedBy);
          return resolveServerBySource(deps.db, address, feedHost, Number(port));
        },
        setMatchId: (token, matchId, serverId) =>
          (orchestrator as RealOrchestrator).assignMatchId(serverId, token, matchId),
        adminSteamIds: deps.config.adminSteamIds,
        notify,
        adopted: () => hub.broadcast('refresh'),
      });
    }
  }

  const matchmaker = new Matchmaker(deps.db, {
    broadcast: (event) => hub.broadcast(event),
    orchestrator,
    notify,
    queueGate: makeQueueGate(deps.db, deps.config.discord !== null, membership),
    readyGate: makeReadyGate(deps.db, deps.config.discord !== null, presence),
  });
  // Before the bot starts, so restored lobbies keep their Discord cards.
  matchmaker.restore();
  // Every abort path reports to src/matchAborts.ts; this is where the
  // blameless go back to the front of the queue the match came from (by its
  // kind); a match no queue made puts nobody back. The refresh is for the
  // notice, which the abort paths that do not broadcast (the reapers) would
  // otherwise leave unseen until the next unrelated change.
  const offMatchAborts = subscribeMatchAborts((e) => {
    if (e.db !== deps.db) return undefined;
    const mode = queueModeOfMatch(e.db, e.matchId);
    if (mode === null) return [];
    const back = matchmaker.requeueAfterAbort(e.requeueIds, mode);
    hub.broadcast('refresh');
    return back;
  });
  matchmakerRef = matchmaker;
  app.decorate('matchmaker', matchmaker);
  // Side games need a real box to hold (rcon, a forced-restart release), so
  // there is none in dev mode: the route layer already treats a null
  // decoration as "no side game running" (see routes/api.ts). Built only now,
  // after the matchmaker exists (its constructor reads the queue at once) and
  // after reconcileServers has settled server statuses above, so its own
  // recover() (which closes any row left open from a previous boot, through
  // the same releaser) never races that reconcile.
  if (!deps.config.devMode) {
    const sideGames = new SideGames({
      db: deps.db,
      queue: matchmaker,
      rcon: deps.practiceRcon ?? realServerRcon,
      release: (serverId) => new Promise<boolean>((resolve) => {
        releaser.release(serverId, { restart: true, forceRestart: true }, resolve);
      }),
      broadcast: () => hub.broadcast('refresh'),
      // Same drain a practice lease or a held release triggers: a match
      // waiting on a box (PendingMatches) gets another look once this row's
      // ended_at is actually written, not when the release merely settles.
      freed: () => holdFreed(),
    });
    sideGames.recover();
    sideGames.sync();
    sideGamesRef = sideGames;
  }
  app.decorate('sideGames', sideGamesRef);
  // Sweep matches the game server has forgotten. Without it a plugin reload,
  // an srcds restart or a crash leaves a match 'live' forever: permanently
  // "no signal" on the live page, and its server row stuck reserved so no new
  // match can ever claim it.
  /**
   * The integrity analysis, in its own process.
   *
   * Absent without a replay directory: there is nothing to analyse and the
   * panel should say so rather than offer a button that cannot work.
   *
   * Spawned rather than called because the analysis is entirely synchronous
   * and would block this loop, which is also serving HTTP, running the bot and
   * taking the live feed. See src/integrity/job.ts.
   */
  const integrityJobs = deps.config.replayDir
    ? new IntegrityJobs({
      spawn: (mode) => spawn(
        'node_modules/.bin/tsx',
        ['scripts/backfill-integrity.ts', ...(mode === 'pending' ? ['--pending'] : [])],
        { cwd: process.cwd(), env: process.env, stdio: ['ignore', 'pipe', 'pipe'] },
      ),
      busy: () => matchInFlight(deps.db),
    })
    : undefined;

  if (!deps.config.devMode) {
    banSync.start();
    banSync.sweep().catch((err) => console.error('[serverBans] boot sweep failed:', err));
    adminSync.start();
    void adminSync.sync();
    balanceWriter.start();
    void balanceWriter.verifyAll();
    fleetReader.start();
    releaseEngine.start();
    watchWriter.start();
    void watchWriter.sync();
    fleetReader.tick(); // boxes never read, or stale, get read once at boot
  }

  // Early, once-per-loss staff alert for a live match whose heartbeat stopped
  // (match 554). Asks the box once, changes nothing; the reaper below still
  // aborts at ORPHAN_AFTER_MS. Not in dev mode, where no real box exists.
  const serverLostWatch = deps.config.devMode ? null : new ServerLostWatch({
    db: deps.db,
    status: async (server) => {
      const exec = deps.serverExec ?? (async (s: ServerRow, commands: string[]) => {
        const rcon = new RealRcon({ host: s.host, port: s.rcon_port, password: s.rcon_password });
        const replies: string[] = [];
        try {
          await rcon.connect();
          for (const c of commands) replies.push(await rcon.exec(c));
        } finally {
          rcon.close();
        }
        return replies;
      });
      const replies = await exec(server, ['sm_pug_status']);
      return Array.isArray(replies) ? (replies[0] ?? '') : '';
    },
    a2s: a2sInfo,
  });

  /** A win points pass is still running (see the reaper below). */
  let winPointsBusy = false;
  // How long the event loop stalls. While it is stalled nothing drains the
  // log socket, and a stall long enough to overrun its buffer is how log lines
  // were lost (match 1143, 2026-11-12). Logged once a minute, and only when
  // the worst stall is long enough to matter, so the journal names the culprit
  // window instead of leaving it to guesswork.
  const loopDelay = monitorEventLoopDelay({ resolution: 20 });
  loopDelay.enable();
  const reaper = setInterval(() => {
    const worstMs = loopDelay.max / 1e6;
    if (worstMs >= LOOP_STALL_LOG_MS) {
      console.warn(`[eventloop] worst stall ${Math.round(worstMs)} ms in the last minute (p99 ${Math.round(loopDelay.percentile(99) / 1e6)} ms)`);
    }
    loopDelay.reset();
    // Before the orphan reaper, so a match is alerted on while still live.
    if (serverLostWatch) void serverLostWatch.tick();
    try {
      // Measure rounds nothing has looked at. Until this existed the only
      // caller of the analysis anywhere was a hand-run script, so the board
      // went stale the moment a match was played and stayed that way.
      // Refusals here are fine and need no handling: a match in flight or a
      // run already going means the next sweep, a minute later, tries again.
      if (integrityJobs && pendingRoundCount(deps.db) > 0) integrityJobs.start('pending');
    } catch (err) {
      console.error('[integrity] automatic pass failed:', err);
    }
    try {
      // Match-level input signatures run once a match is over.
      // The evader fingerprint check rides the same once-per-ended-match claim,
      // then the chat style check (after it: a press alert for the same
      // person makes the chat post ping).
      for (const d of scanEndedMatches(deps.db, inputThresholds(deps.db), new Date(), undefined,
        (matchId) => { runFingerprintCheck(deps.db, matchId); runChatStyleCheck(deps.db, matchId); })) {
        publishAdminEvent({ kind: 'input_flag', steamid: d.steamid, matchId: d.matchId, signature: d.signature, detail: d.note });
      }
    } catch (err) {
      console.error('[inputstats] end-of-match scan failed:', err);
    }
    try {
      // The aim rules judge whole matches, once each ends (src/aimRules.ts).
      // Empty unless aim_rules is on; log mode still writes the rows.
      for (const f of scanAimMatches(deps.db)) {
        publishAdminEvent({ kind: 'aim_flag', steamid: f.steamid, matchId: f.matchId, rule: f.kind, detail: f.detail });
      }
    } catch (err) {
      console.error('[aim] end-of-match scan failed:', err);
    }
    try {
      // The analysis child stores newcomer flags; telling the mods is ours.
      for (const f of claimNewcomerPosts(deps.db)) {
        publishAdminEvent({ kind: 'newcomer_flag', steamid: f.steamid, matchId: f.matchId, detail: f.detail });
      }
    } catch (err) {
      console.error('[integrity] newcomer post failed:', err);
    }
    // Every live match, every few minutes: has its server ended it unseen?
    if (endWatch) void endWatch.sweep();
    try {
      reapOrphanedMatches(deps.db, releaser);
    } catch (err) {
      console.error('[liveView] reaper failed:', err);
    }
    try {
      // Files pulled from a second game server land after that match ended.
      reindexRecentMatches(deps.db, deps.config.demoDir, deps.config.replayDir);
    } catch (err) {
      console.error('[reindex] sweep failed:', err);
    }
    try {
      liftExpiredBans(deps.db);
    } catch (err) {
      console.error('[admin] ban expiry sweep failed:', err);
    }
    try {
      sweepAppeals(deps.db);
    } catch (err) {
      console.error('[appeals] sweep failed:', err);
    }
    try {
      reapNoShowMatches(deps.db, releaser);
    } catch (err) {
      console.error('[noShow] reaper failed:', err);
    }
    // A box left offline by a lost after-match restart flip, back in the pool
    // once it answers free (src/serverRelease.ts recoverOfflineServers).
    if (!deps.config.devMode) sweepOffline();
    // Balance metrics: a few rounds per minute, one while a match runs
    // (decoding a replay blocks the event loop). History is filled by
    // scripts/backfill-round-metrics.ts.
    try {
      runMetricsPass(deps.db, deps.config.replayDir, { limit: reaperRoundLimit(deps.db) });
    } catch (err) {
      console.error('[metrics] pass failed', err);
    }
    // A finished match's win line during its halves: one match per minute,
    // once its replays are on disk (src/winLive/finishedLine.ts). Never on a
    // page view, and never in the way of recording a result.
    // It yields between halves, and a tick that finds the last one still
    // running skips.
    if (!winPointsBusy) {
      winPointsBusy = true;
      void runWinPointsPass(deps.db, deps.config.replayDir, { limit: 1 })
        .catch((err) => console.error('[win-points] pass failed', err))
        .finally(() => { winPointsBusy = false; });
    }
  }, 60_000);
  reaper.unref();

  // The live board's clocks. Five seconds because the warning it posts is
  // about a countdown measured in tens of seconds; the pass is one indexed
  // read when nobody is dropped, which is nearly always.
  const presenceSweep = setInterval(() => {
    try {
      const events = sweepPresence(deps.db);
      for (const e of events) publishAdminEvent({ kind: 'clock', ...e });
      if (events.length > 0) hub.broadcast('refresh');
    } catch (err) {
      console.error('[presence] sweep failed:', err);
    }
  }, 5_000);
  presenceSweep.unref();

  // A ready-up held up past slow_readyup_ping_minutes with everyone on the
  // server: told to the mod channel once (src/slowReadyup.ts). Fifteen
  // seconds is plenty against a threshold measured in minutes.
  const slowReadyupSweep = setInterval(() => {
    try {
      for (const e of sweepSlowReadyups(deps.db)) {
        const { serverId: _s, ...rest } = e;
        console.log(`[readyup] match ${e.matchId} map ${e.mapOrdinal + 1} half ${e.half}: ${e.waitedS} s with everyone in, pinging staff (not ready: ${e.unready.join(',')})`);
        publishAdminEvent({ kind: 'slow_readyup', ...rest });
      }
    } catch (err) {
      console.error('[readyup] slow ready-up sweep failed:', err);
    }
  }, 15_000);
  slowReadyupSweep.unref();

  // The staff rename digest. Hourly, and takeRenameDigest itself holds it to
  // once a day, so a restart neither skips a day nor posts twice: the last
  // post's time is in the database, not in this timer.
  const renameDigestTimer = setInterval(() => {
    try {
      const players = takeRenameDigest(deps.db);
      if (players) publishAdminEvent({ kind: 'rename_digest', players });
    } catch (err) {
      console.error('[playerNames] rename digest failed:', err);
    }
  }, 60 * 60 * 1000);
  renameDigestTimer.unref();

  // Daily replay prune. Interval rather than cron because there is no
  // scheduler here and the exact hour does not matter: the window is 90 days.
  // unref so the timer never holds the process open in tests.
  const pruneTimer = setInterval(() => {
    pruneReplays(deps.db, deps.config.replayDir, { requireOffloaded: r2 !== null });
    pruneDemos(deps.db, deps.config.demoDir);
  }, 24 * 60 * 60 * 1000);
  pruneTimer.unref();

  // Live replay copies. Every ten minutes, because a finished match's copy is
  // superseded as soon as the pull job lands its final file, and the live
  // directory should not hold a day of rounds for nothing.
  const livePruneTimer = setInterval(() => {
    pruneLiveFilesSafely(deps.db, deps.config.replayLiveDir, deps.config.replayDir, Date.now());
  }, 10 * 60 * 1000);
  livePruneTimer.unref();

  // Demo offload to R2, when it is configured. Hourly rather than daily and on
  // its own timer, because this one RECLAIMS space while the prunes above only
  // stop it growing, and it wants to get ahead of the prune rather than run
  // beside it: a demo already in R2 is one the prune can delete locally without
  // destroying the recording. Bounded per sweep so a backlog does not hold the
  // process; whatever is left is picked up an hour later.
  // Zipped campaign downloads: catch up at startup, then hourly, which retries
  // any zip that failed. Each pass skips campaigns whose zip is current, so a
  // quiet hour costs one small query. Only for the real deps: a test that
  // injects its own drives sweepCampaignZips itself.
  if (campaignZips && deps.campaignZips === undefined) {
    void sweepCampaignZips(deps.db, campaignZips);
    setInterval(() => { void sweepCampaignZips(deps.db, campaignZips); }, 60 * 60 * 1000).unref();
  }

  if (r2) {
    const offloadTimer = setInterval(() => {
      void sweepDemos(deps.db, r2, deps.config.demoDir, { deleteLocal: true })
        .catch((err) => console.error('[demoOffload] sweep failed:', err));
      void sweepReplays(deps.db, r2, deps.config.replayDir)
        .catch((err) => console.error('[replayOffload] sweep failed:', err));
    }, 60 * 60 * 1000);
    offloadTimer.unref();
    app.addHook('onClose', async () => { clearInterval(offloadTimer); });
  }

  // Plus one run shortly after boot. The interval alone means a box that is
  // redeployed or restarted more often than once a day never prunes at all,
  // which is exactly the disk-fill this code exists to prevent. Delayed so it
  // does not compete with startup, and unref'd for the same reason as above.
  // pruneReplays catches everything internally; the try is belt and braces,
  // because an escaping throw inside a timer callback would take the process
  // down rather than merely skip a prune.
  const pruneOnBoot = setTimeout(() => {
    if (r2) {
      void sweepReplays(deps.db, r2, deps.config.replayDir)
        .catch((err) => console.error('[replayOffload] sweep failed:', err));
    }
    try {
      pruneReplays(deps.db, deps.config.replayDir, { requireOffloaded: r2 !== null });
      pruneDemos(deps.db, deps.config.demoDir);
    } catch (err) {
      console.error('[replay] startup prune failed:', err);
    }
  }, 30_000);
  pruneOnBoot.unref();

  // The Discord bot. Not awaited: logging in takes seconds and the website
  // must never wait on, or fail because of, Discord.
  let bot: RunningBot | null = null;
  let adminFeed: AdminFeedPoster | null = null;
  let modCalls: ModCallPoster | null = null;
  let weekly: WeeklyPoster | null = null;
  let skeetStreaks: SkeetStreakPoster | null = null;
  let newsPoster: NewsPoster | null = deps.newsTransport
    ? new NewsPoster({ db: deps.db, transport: deps.newsTransport, publicUrl: deps.config.publicUrl, tickMs: 0 })
    : null;
  let ticketSync: TicketSync | null = null;
  let ticketMirror: TicketMirror | null = null;
  let reportButton: ReportButton | null = null;
  let appealSync: AppealSync | null = null;
  let appealButton: AppealButton | null = null;
  let reporterChats: ReporterChats | null = null;
  let standinsRef: Standins | null = null;
  let scrimPoster: ScrimPoster | null = null;
  // Only where a real listener exists to feed it. `bot` is read per drop,
  // because the bot logs in some seconds after this line runs, and stays null
  // for good when Discord is not configured: drops are then stored and shown
  // to admins on the site, and nobody is DMed.
  if (logListener) {
    signonDrops = new SignonDropNotifier({
      db: deps.db,
      publicUrl: deps.config.publicUrl,
      dm: () => {
        const transport = bot?.transport;
        return transport ? (userId, payload) => transport.dm(userId, payload) : null;
      },
    });
  }
  // Someone who linked before joining the server is let in the moment they join.
  membership.onAdd((userId) => {
    void onGuildMemberAdd(
      deps.db, userId,
      discordApi ? (steamid) => applyGate(deps.db, discordApi, steamid) : null,
      () => hub.broadcast('refresh'),
    ).catch((err) => console.error('[discord] member add handling failed:', err));
  });
  // Someone who readied and then left voice has to press Ready again, so a
  // match never starts with a player outside voice. Only bites during a ready
  // check: unready() is a no-op once the vote is running or for anyone not in
  // a lobby, and the gate itself decides whether voice is required.
  presence.onLeave((userId) => {
    const p = playerByDiscordId(deps.db, userId);
    if (p && matchmaker.readyBlock(p.steamid)) matchmaker.unready(p.steamid);
  });
  // The other direction: someone held at Ready by the voice gate who joins
  // voice should see the button come alive without reloading. Only for a
  // lobby member, so ordinary voice traffic wakes nobody.
  presence.onJoin((userId) => {
    if (voiceJoinWakes(deps.db, matchmaker.lobbyMembers(), userId)) hub.broadcast('refresh');
  });
  if (botEnabled(deps.config)) {
    startBot({
      config: deps.config,
      db: deps.db,
      matchmaker,
      hub,
      connect: () => createDjsTransport(deps.config.discord!),
      controller: {
        banMessage: (steamid) => banMessage(deps.db, steamid, deps.config.publicUrl),
        queueBlock: (steamid) => {
          const t = activeTimeout(deps.db, steamid);
          return t
            ? `You are on a queue timeout for ${timeoutCause(t.kind)}. You can queue again <t:${Math.floor(t.until.getTime() / 1000)}:R>.`
            : null;
        },
        sideGameView: (s) => sideGamesRef?.view(s) ?? null,
        requeue: (matchId, steamid, on) => onRequeueRequest(matchId, steamid, on, null),
      },
      sideGame: () => sideGamesRef?.publicView() ?? null,
      voice: (t) => new VoiceChannels({ db: deps.db, voice: t.voice }),
      membership,
      presence,
      onConnected: (t) => {
        adminFeed = new AdminFeedPoster({ db: deps.db, transport: t, publicUrl: deps.config.publicUrl });
        adminFeed.start();
        modCalls = new ModCallPoster({ db: deps.db, transport: t, publicUrl: deps.config.publicUrl });
        modCalls.start();
        weekly = new WeeklyPoster({ db: deps.db, transport: t, publicUrl: deps.config.publicUrl });
        weekly.start();
        skeetStreaks = new SkeetStreakPoster({ db: deps.db, transport: t, publicUrl: deps.config.publicUrl, clipUrl: r2 ? (k: string) => publicUrlFor(r2, k) : undefined });
        skeetStreaks.start();
        newsPoster = new NewsPoster({ db: deps.db, transport: t, publicUrl: deps.config.publicUrl });
        newsPoster.start();
        scrimPoster = new ScrimPoster({ db: deps.db, transport: t, publicUrl: deps.config.publicUrl });
        scrimPoster.start();
        for (const text of bootProblems.splice(0)) publishAdminEvent({ kind: 'problem', text });
        // Built before the reconciler so its hook can reach it. Which of the
        // two starts first decides nothing: start() only queues a first pass
        // on each one's own chain, and a thread the reconciler creates has
        // no missed history; its first live message reads the thread anyway.
        const mirror = new TicketMirror({
          db: deps.db,
          transport: t,
          store: new AttachmentStore({ db: deps.db, dir: deps.config.ticketAttachmentsDir, fetcher: httpFetcher }),
          onChange: nudgeTicket,
          // A removal's Discord delete runs on the reconciler's chain: both
          // unarchive a thread, act in it and archive it again, and on two
          // chains they collide. Read per call, because the reconciler is
          // built just below this.
          serialise: (fn) => (ticketSync ? ticketSync.serialise(fn) : fn()),
          // A reporter's own message is fed to the reconciler's chain (pings,
          // relay, close notices), never handled from the mirror's own chain.
          onReporterActivity: (th, m, fresh) => ticketSync?.reporterActivity(th, m, fresh),
        });
        ticketMirror = mirror;
        // After the feed: a problem found on the first pass has somewhere to go.
        ticketSync = new TicketSync({
          db: deps.db,
          transport: t,
          publicUrl: deps.config.publicUrl,
          // The reconciler's first pass deletes forum posts that must not
          // exist. Whatever was written in one while the bot was down is
          // copied onto the site first, or it goes with the post.
          saveBeforeDelete: (threadId) => mirror.catchUp(threadId),
          // And its timer is what retries a removal's Discord delete: a
          // refused one would otherwise wait for the next restart.
          sweepRemovals: () => { void mirror.sweepRemovals(); },
        });
        ticketSync.start();
        mirror.start();
        reportButton = new ReportButton({ db: deps.db, transport: t });
        reportButton.start();
        appealSync = new AppealSync({
          db: deps.db, transport: t, publicUrl: deps.config.publicUrl,
          serialise: (fn) => (ticketSync ? ticketSync.serialise(fn) : fn()),
        });
        appealSync.start();
        appealButton = new AppealButton({ db: deps.db, transport: t, publicUrl: deps.config.publicUrl });
        appealButton.start();
        reporterChats = new ReporterChats({
          db: deps.db, transport: t, publicUrl: deps.config.publicUrl, guildId: deps.config.discord!.guildId,
          isMember: (id) => membership.isMember(id),
          // On the reconciler's chain, like the mirror's removals: both
          // unarchive a thread, act in it and archive it again.
          serialise: (fn) => (ticketSync ? ticketSync.serialise(fn) : fn()),
        });
      },
      extraButtons: {
        'r:': (i) => adminFeed!.handleButton(i),
        't:': (i) => handleTicketButton({ db: deps.db, publicUrl: deps.config.publicUrl, chats: () => deps.reporterChats ?? reporterChats }, i),
        'rp:': (i) => handleReportButton({ db: deps.db, adminSteamIds: deps.config.adminSteamIds, chats: () => deps.reporterChats ?? reporterChats }, i),
        'ap:': (i) => handleAppealButton({ db: deps.db, publicUrl: deps.config.publicUrl }, i),
        [MOD_CALL_PREFIX]: (i) => modCalls!.handleButton(i),
        [TEAM_BUTTON_PREFIX]: (i) => handleTeamButton({ db: deps.db, publicUrl: deps.config.publicUrl }, i),
        [DUO_BUTTON_PREFIX]: (i) => handleDuoButton({ db: deps.db, matchmaker }, i),
        [STANDIN_BUTTON_PREFIX]: (i) => handleStandinButton({ db: deps.db, publicUrl: deps.config.publicUrl, standins: () => standinsRef }, i),
        [KEEP_BUTTON_PREFIX]: (i) => handleKeepButton({ db: deps.db, publicUrl: deps.config.publicUrl, notifier }, i),
      },
      extraModals: {
        't:': (i) => handleTicketModal({ db: deps.db, publicUrl: deps.config.publicUrl, chats: () => deps.reporterChats ?? reporterChats }, i),
        'rp:': (i) => handleReportModal({ db: deps.db, adminSteamIds: deps.config.adminSteamIds, chats: () => deps.reporterChats ?? reporterChats }, i),
        'ap:': (i) => handleAppealModal({ db: deps.db, publicUrl: deps.config.publicUrl }, i),
      },
      opensModal: (id) => opensTicketModal(id) || opensReportModal(id) || opensAppealModal(id),
      messageCommands: {
        [REMOVE_COMMAND]: (i) => handleRemoveCommand({
          db: deps.db, attachmentsDir: deps.config.ticketAttachmentsDir, mirror: () => ticketMirror,
        }, i),
      },
      commands: {
        defs: COMMAND_DEFS,
        handle: (i) => handleCommand({
          db: deps.db, matchmaker, publicUrl: deps.config.publicUrl,
          banMessage: (steamid) => banMessage(deps.db, steamid, deps.config.publicUrl),
          adminSteamIds: deps.config.adminSteamIds,
          dm: (userId, payload) => (bot ? bot.transport.dm(userId, payload) : Promise.reject(new Error('bot not started'))),
        }, i),
      },
    })
      .then((b) => { bot = b; })
      .catch((err) => console.error('[discord] bot failed to start; the website carries on without it:', err));
  }

  app.addHook('onClose', async () => {
    reportButton?.stop();
    appealSync?.stop();
    appealButton?.stop();
    ticketMirror?.stop();
    ticketSync?.stop();
    offTicketNudge();
    offMatchAborts();
    adminFeed?.stop();
    modCalls?.stop();
    weekly?.stop();
    skeetStreaks?.stop();
    newsPoster?.stop();
    scrimPoster?.stop();
    await bot?.stop();
    clearInterval(reaper);
    loopDelay.disable();
    endWatch?.stop();
    clearInterval(practiceTick);
    practiceLeases.stop();
    clearInterval(bookingTick);
    saferoomRunner.stop();
    clearInterval(scrimTick);
    clearInterval(eventTick);
    clearInterval(presenceSweep);
    clearInterval(slowReadyupSweep);
    clearInterval(renameDigestTimer);
    clearInterval(pruneTimer);
    if (pendingSweep) clearInterval(pendingSweep);
    clearInterval(livePruneTimer);
    stopTwitchPoll?.();
    stopSignalRefresh?.();
    clearTimeout(pruneOnBoot);
    banSync.stop();
    adminSync.stop();
    balanceWriter.stop();
    fleetReader.stop();
    releaseEngine.stop();
    watchWriter.stop();
    if (logListener) await logListener.close();
    // Where each server's replay check had got to. Best effort: the caller may
    // already have closed the database, and a few seconds of position is all
    // that is lost.
    try { logAuth.flush(); } catch { /* database already closed */ }
  });
  await app.register(apiRoutes, {
    db: deps.db, matchmaker, adminSteamIds: deps.config.adminSteamIds, broadcast: (e) => hub.broadcast(e),
    requeue: (matchId, steamid, on) => onRequeueRequest(matchId, steamid, on, null),
  });
  await app.register(duoRoutes, { db: deps.db, matchmaker });
  await app.register(ticketRoutes, {
    db: deps.db, matchmaker, broadcast: (e) => hub.broadcast(e), adminSteamIds: deps.config.adminSteamIds,
    guildId: deps.config.discord?.guildId ?? null,
    attachmentsDir: deps.config.ticketAttachmentsDir,
    publicUrl: deps.config.publicUrl,
    afterRemove: () => { void ticketMirror?.sweepRemovals(); },
    moderation: () => deps.discordModeration ?? bot?.transport.moderation ?? null,
    chats: () => deps.reporterChats ?? reporterChats,
    dm: () => deps.discordDm ?? (bot ? (userId: string, payload: MessagePayload) => bot!.transport.dm(userId, payload) : null),
  });
  await app.register(modCallRoutes, { db: deps.db });
  await app.register(opsReportRoutes, {
    secret: deps.config.opsReportSecret,
    dropFrom: (name) => {
      const realm = testRealmByName(deps.db, name);
      if (realm === null) return false;
      noteDropped(realm);
      return true;
    },
  });
  await app.register(serverChatRoutes, {
    db: deps.db, rcon: deps.chatRcon ?? realServerRcon,
    notify: () => hub.sendTo('server_chat', (id) => isActiveStaff(deps.db, id)),
  });
  await app.register(castRoutes, { db: deps.db });
  await app.register(adminRoutes, {
    db: deps.db, matchmaker, releaser, broadcast: (e) => hub.broadcast(e), integrityJobs,
    dlc4Probe: deps.dlc4Probe, adminSync, adminSteamIds: deps.config.adminSteamIds, logAuth,
    abortBookingGame: (matchId, token) => bookingRunnerRef?.abortGame(matchId, token),
    voice: deps.config.discord !== null ? presence : null,
    logSecretPusher: deps.logSecretPusher ?? (async (server, secret) => {
      const rcon = new RealRcon({ host: server.host, port: server.rcon_port, password: server.rcon_password });
      try {
        await rcon.connect();
        return await pushLogSecret(rcon, secret);
      } finally {
        rcon.close();
      }
    }),
    serverQuery: deps.serverQuery ?? (async (server, command) => {
      const rcon = new RealRcon({ host: server.host, port: server.rcon_port, password: server.rcon_password });
      try {
        await rcon.connect();
        return await rcon.exec(command);
      } finally {
        rcon.close();
      }
    }),
    passwordRcon: deps.passwordRcon ?? (async (server, fn) => {
      const rcon = new RealRcon({ host: server.host, port: server.rcon_port, password: server.rcon_password });
      try {
        await rcon.connect();
        return await fn(rcon);
      } finally {
        rcon.close();
      }
    }),
    // Sharing is asked too: the admin may be looking at someone who is in
    // game right now. No match id, so a manual look never posts to the feed.
    refreshSignals: deps.config.steamApiKey
      ? (steamid) => refreshSteamSignals(signalDeps, [steamid], { sharing: true })
      : undefined,
  });
  // Balance control panel. Loaded again here rather than reusing the log
  // listener's copy, which exists only outside dev mode; a failure disables
  // the panel (503) and nothing else.
  let panelKnobs: BalanceKnobs | null = null;
  try {
    panelKnobs = loadBalanceKnobs(deps.balanceKnobsPath);
  } catch (err) {
    console.error('[balance] knob panel disabled, balance/knobs.json failed to load:', err);
  }
  await app.register(adminBalancePatchRoutes, { db: deps.db, knobs: panelKnobs });
  await app.register(adminAltScoringRoutes, { db: deps.db, broadcast: (e: string) => hub.broadcast(e), lobbies: matchmaker });
  await app.register(scoringRecentRoutes, { db: deps.db });
  await app.register(adminBalanceKnobRoutes, { db: deps.db, knobs: panelKnobs, writer: deps.config.devMode ? undefined : balanceWriter });
  await app.register(peopleRoutes, { db: deps.db });
  await app.register(appealRoutes, {
    db: deps.db,
    moderation: () => deps.discordModeration ?? bot?.transport.moderation ?? null,
  });
  await app.register(statsRoutes, { db: deps.db, demoDir: deps.config.demoDir, r2, queue: () => matchmaker.publicQueue() });
  await app.register(weeklyRoutes, { db: deps.db });
  await app.register(wrappedRoutes, { db: deps.db });
  // News and patch notes (src/news.ts). The poster is read per request: the
  // bot logs in some seconds after this runs.
  await app.register(newsRoutes, { db: deps.db, poster: () => newsPoster });
  // Mod API match record shadow ingest (docs/mapi-shadow-ingest.md). OFF unless
  // MAPI_SHADOW_INGEST is exactly '1' AND MAPI_SHADOW_TOKEN is not empty;
  // otherwise nothing below runs: no route (the path is a 404 like any other
  // unknown one), no store file, no lookup. The signed PUG feed and the
  // sm_pug_dump stay the authority: uploads go to the shadow store's own
  // SQLite file and PUG is read through a lookup whose statements are checked
  // read-only, so nothing here can write matches, match_rounds, ratings or
  // any live table.
  const shadowToken = (process.env.MAPI_SHADOW_TOKEN ?? '').trim();
  const shadowOn = process.env.MAPI_SHADOW_INGEST === '1' && shadowToken !== '';
  const liveToken = (process.env.MAPI_LIVE_TOKEN ?? '').trim();
  const liveOn = process.env.MAPI_LIVE_INGEST === '1' && liveToken !== '';
  // The box secrets are read only when one of the two is on, once for both.
  const mapiKeys = shadowOn || liveOn ? boxKeyringFromEnv(process.env) : null;
  for (const w of mapiKeys?.warnings ?? []) app.log.warn(`mapi box secrets: ${w}`);
  for (const e of mapiKeys?.errors ?? []) app.log.error(`mapi box secrets: ${e}`);
  if ((shadowOn || liveOn) && !mapiKeys?.keyring) app.log.error('mapi box secrets: the configuration has errors, so the record upload and the live feed are NOT registered');
  const mapiPugContext = shadowOn || liveOn
    ? makePugShadowContext(deps.db, { plannedMaps: (campaign) => campaignRegistry(deps.db).get(campaign)?.maps })
    : null;
  if (shadowOn && mapiKeys?.keyring && mapiPugContext) {
    // Retention: MAPI_SHADOW_MAX_AGE_DAYS (default 30) and MAPI_SHADOW_MAX_BYTES
    // (default 512 MiB), 0 turns a cap off. Optional record signing: one
    // secret per server box (MAPI_BOX_HMAC_SECRETS or
    // MAPI_BOX_HMAC_SECRETS_FILE, src/mapiBoxKeys.ts), or the older single
    // MAPI_SHADOW_HMAC_SECRET; none set: token only. A box map that cannot be
    // read is fatal for the ingest: the route is not registered with half a
    // map, and never falls back to token only.
    const { retention, warnings: retentionWarnings } = shadowRetentionFromEnv(process.env);
    for (const w of retentionWarnings) app.log.warn(`mapi shadow ingest: ${w}`);
    const shadowStore = new SqliteShadowStore(process.env.MAPI_SHADOW_DB?.trim() || join(dirname(deps.config.dbPath), 'mapi-shadow.db'), retention);
    app.addHook('onClose', async () => { shadowStore.close(); });
    await app.register(mapiShadowRoutes, {
      enabled: true,
      token: shadowToken,
      boxKeys: mapiKeys.keyring,
      store: shadowStore,
      pugContext: mapiPugContext,
    });
  }
  // Mod API live feed (docs/mapi-shadow-ingest.md, "Live feed"). OFF unless
  // MAPI_LIVE_INGEST is exactly '1', MAPI_LIVE_TOKEN is not empty AND a box
  // secret is configured: a live chunk is always signed. The feed is memory
  // only and reads PUG through the same read-only lookup. Delay: 0 ms by
  // default (Ruling 685 c2); MAPI_LIVE_DELAY_MS may set one, and a value
  // that is not a whole number of ms from 0 to 600000 keeps the feed off
  // rather than guessing a delay.
  if (liveOn && mapiKeys?.keyring && mapiPugContext) {
    const rawDelay = (process.env.MAPI_LIVE_DELAY_MS ?? '').trim();
    const delayMs = rawDelay === '' ? LIVE_DEFAULT_DELAY_MS : /^\d{1,6}$/.test(rawDelay) ? Number(rawDelay) : NaN;
    if (mapiKeys.keyring.mode === 'none') {
      app.log.error('mapi live feed: no box secret is configured (MAPI_BOX_HMAC_SECRETS), so the live feed is NOT registered');
    } else if (!(delayMs >= 0 && delayMs <= LIVE_MAX_DELAY_MS)) {
      app.log.error(`mapi live feed: MAPI_LIVE_DELAY_MS=${JSON.stringify(rawDelay)} is not 0 to ${LIVE_MAX_DELAY_MS}, so the live feed is NOT registered`);
    } else {
      const liveFeed = new MapiLiveFeed({ delayMs });
      app.addHook('onClose', async () => { liveFeed.close(); });
      await app.register(mapiLiveRoutes, { enabled: true, token: liveToken, boxKeys: mapiKeys.keyring, feed: liveFeed, pugContext: mapiPugContext });
    }
  }
  await app.register(balancePublicRoutes, { db: deps.db, knobsPath: deps.balanceKnobsPath });
  // The balance suggestion reads the whole watch list (knobs.json plus the
  // catalogue), so a change to a catalogue-only value is never suggested as
  // "not balance".
  const releaseService = new ReleaseService({ db: deps.db, repo: deployRepo, knobs: panelKnobs && watchKnobsWithCatalogue(panelKnobs, watchCatalogue) });
  await app.register(adminFleetRoutes, {
    db: deps.db, fleetDir: deps.config.fleetDir, reader: fleetReader,
    // Tests that inject a fleet reader keep the repo.json reference.
    releases: deps.fleetReader ? undefined : { repo: deployRepo, service: releaseService },
  });
  await app.register(adminReleaseRoutes, { db: deps.db, repo: deployRepo, service: releaseService, engine: releaseEngine, devMode: deps.config.devMode });
  // Tests drive the engine's tick directly.
  app.decorate('releaseEngine', releaseEngine);
  await app.register(replayRoutes, {
    db: deps.db, replayDir: deps.config.replayDir, liveDir: deps.config.replayLiveDir, r2,
  });
  // Live 3D: the growing SourceTV demo of a live match, 10 s behind.
  const demoFeed = deps.demoFeed ?? new DemoFeed({
    db: deps.db, liveDir: deps.config.demoLiveDir, demoDir: deps.config.demoDir, local: deps.config.demoLiveLocal,
  });
  await app.register(demoLiveRoutes, { db: deps.db, feed: demoFeed });
  // Highlight clips (src/clips.ts): queue every new double/triple skeet for the render box every 2 minutes.
  await app.register(clipRoutes, { db: deps.db, r2 });
  {
    const scan = () => { try { const n = scanClips(deps.db); if (n) console.log(`[clips] queued ${n}`); } catch (err) { console.error('[clips] scan failed:', err); } };
    const t = setTimeout(scan, 5_000); t.unref();
    const iv = setInterval(scan, 2 * 60_000); iv.unref();
    app.addHook('onClose', async () => { clearTimeout(t); clearInterval(iv); });
  }
  if (!deps.demoFeed) {
    demoFeed.start();
    app.addHook('onClose', async () => { demoFeed.stop(); });
  }
  // The live win chance reads the half in progress from the same files.
  configureLiveWin({ replayDir: deps.config.replayDir, liveDir: deps.config.replayLiveDir });
  // Replay drills read rounds through the same local-then-R2 path as the
  // replay route above (finishedReplayBytes), so they take the same sources.
  await app.register(practiceRoutes, {
    db: deps.db, replayDir: deps.config.replayDir, liveDir: deps.config.replayLiveDir, r2, leases: practiceLeases,
  });
  await app.register(campaignRoutes, {
    db: deps.db, addonsDir: deps.config.addonsDir, freeBytes: deps.freeBytes,
    installTargets: deps.installTargets, maxUploadBytes: deps.maxUploadBytes,
    consistencyListPath: deps.consistencyListPath, zips: campaignZips,
  });
  // The clearance vault (src/vault.ts): R2 when the site has it, else a
  // folder beside the database. Either way the bytes are streamed through
  // this server after its checks; no browser is ever given the object key.
  const vaultStore: VaultStore = deps.vaultStore ?? (r2 ? r2VaultStore(r2) : diskVaultStore(deps.config.vaultDir));
  await app.register(vaultRoutes, {
    db: deps.db, store: vaultStore, workDir: join(deps.config.vaultDir, 'tmp'), maxUploadBytes: deps.vaultMaxUploadBytes,
  });
  // Built on first use, not here: constructing the store creates its folders,
  // and a server that nobody shares a HUD on (every test, a dev box) should
  // not grow a data/community it never uses.
  let communityStore: CommunityStore | null = null;
  const getCommunityStore = () => communityStore ??= new CommunityStore({
    dir: deps.config.communityDir,
    freeBytes: deps.communityFreeBytes,
    maxBytes: () => settingNumber(deps.db, 'community_store_mb', 1024, { min: 100, max: 20000, integer: true }) * 2 ** 20,
  });
  await app.register(communityRoutes, { db: deps.db, store: getCommunityStore, uploadTimeoutMs: deps.communityUploadTimeoutMs });

  // Server bookings (plan 4a). After `bot`: the notifier reads its transport
  // per DM. resume() finishes any end or setup a restart interrupted. The
  // releaser's waiter registered below runs after the PUG drain registered
  // earlier, so it does not put a booking ahead of the queue; what keeps a box
  // for a booking about to start is claimIdle, which leaves one idle box back
  // per booking due (bookingsDue). When a booking gives its own box back, the
  // releaser's waiters run while the booking still holds it, so `freed` runs
  // the drain again once ended_at is written.
  const notifier = new Notifier({
    db: deps.db,
    dm: () => { const transport = bot?.transport; return transport ? (userId, payload) => transport.dm(userId, payload) : null; },
  });
  // Tournaments plan T3a Ruling 17: a room change goes to its two rosters and staff.
  const pushRoom = (matchId: number): void => {
    const m = getEventMatch(deps.db, matchId);
    if (m) hub.sendTo('event_room', (id) => isActiveStaff(deps.db, id) || isRoomParticipant(deps.db, m, id));
  };
  const bookingRunner = new BookingRunner({
    db: deps.db,
    publicUrl: deps.config.publicUrl,
    rcon: deps.bookingRcon ?? realServerRcon,
    release: (serverId, opts) => new Promise<boolean>((resolve) => {
      releaser.release(serverId, { restart: true, forceRestart: true, booking: true, gone: opts?.gone ?? false }, resolve);
    }),
    releasing: (serverId) => releaser.isRestarting(serverId),
    restart: (server) => restarter.restart(server),
    notifier,
    preempt: () => { practiceLeases.needServer(); sideGamesRef?.needServer(); },
    freed: () => holdFreed(),
    // Plan 5: a box that does not answer rcon is asked over the server browser
    // protocol before it counts as gone.
    a2s: a2sInfo,
    // Booked games (plan 4b): the box logs to the site and signs its lines,
    // and an aborted game's token stops being listened for.
    logPublicAddress: deps.config.logPublicAddress,
    unregisterToken: (token) => logListener?.unregister(token),
    changed: () => hub.broadcast('refresh'),
    // A private voice channel per side (plan 4c). Read per call: the bot logs
    // in some seconds after this runs, and may never (no bot, dev mode).
    voice: new BookingVoice({ db: deps.db, voice: () => bot?.transport?.voice ?? null }),
    // Tournaments plan T3b: the series engine starts each tournament game.
    tournament: lateHooks(() => seriesRef),
  });
  bookingRunnerRef = bookingRunner;
  // Tournaments plan T3b: the series engine books, starts and scores tournament games on the booking runner.
  // Built before resume(): a recovery or wind-down it starts may reach the tournament hooks at once.
  const series = new SeriesEngine({
    db: deps.db, runner: bookingRunner, notifier, publicUrl: deps.config.publicUrl, push: pushRoom,
    registerToken: (token) => logListener?.register(token),
  });
  seriesRef = series;
  bookingRunner.resume();
  releaser.onFreed(() => bookingRunner.allocate());
  const bookingTick = setInterval(() => { void bookingRunner.tick(); }, BOOKING_TICK_MS);
  bookingTick.unref();
  await app.register(bookingRoutes, { db: deps.db, runner: bookingRunner, notifier, publicUrl: deps.config.publicUrl });
  await app.register(adminBookingRoutes, { db: deps.db, runner: bookingRunner });
  // Saferoom Nights: admin-run casual games on pool boxes. Its own runner,
  // built like the booking runner: the release passes `saferoom: true`, the
  // only release the releaser lets through on a Saferoom-held box.
  const saferoomRunner = new SaferoomRunner({
    db: deps.db,
    rcon: deps.bookingRcon ?? realServerRcon,
    // A lost game's box is marked gone first; `gone` passes the releaser's gone check.
    release: (serverId, opts) => new Promise<boolean>((resolve) => {
      releaser.release(serverId, { restart: true, forceRestart: true, saferoom: true, gone: opts?.gone === true }, resolve);
    }),
    restart: (server) => restarter.restart(server),
    freed: () => holdFreed(),
    voice: new SaferoomVoice({ db: deps.db, voice: () => bot?.transport?.voice ?? null }),
    logPublicAddress: deps.config.logPublicAddress,
    unregisterToken: (token) => logListener?.unregister(token),
  });
  saferoomRunner.start();
  // A waiting game gets a look at a box the moment one frees, not at the next tick.
  releaser.onFreed(() => { void saferoomRunner.tick().catch(() => {}); });
  await app.register(adminSaferoomRoutes, { db: deps.db, runner: saferoomRunner });

  // Tournaments plan T3a: the match room clock. Overdue deadlines from
  // before this start get their full length again (Ruling 16), then every
  // 5 s it opens rooms and acts on deadlines. Pushes go to the two rosters
  // and staff only (Ruling 17). Built before the Events desk and the public
  // event routes so both can push through it (rooms). From plan T3b it also
  // ticks the series engine and acts on its pick and confirm deadlines.
  const roomClock = new RoomClock({ db: deps.db, notifier, publicUrl: deps.config.publicUrl, push: pushRoom, series });
  roomClock.resume();
  const roomTick = setInterval(() => { void roomClock.tick(); }, ROOM_TICK_MS);
  roomTick.unref();

  // The Events desk (tournaments plan T1a): staff read, admins write, not behind the switch.
  await app.register(adminEventRoutes, { db: deps.db, store: getCommunityStore, notifier, publicUrl: deps.config.publicUrl, rooms: roomClock, series });
  // Drafts plan D3a: bench stand-ins. Offers go out by DM one at a time; the
  // tick expires due ones, asks the next player, and ends match stand-ins
  // whose match is over. Accepts go through the series engine, which asks a
  // game server first when the change touches a game on it.
  const standins = new Standins({ db: deps.db, notifier, publicUrl: deps.config.publicUrl, series, rooms: roomClock });
  standinsRef = standins;
  const standinTick = setInterval(() => standins.tick(), STANDIN_TICK_MS);
  standinTick.unref();
  app.addHook('onClose', async () => { clearInterval(standinTick); });
  await app.register(standinRoutes, { db: deps.db, standins });
  // Drafts plan D2b1: the live draft room. Its state lives in the database
  // with stored deadlines, so the clock only holds presence and a restart
  // resumes the draft; every second it auto-picks overdue picks. A change is
  // broadcast as draft:<eventId>, which only the room page and the desk
  // controls listen for (useLiveState ignores it).
  const draftClock = new DraftClock({ db: deps.db, push: (eventId) => hub.broadcast(`draft:${eventId}`) });
  const draftTick = setInterval(() => draftClock.tick(), DRAFT_TICK_MS);
  draftTick.unref();
  app.addHook('onClose', async () => { clearInterval(draftTick); });
  await app.register(draftRoomRoutes, { db: deps.db, clock: draftClock, notifier, publicUrl: deps.config.publicUrl });

  // Setup > Rulesets and Game configs (rulesets editor plan): admins only.
  await app.register(adminRulesetRoutes, { db: deps.db });

  // The scrim board (scrim board plan 1, Task 3): shares the booking runner
  // (a confirmed scrim's booking is set up and allocated exactly like one
  // made from /api/bookings) and the same Notifier. Its own minute tick
  // expires posts and stale acceptances and tells the accepters who lost one
  // that way, then refreshes the Discord poster (plan 1 Task 4). `poster` is
  // read per tick rather than captured now: scrimBoard is built here, before
  // the bot has necessarily logged in and built scrimPoster inside
  // onConnected above.
  const scrimBoard = new ScrimBoard({ db: deps.db, notifier, publicUrl: deps.config.publicUrl, poster: () => scrimPoster });
  const scrimTick = setInterval(() => { void scrimBoard.tick(); }, SCRIM_TICK_MS);
  scrimTick.unref();
  await app.register(scrimRoutes, { db: deps.db, runner: bookingRunner, notifier, publicUrl: deps.config.publicUrl });

  // Events (tournaments plan T1b): check-in opens and the entry list closes on the clock.
  const eventRunner = new EventRunner({ db: deps.db, notifier, publicUrl: deps.config.publicUrl });
  const eventTick = setInterval(() => { void eventRunner.tick(); }, EVENT_TICK_MS);
  eventTick.unref();
  // An event's team voice, from the moment its teams are known (owner 2026-10-24).
  // Read per tick: the bot logs in some seconds after this runs.
  const teamVoice = new TeamVoice({ db: deps.db, voice: () => bot?.transport?.voice ?? null });
  const teamVoiceTick = setInterval(() => { void teamVoice.tick(); }, 15_000);
  teamVoiceTick.unref();

  await app.register(teamRoutes, {
    db: deps.db, store: getCommunityStore, publicUrl: deps.config.publicUrl,
    // Read per invite: the bot logs in some seconds after this runs.
    dm: () => { const transport = bot?.transport; return transport ? (userId, payload) => transport.dm(userId, payload) : null; },
  });

  // Events (tournaments plan T1a/T1b): the public pages and entry routes,
  // behind the competitive switch.
  await app.register(eventRoutes, { db: deps.db, store: getCommunityStore, notifier, publicUrl: deps.config.publicUrl, rooms: roomClock, series });
  await app.register(keepRoutes, { db: deps.db, notifier, publicUrl: deps.config.publicUrl });
  // Caster studio: the producer panel and the OBS overlay feed.
  await app.register(castStudioRoutes, { db: deps.db, config: deps.config, store: getCommunityStore, hub });

  // Purge community tombstones past their 30 days, once at start and then
  // daily. With no community folder yet nothing was ever written, so only
  // the rows are swept (a crosshair tombstone has no files) and the folder is
  // not created for it. Errors are logged and never stop the server, as with
  // purgeRemovedFiles above.
  const sweepCommunityNow = () => {
    try {
      const store = communityStore ?? (existsSync(deps.config.communityDir) ? getCommunityStore() : null);
      const r = sweepCommunity(deps.db, store, new Date());
      if (r.purged > 0 || r.files > 0) console.log(`[community] swept ${r.purged} entr(ies), ${r.files} file(s)`);
    } catch (err) {
      console.error('[community] the sweep failed:', err instanceof Error ? err.message : err);
    }
  };
  sweepCommunityNow();
  const communitySweepTimer = setInterval(sweepCommunityNow, 24 * 60 * 60 * 1000);
  communitySweepTimer.unref();
  app.addHook('onClose', async () => { clearInterval(communitySweepTimer); });

  // Registered whether or not dev mode is on, and deliberately NOT inside
  // devRoutes. The dev panel probes this on every page load to decide whether
  // to render itself; when the route existed only in dev mode, every single
  // production page load logged a 404 in the browser console. Answering with
  // the flag costs nothing and leaks nothing: devMode is already obvious from
  // whether the dev endpoints below respond at all.
  app.get('/api/dev/enabled', async () => ({ enabled: deps.config.devMode }));

  if (deps.config.devMode) {
    await app.register(devRoutes, { config: deps.config, db: deps.db, matchmaker, hub });
  }

  // SPA fallback. The frontend uses real URLs (/player/765…, /match/12) rather
  // than hash routes, so a refresh or a pasted link hits the server at a path
  // that has no route and must still be answered with the app shell.
  //
  // Only page navigations get the shell: an unknown /api/, /auth/, or /ws path
  // must keep returning a JSON 404, or a typo'd endpoint would hand the client
  // a 200 full of HTML and fail somewhere much less obvious. Non-GET methods
  // are likewise never a page navigation.
  app.setNotFoundHandler((req, reply) => {
    // The caster studio's OBS overlays are their own page with no site chrome.
    // no-referrer: the overlay key rides in ?k=, and must not leave in a Referer.
    if (isPageRequest(req.method, req.url) && /^\/overlay\/[a-z]+\/?(\?|$)/.test(req.url)) {
      return reply.type('text/html').header('Cache-Control', 'no-cache').header('Referrer-Policy', 'no-referrer').sendFile('overlay.html');
    }
    // Stream widgets (OBS browser sources): a page of their own, public and
    // keyless. A malformed path falls through to the app shell. cacheControl
    // false: otherwise @fastify/static replaces no-cache with its own header.
    if (isPageRequest(req.method, req.url) && /^\/widget\/\d{17}\/[a-z]+\/?(\?|$)/.test(req.url)) {
      return reply.type('text/html').header('Cache-Control', 'no-cache').sendFile('widget.html', { cacheControl: false });
    }
    if (isPageRequest(req.method, req.url)) return sendPageShell(req.url, reply);
    return reply.code(404).send({ error: 'not found' });
  });

  return app;
}

declare module 'fastify' {
  interface FastifyInstance {
    matchmaker: Matchmaker;
    sideGames: SideGames | null;
  }
}
