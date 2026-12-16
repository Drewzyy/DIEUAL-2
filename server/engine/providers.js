// AI fallback chain: Claude Code CLI first, then the ChatGPT Codex CLI, then the Gemini CLI.
// Each one runs on the user's own sign-in (Claude account, ChatGPT account, Google account). No API keys: every key
// variable is stripped from the child environment, and nothing here reads or stores one. Only CLIs already installed on
// this computer are used; this module never installs anything.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { withoutJitless } from './claude.js';

const KEY_VARS = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'OPENAI_API_KEY', 'CODEX_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_GENAI_USE_VERTEXAI'];
export function keylessEnv(env = process.env) { const e = { ...env }; for (const k of KEY_VARS) delete e[k]; return withoutJitless(e); } // the engine's --jitless must not reach the CLIs (no WebAssembly breaks gemini)

/** Cheapest model per provider. Env overrides are model names, never keys. */
export const CHEAP = {
  codex: process.env.ASCEND_CODEX_MODEL || '',          // empty: the account's default model (flags differ by plan)
  gemini: process.env.ASCEND_GEMINI_MODEL || 'gemini-2.5-flash',
};

export const PROVIDERS = {
  claude: { label: 'Claude', bin: 'claude', login: [], creds: [] },
  codex: { label: 'ChatGPT (Codex)', bin: 'codex', login: ['login'], creds: [['.codex', 'auth.json']] },
  gemini: { label: 'Gemini', bin: 'gemini', login: [], creds: [['.gemini', 'oauth_creds.json']] },
};
const ORDER = ['claude', 'codex', 'gemini'];

const isFile = p => { try { return fs.statSync(p).isFile(); } catch { return false; } };

/** Find an installed CLI. `{ bin, shell }` or null. Same places the installers use on each OS. */
export function resolveCli(name, { env = process.env, platform = process.platform, exists = isFile } = {}) {
  const win = platform === 'win32', P = win ? path.win32 : path;
  if (!win) {
    const home = env.HOME || '';
    const c = [home && P.join(home, '.local', 'bin', name), '/opt/homebrew/bin/' + name, '/usr/local/bin/' + name,
      home && P.join(home, '.npm-global', 'bin', name), ...(env.PATH || '').split(':').filter(Boolean).map(d => P.join(d, name))].filter(Boolean);
    const hit = c.find(p => exists(p));
    return hit ? { bin: hit, shell: false } : null;
  }
  const dirs = (env.PATH || env.Path || '').split(';').filter(Boolean);
  for (const p of dirs.map(d => P.join(d, name + '.exe'))) if (exists(p)) return { bin: p, shell: false };
  for (const p of [...dirs.map(d => P.join(d, name + '.cmd')), env.APPDATA && P.join(env.APPDATA, 'npm', name + '.cmd')].filter(Boolean))
    if (exists(p)) return { bin: p, shell: true };
  return null;
}

/** Signed in? Codex and Gemini keep their login in a file in the home folder; checking it costs nothing. */
export function hasLogin(name, { env = process.env, exists = isFile } = {}) {
  const home = env.HOME || env.USERPROFILE || os.homedir();
  return PROVIDERS[name].creds.some(parts => exists(path.join(home, ...parts)));
}

/** Arguments: constant flags only. The prompt (system text included) always goes on stdin. */
export function cliArgs(name, model) {
  if (model && !/^[A-Za-z0-9._-]{1,64}$/.test(model)) throw new Error('bad model name');
  if (name === 'codex') return ['exec', '--skip-git-repo-check', '--sandbox', 'read-only', ...(model ? ['-m', model] : []), '-'];
  if (name === 'gemini') return ['-m', model || CHEAP.gemini, '-p', 'Answer the request given on standard input.'];
  throw new Error('unknown provider ' + name);
}

const err = (code, message) => Object.assign(new Error(message), { code, status: 412 });

