import Database from 'better-sqlite3';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { ShadowReport } from './mapiShadowCompare.js';
import { slotId, type ShadowFinal, type ShadowSlotKey, type ShadowStore, type ShadowUpload } from './mapiShadowIngest.js';

/**
 * The durable ShadowStore of the Mod API record shadow ingest
 * (docs/mapi-shadow-ingest.md): one row per upload slot (match, attempt, map
 * ordinal, half) in a SQLite file OF ITS OWN.
 *
 * Isolation is structural, not a convention. This module never receives the
 * PUG database handle: it opens its own file (default beside the PUG
 * database, `mapi-shadow.db`), so no statement here can reach `matches`,
 * `match_rounds`, ratings or any live table, and nothing in the PUG database
 * references this file. Deleting the file deletes every shadow upload and
 * changes nothing else. The file is created only when the ingest is enabled
 * (MAPI_SHADOW_INGEST=1 with a token, src/server.ts); with the flag off it
 * never exists.
 *
 * The PUG dump stays the authority (MOD-API-PLAYBOOK.md owner decision 4):
 * a stored report is a finding about the record and is read by no score,
 * ranking or result.
 *
 * Retention (prune()): rows older than maxAgeDays, then the oldest rows
 * beyond maxBytes, are deleted after every write. Defaults 30 days and
 * 512 MiB; src/server.ts reads MAPI_SHADOW_MAX_AGE_DAYS and
 * MAPI_SHADOW_MAX_BYTES (0 turns a cap off).
 */

