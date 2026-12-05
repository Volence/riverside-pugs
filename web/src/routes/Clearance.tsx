import { useEffect, useState } from 'preact/hooks';
import type { Session } from '../hooks/useLiveState';
import { ApiError } from '../api';
import { vaultApi, type VaultFile } from './vaultApi';
import './clearance.css';

/**
 * The clearance vault (/clearance, and /clearance/<code> for one file),
 * dressed as classified CEDA paperwork. Linked from nowhere and served
 * noindex (src/seo.ts).
 *
 * Everything about a file (its name, title and memo) comes from the server,
 * and only for a player cleared for it (src/vault.ts canSee). This file holds
 * no file's details, so the bundle has nothing to give away. Signing the joke
 * NDA is recorded server side because it is what unlocks the download.
 */

export function fileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} bytes`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(kb < 10 ? 1 : 0)} KB`;
  return `${(kb / 1024).toFixed(1)} MB`;
}

const when = (iso: string) => new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });

/** A black bar. There is no text under it. */
function Bar({ w }: { w: number }) {
  return <span class="clr-redact" style={{ width: `${w}ch` }} title="Nice try." aria-label="redacted" role="img" />;
}

/** An invented emblem: rings, the agency name around the edge, a plain shield. */
function Seal() {
  return (
    <svg class="clr-seal" viewBox="0 0 120 120" aria-hidden="true">
      <defs>
        <path id="clr-seal-ring" d="M60,60 m-44,0 a44,44 0 1,1 88,0 a44,44 0 1,1 -88,0" />
      </defs>
      <circle cx="60" cy="60" r="57" fill="none" stroke="currentColor" stroke-width="2.5" />
      <circle cx="60" cy="60" r="35" fill="none" stroke="currentColor" stroke-width="1.5" />
      <text font-size="9.2" font-weight="700" letter-spacing="1.6" fill="currentColor">
        <textPath href="#clr-seal-ring">CIVIL EMERGENCY AND DEFENSE AGENCY ★</textPath>
      </text>
      <path d="M60 33 L80 40 V58 C80 71 71 80 60 85 C49 80 40 71 40 58 V40 Z"
        fill="none" stroke="currentColor" stroke-width="2" />
      <path d="M44 52 L60 60 L76 52" fill="none" stroke="currentColor" stroke-width="2" />
      <text x="60" y="74" text-anchor="middle" font-size="11" font-weight="700" letter-spacing="1"
        fill="currentColor">CEDA</text>
    </svg>
  );
}

function Head({ title, docno, stamp = 'Classified' }: { title: string; docno: preact.ComponentChildren; stamp?: string }) {
  return (
    <>
      <p class="clr-banner">Classified &middot; Survivor eyes only &middot; Do not photocopy, fax or lick</p>
      <header class="clr-head">
        <Seal />
        <div class="clr-head__text">
          <p class="clr-agency">Civil Emergency and Defense Agency</p>
          <p class="clr-office">Office of Outbreak Paperwork, Sub-basement&nbsp;3</p>
          <h1 class="clr-title">{title}</h1>
          <p class="clr-docno">{docno}</p>
        </div>
        <span class="clr-stamp clr-stamp--classified" aria-hidden="true">{stamp}</span>
      </header>
    </>
  );
}

function Footer() {
  return (
    <footer class="clr-foot">
      This vault is a gag for Riverside community playtests. CEDA is the made-up agency from Left 4
      Dead, and nothing here is a real legal agreement. What we store: that you signed, the name you
      typed and when, and when you downloaded each file. Staff can see that, so they know who has
      the files before a test.
    </footer>
  );
}

/** The footer once under a page of file documents, rather than on each. */
function PageFooter() {
  return <div class="clr-pagefoot"><Footer /></div>;
}

