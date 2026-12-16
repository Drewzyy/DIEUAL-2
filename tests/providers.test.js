import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { resolveCli, cliArgs, keylessEnv, createProviders, runCli } from '../server/engine/providers.js';

const fakeChild = (out, code = 0) => { const c = new EventEmitter(); c.stdout = new EventEmitter(); c.stderr = new EventEmitter();
  c.stdin = { on() {}, end(v) { c.input = v; setImmediate(() => { if (out) c.stdout.emit('data', out); c.emit('close', code); }); } }; c.kill = () => {}; return c; };

test('keylessEnv strips every API key variable', () => {
  const e = keylessEnv({ OPENAI_API_KEY: 'x', GEMINI_API_KEY: 'y', ANTHROPIC_API_KEY: 'z', PATH: '/bin' });
  assert.deepEqual(Object.keys(e), ['PATH']);
});

test('resolveCli finds installed CLIs only', () => {
  const env = { HOME: '/home/u', PATH: '/usr/bin' };
  assert.deepEqual(resolveCli('codex', { env, platform: 'darwin', exists: p => p === '/opt/homebrew/bin/codex' }), { bin: '/opt/homebrew/bin/codex', shell: false });
  assert.equal(resolveCli('gemini', { env, platform: 'darwin', exists: () => false }), null);
  assert.deepEqual(resolveCli('gemini', { env: { APPDATA: 'C:\\A', PATH: '' }, platform: 'win32', exists: p => p === 'C:\\A\\npm\\gemini.cmd' }), { bin: 'C:\\A\\npm\\gemini.cmd', shell: true });
});

test('cli args are constant, prompt never on the command line', () => {
  assert.deepEqual(cliArgs('codex', ''), ['exec', '--skip-git-repo-check', '--sandbox', 'read-only', '-']);
  assert.ok(cliArgs('gemini', 'gemini-2.5-flash').includes('gemini-2.5-flash'));
  assert.throws(() => cliArgs('gemini', 'x; rm -rf /'));
});

test('runCli sends system + prompt on stdin', async () => {
  let child;
  const r = await runCli('gemini', { system: 'SYS', prompt: 'Q', cli: { bin: '/x/gemini' }, spawnImpl: () => (child = fakeChild('answer')) });
  assert.equal(r.text, 'answer');
  assert.match(child.input, /SYS[\s\S]*Q/);
});

test('falls back Claude -> Codex when Claude is signed out, skips uninstalled Gemini', async () => {
  const claude = { run: async () => { throw Object.assign(new Error('not signed in'), { code: 'not_signed_in' }); }, status: async () => ({ installed: true, signed_in: false }) };
  const env = { HOME: '/h', PATH: '' };
  const exists = p => p === '/opt/homebrew/bin/codex' || p.endsWith('auth.json');
  const spawned = [];
  const p = createProviders({ claude, env, platform: 'darwin', exists, spawnImpl: (bin) => { spawned.push(bin); return fakeChild('from codex'); } });
  const r = await p.run({ prompt: 'hi' });
  assert.equal(r.text, 'from codex');
  assert.deepEqual(spawned, ['/opt/homebrew/bin/codex']);
  const s = await p.status();
  assert.equal(s.last_used, 'codex');
  assert.deepEqual(s.providers.map(x => [x.name, x.signed_in]), [['claude', false], ['codex', true], ['gemini', false]]);
});

test('no fallback for Claude-only calls (argv) and when nothing else is installed', async () => {
  const claude = { run: async () => { throw Object.assign(new Error('boom'), { code: 'claude_error' }); }, status: async () => ({}) };
  let spawned = false;
  const p = createProviders({ claude, env: { HOME: '/h' }, platform: 'darwin', exists: () => true, spawnImpl: () => { spawned = true; return fakeChild('x'); } });
  await assert.rejects(p.run({ argv: ['-p'] }), /boom/);
  assert.equal(spawned, false);
  const q = createProviders({ claude, env: { HOME: '/h' }, platform: 'darwin', exists: () => false });
  await assert.rejects(q.run({}), /boom/);
});

const fakeKid = (text) => { const c = new EventEmitter(); c.stdout = new EventEmitter(); c.stderr = new EventEmitter(); c.kill = () => {}; setTimeout(() => c.stdout.emit('data', text), 5); return c; };

