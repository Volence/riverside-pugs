/**
 * Health-run scoring real mode, site side
 * (docs/superpowers/specs/2026-12-03-health-run-scoring-real-mode-design.md).
 *
 * One staff setting, three positions: off, selected (only the queue PUGs a
 * staff member picked) and all_pugs. The orchestrator decides a match's rule
 * when it sends l4d_score_mode to the box, just before `exec pug_match`, and
 * writes it to matches.scoring_rule with score_mode_sent_at. From then on the
 * rule is fixed: it is only ever moved DOWN to 'std', before the match goes
 * live, when the server cannot run health-run scoring (pug-match older than
 * 0.3.53, or an l4dscores without l4d_score_mode), and the staff pick is
 * locked. The orchestrator always pushes l4d_score_mode, so a server left at
 * 1 by a previous match is reset to 0.
 */
import type { DB } from './db.js';
import { getSetting, setSetting } from './settings.js';
import { isUnknownCvar } from './leaveControl.js';
import { publishAdminEvent, type AdminEvent } from './adminFeed.js';

export const HEALTH_RUN_SETTING = 'health_run_real_mode';
export type HealthRunRealMode = 'off' | 'selected' | 'all_pugs';
export type ScoringRule = 'std' | 'hr2';

export const HEALTH_RUN_MODES: readonly HealthRunRealMode[] = ['off', 'selected', 'all_pugs'];

/** What staff see for each position (Live board, Balance > Alt scoring). */
export const HEALTH_RUN_MODE_LABELS: Record<HealthRunRealMode, string> = {
  off: 'Off',
  selected: 'Selected matches (staff pick)',
  all_pugs: 'All PUGs',
};

export const isHealthRunRealMode = (v: unknown): v is HealthRunRealMode =>
  typeof v === 'string' && (HEALTH_RUN_MODES as readonly string[]).includes(v);

/** The first pug-match that understands health-run real mode. */
export const REAL_MODE_MIN_PLUGIN = '0.3.53';

/** The setting. A stored 'off' or 'all_pugs' (the two values before
 *  'selected' existed) reads as it always did; anything that is not one of
 *  the three values (missing, blank, a typo) is off. */
export function healthRunRealMode(db: DB): HealthRunRealMode {
  const v = getSetting(db, HEALTH_RUN_SETTING);
  return isHealthRunRealMode(v) ? v : 'off';
}

export function setHealthRunRealMode(db: DB, mode: HealthRunRealMode): void {
  setSetting(db, HEALTH_RUN_SETTING, mode);
}

/** The rule written when a queue PUG row is created. Informational until the
 *  orchestrator decides it for real (decideScoringRule at the push); a pick
 *  can only happen after the row exists, so creation never counts one. */
export function scoringRuleForNewQueuePug(db: DB): ScoringRule {
  return healthRunRealMode(db) === 'all_pugs' ? 'hr2' : 'std';
}

/** The columns the rule is decided from. */
export interface RuleInputs {
  origin: string | null;
  kind: string | null;
  booking_id: number | null;
  hr_pick: number | null;
}

/** Only a queue game, ranked PUG or Unranked, can be health-run (a row with
 *  no kind counts as a PUG). Scrims, tournament games, bookings and matches
 *  started in game are always stock in this build. */
export const healthRunEligible = (m: Pick<RuleInputs, 'origin' | 'kind' | 'booking_id'>): boolean => {
  const kind = m.kind ?? 'pug';
  return m.origin === 'queue' && (kind === 'pug' || kind === 'unranked') && m.booking_id === null;
};

/** The decision table, for a queue game (a ranked PUG or an Unranked
 *  match, healthRunEligible): health-run when the setting is all_pugs, or
 *  the setting is selected and staff picked the match; stock otherwise, and
 *  always for a match that is not a queue game. */
export function decideScoringRule(mode: HealthRunRealMode, m: RuleInputs): ScoringRule {
  if (!healthRunEligible(m)) return 'std';
  if (mode === 'all_pugs') return 'hr2';
  if (mode === 'selected' && m.hr_pick === 1) return 'hr2';
  return 'std';
}

