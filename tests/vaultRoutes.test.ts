import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { createHash } from 'node:crypto';
import { openDb, type DB } from '../src/db.js';
import { loadConfig } from '../src/config.js';
import { buildServer } from '../src/server.js';
import { KEY_RE, type VaultStore } from '../src/vault.js';
import { authedCookie, stubOrchestrator } from './helpers.js';

const ADMIN = '76561199000000920';
const MOD = '76561199000000921';
const CLEARED = '76561199000000922';
const OTHER = '76561199000000923';
const CASTER = '76561199000000924';
const BANNED = '76561199000000925';

/** The store, in memory, with every key it was asked about. */
function memoryStore() {
  const objects = new Map<string, Buffer>();
  const store: VaultStore & { objects: Map<string, Buffer> } = {
    kind: 'disk',
    objects,
    async put(key, localPath, bytes) {
      if (!KEY_RE.test(key)) throw new Error('bad key');
      const b = readFileSync(localPath);
      if (b.length !== bytes) throw new Error('size');
      objects.set(key, b);
    },
    async get(key) {
      const b = objects.get(key);
      return b ? { stream: Readable.from(b), bytes: b.length } : null;
    },
    async remove(key) { objects.delete(key); },
  };
  return store;
}

let db: DB;
let app: FastifyInstance;
let store: ReturnType<typeof memoryStore>;
let cookies: Record<string, Record<string, string>>;

beforeEach(async () => {
  db = openDb(':memory:');
  store = memoryStore();
  const dir = mkdtempSync(join(tmpdir(), 'vault-'));
  app = await buildServer({
    config: { ...loadConfig({}), publicUrl: 'https://pug.test', communityDir: join(dir, 'c'), vaultDir: join(dir, 'v') },
    db,
    orchestrator: stubOrchestrator(),
    serverCleaner: async () => {},
    serverExec: async () => {},
    vaultStore: store,
    vaultMaxUploadBytes: 4096,
  });
  cookies = {};
  for (const s of [ADMIN, MOD, CLEARED, OTHER, CASTER, BANNED]) cookies[s] = authedCookie(app, db, s);
  db.prepare('UPDATE players SET is_admin = 1 WHERE steamid = ?').run(ADMIN);
  db.prepare('UPDATE players SET is_mod = 1 WHERE steamid = ?').run(MOD);
  db.prepare('UPDATE players SET is_caster = 1 WHERE steamid = ?').run(CASTER);
});

afterEach(async () => { await app.close(); });

const call = (method: 'GET' | 'POST', url: string, as?: string, payload?: object) =>
  app.inject({ method, url, cookies: as ? cookies[as] : undefined, payload });

