import { randomBytes } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import type { DB } from './db.js';
import { getPlayer, type PlayerRow } from './players.js';
import { inGoodStanding } from './standing.js';
import { del as r2Del, getStream as r2GetStream, head as r2Head, put as r2Put, type R2Config } from './r2.js';

/**
 * The clearance vault (/clearance): test files staff hand to chosen players,
 * behind the CEDA "classified document" page and a joke NDA each player signs
 * before the download unlocks. docs/vault.md is the admin how-to.
 *
 * Every file ("release") is a row in vault_files. Who may see it is decided
 * here, in canSee, and nowhere else: the list, the detail, the signing and the
 * download all ask the same function, and a file the viewer may not see is
 * answered exactly like one that does not exist.
 *
 * The bytes live in a VaultStore under a random key (vault/<32 hex>) that is
 * never sent to a browser: the download route streams the object through this
 * server after its checks. The R2 bucket has a public domain, so the key being
 * unguessable and undisclosed is what keeps the object off the open web.
 */

/** A codename: what /clearance/<code> carries. Lower case, so a code is one
 *  row whatever case a link was typed in. */
export const CODE_RE = /^[a-z0-9][a-z0-9_-]{1,39}$/;
/** The name the browser saves the file as. Letters, digits, dot, dash,
 *  underscore and space only: it goes into a Content-Disposition header, so
 *  no quotes, slashes, backslashes or control characters ever reach it. */
export const FILENAME_RE = /^[A-Za-z0-9_-][A-Za-z0-9._ -]{0,79}$/;
/** Store keys are made here and only here; this is what one looks like. */
export const KEY_RE = /^vault\/[0-9a-f]{32}$/;
export const NAME_MAX = 60;
export const TITLE_MAX = 120;
export const MEMO_MAX = 2000;
export const LINE_MAX = 120;
/** Default upload cap. Test packs are small; injectable for tests. */
export const VAULT_MAX_BYTES = 1024 * 1024 * 1024;

export interface VaultFileRow {
  id: number;
  code: string;
  filename: string;
  title: string;
  memo: string;
  store_key: string | null;
  bytes: number | null;
  sha256: string | null;
  scrim_when: string;
  scrim_where: string;
  expires_at: string | null;
  enabled: number;
  everyone: number;
  grant_mods: number;
  grant_casters: number;
  created_by: string;
  created_at: string;
  updated_at: string;
  uploaded_at: string | null;
}

export function newStoreKey(): string {
  return `vault/${randomBytes(16).toString('hex')}`;
}

export function getFileByCode(db: DB, code: string): VaultFileRow | undefined {
  return db.prepare('SELECT * FROM vault_files WHERE code = ?').get(code.toLowerCase()) as VaultFileRow | undefined;
}

export function getFileById(db: DB, id: number): VaultFileRow | undefined {
  return db.prepare('SELECT * FROM vault_files WHERE id = ?').get(id) as VaultFileRow | undefined;
}

export function listFiles(db: DB): VaultFileRow[] {
  return db.prepare('SELECT * FROM vault_files ORDER BY id DESC').all() as VaultFileRow[];
}

/** Whether a file is out for players at all: switched on, has its bytes, and
 *  not past its expiry. */
export function isLive(f: VaultFileRow, now = new Date()): boolean {
  if (f.enabled !== 1 || !f.store_key) return false;
  if (f.expires_at && Date.parse(f.expires_at) <= now.getTime()) return false;
  return true;
}

/** Whether this viewer is on the file's list: named, by role, or everyone.
 *  Admins are always on it (they run the vault). Says nothing about whether
 *  the file is live; canSee asks both. */
export function isCleared(db: DB, f: VaultFileRow, p: PlayerRow): boolean {
  if (p.is_admin === 1) return true;
  if (f.everyone === 1) return true;
  if (f.grant_mods === 1 && p.is_mod === 1) return true;
  if (f.grant_casters === 1 && p.is_caster === 1) return true;
  return !!db.prepare('SELECT 1 FROM vault_access WHERE file_id = ? AND steamid = ?').get(f.id, p.steamid);
}

/** The one question every player route asks. A viewer must be a player in
 *  good standing (the same predicate as requireActive), the file live, and
 *  the viewer cleared for it. */
