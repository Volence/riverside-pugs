import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import multipart from '@fastify/multipart';
import type { DB } from '../db.js';
import { getSession } from '../session.js';
import { inGoodStanding } from '../standing.js';
import { makeRequireAdmin } from './guards.js';
import { logAdmin } from '../admin/audit.js';
import {
  CODE_RE, FILENAME_RE, LINE_MAX, MEMO_MAX, NAME_MAX, TITLE_MAX, VAULT_MAX_BYTES,
  canSee, currentCount, getFileByCode, getFileById, isLive, listFiles, logDownload, newStoreKey, peopleOf,
  playerView, sign, signatureOf, visibleFiles, type VaultFileRow, type VaultStore,
} from '../vault.js';

export interface VaultRouteOpts {
  db: DB;
  store: VaultStore;
  /** Upload scratch space. Same filesystem as a disk store's folder. */
  workDir: string;
  maxUploadBytes?: number;
  now?: () => Date;
}

/** Answers for a file the viewer may not see, and for one that does not
 *  exist: the same status and the same body, so a guessed code tells the
 *  guesser nothing. */
const NOT_FOUND = { error: 'not found' };

/** Per-player sliding window kept in memory. */
function limiter(max: number, windowMs: number) {
  const hits = new Map<string, number[]>();
  return (who: string, now = Date.now()): boolean => {
    const recent = (hits.get(who) ?? []).filter((t) => t > now - windowMs);
    if (recent.length >= max) { hits.set(who, recent); return false; }
    recent.push(now);
    hits.set(who, recent);
    if (hits.size > 2000) for (const [k, v] of hits) if (v.every((t) => t <= now - windowMs)) hits.delete(k);
    return true;
  };
}

const str = (v: unknown, max: number): string | null =>
  typeof v === 'string' && v.trim().length <= max ? v.trim() : null;

/** The editable fields of a file, validated. A field left out keeps its
 *  value on an edit; on a create it takes the default. */
function parseFields(body: Record<string, unknown>, creating: boolean): { ok: Partial<VaultFileRow> } | { error: string } {
  const out: Partial<VaultFileRow> = {};
  if (creating || body.code !== undefined) {
    const code = typeof body.code === 'string' ? body.code.trim().toLowerCase() : '';
    if (!CODE_RE.test(code)) return { error: 'code: 2 to 40 letters, digits, - or _, starting with a letter or digit' };
    out.code = code;
  }
  if (creating || body.filename !== undefined) {
    const fn = typeof body.filename === 'string' ? body.filename.trim() : '';
    if (!FILENAME_RE.test(fn) || fn.includes('..')) return { error: 'file name: letters, digits, dot, dash, underscore or space, up to 80' };
    out.filename = fn;
  }
  const text: [keyof VaultFileRow, string, number][] = [
    ['title', 'title', TITLE_MAX], ['memo', 'memo', MEMO_MAX], ['scrim_when', 'when', LINE_MAX], ['scrim_where', 'where', LINE_MAX],
  ];
  for (const [col, key, max] of text) {
    if (body[key] === undefined) continue;
    const v = str(body[key], max);
    if (v === null) return { error: `${key}: text up to ${max} characters` };
    (out as Record<string, unknown>)[col] = v;
  }
  if (body.expiresAt !== undefined) {
    if (body.expiresAt === null || body.expiresAt === '') out.expires_at = null;
    else if (typeof body.expiresAt === 'string' && !Number.isNaN(Date.parse(body.expiresAt))) out.expires_at = new Date(body.expiresAt).toISOString();
    else return { error: 'expiresAt: a date and time, or empty' };
  }
  const flags: [keyof VaultFileRow, string][] = [['enabled', 'enabled'], ['everyone', 'everyone'], ['grant_mods', 'grantMods'], ['grant_casters', 'grantCasters']];
  for (const [col, key] of flags) {
    if (body[key] === undefined) continue;
    if (typeof body[key] !== 'boolean') return { error: `${key}: true or false` };
    (out as Record<string, unknown>)[col] = body[key] ? 1 : 0;
  }
  return { ok: out };
}

