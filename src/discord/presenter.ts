import type { ActionRow, Button, Embed, MessagePayload } from './transport.js';
import { ENDORSE_KINDS, ENDORSE_LABEL, type EndorseKind } from '../endorsements.js';
import { escapeName, sameName } from '../identity.js';
import type { SidePublicView } from '../sideGames.js';
import type { QueueMode } from '../queueMode.js';

// Moved to src/identity.ts, which src/discord/adminFeedPoster.ts and
// src/discord/commands.ts also need; re-exported so nothing else here changes.
export { escapeName };

/**
 * Pure renderers: state in, Discord message payload out.
 *
 * Nothing here reads the database or talks to Discord, so every message the
 * bot can post is covered by a unit test. sync.ts builds the views.
 */

const COLOR = {
  accent: 0xb3261e, // the site's red rule
  gold: 0xc9a45c,
  win: 0x45b39c,
  muted: 0x4a4540,
};

export interface PlayerView {
  name: string;
  discordId: string | null;
  /** Their linked Discord display name, when known. Only used to decide
   *  whether it is worth showing alongside the mention: absent or equal to
   *  `name` (case-insensitively) and the mention speaks for itself. */
  discordName?: string | null;
  sr: number | null;
  /** In a duo with someone else on this card: the pair's number (1, 2, ...),
   *  shared by both members so two duos can be told apart. */
  duo?: number;
}

/** Mention when linked (Discord shows their server nickname), with the Steam
 *  name added beside it when their Discord name reads differently, so a
 *  reader who only knows one of the two names can still tell who this is.
 *  Plain Steam name, escaped, when unlinked. Shared by playerLabel and
 *  srChange, which differ only in what they append after this. */
function mentionLabel(p: PlayerView): string {
  if (!p.discordId) return escapeName(p.name);
  if (p.discordName && !sameName(p.name, p.discordName)) return `<@${p.discordId}> (${escapeName(p.name)})`;
  return `<@${p.discordId}>`;
}

/** mentionLabel with SR in brackets when the player has one. */
export function playerLabel(p: PlayerView): string {
  const who = mentionLabel(p);
  return p.sr === null ? who : `${who} (${p.sr})`;
}

/** The label for a card of the given queue: SR is a ranked figure, so an
 *  Unranked card names the player alone. */
const labelFor = (unranked: boolean | undefined) => (p: PlayerView): string => (unranked ? mentionLabel(p) : playerLabel(p));

const link = (url: string, label: string): Button => ({ kind: 'link', url, label });

// ---------- queue panel ----------

export interface PanelView {
  publicUrl: string;
  size: number;
  players: PlayerView[];
  /** A lobby is running, so the panel can say a game is being set up. */
  phase: 'ready_check' | 'map_vote' | 'done' | 'failed' | null;
  /** The opt-in alert role, when one is configured. Drives whether the panel
   *  offers the Queue alerts (on/off) toggle at all. */
  alertRoleId?: string;
  /** A side game currently up, or null. The card is shared by everyone,
   *  so this cannot say who is opted in, only that a game is up. */
  sideGame?: SidePublicView | null;
  /** The sidegames_enabled switch. Off (or absent), the card is exactly the
   *  plain queue card: no Side games button, no side game line. */
  sideGamesEnabled?: boolean;
  /** Which queue's card. Absent is ranked. */
  mode?: QueueMode;
  /** Ranked card only: the Unranked queue's count and channel, so ranked
   *  players still see when it is close. Null or absent, no line. */
  unrankedLine?: { count: number; size: number; channelId: string } | null;
}

