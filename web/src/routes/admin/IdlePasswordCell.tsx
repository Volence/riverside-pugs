import { useState } from 'preact/hooks';
import { adminApi, ApiError } from '../../api';

/** The same rule as the server (src/serverPasswords.ts IDLE_PASSWORD_RE), so
 *  a bad value is caught before the round trip. The server checks again. */
export const IDLE_PASSWORD_RE = /^[A-Za-z0-9._-]{3,32}$/;

/** A mask the same length as nothing in particular: the length of a password
 *  is a hint, so every value shows the same dots. */
export const MASK = '••••••••';

/**
 * A server's standing join password on the admin Live board: the sv_password
 * the box sits on when no match, booking, lease or side game has set its own
 * (src/serverPasswords.ts, docs/server-passwords.md).
 *
 * Masked until Show. Edit opens a field with Save, Cancel and Read from box.
 * The reply's note says whether the value was set on the box now or is kept
 * for the next release. Admin only: the board renders it only for an admin,
 * and the values come from an admin-only request.
 */
export function IdlePasswordCell({ serverId, name, value, onSaved }: {
  serverId: number; name: string; value: string | null;
  /** Re-read the passwords after a save. */
  onSaved: () => void;
}) {
  const [shown, setShown] = useState(false);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const act = async (fn: () => Promise<string | null>) => {
    setBusy(true);
    setError(null);
    try {
      setNote(await fn());
      setEditing(false);
      onSaved();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Something went wrong.');
    } finally {
      setBusy(false);
    }
  };
  const invalid = draft.trim() !== '' && !IDLE_PASSWORD_RE.test(draft.trim());

  if (editing) {
    return (
      <div class="idle-pw">
        <form class="admin-form idle-pw__form"
          onSubmit={(e) => { e.preventDefault(); if (!invalid) void act(async () => (await adminApi.serverIdlePassword(serverId, draft.trim())).note); }}>
          <input type={shown ? 'text' : 'password'} value={draft} autoComplete="off" spellcheck={false}
            aria-label={`Join password for ${name}`} placeholder="empty clears"
            onInput={(e) => setDraft((e.target as HTMLInputElement).value)} />
          <button type="button" class="chip" onClick={() => setShown(!shown)}>{shown ? 'Hide' : 'Show'}</button>
          <button class="btn" type="submit" disabled={busy || invalid}>Save</button>
          <button type="button" class="chip" disabled={busy} onClick={() => { setEditing(false); setError(null); }}>Cancel</button>
          <button type="button" class="chip" disabled={busy}
            title="Store what the box has now. Idle boxes only."
            onClick={() => void act(async () => { await adminApi.serverIdlePasswordRead(serverId); return 'Read from the box and saved.'; })}>
            Read from box
          </button>
        </form>
        {invalid && <p class="muted idle-pw__note">3 to 32 characters: letters, digits, dot, dash or underscore.</p>}
        {error && <p class="error idle-pw__note">{error}</p>}
      </div>
    );
  }
  return (
    <div class="idle-pw">
      <span class="idle-pw__value">
        {value === null ? <span class="muted">not set</span> : <span class="mono">{shown ? value : MASK}</span>}
        {value !== null && (
          <button type="button" class="chip" aria-label={`${shown ? 'Hide' : 'Show'} the join password for ${name}`}
            onClick={() => setShown(!shown)}>{shown ? 'Hide' : 'Show'}</button>
        )}
        <button type="button" class="chip" onClick={() => { setDraft(value ?? ''); setNote(null); setEditing(true); }}>Edit</button>
      </span>
      {note && <p class="muted idle-pw__note">{note}</p>}
      {error && <p class="error idle-pw__note">{error}</p>}
    </div>
  );
}
