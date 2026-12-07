import type { DB } from '../db.js';
import type { PhaseState } from '../logParse.js';
import { phaseFor } from '../liveView.js';
import { spectateFor, type SpectateInfo } from '../spectate.js';
import { holdMaxSeconds, lowAlertSeconds, remainingNow, type PresenceRow } from '../presence.js';
import { noShowClock, signonDropsSincePop, toMs, type NoShowClock } from '../noShow.js';
import type { LookLayers } from '../logParse.js';
import { funnelFor, type FunnelState } from '../dataFeeds.js';
import { healthRunRealMode, hrPickView, type HealthRunRealMode, type HrPickView } from '../healthRunMode.js';

/**
 * The admin live board: every ongoing match, who is missing from it, and the
 * clocks running against it.
 *
 * Every duration here is whole seconds AS OF `now`, and the payload says what
 * `now` was. The browser counts on from the moment it received the payload,
 * so a wrong clock on an admin's PC cannot move a countdown that decides
 * whether someone gets banned.
 */

/** The slice of discord/voicePresence.ts this needs. Null answer = unknown. */
export interface VoiceLookup { inVoice(discordId: string): boolean | null }

/** Why someone is not on the server, when something on record says so. There
 *  is deliberately no "Steam ID not verified" kind: the plugin kicks for that
 *  exactly when it could not read a SteamID, so there is nobody to pin it on
 *  and no line is sent. */
export type BoardReason = { kind: 'signon_drop'; at: string } | { kind: 'not_in_voice' };

export type BoardStatus =
  | { kind: 'connected'; remainingS: number | null }
  /** deadlineS: seconds until the no-show rule aborts the match, with any
   *  extension staff added, or null when it will not (see NoShowClock). */
  | { kind: 'never_connected'; sincePopS: number; deadlineS: number | null }
  | { kind: 'dropped'; sinceS: number; remainingS: number | null; held: boolean; holdLeftS: number | null };

/** funnel: where the player is in getting onto the map the server is on, from
 *  pug-match's CONN lines (src/dataFeeds.ts), and what the site knows of
 *  their L4D2 map pack. Null with an older plugin or before any line. */
export interface BoardPlayer { steamid: string; name: string; team: 'a' | 'b'; status: BoardStatus; reason: BoardReason | null; funnel: FunnelState | null }

/** One running clock. Part one has only the abandon allowance; the no-show
 *  clock joins this union in part two. */
export interface BoardClock { kind: 'abandon'; steamid: string; name: string; remainingS: number; held: boolean; holdLeftS: number | null }

export interface BoardMatch {
  id: number;
  campaign: string;
  map: string | null;
  /** waiting = configuring with no server yet; paused = live and the game is paused. */
  state: 'waiting' | 'configuring' | 'live' | 'paused';
  phase: PhaseState | null;
  server: { id: number; name: string } | null;
  teamAScore: number;
  teamBScore: number;
  /** Since it went live, or since the pop while it has not. */
  elapsedS: number;
  spectate: SpectateInfo | null;
  leaveControl: 'ok' | 'old_plugin' | 'unknown';
  /** False when the game server is not running a reconnect clock for this
   *  match at all, so every clock control would answer `PUGERR leave tracking
   *  is off`: pug-leave.inc's LeaveTracking() excludes a self-started match.
   *  The board disables the buttons and says so, rather than letting an admin
   *  find out by pressing one in the seconds that matter. */
  leaveTracking: boolean;
  teamA: BoardPlayer[];
  teamB: BoardPlayer[];
  clocks: BoardClock[];
  /** The no-show rule against this match, for the "+5 min" button. */
  noShow: NoShowClock | null;
  /** The booking this game belongs to (plan 4b), or null for a PUG. Abort
   *  says the booking carries on, and offers no leave-out boxes, for one. */
  bookingId: number | null;
  /** The Saferoom game this match was played in, or null. Abort says the
   *  Saferoom server stays with the night, and offers no queue or abandon
   *  boxes, for one. */
  saferoomGameId: number | null;
  /** The l4d_nightmode look (time of day, weather...) the server last rolled
   *  for this match, from map_looks (src/mapLooks.ts). The plugin logs one on
   *  every round_start, so this is the map being played now. Null before the
   *  first line arrives, or on a box whose plugin logs none. */
  look: { title: string; preset: string; layers: LookLayers | null; at: string } | null;
  /** Health-run scoring for this match (src/healthRunMode.ts): the staff
   *  pick, the rule players are told, and whether the pick can still change.
   *  byName is who changed the pick last. */
  healthRun: HrPickView & { byName: string | null };
}