function adminRow(f: VaultFileRow, db: DB, now: Date) {
  const count = (sql: string) => (db.prepare(sql).get(f.id) as { n: number }).n;
  return {
    id: f.id, code: f.code, filename: f.filename, title: f.title, memo: f.memo,
    bytes: f.bytes, sha256: f.sha256, uploaded: !!f.store_key, uploadedAt: f.uploaded_at,
    when: f.scrim_when, where: f.scrim_where, expiresAt: f.expires_at,
    enabled: f.enabled === 1, live: isLive(f, now), everyone: f.everyone === 1,
    grantMods: f.grant_mods === 1, grantCasters: f.grant_casters === 1,
    createdBy: f.created_by, createdAt: f.created_at, updatedAt: f.updated_at,
    named: count('SELECT COUNT(*) AS n FROM vault_access WHERE file_id = ?'),
    signed: count('SELECT COUNT(*) AS n FROM vault_signatures WHERE file_id = ?'),
    downloaded: count('SELECT COUNT(DISTINCT steamid) AS n FROM vault_downloads WHERE file_id = ?'),
    haveCurrent: currentCount(db, f),
  };
}

export async function vaultRoutes(app: FastifyInstance, opts: VaultRouteOpts): Promise<void> {
  const { db, store, workDir } = opts;
  const now = opts.now ?? (() => new Date());
  const maxUploadBytes = opts.maxUploadBytes ?? VAULT_MAX_BYTES;
  const requireAdmin = makeRequireAdmin(db);
  const signLimit = limiter(10, 60_000);
  const downloadLimit = limiter(30, 10 * 60_000);

  await app.register(multipart, { throwFileSizeLimit: false, limits: { fileSize: maxUploadBytes, files: 1 } });

  // Nothing the vault answers may be kept by a shared cache, and none of it
  // belongs in a search index.
  app.addHook('onSend', async (req, reply, payload) => {
    if (req.url.startsWith('/api/vault') || req.url.startsWith('/api/admin/vault')) {
      reply.header('Cache-Control', 'private, no-store');
      reply.header('X-Robots-Tag', 'noindex, nofollow');
    }
    return payload;
  });

  /** The signed-in player in good standing, or the 401 sent and null. A
   *  player who is not in good standing is told the same as one not signed
   *  in: the vault has nothing for either. */
  const viewer = (req: FastifyRequest, reply: FastifyReply): string | null => {
    const steamid = getSession(req, db);
    if (!steamid || !inGoodStanding(db, steamid, now())) {
      reply.code(401).send({ error: 'credentials required' });
      return null;
    }
    return steamid;
  };
  const codeOf = (req: FastifyRequest) => String((req.params as { code: string }).code ?? '').toLowerCase();

  // ---- players ------------------------------------------------------------

  app.get('/api/vault', async (req, reply) => {
    const me = viewer(req, reply);
    if (!me) return reply;
    return { files: visibleFiles(db, me, now()).map((f) => playerView(db, f, me)) };
  });

  app.get('/api/vault/:code', async (req, reply) => {
    const me = viewer(req, reply);
    if (!me) return reply;
    const code = codeOf(req);
    const f = CODE_RE.test(code) ? getFileByCode(db, code) : undefined;
    if (!canSee(db, f, me, now())) return reply.code(404).send(NOT_FOUND);
    return { file: playerView(db, f, me) };
  });

  app.post('/api/vault/:code/sign', async (req, reply) => {
    const me = viewer(req, reply);
    if (!me) return reply;
    const code = codeOf(req);
    const f = CODE_RE.test(code) ? getFileByCode(db, code) : undefined;
    if (!canSee(db, f, me, now())) return reply.code(404).send(NOT_FOUND);
    if (!signLimit(me)) return reply.code(429).send({ error: 'Too many attempts. Wait a minute.' });
    const body = (req.body ?? {}) as { name?: unknown; agree?: unknown };
    const name = typeof body.name === 'string' ? body.name.trim().replace(/\s+/g, ' ') : '';
    if (!name || name.length > NAME_MAX || /[\u0000-\u001f\u007f]/.test(name)) {
      return reply.code(400).send({ error: `Type your name (up to ${NAME_MAX} characters).` });
    }
    if (!Array.isArray(body.agree) || body.agree.length !== 3 || !body.agree.every((a) => a === true)) {
      return reply.code(400).send({ error: 'Every box must be ticked.' });
    }
    sign(db, f.id, me, name, now());
    return { file: playerView(db, f, me) };
  });

  app.get('/api/vault/:code/download', async (req, reply) => {
    const me = viewer(req, reply);
    if (!me) return reply;
    const code = codeOf(req);
    const f = CODE_RE.test(code) ? getFileByCode(db, code) : undefined;
    if (!canSee(db, f, me, now())) return reply.code(404).send(NOT_FOUND);
    if (!signatureOf(db, f.id, me)) return reply.code(403).send({ error: 'Sign Form CEDA-7 first.' });
    if (!downloadLimit(me)) return reply.code(429).send({ error: 'Too many downloads. Wait a few minutes.' });
    const obj = await store.get(f.store_key!).catch((err) => {
      req.log.error({ err, id: f.id }, 'vault object could not be read');
      return null;
    });
    if (!obj) return reply.code(404).send(NOT_FOUND);
    // Fastify answers HEAD on a GET route; a HEAD probe is not a download.
    if (req.method !== 'HEAD') logDownload(db, f.id, me, now());
    return reply
      .header('Content-Type', 'application/octet-stream')
      .header('Content-Disposition', `attachment; filename="${f.filename}"`)
      .header('Content-Length', String(obj.bytes))
      .header('X-Content-Type-Options', 'nosniff')
      .send(obj.stream);
  });

  // ---- admin --------------------------------------------------------------

  const fileOf = (req: FastifyRequest): VaultFileRow | undefined => {
    const raw = (req.params as { id: string }).id;
    return /^\d{1,9}$/.test(raw) ? getFileById(db, Number(raw)) : undefined;
  };

  app.get('/api/admin/vault', async (req, reply) => {
    if (!requireAdmin(req, reply)) return reply;
    const t = now();
    return { files: listFiles(db).map((f) => adminRow(f, db, t)), storage: store.kind, maxUploadBytes };
  });

  app.get('/api/admin/vault/:id', async (req, reply) => {
    if (!requireAdmin(req, reply)) return reply;
    const f = fileOf(req);
    if (!f) return reply.code(404).send(NOT_FOUND);
    return { file: adminRow(f, db, now()), people: peopleOf(db, f) };
  });

  app.post('/api/admin/vault', async (req, reply) => {
    const adminId = requireAdmin(req, reply);
    if (!adminId) return reply;
    const parsed = parseFields((req.body ?? {}) as Record<string, unknown>, true);
    if ('error' in parsed) return reply.code(400).send({ error: parsed.error });
    const v = parsed.ok;
    if (getFileByCode(db, v.code!)) return reply.code(409).send({ error: 'that code is taken' });
    const at = now().toISOString();
    const id = Number(db.prepare(`
      INSERT INTO vault_files (code, filename, title, memo, scrim_when, scrim_where, expires_at, enabled, everyone,
        grant_mods, grant_casters, created_by, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(v.code, v.filename, v.title ?? '', v.memo ?? '', v.scrim_when ?? '', v.scrim_where ?? '', v.expires_at ?? null,
      v.enabled ?? 0, v.everyone ?? 0, v.grant_mods ?? 0, v.grant_casters ?? 0, adminId, at, at).lastInsertRowid);
    // quiet: the audit row only. The admin feed goes to Discord, and a test
    // file's name or code has no business in a channel.
    logAdmin(db, adminId, 'vault_create', id, {}, { quiet: true });
    const f = getFileById(db, id)!;
    return { file: adminRow(f, db, now()), people: peopleOf(db, f) };
  });

  app.post('/api/admin/vault/:id', async (req, reply) => {
    const adminId = requireAdmin(req, reply);
    if (!adminId) return reply;
    const f = fileOf(req);
    if (!f) return reply.code(404).send(NOT_FOUND);
    const parsed = parseFields((req.body ?? {}) as Record<string, unknown>, false);
    if ('error' in parsed) return reply.code(400).send({ error: parsed.error });
    const v = parsed.ok;
    if (v.code && v.code !== f.code && getFileByCode(db, v.code)) return reply.code(409).send({ error: 'that code is taken' });
    const cols = Object.keys(v);
    if (cols.length > 0) {
      // Column names come from parseFields' fixed lists, never from the body.
      db.prepare(`UPDATE vault_files SET ${cols.map((c) => `${c} = @${c}`).join(', ')}, updated_at = @updated_at WHERE id = @id`)
        .run({ ...v, updated_at: now().toISOString(), id: f.id });
      logAdmin(db, adminId, 'vault_edit', f.id, { fields: cols }, { quiet: true });
    }
    const after = getFileById(db, f.id)!;
    return { file: adminRow(after, db, now()), people: peopleOf(db, after) };
  });

  app.post('/api/admin/vault/:id/access', async (req, reply) => {
    const adminId = requireAdmin(req, reply);
    if (!adminId) return reply;
    const f = fileOf(req);
    if (!f) return reply.code(404).send(NOT_FOUND);
    const body = (req.body ?? {}) as { add?: unknown; remove?: unknown };
    const ids = (v: unknown): string[] | null =>
      v === undefined ? [] : Array.isArray(v) && v.length <= 200 && v.every((s) => typeof s === 'string' && /^\d{17}$/.test(s)) ? v as string[] : null;
    const add = ids(body.add);
    const remove = ids(body.remove);
    if (!add || !remove) return reply.code(400).send({ error: 'add and remove: lists of SteamIDs' });
    const known = db.prepare('SELECT 1 FROM players WHERE steamid = ?');
    const unknown = add.filter((s) => !known.get(s));
    if (unknown.length) return reply.code(400).send({ error: `not a player on the site: ${unknown.join(', ')}` });
    const at = now().toISOString();
    db.transaction(() => {
      const ins = db.prepare('INSERT OR IGNORE INTO vault_access (file_id, steamid, added_by, added_at) VALUES (?, ?, ?, ?)');
      for (const s of add) ins.run(f.id, s, adminId, at);
      const delStmt = db.prepare('DELETE FROM vault_access WHERE file_id = ? AND steamid = ?');
      for (const s of remove) delStmt.run(f.id, s);
    })();
    logAdmin(db, adminId, 'vault_access', f.id, { added: add.length, removed: remove.length }, { quiet: true });
    return { file: adminRow(getFileById(db, f.id)!, db, now()), people: peopleOf(db, f) };
  });

  app.post('/api/admin/vault/:id/file', async (req, reply) => {
    const adminId = requireAdmin(req, reply);
    if (!adminId) return reply;
    const f = fileOf(req);
    if (!f) return reply.code(404).send(NOT_FOUND);
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > maxUploadBytes + 64 * 1024) {
      return reply.code(413).send({ error: 'file exceeded the upload size limit' });
    }
    const part = await req.file();
    if (!part) return reply.code(400).send({ error: 'no file' });
    await mkdir(workDir, { recursive: true });
    const tmp = join(workDir, `.upload-${randomUUID()}.part`);
    try {
      const hash = createHash('sha256');
      let size = 0;
      const meter = new Transform({
        transform(chunk: Buffer, _enc, cb) { hash.update(chunk); size += chunk.length; cb(null, chunk); },
      });
      await pipeline(part.file, meter, createWriteStream(tmp));
      if (part.file.truncated) return reply.code(413).send({ error: 'file exceeded the upload size limit' });
      if (size === 0) return reply.code(400).send({ error: 'that file is empty' });
      const sha256 = hash.digest('hex');
      // A fresh random key per upload: a replaced file never shares a key
      // with the one before it, and nothing about the key comes from the
      // request (the uploaded file's own name is ignored entirely).
      const key = newStoreKey();
      await store.put(key, tmp, size);
      const at = now().toISOString();
      db.prepare('UPDATE vault_files SET store_key = ?, bytes = ?, sha256 = ?, uploaded_at = ?, updated_at = ? WHERE id = ?')
        .run(key, size, sha256, at, at, f.id);
      if (f.store_key) {
        await store.remove(f.store_key).catch((err) => req.log.error({ err, id: f.id }, 'old vault object was not removed'));
      }
      logAdmin(db, adminId, 'vault_upload', f.id, { bytes: size }, { quiet: true });
      const after = getFileById(db, f.id)!;
      return { file: adminRow(after, db, now()), people: peopleOf(db, after) };
    } finally {
      await rm(tmp, { force: true });
    }
  });

  app.post('/api/admin/vault/:id/delete', async (req, reply) => {
    const adminId = requireAdmin(req, reply);
    if (!adminId) return reply;
    const f = fileOf(req);
    if (!f) return reply.code(404).send(NOT_FOUND);
    // The row goes first, so access ends with this statement whatever the
    // store does next; its list, signatures and downloads go with it.
    db.prepare('DELETE FROM vault_files WHERE id = ?').run(f.id);
    let objectRemoved = true;
    if (f.store_key) {
      await store.remove(f.store_key).catch((err) => {
        objectRemoved = false;
        req.log.error({ err, id: f.id }, 'vault object was not removed; nothing points at it any more');
      });
    }
    logAdmin(db, adminId, 'vault_delete', f.id, { objectRemoved }, { quiet: true });
    return { ok: true, objectRemoved };
  });
}