interface PlanRow extends RuleInputs {
  state: string;
  scoring_rule: string;
  score_mode_sent_at: string | null;
}

const PLAN_COLUMNS = 'state, origin, kind, booking_id, hr_pick, scoring_rule, score_mode_sent_at';

/** The rule a match is played under, as players should be told it. Once the
 *  mode was sent (or for any match past setup) that is the stored rule; before
 *  that it is what the orchestrator would decide right now. */
export function plannedRuleOf(mode: HealthRunRealMode, m: PlanRow): ScoringRule {
  if (m.score_mode_sent_at !== null || m.state !== 'configuring') return m.scoring_rule === 'hr2' ? 'hr2' : 'std';
  return decideScoringRule(mode, m);
}

/** plannedRuleOf for one match id; 'std' for a missing one. Never throws (a
 *  read failure answers 'std'), so no announce path can break over it. */
export function plannedScoringRule(db: DB, matchId: number): ScoringRule {
  try {
    const row = db.prepare(`SELECT ${PLAN_COLUMNS} FROM matches WHERE id = ?`).get(matchId) as PlanRow | undefined;
    return row ? plannedRuleOf(healthRunRealMode(db), row) : 'std';
  } catch {
    return 'std';
  }
}

/** What the Live board shows for one match's pick control. */
export interface HrPickView {
  /** A queue PUG, so it can ever be picked. */
  eligible: boolean;
  /** The stored pick. */
  picked: boolean;
  /** The rule as players are told it (plannedRuleOf). */
  rule: ScoringRule;
  /** True once the orchestrator sent the mode (or the match is past setup). */
  locked: boolean;
  /** Whether a press would be accepted now (pick or unpick). */
  canChange: boolean;
  /** Why the control is off, in plain words, or null when it is live. */
  why: string | null;
  by: string | null;
  at: string | null;
}

export const PICK_LOCKED_REASON =
  'Locked: the scoring mode was already sent to the server for this match. A pick can only change before that.';
/** Why the pick control is off for a match that is not a queue game. Both
 *  queues' games pass healthRunEligible (an Unranked match can be picked
 *  too); this staff-facing copy says "queue PUGs" for both kinds. */
export const PICK_NOT_PUG_REASON =
  'Only queue PUGs can be picked. Scrims, tournament games, bookings and matches started in game use the stock scoring.';
export const PICK_OFF_REASON =
  'Health-run scoring is off. Set it to "Selected matches (staff pick)" to pick matches.';
export const PICK_ALL_REASON =
  'Every PUG uses health-run scoring (setting: All PUGs), so there is nothing to pick.';

export function hrPickView(mode: HealthRunRealMode, m: PlanRow & { hr_pick_by?: string | null; hr_pick_at?: string | null }): HrPickView {
  const picked = m.hr_pick === 1;
  const locked = m.score_mode_sent_at !== null || m.state !== 'configuring';
  // An existing pick may always be taken back before the lock, whatever the
  // setting says now; a new pick needs the setting at 'selected'.
  const why = !healthRunEligible(m) ? PICK_NOT_PUG_REASON
    : locked ? PICK_LOCKED_REASON
    : picked ? null
    : mode === 'off' ? PICK_OFF_REASON
    : mode === 'all_pugs' ? PICK_ALL_REASON
    : null;
  return {
    eligible: healthRunEligible(m), picked, rule: plannedRuleOf(mode, m), locked, canChange: why === null, why,
    by: m.hr_pick_by ?? null, at: m.hr_pick_at ?? null,
  };
}

export type HrPickResult =
  | { ok: true; picked: boolean; changed: boolean }
  | { ok: false; status: number; error: string };

/**
 * Pick (or unpick) one match for health-run scoring. Refused once the
 * orchestrator has sent the mode (score_mode_sent_at set, or the match is past
 * setup), for anything that is not a queue PUG, and, for a new pick, unless
 * the setting is 'selected'. The write re-checks the lock in its own WHERE,
 * so it cannot land after the push decided the rule (both run synchronously
 * on one connection; the push sets score_mode_sent_at in the same step that
 * reads hr_pick). The caller audits a change.
 */
