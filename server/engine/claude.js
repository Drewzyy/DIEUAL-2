// AI provider: the locally installed Claude Code CLI (`claude -p`), signed in with the user's own Claude account.
// No API keys anywhere: this module never reads, stores or forwards one (ANTHROPIC_API_KEY / ANTHROPIC_AUTH_TOKEN are
// stripped from the child's environment so usage always goes through the Claude login and plan).
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Tier -> CLI model alias. Haiku unless the router asks for 'deep'. Env overrides are alias strings, never keys. */
export const MODELS = {
  fast: process.env.ASCEND_MODEL_FAST || 'haiku',
  standard: process.env.ASCEND_MODEL_STANDARD || 'haiku',
  deep: process.env.ASCEND_MODEL_DEEP || 'sonnet',
};

/** Every built-in tool is off (`--tools ""`), no MCP servers load, no skills/slash commands, no settings/hooks, nothing persisted. */
export const SAFE_FLAGS = [
  '--tools', '',
  '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
  '--disable-slash-commands',
  '--setting-sources', '',
  '--no-session-persistence',
];

// ---- Images (tutor figures) ----
// The CLI only takes images as content blocks of a stream-json user message on stdin, which requires stream-json output too.
// Images exist in memory for the one call: they are never written to disk, the database or logs.
export const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];
export const MAX_IMAGES = 3;
export const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const MAGIC = { 'image/jpeg': b => b[0] === 0xff && b[1] === 0xd8, 'image/png': b => b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47,
  'image/gif': b => b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46, 'image/webp': b => b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP' };
const imgError = message => Object.assign(new Error(message), { status: 400, code: 'bad_image' });
/** Validates the client's `images` array: [{media_type, data(base64)}]. Returns a clean copy or throws a 400 error. */
export function normalizeImages(images) {
  if (images == null) return [];
  if (!Array.isArray(images)) throw imgError('images must be a list');
  if (images.length > MAX_IMAGES) throw imgError(`at most ${MAX_IMAGES} images`);
  return images.map((im, i) => {
    const type = String(im?.media_type || '').toLowerCase(), data = im?.data;
    if (!IMAGE_TYPES.includes(type)) throw imgError(`image ${i + 1}: media_type must be one of ${IMAGE_TYPES.join(', ')}`);
    if (typeof data !== 'string' || !data || data.length % 4 === 1 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) throw imgError(`image ${i + 1}: data must be base64`);
    const bytes = Math.floor(data.length * 3 / 4) - (data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0);
    if (bytes > MAX_IMAGE_BYTES) throw imgError(`image ${i + 1} is larger than ${MAX_IMAGE_BYTES / 1048576} MB`);
    if (!MAGIC[type](Buffer.from(data.slice(0, 24), 'base64'))) throw imgError(`image ${i + 1}: the bytes are not a ${type} file`);
    return { media_type: type, data };
  });
}
/** The one stdin line for an image call: a stream-json user message with the images first, then the text. */
export function userMessageLine(prompt, images) {
  return JSON.stringify({ type: 'user', message: { role: 'user', content: [
    ...images.map(im => ({ type: 'image', source: { type: 'base64', media_type: im.media_type, data: im.data } })),
    { type: 'text', text: String(prompt ?? '') }] } }) + '\n';
}

/** Argument vector for one call. Fixed flags + model + system prompt only: the user's content goes on stdin.
 * `images: true` switches stdin to stream-json (and forces stream-json output, which the CLI requires with it). */
export function buildArgs({ model = MODELS.fast, system, stream = true, images = false } = {}) {
  const args = ['-p', '--model', model];
  if (stream || images) args.push('--output-format', 'stream-json', '--verbose', '--include-partial-messages');
  else args.push('--output-format', 'json');
  if (images) args.push('--input-format', 'stream-json');
  args.push(...SAFE_FLAGS);
  if (system) args.push('--system-prompt', system);
  return args;
}

// ---- Locating the CLI ----
// macOS/Linux: `claude` on PATH. Windows: the native installer's claude.exe (spawned directly, no shell). Only when the CLI was
// installed through npm (a `claude.cmd` shim, which Windows cannot execute without cmd.exe) do we use a shell, and then only
// with constant arguments (see buildShellArgs): nothing derived from user input ever reaches the command line.
const isFile = p => { try { return fs.statSync(p).isFile(); } catch { return false; } };
const listDir = d => { try { return fs.readdirSync(d); } catch { return []; } };
const verKey = v => v.split(/[.-]/).map(n => String(Number(n) || 0).padStart(6, '0')).join('.');

/** Claude Code copies that the Claude desktop app keeps for itself (newest version first). Used when no standalone install exists. */
export function desktopBundles({ env = process.env, platform = process.platform, readdir = listDir } = {}) {
  const P = platform === 'win32' ? path.win32 : path.posix;
  const roots = platform === 'win32' ? [env.APPDATA && P.join(env.APPDATA, 'Claude', 'claude-code'), env.LOCALAPPDATA && P.join(env.LOCALAPPDATA, 'Claude', 'claude-code')]
    : platform === 'darwin' ? [env.HOME && P.join(env.HOME, 'Library', 'Application Support', 'Claude', 'claude-code')]
    : [env.HOME && P.join(env.HOME, '.config', 'Claude', 'claude-code')];
  const names = platform === 'win32' ? ['claude.exe'] : ['claude', P.join('claude.app', 'Contents', 'MacOS', 'claude')];
  const out = [];
  for (const r of roots.filter(Boolean)) for (const v of readdir(r).filter(v => /^\d/.test(v)).sort((a, b) => verKey(b).localeCompare(verKey(a)))) for (const n of names) out.push(P.join(r, v, n));
  return out;
}

/** `{ bin, shell, kind }`. Injectable env/platform/exists so Windows behavior is testable anywhere. */
export function resolveClaude({ env = process.env, platform = process.platform, exists = isFile } = {}) {
  const win = platform === 'win32', P = win ? path.win32 : path.posix;
  const shellFor = bin => win && /\.(cmd|bat)$/i.test(bin);
  if (env.ASCEND_CLAUDE_BIN) return { bin: env.ASCEND_CLAUDE_BIN, shell: shellFor(env.ASCEND_CLAUDE_BIN), kind: 'override' };
  if (!win) {
    const home = env.HOME || '';
    const pathDirs = (env.PATH || '').split(':').filter(Boolean);
    const cands = [
      home && P.join(home, '.local', 'bin', 'claude'),
      home && P.join(home, '.claude', 'local', 'claude'),
      '/opt/homebrew/bin/claude',
      '/usr/local/bin/claude',
      home && P.join(home, '.npm-global', 'bin', 'claude'),
      ...pathDirs.map(d => P.join(d, 'claude')),
      ...desktopBundles({ env, platform }),
    ].filter(Boolean);
    for (const p of cands) if (exists(p)) return { bin: p, shell: false, kind: 'native' };
    return { bin: 'claude', shell: false, kind: 'path' };
  }
  const dirs = (env.PATH || env.Path || '').split(';').filter(Boolean);
  const native = [env.USERPROFILE && P.join(env.USERPROFILE, '.local', 'bin', 'claude.exe'), ...dirs.map(d => P.join(d, 'claude.exe')), ...desktopBundles({ env, platform })].filter(Boolean);
  for (const p of native) if (exists(p)) return { bin: p, shell: false, kind: 'native' };
  const shims = [...dirs.map(d => P.join(d, 'claude.cmd')), env.APPDATA && P.join(env.APPDATA, 'npm', 'claude.cmd')].filter(Boolean);
  for (const p of shims) if (exists(p)) return { bin: p, shell: true, kind: 'npm-shim' };
  return { bin: 'claude', shell: false, kind: 'path' };
}
export const claudeBin = (env, platform) => resolveClaude({ env, platform }).bin;

const SHELL_UNSAFE = /["%!\r\n\0]/;
const shellQuote = (s, what) => {
  if (SHELL_UNSAFE.test(s)) throw Object.assign(new Error(`cannot run Claude through the Windows shell: ${what} contains a character that cmd.exe would interpret. Install the native Claude Code (claude.exe) or set ASCEND_CLAUDE_BIN.`), { code: 'claude_error' });
  return `"${s}"`;
};

/**
 * Arguments for a shell-run `.cmd` shim. Everything is a constant flag, a model alias that passes a strict pattern, or a path we
 * created ourselves; the system prompt and MCP config go through files (`--system-prompt-file`, `--mcp-config <file>`) so no
 * free text and no JSON (quotes) ever sits on a cmd.exe command line. The prompt stays on stdin.
 */
export function buildShellArgs({ model = MODELS.fast, system, stream = true, dir, images = false } = {}) {
  if (!/^[A-Za-z0-9._\[\]-]{1,64}$/.test(model)) throw Object.assign(new Error(`model alias not allowed through the Windows shell: ${model}`), { code: 'claude_error' });
  const file = (name, text) => { const f = path.join(dir, name); fs.writeFileSync(f, text); return shellQuote(f, 'the temp path'); };
  const args = ['-p', '--model', model];
  if (stream || images) args.push('--output-format', 'stream-json', '--verbose', '--include-partial-messages'); else args.push('--output-format', 'json');
  if (images) args.push('--input-format', 'stream-json');
  args.push('--tools', '""', '--strict-mcp-config', '--mcp-config', file('mcp.json', '{"mcpServers":{}}'), '--disable-slash-commands', '--setting-sources', '""', '--no-session-persistence');
  if (system) args.push('--system-prompt-file', file('system.txt', system));
  return args;
}

/** Environment for the child: ours minus anything that would switch it to API-key billing. */
export function childEnv(env = process.env) {
  const e = { ...env };
  delete e.ANTHROPIC_API_KEY; delete e.ANTHROPIC_AUTH_TOKEN;
  return withoutJitless(e);
}

/** Drops the engine's own --jitless (macOS, DECISIONS.md 21) from NODE_OPTIONS so Node-based CLIs keep the JIT and
 * WebAssembly; any other NODE_OPTIONS the user set are kept. Mutates and returns `e`. */
export function withoutJitless(e) {
  if (e.NODE_OPTIONS == null) return e;
  const rest = String(e.NODE_OPTIONS).split(/\s+/).filter(t => t && t !== '--jitless').join(' ');
  if (rest) e.NODE_OPTIONS = rest; else delete e.NODE_OPTIONS;
  return e;
}

let emptyCwd = null;
/** An empty directory so no CLAUDE.md / project settings are ever picked up. */
function workDir() {
  if (!emptyCwd || !fs.existsSync(emptyCwd)) emptyCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'ascend-claude-'));
  return emptyCwd;
}

