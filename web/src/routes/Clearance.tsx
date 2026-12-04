import { useState } from 'preact/hooks';
import './clearance.css';

/**
 * Unlisted playtest download page (/clearance/0x686167), dressed as a
 * classified CEDA memo with a joke NDA the visitor "signs" before the download
 * unlocks. Nothing links here; the owner hands the URL out for an in-house
 * scrim. src/seo.ts serves it noindex.
 *
 * Keep every word on this page (and in this file) free of any hint of what the
 * package contains: players are meant to find out in the match.
 *
 * Nothing is sent to the server. Signing only sets a flag (and the typed name)
 * in this browser's localStorage, wrapped in try/catch.
 */

// ---------------------------------------------------------------------------
// RELEASE CONSTANTS: the only lines to change when the file goes up.
// Upload with scripts/upload-asset.ts, then paste the URL it prints, the exact
// byte count (stat -c%s) and the sha256sum here. An empty URL keeps the button
// in its "not yet released" state.
// ---------------------------------------------------------------------------
export const PACKAGE_FILENAME = 'test_0x686167.vpk';
export const PACKAGE_URL = '';
export const PACKAGE_BYTES: number | null = null;
export const PACKAGE_SHA256 = '';
/** Scrim time and server, shown under the download when set. Empty renders nothing. */
export const SCRIM_WHEN = '';
export const SCRIM_WHERE = '';
// ---------------------------------------------------------------------------

export interface Release {
  url: string;
  bytes: number | null;
  sha256: string;
  when: string;
  where: string;
}

const RELEASE: Release = {
  url: PACKAGE_URL, bytes: PACKAGE_BYTES, sha256: PACKAGE_SHA256, when: SCRIM_WHEN, where: SCRIM_WHERE,
};

export const CLEARANCE_STORE_KEY = 'clearance-0x686167';

interface Signed { name: string }

function readSigned(): Signed | null {
  try {
    const v = JSON.parse(localStorage.getItem(CLEARANCE_STORE_KEY) ?? 'null');
    return v && typeof v === 'object' && typeof v.name === 'string' ? { name: v.name } : null;
  } catch { return null; }
}

function writeSigned(v: Signed | null): void {
  try {
    if (v) localStorage.setItem(CLEARANCE_STORE_KEY, JSON.stringify(v));
    else localStorage.removeItem(CLEARANCE_STORE_KEY);
  } catch { /* private window: the page still works, it just forgets */ }
}

export function fileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} bytes`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(kb < 10 ? 1 : 0)} KB`;
  return `${(kb / 1024).toFixed(1)} MB`;
}

/** A black bar. The text under it is filler, never anything real. */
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

const CLAUSES: { id: string; text: preact.ComponentChildren }[] = [
  {
    id: 'tell',
    text: <>I will not describe the contents of File 0x686167 to teammates, opponents,
      spectators, casters, my Discord, my mother, or any survivor, immune or otherwise.
      This includes voice chat, text chat, interpretive dance and meaningful looks.</>,
  },
  {
    id: 'peek',
    text: <>I will not open, unpack, inspect or "just take a quick look at" the material
      before the scrim, and I will not pass it to anyone who has not signed Form CEDA-7.</>,
  },
  {
    id: 'all',
    text: <>I have read none of this and agree to all of it.</>,
  },
];

