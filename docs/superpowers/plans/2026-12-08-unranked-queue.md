# Unranked Queue Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** An always-on second queue, "Unranked", beside the ranked queue on the site and on Discord, whose games are saved as `matches.kind = 'unranked'` and never touch any ranked figure, with a shared penalty record and an Unranked profile section.

**Architecture:** One `Matchmaker` (src/matchmaker.ts) holds a `Queue` per mode (`'ranked' | 'unranked'`); each lobby remembers its mode and the match it becomes is `kind = 'pug'` or `kind = 'unranked'` (origin `'queue'` for both). The cross-queue rules (in both, ranked first, put back in both, the ranked guard) live in one `settle()` step inside the Matchmaker. Discord runs a second `DiscordSync` instance for the unranked channel. Everything ranked keeps reading `completedPug()`; a new `completedUnranked()` feeds the profile section.

**Tech Stack:** TypeScript (Node, Fastify, better-sqlite3), Preact (`web/src`), vitest (`tests/`, `web/src/**/*.test.tsx`), discord.js behind `BotTransport`.

**Spec:** `docs/superpowers/specs/2026-12-08-unranked-queue-design.md` (its "Owner decisions" are final; read it before any task).

## Global Constraints

- Work only in `/home/volence/l4d/pug-unranked` (branch `feat/unranked-queue`). It has no `node_modules`: `ln -s /home/volence/l4d/pug/node_modules node_modules` before running anything, and never commit that link. Never deploy, push, or touch a server from this worktree. Never `git stash`; `git add <named files>` only, never `commit -a`.
- Run tests per file: `npx vitest run <file>`; `npm run typecheck` before each task's commit; the full `npx vitest run` once in the last task.
- Ranked behaviour is unchanged for anyone who only uses ranked: every existing test passes untouched except the exact-shape tests a task names.
- Match kind: `'unranked'`, origin `'queue'`. The CHECK becomes `CHECK (kind IN ('pug','scrim','tournament','unranked'))`. Saferoom games keep `kind = 'scrim'` + `saferoom_night_id`; nothing is converted.
- Ranked figures (rating, seasons, leaderboard, awards, skeet posts, chemistry, endorsements, balance analytics, ballot bumps, queue activity, duo review data, queue stints) never read an unranked match or an unranked queue event.
- Every unranked join path (site, Discord button, requeue after match, requeue after abort, put back after a failed pop) goes through `unrankedJoinBlock` in src/queueGate.ts.
- Ranked wins every conflict: ranked is evaluated first on a tie; box priority goes to ranked.
- Settings and defaults (copied from the ranked value at first open where one exists):
  `unranked_queue_enabled` `'0'` · `unranked_ranked_guard` `'6'` (1..8) · `unranked_penalty_minutes` from `penalty_minutes` (`[5,15,60,1440]`) · `unranked_noshow_penalty_minutes` from `noshow_penalty_minutes` (`[60,180,1440]`) · `unranked_abandon_ban_minutes` `[1440,4320,10080]` · `discord_unranked_channel_id` `''` · `discord_unranked_role_id` `''` · `unranked_alert_threshold` `'6'` (2..7) · `unranked_alert_cooldown_minutes` from `queue_alert_cooldown_minutes` (`45`). Shared, not duplicated: `penalties_enabled`, `penalty_window_days`.
- Abandon ban reason stays exactly `Abandoned match #N`. No rating penalty and no `!gg` decided end for unranked.
- User-facing copy: no em dashes; "Unranked" capitalised as a label. Exact strings are given in the tasks.

## Review Focus

1. **The `matches` rebuild on the live database.** Widening the kind CHECK rebuilds a table every other table references. Expect every row, id, the AUTOINCREMENT sequence, every index and every child row to survive, and a second open to do nothing. Pinned in Task 1 (`upgrades an old-CHECK file database in place`).
2. **A deploy mid-evening in either direction.** A state saved by the current build must restore as ranked, and a state saved by this build must still read correctly for a rollback (old code ignores everything unranked). Pinned in Task 5.
3. **A duo in both queues across a failed pop.** A ranked pop takes the pair whole, out of unranked too. When the pop fails they go back to unranked together, at the back, or not at all. Pinned in Task 4 (`a duo in both queues goes back to unranked as a pair`).
4. **Switching unranked off with people in it.** The queue empties at the next change, a ready check already running finishes, and the Discord card goes away. Pinned in Task 3 and Task 10.
5. **An aborted unranked match.** The blameless go back to the front of unranked, never ranked; the no-show culprits get an `unranked` offense. Pinned in Task 5 (`an aborted unranked match requeues into unranked`) and Task 7.

---

### Task 1: Match kind `unranked`, queue-mode helpers, settings

**Files:**
- Create: `src/queueMode.ts`
- Modify: `src/matchKinds.ts` (MatchKind, new filters), `src/db.ts` (rebuild helper near `widenCheck` ~2053, `ensureColumn(db, 'matches', 'kind', ...)` ~2902, penalties column, `DEFAULT_SETTINGS` ~1716, `seed` ~3580), `src/settingsSchema.ts` (new keys, validation ~237-249), `src/queueGate.ts`
- Test: `tests/unrankedSchema.test.ts` (new), `tests/matchKinds.test.ts`

**Interfaces:**
- Produces (src/queueMode.ts):
  - `type QueueMode = 'ranked' | 'unranked'`; `const QUEUE_MODES: readonly QueueMode[]`; `type JoinSource = 'site' | 'discord'`
  - `isQueueMode(x: unknown): x is QueueMode`
  - `matchKindOf(mode: QueueMode): 'pug' | 'unranked'`
  - `queueModeOfKind(kind: string | null | undefined): QueueMode | null` ('pug' to ranked, 'unranked' to unranked, else null)
  - `queueModeOfMatch(db: DB, matchId: number | null): QueueMode | null` (null when no row or not a queue kind)
  - `unrankedQueueEnabled(db: DB): boolean` (`getSetting === '1'`)
  - `rankedGuardAt(db: DB): number` (`settingNumber(db, 'unranked_ranked_guard', 6, { min: 1, max: 8, integer: true })`)
