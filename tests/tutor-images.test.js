// Figure images for the tutor: CLI args and stdin shape, validation, and that pictures are never stored.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { runClaude, buildArgs, buildShellArgs, normalizeImages, userMessageLine, SAFE_FLAGS, MAX_IMAGE_BYTES } from '../server/engine/claude.js';
import { askTutor } from '../server/engine/tutor.js';
import { openDb } from '../server/db.js';
import { seedCurriculum } from '../server/engine/curriculum.js';

const SAMPLE = fs.readFileSync(path.resolve('tests/fixtures/claude-stream.jsonl'), 'utf8');
function fakeSpawn(script) {
  const calls = [];
  const spawnImpl = (bin, args, opts) => {
    const child = new EventEmitter(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
    let stdin = ''; child.stdin = new PassThrough(); child.stdin.on('data', d => { stdin += d; });
    child.kill = () => {}; calls.push({ bin, args, opts, get stdin() { return stdin; } });
    child.stdin.on('end', () => script(child));
    return child;
  };
  return { spawnImpl, calls };
}
const emit = (child, out, code = 0) => { child.stdout.end(out); child.stderr.end(); setImmediate(() => child.emit('close', code)); };
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(40, 7)]).toString('base64');
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(40, 1)]).toString('base64');
const img = (data = JPEG, media_type = 'image/jpeg') => ({ media_type, data });

test('buildArgs: images switch stdin to stream-json, keep stream output and every safe flag', () => {
  const plain = buildArgs({ model: 'haiku', system: 's' });
  assert.ok(!plain.includes('--input-format'));
  const a = buildArgs({ model: 'haiku', system: 's', images: true });
  assert.equal(a[a.indexOf('--input-format') + 1], 'stream-json');
  assert.equal(a[a.indexOf('--output-format') + 1], 'stream-json'); assert.ok(a.includes('--verbose'));
  for (let i = 0; i < SAFE_FLAGS.length; i++) assert.equal(a[a.indexOf(SAFE_FLAGS[0]) + i], SAFE_FLAGS[i], 'SAFE_FLAGS intact');
  assert.equal(a[a.indexOf('--tools') + 1], '');
  // the non-stream json path cannot carry images: it is upgraded to stream
  const j = buildArgs({ stream: false, images: true });
  assert.equal(j[j.indexOf('--output-format') + 1], 'stream-json');
  assert.equal(buildArgs({ stream: false })[buildArgs({ stream: false }).indexOf('--output-format') + 1], 'json');
});

test('buildShellArgs: images add --input-format with the constant flags only', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shellimg-'));
  const a = buildShellArgs({ model: 'haiku', system: 'S "x"', dir, images: true });
  assert.equal(a[a.indexOf('--input-format') + 1], 'stream-json'); assert.equal(a[a.indexOf('--output-format') + 1], 'stream-json');
  assert.equal(a[a.indexOf('--tools') + 1], '""');
  assert.ok(!buildShellArgs({ model: 'haiku', dir }).includes('--input-format'));
  fs.rmSync(dir, { recursive: true });
});

test('runClaude with images: one stream-json user line on stdin, images first, text last; no image bytes in argv', async () => {
  const { spawnImpl, calls } = fakeSpawn(c => emit(c, SAMPLE));
  await runClaude({ model: 'haiku', system: 'S', prompt: 'Explain Figure 1', images: [img(), img(PNG, 'image/png')], spawnImpl, bin: 'claude' });
  const [c] = calls;
  assert.ok(c.args.includes('--input-format'));
  assert.ok(!c.args.join(' ').includes(JPEG.slice(0, 20)));
  assert.ok(c.stdin.endsWith('\n') && c.stdin.trim().split('\n').length === 1, 'exactly one JSON line');
  const m = JSON.parse(c.stdin);
  assert.equal(m.type, 'user'); assert.equal(m.message.role, 'user');
  assert.deepEqual(m.message.content[0], { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: JPEG } });
  assert.equal(m.message.content[1].source.media_type, 'image/png');
  assert.deepEqual(m.message.content[2], { type: 'text', text: 'Explain Figure 1' });
  // without images: unchanged plain-text stdin
  const f = fakeSpawn(x => emit(x, SAMPLE));
  await runClaude({ prompt: 'plain', spawnImpl: f.spawnImpl });
  assert.equal(f.calls[0].stdin, 'plain'); assert.ok(!f.calls[0].args.includes('--input-format'));
  assert.equal(userMessageLine('t', []).trim(), JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: 't' }] } }));
});

test('runClaude with images through the Windows shim: stdin line, constant args', async () => {
  const { spawnImpl, calls } = fakeSpawn(c => emit(c, SAMPLE));
  await runClaude({ system: 'S', prompt: 'p "q" & r', images: [img()], spawnImpl, bin: 'C:\\n\\claude.cmd', shell: true, platform: 'linux' });
  const c = calls[0];
  assert.ok(c.args.includes('--input-format') && !c.args.join(' ').includes('p "q"'));
  assert.equal(JSON.parse(c.stdin).message.content.at(-1).text, 'p "q" & r');
});