function Memo({ children, title, docno }: { children: preact.ComponentChildren; title: string; docno: string }) {
  return (
    <article class="clr-doc">
      <Head title={title} docno={docno} />
      <section class="clr-body clr-body--memo">{children}</section>
      <Footer />
    </article>
  );
}

/** Signed out: the cover, and no hint of what is inside. */
function Cover({ next, pending }: { next: string; pending: boolean }) {
  return (
    <article class="clr-doc">
      <Head title="Clearance Vault" docno="Restricted Records Facility · Authorized personnel only" stamp="Restricted" />
      <section class="clr-body clr-body--memo">
        <p>
          This facility holds controlled material released to cleared field personnel. Present your
          credentials to see what, if anything, has been released to you.
        </p>
        <p>Unauthorized visitors will be asked to leave, politely, and then less politely.</p>
        {pending ? (
          <p class="clr-plain">
            Your credentials are on file but not yet active. Finish setting up your Riverside account, then come back.
          </p>
        ) : (
          <a class="clr-download" href={`/auth/steam?next=${encodeURIComponent(next)}`} target="_top" rel="noopener">
            Present credentials
          </a>
        )}
      </section>
      <Footer />
    </article>
  );
}

function NothingForYou() {
  return (
    <Memo title="Memorandum" docno="Re: your request for material">
      <p><strong>No material is currently released to you.</strong></p>
      <p>
        CEDA thanks you for your patience and your continued calm. Should material be released to you,
        it will appear here. Please do not refresh the page more than is strictly necessary.
      </p>
    </Memo>
  );
}

function NoRecord() {
  return (
    <Memo title="No Record Found" docno="Re: the file you asked for">
      <p>
        CEDA has no record of the file you requested. Either it does not exist, or it does not exist
        for you. Please do not ask again.
      </p>
      <p><a class="clr-back" href="/clearance">Return to the vault</a></p>
    </Memo>
  );
}

const CLAUSES: { id: string; text: (code: string) => preact.ComponentChildren }[] = [
  {
    id: 'tell',
    text: (code) => <>I will not describe the contents of File {code} to teammates, opponents,
      spectators, casters, my Discord, my mother, or any survivor, immune or otherwise. This
      includes voice chat, text chat, interpretive dance and meaningful looks.</>,
  },
  {
    id: 'peek',
    text: () => <>I will not open, unpack, inspect or "just take a quick look at" the material
      before the test, and I will not pass it to anyone who has not signed Form CEDA-7.</>,
  },
  {
    id: 'all',
    text: () => <>I have not read any of this, and I agree to all of it anyway. (Yes, this box is
      required too.)</>,
  },
];

/** What the disabled sign button says is still missing. */
export function missingLine(ticks: boolean[], name: string): string | null {
  const open = ticks.map((t, i) => (t ? 0 : i + 1)).filter(Boolean);
  if (open.length === 1) return `Tick box ${open[0]} to continue`;
  if (open.length > 1) return `Tick boxes ${open.slice(0, -1).join(', ')} and ${open[open.length - 1]} to continue`;
  if (!name.trim()) return 'Type your name to sign';
  return null;
}

function DefaultMemo({ code }: { code: string }) {
  return (
    <>
      <p>
        1. Under Emergency Directive 4-D (subsection: Probably Fine), CEDA is releasing File {code} to
        a limited number of field personnel for a controlled evaluation exercise, hereafter "the test".
      </p>
      <p>
        2. The contents of the file are <Bar w={14} />. Personnel who have evaluated the material
        describe it as "<Bar w={8} />" and "wait, what?" CEDA has no further comment at this time, or
        at any time.
      </p>
      <p>
        3. CEDA reminds all personnel that there is no cause for alarm. Remain calm. Panic is reserved
        for authorized staff, who are currently <Bar w={10} />.
      </p>
      <p>
        4. Before the material can be released, personnel must complete Form CEDA-7 below. Please use a
        pen. We do not have a pen.
      </p>
    </>
  );
}

