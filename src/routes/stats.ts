import type { FastifyInstance } from 'fastify';
import { plannedScoringRule } from '../healthRunMode.js';
import { avatarsOf } from '../avatars.js';
import { mapLooksFor } from '../mapLooks.js';
import type { DB } from '../db.js';
import { createReadStream } from 'node:fs';
import { makeOptionalViewer, makeRequireActive } from './guards.js';
import {
  ENDORSE_ERROR_TEXT, allTitles, endorseState, endorsementBoard, giveEndorsement, pendingEndorsements,
} from '../endorsements.js';
import { resolveDemoPath } from '../demos.js';
import { publicUrlFor, type R2Config } from '../r2.js';
import { getLiveMatches, mapStatsFor, eventsFor } from '../liveView.js';

/** Every event a finished match can have. A four map night records around a
 *  thousand; the bound exists so a runaway feed cannot become a multi-megabyte
 *  page, not to window anything a real match produces. */
const MATCH_EVENT_LIMIT = 20_000;
import { getCampaignPool } from '../settings.js';
import { completedPug, saferoomColumns, saferoomOf, stockScored } from '../matchKinds.js';
import { viewerFor, canViewMatch, visibleMatchesSql } from '../matchVisibility.js';
import { mapDetail, mapIndex } from '../playerStats.js';
import { loadMultiplierTable, publicMultipliers } from '../mapMultipliers.js';
import { seasonOneLive } from '../seasonThemes.js';
import { matchForecast } from '../rating.js';
import { gameNumbers, matchSrChange, seasonRules } from '../seasonRules.js';
import { currentSeasonId, getPlayer, saveProfileFields } from '../players.js';
import { getSession } from '../session.js';
import { inGoodStanding } from '../standing.js';
import { STAT_DEFS, statDef } from '../statKeys.js';
import { roundAttribution, unrecordedOrdinals } from '../roundStats.js';
import { leaderboardData, parseProfileScope, profileData } from '../playerQueries.js';
import { DAMAGE_AS_SI, DMG_TO_INCAPPED, netDamageAsSi } from '../siDamage.js';
import { notBannedSql } from '../banState.js';
import { listSeasons } from '../seasons.js';
import { sameName } from '../identity.js';
import { sessionsForMatch } from '../sourcetvSessions.js';
import { abortCauseOf, abortParties } from '../matchAborts.js';
import { isActiveStaff } from '../serverChat.js';
import { matchWinLine } from '../winProb.js';
import { formOption } from '../winForm.js';
import { winLiveOption } from '../winLive/liveState.js';
import { bookedSidesFor } from '../matchSides.js';
import { publicHealthRun, type PublicHealthRun } from '../altScoringReport.js';
import { widgetData } from '../widgets.js';
import { QUEUE_SIZE } from '../queue.js';

/** A face on the recent-matches list. */
interface ListPlayer { steamid: string; name: string; avatar: string | null }

export interface StatsRouteOpts {
  db: DB; demoDir?: string; r2?: R2Config | null;
  /** The public queue (Matchmaker.publicQueue), for the queue widget. Absent,
   *  the widget payload carries no queue. */
  queue?: () => { count: number; players: { steamid: string }[] };
}

const RECENT_MATCH_LIMIT = 50;

/** The name a side of match `m` goes by in a list of many matches: its
 *  top-rated player going in (displaySr's mu - 2 sigma, from rating_history),
 *  else the first one rostered. "Team A" means nothing across matches, since
 *  a and b are labels dealt afresh every match; "alice's team" does. */
function teamLeadSql(team: 'a' | 'b'): string {
  return `(SELECT COALESCE(lp.name, lmp.player_id) FROM match_players lmp
             LEFT JOIN players lp ON lp.steamid = lmp.player_id
             LEFT JOIN rating_history lrh ON lrh.match_id = lmp.match_id AND lrh.player_id = lmp.player_id
             WHERE lmp.match_id = m.id AND lmp.team = '${team}'
             ORDER BY lrh.mu_before IS NULL, lrh.mu_before - 2 * lrh.sigma_before DESC, lmp.rowid
             LIMIT 1)`;
}

/** Strip self-only stats unless the requester IS the subject.
 *
 *  Enforced here rather than in the UI on purpose: a value the server sends is
 *  a value the viewer can read, regardless of what the page chooses to render. */
function visibleStats(
  raw: Record<string, number>, subject: string, viewer: string | null,
): Record<string, number> {
  // A null viewer is anonymous, and null never equals a steamid, so every
  // self-only stat is stripped. No special case needed.
  const isSelf = viewer !== null && viewer === subject;
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(raw)) {
    const def = statDef(k);
    if (!def) continue;
    if (def.visibility === 'self' && !isSelf) continue;
    out[k] = v;
  }
  return out;
}

