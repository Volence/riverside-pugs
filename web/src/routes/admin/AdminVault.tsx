import { useState } from 'preact/hooks';
import { ApiError } from '../../api';
import { useFetch } from '../../hooks/useFetch';
import { Empty, Panel } from '../../components/bits';
import { confirm } from '../../components/Confirm';
import { fmtTime } from './useAction';
import { vaultAdminApi, type VaultAdminDetail, type VaultAdminFile, type VaultFields, type VaultPerson } from '../vaultApi';
import './adminVault.css';

const BLANK: Required<Omit<VaultFields, 'expiresAt'>> & { expiresAt: string } = {
  code: '', filename: '', title: '', memo: '', when: '', where: '', expiresAt: '',
  enabled: false, everyone: false, grantMods: false, grantCasters: false,
};
type Form = typeof BLANK;

const formOf = (f: VaultAdminFile): Form => ({
  code: f.code, filename: f.filename, title: f.title, memo: f.memo, when: f.when, where: f.where,
  expiresAt: f.expiresAt ? toLocalInput(f.expiresAt) : '',
  enabled: f.enabled, everyone: f.everyone, grantMods: f.grantMods, grantCasters: f.grantCasters,
});

/** An ISO time as a datetime-local value, in the admin's own zone. */
function toLocalInput(iso: string): string {
  const d = new Date(iso);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

const mb = (b: number | null) => {
  if (b === null) return '';
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
  if (b < 1024 ** 3) return `${(b / 1024 / 1024).toFixed(1)} MB`;
  return `${+(b / 1024 ** 3).toFixed(1)} GB`;
};

export function stateOf(f: VaultAdminFile): string {
  if (!f.uploaded) return 'No file yet';
  if (!f.enabled) return 'Off';
  if (!f.live) return 'Expired';
  return 'Live';
}

const VIA: Record<VaultPerson['via'], string> = {
  named: 'Named', everyone: 'Everyone', mods: 'Moderators', casters: 'Casters', admin: 'Admin', 'not cleared': 'Not cleared now',
};

/**
 * Setup > Vault: the files behind /clearance. Create one, upload its bytes,
 * choose who is cleared, switch it on, and see who has signed Form CEDA-7 and
 * who has the current file. Admin only, like the rest of Setup; every call is
 * checked again by src/routes/vault.ts.
 */
export function AdminVault() {
  const { data, error: loadError, reload } = useFetch((s) => vaultAdminApi.list(s), []);
  const [detail, setDetail] = useState<VaultAdminDetail | null>(null);
  const [form, setForm] = useState<Form>(BLANK);
  const [creating, setCreating] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [upload, setUpload] = useState<File | null>(null);

  if (loadError) return <Panel><p class="error">Could not load the vault.</p></Panel>;
  if (!data) return <Panel><p class="muted">Loading...</p></Panel>;

  const act = async (fn: () => Promise<VaultAdminDetail>) => {
    setBusy(true);
    setError('');
    try {
      const next = await fn();
      setDetail(next);
      setForm(formOf(next.file));
      setCreating(false);
      reload();
      return next;
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Something went wrong.');
      return null;
    } finally {
      setBusy(false);
    }
  };

  const open = async (id: number) => { setUpload(null); await act(() => vaultAdminApi.get(id)); };
  const startNew = () => { setDetail(null); setForm(BLANK); setCreating(true); setError(''); setUpload(null); };

  const fields = (): VaultFields => ({
    ...form, expiresAt: form.expiresAt ? new Date(form.expiresAt).toISOString() : null,
  });
  const save = () => act(() => (detail ? vaultAdminApi.update(detail.file.id, fields()) : vaultAdminApi.create(fields())));
  const sendFile = () => detail && upload && act(() => vaultAdminApi.upload(detail.file.id, upload)).then(() => setUpload(null));
  const remove = async () => {
    if (!detail) return;
    const ok = await confirm({
      title: `Delete ${detail.file.code}?`,
      body: 'Nobody can see or download it from this moment. Its list, signatures and download log go too, and the stored file is deleted.',
      confirmLabel: 'Delete', danger: true,
    });
    if (!ok) return;
    setBusy(true);
    try {
      await vaultAdminApi.remove(detail.file.id);
      setDetail(null);
      setCreating(false);
      reload();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Something went wrong.');
    } finally { setBusy(false); }
  };

  const editing = creating || detail !== null;
  const text = (key: 'code' | 'filename' | 'title' | 'when' | 'where', label: string, help: string, max: number) => (
    <label class="vault-admin__field">
      <span class="vault-admin__label">{label}</span>
      <input value={form[key]} maxLength={max}
        onInput={(e) => setForm({ ...form, [key]: (e.target as HTMLInputElement).value })} />
      <span class="muted vault-admin__help">{help}</span>
    </label>
  );
  const flag = (key: 'enabled' | 'everyone' | 'grantMods' | 'grantCasters', label: string) => (
    <label class="vault-admin__flag">
      <input type="checkbox" checked={form[key]} onChange={(e) => setForm({ ...form, [key]: (e.target as HTMLInputElement).checked })} />
      {label}
    </label>
  );

  return (
    <div class="stack">
      <Panel class="panel--table">
        <div class="vault-admin__head">
          <h3>Files</h3>
          <button type="button" class="btn" onClick={startNew} disabled={busy}>New file</button>
        </div>
        <p class="muted">
          Players open <code>/clearance</code> and see only the files they are cleared for. Stored in{' '}
          {data.storage === 'r2' ? 'R2' : 'a folder on the web box'}, streamed through the site, never at a public address.
          Up to {mb(data.maxUploadBytes)} per file.
        </p>
        {data.files.length === 0 ? <Empty>No files in the vault.</Empty> : (
          <div class="table-wrap">
            <table class="admin-table">
              <thead><tr><th>Code</th><th>File</th><th>State</th><th class="num">Named</th><th class="num">Signed</th><th class="num">Downloaded</th></tr></thead>
              <tbody>
                {data.files.map((f) => (
                  <tr key={f.id} class={detail?.file.id === f.id ? 'is-selected' : ''}>
                    <td><button type="button" class="linklike" onClick={() => void open(f.id)}>{f.code}</button></td>
                    <td>{f.filename}</td>
                    <td>{stateOf(f)}</td>
                    <td class="num">{f.everyone ? 'all' : f.named}</td>
                    <td class="num">{f.signed}</td>
                    <td class="num">{f.downloaded}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panel>

      {editing && (
        <Panel>
          <div class="vault-admin__head">
            <h3>{detail ? `File ${detail.file.code}` : 'New file'}</h3>
            {detail && <span class={`vault-admin__state is-${stateOf(detail.file).toLowerCase().replace(/ /g, '-')}`}>{stateOf(detail.file)}</span>}
          </div>
          {error && <p class="error">{error}</p>}
          <div class="vault-admin__grid">
            {text('code', 'Code', 'The link: /clearance/<code>. Letters, digits, - and _.', 40)}
            {text('filename', 'File name', 'What the download saves as, e.g. test_pack.vpk.', 80)}
            {text('title', 'Title', 'Heads the document. Keep it vague. Empty: "Release of Controlled Material".', 120)}
            {text('when', 'When', 'Optional, e.g. Saturday 9pm ET.', 120)}
            {text('where', 'Where', 'Optional, e.g. Dallas #1.', 120)}
            <label class="vault-admin__field">
              <span class="vault-admin__label">Withdraw at</span>
              <input type="datetime-local" value={form.expiresAt}
                onInput={(e) => setForm({ ...form, expiresAt: (e.target as HTMLInputElement).value })} />
              <span class="muted vault-admin__help">Optional. After this the file disappears for players.</span>
            </label>
          </div>
          <label class="vault-admin__field">
            <span class="vault-admin__label">Memo</span>
            <textarea rows={5} maxLength={2000} value={form.memo}
              onInput={(e) => setForm({ ...form, memo: (e.target as HTMLTextAreaElement).value })} />
            <span class="muted vault-admin__help">Optional. A blank line starts a paragraph. Empty: the standard CEDA memo with redaction bars.</span>
          </label>
          <fieldset class="vault-admin__flags">
            <legend class="vault-admin__label">Who is cleared</legend>
            <p class="muted vault-admin__help">Admins always are. Add players by name below; these switches clear whole groups.</p>
            {flag('grantMods', 'Moderators')}
            {flag('grantCasters', 'Casters')}
            {flag('everyone', 'Everyone signed in')}
          </fieldset>
          <fieldset class="vault-admin__flags">
            <legend class="vault-admin__label">Out for players</legend>
            {flag('enabled', 'On (needs a file uploaded)')}
          </fieldset>
          <div class="vault-admin__actions">
            <button type="button" class="btn" disabled={busy || !form.code || !form.filename} onClick={() => void save()}>
              {detail ? 'Save' : 'Create'}
            </button>
            {detail && <button type="button" class="btn--ghost vault-admin__delete" disabled={busy} onClick={() => void remove()}>Delete</button>}
          </div>

          {detail && (
            <div class="vault-admin__upload">
              <h4>The file</h4>
              {detail.file.uploaded ? (
                <p class="muted">
                  {mb(detail.file.bytes)} · uploaded {fmtTime(detail.file.uploadedAt)}<br />
                  SHA-256 <code class="vault-admin__hash">{detail.file.sha256}</code>
                </p>
              ) : <p class="muted">Nothing uploaded yet. Players see nothing until there is a file and it is on.</p>}
              <div class="vault-admin__actions">
                <input type="file" aria-label="File to upload" onChange={(e) => setUpload((e.target as HTMLInputElement).files?.[0] ?? null)} />
                <button type="button" class="btn--ghost" disabled={busy || !upload} onClick={() => void sendFile()}>
                  {detail.file.uploaded ? 'Replace file' : 'Upload'}
                </button>
              </div>
              <p class="muted vault-admin__help">The browser's own name for the file is ignored; players get the file name above.</p>
            </div>
          )}
        </Panel>
      )}

      {detail && <People detail={detail} busy={busy} act={act} />}
    </div>
  );
}

function People({ detail, busy, act }: {
  detail: VaultAdminDetail; busy: boolean; act: (fn: () => Promise<VaultAdminDetail>) => Promise<VaultAdminDetail | null>;
}) {
  const [q, setQ] = useState('');
  const [query, setQuery] = useState('');
  const { data: found } = useFetch((s) => (query ? vaultAdminApi.search(query, s) : Promise.resolve({ players: [] })), [query]);
  const id = detail.file.id;
  const named = new Set(detail.people.filter((p) => p.via === 'named').map((p) => p.steamid));
  const current = (p: VaultPerson) => !!p.downloadedAt && !!detail.file.uploadedAt && p.downloadedAt >= detail.file.uploadedAt;
  const namedPeople = detail.people.filter((p) => p.via === 'named');
  const ready = namedPeople.filter(current).length;

  return (
    <Panel class="panel--table">
      <div class="vault-admin__head"><h3>People</h3></div>
      <p class="muted">
        {namedPeople.length === 0 ? 'Nobody is named yet.' : `${ready} of ${namedPeople.length} named players have the current file.`}
        {' '}Signing and downloading are logged; a download from before the latest upload is marked old.
      </p>
      <form class="admin-search vault-admin__search" onSubmit={(e) => { e.preventDefault(); setQuery(q.trim()); }}>
        <input value={q} placeholder="Find a player: name, SteamID or Discord" aria-label="Find a player to clear"
          onInput={(e) => setQ((e.target as HTMLInputElement).value)} />
        <button class="btn--ghost" type="submit">Search</button>
      </form>
      {query && found && (
        <ul class="vault-admin__found">
          {found.players.length === 0 && <li class="muted">No players match.</li>}
          {found.players.slice(0, 12).map((p) => (
            <li key={p.steamid}>
              <span>{p.name} <span class="muted">{p.steamid}</span></span>
              {named.has(p.steamid)
                ? <span class="muted">Cleared</span>
                : <button type="button" class="btn--ghost" disabled={busy} onClick={() => void act(() => vaultAdminApi.access(id, { add: [p.steamid] }))}>Clear</button>}
            </li>
          ))}
        </ul>
      )}
      {detail.people.length === 0 ? <Empty>No one named, signed or downloaded yet.</Empty> : (
        <div class="table-wrap">
          <table class="admin-table">
            <thead><tr><th>Player</th><th>Cleared</th><th>Signed</th><th>Downloaded</th><th /></tr></thead>
            <tbody>
              {detail.people.map((p) => (
                <tr key={p.steamid}>
                  <td>{p.name ?? p.steamid}<br /><span class="muted">{p.steamid}</span></td>
                  <td>{VIA[p.via]}</td>
                  <td>{p.signedAt ? <>{fmtTime(p.signedAt)}<br /><span class="muted">as "{p.typedName}"</span></> : <span class="muted">Not yet</span>}</td>
                  <td>{p.downloadedAt
                    ? <>{fmtTime(p.downloadedAt)}{p.downloads > 1 && <span class="muted"> ({p.downloads}x)</span>}{!current(p) && <><br /><span class="error">old file</span></>}</>
                    : <span class="muted">Not yet</span>}</td>
                  <td>{p.via === 'named' && (
                    <button type="button" class="btn--ghost" disabled={busy}
                      onClick={() => void act(() => vaultAdminApi.access(id, { remove: [p.steamid] }))}>Remove</button>
                  )}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Panel>
  );
}