export function renderPanel(v: PanelView): MessagePayload {
  if (v.mode === 'unranked') return renderUnrankedPanel(v);
  const lines = v.players.length
    ? v.players.map((p, i) => `\`${String(i + 1).padStart(2, ' ')}\` ${playerLabel(p)}${p.duo ? ` · duo ${p.duo}` : ''}`).join('\n')
    : '_The queue is empty. Be the first in._';
  const status = v.phase === 'ready_check'
    ? '\nA queue just popped: ready check in progress.'
    : v.phase === 'map_vote'
      ? '\nA queue just popped: campaign vote in progress.'
      : '';
  const ul = v.unrankedLine;
  const unrankedLine = ul ? `\nUnranked: **${ul.count}/${ul.size}**, join in <#${ul.channelId}>` : '';
  const sg = v.sideGamesEnabled ? v.sideGame : null;
  const side = !sg ? ''
    : sg.phase === 'popped' ? '\nSide game: paused, the queue popped.'
    : sg.phase === 'closing' ? '\nSide game: paused, waiting for more players (opt in with Side games).'
    : `\nSide game: ${sg.size}v${sg.size}, ${sg.players} in the game (opt in with Side games).`;
  const embed: Embed = {
    title: 'Riverside PUG Queue',
    url: `${v.publicUrl}/`,
    color: COLOR.accent,
    description: `**${v.players.length}/${v.size}** in queue${unrankedLine}${status}${side}\n\n${lines}`,
    footer: 'Ranked 4v4 Left 4 Dead. Queue here or on the website, it is the same queue.',
  };
  return {
    embeds: [embed],
    components: [
      [
        { kind: 'button', customId: 'q:join', label: 'Join Queue', style: 'success' },
        { kind: 'button', customId: 'q:leave', label: 'Leave Queue', style: 'danger' },
        // Only with side games on, and when 4+ are queued or a side game is
        // already up: the card is shared by everyone, so it cannot know who
        // is already opted in. A
        // player who opted in when the queue dips below 4 keeps their opt-in
        // and turns it off by leaving the queue or on the site.
        ...(v.sideGamesEnabled && (v.players.length >= 4 || v.sideGame)
          ? [{ kind: 'button' as const, customId: 'q:side', label: 'Side games', style: 'secondary' as const }]
          : []),
        // Only when an alert role is configured. Offering a toggle that silently
        // does nothing is worse than not offering it. The card is shared, so
        // the label cannot know the presser's state: it names a standing
        // on/off switch (the owner read "Notify me" as a one-time request,
        // 2026-10-23), and the reply says which state they are now in.
        ...(v.alertRoleId
          ? [{ kind: 'button' as const, customId: 'q:notify', label: 'Queue alerts (on/off)', style: 'secondary' as const }]
          : []),
      ],
      [
        link(`${v.publicUrl}/`, 'Website'),
        link(`${v.publicUrl}/leaderboard`, 'Leaderboard'),
      ],
    ],
    mentionUserIds: [],
  };
}

/**
 * The Unranked queue's card, posted in its own channel. Practice games: no
 * SR beside anyone, no side games, no leaderboard link, and buttons of its
 * own so a press can never land in the ranked queue.
 */
function renderUnrankedPanel(v: PanelView): MessagePayload {
  const lines = v.players.length
    ? v.players.map((p, i) => `\`${String(i + 1).padStart(2, ' ')}\` ${mentionLabel(p)}${p.duo ? ` · duo ${p.duo}` : ''}`).join('\n')
    : '_The unranked queue is empty. Be the first in._';
  const status = v.phase === 'ready_check'
    ? '\nA queue just popped: ready check in progress.'
    : v.phase === 'map_vote'
      ? '\nA queue just popped: campaign vote in progress.'
      : '';
  return {
    embeds: [{
      title: 'Unranked 4v4',
      url: `${v.publicUrl}/`,
      color: COLOR.accent,
      description: `**${v.players.length}/${v.size}** in the unranked queue${status}\n\n${lines}`,
      footer: 'Practice games: they never change your rating. Queue here or on the website, it is the same queue.',
    }],
    components: [
      [
        { kind: 'button', customId: 'q:join:unranked', label: 'Join Unranked', style: 'success' },
        { kind: 'button', customId: 'q:leave:unranked', label: 'Leave Unranked', style: 'danger' },
        ...(v.alertRoleId
          ? [{ kind: 'button' as const, customId: 'q:notify:unranked', label: 'Unranked alerts (on/off)', style: 'secondary' as const }]
          : []),
      ],
      [link(`${v.publicUrl}/`, 'Website')],
    ],
    mentionUserIds: [],
  };
}

