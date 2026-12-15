import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb } from '../server/db.js';
import { seedCurriculum } from '../server/engine/curriculum.js';
import { imageType, buildImageArgs, transcribeImage, importImage } from '../server/engine/imageImport.js';

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32)]);
const JPG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(32)]);
const fresh = () => { const db = openDb(':memory:'); seedCurriculum(db); return db; };
const fakeRun = text => async o => {
  const file = path.join(o.cwd, fs.readdirSync(o.cwd)[0]);
  assert.equal(o.onToolUse('Read', { file_path: file }), true);
  assert.equal(o.onToolUse('Read', { file_path: '/etc/passwd' }), false);
  assert.equal(o.onToolUse('Bash', { command: 'ls' }), false);
  return { text, finalText: text };
};

test('imageType sniffs magic bytes', () => {
  assert.equal(imageType(PNG), 'png');
  assert.equal(imageType(JPG), 'jpg');
  assert.equal(imageType(Buffer.from('hello')), null);
});

test('image args restrict Claude to Read', () => {
  const a = buildImageArgs({ model: 'haiku' });
  assert.equal(a[a.indexOf('--tools') + 1], 'Read');
  assert.ok(a.includes('haiku'));
});

test('transcribe rejects non-images and empty replies', async () => {
  await assert.rejects(transcribeImage(Buffer.from('nope'), { run: fakeRun('x') }), e => e.status === 415);
  await assert.rejects(transcribeImage(PNG, { run: fakeRun('```\n```') }), e => e.status === 422);
});

test('flashcard image imports as Anki text', async () => {
  const db = fresh();
  const r = await importImage(db, { name: 'cards.png', buf: PNG }, { run: fakeRun('Km\tsubstrate conc at half Vmax\nPKU\tphenylalanine hydroxylase deficiency') });
  assert.equal(r.kind, 'anki_text');
  assert.match(r.detected, /2 read/);
});

test('plain text image becomes a new vault note', async () => {
  const vault = fs.mkdtempSync(path.join(os.tmpdir(), 'img-vault-'));
  const r = await importImage(fresh(), { name: 'page.jpg', buf: JPG }, { vaultDir: vault, run: fakeRun('Glycolysis happens in the cytosol.'), now: new Date('2026-12-14T10:00:00Z') });
  assert.equal(r.kind, 'image_text');
  const files = fs.readdirSync(path.join(vault, 'Inbox'));
  assert.equal(files.length, 1);
  assert.match(fs.readFileSync(path.join(vault, 'Inbox', files[0]), 'utf8'), /cytosol/);
});
test('image read guard accepts the same file through a symlinked folder (macOS /var -> /private/var)', async () => {
  const { sameFile } = await import('../server/engine/imageImport.js');
  const fsm = await import('node:fs'), osm = await import('node:os'), pm = await import('node:path');
  const real = fsm.mkdtempSync(pm.join(osm.tmpdir(), 'img-real-')), link = real + '-link';
  fsm.symlinkSync(real, link); fsm.writeFileSync(pm.join(real, 'image.png'), 'x');
  assert.ok(sameFile(pm.join(link, 'image.png'), pm.join(real, 'image.png')));
  assert.ok(!sameFile(pm.join(real, 'other.png'), pm.join(real, 'image.png')));
});
