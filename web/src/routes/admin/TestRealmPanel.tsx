import { useState } from 'preact/hooks';
import { adminApi, type TestRealmServer } from '../../api';
import { fmtAgo } from '../../format';
import { Empty, Panel } from '../../components/bits';
import { useFetch } from '../../hooks/useFetch';
import { useAction } from './useAction';
import { IdlePasswordCell } from './IdlePasswordCell';

/** "12 s ago" under a minute, then the site's usual wording. */
export function agoShort(iso: string | null, now: number = Date.now()): string {
  if (!iso) return '';
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return '';
  const s = Math.max(0, Math.floor((now - t) / 1000));
  return s < 60 ? `${s} s ago` : fmtAgo(iso, now);
}

/** The counter line: what the site has thrown away from this box. */
export function ignoredText(s: Pick<TestRealmServer, 'ignored'>, now: number = Date.now()): string {
  const { count, lastAt } = s.ignored;
  if (count === 0) return 'Nothing received since the site last started.';
  return `Ignored ${count.toLocaleString('en-US')} line${count === 1 ? '' : 's'}, last ${agoShort(lastAt, now)}.`;
}

/**
 * Test realm servers on the Live board (src/testRealm.ts, docs/test-realm.md).
 *
 * Admins only: AdminLive renders this for an admin, and the route behind it
 * answers a moderator 403. A test realm is a box for private playtests:
 * nothing it sends is tracked, rated, recorded or shown, and no queue,
 * booking, practice lease or scrim can take it. Its rows are not in the
 * Servers table above, so it gets this group of its own, with the count of
 * what the site has ignored from it so the owner can see it working.
 */
export function TestRealmPanel({ nudge }: { nudge: number }) {
  const board = useFetch((s) => adminApi.testRealm(s), [nudge]);
  const { busy, error, run } = useAction(() => board.reload());
  const [pick, setPick] = useState('');
  const servers = board.data?.servers ?? [];
  const candidates = board.data?.candidates ?? [];
  const picked = candidates.find((c) => String(c.id) === pick) ?? null;
  return (
    <Panel class="panel--table test-realm">
      <h3>Test realm <span class="admin-tag test-realm__tag">admins only</span></h3>
      <p class="muted">
        Servers for private playtests. Nothing played on them is tracked, rated, recorded or shown on the site,
        and the queue, bookings, practice and scrims never take them.
      </p>
      {board.error && <p class="error">Could not load the test realm servers.</p>}
      {error && <p class="error">{error}</p>}
      {board.data && (servers.length === 0 ? <Empty>No server is a test realm.</Empty> : (
        <div class="table-wrap">
          <table class="admin-table admin-table--test-realm">
            <thead><tr><th>Server</th><th>Status</th><th>Ignored from it</th><th>Join password</th><th /></tr></thead>
            <tbody>
              {servers.map((s) => (
                <tr key={s.id}>
                  <td>
                    <span class="admin-status test-realm__badge">Test realm</span>{' '}
                    {s.name} <span class="muted mono">{s.host}:{s.port}</span>
                  </td>
                  <td>
                    {s.retired === 1
                      ? <span class="admin-status admin-status--offline">retired</span>
                      : <span class={`admin-status admin-status--${s.status}`}>{s.status}</span>}
                  </td>
                  <td class="test-realm__ignored">{ignoredText(s)}</td>
                  <td><IdlePasswordCell serverId={s.id} name={s.name} value={s.idlePassword ?? null} onSaved={board.reload} /></td>
                  <td>
                    <button type="button" class="chip" disabled={busy}
                      onClick={() => run(() => adminApi.serverTestRealm(s.id, false), {
                        title: `Turn the test realm off on ${s.name}?`,
                        body: 'The site starts taking in what this server sends again: matches started on it can be adopted and rated, and its chat, flags and names are recorded. It stays out of the pool until someone puts it back.',
                        confirmLabel: 'Turn off',
                      })}>Turn off</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ))}
      {board.data && candidates.length > 0 && (
        <div class="admin-form test-realm__mark">
          <label>
            <span class="muted">Mark a server as a test realm</span>{' '}
            <select value={pick} disabled={busy} onChange={(e) => setPick((e.target as HTMLSelectElement).value)}>
              <option value="">Pick a server</option>
              {candidates.map((c) => (
                <option key={c.id} value={String(c.id)}>
                  {c.name} ({c.host}:{c.port}){c.retired === 1 ? ', retired' : c.enabled === 1 ? ', in pool' : ', out of pool'}
                </option>
              ))}
            </select>
          </label>{' '}
          <button type="button" class="chip" disabled={busy || !picked}
            onClick={() => picked && run(async () => { await adminApi.serverTestRealm(picked.id, true); setPick(''); }, {
              title: `Make ${picked.name} a test realm?`,
              body: 'From now on the site ignores everything this server sends: no match is adopted or rated, and no chat, flag, name or connection is recorded. It leaves the pool and every server list but this one. Refused while a match is running or waiting on it.',
              confirmLabel: 'Make test realm',
            })}>Mark</button>
        </div>
      )}
    </Panel>
  );
}