/**
 * The "queue is filling up" announcement.
 *
 * This is the whole cold-start mechanism. A PUG queue that nobody can see does
 * not fill: people will not sit at 6/8 waiting on the off chance, so somebody
 * has to be told. The panel cannot do it, because it is edited in place and an
 * edit never notifies anyone.
 *
 * Pings a role people opt into rather than @here, so it reaches exactly the
 * people who want to be pulled into a game and nobody who is just chatting.
 * That distinction is what makes it survivable to fire several times an
 * evening; an @here at 6/8 twice a night gets the bot muted.
 */
export interface QueueAlertView {
  count: number;
  size: number;
  roleId: string;
  publicUrl: string;
  /** False for an edit of a standing alert: the text keeps the role tag but
   *  the payload pings nobody, whatever Discord would make of it. */
  ping?: boolean;
  /** Posted in the queue channel itself, where the queue panel right below
   *  it has Join already (owner 2026-10-24): no buttons of its own. */
  inQueueChannel?: boolean;
  /** The Unranked queue's alert: names that queue and its Join joins it. */
  unranked?: boolean;
}

export function renderQueueAlert(v: QueueAlertView): MessagePayload {
  // Never "0 more": a held pop (a duo that does not fit) still wants one.
  const need = Math.max(1, v.size - v.count);
  return {
    content: `<@&${v.roleId}> **${v.count}/${v.size}** in the ${v.unranked ? 'unranked' : 'PUG'} queue`
      + (need === 1 ? ', one more and it pops.' : `, ${need} more needed.`)
      + (v.inQueueChannel ? ' Join from the queue panel below or on the website.' : ' Join from the button below or on the website.'),
    embeds: [],
    components: v.inQueueChannel ? [] : [[
      v.unranked
        ? { kind: 'button', customId: 'q:join:unranked', label: 'Join Unranked', style: 'success' }
        : { kind: 'button', customId: 'q:join', label: 'Join Queue', style: 'success' },
      link(`${v.publicUrl}/`, 'Play on the website'),
    ]],
    // The role is the only thing this message may ping. Nothing else in it is
    // user-controlled text, but the allowlist stays explicit either way.
    mentionUserIds: [],
    mentionRoleIds: v.ping === false ? [] : [v.roleId],
  };
}

export interface QueueAlertClosedView {
  why: 'popped' | 'emptied' | 'dropped' | 'off';
  count: number;
  size: number;
  /** The Unranked queue's alert: says which queue it was. */
  unranked?: boolean;
}

/**
 * What a queue alert is edited to once it is no longer worth answering, so
 * somebody scrolling up does not jump into a queue that popped or emptied.
 * No role tag and no buttons. It is deleted ALERT_LINGER_MINUTES later
 * (owner 2026-10-24: a channel of "this alert is over" lines is clutter).
 */
export function renderQueueAlertClosed(v: QueueAlertClosedView): MessagePayload {
  const q = v.unranked ? 'Unranked queue' : 'Queue';
  const content = v.why === 'popped'
    ? `**${q} popped: match started.** This alert is over; the next one goes out when the queue fills again.`
    : v.why === 'emptied'
      ? `**${q} emptied.** This alert is over; the next one goes out when the queue fills again.`
      : v.why === 'off'
        ? `**${q} alerts turned off.** This alert is over.`
      : `**${q} dropped to ${v.count}/${v.size}.** It is not close to popping any more; the next alert goes out when it fills again.`;
  return { content, embeds: [], components: [], mentionUserIds: [], mentionRoleIds: [] };
}

// ---------- lobby (ready check, vote) ----------