export interface LiveBoard {
  /** When this payload was built. The browser does not use it: it anchors
   *  every countdown on the moment the payload arrived, so that a wrong clock
   *  on an admin's PC cannot move one. Kept because it is the first thing
   *  worth knowing when a countdown on the board is being argued about. */
  now: string;
  holdMaxMinutes: number;
  /** The allowance, in seconds, at which a countdown reads as nearly out.
   *  abandon_low_alert_seconds, the same figure the admin feed warns at, so
   *  the red on the board and the line in the feed say the same thing. 0 is
   *  the warning turned off, and then nothing goes red. */
  lowAlertSeconds: number;
  matches: BoardMatch[];
  /** The health-run scoring setting, for the board's own control. */
  healthRunMode: HealthRunRealMode;
}

const secondsSince = (ms: number, now: Date): number => Math.max(0, Math.floor((now.getTime() - ms) / 1000));

interface MatchRow {
  id: number; campaign: string; state: 'configuring' | 'live'; serverId: number | null; serverName: string | null;
  createdAt: string; wentLiveAt: string | null; leaveControl: number | null; currentMap: string | null;
  bookingId: number | null; saferoomGameId: number | null;
  origin: string | null; kind: string | null; hrPick: number; hrPickBy: string | null; hrPickByName: string | null;
  hrPickAt: string | null; scoringRule: string; scoreModeSentAt: string | null;
}

interface PlayerRow extends Partial<Pick<PresenceRow, 'state' | 'since' | 'remaining_s' | 'remaining_at' | 'held' | 'hold_until'>> {
  steamid: string; name: string; team: 'a' | 'b'; discordId: string | null; connectedAt: string | null;
  /** 'web' for a roster the site built, 'udp' for one read off a game server. */
  source: string;
}

