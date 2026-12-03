/**
 * Health-run scoring real mode, site side
 * (docs/superpowers/specs/2026-12-03-health-run-scoring-real-mode-design.md).
 *
 * One admin setting decides what new queue PUGs are created for. The match's
 * rule (matches.scoring_rule) is fixed when it is created and only ever moved
 * DOWN to 'std', before the match goes live, when the server cannot run
 * health-run scoring (pug-match older than 0.3.53, or an l4dscores without
 * l4d_score_mode). The orchestrator always pushes l4d_score_mode, so a server
 * left at 1 by a previous match is reset to 0.
 */
import type { DB } from './db.js';
import { getSetting, setSetting } from './settings.js';
import { isUnknownCvar } from './leaveControl.js';
import { publishAdminEvent, type AdminEvent } from './adminFeed.js';

export const HEALTH_RUN_SETTING = 'health_run_real_mode';
export type HealthRunRealMode = 'off' | 'all_pugs';
export type ScoringRule = 'std' | 'hr2';

/** The first pug-match that understands health-run real mode. */
export const REAL_MODE_MIN_PLUGIN = '0.3.53';

/** The admin setting; anything but 'all_pugs' (missing, blank, a typo) is off. */
export function healthRunRealMode(db: DB): HealthRunRealMode {
  return getSetting(db, HEALTH_RUN_SETTING) === 'all_pugs' ? 'all_pugs' : 'off';
}

export function setHealthRunRealMode(db: DB, mode: HealthRunRealMode): void {
  setSetting(db, HEALTH_RUN_SETTING, mode);
}

/** The rule a new queue PUG is created for. Scrims, tournaments, bookings and
 *  self-started matches are always 'std' in this build and never ask. */
export function scoringRuleForNewQueuePug(db: DB): ScoringRule {
  return healthRunRealMode(db) === 'all_pugs' ? 'hr2' : 'std';
}

/** The version in an rcon reply to `sm_pug_version`, e.g.
 *  `"sm_pug_version" = "0.3.53" ( def. "0.3.53" )`, or null (an older
 *  pug-match has no such cvar and srcds answers Unknown command). */
export function pugVersionOf(reply: string): string | null {
  const m = /"sm_pug_version"\s*=\s*"(\d+(?:\.\d+){1,3})"/.exec(reply);
  return m ? m[1]! : null;
}

/** a >= b for dotted versions ("0.3.53" >= "0.3.9"). */
export function versionAtLeast(a: string, b: string): boolean {
  const x = a.split('.').map(Number);
  const y = b.split('.').map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d !== 0) return d > 0;
  }
  return true;
}

/** The l4d_score_mode line for a rule. */
export const scoreModeLine = (rule: string): string => `l4d_score_mode ${rule === 'hr2' ? 1 : 0}`;

interface RconLike {
  exec(cmd: string, timeoutMs?: number): Promise<string>;
  /** Write without waiting for an answer (src/rcon.ts send). */
  send(cmd: string): Promise<void>;
}

/** How long the health-run probes wait for an answer. Short: a slow box only
 *  costs the match its health-run scoring, never its start. */
export const SCORE_MODE_PROBE_MS = 3000;

/**
 * Push the match's scoring mode. Called BEFORE `exec pug_match`, outside the
 * window after it that every later line must fit in (the game mode change
 * reloads the map; nothing the cfg runs touches l4d_score_mode or reloads
 * l4dscores, and l4dscores latches the mode at a map's first half, which is
 * later still).
 *
 * A stock match: one fire-and-forget `l4d_score_mode 0` (resets a box left at
 * 1), no probe, no wait. An older l4dscores answers "Unknown command", which
 * nobody reads.
 *
 * A health-run match: asks `sm_pug_version`, then sends `l4d_score_mode 1` and
 * reads the answer. An old pug-match, an l4dscores without the cvar, or a
 * probe that times out or fails moves the match to 'std' (before live, so
 * nothing was scored yet), sends 0 and tells staff. Never throws: the probe
 * never costs a match its start. Returns the rule the match now has.
 */
export async function pushScoreMode(
  db: DB, rcon: RconLike, matchId: number,
  publish: (e: AdminEvent) => void = publishAdminEvent,
  probeMs: number = SCORE_MODE_PROBE_MS,
): Promise<ScoringRule> {
  const row = db.prepare('SELECT scoring_rule FROM matches WHERE id = ?').get(matchId) as { scoring_rule: string } | undefined;
  const fireAndForget = async (line: string) => {
    try { await rcon.send(line); } catch (err) { console.error(`[healthRun] match ${matchId}: ${line} not sent (non-fatal):`, err); }
  };
  if (row?.scoring_rule !== 'hr2') {
    await fireAndForget(scoreModeLine('std'));
    return 'std';
  }
  const downgrade = async (why: string): Promise<ScoringRule> => {
    db.prepare("UPDATE matches SET scoring_rule = 'std' WHERE id = ?").run(matchId);
    console.warn(`[healthRun] match ${matchId}: set up for health-run scoring, played with the stock scoring: ${why}`);
    publish({ kind: 'problem', matchId, text: `Match ${matchId} was set up for health-run scoring, but ${why}, so it is played and scored with the stock scoring.` });
    await fireAndForget(scoreModeLine('std'));
    return 'std';
  };
  let version: string | null;
  try {
    version = pugVersionOf(await rcon.exec('sm_pug_version', probeMs));
  } catch {
    return downgrade('its server did not answer the pug-match version check');
  }
  if (version === null || !versionAtLeast(version, REAL_MODE_MIN_PLUGIN)) {
    return downgrade(`its server runs pug-match ${version ?? 'older than 0.3.53'}, which cannot report it`);
  }
  let reply: string;
  try {
    reply = await rcon.exec(scoreModeLine('hr2'), probeMs);
  } catch {
    return downgrade('its server did not answer l4d_score_mode');
  }
  if (isUnknownCvar(reply, 'l4d_score_mode')) return downgrade("its server's l4dscores has no l4d_score_mode");
  return 'hr2';
}