/** Which signed documents this browser has unfolded. A convenience: private
 *  windows and cleared storage just show every signed one folded. */
const EXPANDED_KEY = 'clearance-expanded';
export function readExpanded(): string[] {
  try {
    const v = JSON.parse(localStorage.getItem(EXPANDED_KEY) ?? '[]');
    return Array.isArray(v) ? v.filter((c): c is string => typeof c === 'string') : [];
  } catch { return []; }
}
function writeExpanded(code: string, on: boolean): void {
  try {
    const rest = readExpanded().filter((c) => c !== code);
    localStorage.setItem(EXPANDED_KEY, JSON.stringify(on ? [...rest, code] : rest));
  } catch { /* private window: it just does not remember */ }
}

/** One file, as its own classified document with its own Form CEDA-7. Signed,
 *  it folds down to the download unless this browser unfolded it. */
export function FileDoc({ initial }: { initial: VaultFile }) {
  const [file, setFile] = useState(initial);
  const [ticks, setTicks] = useState([false, false, false]);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [justSigned, setJustSigned] = useState(false);
  const [expanded, setExpandedState] = useState(() => readExpanded().includes(initial.code));
  const setExpanded = (on: boolean) => { setExpandedState(on); writeExpanded(initial.code, on); };
  const missing = missingLine(ticks, name);
  const idBase = `clr-${file.code}`;

  const submit = async (e: Event) => {
    e.preventDefault();
    if (missing || busy) return;
    setBusy(true);
    setError('');
    try {
      const r = await vaultApi.sign(file.code, name.trim());
      setFile(r.file);
      setJustSigned(true);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'CEDA could not file your form. Try again.');
    } finally {
      setBusy(false);
    }
  };

  const docno = <>Document No. <a class="clr-docno__link" href={`/clearance/${file.code}`}>CEDA-GF/{file.code}</a> &middot; Copy <Bar w={3} /> of <Bar w={3} /></>;
  const title = file.title || 'Release of Controlled Material';
  const revisedBox = file.revised && file.uploadedAt && (
    <div class="clr-revised" role="status">
      <span class="clr-stamp clr-stamp--revised" aria-hidden="true">Revised</span>
      <p>This material was revised on {when(file.uploadedAt)}. Download it again.</p>
    </div>
  );
  const toggle = file.signed && (
    <button type="button" class="clr-toggle" aria-expanded={expanded} aria-controls={`${idBase}-full`}
      onClick={() => setExpanded(!expanded)}>
      {expanded ? 'Hide document' : 'Show full document'}
    </button>
  );

  // Signed and folded away: the slim header, the stamp line and what to do
  // with the file. The memo and the signed form are one button away.
  if (file.signed && !expanded) {
    return (
      <article class="clr-doc clr-doc--compact" aria-label={`File ${file.code}`}>
        <p class="clr-banner clr-banner--slim">Classified &middot; Survivor eyes only</p>
        <header class="clr-mini">
          <Seal />
          <div class="clr-mini__text">
            <h1 class="clr-title clr-title--mini">{title}</h1>
            <p class="clr-docno">{docno}</p>
            <p class="clr-mini__signed">
              <span class={`clr-mark${justSigned ? ' is-fresh' : ''}`} aria-hidden="true">Cleared</span>
              Signed by <span class="clr-sig clr-sig--small">{file.signed.name}</span> on {when(file.signed.at)}
            </p>
          </div>
        </header>
        {revisedBox}
        <Release file={file} setFile={setFile} idBase={idBase} />
        <div class="clr-togglebar">{toggle}</div>
      </article>
    );
  }

  return (
    <article class="clr-doc" aria-label={`File ${file.code}`}>
      <Head title={title} docno={docno} />
      {toggle && <div class="clr-togglebar clr-togglebar--top">{toggle}</div>}
      {revisedBox}

      <div id={`${idBase}-full`}>
        <dl class="clr-memo">
          <dt>To</dt><dd>Field personnel of the Riverside evacuation effort (you)</dd>
          <dt>From</dt><dd>Directorate of <Bar w={9} /> Affairs</dd>
          <dt>Re</dt><dd>File {file.code} ("the material")</dd>
          <dt>Date</dt><dd>Day <Bar w={3} /> of the situation, which is under control</dd>
        </dl>

        <section class="clr-body">
          {file.memo ? file.memo.split(/\n{2,}/).map((p, i) => <p key={i}>{p}</p>) : <DefaultMemo code={file.code} />}
        </section>

        <section class="clr-nda" aria-labelledby={`${idBase}-nda`}>
          <h2 id={`${idBase}-nda`} class="clr-nda__title">Form CEDA-7: Non-Disclosure Agreement</h2>
          <p class="clr-nda__sub">(Survivor edition. Supersedes Form CEDA-6, which was lost in the evacuation.)</p>
          {file.signed ? (
            <div class="clr-signed">
              <p>Signed by <span class="clr-sig clr-sig--done">{file.signed.name}</span> on {when(file.signed.at)}, who agreed to all of it.</p>
              <span class="clr-stamp clr-stamp--cleared" aria-hidden="true">Cleared</span>
            </div>
          ) : (
            <form class="clr-form" onSubmit={submit}>
              <p>I, the undersigned survivor, immune or otherwise, agree that:</p>
              <ol class="clr-clauses">
                {CLAUSES.map((c, i) => (
                  <li key={c.id}>
                    <label class="clr-clause">
                      <input type="checkbox" checked={ticks[i]}
                        onChange={(e) => {
                          const on = (e.currentTarget as HTMLInputElement).checked;
                          setTicks((t) => t.map((v, j) => (j === i ? on : v)));
                        }} />
                      <span>{c.text(file.code)}</span>
                    </label>
                  </li>
                ))}
              </ol>
              <ol class="clr-fine" start={4}>
                <li>A spoiler of any size will result in reassignment to evacuation-centre latrine duty,
                  followed by being left outside the next safe room. The door will be closed. It will not be
                  opened. We will hear you knocking.</li>
                <li>CEDA's total liability for anything is one (1) bottle of pain pills, expired.</li>
                <li>Should any clause above be found unenforceable, it will be enforced anyway, by Bill.</li>
                <li>This agreement survives the end of the world, which is not happening.</li>
              </ol>
              <label class="clr-sigline">
                <span class="clr-sigline__label">Survivor signature (type your name)</span>
                <input class="clr-sig" type="text" maxLength={60} autoComplete="off" spellcheck={false}
                  value={name} onInput={(e) => setName((e.currentTarget as HTMLInputElement).value)} />
              </label>
              <button class="clr-sign" type="submit" disabled={!!missing || busy}>
                {busy ? 'Filing...' : missing ?? 'Sign and submit to CEDA'}
              </button>
              {error && <p class="clr-error" role="alert">{error}</p>}
            </form>
          )}
        </section>
      </div>

      {file.signed && <Release file={file} setFile={setFile} idBase={idBase} />}
    </article>
  );
}