export interface LobbyView {
  lobbyId: string;
  phase: 'ready_check' | 'map_vote';
  deadlineMs: number;
  /** `blocked`: they may not press Ready yet (not in voice, or no Discord
   *  linked), shown with a muted marker so the team can see who to chase. */
  players: (PlayerView & { ready: boolean; blocked?: boolean })[];
  options: { campaign: string; name: string; votes: number }[];
  /** Whether the voice requirement is on, which changes the footer. */
  voiceRequired?: boolean;
  /** The pop will be scored with health-run scoring (src/healthRunPicks.ts
   *  lobbyRule), so the card says so before anyone readies. */
  healthRun?: boolean;
  /** The site's address, for the /scoring link on a health-run pop. */
  publicUrl?: string;
  /** An Unranked pop: says so in the title, and shows no SR. */
  unranked?: boolean;
}

const pings = (players: PlayerView[]) => players.filter((p) => p.discordId).map((p) => p.discordId!);

export function renderLobby(v: LobbyView): MessagePayload {
  const deadline = `<t:${Math.floor(v.deadlineMs / 1000)}:R>`;
  const readyCount = v.players.filter((p) => p.ready).length;
  const label = labelFor(v.unranked);
  const roster = v.players.map((p) => `${p.ready ? '✅' : '⬜'} ${p.blocked ? '🔇 ' : ''}${label(p)}`).join('\n');
  const mentions = pings(v.players);
  const hr = v.healthRun ? `\n\n${HEALTH_RUN_CARD_LINE} [How it works](${v.publicUrl ?? ''}/scoring)` : '';

  if (v.phase === 'ready_check') {
    const footer = v.voiceRequired
      ? 'Join a voice channel on this server to ready up (🔇 is not in one yet). Anyone not ready in time goes back out; everyone who readied keeps their place at the front.'
      : 'Anyone not ready in time goes back out; everyone who readied keeps their place at the front.';
    return {
      content: mentions.length ? mentions.map((id) => `<@${id}>`).join(' ') : undefined,
      embeds: [{
        title: v.unranked ? 'Unranked queue popped! Ready up' : 'Queue popped! Ready up',
        color: COLOR.gold,
        description: `Ready check ends ${deadline}. **${readyCount}/${v.players.length}** ready.${hr}\n\n${roster}`,
        footer,
      }],
      components: [[{ kind: 'button', customId: `l:${v.lobbyId}:ready`, label: 'Ready', style: 'success' }]],
      mentionUserIds: mentions,
    };
  }

  const votes = v.options.map((o) => `**${o.name}**: ${o.votes}`).join('  ·  ');
  const rows: ActionRow[] = [];
  for (let i = 0; i < v.options.length && rows.length < 5; i += 5) {
    rows.push(v.options.slice(i, i + 5).map((o) => ({
      kind: 'button' as const,
      customId: `l:${v.lobbyId}:vote:${o.campaign}`,
      label: `${o.name} (${o.votes})`,
      style: 'primary' as const,
    })));
  }
  return {
    content: mentions.length ? mentions.map((id) => `<@${id}>`).join(' ') : undefined,
    embeds: [{
      title: 'Everyone is ready. Vote a campaign',
      color: COLOR.gold,
      description: `Vote ends ${deadline}.\n${votes}${hr}\n\n${v.players.map(label).join('\n')}`,
    }],
    components: rows,
    // Already pinged at the ready check; edits never re-ping anyway.
    mentionUserIds: [],
  };
}

/** `unranked`: an Unranked pop, whose roster shows no SR (as its other cards). */
export function renderLobbyFailed(v: { ready: PlayerView[]; notReady: PlayerView[]; unranked?: boolean }): MessagePayload {
  const missing = v.notReady.map(labelFor(v.unranked)).join(', ') || 'nobody';
  return {
    embeds: [{
      title: 'Ready check failed',
      color: COLOR.muted,
      description: `Not ready: ${missing}.\n${v.ready.length} ready player${v.ready.length === 1 ? '' : 's'} went back to the front of the queue.`,
    }],
    components: [],
    mentionUserIds: [],
  };
}

export function renderCancelled(): MessagePayload {
  return {
    embeds: [{
      title: 'Lobby cancelled',
      color: COLOR.muted,
      description: 'The site restarted while this lobby was open, so it was dropped. Queue again from the panel.',
    }],
    components: [],
    mentionUserIds: [],
  };
}