test('normalizeImages: type, count, size, base64 and file signature are enforced', () => {
  assert.deepEqual(normalizeImages(undefined), []); assert.deepEqual(normalizeImages([]), []);
  assert.deepEqual(normalizeImages([img()]), [img()]);
  const bad = (v, re) => assert.throws(() => normalizeImages(v), e => e.status === 400 && re.test(e.message), JSON.stringify(v).slice(0, 60));
  bad('x', /list/); bad([img(), img(), img(), img()], /at most 3/);
  bad([img(JPEG, 'image/svg+xml')], /media_type/); bad([img(JPEG, 'application/pdf')], /media_type/); bad([{ data: JPEG }], /media_type/);
  bad([img('not base64!!')], /base64/); bad([img('')], /base64/); bad([img(undefined, 'image/jpeg'), { media_type: 'image/png' }], /base64/);
  bad([img(JPEG, 'image/png')], /not a image\/png/); // declared type must match the bytes
  const big = Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.alloc(MAX_IMAGE_BYTES)]).toString('base64');
  bad([img(big)], /larger than 4 MB/);
  const ok = Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.alloc(MAX_IMAGE_BYTES - 2)]).toString('base64');
  assert.equal(normalizeImages([img(ok)]).length, 1, 'exactly the limit is allowed');
  for (const [t, head] of [['image/webp', Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP')])], ['image/gif', Buffer.from('GIF89a')]]) assert.equal(normalizeImages([img(head.toString('base64'), t)]).length, 1, t);
  // a bad image is a claude_error from runClaude, not a spawn
  const { spawnImpl, calls } = fakeSpawn(c => emit(c, SAMPLE));
  return assert.rejects(runClaude({ prompt: 'p', images: [img(JPEG, 'image/bmp')], spawnImpl }), { code: 'claude_error' }).then(() => assert.equal(calls.length, 0));
});

const fresh = () => { const db = openDb(':memory:'); seedCurriculum(db); return db; };

test('askTutor: images reach the model call, the prompt says they are attached, and nothing is stored', async () => {
  const db = fresh(); let seen;
  const runClaude = async o => { seen = o; o.onText?.('ok'); return { text: 'ok', usage: {}, model: o.model }; };
  const r = await askTutor({ db, vaultDir: '/nonexistent', question: 'What does Figure 1 show?', images: [img(), img(PNG, 'image/png')],
    ctx: { screen: 'browser: t', question: 'Q text', images: [img()], passage: 'PASSAGE-SECRET' }, runClaude });
  assert.equal(seen.images.length, 2);
  assert.match(seen.prompt, /2 figure images are attached/);
  assert.deepEqual(r.figures, { attached: 2, sent: true, error: null });
  const rows = JSON.stringify(db.prepare('SELECT * FROM tutor_message').all());
  assert.ok(!rows.includes(JPEG.slice(0, 24)) && !rows.includes(PNG.slice(0, 24)) && !rows.includes('"images"') && !rows.includes('PASSAGE-SECRET'), 'no image data or page text in any DB row');
  // without images: no attachment line, no images option
  await askTutor({ db, vaultDir: '/nonexistent', question: 'q', ctx: {}, runClaude });
  assert.ok(!/attached/.test(seen.prompt) && !('images' in seen));
  await assert.rejects(askTutor({ db, vaultDir: '/nonexistent', question: 'q', images: [img(JPEG, 'image/bmp')], runClaude }), { status: 400 });
});

test('askTutor: when the image call fails it retries with text only, tells the model, and reports figure not sent', async () => {
  const db = fresh(); const calls = [];
  const runClaude = async o => { calls.push(o); if (o.images) throw Object.assign(new Error('could not process image'), { code: 'claude_error' }); o.onText?.('text only answer'); return { text: 'text only answer', usage: {}, model: o.model }; };
  const r = await askTutor({ db, vaultDir: '/nonexistent', question: 'Figure 1?', images: [img()], ctx: { screen: 's' }, runClaude });
  assert.equal(calls.length, 2); assert.ok(calls[0].images && !calls[1].images);
  assert.ok(!/1 figure image is attached/.test(calls[1].prompt)); assert.match(calls[1].prompt, /could not be attached/);
  assert.equal(r.text, 'text only answer');
  assert.deepEqual(r.figures, { attached: 1, sent: false, error: 'could not process image' });
  // sign-in / install problems are not image problems: they still go offline once, not retried
  let n = 0; const off = async () => { n++; throw Object.assign(new Error('x'), { code: 'not_signed_in' }); };
  const r2 = await askTutor({ db, vaultDir: '/nonexistent', question: 'q', images: [img()], ctx: {}, runClaude: off });
  assert.equal(n, 1); assert.equal(r2.offline, true);
});

import { createApp } from '../server/app.js';
test('POST /api/tutor: bad image types and counts are 400 before streaming; three 4 MB images fit the body limit and are not stored', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tutorimg-')); let got = null;
  const claude = { run: async o => { got = o; o.onText?.('seen'); return { text: 'seen', model: 'm', usage: {}, firstTokenMs: 1 }; }, status: async () => ({}) };
  const app = createApp({ dataDir: dir, vaultDir: dir, claude });
  await new Promise(r => app.server.listen(0, '127.0.0.1', r));
  const post = body => fetch(`http://127.0.0.1:${app.server.address().port}/api/tutor`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-ascend-token': app.token }, body: JSON.stringify(body) });
  try {
    let r = await post({ question: 'q', images: [img(JPEG, 'image/bmp')] });
    assert.equal(r.status, 400); assert.match((await r.json()).error, /media_type/);
    r = await post({ question: 'q', images: [img(), img(), img(), img()] });
    assert.equal(r.status, 400);
    assert.equal(got, null, 'nothing reached the model');
    const big = Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.alloc(MAX_IMAGE_BYTES - 2, 5)]).toString('base64');
    r = await post({ question: 'Figure?', images: [img(big), img(big), img(big)], context: { images: [img()] } });
    assert.equal(r.status, 200);
    const sse = await r.text();
    assert.equal(got.images.length, 3);
    assert.match(sse, /"figures":\{"attached":3,"sent":true/);
    assert.ok(!JSON.stringify(app.db.prepare('SELECT * FROM tutor_message').all()).includes(big.slice(0, 40)));
  } finally { app.stopSync(); app.server.close(); }
});