/** The download and what to do with it: the part a signed player came for. */
function Release({ file, setFile, idBase }: {
  file: VaultFile; setFile: (fn: (f: VaultFile) => VaultFile) => void; idBase: string;
}) {
  return (
    <section class="clr-release" aria-labelledby={`${idBase}-rel`}>
      <h2 id={`${idBase}-rel`} class="clr-release__title">Material released</h2>
      <div class="clr-file">
        {/* target="_top" keeps the site router from taking the click: it would render /api/... as a page (404). */}
        <a class="clr-download" href={vaultApi.downloadUrl(file.code)} target="_top" download={file.filename}
          onClick={() => setFile((f) => ({ ...f, downloadedAt: new Date().toISOString(), revised: false }))}>
          {file.revised ? 'Download revised file' : `Download ${file.filename}`}
        </a>
        <dl class="clr-facts">
          <dt>File</dt><dd><code>{file.filename}</code></dd>
          {file.bytes !== null && <><dt>Size</dt><dd>{fileSize(file.bytes)}</dd></>}
          {file.sha256 && <><dt>SHA-256</dt><dd><code class="clr-hash">{file.sha256}</code></dd></>}
          {file.uploadedAt && <><dt>{file.revised ? 'Revised' : 'Issued'}</dt><dd>{when(file.uploadedAt)}</dd></>}
          {file.downloadedAt && <><dt>Downloaded</dt><dd>{when(file.downloadedAt)}{file.revised && ' (old copy)'}</dd></>}
          {file.expiresAt && <><dt>Withdrawn</dt><dd>{when(file.expiresAt)}</dd></>}
        </dl>
      </div>
      <ol class="clr-steps">
        <li>Close Left 4 Dead.</li>
        <li>Put <code>{file.filename}</code> in{' '}
          <code>Steam/<wbr />steamapps/<wbr />common/<wbr />left 4 dead/<wbr />left4dead/<wbr />addons</code>.</li>
        <li>Start the game.</li>
      </ol>
      <p class="clr-plain">
        In plain English: if you want the surprise, do not open the file or share it before the test.
      </p>
      {(file.when || file.where) && (
        <p class="clr-when">
          {file.when && <>When: <strong>{file.when}</strong></>}
          {file.when && file.where && ' · '}
          {file.where && <>Where: <strong>{file.where}</strong></>}
        </p>
      )}
    </section>
  );
}