/**
 * The one line #queue-here gets when a match is aborted.
 *
 * The card itself goes to the admin channel (DiscordSync.closeMatchCard), so
 * without this the people watching the queue saw a match simply vanish.
 * Neutral by design: the reason never names who was at fault, and nobody is
 * pinged. Each player is told the rest on the site.
 */
export function renderMatchAborted(v: { matchId: number; reason: string; requeued: boolean; unranked?: boolean }): MessagePayload {
  const description = v.unranked
    ? `Unranked #${v.matchId} was aborted: ${v.reason}.`
      + (v.requeued ? ' Everyone who was not at fault is back at the front of the unranked queue.' : '')
    : `PUG #${v.matchId} was aborted: ${v.reason}. Nothing was rated.`
      + (v.requeued ? ' Everyone who was not at fault is back at the front of the queue.' : '');
  return {
    embeds: [{
      color: COLOR.muted,
      description,
    }],
    components: [],
    mentionUserIds: [],
  };
}

// ---------- match card ----------

export type MatchCardState = 'configuring' | 'waiting' | 'live' | 'finished' | 'aborted';

export interface MatchView {
  matchId: number;
  campaignName: string;
  publicUrl: string;
  state: MatchCardState;
  teamA: PlayerView[];
  teamB: PlayerView[];
  voice: { teamAId: string; teamBId: string } | null;
  /** Names of rostered players with no linked Discord, who cannot be moved. */
  unlinked: string[];
  /** True when the match's server has SourceTV, so anyone can watch it. */
  canSpectate?: boolean;
  /** A queue PUG, so the card offers "Queue again after" (src/matchRequeue.ts). */
  canRequeue?: boolean;
  /** Scored with health-run scoring (src/healthRunMode.ts plannedScoringRule),
   *  so the open card tells the players, with a link to /scoring. */
  healthRun?: boolean;
  /** For the admin channel's copy of an aborted card only: why, and who
   *  never got in or walked, with what it cost them. */
  abort?: { reason: string | null; parties: { name: string; team: 'a' | 'b' | null; what: string; outcome: string }[] };
  /** An Unranked match: titled so, no SR, and no word of rating. */
  unranked?: boolean;
}

const STATE_LINE: Record<MatchCardState, string> = {
  configuring: 'Setting up the server...',
  waiting: 'Waiting for a server to free up. You will be pinged here when it is ready.',
  live: 'Server is ready. Press **Connect** for the address and password.',
  finished: 'Finished. The result is posted below.',
  aborted: 'Match aborted. No result, no rating change for anyone who stayed. The roster and how far it got are on the match page.',
};

/** STATE_LINE for an Unranked match, whose abort has no rating to spare. */
const UNRANKED_STATE_LINE: Record<MatchCardState, string> = {
  ...STATE_LINE,
  aborted: 'Match aborted. No result. The roster and how far it got are on the match page.',
};

/** The match card's line for a health-run scored match. */
export const HEALTH_RUN_CARD_LINE = 'This match uses **health-run scoring**: points for walking, the tank and the saferoom, paid by health.';