export function Clearance({ release = RELEASE }: { release?: Release } = {}) {
  const [signed, setSigned] = useState<Signed | null>(() => readSigned());
  const [ticks, setTicks] = useState<Record<string, boolean>>({});
  const [name, setName] = useState('');
  const [justSigned, setJustSigned] = useState(false);

  const ready = CLAUSES.every((c) => ticks[c.id]) && name.trim().length > 0;

  const sign = (e: Event) => {
    e.preventDefault();
    if (!ready) return;
    const v = { name: name.trim().slice(0, 60) };
    writeSigned(v);
    setSigned(v);
    setJustSigned(true);
  };
  const unsign = () => {
    writeSigned(null);
    setSigned(null);
    setTicks({});
    setName('');
    setJustSigned(false);
  };

  return (
    <div class="page clr-page">
      <article class="clr-doc" aria-label="Document CEDA-GF-0x686167">
        <p class="clr-banner">Classified &middot; Survivor eyes only &middot; Do not photocopy, fax or lick</p>

        <header class="clr-head">
          <Seal />
          <div class="clr-head__text">
            <p class="clr-agency">Civil Emergency and Defense Agency</p>
            <p class="clr-office">Office of Outbreak Paperwork, Sub-basement&nbsp;3</p>
            <h1 class="clr-title">Release of Controlled Material</h1>
            <p class="clr-docno">Document No. CEDA-GF/0x686167-B &middot; Copy <Bar w={3} /> of <Bar w={3} /></p>
          </div>
          <span class="clr-stamp clr-stamp--classified" aria-hidden="true">Classified</span>
        </header>

        <dl class="clr-memo">
          <dt>To</dt><dd>Field personnel of the Riverside evacuation effort (you)</dd>
          <dt>From</dt><dd>Directorate of <Bar w={9} /> Affairs</dd>
          <dt>Re</dt><dd>File 0x686167 ("the material")</dd>
          <dt>Date</dt><dd>Day <Bar w={3} /> of the situation, which is under control</dd>
        </dl>

        <section class="clr-body">
          <p>
            1. Under Emergency Directive 4-D (subsection: Probably Fine), CEDA is releasing File
            0x686167 to a limited number of field personnel for a controlled evaluation exercise,
            hereafter "the scrim".
          </p>
          <p>
            2. The contents of the file are <Bar w={14} />. Personnel who have evaluated the
            material describe it as "<Bar w={8} />" and "wait, what?" CEDA has no further comment
            at this time, or at any time.
          </p>
          <p>
            3. CEDA reminds all personnel that there is no cause for alarm. Remain calm. Panic is
            reserved for authorized staff, who are currently <Bar w={10} />.
          </p>
          <p>
            4. Before the material can be released, personnel must complete Form CEDA-7 below.
            Please use a pen. We do not have a pen.
          </p>
        </section>

        <section class="clr-nda" aria-labelledby="clr-nda-title">
          <h2 id="clr-nda-title" class="clr-nda__title">Form CEDA-7: Non-Disclosure Agreement</h2>
          <p class="clr-nda__sub">(Survivor edition. Supersedes Form CEDA-6, which was lost in the evacuation.)</p>

          {signed ? (
            <div class="clr-signed">
              <p>Signed by <span class="clr-sig clr-sig--done">{signed.name}</span>, who agreed to all of it.</p>
              <span class={`clr-stamp clr-stamp--cleared${justSigned ? ' is-fresh' : ''}`} aria-hidden="true">Cleared</span>
            </div>
          ) : (
            <form class="clr-form" onSubmit={sign}>
              <p>I, the undersigned survivor, immune or otherwise, agree that:</p>
              <ol class="clr-clauses">
                {CLAUSES.map((c) => (
                  <li key={c.id}>
                    <label class="clr-clause">
                      <input type="checkbox" checked={!!ticks[c.id]}
                        onChange={(e) => {
                          const on = (e.currentTarget as HTMLInputElement).checked;
                          setTicks((t) => ({ ...t, [c.id]: on }));
                        }} />
                      <span>{c.text}</span>
                    </label>
                  </li>
                ))}
              </ol>
              <ol class="clr-fine" start={4}>
                <li>A spoiler of any size will result in reassignment to evacuation-centre latrine
                  duty, followed by being left outside the next safe room. The door will be closed.
                  It will not be opened. We will hear you knocking.</li>
                <li>CEDA's total liability for anything is one (1) bottle of pain pills, expired.</li>
                <li>Should any clause above be found unenforceable, it will be enforced anyway, by
                  Bill.</li>
                <li>This agreement survives the end of the world, which is not happening.</li>
              </ol>
              <label class="clr-sigline">
                <span class="clr-sigline__label">Survivor signature (type your name)</span>
                <input class="clr-sig" type="text" maxLength={60} autoComplete="off" spellcheck={false}
                  value={name} onInput={(e) => setName((e.currentTarget as HTMLInputElement).value)} />
              </label>
              <button class="clr-sign" type="submit" disabled={!ready}>
                {ready ? 'Sign and submit to CEDA' : 'Tick every box and sign to continue'}
              </button>
            </form>
          )}
        </section>

        {signed && (
          <section class="clr-release" aria-labelledby="clr-release-title">
            <h2 id="clr-release-title" class="clr-release__title">Material released</h2>
            <div class="clr-file">
              {release.url ? (
                <a class="clr-download" href={release.url} download={PACKAGE_FILENAME}>
                  Download {PACKAGE_FILENAME}
                </a>
              ) : (
                <button class="clr-download" type="button" disabled>Not yet released</button>
              )}
              <dl class="clr-facts">
                <dt>File</dt><dd><code>{PACKAGE_FILENAME}</code></dd>
                <dt>Size</dt><dd>{release.bytes !== null ? fileSize(release.bytes) : 'with the release'}</dd>
                <dt>SHA-256</dt><dd><code class="clr-hash">{release.sha256 || 'with the release'}</code></dd>
              </dl>
            </div>
            <ol class="clr-steps">
              <li>Close Left 4 Dead.</li>
              <li>Put <code>{PACKAGE_FILENAME}</code> in{' '}
                <code>Steam/<wbr />steamapps/<wbr />common/<wbr />left 4 dead/<wbr />left4dead/<wbr />addons</code>.</li>
              <li>Start the game.</li>
            </ol>
            <p class="clr-plain">
              In plain English: if you want the surprise, do not open the file or share it before the scrim.
            </p>
            {(release.when || release.where) && (
              <p class="clr-when">
                {release.when && <>When: <strong>{release.when}</strong></>}
                {release.when && release.where && ' · '}
                {release.where && <>Where: <strong>{release.where}</strong></>}
              </p>
            )}
            <button class="clr-unsign" type="button" onClick={unsign}>Shred my form</button>
          </section>
        )}

        <footer class="clr-foot">
          This page is a gag for a Riverside community playtest. CEDA is the made-up agency from
          Left 4 Dead, nothing here is a real agreement, and nothing you type is sent anywhere:
          only this browser remembers that you signed.
        </footer>
      </article>
    </div>
  );
}

export default Clearance;
