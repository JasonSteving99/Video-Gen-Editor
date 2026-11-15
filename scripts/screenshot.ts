// Usage: tsx scripts/screenshot.ts <url> --out <file.png> [--width 1440] [--height 900] [--scale 2] [--wait-for <css selector>]
//        [--delay 800] [--full-page] [--timeout 30000] [--locate '["h1", "text=next tool result"]']
//
// Screenshots a web page with the studio's headless Chrome (the one Remotion renders with), driven over
// the DevTools protocol. Waits for the page's load event (or the timeout, so pages that never go quiet
// can't hang it), then for --wait-for, then --delay ms. Saves the full-resolution PNG to --out, untouched.
// Prints JSON: the file, its pixel size, the final URL, the HTTP status, the page title, the visible text
// (headings first), and for each --locate entry (a CSS selector, or text=... for the first visible element
// whose text contains it) the bounding box [x, y, w, h] in the saved file's pixels, or null.
import {spawn} from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {ensureBrowser} from '@remotion/renderer';

const [url, ...rest] = process.argv.slice(2);
const opt = (name: string) => {
  const i = rest.indexOf(`--${name}`);
  return i >= 0 ? rest[i + 1] : undefined;
};
const out = opt('out');
if (!url || !out) {
  console.error('Usage: screenshot.ts <url> --out <file.png> [--width 1440] [--height 900] [--scale 2] [--wait-for selector] [--delay 800] [--full-page] [--timeout 30000]');
  process.exit(2);
}
const width = Number(opt('width') ?? 1440);
const height = Number(opt('height') ?? 900);
const scale = Number(opt('scale') ?? 2);
const timeout = Number(opt('timeout') ?? 30000);
const delay = Number(opt('delay') ?? 800);
const waitFor = opt('wait-for');
const fullPage = rest.includes('--full-page');
const locate = JSON.parse(opt('locate') ?? '[]') as string[];
const TEXT_CHARS = 6000;

const fail = (message: string): never => {
  console.error(message);
  process.exit(1);
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const status = await ensureBrowser();
const chromePath = 'path' in status ? status.path : fail('The studio has no headless Chrome installed.');
const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'shot-'));
const chrome = spawn(
  chromePath,
  ['--headless', '--no-sandbox', '--disable-gpu', '--hide-scrollbars', '--mute-audio', '--no-first-run', `--user-data-dir=${profile}`, '--remote-debugging-port=0', 'about:blank'],
  {stdio: ['ignore', 'ignore', 'pipe']},
);
const cleanup = async () => {
  chrome.kill('SIGKILL');
  await fs.rm(profile, {recursive: true, force: true}).catch(() => {});
};
const hardStop = setTimeout(async () => {
  await cleanup();
  fail(`Timed out after ${Math.round((timeout + 20000) / 1000)}s.`);
}, timeout + 20000);