const AUTH_RE = /not logged in|please run \/?login|\/login|invalid api key|authentication|oauth|unauthorized|credit balance|401/i;
const aiError = (code, message, extra = {}) => Object.assign(new Error(message), { code, status: code === 'timeout' || code === 'aborted' ? 504 : 412, ...extra });

/**
 * Run one prompt through `claude -p`. `prompt` is written to stdin (with `images`: one stream-json user message holding the images and the prompt). Streams text deltas to onText.
 * Resolves {text, model, usage, firstTokenMs}. Rejects with err.code in
 * 'not_installed' | 'not_signed_in' | 'timeout' | 'aborted' | 'claude_error'.
 */
export function runClaude({ model = MODELS.fast, system, prompt, onText, signal, timeoutMs = 180_000, bin, shell, platform = process.platform, spawnImpl = spawn, env = childEnv(), cwd, argv, onToolUse, images } = {}) {
  // argv: a complete, pre-built argument vector (used by the calendar courier, which must allow exactly its connector's tools).
  // onToolUse(name): called for every tool call the model makes; returning false kills the child (defence in depth on top of --allowedTools).
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(aiError('aborted', 'cancelled'));
    let imgs = null;
    if (images?.length) { try { imgs = normalizeImages(images); } catch (e) { return reject(aiError('claude_error', e.message)); } }
    let child;
    const r = bin == null ? resolveClaude() : { bin, shell: !!shell };
    try {
      if (r.shell && argv) throw Object.assign(new Error('this feature needs the native Claude Code install (claude.exe), not the npm .cmd shim'), { code: 'claude_error' });
      if (r.shell) { // npm .cmd shim on Windows: constant args only, free text goes through files (see buildShellArgs)
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ascend-claude-args-'));
        try { child = spawnImpl(shellQuote(r.bin, 'the claude path'), buildShellArgs({ model, system, dir, images: !!imgs }), { cwd: cwd || workDir(), env, shell: true, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }); }
        catch (e) { fs.rmSync(dir, { recursive: true, force: true }); throw e; }
        child.once?.('close', () => fs.rmSync(dir, { recursive: true, force: true }));
      } else child = spawnImpl(r.bin, argv || buildArgs({ model, system, images: !!imgs }), { cwd: cwd || workDir(), env, shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (e) { return reject(e.code === 'ENOENT' ? aiError('not_installed', 'Claude Code is not installed') : aiError('claude_error', e.message)); }
    const t0 = Date.now();
    let text = '', firstTokenMs = null, usage = {}, resolvedModel = null, resultLine = null, buf = '', stderr = '', settled = false;
    const finish = (fn, v) => { if (settled) return; settled = true; clearTimeout(timer); signal?.removeEventListener?.('abort', onAbort); fn(v); };
    const kill = () => { try { if (r.shell && platform === 'win32' && child.pid) spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }); else child.kill('SIGKILL'); } catch {} };
    const timer = setTimeout(() => { kill(); finish(reject, aiError('timeout', `Claude did not answer within ${Math.round(timeoutMs / 1000)} s`)); }, timeoutMs);
    const onAbort = () => { kill(); finish(reject, aiError('aborted', 'cancelled')); };
    signal?.addEventListener?.('abort', onAbort, { once: true });

    const onLine = line => {
      if (!line.trim()) return;
      let j; try { j = JSON.parse(line); } catch { return; }
      if (j.type === 'stream_event') {
        const ev = j.event || {};
        if (ev.type === 'message_start') resolvedModel = ev.message?.model || resolvedModel;
        else if (ev.type === 'content_block_delta' && ev.delta?.type === 'text_delta' && ev.delta.text) {
          if (firstTokenMs == null) firstTokenMs = Date.now() - t0;
          text += ev.delta.text; onText?.(ev.delta.text);
        }
      } else if (j.type === 'assistant' && onToolUse) {
        for (const c of j.message?.content || []) if (c.type === 'tool_use' && onToolUse(c.name, c.input) === false) { kill(); finish(reject, aiError('tool_denied', `Claude tried to use a tool that is not allowed: ${c.name}`)); }
      } else if (j.type === 'result') resultLine = j;
    };
    child.stdout.on('data', d => { buf += d.toString('utf8'); let i; while ((i = buf.indexOf('\n')) >= 0) { onLine(buf.slice(0, i)); buf = buf.slice(i + 1); } });
    child.stderr?.on('data', d => { if (stderr.length < 4000) stderr += d.toString('utf8'); });
    child.on('error', e => finish(reject, e.code === 'ENOENT' ? aiError('not_installed', 'Claude Code is not installed (the `claude` command was not found)') : aiError('claude_error', e.message)));
    child.on('close', code => {
      if (buf.trim()) onLine(buf);
      if (resultLine) {
        const r = resultLine, u = r.usage || {};
        usage = { input_tokens: (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) || null, output_tokens: u.output_tokens ?? null };
        if (r.is_error) {
          const msg = String(r.result || stderr || 'Claude returned an error').slice(0, 300);
          return finish(reject, AUTH_RE.test(msg) ? aiError('not_signed_in', `Claude is not signed in: ${msg}`) : aiError('claude_error', msg));
        }
        if (!text && typeof r.result === 'string') { text = r.result; if (text) onText?.(text); }
      } else if (code !== 0 || !text) {
        const msg = (stderr || `claude exited with code ${code}`).trim().slice(0, 300);
        return finish(reject, AUTH_RE.test(msg) ? aiError('not_signed_in', `Claude is not signed in: ${msg}`) : aiError('claude_error', msg));
      }
      finish(resolve, { text, finalText: typeof resultLine?.result === 'string' ? resultLine.result : text, model: resolvedModel || model, usage, firstTokenMs });
    });
    child.stdin.on('error', () => {});
    child.stdin.end(imgs && !argv ? userMessageLine(prompt, imgs) : prompt ?? '');
  });
}