function multipart(content: Buffer, filename = 'whatever.vpk') {
  const boundary = '----vaulttest';
  const body = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: application/octet-stream\r\n\r\n`),
    content,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  return { payload: body, headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } };
}

const PACK = Buffer.from('VPK test bytes '.repeat(20));

/** A live file named for CLEARED only, uploaded and switched on. */
async function liveFile(extra: object = {}) {
  const created = await call('POST', '/api/admin/vault', ADMIN, {
    code: '0xABC123', filename: 'test_pack.vpk', title: 'Field material', memo: 'Handle with care.', ...extra,
  });
  expect(created.statusCode).toBe(200);
  const id = created.json().file.id as number;
  const up = await app.inject({ method: 'POST', url: `/api/admin/vault/${id}/file`, cookies: cookies[ADMIN], ...multipart(PACK) });
  expect(up.statusCode).toBe(200);
  expect((await call('POST', `/api/admin/vault/${id}/access`, ADMIN, { add: [CLEARED] })).statusCode).toBe(200);
  expect((await call('POST', `/api/admin/vault/${id}`, ADMIN, { enabled: true })).statusCode).toBe(200);
  return id;
}

const signAs = (who: string, code = '0xabc123', payload: object = { name: 'Zoey', agree: [true, true, true] }) =>
  call('POST', `/api/vault/${code}/sign`, who, payload);

describe('vault: players', () => {
  it('logged out: 401 on the list, a detail, signing and the download, with nothing about the file', async () => {
    await liveFile();
    for (const [m, u] of [['GET', '/api/vault'], ['GET', '/api/vault/0xabc123'], ['POST', '/api/vault/0xabc123/sign'], ['GET', '/api/vault/0xabc123/download']] as const) {
      const res = await call(m, u);
      expect(res.statusCode, u).toBe(401);
      expect(res.body).not.toContain('test_pack');
      expect(res.headers['cache-control']).toBe('private, no-store');
    }
  });

  it('logged in, not cleared: an empty list, and the same 404 as a code that does not exist', async () => {
    await liveFile();
    const list = await call('GET', '/api/vault', OTHER);
    expect(list.statusCode).toBe(200);
    expect(list.json()).toEqual({ files: [] });
    const denied = await call('GET', '/api/vault/0xabc123', OTHER);
    const missing = await call('GET', '/api/vault/0xnope00', OTHER);
    expect(denied.statusCode).toBe(404);
    expect(denied.body).toBe(missing.body);
    expect(missing.statusCode).toBe(404);
    expect((await signAs(OTHER)).statusCode).toBe(404);
    expect((await call('GET', '/api/vault/0xabc123/download', OTHER)).statusCode).toBe(404);
    expect(db.prepare('SELECT COUNT(*) AS n FROM vault_signatures').get()).toEqual({ n: 0 });
  });

  it('cleared, not signed: listed with its text, never the store key, and the download is refused', async () => {
    await liveFile();
    const list = await call('GET', '/api/vault', CLEARED);
    expect(list.json().files).toHaveLength(1);
    const f = list.json().files[0];
    expect(f).toMatchObject({ code: '0xabc123', filename: 'test_pack.vpk', title: 'Field material', signed: null, bytes: PACK.length });
    expect(list.body).not.toMatch(/vault\/[0-9a-f]{32}/);
    expect(list.body).not.toContain('store');
    expect((await call('GET', '/api/vault/0xABC123', CLEARED)).statusCode).toBe(200);
    expect((await call('GET', '/api/vault/0xabc123/download', CLEARED)).statusCode).toBe(403);
  });

  it('signing needs every box and a name, and the first signature stands', async () => {
    await liveFile();
    expect((await signAs(CLEARED, '0xabc123', { name: 'Zoey', agree: [true, true, false] })).statusCode).toBe(400);
    expect((await signAs(CLEARED, '0xabc123', { name: 'Zoey', agree: [true, true] })).statusCode).toBe(400);
    expect((await signAs(CLEARED, '0xabc123', { name: '   ', agree: [true, true, true] })).statusCode).toBe(400);
    expect((await signAs(CLEARED, '0xabc123', { name: 'x'.repeat(61), agree: [true, true, true] })).statusCode).toBe(400);
    const ok = await signAs(CLEARED);
    expect(ok.statusCode).toBe(200);
    expect(ok.json().file.signed.name).toBe('Zoey');
    await signAs(CLEARED, '0xabc123', { name: 'Someone else', agree: [true, true, true] });
    expect((await call('GET', '/api/vault/0xabc123', CLEARED)).json().file.signed.name).toBe('Zoey');
  });

  it('cleared and signed: the bytes stream with attachment, no-store headers, and the download is logged', async () => {
    await liveFile();
    await signAs(CLEARED);
    const res = await call('GET', '/api/vault/0xabc123/download', CLEARED);
    expect(res.statusCode).toBe(200);
    expect(res.rawPayload.equals(PACK)).toBe(true);
    expect(res.headers['content-disposition']).toBe('attachment; filename="test_pack.vpk"');
    expect(res.headers['content-type']).toBe('application/octet-stream');
    expect(res.headers['cache-control']).toBe('private, no-store');
    expect(res.headers['x-robots-tag']).toBe('noindex, nofollow');
    expect(db.prepare('SELECT steamid FROM vault_downloads').all()).toEqual([{ steamid: CLEARED }]);
    expect((await call('GET', '/api/vault/0xabc123', CLEARED)).json().file.downloadedAt).toBeTruthy();
  });

  it('disabled: gone for the cleared player, signed or not, the same 404 as nothing', async () => {
    const id = await liveFile();
    await signAs(CLEARED);
    await call('POST', `/api/admin/vault/${id}`, ADMIN, { enabled: false });
    expect((await call('GET', '/api/vault', CLEARED)).json().files).toEqual([]);
    expect((await call('GET', '/api/vault/0xabc123', CLEARED)).statusCode).toBe(404);
    expect((await call('GET', '/api/vault/0xabc123/download', CLEARED)).statusCode).toBe(404);
  });

  it('expired: gone, even for an admin', async () => {
    await liveFile({ expiresAt: '2001-01-01T00:00:00Z' });
    expect((await call('GET', '/api/vault', CLEARED)).json().files).toEqual([]);
    expect((await call('GET', '/api/vault', ADMIN)).json().files).toEqual([]);
    expect((await call('GET', '/api/vault/0xabc123/download', CLEARED)).statusCode).toBe(404);
  });

  it('not uploaded yet: not listed even when switched on', async () => {
    const created = await call('POST', '/api/admin/vault', ADMIN, { code: 'empty1', filename: 'a.vpk', everyone: true, enabled: true });
    expect(created.statusCode).toBe(200);
    expect((await call('GET', '/api/vault', OTHER)).json().files).toEqual([]);
  });

  it('by default only admins are cleared; the role switches and "everyone" widen it', async () => {
    const created = await call('POST', '/api/admin/vault', ADMIN, { code: 'roles1', filename: 'r.vpk' });
    const id = created.json().file.id;
    await app.inject({ method: 'POST', url: `/api/admin/vault/${id}/file`, cookies: cookies[ADMIN], ...multipart(PACK) });
    await call('POST', `/api/admin/vault/${id}`, ADMIN, { enabled: true });
    const sees = async (who: string) => (await call('GET', '/api/vault', who)).json().files.length === 1;
    expect([await sees(ADMIN), await sees(MOD), await sees(CASTER), await sees(OTHER)]).toEqual([true, false, false, false]);
    await call('POST', `/api/admin/vault/${id}`, ADMIN, { grantMods: true });
    expect([await sees(MOD), await sees(CASTER)]).toEqual([true, false]);
    await call('POST', `/api/admin/vault/${id}`, ADMIN, { grantCasters: true });
    expect(await sees(CASTER)).toBe(true);
    expect(await sees(OTHER)).toBe(false);
    await call('POST', `/api/admin/vault/${id}`, ADMIN, { everyone: true });
    expect(await sees(OTHER)).toBe(true);
  });

  it('a banned player is treated as signed out, even when named on the list', async () => {
    const id = await liveFile();
    await call('POST', `/api/admin/vault/${id}/access`, ADMIN, { add: [BANNED] });
    db.prepare("UPDATE players SET status = 'banned' WHERE steamid = ?").run(BANNED);
    expect((await call('GET', '/api/vault', BANNED)).statusCode).toBe(401);
  });

  it('taking a player off the list ends their access, signature or not', async () => {
    const id = await liveFile();
    await signAs(CLEARED);
    await call('POST', `/api/admin/vault/${id}/access`, ADMIN, { remove: [CLEARED] });
    expect((await call('GET', '/api/vault/0xabc123/download', CLEARED)).statusCode).toBe(404);
  });

  it('rate limits signing per player', async () => {
    await liveFile();
    let last = 0;
    for (let i = 0; i < 11; i++) last = (await signAs(CLEARED, '0xabc123', { name: 'Z', agree: [] })).statusCode;
    expect(last).toBe(429);
  });
});

describe('vault: admin', () => {
  it('every admin route refuses a non-admin (moderator, player) and a signed-out caller', async () => {
    const id = await liveFile();
    const routes: [('GET' | 'POST'), string, object?][] = [
      ['GET', '/api/admin/vault'], ['GET', `/api/admin/vault/${id}`],
      ['POST', '/api/admin/vault', { code: 'zz', filename: 'z.vpk' }], ['POST', `/api/admin/vault/${id}`, { enabled: false }],
      ['POST', `/api/admin/vault/${id}/access`, { add: [OTHER] }], ['POST', `/api/admin/vault/${id}/delete`],
    ];
    for (const [m, u, body] of routes) {
      expect((await call(m, u, undefined, body)).statusCode, `${m} ${u} anon`).toBe(401);
      expect((await call(m, u, MOD, body)).statusCode, `${m} ${u} mod`).toBe(403);
      expect((await call(m, u, CLEARED, body)).statusCode, `${m} ${u} player`).toBe(403);
    }
    const up = await app.inject({ method: 'POST', url: `/api/admin/vault/${id}/file`, cookies: cookies[MOD], ...multipart(PACK) });
    expect(up.statusCode).toBe(403);
    // Nothing changed.
    expect((await call('GET', '/api/vault', CLEARED)).json().files).toHaveLength(1);
  });

  it('upload: hashes server side, ignores the uploaded name, random key, caps the size, replaces the old object', async () => {
    const id = await liveFile();
    const first = [...store.objects.keys()];
    expect(first).toHaveLength(1);
    expect(first[0]).toMatch(KEY_RE);
    const detail = (await call('GET', `/api/admin/vault/${id}`, ADMIN)).json();
    expect(detail.file.sha256).toBe(createHash('sha256').update(PACK).digest('hex'));
    expect(detail.file.bytes).toBe(PACK.length);
    expect(JSON.stringify(detail)).not.toMatch(/vault\/[0-9a-f]{32}/);

    const evil = await app.inject({ method: 'POST', url: `/api/admin/vault/${id}/file`, cookies: cookies[ADMIN], ...multipart(Buffer.from('v2'), '../../etc/passwd') });
    expect(evil.statusCode).toBe(200);
    expect([...store.objects.keys()]).toHaveLength(1);
    expect([...store.objects.keys()][0]).not.toBe(first[0]);
    expect([...store.objects.keys()][0]).toMatch(KEY_RE);

    const big = await app.inject({ method: 'POST', url: `/api/admin/vault/${id}/file`, cookies: cookies[ADMIN], ...multipart(Buffer.alloc(5000, 1)) });
    expect(big.statusCode).toBe(413);
    const empty = await app.inject({ method: 'POST', url: `/api/admin/vault/${id}/file`, cookies: cookies[ADMIN], ...multipart(Buffer.alloc(0)) });
    expect(empty.statusCode).toBe(400);
  });

  it('validates codes and file names (no traversal, no header injection)', async () => {
    for (const filename of ['../x.vpk', 'a/b.vpk', 'a\\b.vpk', 'a".vpk', 'a\r\nX: y', '', '.hidden']) {
      expect((await call('POST', '/api/admin/vault', ADMIN, { code: 'ok1', filename })).statusCode, filename).toBe(400);
    }
    for (const code of ['a', '../x', 'has space', '-lead', 'x'.repeat(41)]) {
      expect((await call('POST', '/api/admin/vault', ADMIN, { code, filename: 'f.vpk' })).statusCode, code).toBe(400);
    }
    expect((await call('POST', '/api/admin/vault', ADMIN, { code: 'dup', filename: 'f.vpk' })).statusCode).toBe(200);
    expect((await call('POST', '/api/admin/vault', ADMIN, { code: 'DUP', filename: 'f.vpk' })).statusCode).toBe(409);
    expect((await call('POST', '/api/admin/vault/1/access', ADMIN, { add: ['76561199999999999'] })).statusCode).toBe(400);
  });

  it('revised: a download older than the current upload is flagged for the player and counted as old for the admin', async () => {
    const id = await liveFile();
    await call('POST', `/api/admin/vault/${id}/access`, ADMIN, { add: [OTHER] });
    // The clock steps forward an hour per stage, so upload and download order
    // is exact; relative to now, so the test sessions stay valid.
    const base = Date.now();
    const iso = (h: number) => new Date(base + h * 3600_000).toISOString();
    const at = async (h: number, fn: () => Promise<unknown>) => { vi.setSystemTime(base + h * 3600_000); await fn(); };
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      await signAs(CLEARED);
      await signAs(OTHER, '0xabc123', { name: 'Other', agree: [true, true, true] });
      // Never downloaded: not revised.
      let v = (await call('GET', '/api/vault/0xabc123', CLEARED)).json().file;
      expect(v.revised).toBe(false);
      expect(v.uploadedAt).toBeTruthy();
      await at(1, () => call('GET', '/api/vault/0xabc123/download', CLEARED));
      await at(1, () => call('GET', '/api/vault/0xabc123/download', OTHER));
      v = (await call('GET', '/api/vault/0xabc123', CLEARED)).json().file;
      expect(v.revised).toBe(false);
      let row = (await call('GET', '/api/admin/vault', ADMIN)).json().files[0];
      expect(row.haveCurrent).toEqual({ have: 2, of: 2 });

      await at(2, () => app.inject({ method: 'POST', url: `/api/admin/vault/${id}/file`, cookies: cookies[ADMIN], ...multipart(Buffer.from('v2 bytes')) }));
      const list = await call('GET', '/api/vault', CLEARED);
      expect(list.json().files[0]).toMatchObject({ revised: true, uploadedAt: iso(2) });
      expect(list.body).not.toMatch(/vault\/[0-9a-f]{32}/);
      row = (await call('GET', '/api/admin/vault', ADMIN)).json().files[0];
      expect(row.haveCurrent).toEqual({ have: 0, of: 2 });
      const people = (await call('GET', `/api/admin/vault/${id}`, ADMIN)).json().people as { steamid: string; current: boolean }[];
      expect(people.find((p) => p.steamid === CLEARED)!.current).toBe(false);

      // Downloading again clears it; no new signature is needed.
      await at(3, async () => {
        const res = await call('GET', '/api/vault/0xabc123/download', CLEARED);
        expect(res.statusCode).toBe(200);
        expect(res.body).toBe('v2 bytes');
      });
      expect((await call('GET', '/api/vault/0xabc123', CLEARED)).json().file.revised).toBe(false);
      expect((await call('GET', '/api/admin/vault', ADMIN)).json().files[0].haveCurrent).toEqual({ have: 1, of: 2 });
    } finally {
      vi.useRealTimers();
    }
  });

  it('shows who is cleared, who signed and who downloaded', async () => {
    const id = await liveFile();
    await call('POST', `/api/admin/vault/${id}`, ADMIN, { grantMods: true });
    await signAs(CLEARED);
    await call('GET', '/api/vault/0xabc123/download', CLEARED);
    await signAs(MOD);
    const people = (await call('GET', `/api/admin/vault/${id}`, ADMIN)).json().people as { steamid: string; via: string; signedAt: string | null; downloadedAt: string | null; typedName: string | null }[];
    const by = Object.fromEntries(people.map((p) => [p.steamid, p]));
    expect(by[CLEARED]).toMatchObject({ via: 'named', typedName: 'Zoey' });
    expect(by[CLEARED].downloadedAt).toBeTruthy();
    expect(by[MOD]).toMatchObject({ via: 'mods', downloadedAt: null });
    expect(by[MOD].signedAt).toBeTruthy();
  });

  it('delete ends access at once and removes the stored object; audit rows stay quiet and nameless', async () => {
    const id = await liveFile();
    await signAs(CLEARED);
    const res = await call('POST', `/api/admin/vault/${id}/delete`, ADMIN);
    expect(res.json()).toEqual({ ok: true, objectRemoved: true });
    expect(store.objects.size).toBe(0);
    expect((await call('GET', '/api/vault/0xabc123/download', CLEARED)).statusCode).toBe(404);
    expect(db.prepare('SELECT COUNT(*) AS n FROM vault_signatures').get()).toEqual({ n: 0 });
    const audit = db.prepare("SELECT action, detail FROM admin_actions WHERE action LIKE 'vault_%'").all() as { detail: string }[];
    expect(audit.length).toBeGreaterThan(0);
    for (const a of audit) expect(a.detail).not.toMatch(/test_pack|0xabc123|Field material/);
  });
});