export async function statsRoutes(app: FastifyInstance, opts: StatsRouteOpts): Promise<void> {
  const { db } = opts;
  const demoDir = opts.demoDir ?? '';
  // These are PUBLIC read routes: a leaderboard nobody can see is not a
  // leaderboard, and people want to link results to friends who have not
  // signed up. The viewer is still identified when present, because
  // self-visibility stats depend on it. Everything that MUTATES state, and
  // the personal /api/state dashboard, stays behind requireActive in
  // routes/api.ts.
  const viewerOf = makeOptionalViewer(db);
  // The endorse routes are the exception to "public read routes" above: they
  // write, and what they read is one player's own choices.
  const requireActive = makeRequireActive(db);
  /** Whether an already-resolved active viewer is an admin. */
  const isAdminViewer = (steamid: string): boolean =>
    (db.prepare('SELECT is_admin FROM players WHERE steamid = ?').get(steamid) as
      { is_admin: number } | undefined)?.is_admin === 1;

  app.get('/api/leaderboard', async (req, reply) => {
    const raw = (req.query as { season?: string }).season;
    const data = leaderboardData(db, raw === undefined ? undefined : Number(raw));
    if (!data) return reply.code(404).send({ error: 'no such season' });
    return data;
  });

  app.get('/api/seasons', async () => ({ seasons: listSeasons(db) }));

  /** Season endorsement board: counts per kind, the total and how many
   *  different people gave them. Aggregate only, like the profile: nothing
   *  here says who endorsed whom. */
  app.get('/api/leaderboard/endorsements', async (req, reply) => {
    const raw = (req.query as { season?: string }).season;
    const seasonId = raw === undefined ? currentSeasonId(db) : Number(raw);
    const season = Number.isInteger(seasonId)
      ? db.prepare('SELECT id, name FROM seasons WHERE id = ?').get(seasonId) as { id: number; name: string } | undefined
      : undefined;
    if (!season) return reply.code(404).send({ error: 'no such season' });
    const rows = endorsementBoard(db, season.id);
    const faces = avatarsOf(db, rows.map((r) => r.steamid));
    return { season, rows: rows.map((r) => ({ ...r, avatar: faces.get(r.steamid) ?? null })) };
  });

  /** Per-stat ladder. `self`-visibility stats are refused here rather than
   *  filtered later: a "most skeeted" board is exactly what the private
   *  visibility rule exists to prevent, so it must not be reachable by URL. */
  app.get('/api/leaderboard/stat/:key', async (req, reply) => {
    const { key } = req.params as { key: string };
    const def = statDef(key);
    // Rankability is about DIRECTION, not visibility. Those used to coincide,
    // because the only high_bad stats were also the only self-visibility ones,
    // so this gate read `visibility !== 'public'` and happened to be right.
    // Making times_skeeted public (2026-09-18) separated them and opened a
    // "most times skeeted" board at this URL. A stat where a high number is
    // bad is not a ranking, and `standings.ts` already gates on high_good for
    // the same reason.
    if (!def || def.visibility !== 'public' || def.direction !== 'high_good') {
      return reply.code(404).send({ error: 'unknown stat' });
    }

    const q = req.query as { season?: string; limit?: string };
    const seasonId = q.season ? Number(q.season) : currentSeasonId(db);
    const limit = Math.min(Math.max(Math.trunc(Number(q.limit ?? 25) || 25), 1), 100);

    // Damage as SI ranks net of damage to incapped survivors
    // (src/siDamage.ts): summed with the part it loses, netted, then ordered.
    if (key === DAMAGE_AS_SI) {
      const parts = db.prepare(
        `SELECT mps.player_id AS steamid, p.name, p.avatar, mps.stat, SUM(mps.value) AS total
         FROM match_player_stats mps
         JOIN matches m ON m.id = mps.match_id
         JOIN players p ON p.steamid = mps.player_id
         WHERE mps.stat IN (?, ?) AND m.season_id = ? AND ${completedPug('m')}
           AND ${notBannedSql('mps.player_id')}
         GROUP BY mps.player_id, mps.stat`,
      ).all(DAMAGE_AS_SI, DMG_TO_INCAPPED, seasonId, new Date().toISOString()) as
        { steamid: string; name: string; avatar: string | null; stat: string; total: number }[];
      const by = new Map<string, { steamid: string; name: string; avatar: string | null; bag: Record<string, number> }>();
      for (const r of parts) {
        const e = by.get(r.steamid) ?? { steamid: r.steamid, name: r.name, avatar: r.avatar, bag: {} };
        e.bag[r.stat] = r.total;
        by.set(r.steamid, e);
      }
      const rows = [...by.values()]
        .filter((e) => e.bag[DAMAGE_AS_SI] !== undefined)
        .map((e) => ({ steamid: e.steamid, name: e.name, avatar: e.avatar, total: netDamageAsSi(e.bag) }))
        .sort((a, b) => b.total - a.total || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
        .slice(0, limit);
      return { stat: def, seasonId, rows };
    }

    const rows = db.prepare(
      `SELECT mps.player_id AS steamid, p.name, p.avatar, SUM(mps.value) AS total
       FROM match_player_stats mps
       JOIN matches m ON m.id = mps.match_id
       JOIN players p ON p.steamid = mps.player_id
       WHERE mps.stat = ? AND m.season_id = ? AND ${completedPug('m')}
         AND ${notBannedSql('mps.player_id')}
       GROUP BY mps.player_id
       ORDER BY total DESC, p.name ASC
       LIMIT ?`,
    ).all(key, seasonId, new Date().toISOString(), limit);

    return { stat: def, seasonId, rows };
  });

  app.get('/api/players/:steamid', async (req, reply) => {
    const { steamid } = req.params as { steamid: string };
    // ?season=N or ?season=career; nothing is the current season.
    const scope = parseProfileScope((req.query as { season?: string }).season);
    if (!scope) return reply.code(400).send({ error: 'bad season' });
    const data = profileData(db, steamid, viewerOf(req), scope);
    if (!data) return reply.code(404).send({ error: 'no such player' });
    return data;
  });

  /** A player's stream widgets (OBS browser sources). Public and keyless,
   *  like the profile: everything in it is already public on the site.
   *  ?tz= is minutes east of UTC (for "today"), ?since= epoch ms (the
   *  session start); garbage in either is ignored, not an error. */
  app.get('/api/widget/:steamid', async (req, reply) => {
    const { steamid } = req.params as { steamid: string };
    const q = req.query as { tz?: string; since?: string };
    const num = (v: string | undefined) => (v === undefined || v.trim() === '' ? Number.NaN : Number(v));
    const since = num(q.since);
    const data = widgetData(db, steamid, { tzOffsetMin: num(q.tz), since: Number.isFinite(since) ? since : null });
    reply.header('Cache-Control', 'no-store');
    if (!data) return reply.code(404).send({ error: 'no such player' });
    if (opts.queue) {
      const pq = opts.queue();
      // The lobby size the queue page counts to (web/src/queueSize.ts).
      data.queue = { count: pq.count, size: QUEUE_SIZE, inQueue: pq.players.some((p) => p.steamid === steamid) };
    }
    return data;
  });

  /** A player editing their own profile. The steamid comes from the session
   *  and never from the body: there is no "edit as" and no admin override on
   *  this route, so a body carrying somebody else's id is ignored rather than
   *  honoured. A test pins that.
   *
   *  Members in good standing only. A bio and a row of social links are
   *  public text on a public page, and an account nobody has let in, or one
   *  that has been banned, has no business publishing any. Reading your own
   *  profile is a different route and stays open. */
  app.post('/api/profile', async (req, reply) => {
    const steamid = getSession(req, db);
    if (!steamid || !getPlayer(db, steamid)) {
      return reply.code(401).send({ error: 'not logged in' });
    }
    if (!inGoodStanding(db, steamid)) return reply.code(403).send({ error: 'not an active player' });
    const result = saveProfileFields(db, steamid, req.body);
    if (!result.ok) return reply.code(400).send({ error: result.error });
    return { ok: true };
  });

  /** What is being played right now. Public: the whole point is that someone
   *  who is not in the game, and may not have an account, can watch. A
   *  player's linked Discord name is the one thing here that is
   *  viewer-dependent: it goes out only to a signed-in player in good
   *  standing, never to an anonymous visitor or one who is banned, inactive,
   *  or merged (see standing.ts inGoodStanding, which viewerOf already
   *  applies). discord_id itself is never selected at all. */
  app.get('/api/live', async (req) => {
    const viewer = viewerOf(req);
    // Team form on the win chance line is the win_chance_form setting, or an
    // admin viewer, who sees it before it goes public (src/winForm.ts). The
    // same for the line moving during a half (win_chance_live).
    const admin = viewer !== null && isAdminViewer(viewer);
    return { matches: getLiveMatches(db, viewer !== null, formOption(db, admin), winLiveOption(db, admin)) };
  });

  /** Every map that has been played, so the map pages are discoverable. */
  // `pool` is the current vote rotation, so the page can put what you might
  // actually play tonight above what you cannot. Out of rotation is not out of
  // sight: those campaigns keep every stat, they just sort below.
  // `multipliers` is the season's per-map score multiplier and the saferoom
  // rate that set it (src/mapMultipliers.ts), so players can see why a map is
  // worth what it is. Season 1 brings the new numbers in, so before the flip
  // there is nothing to show (seasonOneLive). Read once: the table only
  // changes with a deploy.
  const multiplierTable = loadMultiplierTable();
  const multipliers = (maps: string[]) => (seasonOneLive(db) ? publicMultipliers(multiplierTable, maps) : null);
  app.get('/api/maps', async () => {
    const maps = mapIndex(db);
    return { maps, pool: getCampaignPool(db), multipliers: multipliers(maps.map((m) => m.map)) };
  });

  /** Everyone's record on one map. Counterpart to the profile's by-map view. */
  app.get('/api/maps/:map', async (req, reply) => {
    const { map } = req.params as { map: string };
    const d = mapDetail(db, map);
    if (!d) return reply.code(404).send({ error: 'no such map' });
    return { ...d, multiplier: multipliers([d.map])?.maps[d.map] ?? null };
  });

  /** The recent matches list, one season at a time: `?season=N` (a season
   *  id), `?season=all`, or the current season when absent. An unknown season
   *  is a 404 like the leaderboard's. `?before=<id>` pages back from the
   *  lowest id already shown; `more` says whether anything is left past this
   *  page. `summary` is the header's figures over the WHOLE scope, not just the
   *  page in hand, so "Matches" is the season's count, not 50. */
  app.get('/api/matches', async (req, reply) => {
    const q = req.query as { season?: string; before?: string };
    let season: { id: number; name: string; current: boolean } | null = null;
    if (q.season !== 'all') {
      const id = q.season === undefined ? currentSeasonId(db) : Number(q.season);
      const row = Number.isInteger(id)
        ? db.prepare('SELECT id, name, ended_at FROM seasons WHERE id = ?').get(id) as { id: number; name: string; ended_at: string | null } | undefined
        : undefined;
      if (!row) return reply.code(404).send({ error: 'no such season' });
      season = { id: row.id, name: row.name, current: row.ended_at === null };
    }
    const before = q.before === undefined ? null : Number(q.before);
    if (before !== null && !(Number.isInteger(before) && before > 0)) return reply.code(400).send({ error: 'bad before' });
    // A scrim or tournament match with participants-only or staff-only
    // visibility has no business in the public recent-matches list; vis.sql
    // narrows the row set the same way canViewMatch would judge each row.
    // The summary goes through the same filter, so a hidden match is not
    // counted (or named the closest) where it cannot be listed.
    const v = viewerFor(db, viewerOf(req));
    const vis = visibleMatchesSql(v, 'm');
    const scopeSql = `m.state = 'completed' AND ${vis.sql}${season ? ' AND m.season_id = ?' : ''}`;
    const scopeParams = season ? [...vis.params, season.id] : [...vis.params];
    const page = db.prepare(
      `SELECT m.id, m.campaign, m.ended_at AS endedAt, m.team_a_score AS teamAScore, m.team_b_score AS teamBScore, m.winner,
              m.forfeit_team AS forfeitTeam, m.booking_id AS bookingId, m.season_id AS seasonId, m.kind AS kind,
              (SELECT GROUP_CONCAT(n, ' and ') FROM (SELECT COALESCE(p.name, a.player_id) AS n FROM match_abandons a
                 LEFT JOIN players p ON p.steamid = a.player_id
                 WHERE a.match_id = m.id AND a.decided IS NOT NULL ORDER BY a.player_id)) AS abandonedBy,
              ${teamLeadSql('a')} AS teamALead, ${teamLeadSql('b')} AS teamBLead,
              ${saferoomColumns('m')}
       FROM matches m WHERE ${scopeSql}${before !== null ? ' AND m.id < ?' : ''} ORDER BY m.id DESC LIMIT ?`,
    ).all(...scopeParams, ...(before !== null ? [before] : []), RECENT_MATCH_LIMIT + 1) as ({ id: number; bookingId: number | null; srStartedAt: string | null; srGame: number | null } & Record<string, unknown>)[];
    // One row past the page is how `more` is known without a second count.
    const more = page.length > RECENT_MATCH_LIMIT;
    const matches = page.slice(0, RECENT_MATCH_LIMIT);
    // Each row's two rosters, for the faces on the list: one query for the
    // whole page rather than one per match.
    const ids = matches.map((m) => m.id);
    const rosters = new Map<number, { a: ListPlayer[]; b: ListPlayer[] }>();
    if (ids.length > 0) {
      const rows = db.prepare(
        `SELECT mp.match_id AS matchId, mp.team, mp.player_id AS steamid, p.name, p.avatar
           FROM match_players mp JOIN players p ON p.steamid = mp.player_id
          WHERE mp.match_id IN (${ids.map(() => '?').join(',')}) ORDER BY mp.si_damage DESC`,
      ).all(...ids) as { matchId: number; team: 'a' | 'b'; steamid: string; name: string; avatar: string | null }[];
      for (const r of rows) {
        const slot = rosters.get(r.matchId) ?? { a: [], b: [] };
        (r.team === 'a' ? slot.a : slot.b).push({ steamid: r.steamid, name: r.name, avatar: r.avatar });
        rosters.set(r.matchId, slot);
      }
    }
    // A scrim or tournament game a viewer may see goes by its teams' names,
    // not the PUG's Team A / Team B. Only rows with a booking behind them pay
    // for the lookup. A Saferoom Night game (a scrim with no booking) says
    // which night and game it was instead, null for every other match.
    return {
      matches: matches.map(({ bookingId, srStartedAt, srGame, ...m }) => {
        const booked = bookingId !== null ? bookedSidesFor(db, m.id) : null;
        const players = rosters.get(m.id) ?? { a: [], b: [] };
        const saferoom = saferoomOf({ srStartedAt, srGame });
        return booked ? { ...m, players, booked, saferoom } : { ...m, players, saferoom };
      }),
      more,
      summary: matchListSummary(db, scopeSql, scopeParams),
      season,
    };
  });

  app.get('/api/matches/:id', async (req, reply) => {
    const viewer = viewerOf(req);
    const id = Number((req.params as { id: string }).id);
    // A match still being played has no result yet, and everything below
    // (rounds, per-map stats, the forecast) is built for a finished one.
    // Every admin-feed post about a live match links here, so rather than
    // 404 until it ends, a match still in progress gets a small payload of
    // its own: just enough to say so and point at the live view. Never the
    // server address, the token or anything else live-only.
    const inProgress = db.prepare(
      'SELECT campaign, state, server_id AS serverId FROM matches WHERE id = ?',
    ).get(id) as { campaign: string; state: string; serverId: number | null } | undefined;
    if (!inProgress) return reply.code(404).send({ error: 'no such match' });
    // Same 404, same body, as a match that does not exist at all: an id must
    // not leak whether a scrim or staff-only match is out there, live or not.
    if (!canViewMatch(db, viewerFor(db, viewer), id)) return reply.code(404).send({ error: 'no such match' });
    if (inProgress.state === 'configuring' || inProgress.state === 'live') {
      const state = inProgress.state === 'live' ? 'live' : inProgress.serverId === null ? 'waiting' : 'configuring';
      // Players are told before they play when it is health-run scored
      // (src/healthRunMode.ts plannedScoringRule: the staff pick counts until
      // the mode is sent, the stored rule after).
      return { ongoing: true, id, campaign: inProgress.campaign, state, healthRun: plannedScoringRule(db, id) === 'hr2' };
    }
    // 'aborted' as well as 'completed'. An abandoned or reaped match used to
    // 404 here, which meant the Discord card's own "Match page" link led
    // nowhere and there was no record anywhere of who was in it or how far it
    // got. archiveAborted (src/matchArchive.ts) now writes the same
    // match_maps / match_players rows a completed match has, so everything
    // below serves one with no special case; a NULL `winner` is what tells
    // the page no result was reached. 'aborted' also covers a VOIDED match,
    // which is a completed one flipped over with voided_at set, so the void
    // reason rides along for the page to say so.
    const match = db.prepare(
      `SELECT id, campaign, state, ended_at AS endedAt, team_a_score AS teamAScore, team_b_score AS teamBScore,
              winner, voided_at AS voidedAt, void_reason AS voidReason, restored_at_map AS restoredAtMap,
              forfeit_team AS forfeitTeam,
              kind,
              (SELECT GROUP_CONCAT(n, ' and ') FROM (SELECT COALESCE(p.name, a.player_id) AS n FROM match_abandons a
                 LEFT JOIN players p ON p.steamid = a.player_id
                 WHERE a.match_id = m.id AND a.decided IS NOT NULL ORDER BY a.player_id)) AS abandonedBy
       FROM matches m WHERE id = ? AND state IN ('completed', 'aborted')`,
    ).get(id);
    if (!match) return reply.code(404).send({ error: 'no such match' });
    // Per-map player stats come from the end-of-map snapshots kept by the
    // live pipeline; the authoritative dump only carries match totals. Absent
    // for any match played before that existed, hence the ?? {}.
    const byMap = mapStatsFor(db, id);
    // `recorded` false means the stored score is not a result (a round the
    // plugin could not attribute or read), and the page must say "not
    // recorded" instead of 0 to 0. See unrecordedOrdinals for the rule.
    const unrecorded = unrecordedOrdinals(db, id);
    // The look (time of day, weather) l4d_nightmode had on each map, from its
    // log lines; null for a match played before the plugin logged one.
    const looks = mapLooksFor(db, id);
    const maps = (db.prepare(
      'SELECT ordinal, map, team_a_score AS teamAScore, team_b_score AS teamBScore FROM match_maps WHERE match_id = ? ORDER BY ordinal',
    ).all(id) as { ordinal: number }[]).map((mp) => ({
      ...mp, stats: byMap.get(mp.ordinal) ?? {}, recorded: !unrecorded.has(mp.ordinal), look: looks.get(mp.ordinal) ?? null,
    }));
    const statRows = db.prepare(
      'SELECT player_id, stat, value FROM match_player_stats WHERE match_id = ?',
    ).all(id) as { player_id: string; stat: string; value: number }[];
    const byPlayer = new Map<string, Record<string, number>>();
    for (const sr of statRows) {
      const bucket = byPlayer.get(sr.player_id) ?? {};
      bucket[sr.stat] = sr.value;
      byPlayer.set(sr.player_id, bucket);
    }
    const titles = allTitles(db);
    // A placement game shows no SR change, the game that completed placement
    // shows the rank it placed into (src/seasonRules.ts gamePhase).
    const matchSeason = (db.prepare('SELECT season_id FROM matches WHERE id = ?').get(id) as { season_id: number } | undefined)?.season_id;
    const rules = matchSeason === undefined ? null : seasonRules(db, matchSeason);
    const gameNo = gameNumbers(db, id);
    const players = (db.prepare(
      `SELECT mp.player_id AS steamid, p.name, p.discord_name AS discordName, mp.team, mp.duo_partner,
              mp.si_damage, mp.si_kills, mp.common_kills, mp.ff_dealt, mp.revives,
              rh.mu_before, rh.sigma_before, rh.mu_after, rh.sigma_after
       FROM match_players mp
       JOIN players p ON p.steamid = mp.player_id
       LEFT JOIN rating_history rh ON rh.match_id = mp.match_id AND rh.player_id = mp.player_id
       WHERE mp.match_id = ?`,
    ).all(id) as any[]).map((p) => ({
      steamid: p.steamid, name: p.name, team: p.team,
      // Only when it says something the steam name does not, AND only for a
      // signed-in viewer in good standing: an anonymous request, or one from
      // a banned/inactive/merged account, gets null here for every player,
      // same as an unlinked or matching Discord name does.
      discordName: viewer !== null && p.discordName && !sameName(p.name, p.discordName) ? p.discordName : null,
      title: titles.get(p.steamid) ?? null,
      // Their duo partner's steamid when they queued as a duo, else null.
      duoPartner: p.duo_partner ?? null,
      siDamage: p.si_damage, siKills: p.si_kills, commonKills: p.common_kills, ffDealt: p.ff_dealt, revives: p.revives,
      // Null, not 0, when the rating never touched them: "+0" claims a result.
      ...matchSrChange(rules, gameNo.get(p.steamid), p),
      stats: visibleStats(byPlayer.get(p.steamid) ?? {}, p.steamid, viewer),
    }));
    // Per-round side attribution. Derived, not stored: see src/roundStats.ts.
    // teamOf comes from match_players, which is the authoritative roster
    // written at completion, rather than from anything on the live feed.
    const teamOf = new Map(players.map((p) => [p.steamid, p.team as 'a' | 'b']));
    // roundAttribution carries score and endedAt through from the same
    // roundsFor() query it already runs internally. This used to run that
    // query a second time here and join the two results by array index; one
    // query, no positional join.
    const rounds = roundAttribution(db, id, teamOf);

    // Only demos for maps the match actually has. The recorder opens a demo
    // on every map load under the match token, including the post-finale
    // map the server rolls to after the match has ended, so a file can exist
    // for an ordinal match_maps never had. This route serves completed
    // matches only; the live view (getLiveMatches) keeps every demo because
    // its map list is still growing.
    const demos = db.prepare(
      `SELECT d.ordinal, d.map, d.bytes FROM match_demos d
       JOIN match_maps mm ON mm.match_id = d.match_id AND mm.ordinal = d.ordinal
       WHERE d.match_id = ? ORDER BY d.ordinal`,
    ).all(id);

    const nameOf = (sid: string) =>
      (players.find((p) => p.steamid === sid)?.name) ?? sid;
    // The WHOLE feed, with its timing. This used to take eventsFor's default,
    // which is the live page's 40-newest window, and dropped half and tMs on
    // the way out. A completed match is a record, not a ticker: the clear
    // latency table then saw two minutes of finale and did undefined minus
    // undefined for every pair (NaN averages, three players, 2026-09-13).
    const events = eventsFor(db, id, MATCH_EVENT_LIMIT).map((e) => ({
      seq: e.seq, kind: e.kind, mapOrdinal: e.mapOrdinal, half: e.half, tMs: e.tMs, value: e.value,
      actor: { steamid: e.actor, name: nameOf(e.actor) },
      target: e.target ? { steamid: e.target, name: nameOf(e.target) } : null,
    }));

    // Admin only, for judging whether the balancer is any good. Withheld from
    // players on purpose: "you were meant to lose" is not a thing anyone
    // should be able to read off a match page, and the same number would be
    // read as an excuse the moment it is public. Absent, not null, for a
    // non-admin, so the client cannot tell a forecast exists at all.
    const forecast = viewer && isAdminViewer(viewer) ? matchForecast(db, id) : undefined;

    // Who was watching over SourceTV, admin only. Same reasoning as the
    // forecast above: a spectator is evidence of a connection, never proof of
    // who was behind it, and that is not something to hand every visitor.
    // Absent, not an empty array, for anyone else, so the client cannot tell
    // sessions exist at all.
    const sourcetv = viewer && isAdminViewer(viewer) ? sessionsForMatch(db, id) : undefined;

    // Who an abort was about (never connected, turned away by the file
    // check, walked) and what each got, staff only: the public wording of an
    // abort names nobody at fault (ABORT_REASON). Absent for anyone else.
    const aborted = (match as { state: string; voidedAt: string | null }).state === 'aborted'
      && (match as { voidedAt: string | null }).voidedAt === null;
    const abortWho = aborted && viewer && isActiveStaff(db, viewer)
      ? { reason: abortCauseOf(db, id), parties: abortParties(db, id) } : undefined;

    // Win chance after every half, from the scoreboard alone (both teams start
    // at 50%, ratings play no part), so unlike the forecast above it is
    // public. Null when the score cannot carry a line; see matchWinLine.
    // Team form is in it when win_chance_form is on, or for an admin viewer,
    // and so are the stored points during halves with win_chance_live.
    let winLine: ReturnType<typeof matchWinLine> = null;
    try {
      const admin = viewer !== null && isAdminViewer(viewer);
      winLine = matchWinLine(db, id, undefined, { form: formOption(db, admin), live: winLiveOption(db, admin) });
    } catch (err) {
      req.log.warn({ err, matchId: id }, 'win line failed');
    }

    // Health-run scoring (a test rule, never the result): each half under the
    // test rule and the totals, for a completed, unvoided match with alt data.
    // Behind the same visibility check as everything above, and nothing staff
    // only in it. Guarded: a failure here must never cost the page.
    let healthRun: PublicHealthRun | null = null;
    try {
      healthRun = publicHealthRun(db, id);
    } catch (err) {
      req.log.warn({ err, matchId: id }, 'health-run scoring failed');
    }

    const booked = bookedSidesFor(db, id);
    // A Saferoom Night game's night and game number for the page's strip
    // (unranked, no booking behind it); null for every other match.
    const saferoom = saferoomOf(db.prepare(`SELECT ${saferoomColumns('m')} FROM matches m WHERE m.id = ?`)
      .get(id) as { srStartedAt: string | null; srGame: number | null });
    return {
      ongoing: false, match, maps, players, rounds, demos, events, statDefs: STAT_DEFS, winLine,
      // Absent when the match has no test scoring to show.
      ...(healthRun ? { healthRun } : {}),
      // Team names and the event for a scrim or tournament game; absent for a PUG.
      ...(booked ? { booked } : {}),
      saferoom,
      ...(forecast ? { forecast } : {}),
      ...(abortWho ? { abortWho } : {}),
      ...(sourcetv ? { sourcetv } : {}),
    };
  });

  /** One player's endorse panel for one match: who they may endorse, what
   *  they already gave, what is left. Their own choices only. */
  app.get('/api/matches/:id/endorse', async (req, reply) => {
    const steamid = requireActive(req, reply);
    if (!steamid) return;
    return endorseState(db, Number((req.params as { id: string }).id), steamid);
  });

  /** Give one endorsement. The giver is the session and never the body, so a
   *  body naming somebody else as `from` is ignored. A test pins that. Every
   *  rule is enforced in src/endorsements.ts, which the Discord button calls
   *  as well. Not rate limited: nothing on this site is yet (September audit),
   *  and this belongs in that work when it lands. */
  app.post('/api/matches/:id/endorse', async (req, reply) => {
    const steamid = requireActive(req, reply);
    if (!steamid) return;
    const matchId = Number((req.params as { id: string }).id);
    const body = (req.body ?? {}) as { to?: unknown; kind?: unknown };
    if (typeof body.to !== 'string' || typeof body.kind !== 'string') {
      return reply.code(400).send({ error: 'to and kind are required', code: 'bad_kind' });
    }
    const r = Number.isInteger(matchId)
      ? giveEndorsement(db, { matchId, from: steamid, to: body.to, kind: body.kind })
      : { ok: false as const, error: 'no_match' as const };
    if (!r.ok) return reply.code(400).send({ error: ENDORSE_ERROR_TEXT[r.error], code: r.error });
    return { ok: true, remaining: r.remaining, state: endorseState(db, matchId, steamid) };
  });

  /** Recent matches this player can still endorse on, for the quiet bar. */
  app.get('/api/endorse/pending', async (req, reply) => {
    const steamid = requireActive(req, reply);
    if (!steamid) return;
    return { pending: pendingEndorsements(db, steamid) };
  });

  /**
   * Download one match demo. Public, at the user's request (2026-09-11).
   *
   * The bytes were behind a login because a demo is 100+ MB served off the
   * same two cores that are holding 100 tick, so anonymous bulk downloading
   * competes with srcds for I/O and bandwidth. That tradeoff has not gone
   * away; it was accepted deliberately so demos can be shared with people who
   * have no account. If the box ever starts struggling under demo traffic,
   * restoring `requireActive` here is the one-line fix.
   */
  app.get('/api/matches/:id/demos/:ordinal', async (req, reply) => {
    const { id, ordinal } = req.params as { id: string; ordinal: string };
    // Same rule as the match page: a demo behind participants-only or
    // staff-only visibility answers like it does not exist, not like it is
    // merely forbidden.
    if (!canViewMatch(db, viewerFor(db, viewerOf(req)), Number(id))) {
      return reply.code(404).send({ error: 'no such demo' });
    }

    // R2 first. Once a demo is up there the bytes never come through this
    // process again: the redirect hands the browser straight to Cloudflare, the
    // friendly filename rides on the object's Content-Disposition, and the game
    // server's network is left for the game. The local branch below stays for
    // demos not yet swept and for an install with no R2 configured at all.
    const stored = db
      .prepare('SELECT r2_key AS r2Key FROM match_demos WHERE match_id = ? AND ordinal = ?')
      .get(Number(id), Number(ordinal)) as { r2Key: string | null } | undefined;
    if (stored?.r2Key && opts.r2) {
      return reply.redirect(publicUrlFor(opts.r2, stored.r2Key), 302);
    }

    const found = resolveDemoPath(db, Number(id), Number(ordinal), demoDir);
    if (!found) return reply.code(404).send({ error: 'no such demo' });
    reply.header('Content-Type', 'application/octet-stream');
    reply.header('Content-Length', String(found.bytes));
    // Served under a SHORT name, not the on-disk one. The stored filename
    // carries a 32-char token, and `playdemo` takes the filename with no
    // extension, so the real name means typing 60+ characters into the Source
    // console with no tab completion. pug8-1 is match 8, map 1.
    const friendly = `pug${Number(id)}-${Number(ordinal) + 1}.dem`;
    reply.header('Content-Disposition', `attachment; filename="${friendly}"`);
    return reply.send(createReadStream(found.path));
  });
}

/** The recent matches header over a whole scope (`where` on `matches m`):
 *  how many, how many campaigns, the average margin, and the closest and
 *  widest games. Deliberately not "Team A wins": a and b are labels dealt
 *  afresh every match, so a win rate under them describes nobody, while a
 *  margin is a property of the match itself. A tie goes to the newer match.
 *  Null when the scope has no matches. */
function matchListSummary(db: DB, where: string, params: (string | number)[]) {
  const totals = db.prepare(
    `SELECT COUNT(*) AS matches, COUNT(DISTINCT m.campaign) AS campaigns,
            AVG(CASE WHEN ${stockScored('m')} THEN ABS(m.team_a_score - m.team_b_score) END) AS avgMargin
     FROM matches m WHERE ${where}`,
  ).get(...params) as { matches: number; campaigns: number; avgMargin: number | null };
  if (totals.matches === 0) return null;
  // Margins only on the stock scale (stockScored): a health-run match's
  // scores are on another scale. Null when the scope has none.
  const pick = (dir: 'ASC' | 'DESC') => (db.prepare(
    `SELECT m.id, m.campaign, m.team_a_score AS teamAScore, m.team_b_score AS teamBScore
     FROM matches m WHERE (${where}) AND ${stockScored('m')} ORDER BY ABS(m.team_a_score - m.team_b_score) ${dir}, m.id DESC LIMIT 1`,
  ).get(...params) as { id: number; campaign: string; teamAScore: number; teamBScore: number } | undefined) ?? null;
  return {
    matches: totals.matches,
    campaigns: totals.campaigns,
    avgMargin: Math.round(totals.avgMargin ?? 0),
    closest: pick('ASC'),
    widest: pick('DESC'),
  };
}
