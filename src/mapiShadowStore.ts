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
  PRIMARY KEY (match_id, attempt, map_ordinal, half)
);
`;

interface Row {
  match_id: number; attempt: number; map_ordinal: number; half: number;
  sha256: string; size: number; final: string; received_at: string; report_json: string; bytes: Buffer;
}

export interface ShadowSlotSummary {
  key: ShadowSlotKey; sha256: string; size: number; final: ShadowFinal; receivedAt: string; verdict: string;
}

export class SqliteShadowStore implements ShadowStore {
  private readonly db: Database.Database;
  private readonly getStmt: Database.Statement;
  private readonly putStmt: Database.Statement;

  /** `path` is the store's own file, or ':memory:' for a throwaway store. */
  constructor(readonly path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new Database(path);
    this.db.pragma('journal_mode = WAL');
    this.db.exec(SCHEMA);
    this.getStmt = this.db.prepare(`SELECT * FROM ${SHADOW_STORE_TABLE} WHERE match_id = ? AND attempt = ? AND map_ordinal = ? AND half = ?`);
    // One slot, one row: a superseding upload (a later flush of the same
    // partial file) replaces the row. Whether it may is the route's rule,
    // checked before put() is called; the store keeps what it is given.
    this.putStmt = this.db.prepare(`INSERT INTO ${SHADOW_STORE_TABLE}
        (match_id, attempt, map_ordinal, half, sha256, size, final, received_at, verdict, report_json, bytes)
      VALUES (@match_id, @attempt, @map_ordinal, @half, @sha256, @size, @final, @received_at, @verdict, @report_json, @bytes)
      ON CONFLICT (match_id, attempt, map_ordinal, half) DO UPDATE SET
        sha256 = excluded.sha256, size = excluded.size, final = excluded.final, received_at = excluded.received_at,
        verdict = excluded.verdict, report_json = excluded.report_json, bytes = excluded.bytes`);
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
    };
  }

  put(u: ShadowUpload): void {
    if (u.bytes.byteLength !== u.size) throw new Error(`shadow slot ${slotId(u.key)}: size ${u.size} does not match ${u.bytes.byteLength} bytes`);
    this.putStmt.run({
      match_id: u.key.matchId, attempt: u.key.attempt, map_ordinal: u.key.mapOrdinal, half: u.key.half,
      sha256: u.sha256, size: u.size, final: u.final, received_at: u.receivedAt,
      verdict: u.report.verdict, report_json: JSON.stringify(u.report),
      bytes: Buffer.from(u.bytes.buffer, u.bytes.byteOffset, u.bytes.byteLength),
    });
  }

  /** Slots held, without their bytes or reports (an operator listing). */
  list(matchId?: number): ShadowSlotSummary[] {
    const rows = this.db.prepare(`SELECT match_id, attempt, map_ordinal, half, sha256, size, final, received_at, verdict
      FROM ${SHADOW_STORE_TABLE} ${matchId === undefined ? '' : 'WHERE match_id = ?'}
      ORDER BY match_id, attempt, map_ordinal, half`).all(...(matchId === undefined ? [] : [matchId])) as (Row & { verdict: string })[];
    return rows.map((r) => ({
      key: { matchId: r.match_id, attempt: r.attempt, mapOrdinal: r.map_ordinal, half: r.half as 1 | 2 },
      sha256: r.sha256, size: r.size, final: r.final as ShadowFinal, receivedAt: r.received_at, verdict: r.verdict,
    }));
  }

  get size(): number {
    return (this.db.prepare(`SELECT COUNT(*) AS n FROM ${SHADOW_STORE_TABLE}`).get() as { n: number }).n;
  }

  close(): void { this.db.close(); }
}
