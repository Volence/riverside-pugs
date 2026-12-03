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

interface RconLike { exec(cmd: string): Promise<string> }

/**
 * Push the match's scoring mode after `exec pug_match`. Always sends
 * l4d_score_mode (0 for a stock match). A health-run match on a server that
 * cannot run it is moved to 'std' first (before live, so nothing was scored
 * yet) and staff are told. An unknown cvar in a reply is just text: rcon.exec
 * returns it like any other answer. Returns the rule the match now has.
 */
export async function pushScoreMode(
  db: DB, rcon: RconLike, matchId: number,
  publish: (e: AdminEvent) => void = publishAdminEvent,
): Promise<ScoringRule> {
  const row = db.prepare('SELECT scoring_rule FROM matches WHERE id = ?').get(matchId) as { scoring_rule: string } | undefined;
  let rule: ScoringRule = row?.scoring_rule === 'hr2' ? 'hr2' : 'std';
  const downgrade = (why: string) => {
    rule = 'std';
    db.prepare("UPDATE matches SET scoring_rule = 'std' WHERE id = ?").run(matchId);
    console.warn(`[healthRun] match ${matchId}: set up for health-run scoring, played with the stock scoring: ${why}`);
    publish({ kind: 'problem', matchId, text: `Match ${matchId} was set up for health-run scoring, but ${why}, so it is played and scored with the stock scoring.` });
  };
  if (rule === 'hr2') {
    const version = pugVersionOf(await rcon.exec('sm_pug_version'));
    if (version === null || !versionAtLeast(version, REAL_MODE_MIN_PLUGIN)) {
      downgrade(`its server runs pug-match ${version ?? 'older than 0.3.53'}, which cannot report it`);
    }
  }
  const reply = await rcon.exec(scoreModeLine(rule));
  if (rule === 'hr2' && isUnknownCvar(reply, 'l4d_score_mode')) {
    downgrade("its server's l4dscores has no l4d_score_mode");
  }
  return rule;
}