export function renderMatch(v: MatchView): MessagePayload {
  const label = labelFor(v.unranked);
  const team = (players: PlayerView[]) => players.map(label).join('\n') || '_nobody_';
  const extra: string[] = [];
  if (v.voice && (v.state === 'configuring' || v.state === 'waiting' || v.state === 'live')) {
    extra.push(`Voice: Team A <#${v.voice.teamAId}>, Team B <#${v.voice.teamBId}>`);
    if (v.unlinked.length) {
      extra.push(`Discord not linked, so not moved: ${v.unlinked.map(escapeName).join(', ')}`);
    }
  }
  if (v.healthRun && (v.state === 'configuring' || v.state === 'waiting' || v.state === 'live')) {
    extra.push(`${HEALTH_RUN_CARD_LINE} [How it works](${v.publicUrl}/scoring)`);
  }
  if (v.state === 'aborted' && v.abort) {
    if (v.abort.reason) extra.push(`Why: ${v.abort.reason}.`);
    for (const p of v.abort.parties) {
      const team = p.team ? ` (Team ${p.team.toUpperCase()})` : '';
      extra.push(`**${escapeName(p.name)}**${team} ${p.what}: ${p.outcome}`);
    }
  }
  const open = v.state === 'configuring' || v.state === 'waiting' || v.state === 'live';
  const row: Button[] = [];
  if (v.state === 'live') row.push({ kind: 'button', customId: `m:${v.matchId}:connect`, label: 'Connect', style: 'success' });
  if (v.state === 'live' && v.canRequeue) row.push({ kind: 'button', customId: `m:${v.matchId}:requeue`, label: 'Queue again after', style: 'secondary' });
  if (v.state === 'live' && v.canSpectate) {
    row.push({ kind: 'button', customId: `m:${v.matchId}:spectate`, label: 'Watch', style: 'secondary' });
  }
  // While it is being played the match page has nothing to show yet (no
  // roster or score until it finishes), so a live card points at its card on
  // the Live page. The card is re-rendered on finish/abort, which puts the
  // match page back.
  const page = v.state === 'live'
    ? { url: `${v.publicUrl}/live#match-${v.matchId}`, label: 'Watch live' }
    : { url: `${v.publicUrl}/match/${v.matchId}`, label: 'Match page' };
  row.push(link(page.url, page.label));
  return {
    embeds: [{
      title: `Riverside ${v.unranked ? 'Unranked' : 'PUG'} #${v.matchId}: ${v.campaignName}`,
      url: page.url,
      color: v.state === 'aborted' || v.state === 'finished' ? COLOR.muted : open ? COLOR.accent : COLOR.muted,
      description: [(v.unranked ? UNRANKED_STATE_LINE : STATE_LINE)[v.state], ...extra].join('\n'),
      fields: [
        { name: 'Team A', value: team(v.teamA), inline: true },
        { name: 'Team B', value: team(v.teamB), inline: true },
      ],
    }],
    components: [row],
    mentionUserIds: [],
  };
}

// ---------- result ----------

export interface ResultPlayer extends PlayerView {
  srBefore: number | null;
  srAfter: number | null;
  /** Still placing after this match ("placing 3/5"), or this match completed
   *  placement (placedRank, or SR alone in a season without ranks). Absent
   *  for an ordinary rated game. */
  placing?: { played: number; of: number } | null;
  placedRank?: string | null;
  placed?: boolean;
}

export interface ResultView {
  matchId: number;
  campaignName: string;
  publicUrl: string;
  scoreA: number;
  scoreB: number;
  winner: 'a' | 'b' | 'draw';
  /** The team that forfeited with !gg, null when the match was played out. */
  forfeit?: 'a' | 'b' | null;
  /** Who abandoned it after it was already decided (owner ruling
   *  2026-10-10); null or absent otherwise. */
  abandonedBy?: string | null;
  teamA: ResultPlayer[];
  teamB: ResultPlayer[];
  /** The winner's lowest win chance when they came back from under 25%
   *  (src/winProb.ts), else null or absent. */
  comebackFrom?: number | null;
  /** An Unranked match: players by name alone (no SR, no "not rated") and no
   *  Endorse, which is a ranked-queue feature. */
  unranked?: boolean;
}

function srChange(p: ResultPlayer): string {
  const who = mentionLabel(p);
  if (p.placing) return `${who} (placing ${p.placing.played}/${p.placing.of})`;
  if (p.placed && p.srAfter !== null) return `${who} placed${p.placedRank ? ` ${p.placedRank}` : ''} (${p.srAfter})`;
  if (p.srBefore === null || p.srAfter === null) return `${who} (not rated)`;
  const d = p.srAfter - p.srBefore;
  return `${who} ${p.srAfter} (${d >= 0 ? '+' : ''}${d})`;
}