test('login runs the sign-in in the background (no terminal) and returns the browser link', async () => {
  const calls = [];
  const p = createProviders({ claude: {}, env: { HOME: '/h', PATH: '' }, platform: 'darwin', exists: p => p === '/usr/local/bin/codex' || p === '/usr/local/bin/gemini' });
  const r = await p.login('codex', { launch: (cmd, args, o) => { calls.push([cmd, args, o]); return fakeKid('Open https://auth.openai.com/oauth/authorize?x=1 to sign in'); } });
  assert.equal(calls[0][0], '/usr/local/bin/codex');
  assert.deepEqual(calls[0][1], ['login']);
  assert.equal(r.url, 'https://auth.openai.com/oauth/authorize?x=1');
  const g = await p.login('gemini', { launch: (cmd, args, o) => { calls.push([cmd, args, o]); return fakeKid('go to https://accounts.google.com/o/oauth2/v2/auth?y=2 now'); } });
  assert.equal(g.url, 'https://accounts.google.com/o/oauth2/v2/auth?y=2');
  assert.equal(calls[1][2].env.GOOGLE_GENAI_USE_GCA, 'true');
  assert.ok(!calls.some(c => /osascript|cmd\.exe|terminal/.test(c[0])));
  const q = createProviders({ claude: {}, env: { HOME: '/h', PATH: '' }, platform: 'darwin', exists: () => false });
  assert.throws(() => q.login('gemini', { launch: () => {} }), /not installed/);
  assert.throws(() => p.login('evil'), /unknown/);
});

test('preferred provider (Gemini) answers first when signed in, Claude untouched', async () => {
  let claudeCalls = 0;
  const claude = { run: async () => { claudeCalls++; return { text: 'claude' }; }, status: async () => ({ installed: true, signed_in: true }) };
  const exists = p => p === '/opt/homebrew/bin/gemini' || p.endsWith('oauth_creds.json');
  let pref = 'gemini';
  const p = createProviders({ claude, env: { HOME: '/h', PATH: '' }, platform: 'darwin', exists, getPrefer: () => pref, spawnImpl: () => fakeChild('from gemini') });
  assert.equal((await p.run({ prompt: 'hi' })).text, 'from gemini');
  assert.equal(claudeCalls, 0);
  assert.equal((await p.status()).preferred, 'gemini');
  pref = 'codex'; // not installed: goes straight to Claude
  assert.equal((await p.run({ prompt: 'hi' })).text, 'claude');
  pref = 'gemini'; // Claude-only calls never go to Gemini
  assert.equal((await p.run({ argv: ['-p'] })).text, 'claude');
  assert.equal(claudeCalls, 2);
});

test('keylessEnv drops the engine NODE_OPTIONS so CLIs keep WebAssembly', () => {
  const e = keylessEnv({ NODE_OPTIONS: '--jitless', PATH: '/bin' });
  assert.equal(e.NODE_OPTIONS, undefined);
  assert.equal(e.PATH, '/bin');
});

test('keylessEnv removes only --jitless and keeps the user\'s other NODE_OPTIONS', () => {
  assert.equal(keylessEnv({ NODE_OPTIONS: '--jitless --max-old-space-size=4096' }).NODE_OPTIONS, '--max-old-space-size=4096');
  assert.equal(keylessEnv({ NODE_OPTIONS: '--use-openssl-ca' }).NODE_OPTIONS, '--use-openssl-ca');
  assert.equal('NODE_OPTIONS' in keylessEnv({ PATH: '/bin' }), false);
});

test('login on Windows and Linux passes the injected env without --jitless or keys', async () => {
  for (const platform of ['win32', 'linux']) {
    const opts = [];
    const env = { HOME: '/h', PATH: '/usr/local/bin', Path: 'C:\\bin', NODE_OPTIONS: '--jitless', GEMINI_API_KEY: 'k', MARK: 'injected' };
    const p = createProviders({ claude: {}, env, platform, exists: f => /gemini(\.exe)?$/.test(f) });
    await p.login('gemini', { launch: (cmd, args, o) => { opts.push(o); return fakeKid('https://accounts.google.com/a'); } });
    assert.equal(opts[0].env.MARK, 'injected');
    assert.equal(opts[0].env.NODE_OPTIONS, undefined);
    assert.equal(opts[0].env.GEMINI_API_KEY, undefined);
  }
});

test('no fallback once Claude has streamed text (no doubled reply)', async () => {
  const claude = { run: async ({ onText }) => { onText('partial '); throw Object.assign(new Error('cut off'), { code: 'not_signed_in' }); }, status: async () => ({ installed: true, signed_in: true }) };
  const spawned = [], got = [];
  const p = createProviders({ claude, env: { HOME: '/h', PATH: '' }, platform: 'darwin', exists: f => f === '/opt/homebrew/bin/codex' || f.endsWith('auth.json'), spawnImpl: (bin) => { spawned.push(bin); return fakeChild('from codex'); } });
  await assert.rejects(p.run({ prompt: 'hi', onText: t => got.push(t) }), /cut off/);
  assert.deepEqual([spawned, got], [[], ['partial ']]);
});
