// Loads the real unpacked extension into Chromium and checks that figure images travel with the tutor question:
// service worker downloads + shrinks an <img> to JPEG, SVG/canvas fall back to a cropped screenshot, a figure that cannot be read
// says "Figure not sent" and the question still goes out as text, and no image is ever stored. The AI runner is a stub that records its input.
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import zlib from 'node:zlib';
import assert from 'node:assert/strict';
import { createApp } from '../server/app.js';
import { AnkiClient } from '../server/engine/anki.js';

const { chromium } = createRequire(import.meta.url)('playwright');
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'extfig-'));
const vaultDir = fs.mkdtempSync(path.join(os.tmpdir(), 'extfig-vault-'));
fs.cpSync(path.resolve('vault'), vaultDir, { recursive: true });
const aiRequests = [];
let failImages = false, figBroken = false;
const claude = {
  run: async ({ system, prompt, model, onText, images }) => {
    aiRequests.push({ system, prompt, model, images });
    if (images?.length && failImages) throw Object.assign(new Error('could not process image'), { code: 'claude_error' });
    onText?.('Stub tutor answer.');
    return { text: 'Stub tutor answer.', model, usage: { input_tokens: 1, output_tokens: 3 }, firstTokenMs: 1 };
  },
  status: async () => ({ installed: true, version: 'stub', signed_in: true, error: null }),
};
const app = createApp({ dataDir, vaultDir, anki: new AnkiClient('http://x', async () => ({ ok: true, json: async () => ({ result: 1, error: null }) })), claude });
await new Promise(r => app.server.listen(4317, '127.0.0.1', r));

// A synthetic 240x180 PNG (a gradient) built here, so no copyrighted figure is needed.
const figPng = (() => {
  const w = 240, h = 180, raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const o = y * (w * 3 + 1) + 1 + x * 3; raw[o] = x; raw[o + 1] = y; raw[o + 2] = 128; }
  const crcT = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = b => { let c = ~0; for (const x of b) c = crcT[(c ^ x) & 255] ^ (c >>> 8); return ~c >>> 0; };
  const chunk = (t, d) => { const b = Buffer.concat([Buffer.from(t), d]), l = Buffer.alloc(4), c = Buffer.alloc(4); l.writeUInt32BE(d.length); c.writeUInt32BE(crc(b)); return Buffer.concat([l, b, c]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
})();
const FIG_Q = fig => `<!doctype html><title>Figure question</title><body><main><p>Question Id: 61001</p><p>Based on Figure 1, which statement best describes the invented trend across the three runs shown?</p>${fig}
<ul><li>A. Rate rises steadily with each run</li><li>B. Rate falls steadily with each run</li><li>C. Rate stays constant across runs</li><li>D. Rate cannot be determined from the figure</li></ul></main></body>`;
const SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="240" height="180"><rect width="240" height="180" fill="#36c"/><circle cx="120" cy="90" r="60" fill="#fc3"/></svg>';
const site = http.createServer((req, res) => {
  const html = body => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(body); };
  if (req.url === '/fig.png') { if (figBroken && req.headers['sec-fetch-dest'] !== 'image') { res.writeHead(404); return res.end('nope'); } res.writeHead(200, { 'content-type': 'image/png' }); return res.end(figPng); }
  if (req.url === '/fig.svg') { res.writeHead(200, { 'content-type': 'image/svg+xml' }); return res.end(SVG); }
  if (req.url === '/figq') return html(FIG_Q('<img alt="Line graph of invented rate" width="240" height="180" src="/fig.png">'));
  if (req.url === '/figq-svg') return html(FIG_Q('<img alt="Invented diagram" width="240" height="180" src="/fig.svg">'));
  if (req.url === '/figq-far') return html(FIG_Q('<div style="height:4000px"></div><img alt="Far graph" width="240" height="180" src="/fig.png">'));
  if (req.url === '/figq-canvas') return html(FIG_Q('<canvas id="c" width="240" height="180"></canvas><script>const g=document.getElementById("c").getContext("2d");g.fillStyle="#c33";g.fillRect(0,0,240,180)</script>'));
  html('<!doctype html><title>Other</title><p>blank</p>');
});
await new Promise(r => site.listen(0, '127.0.0.1', r));