export function canSee(db: DB, f: VaultFileRow | undefined, steamid: string | null, now = new Date()): f is VaultFileRow {
  if (!f || !steamid || !isLive(f, now)) return false;
  if (!inGoodStanding(db, steamid, now)) return false;
  const p = getPlayer(db, steamid);
  return !!p && isCleared(db, f, p);
}

export function visibleFiles(db: DB, steamid: string, now = new Date()): VaultFileRow[] {
  if (!inGoodStanding(db, steamid, now)) return [];
  const p = getPlayer(db, steamid);
  if (!p) return [];
  return listFiles(db).filter((f) => isLive(f, now) && isCleared(db, f, p));
}

export interface Signature { typed_name: string; signed_at: string }

export function signatureOf(db: DB, fileId: number, steamid: string): Signature | null {
  return (db.prepare('SELECT typed_name, signed_at FROM vault_signatures WHERE file_id = ? AND steamid = ?')
    .get(fileId, steamid) as Signature | undefined) ?? null;
}

/** First signature stands: signing again does not move the date. */
export function sign(db: DB, fileId: number, steamid: string, typedName: string, now = new Date()): Signature {
  db.prepare('INSERT OR IGNORE INTO vault_signatures (file_id, steamid, typed_name, signed_at) VALUES (?, ?, ?, ?)')
    .run(fileId, steamid, typedName, now.toISOString());
  return signatureOf(db, fileId, steamid)!;
}

export function lastDownloadOf(db: DB, fileId: number, steamid: string): string | null {
  const r = db.prepare('SELECT MAX(at) AS at FROM vault_downloads WHERE file_id = ? AND steamid = ?')
    .get(fileId, steamid) as { at: string | null };
  return r.at;
}

export function logDownload(db: DB, fileId: number, steamid: string, now = new Date()): void {
  db.prepare('INSERT INTO vault_downloads (file_id, steamid, at) VALUES (?, ?, ?)').run(fileId, steamid, now.toISOString());
}

/** What a cleared player is shown about one file. Never the store key. */
export function playerView(db: DB, f: VaultFileRow, steamid: string) {
  const s = signatureOf(db, f.id, steamid);
  const last = lastDownloadOf(db, f.id, steamid);
  return {
    code: f.code, filename: f.filename, title: f.title, memo: f.memo,
    bytes: f.bytes, sha256: f.sha256, when: f.scrim_when, where: f.scrim_where,
    expiresAt: f.expires_at,
    signed: s ? { name: s.typed_name, at: s.signed_at } : null,
    downloadedAt: last,
    uploadedAt: f.uploaded_at,
    revised: isRevisedSince(f, last),
  };
}

/** Whether a copy downloaded at `downloadedAt` is older than the file's
 *  current upload. Never downloaded is not revised: there is no old copy.
 *  The one rule for both the player's REVISED stamp and the admin's "has the
 *  current file". Both times are toISOString() output, so they compare as
 *  strings. */
export function isRevisedSince(f: Pick<VaultFileRow, 'uploaded_at'>, downloadedAt: string | null): boolean {
  return downloadedAt !== null && f.uploaded_at !== null && downloadedAt < f.uploaded_at;
}

export interface PersonStatus {
  steamid: string;
  name: string | null;
  /** How this person is cleared: named on the list, or through a switch. */
  via: 'named' | 'everyone' | 'mods' | 'casters' | 'admin' | 'not cleared';
  signedAt: string | null;
  typedName: string | null;
  downloadedAt: string | null;
  downloads: number;
  /** Has downloaded since the latest upload (isRevisedSince is false). */
  current: boolean;
}

/** The admin's picture of one file: everyone named on the list, plus anyone
 *  else who has signed or downloaded it (through a switch, or before being
 *  taken off the list), with where each stands. */
/** "x of y have the current file", for the admin list and the People panel:
 *  y is everyone named on the list, x those of them whose last download is
 *  from the current upload. People cleared by a switch are not counted (an
 *  "everyone" file has no fixed y); the People table still shows them. */
export function currentCount(db: DB, f: VaultFileRow): { have: number; of: number } {
  const named = peopleOf(db, f).filter((p) => p.via === 'named');
  return { have: named.filter((p) => p.current).length, of: named.length };
}

