// Renders the health-run scoring Discord cards (web/src/components/scoring/DiscordCard.tsx)
// as 1600 x 900 PNGs. Steps and checks: docs/scoring-discord-card.md.
//
//   npx tsx --tsconfig web/tsconfig.json scripts/scoring-discord-card.tsx <out.png>
//       card 1 (the overview) only, as before
//   npx tsx --tsconfig web/tsconfig.json scripts/scoring-discord-card.tsx --set <dir>
//       all four cards: <dir>/health-run-scoring-discord-1.png .. -4.png, a
//       550 px wide preview of each (-N-550.png, about how Discord shows it on a
//       phone), and card 1 again as <dir>/health-run-scoring-discord.png
//
// Each card is rendered with Preact into a happy-dom document (no browser
// build, no site route), wrapped in a static page with the site's own CSS
// inlined, and screenshotted by headless Chrome over the DevTools protocol.
// Chrome needs the network for the site's Google fonts.
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Window } from 'happy-dom';
import { h, render, type FunctionComponent } from 'preact';

const args = process.argv.slice(2);
const setDir = args[0] === '--set' ? args[1] : null;
const single = setDir ? null : args[0];
if (!setDir && !single) {
  console.error('usage: scoring-discord-card.tsx <out.png> | --set <dir>');
  process.exit(2);
}

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const win = new Window();
(globalThis as unknown as { document: unknown }).document = win.document;
const { DISCORD_CARDS } = await import('../web/src/components/scoring/DiscordCard');

const tokens = readFileSync(join(root, 'web/src/styles/tokens.css'), 'utf8');
const app = readFileSync(join(root, 'web/src/styles/app.css'), 'utf8').replace(/@import\s+['"][^'"]+['"];/g, '');
function pageFor(card: FunctionComponent): string {
  const host = win.document.createElement('div');
  render(h(card, {}), host as unknown as Element);
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<link href="https://fonts.googleapis.com/css2?family=Anton&family=Oswald:wght@400;500;600&family=IBM+Plex+Sans:wght@400;500;600&display=swap" rel="stylesheet">
<style>${tokens}\n${app}\nhtml, body { margin: 0; width: 1600px; height: 900px; overflow: hidden; background: #0b0908; }</style>
</head><body>${host.innerHTML}</body></html>`;
}

const jobs: { card: FunctionComponent; outs: string[]; preview: string | null }[] = setDir
  ? DISCORD_CARDS.map((card, i) => ({
    card: card as FunctionComponent,
    outs: [join(setDir, `health-run-scoring-discord-${i + 1}.png`), ...(i === 0 ? [join(setDir, 'health-run-scoring-discord.png')] : [])],
    preview: join(setDir, `health-run-scoring-discord-${i + 1}-550.png`),
  }))
  : [{ card: DISCORD_CARDS[0] as FunctionComponent, outs: [single!], preview: null }];
if (setDir) mkdirSync(setDir, { recursive: true });

const dir = mkdtempSync(join(tmpdir(), 'scoring-card-'));
const PORT = 9300 + Math.floor(Math.random() * 600);
const chrome = spawn('google-chrome-stable', ['--headless=new', `--remote-debugging-port=${PORT}`,
  `--user-data-dir=${join(dir, 'profile')}`, '--no-first-run', '--hide-scrollbars', 'about:blank'], { stdio: 'ignore' });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let ws: WebSocket | null = null;
let bad = false;
try {
  for (let i = 0; i < 40; i++) {
    try { await fetch(`http://localhost:${PORT}/json/version`); break; } catch { await sleep(250); }
  }
  const target = ((await (await fetch(`http://localhost:${PORT}/json`)).json()) as { type: string; webSocketDebuggerUrl: string }[])
    .find((t) => t.type === 'page')!;
  const sock = new WebSocket(target.webSocketDebuggerUrl);
  ws = sock;
  await new Promise((r) => { sock.onopen = r; });
  let id = 0;
  const pending = new Map<number, (m: { result?: unknown; error?: unknown }) => void>();
  sock.onmessage = (e) => { const m = JSON.parse(String(e.data)); if (m.id && pending.has(m.id)) pending.get(m.id)!(m); };
  const send = <T = unknown>(method: string, params: object = {}): Promise<T> => {
    const i = ++id;
    sock.send(JSON.stringify({ id: i, method, params }));
    return new Promise((res, rej) => pending.set(i, (m) => (m.error ? rej(new Error(JSON.stringify(m.error))) : res(m.result as T))));
  };
  const evaluate = async (expression: string) =>
    (await send<{ result: { value: string } }>('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })).result.value;
  await send('Page.enable');
  await send('Emulation.setDeviceMetricsOverride', { width: 1600, height: 900, deviceScaleFactor: 1, mobile: false });

  for (const [n, job] of jobs.entries()) {
    const page = join(dir, `card-${n + 1}.html`);
    writeFileSync(page, pageFor(job.card));
    await send('Page.navigate', { url: `file://${page}` });
    await sleep(1200);
    await evaluate('document.fonts.ready.then(() => "")');
    const missing = await evaluate(`['Anton','Oswald','IBM Plex Sans'].filter((f) => !document.fonts.check('40px "' + f + '"')).join(',')`);
    if (missing) console.warn(`fonts not loaded (no network?): ${missing}`);
    // The card clips at its edges: say so if a longer number or label pushed
    // anything past them (or into the 80 px side margins).
    const fit = await evaluate(`(() => { const c = document.querySelector('.dcard'); const over = [...c.querySelectorAll('*')].filter((e) => { const r = e.getBoundingClientRect(); return r.width > 0 && (r.bottom > 900.5 || r.right > 1520.5 || r.left < 79.5); }).map((e) => e.className || e.tagName); const body = c.querySelector('.dcard__pbody'); if (body && body.scrollHeight > body.clientHeight + 1) over.push('dcard__pbody: ' + (body.scrollHeight - body.clientHeight) + 'px too tall'); return JSON.stringify({ height: c.scrollHeight, overflow: over.slice(0, 6) }); })()`);
    console.log(`card ${n + 1} layout: ${fit}`);
    if (!fit.includes('"height":900,') || !fit.includes('"overflow":[]')) bad = true;
    const full = await send<{ data: string }>('Page.captureScreenshot', { format: 'png', clip: { x: 0, y: 0, width: 1600, height: 900, scale: 1 } });
    for (const out of job.outs) { writeFileSync(out, Buffer.from(full.data, 'base64')); console.log(`wrote ${out}`); }
    if (job.preview) {
      const small = await send<{ data: string }>('Page.captureScreenshot', { format: 'png', clip: { x: 0, y: 0, width: 1600, height: 900, scale: 550 / 1600 } });
      writeFileSync(job.preview, Buffer.from(small.data, 'base64'));
      console.log(`wrote ${job.preview}`);
    }
  }
} finally {
  try { ws?.close(); } catch { /* closing */ }
  chrome.kill();
  await sleep(300);
  rmSync(dir, { recursive: true, force: true });
}
if (bad) { console.error('a card spills past its edges: see the layout lines above'); process.exitCode = 1; }