/** One prompt through codex or gemini. Resolves {text}. Plain stdout, so no partial streaming: onText gets the whole answer. */
export function runCli(name, { system, prompt, onText, signal, timeoutMs = 180_000, cli, spawnImpl = spawn, env = keylessEnv(), cwd } = {}) {
  return new Promise((resolve, reject) => {
    if (!cli) return reject(err('not_installed', `${PROVIDERS[name].label} CLI is not installed`));
    let child, out = '', stderr = '', done = false;
    const fin = (fn, v) => { if (!done) { done = true; clearTimeout(t); fn(v); } };
    const t = setTimeout(() => { try { child?.kill('SIGKILL'); } catch {} fin(reject, err('timeout', `${PROVIDERS[name].label} did not answer in time`)); }, timeoutMs);
    signal?.addEventListener?.('abort', () => { try { child?.kill('SIGKILL'); } catch {} fin(reject, err('aborted', 'cancelled')); }, { once: true });
    try {
      const bin = cli.shell ? `"${cli.bin.replace(/"/g, '')}"` : cli.bin;
      child = spawnImpl(bin, cliArgs(name, CHEAP[name]), { cwd: cwd || os.tmpdir(), env, shell: !!cli.shell, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (e) { return fin(reject, err('not_installed', e.message)); }
    child.stdout.on('data', d => { out += d; });
    child.stderr?.on('data', d => { if (stderr.length < 4000) stderr += d; });
    child.on('error', e => fin(reject, err(e.code === 'ENOENT' ? 'not_installed' : 'cli_error', e.message)));
    child.on('close', code => {
      const text = out.trim();
      if (code !== 0 || !text) {
        const msg = (stderr || `${name} exited with code ${code}`).trim().slice(0, 300);
        return fin(reject, err(/login|sign in|auth|401|unauthori/i.test(msg) ? 'not_signed_in' : 'cli_error', `${PROVIDERS[name].label}: ${msg}`));
      }
      onText?.(text);
      fin(resolve, { text, finalText: text, model: CHEAP[name] || name, usage: {}, provider: name });
    });
    child.stdin.on('error', () => {});
    child.stdin.end((system ? `${system}\n\n---\n\n` : '') + (prompt ?? ''));
  });
}

/**
 * Wraps the Claude runner. run() tries Claude; if Claude is missing, signed out, out of usage or erroring, it tries
 * Codex, then Gemini, but only ones that are installed and signed in. Calls that need Claude-only features
 * (argv / onToolUse, used by the calendar courier) never fall back.
 */
export function createProviders({ claude, env = process.env, platform = process.platform, exists = isFile, spawnImpl = spawn, getPrefer = () => 'claude' } = {}) {
  const find = name => resolveCli(name, { env, platform, exists });
  const fallbacks = () => ORDER.slice(1).filter(n => find(n) && hasLogin(n, { env, exists }));
  let last = 'claude';
  async function run(opts = {}) {
    // If the user picked Codex or Gemini as their chat provider and it is signed in, try it first. Claude-only calls skip this.
    const pref = getPrefer();
    if (pref && pref !== 'claude' && PROVIDERS[pref] && !opts.argv && !opts.onToolUse && find(pref) && hasLogin(pref, { env, exists })) {
      try { const r = await runCli(pref, { ...opts, cli: find(pref), spawnImpl, env: keylessEnv(env) }); last = pref; return r; }
      catch { /* fall through to the normal chain */ }
    }
    let streamed = false;
    const onText = opts.onText && (t => { streamed = true; return opts.onText(t); });
    try { const r = await claude.run({ ...opts, onText }); last = 'claude'; return r; }
    catch (e) {
      // Text already reached the user; a fallback would print a second, different answer after it.
      if (streamed || opts.argv || opts.onToolUse || e.code === 'aborted' || e.code === 'tool_denied') throw e;
      const errors = [e.message];
      for (const n of fallbacks()) {
        try { const r = await runCli(n, { ...opts, cli: find(n), spawnImpl, env: keylessEnv(env) }); last = n; return r; }
        catch (e2) { errors.push(e2.message); }
      }
      if (errors.length > 1) e.message = errors.join(' | ');
      throw e;
    }
  }
  async function status(o) {
    const c = await claude.status(o);
    const providers = [{ name: 'claude', label: PROVIDERS.claude.label, installed: c.installed, signed_in: c.signed_in }];
    for (const n of ORDER.slice(1)) { const installed = !!find(n); providers.push({ name: n, label: PROVIDERS[n].label, installed, signed_in: installed && hasLogin(n, { env, exists }) }); }
    return { ...c, providers, last_used: last, preferred: getPrefer() || 'claude', any_ready: providers.some(p => p.signed_in) };
  }
  /** Starts the provider's own browser sign-in. Constant command only; nothing from the request reaches the command line. */
  function login(name, { launch = spawnImpl } = {}) {
    if (!PROVIDERS[name]) throw err('bad_provider', 'unknown provider');
    // Claude: no terminal. Runs `claude auth login` in the background; it opens the browser and we return the link too.
    if (name === 'claude' && claude.login) return claude.login().then(r => ({ ...r, provider: name, hint: r.url ? 'Finish signing in in your browser. If it did not open, use the link.' : 'Finish signing in in your browser.' }));
    const cli = name === 'claude' ? (find('claude') || { bin: 'claude' }) : find(name);
    if (!cli) throw err('not_installed', `${PROVIDERS[name].label} CLI is not installed on this computer`);
    if (/["'`$%!&|;<>\r\n]/.test(cli.bin)) throw err('cli_error', 'CLI path has characters that cannot be passed safely');
    return browserLogin(name, cli, launch);
  }
  const loginKids = {};
  /** No terminal: runs the provider's own sign-in in the background. It opens the browser (Google account for Gemini,
   * ChatGPT account for Codex) and we hand back the link it prints in case the browser does not open. Killed after 10 min. */
  function browserLogin(name, cli, launch, waitMs = 8000) {
    try { loginKids[name]?.kill('SIGKILL'); } catch {}
    const args = name === 'codex' ? ['login'] : ['-m', CHEAP.gemini, '-p', 'Reply with OK.'];
    const childEnv = { ...keylessEnv(env), ...(name === 'gemini' ? { GOOGLE_GENAI_USE_GCA: 'true' } : {}) }; // Gemini: "Login with Google"
    const urlRe = name === 'codex' ? /https:\/\/auth\.openai\.com\/\S+/ : /https:\/\/accounts\.google\.com\/\S+/;
    const hint = name === 'codex' ? 'Sign in with your ChatGPT account in your browser. If it did not open, use the link.' : 'Pick your Google account in your browser. If it did not open, use the link.';
    return new Promise((resolve, reject) => {
      let out = '', done = false, c;
      const fin = v => { if (!done) { done = true; clearTimeout(t); resolve({ provider: name, hint, ...v }); } };
      const t = setTimeout(() => fin({ started: true, url: null }), waitMs);
      try { c = loginKids[name] = launch(cli.bin, args, { env: childEnv, shell: !!cli.shell, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }); }
      catch (e) { clearTimeout(t); return reject(err('not_installed', e.message)); }
      const kill = setTimeout(() => { try { c.kill('SIGKILL'); } catch {} }, 10 * 60_000); kill.unref?.();
      const onData = d => { out += d; const m = out.match(urlRe); if (m) fin({ started: true, url: m[0] }); };
      c.stdout?.on('data', onData); c.stderr?.on('data', onData);
      c.on('error', e => { clearTimeout(t); if (!done) { done = true; reject(err(e.code === 'ENOENT' ? 'not_installed' : 'cli_error', e.message)); } });
      c.on('close', () => { clearTimeout(kill); if (loginKids[name] === c) delete loginKids[name]; fin({ started: true, url: null, finished: true }); });
    });
  }
  return { run, status, login };
}