export function setHrPick(db: DB, matchId: number, picked: boolean, actor: string, now: Date = new Date()): HrPickResult {
  const row = db.prepare(`SELECT ${PLAN_COLUMNS} FROM matches WHERE id = ?`).get(matchId) as PlanRow | undefined;
  if (!row) return { ok: false, status: 404, error: 'no such match' };
  if (!healthRunEligible(row)) return { ok: false, status: 409, error: PICK_NOT_PUG_REASON };
  if (row.score_mode_sent_at !== null || row.state !== 'configuring') return { ok: false, status: 409, error: PICK_LOCKED_REASON };
  const mode = healthRunRealMode(db);
  if (picked && mode === 'off') return { ok: false, status: 409, error: PICK_OFF_REASON };
  if (picked && mode === 'all_pugs') return { ok: false, status: 409, error: PICK_ALL_REASON };
  if ((row.hr_pick === 1) === picked) return { ok: true, picked, changed: false };
  const r = db.prepare(
    "UPDATE matches SET hr_pick = ?, hr_pick_by = ?, hr_pick_at = ?, hr_pick_source = ? WHERE id = ? AND score_mode_sent_at IS NULL AND state = 'configuring'",
  ).run(picked ? 1 : 0, actor, now.toISOString(), picked ? 'staff' : null, matchId);
  if (r.changes === 0) return { ok: false, status: 409, error: PICK_LOCKED_REASON };
  return { ok: true, picked, changed: true };
}

/**
 * Decide the match's rule and mark the mode as sent, in one synchronous step
 * (the lock for setHrPick). The first call decides from the setting NOW and
 * the pick; a later call (a setup retried after the push) keeps the stored
 * rule, which can only have moved down since.
 */
export function lockScoringRule(db: DB, matchId: number, now: Date = new Date()): ScoringRule {
  return db.transaction((): ScoringRule => {
    const row = db.prepare(`SELECT ${PLAN_COLUMNS} FROM matches WHERE id = ?`).get(matchId) as PlanRow | undefined;
    if (!row) return 'std';
    if (row.score_mode_sent_at !== null) return row.scoring_rule === 'hr2' ? 'hr2' : 'std';
    const rule = decideScoringRule(healthRunRealMode(db), row);
    db.prepare('UPDATE matches SET scoring_rule = ?, score_mode_sent_at = ? WHERE id = ?').run(rule, now.toISOString(), matchId);
    return rule;
  })();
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
 * The rule is decided first (lockScoringRule: the setting now and the staff
 * pick), which also locks the pick.
 *
 * A stock match: one fire-and-forget `l4d_score_mode 0` (resets a box left at
 * 1), no probe, no wait. An older l4dscores answers "Unknown command", which
 * nobody reads.
 *
 * A health-run match: asks `sm_pug_version`, then sends `l4d_score_mode 1` and
 * reads the answer. An old pug-match, an l4dscores without the cvar, or a
 * probe that times out or fails moves the match to 'std' (before live, so
 * nothing was scored yet), sends 0 and tells staff. No rcon answer, timeout
 * or send failure throws: the probe never costs a match its start. A database
 * error (deciding the rule, or moving it down) does throw, and setupMatch then
 * aborts the match as a setup failure like any other error in its setup.
 * Returns the rule the match now has.
 */
export async function pushScoreMode(
  db: DB, rcon: RconLike, matchId: number,
  publish: (e: AdminEvent) => void = publishAdminEvent,
  probeMs: number = SCORE_MODE_PROBE_MS,
): Promise<ScoringRule> {
  const rule = lockScoringRule(db, matchId);
  const fireAndForget = async (line: string) => {
    try { await rcon.send(line); } catch (err) { console.error(`[healthRun] match ${matchId}: ${line} not sent (non-fatal):`, err); }
  };
  if (rule !== 'hr2') {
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