export const SHADOW_STORE_TABLE = 'mapi_shadow_records';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS ${SHADOW_STORE_TABLE} (
  match_id    INTEGER NOT NULL,
  attempt     INTEGER NOT NULL,
  map_ordinal INTEGER NOT NULL,
  half        INTEGER NOT NULL CHECK (half IN (1, 2)),
  sha256      TEXT    NOT NULL,
  size        INTEGER NOT NULL,
  final       TEXT    NOT NULL CHECK (final IN ('complete', 'partial')),
  received_at TEXT    NOT NULL,
  verdict     TEXT    NOT NULL,
  report_json TEXT    NOT NULL,
  bytes       BLOB    NOT NULL,
  box         TEXT,
  PRIMARY KEY (match_id, attempt, map_ordinal, half)
);
`;

interface Row {
  match_id: number; attempt: number; map_ordinal: number; half: number;
  sha256: string; size: number; final: string; received_at: string; report_json: string; bytes: Buffer; box: string | null;
}

export interface ShadowSlotSummary {
  key: ShadowSlotKey; sha256: string; size: number; final: ShadowFinal; receivedAt: string; verdict: string;
  /** The server box whose own secret signed the upload, or null. */
  box: string | null;
}

export const DEFAULT_SHADOW_MAX_AGE_DAYS = 30;
export const DEFAULT_SHADOW_MAX_BYTES = 512 * 1024 * 1024;
const DAY_MS = 86_400_000;

/**
 * Retention caps. 0 disables a cap. Only `size` (the record bytes) counts
 * against maxBytes; the report JSON and SQLite's own overhead do not.
 */
export interface ShadowRetention {
  /** Rows received more than this many days before `now` are deleted. Default 30. */
  maxAgeDays?: number;
  /** After the age rule, the oldest rows go until the total size is at most this. Default 512 MiB. */
  maxBytes?: number;
}

export interface PruneResult { expired: number; evicted: number }

/**
 * Retention from the environment: MAPI_SHADOW_MAX_AGE_DAYS and
 * MAPI_SHADOW_MAX_BYTES. Unset or empty: the default. 0: the cap is off. A
 * value that is not a non-negative finite number keeps the default and is
 * reported in `warnings` (the server logs them; it does not refuse to start).
 */
export function shadowRetentionFromEnv(env: Record<string, string | undefined>): { retention: Required<ShadowRetention>; warnings: string[] } {
  const warnings: string[] = [];
  const read = (name: string, dflt: number): number => {
    const raw = env[name]?.trim();
    if (!raw) return dflt;
    const n = Number(raw);
    if (!/^\d+(\.\d+)?$/.test(raw) || !Number.isFinite(n)) { warnings.push(`${name}=${JSON.stringify(raw)} is not a non-negative number; using ${dflt}`); return dflt; }
    return n;
  };
  return {
    retention: {
      maxAgeDays: read('MAPI_SHADOW_MAX_AGE_DAYS', DEFAULT_SHADOW_MAX_AGE_DAYS),
      maxBytes: Math.floor(read('MAPI_SHADOW_MAX_BYTES', DEFAULT_SHADOW_MAX_BYTES)),
    },
    warnings,
  };
}

export class SqliteShadowStore implements ShadowStore {
  private readonly db: Database.Database;
  private readonly getStmt: Database.Statement;
  private readonly putStmt: Database.Statement;
  readonly retention: Required<ShadowRetention>;

  /**
   * `path` is the store's own file, or ':memory:' for a throwaway store.
   *
   * Retention runs inside every put(), in the same transaction as the write
   * (see prune()), with `now` = the written row's receivedAt: the rule is
   * relative to the newest upload, so a clock that jumps cannot empty the
   * store and the outcome depends only on the rows. The row just written is
   * never pruned by its own put, even if it alone is over maxBytes; it goes
   * at the next put that needs the room.
   */
  constructor(readonly path: string, retention: ShadowRetention = {}) {
    const age = retention.maxAgeDays ?? DEFAULT_SHADOW_MAX_AGE_DAYS;
    const bytes = retention.maxBytes ?? DEFAULT_SHADOW_MAX_BYTES;
    if (!(age >= 0) || !Number.isFinite(age)) throw new Error(`shadow store: maxAgeDays must be a non-negative number, got ${age}`);
    if (!(bytes >= 0) || !Number.isFinite(bytes)) throw new Error(`shadow store: maxBytes must be a non-negative number, got ${bytes}`);
    this.retention = { maxAgeDays: age, maxBytes: Math.floor(bytes) };
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new Database(path);
    this.db.pragma('journal_mode = WAL');
    this.db.exec(SCHEMA);
    // A store file made before per-box signing has no box column: add it (NULL for the rows it holds).
    const cols = this.db.prepare(`PRAGMA table_info(${SHADOW_STORE_TABLE})`).all() as { name: string }[];
    if (!cols.some((c) => c.name === 'box')) this.db.exec(`ALTER TABLE ${SHADOW_STORE_TABLE} ADD COLUMN box TEXT`);
    this.getStmt = this.db.prepare(`SELECT * FROM ${SHADOW_STORE_TABLE} WHERE match_id = ? AND attempt = ? AND map_ordinal = ? AND half = ?`);
    // One slot, one row: a superseding upload (a later flush of the same
    // partial file) replaces the row. Whether it may is the route's rule,
    // checked before put() is called; the store keeps what it is given.
    this.putStmt = this.db.prepare(`INSERT INTO ${SHADOW_STORE_TABLE}
        (match_id, attempt, map_ordinal, half, sha256, size, final, received_at, verdict, report_json, bytes, box)
      VALUES (@match_id, @attempt, @map_ordinal, @half, @sha256, @size, @final, @received_at, @verdict, @report_json, @bytes, @box)
      ON CONFLICT (match_id, attempt, map_ordinal, half) DO UPDATE SET
        sha256 = excluded.sha256, size = excluded.size, final = excluded.final, received_at = excluded.received_at,
        verdict = excluded.verdict, report_json = excluded.report_json, bytes = excluded.bytes, box = excluded.box`);
  }

  get(key: ShadowSlotKey): ShadowUpload | undefined {
    const r = this.getStmt.get(key.matchId, key.attempt, key.mapOrdinal, key.half) as Row | undefined;
    if (!r) return undefined;
    return {
      key: { matchId: r.match_id, attempt: r.attempt, mapOrdinal: r.map_ordinal, half: r.half as 1 | 2 },
      sha256: r.sha256,
      size: r.size,
      final: r.final as ShadowFinal,
      bytes: new Uint8Array(r.bytes),
      receivedAt: r.received_at,
      report: JSON.parse(r.report_json) as ShadowReport,
      box: r.box ?? null,
    };
  }

  put(u: ShadowUpload): void {
    if (u.bytes.byteLength !== u.size) throw new Error(`shadow slot ${slotId(u.key)}: size ${u.size} does not match ${u.bytes.byteLength} bytes`);
    const at = Date.parse(u.receivedAt);
    this.db.transaction(() => {
      this.write(u);
      this.prune(Number.isFinite(at) ? at : Date.now(), u.key);
    })();
  }

  /**
   * Applies the retention caps; returns how many rows went. In order:
   *  1. age: every row whose received_at is more than maxAgeDays before
   *     `nowMs` (default: the clock) is deleted;
   *  2. bytes: while the total `size` is over maxBytes, the oldest row goes
   *     (received_at, then match, attempt, map, half ascending, so ties are
   *     deterministic).
   * `keep` (put() passes the slot it just wrote) is never deleted by either
   * rule. Rows inside both caps are not touched. A cap of 0 is off.
   */
  prune(nowMs: number = Date.now(), keep?: ShadowSlotKey): PruneResult {
    const { maxAgeDays, maxBytes } = this.retention;
    const k = keep ?? { matchId: -1, attempt: -1, mapOrdinal: -1, half: -1 };
    const notKept = 'NOT (match_id = @km AND attempt = @ka AND map_ordinal = @ko AND half = @kh)';
    const kp = { km: k.matchId, ka: k.attempt, ko: k.mapOrdinal, kh: k.half };
    return this.db.transaction((): PruneResult => {
      let expired = 0;
      let evicted = 0;
      if (maxAgeDays > 0) {
        const cutoff = new Date(nowMs - maxAgeDays * DAY_MS).toISOString();
        expired = this.db.prepare(`DELETE FROM ${SHADOW_STORE_TABLE} WHERE received_at < @cutoff AND ${notKept}`).run({ cutoff, ...kp }).changes;
      }
      if (maxBytes > 0) {
        let total = (this.db.prepare(`SELECT COALESCE(SUM(size), 0) AS n FROM ${SHADOW_STORE_TABLE}`).get() as { n: number }).n;
        if (total > maxBytes) {
          const oldest = this.db.prepare(`SELECT match_id, attempt, map_ordinal, half, size FROM ${SHADOW_STORE_TABLE} WHERE ${notKept}
            ORDER BY received_at, match_id, attempt, map_ordinal, half`).all(kp) as Pick<Row, 'match_id' | 'attempt' | 'map_ordinal' | 'half' | 'size'>[];
          const del = this.db.prepare(`DELETE FROM ${SHADOW_STORE_TABLE} WHERE match_id = ? AND attempt = ? AND map_ordinal = ? AND half = ?`);
          for (const r of oldest) {
            if (total <= maxBytes) break;
            del.run(r.match_id, r.attempt, r.map_ordinal, r.half);
            total -= r.size;
            evicted++;
          }
        }
      }
      return { expired, evicted };
    })();
  }

  /** Total record bytes held (the sum of `size`, what maxBytes caps). */
  get totalBytes(): number {
    return (this.db.prepare(`SELECT COALESCE(SUM(size), 0) AS n FROM ${SHADOW_STORE_TABLE}`).get() as { n: number }).n;
  }

  private write(u: ShadowUpload): void {
    this.putStmt.run({
      match_id: u.key.matchId, attempt: u.key.attempt, map_ordinal: u.key.mapOrdinal, half: u.key.half,
      sha256: u.sha256, size: u.size, final: u.final, received_at: u.receivedAt,
      verdict: u.report.verdict, report_json: JSON.stringify(u.report),
      bytes: Buffer.from(u.bytes.buffer, u.bytes.byteOffset, u.bytes.byteLength),
      box: u.box ?? null,
    });
  }

  /** Slots held, without their bytes or reports (an operator listing). */
  list(matchId?: number): ShadowSlotSummary[] {
    const rows = this.db.prepare(`SELECT match_id, attempt, map_ordinal, half, sha256, size, final, received_at, verdict, box
      FROM ${SHADOW_STORE_TABLE} ${matchId === undefined ? '' : 'WHERE match_id = ?'}
      ORDER BY match_id, attempt, map_ordinal, half`).all(...(matchId === undefined ? [] : [matchId])) as (Row & { verdict: string })[];
    return rows.map((r) => ({
      key: { matchId: r.match_id, attempt: r.attempt, mapOrdinal: r.map_ordinal, half: r.half as 1 | 2 },
      sha256: r.sha256, size: r.size, final: r.final as ShadowFinal, receivedAt: r.received_at, verdict: r.verdict, box: r.box ?? null,
    }));
  }

  get size(): number {
    return (this.db.prepare(`SELECT COUNT(*) AS n FROM ${SHADOW_STORE_TABLE}`).get() as { n: number }).n;
  }

  close(): void { this.db.close(); }
}