type Load =
  | { kind: 'loading' }
  | { kind: 'out' }
  | { kind: 'list'; files: VaultFile[] }
  | { kind: 'one'; file: VaultFile }
  | { kind: 'none' }
  | { kind: 'error' };

export function Clearance({ code, session }: { code?: string; session: Session }) {
  const [load, setLoad] = useState<Load>({ kind: 'loading' });
  const signedIn = session.kind === 'active';

  useEffect(() => {
    if (!signedIn) return;
    const ctrl = new AbortController();
    setLoad({ kind: 'loading' });
    (code ? vaultApi.one(code, ctrl.signal).then((r) => ({ kind: 'one', file: r.file }) as Load)
      : vaultApi.list(ctrl.signal).then((r) => ({ kind: 'list', files: r.files }) as Load))
      .then((l) => { if (!ctrl.signal.aborted) setLoad(l); })
      .catch((err) => {
        if (ctrl.signal.aborted) return;
        if (err instanceof ApiError && err.status === 404) setLoad({ kind: 'none' });
        else if (err instanceof ApiError && err.status === 401) setLoad({ kind: 'out' });
        else setLoad({ kind: 'error' });
      });
    return () => ctrl.abort();
  }, [code, signedIn]);

  const path = code ? `/clearance/${code}` : '/clearance';
  let body: preact.ComponentChildren;
  if (session.kind === 'loading') body = <p class="clr-wait">Checking credentials...</p>;
  else if (!signedIn) body = <Cover next={path} pending={session.kind === 'pending'} />;
  else if (load.kind === 'loading') body = <p class="clr-wait">Retrieving records...</p>;
  else if (load.kind === 'out') body = <Cover next={path} pending />;
  else if (load.kind === 'none') body = <NoRecord />;
  else if (load.kind === 'error') body = <Memo title="Records Unavailable" docno="Re: a filing problem"><p>The records office could not be reached. Try again in a minute.</p></Memo>;
  else if (load.kind === 'one') body = <><FileDoc initial={load.file} /><PageFooter /></>;
  else if (load.files.length === 0) body = <NothingForYou />;
  else body = <>{load.files.map((f) => <FileDoc key={f.code} initial={f} />)}<PageFooter /></>;

  return <div class="page clr-page">{body}</div>;
}

export default Clearance;
