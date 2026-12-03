// Renders the health-run scoring Discord still (web/src/components/scoring/DiscordCard.tsx)
// to a 1600 x 900 PNG. Steps and checks: docs/scoring-discord-card.md.
//
//   npx tsx --tsconfig web/tsconfig.json scripts/scoring-discord-card.tsx <out.png>
//
// The card is rendered with Preact into a happy-dom document (no browser
// build, no site route), wrapped in a static page with the site's own CSS
// inlined, and screenshotted by headless Chrome over the DevTools protocol.
// Chrome needs the network for the site's Google fonts.
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Window } from 'happy-dom';
import { h, render } from 'preact';

const out = process.argv[2];
if (!out) {
  console.error('usage: scoring-discord-card.tsx <out.png> [--html <out.html>]');
  process.exit(2);
}
const htmlOut = process.argv[3] === '--html' ? process.argv[4] : null;

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const win = new Window();
(globalThis as unknown as { document: unknown }).document = win.document;
const { DiscordCard } = await import('../web/src/components/scoring/DiscordCard');
const host = win.document.createElement('div');
render(h(DiscordCard, {}), host as unknown as Element);
const body = host.innerHTML;

const tokens = readFileSync(join(root, 'web/src/styles/tokens.css'), 'utf8');
const app = readFileSync(join(root, 'web/src/styles/app.css'), 'utf8').replace(/@import\s+['"][^'"]+['"];/g, '');
const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<link href="https://fonts.googleapis.com/css2?family=Anton&family=Oswald:wght@400;500;600&family=IBM+Plex+Sans:wght@400;500;600&display=swap" rel="stylesheet">
<style>${tokens}\n${app}\nhtml, body { margin: 0; width: 1600px; height: 900px; overflow: hidden; background: #0b0908; }</style>
</head><body>${body}</body></html>`;

const dir = mkdtempSync(join(tmpdir(), 'scoring-card-'));
const page = join(dir, 'card.html');
writeFileSync(page, html);
if (htmlOut) writeFileSync(htmlOut, html);

const PORT = 9300 + Math.floor(Math.random() * 600);
const chrome = spawn('google-chrome-stable', ['--headless=new', `--remote-debugging-port=${PORT}`,
  `--user-data-dir=${join(dir, 'profile')}`, '--no-first-run', '--hide-scrollbars', 'about:blank'], { stdio: 'ignore' });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let ws: WebSocket | null = null;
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
  await send('Page.enable');
  await send('Emulation.setDeviceMetricsOverride', { width: 1600, height: 900, deviceScaleFactor: 1, mobile: false });
  await send('Page.navigate', { url: `file://${page}` });
  await sleep(1500);
  await send('Runtime.evaluate', { expression: 'document.fonts.ready', awaitPromise: true });
  const fonts = await send<{ result: { value: string } }>('Runtime.evaluate', {
    expression: `['Anton','Oswald','IBM Plex Sans'].filter((f) => !document.fonts.check('40px "' + f + '"')).join(',')`, returnByValue: true,
  });
  if (fonts.result.value) console.warn(`fonts not loaded (no network?): ${fonts.result.value}`);
  // The card clips at 900: say so if a longer number or label pushed it over.
  const fit = await send<{ result: { value: string } }>('Runtime.evaluate', {
    expression: `(() => { const c = document.querySelector('.dcard'); const bad = [...c.querySelectorAll('*')].filter((e) => { const r = e.getBoundingClientRect(); return r.bottom > 900.5 || r.right > 1600.5; }).map((e) => e.className); return JSON.stringify({ height: c.scrollHeight, overflow: bad.slice(0, 5) }); })()`,
    returnByValue: true,
  });
  console.log(`layout: ${fit.result.value}`);
  const shot = await send<{ data: string }>('Page.captureScreenshot', { format: 'png', clip: { x: 0, y: 0, width: 1600, height: 900, scale: 1 } });
  writeFileSync(out, Buffer.from(shot.data, 'base64'));
  console.log(`wrote ${out}`);
} finally {
  try { ws?.close(); } catch { /* closing */ }
  chrome.kill();
  await sleep(300);
  rmSync(dir, { recursive: true, force: true });
}
