import { ApiError } from '../api';

/** The clearance vault's API (src/routes/vault.ts). Its own module rather than
 *  part of api.ts so the player page's lazy chunk carries it, and so nothing
 *  about the vault sits in the main bundle beyond the admin screen. */

export interface VaultFile {
  code: string;
  filename: string;
  title: string;
  memo: string;
  bytes: number | null;
  sha256: string | null;
  when: string;
  where: string;
  expiresAt: string | null;
  signed: { name: string; at: string } | null;
  downloadedAt: string | null;
  /** When the current copy was uploaded. */
  uploadedAt: string | null;
  /** This player downloaded an older copy than the current one. */
  revised: boolean;
}

export interface VaultAdminFile {
  id: number;
  code: string;
  filename: string;
  title: string;
  memo: string;
  bytes: number | null;
  sha256: string | null;
  uploaded: boolean;
  uploadedAt: string | null;
  when: string;
  where: string;
  expiresAt: string | null;
  enabled: boolean;
  live: boolean;
  everyone: boolean;
  grantMods: boolean;
  grantCasters: boolean;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  named: number;
  signed: number;
  downloaded: number;
  /** Named players whose last download is the current upload, of all named. */
  haveCurrent: { have: number; of: number };
}

export interface VaultPerson {
  steamid: string;
  name: string | null;
  via: 'named' | 'everyone' | 'mods' | 'casters' | 'admin' | 'not cleared';
  signedAt: string | null;
  typedName: string | null;
  downloadedAt: string | null;
  downloads: number;
  current: boolean;
}

export interface VaultAdminDetail { file: VaultAdminFile; people: VaultPerson[] }

export interface VaultFields {
  code?: string;
  filename?: string;
  title?: string;
  memo?: string;
  when?: string;
  where?: string;
  expiresAt?: string | null;
  enabled?: boolean;
  everyone?: boolean;
  grantMods?: boolean;
  grantCasters?: boolean;
}

async function call<T>(method: 'GET' | 'POST', path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const res = await fetch(path, {
    method,
    signal,
    ...(body === undefined ? {} : body instanceof FormData
      ? { body }
      : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  });
  const parsed = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, (parsed as { error?: string }).error ?? `${method} ${path} → ${res.status}`);
  return parsed as T;
}

const enc = encodeURIComponent;

export const vaultApi = {
  list: (signal?: AbortSignal) => call<{ files: VaultFile[] }>('GET', '/api/vault', undefined, signal),
  one: (code: string, signal?: AbortSignal) => call<{ file: VaultFile }>('GET', `/api/vault/${enc(code)}`, undefined, signal),
  sign: (code: string, name: string) =>
    call<{ file: VaultFile }>('POST', `/api/vault/${enc(code)}/sign`, { name, agree: [true, true, true] }),
  downloadUrl: (code: string) => `/api/vault/${enc(code)}/download`,
};

export const vaultAdminApi = {
  list: (signal?: AbortSignal) =>
    call<{ files: VaultAdminFile[]; storage: 'r2' | 'disk'; maxUploadBytes: number }>('GET', '/api/admin/vault', undefined, signal),
  get: (id: number, signal?: AbortSignal) => call<VaultAdminDetail>('GET', `/api/admin/vault/${id}`, undefined, signal),
  create: (f: VaultFields) => call<VaultAdminDetail>('POST', '/api/admin/vault', f),
  update: (id: number, f: VaultFields) => call<VaultAdminDetail>('POST', `/api/admin/vault/${id}`, f),
  access: (id: number, change: { add?: string[]; remove?: string[] }) =>
    call<VaultAdminDetail>('POST', `/api/admin/vault/${id}/access`, change),
  upload: (id: number, file: File) => {
    const fd = new FormData();
    fd.append('file', file);
    return call<VaultAdminDetail>('POST', `/api/admin/vault/${id}/file`, fd);
  },
  remove: (id: number) => call<{ ok: true; objectRemoved: boolean }>('POST', `/api/admin/vault/${id}/delete`),
  /** Players for the picker: the admin people search the People desk uses. */
  search: (q: string, signal?: AbortSignal) =>
    call<{ players: { steamid: string; name: string }[] }>('GET', `/api/admin/people?q=${enc(q)}`, undefined, signal),
};