export function peopleOf(db: DB, f: VaultFileRow): PersonStatus[] {
  const rows = db.prepare(`
    SELECT ids.steamid, p.name, p.is_admin, p.is_mod, p.is_caster,
      (SELECT 1 FROM vault_access a WHERE a.file_id = @id AND a.steamid = ids.steamid) AS named,
      s.signed_at, s.typed_name,
      (SELECT MAX(at) FROM vault_downloads d WHERE d.file_id = @id AND d.steamid = ids.steamid) AS downloaded_at,
      (SELECT COUNT(*) FROM vault_downloads d WHERE d.file_id = @id AND d.steamid = ids.steamid) AS downloads
    FROM (
      SELECT steamid FROM vault_access WHERE file_id = @id
      UNION SELECT steamid FROM vault_signatures WHERE file_id = @id
      UNION SELECT steamid FROM vault_downloads WHERE file_id = @id
    ) ids
    LEFT JOIN players p ON p.steamid = ids.steamid
    LEFT JOIN vault_signatures s ON s.file_id = @id AND s.steamid = ids.steamid
    ORDER BY p.name COLLATE NOCASE
  `).all({ id: f.id }) as {
    steamid: string; name: string | null; is_admin: number | null; is_mod: number | null; is_caster: number | null;
    named: number | null; signed_at: string | null; typed_name: string | null; downloaded_at: string | null; downloads: number;
  }[];
  return rows.map((r) => ({
    steamid: r.steamid, name: r.name,
    via: r.named ? 'named'
      : f.everyone ? 'everyone'
        : f.grant_mods && r.is_mod ? 'mods'
          : f.grant_casters && r.is_caster ? 'casters'
            : r.is_admin ? 'admin' : 'not cleared',
    signedAt: r.signed_at, typedName: r.typed_name, downloadedAt: r.downloaded_at, downloads: r.downloads,
    current: r.downloaded_at !== null && !isRevisedSince(f, r.downloaded_at),
  }));
}

// ---------------------------------------------------------------------------
// Storage
// ---------------------------------------------------------------------------

export interface VaultStore {
  kind: 'r2' | 'disk';
  /** Store a finished local file under `key`, then confirm the stored size. */
  put(key: string, localPath: string, bytes: number): Promise<void>;
  /** The object as a stream, or null when it is not there. */
  get(key: string): Promise<{ stream: Readable; bytes: number } | null>;
  /** Remove it; a missing object is not an error. */
  remove(key: string): Promise<void>;
}

function assertKey(key: string): void {
  if (!KEY_RE.test(key)) throw new Error('bad vault key');
}

/** R2, when the site has it. Objects are stored with no public cache header
 *  and an attachment disposition; they are only ever read back by this server. */
export function r2VaultStore(cfg: R2Config): VaultStore {
  return {
    kind: 'r2',
    async put(key, localPath, bytes) {
      assertKey(key);
      await r2Put(cfg, key, localPath, { contentType: 'application/octet-stream', cacheControl: 'private, no-store' });
      const h = await r2Head(cfg, key);
      if (!h || h.bytes !== bytes) {
        await r2Del(cfg, key).catch(() => {});
        throw new Error('stored object size does not match the upload');
      }
    },
    async get(key) {
      assertKey(key);
      const r = await r2GetStream(cfg, key);
      return r ? { stream: Readable.fromWeb(r.body as never), bytes: r.bytes } : null;
    },
    async remove(key) {
      assertKey(key);
      await r2Del(cfg, key);
    },
  };
}

/** A folder beside the database, for a dev box or a site without R2. The
 *  file name is the hex half of the key, which KEY_RE has already pinned to
 *  32 hex characters, so nothing from a request can reach the path. */
export function diskVaultStore(dir: string): VaultStore {
  const pathOf = (key: string) => { assertKey(key); return join(dir, key.slice('vault/'.length)); };
  return {
    kind: 'disk',
    async put(key, localPath, bytes) {
      await mkdir(dir, { recursive: true });
      await rename(localPath, pathOf(key));
      const s = await stat(pathOf(key));
      if (s.size !== bytes) { await rm(pathOf(key), { force: true }); throw new Error('stored file size does not match the upload'); }
    },
    async get(key) {
      const p = pathOf(key);
      try {
        const s = await stat(p);
        return { stream: createReadStream(p), bytes: s.size };
      } catch { return null; }
    },
    async remove(key) {
      await rm(pathOf(key), { force: true });
    },
  };
}