/** Cheap one-shot: run, return the whole text (no streaming callback). */
export const runClaudeText = opts => runClaude(opts).then(r => r.text);

/**
 * Availability: `claude --version` (installed) then one tiny `-p` call (signed in). Cached; failures expire quickly so
 * installing or signing in is noticed. `{ installed, version, signed_in, error }`.
 */
export function createClaude({ bin, shell, platform = process.platform, spawnImpl = spawn, env = childEnv(), okTtlMs = 10 * 60_000, failTtlMs = 15_000, probeTimeoutMs = 60_000 } = {}) {
  let cache = null, inflight = null;
  const resolved = bin == null ? resolveClaude({ env, platform }) : { bin, shell: !!shell };
  bin = resolved.bin; shell = resolved.shell;
  const run = opts => runClaude({ bin, shell, platform, spawnImpl, env, ...opts }).then(r => { if (cache && !cache.signed_in) cache = null; else if (cache) cache.at = Date.now(); return r; },
    e => { if (e.code === 'not_signed_in') cache = { installed: true, version: cache?.version ?? null, signed_in: false, error: e.message, at: Date.now() }; throw e; });
  const version = () => new Promise(resolve => {
    let out = '', done = false, c;
    const fin = v => { if (!done) { done = true; clearTimeout(t); resolve(v); } };
    const t = setTimeout(() => { try { c?.kill('SIGKILL'); } catch {} fin({ error: 'claude --version timed out' }); }, 15_000);
    try { c = spawnImpl(shell ? shellQuote(bin, 'the claude path') : bin, ['--version'], { cwd: workDir(), env, shell: !!shell, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }); } catch (e) { return fin({ missing: e.code === 'ENOENT', error: e.message }); }
    c.stdout.on('data', d => { out += d; });
    c.on('error', e => fin({ missing: e.code === 'ENOENT', error: e.message }));
    c.on('close', code => fin(code === 0 && out.trim() ? { version: out.trim().replace(/\s*\(Claude Code\)\s*$/, '') } : { error: `claude --version exited with code ${code}` }));
  });
  // `claude auth status` reads the saved login: free, no tokens. Only an unclear answer falls back to a one-word paid probe.
  const authStatus = () => new Promise(resolve => {
    let out = '', c; const t = setTimeout(() => { try { c?.kill('SIGKILL'); } catch {} resolve(null); }, 15_000);
    try { c = spawnImpl(shell ? shellQuote(bin, 'the claude path') : bin, ['auth', 'status', '--json'], { cwd: workDir(), env, shell: !!shell, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }); } catch { clearTimeout(t); return resolve(null); }
    c.stdout.on('data', d => { out += d; });
    c.on('error', () => { clearTimeout(t); resolve(null); });
    c.on('close', () => { clearTimeout(t); try { const j = JSON.parse(out); resolve(typeof j.loggedIn === 'boolean' ? j.loggedIn : null); } catch { resolve(null); } });
  });
  async function probe() {
    const v = await version();
    if (v.error) return { installed: false, version: null, signed_in: false, error: v.missing ? 'Claude Code is not installed on this computer.' : v.error };
    const a = await authStatus();
    if (a === true) return { installed: true, version: v.version, signed_in: true, error: null };
    if (a === false) return { installed: true, version: v.version, signed_in: false, error: 'not signed in' };
    try { await runClaude({ model: MODELS.fast, prompt: 'Reply with the single word OK.', bin, shell, platform, spawnImpl, env, timeoutMs: probeTimeoutMs }); return { installed: true, version: v.version, signed_in: true, error: null }; }
    catch (e) { return { installed: true, version: v.version, signed_in: false, error: e.message }; }
  }
  async function status({ force = false } = {}) {
    if (!force && cache && Date.now() - cache.at < (cache.signed_in ? okTtlMs : failTtlMs)) { const { at, ...s } = cache; return s; }
    inflight ||= probe().finally(() => { inflight = null; });
    const s = await inflight; cache = { ...s, at: Date.now() };
    return s;
  }
  let loginChild = null;
  /** Starts `claude auth login --claudeai` in the background (no terminal). It opens the browser; we also hand back the link
   * in case the browser does not open. The process waits for the browser to finish, then exits; killed after 10 minutes. */
  function login({ waitMs = 8000 } = {}) {
    if (shell) throw Object.assign(new Error('Sign-in from the app needs the native Claude Code install. Press Install Claude Code.'), { status: 400 });
    try { loginChild?.kill('SIGKILL'); } catch {}
    return new Promise((resolve, reject) => {
      let out = '', done = false, c;
      const fin = v => { if (!done) { done = true; clearTimeout(t); resolve(v); } };
      const t = setTimeout(() => fin({ started: true, url: null }), waitMs);
      try { c = loginChild = spawnImpl(bin, ['auth', 'login', '--claudeai'], { cwd: workDir(), env, shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }); }
      catch (e) { clearTimeout(t); return reject(Object.assign(new Error(e.code === 'ENOENT' ? 'Claude Code is not installed' : e.message), { status: 400 })); }
      const kill = setTimeout(() => { try { c.kill('SIGKILL'); } catch {} }, 10 * 60_000); kill.unref?.();
      const onData = d => { out += d; const m = out.match(/https:\/\/claude\.(?:ai|com)\/\S+/); if (m) fin({ started: true, url: m[0] }); };
      c.stdout?.on('data', onData); c.stderr?.on('data', onData);
      c.on('error', e => { clearTimeout(t); if (!done) { done = true; reject(Object.assign(new Error(e.code === 'ENOENT' ? 'Claude Code is not installed' : e.message), { status: 400 })); } });
      c.on('close', () => { clearTimeout(kill); cache = null; if (loginChild === c) loginChild = null; fin({ started: true, url: null, finished: true }); });
    });
  }
  return { run, status, login };
}

