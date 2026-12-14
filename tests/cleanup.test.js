import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { withBlock, BEGIN, END } from '../server/engine/arsenalVault.js';
import { createApp, errorStatus } from '../server/app.js';

test('withBlock replaces a clean block and refuses damaged markers', () => {
  const ok = withBlock(`mine\n${BEGIN}\nold\n${END}\nafter`, 'new', '');
  assert.match(ok, /mine/); assert.match(ok, /after/); assert.match(ok, /new/); assert.doesNotMatch(ok, /old/);
  assert.throws(() => withBlock(`mine\n${BEGIN}\nno end here`, 'new', ''), /markers are damaged/);
  assert.throws(() => withBlock(`${BEGIN}\na\n${END}\n${END}`, 'new', ''), /markers are damaged/);
});

test('API rejects JSON bodies that are not objects with 400', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cleanup-'));
  const app = createApp({ dataDir: dir, vaultDir: dir, claude: { run: async () => { throw new Error('no'); }, status: async () => ({}) } });
  await new Promise(r => app.server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${app.server.address().port}/api/attempts/bulk`;
  try {
    for (const b of ['null', '[1,2]', '3', '{bad']) {
      const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-ascend-token': app.token }, body: b });
      assert.equal(r.status, 400, b);
    }
  } finally { app.stopSync(); app.server.close(); }
});

test('database constraint failures map to 400, unknown errors stay 500', () => {
  assert.equal(errorStatus(new Error('UNIQUE constraint failed: x.y')), 400);
  assert.equal(errorStatus(new Error('boom')), 500);
  assert.equal(errorStatus(Object.assign(new Error('t'), { kind: 'timeout' })), 504);
});

import { desktopBundles, installCommand } from '../server/engine/claude.js';
test('desktop app bundled Claude Code is found, newest version first', () => {
  const r = desktopBundles({ platform: 'win32', env: { APPDATA: 'C:\\A' }, readdir: () => ['2.1.9', '2.1.10', 'tmp'] });
  assert.equal(r[0], 'C:\\A\\Claude\\claude-code\\2.1.10\\claude.exe');
  assert.ok(!r.some(p => p.includes('tmp')));
  const m = desktopBundles({ platform: 'darwin', env: { HOME: '/Users/u' }, readdir: () => ['1.0.0'] });
  assert.equal(m[0], '/Users/u/Library/Application Support/Claude/claude-code/1.0.0/claude');
});
test('installer command is the official one and uses no shell string from input', () => {
  assert.match(installCommand('win32')[1].at(-1), /claude\.ai\/install\.ps1/);
  assert.match(installCommand('darwin')[1].at(-1), /claude\.ai\/install\.sh/);
});

import { EventEmitter } from 'node:events';
import { createClaude } from '../server/engine/claude.js';
function fakeChild(stdout, code = 0) {
  const c = new EventEmitter(); c.stdout = new EventEmitter(); c.stderr = new EventEmitter(); c.stdin = { end() {}, write() {} }; c.kill = () => {};
  setImmediate(() => { if (stdout) c.stdout.emit('data', stdout); if (code != null) c.emit('close', code); });
  return c;
}
test('status uses free `claude auth status`, no paid probe', async () => {
  const calls = [];
  const spawnImpl = (b, args) => { calls.push(args.join(' ')); return args[0] === '--version' ? fakeChild('2.1.0 (Claude Code)') : fakeChild('{"loggedIn":true}'); };
  const s = await createClaude({ bin: '/x/claude', spawnImpl }).status();
  assert.equal(s.signed_in, true);
  assert.ok(!calls.some(a => a.includes('-p')));
});
test('login runs `claude auth login` with no terminal and returns the browser link', async () => {
  let got;
  const spawnImpl = (b, args, o) => { got = { b, args, o }; return fakeChild('Opening browser…\nhttps://claude.ai/oauth/authorize?x=1\nPaste code here', null); };
  const r = await createClaude({ bin: '/x/claude', spawnImpl }).login();
  assert.deepEqual(got.args, ['auth', 'login', '--claudeai']);
  assert.equal(got.o.shell, false);
  assert.equal(r.url, 'https://claude.ai/oauth/authorize?x=1');
});