const userDir = fs.mkdtempSync(path.join(os.tmpdir(), 'extfig-profile-'));
const ext = path.resolve('extension');
const ctx = await chromium.launchPersistentContext(userDir, { channel: 'chromium', headless: true, args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`] });
let passed = 0;
const step = async (n, fn) => { await fn(); passed++; console.log('ok -', n); };
const jpegOk = im => im.media_type === 'image/jpeg' && Buffer.from(im.data, 'base64').subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]));
try {
  let [sw] = ctx.serviceWorkers(); if (!sw) sw = await ctx.waitForEvent('serviceworker');
  const id = new URL(sw.url()).host;
  const sitePage = await ctx.newPage();
  const panel = await ctx.newPage();
  await panel.goto(`chrome-extension://${id}/sidepanel.html`);
  await panel.fill('#key', app.token); await panel.click('#save'); await panel.waitForSelector('#status.ok');
  const focusSite = () => panel.evaluate(async () => { const [t] = await chrome.tabs.query({ url: 'http://127.0.0.1/*' }); await chrome.tabs.update(t.id, { active: true }); });
  const show = async url => {
    await sitePage.goto(`http://127.0.0.1:${site.address().port}${url}`); await focusSite();
    await panel.click('#reread'); await panel.waitForSelector('.fact:has-text("ID 61001")');
  };
  const ask = async (url, q) => {
    await show(url);
    await panel.click('.tabs button[data-tab=tutor]'); await panel.fill('#ask', q);
    const before = aiRequests.length; await panel.click('#asktutor');
    await panel.waitForFunction(() => /Stub tutor answer/.test(document.getElementById('answer').textContent), null, { timeout: 20000 });
    return aiRequests.slice(before);
  };

  await step('an <img> figure is downloaded by the service worker, shrunk and sent as a JPEG; full choice text is in the prompt', async () => {
    const [sent] = await ask('/figq', 'What does Figure 1 show?');
    assert.equal(sent.images?.length, 1, 'one figure image reaches the AI call');
    assert.ok(jpegOk(sent.images[0]), 'JPEG base64');
    const n = Buffer.from(sent.images[0].data, 'base64').length; assert.ok(n > 200 && n < 4 * 1048576, `size ${n}`);
    assert.match(sent.prompt, /1 figure image is attached/);
    for (const c of ['A. Rate rises steadily with each run', 'B. Rate falls steadily with each run', 'C. Rate stays constant across runs', 'D. Rate cannot be determined from the figure']) assert.ok(sent.prompt.includes(c), `choice missing: ${c}`);
    assert.ok(!/Figure not sent/.test(await panel.locator('#answer').innerText()));
    assert.ok(!JSON.stringify(app.db.prepare('SELECT * FROM tutor_message').all()).includes(sent.images[0].data.slice(0, 40)), 'image never stored');
  });
  await step('an SVG figure falls back to a cropped screenshot of the visible tab', async () => {
    const [sent] = await ask('/figq-svg', 'Explain the diagram');
    assert.equal(sent.images?.length, 1, 'screenshot fallback produced an image'); assert.ok(jpegOk(sent.images[0]));
  });
  await step('a <canvas> figure is captured from the screen too', async () => {
    const [sent] = await ask('/figq-canvas', 'Explain the plot');
    assert.equal(sent.images?.length, 1); assert.ok(jpegOk(sent.images[0]));
  });
  await step('a figure that cannot be read says "Figure not sent" and the question still goes out as text', async () => {
    figBroken = true;
    await show('/figq-far'); // download fails (404) and the figure is far below the visible part: no screenshot either
    await panel.click('.tabs button[data-tab=tutor]'); await panel.fill('#ask', 'Figure 1 please');
    const before = aiRequests.length; await panel.click('#asktutor');
    await panel.waitForFunction(() => /Figure not sent/.test(document.getElementById('answer').textContent), null, { timeout: 20000 });
    assert.equal(aiRequests.length, before + 1); assert.ok(!aiRequests.at(-1).images?.length, 'text-only');
    assert.match(await panel.locator('#answer').innerText(), /Answered from the page text only/);
    figBroken = false;
  });
  await step('when the AI call with the image fails, the app retries text-only and the panel says "Figure not sent"', async () => {
    failImages = true;
    const sent = await ask('/figq', 'Describe Figure 1 again');
    failImages = false;
    assert.equal(sent.length, 2, 'image call then text-only retry'); assert.ok(sent[0].images?.length && !sent[1].images);
    assert.match(await panel.locator('#answer').innerText(), /Figure not sent[\s\S]*could not process image/);
  });
  console.log(`\n${passed} figure steps passed`);
} finally { await ctx.close(); app.server.close(); site.close(); app.stopSync?.(); }