/** Command that runs the official Claude Code installer, hidden, with no terminal. Constant strings only. */
export function installCommand(platform = process.platform) {
  if (platform === 'win32') return ['powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', 'irm https://claude.ai/install.ps1 | iex']];
  return ['/bin/bash', ['-c', 'curl -fsSL https://claude.ai/install.sh | bash']];
}
export function installClaude({ platform = process.platform, spawnImpl = spawn, env = childEnv(), timeoutMs = 10 * 60_000 } = {}) {
  const [cmd, args] = installCommand(platform);
  return new Promise((resolve, reject) => {
    let log = '', c;
    try { c = spawnImpl(cmd, args, { env, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }); } catch (e) { return reject(Object.assign(new Error(e.message), { status: 502 })); }
    const t = setTimeout(() => { try { c.kill('SIGKILL'); } catch {} reject(Object.assign(new Error('installer took more than 10 minutes'), { status: 504 })); }, timeoutMs);
    const add = d => { if (log.length < 4000) log += d; };
    c.stdout?.on('data', add); c.stderr?.on('data', add);
    c.on('error', e => { clearTimeout(t); reject(Object.assign(new Error(e.message), { status: 502 })); });
    c.on('close', code => { clearTimeout(t); code === 0 ? resolve({ installed: true }) : reject(Object.assign(new Error(`installer failed (code ${code}): ${log.trim().slice(-300)}`), { status: 502 })); });
  });
}