try {
  // Chrome prints its DevTools endpoint on stderr.
  const endpoint = await new Promise<string>((resolve, reject) => {
    let buffer = '';
    chrome.stderr.on('data', (d: Buffer) => {
      buffer += d.toString();
      const m = /DevTools listening on (ws:\/\/\S+)/.exec(buffer);
      if (m) resolve(m[1]);
    });
    chrome.on('exit', (code) => reject(new Error(`Chrome exited (${code}) before it was ready: ${buffer.slice(-500)}`)));
    setTimeout(() => reject(new Error('Chrome did not start within 20s.')), 20000);
  });

  const ws = new WebSocket(endpoint);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = () => reject(new Error('Could not connect to Chrome.'));
  });
  let nextId = 0;
  const pending = new Map<number, {resolve: (v: any) => void; reject: (e: Error) => void}>();
  const listeners = new Set<(msg: any) => void>();
  ws.onmessage = (event) => {
    const msg = JSON.parse(String(event.data));
    if (msg.id && pending.has(msg.id)) {
      const p = pending.get(msg.id)!;
      pending.delete(msg.id);
      if (msg.error) p.reject(new Error(msg.error.message));
      else p.resolve(msg.result);
    } else for (const l of listeners) l(msg);
  };
  let sessionId: string | undefined;
  const send = (method: string, params: object = {}) =>
    new Promise<any>((resolve, reject) => {
      const id = ++nextId;
      pending.set(id, {resolve, reject});
      ws.send(JSON.stringify({id, method, params, ...(sessionId && {sessionId})}));
    });

  const {targetId} = await send('Target.createTarget', {url: 'about:blank'});
  sessionId = (await send('Target.attachToTarget', {targetId, flatten: true})).sessionId;
  await send('Page.enable');
  await send('Emulation.setDeviceMetricsOverride', {width, height, deviceScaleFactor: scale, mobile: false});
  // Some sites serve a degraded page to "HeadlessChrome".
  const {userAgent} = await send('Browser.getVersion');
  await send('Emulation.setUserAgentOverride', {userAgent: String(userAgent).replace('HeadlessChrome', 'Chrome')});

  const loaded = new Promise<void>((resolve) => {
    listeners.add((msg) => msg.method === 'Page.loadEventFired' && msg.sessionId === sessionId && resolve());
  });
  const nav = await send('Page.navigate', {url});
  if (nav.errorText) throw new Error(`Could not load ${url}: ${nav.errorText}`);
  const loadedInTime = await Promise.race([loaded.then(() => true), sleep(timeout).then(() => false)]);

  if (waitFor) {
    const deadline = Date.now() + timeout;
    let found = false;
    while (!found && Date.now() < deadline) {
      const r = await send('Runtime.evaluate', {expression: `!!document.querySelector(${JSON.stringify(waitFor)})`, returnByValue: true});
      found = r.result?.value === true;
      if (!found) await sleep(250);
    }
    if (!found) throw new Error(`"${waitFor}" never appeared on ${url} within ${timeout / 1000}s.`);
  }
  await sleep(delay);

  let clip: object | undefined;
  if (fullPage) {
    const {cssContentSize} = await send('Page.getLayoutMetrics');
    clip = {x: 0, y: 0, width: Math.ceil(cssContentSize.width), height: Math.min(Math.ceil(cssContentSize.height), 16000), scale: 1};
  }
  const {data} = await send('Page.captureScreenshot', {format: 'png', ...(clip && {clip, captureBeyondViewport: true})});
  const evaluate = async (expression: string) => (await send('Runtime.evaluate', {expression, returnByValue: true})).result?.value;
  // What's on the page, for the model to quote and position from instead of reading the image.
  const page = await evaluate(`(() => {
    // Visible to a sighted reader: not display:none/hidden, and bigger than the 1px screen-reader-only trick.
    const visible = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 2 && r.height > 2 && s.visibility !== 'hidden' && s.display !== 'none' && s.clip !== 'rect(0px, 0px, 0px, 0px)'; };
    const norm = (t) => (t || '').replace(/\\s+/g, ' ').trim();
    const headings = [...document.querySelectorAll('h1, h2, h3')].filter(visible).map((h) => norm(h.innerText)).filter(Boolean);
    // The page's main content when it marks one (skips site navigation), else the whole body.
    const main = document.querySelector('main, [role=main]');
    const body = norm((main && main.innerText.trim() ? main : document.body || {innerText: ''}).innerText);
    const status = (performance.getEntriesByType('navigation')[0] || {}).responseStatus || null;
    return {title: document.title, url: location.href, status, headings, body: body.slice(0, ${TEXT_CHARS}),
            scrollX: window.scrollX, scrollY: window.scrollY};
  })()`);
  // Boxes in the saved file's pixels: CSS pixels times the device scale, from the capture's origin (the page's
  // top for --full-page, the viewport otherwise).
  const boxes: Record<string, number[] | null> = {};
  for (const query of locate) {
    const rect = await evaluate(`(() => {
      const q = ${JSON.stringify(query)};
      const visible = (r) => r && r.width > 0 && r.height > 0;
      if (q.startsWith('text=')) {
        const want = q.slice(5).replace(/\\s+/g, ' ').trim().toLowerCase();
        const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
        for (let n = walker.nextNode(); n; n = walker.nextNode()) {
          const text = n.textContent.replace(/\\s+/g, ' ').toLowerCase();
          const at = text.indexOf(want);
          if (at < 0) continue;
          // Map the match back onto the raw text node (whitespace runs collapsed above).
          const raw = n.textContent; let i = 0, start = -1, end = -1;
          const collapsed = []; for (; i < raw.length; i++) { if (/\\s/.test(raw[i]) && i > 0 && /\\s/.test(raw[i - 1])) continue; collapsed.push(i); }
          start = collapsed[at]; end = (collapsed[at + want.length - 1] ?? raw.length - 1) + 1;
          const range = document.createRange(); range.setStart(n, start); range.setEnd(n, end);
          const r = range.getBoundingClientRect();
          if (visible(r)) return {x: r.x, y: r.y, w: r.width, h: r.height};
        }
        // The text spans several nodes: the smallest visible element containing all of it.
        let best = null;
        for (const el of document.body.querySelectorAll('*')) {
          if (!el.innerText || !el.innerText.replace(/\\s+/g, ' ').toLowerCase().includes(want)) continue;
          const r = el.getBoundingClientRect();
          if (visible(r) && (!best || r.width * r.height < best.width * best.height)) best = r;
        }
        return best ? {x: best.x, y: best.y, w: best.width, h: best.height} : null;
      }
      for (const el of document.querySelectorAll(q)) {
        const r = el.getBoundingClientRect();
        if (visible(r)) return {x: r.x, y: r.y, w: r.width, h: r.height};
      }
      return null;
    })()`).catch(() => null);
    const sx = fullPage ? page?.scrollX ?? 0 : 0;
    const sy = fullPage ? page?.scrollY ?? 0 : 0;
    boxes[query] = rect ? [rect.x + sx, rect.y + sy, rect.w, rect.h].map((v: number) => Math.round(v * scale)) : null;
  }
  const file = path.resolve(out);
  await fs.mkdir(path.dirname(file), {recursive: true});
  const png = Buffer.from(data, 'base64');
  await fs.writeFile(file, png);
  ws.close();
  console.log(
    JSON.stringify({
      file: out,
      pixels: [png.readUInt32BE(16), png.readUInt32BE(20)],
      viewport: `${width}x${height} at ${scale}x`,
      fullPage,
      url: page?.url ?? url,
      status: page?.status ?? null,
      title: page?.title ?? '',
      headings: page?.headings ?? [],
      text: page?.body ?? '',
      locate: boxes,
      ...(loadedInTime ? {} : {note: `The page never finished loading within ${timeout / 1000}s; captured what had rendered.`}),
    }),
  );
} catch (e) {
  await cleanup();
  fail((e as Error).message);
}
clearTimeout(hardStop);
await cleanup();
process.exit(0);