- Produces (src/matchKinds.ts): `MatchKind` gains `'unranked'`; `completedUnranked(alias?: string): string` (completed AND (`kind = 'unranked'` OR the `completedSaferoom` condition)); `rankedQueueMatch(alias?: string): string` (`origin = 'queue' AND kind = 'pug'`); `anyQueueMatch(alias?: string): string` (`origin = 'queue' AND kind IN ('pug','unranked')`). Build them like `completedPug` so tests/matchKindGuard.test.ts stays green.
- Produces (src/db.ts): `export function rebuildWithCheck(db: DB, table: string, from: string, to: string): void`; `export const MATCH_KIND_CHECK_V1 = "CHECK (kind IN ('pug','scrim','tournament'))"`, `export const MATCH_KIND_CHECK = "CHECK (kind IN ('pug','scrim','tournament','unranked'))"`; `penalties.queue` column; `const SEEDED_FROM: Record<string, string>`.
- Produces (src/queueGate.ts): `unrankedJoinBlock(db: DB, steamid: string): string | null` (always `null` today; the doc comment names the two future rules from the spec's "Who may join").

- [ ] **Step 1: Write the failing tests** in `tests/unrankedSchema.test.ts`:

```ts
it('accepts kind unranked on a fresh database', () => {
  const db = openDb(':memory:');
  expect(() => db.prepare("INSERT INTO matches (season_id, state, campaign, kind, origin) VALUES (1, 'live', 'c', 'unranked', 'queue')").run()).not.toThrow();
  expect(() => db.prepare("INSERT INTO matches (season_id, state, campaign, kind) VALUES (1, 'live', 'c', 'ranked')").run()).toThrow(/CHECK/);
});

it('upgrades an old-CHECK file database in place', () => {
  // A real file db, narrowed back to the V1 CHECK, with rows, a child row and a gap in the ids.
  const dir = mkdtempSync(join(tmpdir(), 'unranked-')); const file = join(dir, 'pug.db');
  let db = openDb(file);
  upsertPlayer(db, { steamid: P, name: 'p', avatar: null }, []);
  const ins = db.prepare("INSERT INTO matches (season_id, state, campaign) VALUES (1, 'completed', 'c')");
  const a = Number(ins.run().lastInsertRowid); const b = Number(ins.run().lastInsertRowid);
  db.prepare("INSERT INTO match_players (match_id, player_id, team) VALUES (?, ?, 'a')").run(b, P);
  db.prepare("UPDATE sqlite_sequence SET seq = 40 WHERE name = 'matches'").run(); // a gap the rebuild must keep
  const indexes = (d: DB) => (d.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'matches' AND sql IS NOT NULL ORDER BY name").all() as { name: string }[]).map((r) => r.name);
  const before = indexes(db);
  rebuildWithCheck(db, 'matches', MATCH_KIND_CHECK, MATCH_KIND_CHECK_V1);
  db.close();
  db = openDb(file);
  expect(db.prepare("SELECT sql FROM sqlite_master WHERE name = 'matches'").get()).toMatchObject({ sql: expect.stringContaining("'unranked'") });
  expect((db.prepare('SELECT id FROM matches ORDER BY id').all() as { id: number }[]).map((r) => r.id)).toEqual([a, b]);
  expect(db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'matches'").get()).toEqual({ seq: 40 });
  expect(indexes(db)).toEqual(before);
  expect(db.prepare('SELECT COUNT(*) AS n FROM match_players WHERE match_id = ?').get(b)).toEqual({ n: 1 });
  const id = Number(db.prepare("INSERT INTO matches (season_id, state, campaign, kind) VALUES (1, 'live', 'c', 'unranked')").run().lastInsertRowid);
  expect(id).toBe(41);
  db.close(); const again = openDb(file); // second open is a no-op
  expect(again.prepare('SELECT COUNT(*) AS n FROM matches').get()).toEqual({ n: 3 });
  again.close(); rmSync(dir, { recursive: true, force: true });
});

it('records which queue an offense came from, ranked by default', () => {
  const db = openDb(':memory:');
  upsertPlayer(db, { steamid: P, name: 'p', avatar: null }, []);
  db.prepare("INSERT INTO penalties (player_id, kind, created_at) VALUES (?, 'ready_fail', '2026-12-08T00:00:00Z')").run(P);
  expect(db.prepare('SELECT queue FROM penalties').get()).toEqual({ queue: 'ranked' });
  expect(() => db.prepare("INSERT INTO penalties (player_id, kind, created_at, queue) VALUES (?, 'no_show', 'x', 'casual')").run(P)).toThrow(/CHECK/);
});

it('seeds the unranked settings from the ranked values at first open', () => {
  const dir = mkdtempSync(join(tmpdir(), 'unranked-')); const file = join(dir, 'pug.db');
  let db = openDb(file);
  setSetting(db, 'penalty_minutes', '[2,4]');
  setSetting(db, 'queue_alert_cooldown_minutes', '30');
  db.prepare("DELETE FROM settings WHERE key IN ('unranked_penalty_minutes', 'unranked_alert_cooldown_minutes')").run();
  db.close(); db = openDb(file);
  expect(getSetting(db, 'unranked_penalty_minutes')).toBe('[2,4]');
  expect(getSetting(db, 'unranked_alert_cooldown_minutes')).toBe('30');
  expect(getSetting(db, 'unranked_noshow_penalty_minutes')).toBe(getSetting(db, 'noshow_penalty_minutes'));
  expect(getSetting(db, 'unranked_queue_enabled')).toBe('0');
  expect(getSetting(db, 'unranked_ranked_guard')).toBe('6');
  db.close(); rmSync(dir, { recursive: true, force: true });
});

it('validates the Discord ids and the guard', () => {
  expect(validateSetting('discord_unranked_channel_id', 'abc')).toMatchObject({ ok: false });
  expect(validateSetting('discord_unranked_role_id', '123456789012345678')).toEqual({ ok: true, value: '123456789012345678' });
  expect(validateSetting('unranked_ranked_guard', 9)).toMatchObject({ ok: false });
});
```

In `tests/matchKinds.test.ts` add `completedUnranked counts unranked queue games and completed Saferoom games, nothing else`: seed one completed match of each of `pug`, `scrim` (no night), `scrim` + `saferoom_night_id`, `unranked`, and an aborted `unranked`; `SELECT id FROM matches m WHERE ${completedUnranked('m')}` returns exactly the Saferoom one and the completed unranked one. Add `queueModeOfKind maps pug and unranked, nothing else` (`'scrim'` and `null` give `null`).

- [ ] **Step 2: Run** `npx vitest run tests/unrankedSchema.test.ts tests/matchKinds.test.ts` and see them fail (no `rebuildWithCheck`, CHECK rejects `unranked`, no `queue` column, missing settings).

- [ ] **Step 3: Implement.**
  - `rebuildWithCheck(db, table, from, to)`: read the stored `sql` from sqlite_master; return if it already contains `to`; throw if it lacks `from`. Read the table's own index statements (`type = 'index' AND tbl_name = ? AND sql IS NOT NULL`) and its `sqlite_sequence.seq` first. With `foreign_keys = OFF` (outside the transaction, back ON in `finally`), in one transaction: create `${table}_new` from the stored SQL with `from` replaced by `to` and the name after `CREATE TABLE` replaced (stored SQL has no `IF NOT EXISTS`), copy all columns, `DROP VIEW IF EXISTS open_server_holds` (put back by `ensureServerHoldsView` at the end of openDb), drop, rename, re-create the indexes, restore the sequence row. Do NOT run `PRAGMA foreign_key_check`: any old dangling row anywhere would then fail every boot.
  - Change the `kind` ensureColumn DDL to use `MATCH_KIND_CHECK`, then call `rebuildWithCheck(db, 'matches', MATCH_KIND_CHECK_V1, MATCH_KIND_CHECK)` right after it (comment: unlike `widenCheck`, this rebuilds from the stored SQL because `matches` gained 28 columns by ensureColumn and is referenced by most tables; ids, sequence and indexes are kept).
  - `ensureColumn(db, 'penalties', 'queue', "TEXT NOT NULL DEFAULT 'ranked' CHECK (queue IN ('ranked','unranked'))")`.
  - `DEFAULT_SETTINGS` gets all nine keys from Global Constraints. `SEEDED_FROM = { unranked_penalty_minutes: 'penalty_minutes', unranked_noshow_penalty_minutes: 'noshow_penalty_minutes', unranked_alert_cooldown_minutes: 'queue_alert_cooldown_minutes' }`; in `seed()`, before the DEFAULT_SETTINGS loop, `INSERT OR IGNORE INTO settings (key, value) SELECT ?, value FROM settings WHERE key = ?` per pair.
  - settingsSchema entries: `unranked_queue_enabled` (Queue, bool, label "Unranked queue"), `unranked_ranked_guard` (Queue, int 1..8, label "Unranked: leave it at ranked count"), `unranked_penalty_minutes` / `unranked_noshow_penalty_minutes` / `unranked_abandon_ban_minutes` (Penalties, intList like `penalty_minutes`; abandon max 43200), `discord_unranked_channel_id` (Discord, string 32, empty ok, help says it takes effect at the next web restart), `discord_unranked_role_id`, `unranked_alert_threshold` (int 2..7), `unranked_alert_cooldown_minutes` (int 0..1440). Validation: the role id joins the `discord_pug_role_id` rule, the channel id joins the `discord_queue_alert_channel_id` rule.
  - The new queueMode.ts and matchKinds.ts functions as in Interfaces; `unrankedJoinBlock` returns `null`.

- [ ] **Step 4: Run** the two files plus `npx vitest run tests/matchKindSchema.test.ts tests/adminSettings.test.ts tests/matchKindGuard.test.ts`. Expected: PASS (adminSettings checks every schema key is seeded).

- [ ] **Step 5: Commit** `git add src/queueMode.ts src/matchKinds.ts src/db.ts src/settingsSchema.ts src/queueGate.ts tests/unrankedSchema.test.ts tests/matchKinds.test.ts && git commit -m "Unranked: match kind, queue-mode helpers, settings"`

---

### Task 2: Unranked stays out of every ranked figure

**Files:**
- Modify: `src/queueActivity.ts:73`, `src/balanceValues.ts:79`, `src/balanceControl.ts:23,92,96`, `src/balanceRollouts.ts:164`, `src/slowReadyup.ts:110` (use `rankedQueueMatch`); `src/discord/modCallCard.ts:81` (use `anyQueueMatch`: a mod joining an unranked game needs the password too); `src/healthRunMode.ts:69` (`healthRunEligible` also true for `kind = 'unranked'`: the spec gives unranked the same scoring rule a new queue PUG gets)
- Test: `tests/matchKindGuard.test.ts`, `tests/matchKindAggregates.test.ts`, `tests/healthRunReal.test.ts`

**Interfaces:**
- Consumes: `rankedQueueMatch`, `anyQueueMatch` (Task 1).

- [ ] **Step 1: Write the failing tests.**
  - In `tests/matchKindGuard.test.ts` add a second `it`: `only allowlisted files test origin = 'queue' by hand` (SQL `=` and JS `===`/`!==` alike) with `const ORIGIN = /origin\s*(?:={1,3}|!==?)\s*'queue'/g` over `src/**/*.ts` and

```ts
const ORIGIN_ALLOWED: Record<string, number> = {
  'src/matchKinds.ts': 2,      // rankedQueueMatch / anyQueueMatch themselves
  'src/healthRunMode.ts': 1,   // healthRunEligible: kind checked in the same expression
  'src/routes/cast.ts': 1,     // caster connect line; the live list query above it picks the kinds
};
expect(offenders).toEqual([]);
```
  - In `tests/matchKindAggregates.test.ts` add a `describe('Unranked games')` with `it('changes nothing ranked-facing')`: `before = snapshot()`, seed `seedMatchWithMap(db, { endedAt: '2026-09-21 21:00:00', kind: 'unranked', visibility: 'public', lines: lines(2000) })` plus an endorsement on it, `expect(snapshot()).toEqual(before)`.
  - In `tests/queueActivity.test.ts` add `an unranked pop is not a ranked queue pop`: insert a match with `origin = 'queue', kind = 'unranked'` created now, and `queueActivity(db).totalPops` stays what it was. (The balance readers are covered by the origin guard plus their existing tests.)
  - In `tests/healthRunReal.test.ts` add `an unranked queue match gets the all_pugs rule too`: `decideScoringRule('all_pugs', { origin: 'queue', kind: 'unranked', booking_id: null, hr_pick: null })` is `'hr2'`; `kind: 'scrim'` stays `'std'`.

- [ ] **Step 2: Run** `npx vitest run tests/matchKindGuard.test.ts tests/matchKindAggregates.test.ts tests/queueActivity.test.ts tests/healthRunReal.test.ts`. Expected: the origin guard lists queueActivity, balanceValues, balanceControl, balanceRollouts, slowReadyup and modCallCard, and the activity and health-run tests fail.

- [ ] **Step 3: Implement.** Replace each raw `origin = 'queue'` with `${rankedQueueMatch('m')}` (or `anyQueueMatch` for modCallCard). In balanceRollouts, read `SELECT 1 FROM matches WHERE id = ? AND ${rankedQueueMatch()}` instead of comparing `origin` in JS. `healthRunEligible`: `m.origin === 'queue' && (kind === 'pug' || kind === 'unranked') && m.booking_id === null`.

- [ ] **Step 4: Run** the three files plus `tests/balanceControl.test.ts tests/balanceRollouts.test.ts tests/balanceValues.test.ts tests/queueActivity.test.ts tests/slowReadyup.test.ts tests/modCallPoster.test.ts`. Expected: PASS.

- [ ] **Step 5: Commit** the touched src files and tests: `git commit -m "Unranked: keep it out of every ranked figure, guard origin = 'queue' readers"`

---

### Task 3: Matchmaker holds two queues; unranked lobbies become unranked matches

**Files:**
- Modify: `src/matchmaker.ts`, `src/ballot.ts` (`finishBallot` option), `src/sideGames.ts` (listener mode filter)
- Test: `tests/matchmakerUnranked.test.ts` (new), `tests/unrankedJoinGate.test.ts` (new)

**Interfaces:**
- Consumes: Task 1 helpers, `unrankedJoinBlock`.
- Produces (src/matchmaker.ts), all defaults keep today's ranked behaviour:
  - `join(steamid: string, mode: QueueMode = 'ranked', source: JoinSource = 'site'): { ok: boolean; error?: string }`
  - `leave(steamid: string, mode: QueueMode = 'ranked'): void`; `staffRemoveFromQueue(steamid: string, mode: QueueMode = 'ranked'): void`; `remove(steamid)` takes them out of both queues
  - `isQueued(steamid: string, mode: QueueMode): boolean`
  - `publicQueue(mode: QueueMode = 'ranked'): { count; players; phase; duos }` (phase from that mode's lobbies only)
  - `lobbies(mode?: QueueMode): { id: string; mode: QueueMode; snapshot: LobbySnapshot }[]` (no argument: all)
  - `adminLobbies()` items gain `mode: QueueMode`; `cancelLobby` ok-result gains `mode`
  - `StateSnapshot`: `unrankedQueue: { count: number; joined: boolean; players: NamedPlayer[]; duos: [string, string][]; guardAt: number } | null` (null while the switch is off); `lobby` gains `mode: QueueMode`; `match` gains `unranked: boolean`; `lobbyNotice` gains `mode?: 'unranked'`
  - `MatchmakerListener`: `lobbyStarted?(lobbyId, players, mode: QueueMode)`, `lobbyCompleted?(lobbyId, matchId, mode: QueueMode)`, `lobbyFailed?(lobbyId, ready, notReady, mode: QueueMode)`
  - `export const UNRANKED_OFF = 'the unranked queue is off right now'`
  - Private: `queues: Record<QueueMode, Queue>` (unranked's Queue has no `onStintEnd`: stints stay ranked-only), `lobbyMode: Map<string, QueueMode>`, `holdSince`/`holdTimer` per mode, `settle(): void` replacing every `maybeStartLobby()` call, `maybeStartLobby(mode)`, `joinBlock(steamid, mode)`.
- Produces (src/ballot.ts): `finishBallot(db, lobbyId, votes, winner, matchId, opts: { bumps?: boolean } = {})`; `bumps: false` records the ballot but leaves `ballot_bumps` alone.

- [ ] **Step 1: Write the failing tests** in `tests/matchmakerUnranked.test.ts`. Setup copies tests/matchmaker.test.ts (FakeScheduler, 16 players, `rng: () => 0`), with `setSetting(db, 'unranked_queue_enabled', '1')` in `beforeEach` and helpers `fill(mode, ids)` and `play(lobbyId)` (everyone readies, `sched.fireAll()` tallies, returns the new match id from `setupCalls`).

```ts
it('refuses an unranked join while the switch is off, and stateFor says nothing about unranked', () => {
  setSetting(db, 'unranked_queue_enabled', '0');
  expect(mm.join(A, 'unranked')).toEqual({ ok: false, error: UNRANKED_OFF });
  expect(mm.stateFor(A).unrankedQueue).toBeNull();
});

it('keeps the two queues apart', () => {
  mm.join(A, 'unranked'); mm.join(B);
  expect(mm.publicQueue('unranked').players.map((p) => p.steamid)).toEqual([A]);
  expect(mm.publicQueue().players.map((p) => p.steamid)).toEqual([B]);
  expect(mm.stateFor(A).unrankedQueue).toMatchObject({ count: 1, joined: true, guardAt: 6 });
  expect(mm.stateFor(A).queue.joined).toBe(false);
});

it('eight unranked joins pop an unranked lobby that becomes an unranked queue match', () => {
  const seen: [string, QueueMode][] = [];
  mm.on({ lobbyStarted: (id, _p, mode) => seen.push([id, mode]) });
  fill('unranked', IDS.slice(0, 8));
  const [lob] = mm.lobbies('unranked');
  expect(seen).toEqual([[lob.id, 'unranked']]);
  expect(mm.lobbies('ranked')).toEqual([]);
  expect(mm.stateFor(IDS[0]).lobby?.mode).toBe('unranked');
  const id = play(lob.id);
  expect(db.prepare('SELECT kind, origin FROM matches WHERE id = ?').get(id)).toEqual({ kind: 'unranked', origin: 'queue' });
  expect(mm.stateFor(IDS[0]).match?.unranked).toBe(true);
});

it('an unranked pop writes no balance log and leaves the one-shot health-run pick for ranked', () => {
  setNextPick(db, true, IDS[15]);
  fill('unranked', IDS.slice(0, 8));
  play(mm.lobbies('unranked')[0].id);
  expect(db.prepare('SELECT COUNT(*) AS n FROM match_balance_log').get()).toEqual({ n: 0 });
  expect(nextPick(db)).not.toBeNull();
  fill('ranked', IDS.slice(8, 16));
  expect(lobbyPickView(db, mm.lobbies('ranked')[0].id)).toMatchObject({ picked: true, source: 'next' });
});

it('an unranked slot ballot leaves the ballot bumps alone', () => {
  setSetting(db, 'ballot_mode', 'slots');
  const bumps = () => db.prepare('SELECT slug, bump FROM ballot_bumps ORDER BY slug').all();
  const before = bumps();
  fill('unranked', IDS.slice(0, 8));
  play(mm.lobbies('unranked')[0].id);
  expect(bumps()).toEqual(before);
});

it('a duo queues unranked together', () => {
  duo(A, B); // tests/matchmakerDuo.test.ts's helper and its Season 1 setup
  mm.join(A, 'unranked');
  expect(mm.publicQueue('unranked').players.map((p) => p.steamid)).toEqual([A, B]);
  mm.leave(B, 'unranked');
  expect(mm.publicQueue('unranked').count).toBe(0);
});

it('side games are ranked only', () => {
  mm.join(A, 'unranked');
  expect(mm.setSideOptIn(A, true)).toEqual({ ok: false, error: 'join the queue first' });
  expect(mm.sideCandidates()).toEqual([]);
});

it('switching unranked off empties its queue on the next change and lets a running pop finish', () => {
  fill('unranked', IDS.slice(0, 8)); mm.join(IDS[8], 'unranked');
  setSetting(db, 'unranked_queue_enabled', '0');
  mm.join(IDS[9]); // any change
  expect(mm.publicQueue('unranked').count).toBe(0);
  const id = play(mm.lobbies('unranked')[0].id);
  expect(db.prepare('SELECT kind FROM matches WHERE id = ?').get(id)).toEqual({ kind: 'unranked' });
});
```

In `tests/unrankedJoinGate.test.ts` (`vi.mock('../src/queueGate.js', ...)` keeping the real module and replacing `unrankedJoinBlock` with a `vi.fn` that returns `'barred from unranked'` for `BARRED`): `it('a barred player cannot join unranked, and ranked is unaffected')` (`join(BARRED, 'unranked')` gives `{ ok: false, error: 'barred from unranked' }`; `join(BARRED)` is ok). Tasks 4 and 5 add the put-back and requeue paths to this same file.

- [ ] **Step 2: Run** `npx vitest run tests/matchmakerUnranked.test.ts tests/unrankedJoinGate.test.ts`. Expected: FAIL (no mode parameter).

- [ ] **Step 3: Implement** in src/matchmaker.ts:
  - `joinBlock(steamid, mode)`: today's rules, plus for unranked first `UNRANKED_OFF` when `!unrankedQueueEnabled(db)`, then `unrankedJoinBlock(db, steamid)`. `partnerBlock(partner, mode)` passes the mode through.
  - `maybeStartLobby(mode)`: today's loop on `queues[mode]`. For an unranked lobby skip `claimNextPick`, `recordDuoPopSkips` and `recordDuoHoldBump` (ranked review data), and post `🔔 Unranked queue popped, ready check started!` instead of the ranked line. The `discord_queue_thresholds` line stays ranked only.
  - `settle()`: `maybeStartLobby('ranked')`, then (when the switch is off) leave everyone queued in unranked, then `maybeStartLobby('unranked')`. Task 4 adds the cross-queue steps to it.
  - `onLobbyComplete`: insert `kind = matchKindOf(mode)`. For unranked, call `chooseTeams` with `holdout: false`, skip `logBalance`, and call `finishBallot(..., { bumps: false })`.
  - `onLobbyFail` / `cancelLobby` / `remove`: requeue to the lobby's own mode. `recordPenalty` gets the mode in Task 7, not here.
  - `stateFor`, `publicQueue`, `lobbies`, `adminLobbies` as in Interfaces. Store the notice mode for an unranked lobby's failure.
  - The listener events carry the mode. In src/sideGames.ts, `lobbyStarted`/`lobbyFailed`/`lobbyCompleted` ignore any mode but `'ranked'`.

- [ ] **Step 4: Run** the two new files plus `npx vitest run tests/matchmaker.test.ts tests/matchmakerDuo.test.ts tests/duoHeldPop.test.ts tests/duoHoldLimit.test.ts tests/matchmakerSideOptIn.test.ts tests/matchmakerStatBalance.test.ts tests/matchmakerEvents.test.ts tests/sideGames.test.ts tests/healthRunPicks.test.ts`. Expected: PASS.

- [ ] **Step 5: Commit** `git commit -m "Unranked: second queue in the matchmaker, unranked matches"` (the files above).

---

### Task 4: Cross-queue rules and the ranked guard

**Files:**
- Modify: `src/matchmaker.ts`
- Test: `tests/matchmakerUnranked.test.ts`, `tests/unrankedJoinGate.test.ts`

**Interfaces:**
- Consumes: Task 3 `settle()`, `rankedGuardAt`.
- Produces:
  - `MatchmakerListener.unrankedGuarded?(removed: { steamid: string; source: JoinSource }[], rankedCount: number): void`
  - `export function unrankedGuardMessage(rankedCount: number): string` returning `` `the ranked queue is at ${rankedCount}/8 and about to pop; you stay in ranked only until it pops or you leave it` ``
  - `StateSnapshot.lobbyNotice.unrankedGuard?: { rankedCount: number }`
  - Private: `alsoQueued: Map<string, Set<string>>` (lobby id to the players its pop took out of the other queue), `sources: Map<string, JoinSource>` (unranked joins only), `applyRankedGuard(): void`, `putBack(lobbyId: string, mode: QueueMode, ids: string[]): string[]`.

- [ ] **Step 1: Write the failing tests** (add to `tests/matchmakerUnranked.test.ts`):

```ts
it('a player may sit in both queues, and a pop of either takes them out of the other', () => {
  mm.join(X, 'unranked'); mm.join(X);
  expect([mm.isQueued(X, 'ranked'), mm.isQueued(X, 'unranked')]).toEqual([true, true]);
  fill('ranked', IDS.slice(0, 7));
  expect(mm.lobbies('ranked')[0].snapshot.players).toContain(X);
  expect(mm.isQueued(X, 'unranked')).toBe(false);
  expect(mm.join(X, 'unranked')).toEqual({ ok: false, error: 'already in a lobby' });
});

it('a failed ready check puts the blameless back at the front of the popped queue and at the back of the other, only if they were in it', () => {
  mm.join(X, 'unranked'); mm.join(U1, 'unranked');
  fill('ranked', [X, ...IDS.slice(0, 7)]);
  const lob = mm.lobbies('ranked')[0];
  for (const p of lob.snapshot.players) if (p !== IDS[6]) mm.ready(p); // IDS[6] misses it
  sched.fireAll();
  expect(mm.publicQueue().players.map((p) => p.steamid).slice(0, 7)).toEqual([X, ...IDS.slice(0, 6)]);
  expect(mm.publicQueue('unranked').players.map((p) => p.steamid)).toEqual([U1, X]);
  expect(mm.isQueued(IDS[0], 'unranked')).toBe(false); // was never in unranked
  expect(mm.isQueued(IDS[6], 'ranked') || mm.isQueued(IDS[6], 'unranked')).toBe(false);
});

it('a staff cancel puts back the same way', () => { /* as above with mm.cancelLobby(lob.id); X back in unranked at the back */ });

it('a duo in both queues goes back to unranked as a pair', () => {
  pairDuo(db, A, B); mm.join(A, 'unranked'); mm.join(A);
  fill('ranked', IDS.slice(0, 6));
  expect(mm.isQueued(A, 'unranked') || mm.isQueued(B, 'unranked')).toBe(false);
  mm.cancelLobby(mm.lobbies('ranked')[0].id);
  expect(mm.publicQueue('unranked').players.map((p) => p.steamid)).toEqual([A, B]);
});

it('ranked is evaluated first when a put-back fills both queues at once', () => {
  setSetting(db, 'unranked_ranked_guard', '8');
  fill('unranked', [...U.slice(0, 6), X]);                // unranked 7
  fill('ranked', [...R.slice(0, 7), X]);                  // ranked pops with X; unranked 6
  mm.join(U[6], 'unranked'); mm.join(R[7]);               // unranked 7, ranked 1
  const lob = mm.lobbies('ranked')[0];
  for (const p of lob.snapshot.players) if (p !== R[6]) mm.ready(p);
  sched.fireAll();                                         // fail: ranked 8 again, unranked 8 with X
  expect(mm.lobbies('ranked')).toHaveLength(1);
  expect(mm.lobbies('ranked')[0].snapshot.players).toContain(X);
  expect(mm.lobbies('unranked')).toHaveLength(0);
  expect(mm.publicQueue('unranked').count).toBe(7);
});

it('at the guard, in-both players leave unranked with a notice and the guarded event; their unranked join is refused', () => {
  const guarded: unknown[] = [];
  mm.on({ unrankedGuarded: (r, n) => guarded.push([r, n]) });
  mm.join(A, 'unranked', 'discord'); mm.join(A);
  mm.join(B, 'unranked'); mm.join(B);
  fill('ranked', IDS.slice(0, 4));                         // ranked 6
  expect(mm.publicQueue('unranked').count).toBe(0);
  expect(guarded).toEqual([[[{ steamid: A, source: 'discord' }, { steamid: B, source: 'site' }], 6]]);
  expect(mm.stateFor(A).lobbyNotice?.unrankedGuard).toEqual({ rankedCount: 6 });
  expect(mm.join(A, 'unranked')).toEqual({ ok: false, error: unrankedGuardMessage(6) });
  expect(mm.join(C, 'unranked')).toEqual({ ok: true });  // not in ranked
  mm.leave(IDS[0]);                                        // ranked 5
  expect(mm.isQueued(A, 'unranked')).toBe(false);          // no auto put-back
  expect(mm.join(A, 'unranked')).toEqual({ ok: true });
});

it('the guard reads its setting', () => {
  setSetting(db, 'unranked_ranked_guard', '7');
  mm.join(A, 'unranked'); mm.join(A); fill('ranked', IDS.slice(0, 5)); // ranked 6
  expect(mm.isQueued(A, 'unranked')).toBe(true);
});

it('a failed ranked pop does not put an in-both player back in unranked while ranked is at the guard', () => {
  // ranked pops with X (in both); 6 more join ranked during the ready check; the pop fails:
  // X goes to the front of ranked (now >= 6) and is NOT re-added to unranked.
});
```

In `tests/unrankedJoinGate.test.ts` add `a barred player is not put back into unranked after a failed ranked pop` (BARRED in both, ranked pops and fails: BARRED is in ranked only).

- [ ] **Step 2: Run** `npx vitest run tests/matchmakerUnranked.test.ts tests/unrankedJoinGate.test.ts`. Expected: the new tests FAIL.

- [ ] **Step 3: Implement.**
  - At each pop, before the lobby starts, take its players out of the other queue (`Queue.leave`), remember them in `alsoQueued`, and drop their `sources` entry.
  - `putBack(lobbyId, mode, ids)`: `queues[mode].requeueFront(keepPairs(ids))` as today. Then, for each id in `alsoQueued`, re-join the other queue at the back only when `joinBlock(id, other) === null`. A duo goes back with `placePair`, or neither goes back. Used by `onLobbyFail`, `cancelLobby` and `remove`. Clear `alsoQueued` on complete and on dissolve.
  - `applyRankedGuard()`: when `queues.ranked.count() >= rankedGuardAt(db)`, every id in both queues leaves unranked, gets the notice `{ ..., unrankedGuard: { rankedCount } }` and is collected with its source. Emit `unrankedGuarded` once with all of them.
  - `settle()` order: `maybeStartLobby('ranked')`, then `applyRankedGuard()`, then the switch-off purge, then `maybeStartLobby('unranked')`.
  - `joinBlock(id, 'unranked')` also refuses with `unrankedGuardMessage(count)` while `queues.ranked.has(id)` and ranked is at or above the guard. `join(..., 'unranked', source)` records the source.

- [ ] **Step 4: Run** the two files plus `tests/matchmaker.test.ts tests/matchmakerDuo.test.ts tests/requeue.test.ts`. Expected: PASS.

- [ ] **Step 5: Commit** `git commit -m "Unranked: in-both rules, put back in both, ranked first, ranked guard"`

---

### Task 5: Saved state and requeue paths for both queues

**Files:**
- Modify: `src/matchmaker.ts` (`changed`, `restore`, `requeueAfterAbort`, `requeueAfterMatch`, `requeueOne`, `stateFor` requeue offer ~1031), `src/matchRequeue.ts:40`, `src/server.ts` (~1898 abort listener)
- Test: `tests/matchmakerPersist.test.ts`, `tests/requeue.test.ts`, `tests/unrankedJoinGate.test.ts`, `tests/unrankedAbortRequeue.test.ts` (new)

**Interfaces:**
- Consumes: `queueModeOfMatch`, `queueModeOfKind`.
- Produces:
  - `requeueAfterAbort(steamids: string[], mode: QueueMode = 'ranked'): string[]` (each goes through `joinBlock(id, mode)`'s own rules as today, so unranked goes through `unrankedJoinBlock`)
  - `requeueOne(steamid, matchId)` and `requeueAfterMatch(matchId)` join the match's own mode; a match that is not a queue kind answers `{ ok: false, error: 'not a queue match' }`
  - `requeueMatchFor` accepts `kind IN ('pug','unranked')`
  - Saved JSON (rollback-safe: the top level stays ranked only):

```ts
{ queue, queueJoinedAt, queueRequeued, lobbies /* ranked only, each may carry alsoQueued: string[] */, sideOptIn, holdSince,
  unranked: { queue: string[]; queueJoinedAt: Record<string, number>; queueRequeued: string[]; holdSince: number | null;
              sources: Record<string, JoinSource>; lobbies: (PersistedLobby & { alsoQueued?: string[] })[] } }
```

- [ ] **Step 1: Write the failing tests.** In `tests/matchmakerPersist.test.ts` (setup there; enable the switch inside each new test):
  - `a restart keeps both queues, their order, join times and sources`: before and after `restore()`, `publicQueue('unranked')` order is equal, and `lastSaved().unranked.queueJoinedAt` is equal.
  - `a restart mid unranked ready check restores it as unranked, and it becomes an unranked match`: `b.mm.lobbies('unranked')[0].id` equals the old id; readying and tallying gives `kind = 'unranked'`.
  - `a restart keeps who a pop took from the other queue`: X is in both, ranked pops, restart, the ready check fails, and X is back in unranked.
  - `state saved by the previous build restores as ranked`: write `{"queue":["A","B"],"lobbies":[],"sideOptIn":[]}` into `matchmaker_state`, restore, ranked shows `[A, B]` and `publicQueue('unranked').count` is 0.
  - `the saved top level holds ranked only, for a rollback`: with one queued player and one lobby in each queue, `JSON.parse(json).queue` and `.lobbies` name ranked ids only, and `.unranked.lobbies[0].id` is the unranked lobby.
- In `tests/requeue.test.ts`:
  - `queue again after an unranked match puts the player back in unranked`: complete an unranked match with an opt-in, `requeueAfterMatch(id)`, and `isQueued(p, 'unranked')` is true while ranked is false.
  - `requeueMatchFor accepts a live unranked match`.
  - `stateFor offers requeue on a live unranked match` (`match.requeue` is not null).
- In `tests/unrankedJoinGate.test.ts`: `a barred player is not requeued into unranked after a match or an abort`.
- New `tests/unrankedAbortRequeue.test.ts` (buildServer harness from tests/queueRoute.test.ts): `an aborted unranked match requeues into unranked`. Seed a live `kind = 'unranked'` match with 8 roster rows, call `noteMatchAborted(db, { matchId, cause: 'no_round', requeue: true })` (use a cause with requeue on; check `MatchAbort`), then `GET /api/state` for a roster player shows `unrankedQueue.joined === true` and `queue.joined === false`.

- [ ] **Step 2: Run** those four files. Expected: FAIL.

- [ ] **Step 3: Implement** the format above. `restore()` restores every lobby of both modes first, then both queues (skipping lobby members), sources, hold clocks, and `alsoQueued` from each persisted lobby. In server.ts, the matchAborts listener calls `matchmaker.requeueAfterAbort(e.requeueIds, mode)` with `mode = queueModeOfMatch(e.db, e.matchId)` and returns `[]` when the mode is null. In `stateFor`, offer requeue when `queueModeOfKind(matchRow.kind) !== null`.

- [ ] **Step 4: Run** the four files plus `tests/matchAborts.test.ts tests/matchmaker.test.ts`. Expected: PASS.

- [ ] **Step 5: Commit** `git commit -m "Unranked: saved state and requeue paths for both queues"`

---

### Task 6: Ranked gets box priority

**Files:**
- Modify: `src/pendingMatches.ts` (`drain`)
- Test: `tests/pendingMatches.test.ts`

- [ ] **Step 1: Write the failing test** `drain retries the oldest waiting ranked match before an older unranked one`. Add configuring matches U (`kind = 'unranked'`, lower id) and R (`kind = 'pug'`) in that order, call `drain()` once, and the setup stub was called with `[R]`. A second `drain()` gives `[R, U]`.
- [ ] **Step 2: Run** `npx vitest run tests/pendingMatches.test.ts`. Expected: FAIL (`[U]`).
- [ ] **Step 3: Implement.** `drain()` picks the first waiting id whose row is configuring and `kind != 'unranked'`, otherwise the first configuring one. Drop rows that are not configuring, as today.
- [ ] **Step 4: Run** again. Expected: PASS.
- [ ] **Step 5: Commit** `git commit -m "Unranked: ranked first for a freed box"`

---

### Task 7: Penalties and abandons for unranked

**Files:**
- Modify: `src/penalties.ts`, `src/matchmaker.ts:839` (ready-fail queue), `src/abandon.ts` (`LADDER_MINUTES`, `abandonBanMinutes`, `recordAbandons`), `src/admin/playerFile.ts` (rows pass through), `web/src/api.ts` (penalty row type), `web/src/routes/admin/file/StandingSection.tsx`
- Test: `tests/penaltiesUnranked.test.ts` (new), `tests/abandonUnranked.test.ts` (new), `web/src/routes/playerFile.test.tsx`

**Interfaces:**
- Produces (src/penalties.ts):
  - `recordPenalty(db, steamid, kind, matchId, now = new Date(), queue?: QueueMode): void`. When `queue` is not given it is `queueModeOfMatch(db, matchId) ?? 'ranked'`, so the no-show reaper needs no change.
  - `ActiveTimeout` gains `queue: QueueMode` (the queue of the row whose end is served). `PenaltyRow` gains `queue: QueueMode`.
  - Ladder keys: `penalty_minutes` / `noshow_penalty_minutes` for ranked and `unranked_` + the same key for unranked, with the same defaults.
- Produces (src/abandon.ts): `export const RANKED_ABANDON_LADDER = [1440, 4320, 10080]` (renamed `LADDER_MINUTES`; ranked stays a constant); `unrankedAbandonLadder(db: DB): number[]` (from `unranked_abandon_ban_minutes`, the constant when invalid); `abandonBanMinutes(db, steamid, now = new Date(), queue: QueueMode = 'ranked'): number`. `recordAbandons` passes the match's queue.
- Timeout rule (read time, no stored length), per kind:

```
rows   = that kind's uncleared offenses in the window, both queues, oldest first
end_i  = created_i + ladder(kind, queue_i)[min(i, len) - 1]    // i = 1-based position
until  = max over i of end_i ; offenses = rows.length ; queue = queue of the row giving the max
```
For a ranked-only history with a non-decreasing ladder this equals today's "newest row, rung = count". The player serves the later of the two kinds, as today. Change `offenseTimeout` to the same rung (its own row's queue, position = count up to it). `liftTimeout` and `clearPenalty` are unchanged and clear rows of both queues.

- [ ] **Step 1: Write the failing tests** in `tests/penaltiesUnranked.test.ts` (setup copied from tests/penalties.test.ts, `T0`/`plus`):

```ts
it('an unranked ready-check fail is recorded as unranked and blocks both queues', () => {
  // 8 in unranked, nobody readies, fireAll
  expect(penaltyHistory(db, IDS[0])[0]).toMatchObject({ kind: 'ready_fail', queue: 'unranked' });
  expect(mm.join(IDS[0]).ok).toBe(false);
  expect(mm.join(IDS[0], 'unranked').ok).toBe(false);
});

it('an unranked no-show is recorded as unranked', () => {
  // live kind 'unranked' match, went_live_at 20 min ago, 0 connected; reapNoShowMatches
  expect(penaltyHistory(db, IDS[0])[0]).toMatchObject({ kind: 'no_show', queue: 'unranked' });
});

it('the newest offense picks the ladder, the shared count picks the rung', () => {
  setSetting(db, 'unranked_penalty_minutes', '[2,7,30]');
  recordPenalty(db, P, 'ready_fail', null, T0, 'ranked');
  recordPenalty(db, P, 'ready_fail', null, plus(1), 'unranked');
  expect(activeTimeout(db, P, plus(2))).toEqual({ until: plus(8), offenses: 2, kind: 'ready_fail', queue: 'unranked' });
});

it('a later offense on a shorter ladder never shortens the running timeout', () => {
  setSetting(db, 'unranked_penalty_minutes', '[1,1,1]');
  recordPenalty(db, P, 'ready_fail', null, T0, 'ranked');
  recordPenalty(db, P, 'ready_fail', null, plus(1), 'ranked');     // ends plus(16)
  recordPenalty(db, P, 'ready_fail', null, plus(2), 'unranked');   // would end plus(3)
  expect(activeTimeout(db, P, plus(3))?.until).toEqual(plus(16));
});

it('offenseTimeout reads the rung from the offense\'s own queue', () => { /* unranked row #2 on [2,7,30] gives minutes 7 */ });
it('lift clears offenses of both queues', () => { /* one ranked, one unranked running; liftTimeout clears 2; activeTimeout null */ });
```

In `tests/abandonUnranked.test.ts`, with deps as in tests/abandon.test.ts, `confirm` answers `{ abandoner: true, abandoners: [P], gg: { decided: 'a', gap: 900, ceiling: 800, known: true } }` and `endDecided = vi.fn()`:
- `an unranked abandon is aborted, never ended as decided, and moves no rating`: `endDecided` is not called, the state is `'aborted'`, there are 0 `rating_history` rows.
- `its ban uses the unranked ladder on the shared tally, reason Abandoned match #N`: `setSetting(db, 'unranked_abandon_ban_minutes', '[30,60]')`, then a prior `insertBan(db, P, 'system', 'Abandoned match #1', 1440)`. After `handleAbandon` the new ban's `reason` is `` `Abandoned match #${id}` `` and its expiry minus creation is 60 minutes.

In `web/src/routes/playerFile.test.tsx`: `marks an unranked offense in the standing list`. A penalty row with `queue: 'unranked'` renders the text `Unranked`.

- [ ] **Step 2: Run** the three files plus `npx vitest run tests/penalties.test.ts tests/abandon.test.ts`. Expected: the new ones FAIL; the old ones still pass.
- [ ] **Step 3: Implement** as in Interfaces. In matchmaker `onLobbyFail`, call `recordPenalty(db, p, 'ready_fail', null, new Date(), lobbyMode)`. In StandingSection, add an `Unranked` tag on a row whose `queue === 'unranked'`.
- [ ] **Step 4: Run** the files from Step 2 plus `tests/noShow.test.ts tests/abandonRating.test.ts tests/discordSync.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit** `git commit -m "Unranked: shared penalty record with its own ladders, abandon bans"`

---

### Task 8: Site API and the queue page

**Files:**
- Modify: `src/routes/api.ts` (join, leave, GET /api/queue), `src/routes/admin.ts:429,1053-1061`, `web/src/api.ts`, `web/src/routes/Play.tsx` (LiveBody, QueuePanel, LobbyNotice, ReadyCheck, MapVote, match panel), `web/src/components/QueueBar.tsx`, `web/src/routes/admin/AdminLive.tsx`
- Test: `tests/unrankedRoutes.test.ts` (new), `tests/queueRoute.test.ts:35` (exact shape gains `unranked: null`), `web/src/routes/PlayUnranked.test.tsx` (new), `web/src/components/QueueBar.test.tsx`

**Interfaces:**
- Consumes: the Task 3-5 matchmaker API.
- Produces (HTTP):
  - `POST /api/queue/join` and `POST /api/queue/leave` take an optional body `{ mode?: QueueMode }` (default ranked; anything else gives 400 `{ error: 'mode must be ranked or unranked' }`). An unranked join passes `source = 'site'`.
  - `GET /api/queue` adds `unranked: { count, players, phase, duos } | null` (null while the switch is off).
  - `GET /api/state` carries `unrankedQueue` as built in Task 3.
  - Admin overview adds `unrankedQueue: NamedPlayer[]`, and `lobbies[].mode`. `POST /api/admin/queue/remove` takes `{ steamid, mode? }`.
- Produces (web/src/api.ts): `StateSnapshot.unrankedQueue?`, `lobby.mode?`, `match.unranked?`, `lobbyNotice.mode?` / `lobbyNotice.unrankedGuard?`, `PublicQueue.unranked?`, `api.joinQueue(mode?: 'ranked' | 'unranked')`, `api.leaveQueue(mode?)`.

- [ ] **Step 1: Write the failing tests.**
  - `tests/unrankedRoutes.test.ts`:
    - `joins and leaves unranked by mode`: status 200, then `GET /api/state` shows `unrankedQueue.joined` true and `queue.joined` false.
    - `refuses a bad mode with 400`.
    - `refuses an unranked join while the switch is off with 409 and UNRANKED_OFF`.
    - `GET /api/queue has unranked null while off and the public block while on`.
    - `staff remove takes a player out of unranked only` (in both queues, then `POST /api/admin/queue/remove` with `{ steamid, mode: 'unranked' }`).
  - `web/src/routes/PlayUnranked.test.tsx` (mock `api` as in Profile.saferoom.test.tsx):
    - `shows the Unranked panel only when the state has unrankedQueue`: the text `Practice 4v4: never changes your rating.` is there or not.
    - `Join unranked calls joinQueue with unranked`.
    - `an unranked ready check is labelled Unranked`.
    - `the guard notice explains why the player left unranked`: lobbyNotice `{ notReady: [], youWereReady: true, unrankedGuard: { rankedCount: 6 } }` renders `Ranked is at 6/8 and about to pop, so you were taken out of the unranked queue. Join it again if ranked falls back.`
  - `web/src/components/QueueBar.test.tsx`: `says when the viewer is in the unranked queue`. `queueBarStatus` for a state with only `unrankedQueue.joined` gives text `In unranked queue 3/8`; in both gives `In queue 5/8 · unranked 3/8`.

- [ ] **Step 2: Run** `npx vitest run tests/unrankedRoutes.test.ts tests/queueRoute.test.ts web/src/routes/PlayUnranked.test.tsx web/src/components/QueueBar.test.tsx`. Expected: FAIL.

- [ ] **Step 3: Implement.**
  - API: validate with `isQueueMode` and pass the mode through.
  - Play.tsx: LiveBody renders a second `QueuePanel` below the ranked one when `state.unrankedQueue` is set, with a new prop `mode="unranked"`. In that mode the eyebrow is `Unranked`, it shows the sub-line `Practice 4v4: never changes your rating.`, the buttons read `Join unranked` / `Leave unranked`, there are no side games and no duo invite buttons, and the timeout and queueBlock handling is the same.
  - ReadyCheck, MapVote and the match panel prefix their eyebrow with `Unranked · ` when `lobby.mode === 'unranked'` or `match.unranked`. LobbyNotice says `Unranked ready check failed` for `mode: 'unranked'` and shows the guard text above for `unrankedGuard`.
  - QueueBar as in the test.
  - AdminLive: an `Unranked` tag on a pop card whose `mode` is unranked, and a second queue list `Unranked queue` whose Remove sends `mode: 'unranked'`.

- [ ] **Step 4: Run** the Step 2 files plus `web/src/routes/routes.test.tsx web/src/routes/admin.test.tsx web/src/routes/QueueHeldPop.test.tsx tests/duoRoutes.test.ts`, then `npm run typecheck`. Expected: PASS.

- [ ] **Step 5: Commit** `git commit -m "Unranked: site API and the queue page"`

---

### Task 9: Discord renderers and alert settings per queue

**Files:**
- Modify: `src/discord/presenter.ts` (renderPanel, renderLobby, renderMatch, renderResult, renderMatchAborted, renderQueueAlert), `src/discord/queueAlert.ts`
- Test: `tests/discordPresenter.test.ts`, `tests/queueAlert.test.ts`

**Interfaces:**
- Produces (presenter):
  - `PanelView.mode?: QueueMode`, `PanelView.unrankedLine?: { count: number; size: number; channelId: string } | null`
  - `LobbyView.unranked?`, `MatchView.unranked?`, `ResultView.unranked?`, `QueueAlertView.unranked?` (all `boolean`)
  - `renderMatchAborted(v: { matchId; reason; requeued; unranked?: boolean })`
- Produces (queueAlert): `alertKind(mode: QueueMode): 'alert' | 'alert_unranked'`; `queueAlertRoleId(db, mode: QueueMode = 'ranked')` (unranked reads `discord_unranked_role_id`); `queueAlertConfig(db, queueChannelId, mode: QueueMode = 'ranked')` (unranked reads `unranked_alert_threshold` / `unranked_alert_cooldown_minutes` and always posts in `queueChannelId`, the unranked channel); `openAlerts(db, mode = 'ranked')`, `lastAlertAt(db, mode = 'ranked')`, `expiredClosedAlerts(db, nowMs, mode = 'ranked')` all filter on `alertKind(mode)`.
- Exact copy:
  - Ranked card line, appended to the description after the count line: `` `\nUnranked: **${count}/${size}**, join in <#${channelId}>` ``
  - Unranked card: title `Unranked 4v4`. The description starts `**n/8** in the unranked queue` and an empty one reads `_The unranked queue is empty. Be the first in._`. Footer `Practice games: they never change your rating. Queue here or on the website, it is the same queue.` Buttons `q:join:unranked` "Join Unranked", `q:leave:unranked` "Leave Unranked", `q:notify:unranked` "Unranked alerts (on/off)" (only with a role), and a link row of `Website` only. No side games. Player SR is not shown.
  - Lobby: `Unranked queue popped! Ready up`. Match card: `` `Riverside Unranked #${id}: ${campaign}` ``, no SR. Result: `` `Unranked #${id} result: ${campaign}` ``, players as plain mentions with no SR or "(not rated)", and the only component is the Match page link (no Endorse).
  - Aborted line: `` `Unranked #${id} was aborted: ${reason}.` `` plus, when requeued, ` Everyone who was not at fault is back at the front of the unranked queue.`
  - Alert: `` `<@&${role}> **${n}/${size}** in the unranked queue` `` + the same tail, with the join button `q:join:unranked`.

- [ ] **Step 1: Write the failing tests.**
  - In tests/discordPresenter.test.ts:
    - `the unranked card is Unranked 4v4 with its own buttons and no SR`.
    - `the ranked card shows the Unranked line only when given one`.
    - `an unranked match card and result say Unranked and carry no SR and no Endorse`: no component has a `customId` ending in `:endorse`.
    - `an unranked alert names the unranked queue and joins it`.
  - In tests/queueAlert.test.ts:
    - `unranked reads its own role, threshold and cooldown and posts in the unranked channel` (with `discord_queue_alert_channel_id` set, unranked still uses the given channel).
    - `open alerts and the cooldown clock are per queue`: an open `alert` row is not returned by `openAlerts(db, 'unranked')`, and `lastAlertAt(db, 'unranked')` is null.
- [ ] **Step 2: Run** `npx vitest run tests/discordPresenter.test.ts tests/queueAlert.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** as in Interfaces.
- [ ] **Step 4: Run** again, plus `tests/discordSync.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit** `git commit -m "Unranked: Discord cards and alert settings per queue"`

---

### Task 10: Discord sync, buttons and guard DMs

**Files:**
- Modify: `src/discord/sync.ts`, `src/discord/controller.ts` (handleButton `q:*`, setAlertRole), `src/discord/index.ts` (second sync, guard listener), `src/discord/commands.ts` (`/queue`)
- Create: `src/discord/unrankedGuardDm.ts`
- Test: `tests/discordSyncUnranked.test.ts` (new), `tests/discordController.test.ts`, `tests/discordCommands.test.ts`, `tests/unrankedGuardDm.test.ts` (new)

**Interfaces:**
- Consumes: Task 9 renderers and alert functions; the listener events with mode; `unrankedGuarded`.
- Produces:
  - `DiscordSyncDeps.mode?: QueueMode` (default `'ranked'`). An instance renders only `mm.lobbies(mode)`, processes only `match` / `aborted` messages whose `channel_id` is its own channel, reacts only to listener events of its mode, keeps its panel under ref `'queue'` (ranked) or `'unranked'`, and uses `alertKind(mode)`. Voice sweep runs in the ranked instance only. The ranked panel passes `unrankedLine` when the switch is on and `discord_unranked_channel_id` is a valid id. The unranked instance with the switch off drops its panel, closes its alert as `'off'` and does nothing else.
  - Button ids: `q:join:unranked`, `q:leave:unranked`, `q:notify:unranked`; the old `q:join` / `q:leave` / `q:notify` stay ranked. An unranked join calls `mm.join(steamid, 'unranked', 'discord')`. Replies: `You are already in the unranked queue (n/8).`, `You are in the unranked queue (n/8).`, `You are not in the unranked queue.`, `You left the unranked queue.`
  - `setAlertRole(deps, userId, want?, mode: QueueMode = 'ranked')`. For unranked, the replies say "Unranked alerts" and "the unranked queue".
  - `RunningBot.unrankedSync: DiscordSync | null`. It starts when `discord_unranked_channel_id` is a valid id different from the lobby channel, and otherwise logs why it did not start.
  - src/discord/unrankedGuardDm.ts: `guardDmPayload(rankedCount: number): MessagePayload` with the content `` `You were taken out of the unranked queue: the ranked queue is at ${rankedCount}/8 and about to pop, and you are in it. If ranked falls back without popping, you can join unranked again.` ``; `dmGuarded(db: DB, dm: (userId: string, p: MessagePayload) => Promise<void>, removed: { steamid: string; source: JoinSource }[], rankedCount: number): Promise<number>` DMs only `source === 'discord'` players with a linked `discord_id`, swallows failures, and returns how many were sent.
  - `/queue` adds a line `` `Unranked ${n}/8` `` while the switch is on.

- [ ] **Step 1: Write the failing tests.**
  - `tests/discordSyncUnranked.test.ts` (harness from tests/discordSync.test.ts; two syncs on `CH` and `UCH = '200000000000000001'`, with `setSetting(db, 'discord_unranked_channel_id', UCH)` and the switch on):
    - `the unranked sync posts its own Unranked 4v4 card in its channel`.
    - `an unranked pop posts its lobby card in the unranked channel only, and its match card is Riverside Unranked #N`: after `pass()` on both, no message in `CH` has a title containing `Unranked`.
    - `a ranked pop never shows in the unranked channel`.
    - `the ranked card shows Unranked: n/8 with the channel link while the switch is on`.
    - `the unranked alert pings the unranked role in the unranked channel and leaves the ranked alert alone`: set `discord_unranked_role_id`, 6 join unranked, one `alert_unranked` row is open and no `alert` row exists.
    - `switching unranked off removes the unranked card`.
  - tests/discordController.test.ts:
    - `q:join:unranked joins unranked as a Discord join`: the stored source shows up in a later guard event.
    - `q:leave:unranked leaves unranked only`.
    - `an old q:join card still joins ranked`.
    - `q:notify:unranked toggles the unranked role`.
  - tests/discordCommands.test.ts: `/queue lists the unranked count while it is on`.
  - `tests/unrankedGuardDm.test.ts`:
    - `DMs only players who joined from Discord and are linked`.
    - `a closed DM does not stop the others`.
- [ ] **Step 2: Run** these files. Expected: FAIL.
- [ ] **Step 3: Implement** as in Interfaces. In index.ts, `deps.matchmaker.on({ unrankedGuarded: (r, n) => void dmGuarded(deps.db, (u, p) => transport.dm(u, p), r, n) })`.
- [ ] **Step 4: Run** the four files plus `tests/discordSync.test.ts tests/discordBot.test.ts tests/discord.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit** `git commit -m "Unranked: own Discord channel, card, pops, alert and guard DMs"`

---

### Task 11: Profile Unranked section

**Files:**
- Modify: `src/playerQueries.ts` (`profileData`: replace `saferoomMatches` with `unranked`), `web/src/api.ts` (Profile type), `web/src/routes/Profile.tsx` (`SaferoomNights` becomes `UnrankedSection`, call site ~322)
- Test: `tests/profileUnranked.test.ts` (new), `tests/matchKindAggregates.test.ts` (the Saferoom test destructures `unranked`), `tests/profileApi.test.ts:137-146`, `web/src/routes/Profile.saferoom.test.tsx` (rename to `Profile.unranked.test.tsx`)

**Interfaces:**
- Consumes: `completedUnranked` (Task 1).
- Produces:

```ts
export interface UnrankedProfile {
  totals: { games: number; wins: number; losses: number; siDamage: number; siKills: number; commonKills: number; ffDealt: number; revives: number };
  statTotals: Record<string, number>;      // public-visibility stats only, as statTotals
  matches: (ProfileMatchRow & { saferoom: boolean })[]; // newest first, PROFILE_MATCH_LIMIT, srDelta/placement/placedRank null
}
// profileData(...).unranked: UnrankedProfile  (same for every season scope and Career)
```

- [ ] **Step 1: Write the failing tests.**
  - `tests/profileUnranked.test.ts`:
    - `totals and list cover unranked queue games and Saferoom games together`: one completed unranked win, one completed Saferoom loss, one aborted unranked and one ranked PUG. `unranked.totals` is `{ games: 2, wins: 1, losses: 1, siDamage: <sum>, ... }`, `unranked.statTotals.skeets` sums both, `unranked.matches.map(m => [m.id, m.saferoom])` is `[[saferoomId, true], [unrankedId, false]]`, and the ranked `totals.games` is 1.
    - `is the same in a season view and in Career`.
  - The matchKindAggregates Saferoom test and the profileApi test move from `saferoomMatches` to `unranked.matches`. The aggregates `Unranked games` test from Task 2 now destructures `unranked` out of both snapshots, and the rest must still be equal.
  - `web/src/routes/Profile.unranked.test.tsx`:
    - `shows the Unranked section with totals and each game linking to its match page`: heading `Unranked`, the text `Unranked queue games and Saferoom Nights. Never part of your rating or the leaderboard.`, links `['/match/42', '/match/41']`, and a `Saferoom` note on the Saferoom row.
    - `hides the section with no games or from a server without the field`.
- [ ] **Step 2: Run** these files. Expected: FAIL.
- [ ] **Step 3: Implement.** The queries copy the ranked `totals`/`record`/`statRows` shapes with `completedUnranked('m')` and no season filter. Wins and losses come from `m.winner` against `mp.team`. The web dl shows Games, Won, Lost, SI damage / game, Commons / game, Skeets, Revives.
- [ ] **Step 4: Run** the Step 1 files plus `tests/profileScope.test.ts web/src/routes/Profile.scope.test.tsx`, then `npm run typecheck`. Expected: PASS.
- [ ] **Step 5: Commit** `git commit -m "Unranked: profile section (unranked queue + Saferoom games)"`

---

### Task 12: Visibility, labelled Unranked everywhere a ranked game shows

**Files:**
- Modify: `src/orchestrator.ts` (live line ~396, final line ~614, `readyNotice` ~643; add `kind` to the row selects at ~192 and ~501), `src/cast/access.ts:70`, `src/routes/cast.ts:83`, `src/routes/stats.ts` (`/api/matches` rows gain `m.kind AS kind`), `src/liveView.ts` (`LiveMatch.kind`), `web/src/api.ts` (MatchSummary.kind, LiveMatch.kind, MatchDetail kind union), `web/src/routes/Matches.tsx` (Notes), `web/src/routes/Live.tsx` (LiveCard), `web/src/routes/MatchDetail.tsx`
- Test: `tests/orchestrator.test.ts`, `tests/unrankedVisibility.test.ts` (new), `web/src/routes/Matches.test.tsx`

**Interfaces:**
- Exact copy: `` `🎮 Unranked #${id} is live: ${campaign} on ${server}` ``; `` `🏁 Unranked #${id} final: Team A ${a}, Team B ${b}. ${winnerText}!` ``; `readyNotice` for an unranked match is `` `Unranked #${id}` `` (no season name), plus ` - Health-run scoring` when hr2. Ranked lines are unchanged. The web label is `Unranked` (Matches note, Live card eyebrow, MatchDetail strip). Casting shows no SR for unranked (`showSr` already returns false for any kind but pug or scrim; assert it).

- [ ] **Step 1: Write the failing tests.**
  - tests/orchestrator.test.ts:
    - `readyNotice says Unranked #N for an unranked match`.
    - `the PUG feed says Unranked #N when an unranked match goes live and ends`: drive it the way the existing feed-line tests do and assert the notify strings.
  - `tests/unrankedVisibility.test.ts`:
    - `casters may cast a live or recent unranked match`: `canCastMatch` is true for unranked and false for a scrim.
    - `the caster live list includes unranked`.
    - `/api/matches lists a public unranked match with kind unranked`.
    - `/api/live carries kind`.
    - `an unranked match never shows win odds`: `matchWinLine` is null.
  - web/src/routes/Matches.test.tsx: `labels an unranked game Unranked`.
- [ ] **Step 2: Run** these files. Expected: FAIL.
- [ ] **Step 3: Implement** as in Interfaces. Existing exact-shape tests of `/api/matches` rows (tests/matchListSeasons.test.ts and others, if any) gain the `kind` field.
- [ ] **Step 4: Run** the full suite once: `npx vitest run`, then `npm run typecheck`. Expected: all PASS.
- [ ] **Step 5: Commit** `git commit -m "Unranked: labelled in the feed, ready-up, casting, lists and live page"`

---

## Self-review notes

- Spec coverage. Kind and guard: Tasks 1-2. Approach 1 and the cross-queue rules: Tasks 3-5. Box priority: Task 6. Penalties and abandon: Task 7. Two panels, Join/Leave and notices: Task 8. Own channel, link line, alert role and DMs: Tasks 9-10. Profile: Task 11. Visibility and casting: Task 12. Side games stay ranked-only (Task 3); the health-run next pick stays ranked-only (Task 3); the switch: Tasks 1, 3, 8, 10.
- Builder's calls taken. Ranked abandon ladder stays a constant. `lastFailure` works for both modes and notices carry a mode. Queue stints, queue activity, duo review data and ballot bumps stay ranked-only. `unranked_queue_enabled` defaults off. Unranked cards show no SR. Unranked gets the all_pugs health-run rule, but not the one-shot pick.