export function buildLiveBoard(db: DB, opts: { voice: VoiceLookup | null; now?: Date }): LiveBoard {
  const now = opts.now ?? new Date();
  const matches = db.prepare(
    `SELECT m.id, m.campaign, m.state, m.server_id AS serverId, s.name AS serverName,
            m.created_at AS createdAt, m.went_live_at AS wentLiveAt, m.leave_control AS leaveControl,
            l.current_map AS currentMap, m.booking_id AS bookingId, m.saferoom_game_id AS saferoomGameId,
            m.origin, m.kind, m.hr_pick AS hrPick, m.hr_pick_by AS hrPickBy, pk.name AS hrPickByName,
            m.hr_pick_at AS hrPickAt, m.scoring_rule AS scoringRule, m.score_mode_sent_at AS scoreModeSentAt
     FROM matches m
     LEFT JOIN servers s ON s.id = m.server_id
     LEFT JOIN players pk ON pk.steamid = m.hr_pick_by
     LEFT JOIN match_live l ON l.match_id = m.id
     WHERE m.state IN ('configuring', 'live') ORDER BY m.id DESC`,
  ).all() as MatchRow[];

  const playersOf = db.prepare(
    `SELECT mp.player_id AS steamid, p.name, mp.team, p.discord_id AS discordId, mp.connected_at AS connectedAt,
            mp.source,
            pr.state, pr.since, pr.remaining_s, pr.remaining_at, pr.held, pr.hold_until
     FROM match_players mp
     JOIN players p ON p.steamid = mp.player_id
     LEFT JOIN match_presence pr ON pr.match_id = mp.match_id AND pr.steamid = mp.player_id
     WHERE mp.match_id = ? ORDER BY mp.team, p.name`,
  );
  const lookOf = db.prepare(
    'SELECT title, preset, layers, at FROM map_looks WHERE match_id = ? ORDER BY at DESC, id DESC LIMIT 1',
  );
  const scoreOf = db.prepare(
    'SELECT COALESCE(SUM(team_a_score), 0) AS a, COALESCE(SUM(team_b_score), 0) AS b FROM match_live_maps WHERE match_id = ?',
  );

  const mode = healthRunRealMode(db);
  return {
    now: now.toISOString(),
    healthRunMode: mode,
    holdMaxMinutes: Math.round(holdMaxSeconds(db) / 60),
    lowAlertSeconds: lowAlertSeconds(db),
    matches: matches.map((m) => {
      const poppedMs = toMs(m.createdAt);
      // The reaper's own read (src/noShow.ts), so a player the board calls
      // rejected by the file check is one the no-show abort spares.
      const drops = signonDropsSincePop(db, m.id);
      const phase = m.state === 'live' ? phaseFor(db, m.id) : null;
      const score = scoreOf.get(m.id) as { a: number; b: number };

      const noShow = noShowClock(db, m.id, now);
      // The newest map the funnel heard of, not match_live's current_map:
      // that one moves at go-live, and loading is what happens before it.
      const funnel = funnelFor(db, m.id, null);
      const players = (playersOf.all(m.id) as PlayerRow[]).map((p): BoardPlayer => {
        let status: BoardStatus;
        if (p.state === 'dropped' && p.since) {
          const held = p.held === 1;
          status = {
            kind: 'dropped',
            sinceS: secondsSince(Date.parse(p.since), now),
            remainingS: remainingNow({ state: 'dropped', remaining_s: p.remaining_s ?? null, remaining_at: p.remaining_at ?? null, held: p.held ?? 0 }, now),
            held,
            holdLeftS: held && p.hold_until ? Math.max(0, Math.ceil((Date.parse(p.hold_until) - now.getTime()) / 1000)) : null,
          };
        } else if (p.state === 'connected' || p.connectedAt !== null || p.source === 'udp') {
          // connected_at alone covers a match that was already running when
          // this table arrived, and a box whose first connect line was lost.
          //
          // source = 'udp' covers the roster of a match started in game: it
          // was read off a server where those players were playing, which is
          // why they are on it. Neither of the two writers that would say so
          // can ever fire for them, because the plugin emits PLAYER connect
          // only for a client joining a match that already holds a roster, so
          // without this every player of every self-started match read "Never
          // connected" for the whole match.
          status = { kind: 'connected', remainingS: p.remaining_s ?? null };
        } else {
          status = { kind: 'never_connected', sincePopS: secondsSince(poppedMs, now), deadlineS: noShow?.deadlineS ?? null };
        }

        let reason: BoardReason | null = null;
        if (status.kind !== 'connected') {
          const drop = drops.get(p.steamid);
          if (drop) reason = { kind: 'signon_drop', at: drop.at };
          else if (opts.voice && p.discordId && opts.voice.inVoice(p.discordId) === false) reason = { kind: 'not_in_voice' };
        }
        return { steamid: p.steamid, name: p.name, team: p.team, status, reason, funnel: funnel.get(p.steamid) ?? null };
      });

      const clocks: BoardClock[] = [];
      for (const p of players) {
        if (p.status.kind === 'dropped' && p.status.remainingS !== null) {
          clocks.push({ kind: 'abandon', steamid: p.steamid, name: p.name, remainingS: p.status.remainingS, held: p.status.held, holdLeftS: p.status.holdLeftS });
        }
      }

      return {
        id: m.id,
        campaign: m.campaign,
        map: m.currentMap,
        state: m.state === 'configuring'
          ? (m.serverId === null ? 'waiting' : 'configuring')
          : (phase?.state === 'paused' ? 'paused' : 'live'),
        phase: phase?.state ?? null,
        server: m.serverId !== null && m.serverName !== null ? { id: m.serverId, name: m.serverName } : null,
        teamAScore: score.a,
        teamBScore: score.b,
        elapsedS: secondsSince(m.wentLiveAt ? toMs(m.wentLiveAt) : poppedMs, now),
        spectate: spectateFor(db, m.serverId),
        leaveControl: m.leaveControl === null ? 'unknown' : m.leaveControl === 1 ? 'ok' : 'old_plugin',
        // A live match the site never set up is one src/selfStarted.ts
        // adopted, and went_live_at is what says so: setupMatch stamps it and
        // the adoption deliberately does not (src/admin/players.ts reads the
        // column the same way). A configuring match is always the site's own.
        leaveTracking: !(m.state === 'live' && m.wentLiveAt === null),
        teamA: players.filter((p) => p.team === 'a'),
        teamB: players.filter((p) => p.team === 'b'),
        clocks,
        noShow,
        bookingId: m.bookingId,
        saferoomGameId: m.saferoomGameId,
        look: lookFrom(lookOf.get(m.id) as LookRow | undefined),
        healthRun: {
          ...hrPickView(mode, {
            state: m.state, origin: m.origin, kind: m.kind, booking_id: m.bookingId, hr_pick: m.hrPick,
            scoring_rule: m.scoringRule, score_mode_sent_at: m.scoreModeSentAt, hr_pick_by: m.hrPickBy, hr_pick_at: m.hrPickAt,
          }),
          byName: m.hrPickByName,
        },
      };
    }),
  };
}

interface LookRow { title: string; preset: string; layers: string | null; at: number }

function lookFrom(r: LookRow | undefined): BoardMatch['look'] {
  if (!r) return null;
  let layers: LookLayers | null = null;
  try { layers = r.layers ? JSON.parse(r.layers) as LookLayers : null; } catch { /* a bad row reads as no layers */ }
  return { title: r.title, preset: r.preset, layers, at: new Date(r.at).toISOString() };
}