export function renderResult(v: ResultView): MessagePayload {
  const headline = v.winner === 'draw' ? 'Draw'
    : v.abandonedBy ? `Team ${v.winner.toUpperCase()} wins (decided, ${v.abandonedBy} abandoned)`
    : v.forfeit ? `Team ${v.winner.toUpperCase()} wins, Team ${v.forfeit.toUpperCase()} forfeited`
      : `Team ${v.winner.toUpperCase()} wins`;
  const who = v.unranked ? mentionLabel : srChange;
  return {
    embeds: [{
      title: `${v.unranked ? 'Unranked' : 'PUG'} #${v.matchId} result: ${v.campaignName}`,
      url: `${v.publicUrl}/match/${v.matchId}`,
      color: COLOR.win,
      description: `**${headline}**, ${v.scoreA} to ${v.scoreB}${
        v.comebackFrom != null ? ` · comeback from ${Math.max(1, Math.round(v.comebackFrom * 100))}% to win` : ''}`,
      fields: [
        { name: `Team A · ${v.scoreA}`, value: v.teamA.map(who).join('\n') || '_nobody_', inline: true },
        { name: `Team B · ${v.scoreB}`, value: v.teamB.map(who).join('\n') || '_nobody_', inline: true },
      ],
    }],
    // Endorse rides the card the bot already posts, and everything after the
    // click is ephemeral. No DM, nothing added to the channel: a player who
    // never clicks it is never contacted about it.
    components: [[
      link(`${v.publicUrl}/match/${v.matchId}`, 'Match page'),
      ...(v.unranked ? [] : [{ kind: 'button' as const, customId: `m:${v.matchId}:endorse`, label: 'Endorse', style: 'secondary' as const }]),
    ]],
    mentionUserIds: [],
  };
}

// ---------- endorsements (ephemeral) ----------

export interface EndorsePickerView {
  matchId: number;
  budget: number;
  remaining: number;
  /** What just happened, shown above the prompt. Already safe to print. */
  notice?: string;
  candidates: { steamid: string; name: string; given: EndorseKind | null }[];
}

/** Discord refuses a button label over 80 characters. */
const LABEL_MAX = 80;

/**
 * The seven other players as buttons. Seven is two rows, well inside
 * Discord's five by five, so this needs no new component type.
 *
 * Button labels are plain text, not markdown, so names are not escaped here.
 */
export function renderEndorsePicker(v: EndorsePickerView): MessagePayload {
  const head = v.remaining > 0
    ? `**Endorse players from PUG #${v.matchId}.** ${v.remaining} of ${v.budget} left. It is anonymous: nobody is told who endorsed them.`
    : `You have given all your endorsements for PUG #${v.matchId}. Thanks.`;
  const rows: ActionRow[] = [];
  for (let i = 0; i < v.candidates.length && rows.length < 5; i += 5) {
    rows.push(v.candidates.slice(i, i + 5).map((c) => ({
      kind: 'button' as const,
      customId: `e:${v.matchId}:p:${c.steamid}`,
      label: (c.given ? `${c.name || c.steamid}: ${ENDORSE_LABEL[c.given]}` : (c.name || c.steamid)).slice(0, LABEL_MAX),
      style: c.given ? 'success' as const : 'secondary' as const,
      disabled: c.given !== null || v.remaining <= 0,
    })));
  }
  return {
    content: v.notice ? `${v.notice}\n${head}` : head,
    embeds: [],
    components: rows,
    mentionUserIds: [],
  };
}

/** Step two: which kind. There is no negative option, by design. */
export function renderEndorseKinds(v: { matchId: number; steamid: string; name: string }): MessagePayload {
  return {
    content: `Endorse **${escapeName(v.name)}** for:`,
    embeds: [],
    components: [[
      ...ENDORSE_KINDS.map((k) => ({
        kind: 'button' as const, customId: `e:${v.matchId}:k:${v.steamid}:${k}`, label: ENDORSE_LABEL[k], style: 'primary' as const,
      })),
      { kind: 'button' as const, customId: `m:${v.matchId}:endorse`, label: 'Back', style: 'secondary' as const },
    ]],
    mentionUserIds: [],
  };
}
