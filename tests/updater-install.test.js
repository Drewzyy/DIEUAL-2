import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { pickInstaller, appBundleOf, installDesktopUpdate } from '../server/engine/updater.js';

const body = Buffer.from('fake installer bytes');
const sha = crypto.createHash('sha256').update(body).digest('hex');
const assets = [
  { name: 'MCAT-Ascend-Setup.exe', size: body.length, digest: 'sha256:' + sha, browser_download_url: 'https://x/setup.exe' },
  { name: 'MCAT-Ascend.dmg', size: body.length, digest: 'sha256:' + sha, browser_download_url: 'https://x/app.dmg' },
];
const fetchOk = async () => ({ ok: true, arrayBuffer: async () => body });
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'upd-test-'));

test('pickInstaller chooses the right file per OS', () => {
  assert.equal(pickInstaller(assets, 'win32').name, 'MCAT-Ascend-Setup.exe');
  assert.equal(pickInstaller(assets, 'darwin').name, 'MCAT-Ascend.dmg');
});

test('appBundleOf finds the .app around the sidecar', () => {
  assert.equal(appBundleOf('/Applications/MCAT Ascend.app/Contents/MacOS/ascend-engine'), '/Applications/MCAT Ascend.app');
  assert.equal(appBundleOf('/usr/bin/node'), null);
});

test('windows: downloads, verifies, launches the installer detached', async () => {
  const calls = [];
  const r = await installDesktopUpdate({ newer: true, assets }, { fetchImpl: fetchOk, platform: 'win32', tmpDir: tmp(), parentPid: null,
    spawnImpl: (cmd, args, opts) => { calls.push({ cmd, args, opts }); return { unref() {} }; } });
  assert.equal(r.started, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cmd, 'powershell.exe');
  assert.equal(calls[0].opts.detached, true);
  const ps = calls[0].args.at(-1);
  assert.match(ps, /Start-Process -Wait -FilePath '.*MCAT-Ascend-Setup\.exe' -ArgumentList '\/S'/);
  assert.deepEqual(fs.readFileSync(r.file), body);
});

test('windows: reopens the app exe that sits next to the engine after installing', async () => {
  const dir = tmp(); fs.writeFileSync(path.join(dir, 'mcat-ascend-engine.exe'), ''); fs.writeFileSync(path.join(dir, 'MCAT Ascend.exe'), '');
  const calls = [];
  const r = await installDesktopUpdate({ newer: true, assets }, { fetchImpl: fetchOk, platform: 'win32', tmpDir: tmp(), parentPid: null,
    execPath: path.join(dir, 'mcat-ascend-engine.exe'), spawnImpl: (cmd, args) => { calls.push(args); return { unref() {} }; } });
  assert.equal(r.relaunch, 'MCAT Ascend.exe');
  assert.match(calls[0].at(-1), /Start-Process -FilePath '.*MCAT Ascend\.exe'$/);
});

test('mac: writes a swap script that keeps a rollback and reopens the app', async () => {
  const calls = [];
  const r = await installDesktopUpdate({ newer: true, assets }, { fetchImpl: fetchOk, platform: 'darwin', tmpDir: tmp(), parentPid: null,
    execPath: '/Applications/MCAT Ascend.app/Contents/MacOS/ascend-engine',
    spawnImpl: (cmd, args) => { calls.push({ cmd, args }); return { unref() {} }; } });
  assert.equal(r.how, 'replace-app');
  assert.equal(calls[0].cmd, '/bin/sh');
  const script = fs.readFileSync(calls[0].args[0], 'utf8');
  assert.match(script, /hdiutil attach/);
  assert.match(script, /mv '\/Applications\/MCAT Ascend\.app\.old' '\/Applications\/MCAT Ascend\.app'/);
  assert.match(script, /open '\/Applications\/MCAT Ascend\.app'/);
});

test('refuses a corrupted download and never launches it', async () => {
  let spawned = false;
  const bad = assets.map(a => ({ ...a, digest: 'sha256:' + '0'.repeat(64) }));
  await assert.rejects(installDesktopUpdate({ newer: true, assets: bad }, { fetchImpl: fetchOk, platform: 'win32', tmpDir: tmp(), parentPid: null,
    spawnImpl: () => { spawned = true; } }), /checksum/);
  assert.equal(spawned, false);
});

test('does nothing when already current', async () => {
  const r = await installDesktopUpdate({ newer: false, assets }, { fetchImpl: () => { throw new Error('no'); }, platform: 'win32' });
  assert.equal(r.started, false);
});
