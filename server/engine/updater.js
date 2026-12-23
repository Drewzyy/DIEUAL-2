// Self-update for the packaged exe (Windows .exe, macOS Mach-O binary). On launch: ask GitHub for the latest release; if newer, download the exe next to
// the current one, verify size (and sha256 when GitHub publishes a digest), then swap files. Windows lets a running exe be
// renamed, so: current → .old, new → current. The new version runs on next launch; .old is kept for rollback.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const REPO = 'Drewzyy/DIEUAL-2';

export function compareVersions(a, b) {
  const pa = String(a).replace(/^v/, '').split('.').map(Number), pb = String(b).replace(/^v/, '').split('.').map(Number);
  for (let i = 0; i < 3; i++) if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0) ? 1 : -1;
  return 0;
}

/** Pick the release asset for a platform: Windows → *.exe, macOS → exactly "MCAT-Ascend-macos". */
export function pickAsset(assets, platform = process.platform) {
  // exact name first: releases also carry the desktop installer (MCAT-Ascend-Setup.exe), which must never replace the standalone exe
  if (platform === 'win32') return (assets || []).find(a => a.name === 'MCAT-Ascend.exe') || (assets || []).find(a => /\.exe$/i.test(a.name) && !/setup/i.test(a.name));
  if (platform === 'darwin') return (assets || []).find(a => a.name === 'MCAT-Ascend-macos');
  return undefined;
}

/** Magic-byte check: Windows PE ("MZ"), macOS Mach-O 64-bit little-endian (cf fa ed fe) or fat/universal (ca fe ba be). */
export function validateExecutable(buf, platform = process.platform) {
  if (platform === 'win32') return buf.length > 2 && buf.subarray(0, 2).toString('latin1') === 'MZ';
  if (platform === 'darwin') { const m = buf.subarray(0, 4).toString('hex'); return buf.length > 4 && (m === 'cffaedfe' || m === 'cafebabe'); }
  return false;
}

export async function checkForUpdate(current, { fetchImpl = fetch, repo = REPO, platform = process.platform } = {}) {
  const r = await fetchImpl(`https://api.github.com/repos/${repo}/releases/latest`, { headers: { accept: 'application/vnd.github+json', 'user-agent': 'mcat-ascend-updater' } });
  if (!r.ok) throw new Error(`GitHub ${r.status}`);
  const rel = await r.json();
  const asset = pickAsset(rel.assets, platform);
  return { current, latest: rel.tag_name, assets: rel.assets || [], newer: compareVersions(rel.tag_name, current) > 0, notes: rel.body || '', url: rel.html_url,
    asset: asset ? { name: asset.name, size: asset.size, url: asset.browser_download_url, sha256: /^sha256:([0-9a-f]{64})$/.exec(asset.digest || '')?.[1] || null } : null };
}

/** Download + verify + swap. Returns {applied, version}. Never touches the data folder. */
export async function stageUpdate(info, exePath, { fetchImpl = fetch, platform = process.platform } = {}) {
  if (!info.newer || !info.asset) return { applied: false, reason: 'no newer exe' };
  const dir = path.dirname(exePath), base = path.basename(exePath, '.exe'), ext = platform === 'win32' ? '.exe' : '';
  const tmp = path.join(dir, `${base}.download`), old = path.join(dir, `${base}.old${ext}`);
  const r = await fetchImpl(info.asset.url, { headers: { 'user-agent': 'mcat-ascend-updater' } });
  if (!r.ok) throw new Error(`download failed: ${r.status}`);
  const buf = Buffer.from(await r.arrayBuffer());
  if (buf.length !== info.asset.size) throw new Error(`size mismatch (${buf.length} vs ${info.asset.size})`);
  if (info.asset.sha256 && crypto.createHash('sha256').update(buf).digest('hex') !== info.asset.sha256) throw new Error('checksum mismatch');
  if (!validateExecutable(buf, platform)) throw new Error(platform === 'darwin' ? 'download is not a macOS executable' : 'download is not a Windows executable');
  fs.writeFileSync(tmp, buf);
  if (platform === 'darwin') fs.chmodSync(tmp, 0o755);
  try { fs.rmSync(old, { force: true }); } catch {}
  fs.renameSync(exePath, old);
  try { fs.renameSync(tmp, exePath); } catch (e) { fs.renameSync(old, exePath); throw e; } // roll back
  return { applied: true, version: info.latest, previous: old };
}

/** Desktop (Tauri) installer asset: Windows → MCAT-Ascend-Setup.exe, macOS → MCAT-Ascend.dmg. */
export function pickInstaller(assets, platform = process.platform) {
  const name = platform === 'win32' ? 'MCAT-Ascend-Setup.exe' : platform === 'darwin' ? 'MCAT-Ascend.dmg' : null;
  return name ? (assets || []).find(a => a.name === name) : undefined;
}

/** The .app bundle that contains a running binary, or null. */
export function appBundleOf(execPath) {
  const i = execPath.indexOf('.app/');
  return i < 0 ? null : execPath.slice(0, i + 4);
}

/**
 * Desktop update, run only when the user clicks "Update now". Downloads the installer, verifies size + sha256,
 * then hands off: Windows runs the NSIS installer (it closes the running app and reinstalls in place);
 * macOS mounts the dmg, copies the new .app over the current one, and reopens it after this app quits.
 * Data lives outside the app folder, so it is never touched.
 */
export async function installDesktopUpdate(info, { fetchImpl = fetch, platform = process.platform, execPath = process.execPath,
  tmpDir, spawnImpl, parentPid = Number(process.env.ASCEND_PARENT_PID) || null } = {}) {
  const asset = pickInstaller(info.assets, platform);
  if (!info.newer) return { started: false, reason: 'already up to date' };
  if (!asset) throw new Error('This release has no installer for this computer');
  const r = await fetchImpl(asset.browser_download_url, { headers: { 'user-agent': 'mcat-ascend-updater' } });
  if (!r.ok) throw new Error(`download failed: ${r.status}`);
  const buf = Buffer.from(await r.arrayBuffer());
  if (buf.length !== asset.size) throw new Error(`size mismatch (${buf.length} vs ${asset.size})`);
  const sha = /^sha256:([0-9a-f]{64})$/.exec(asset.digest || '')?.[1];
  if (sha && crypto.createHash('sha256').update(buf).digest('hex') !== sha) throw new Error('checksum mismatch');
  const dir = fs.mkdtempSync(path.join(tmpDir || (await import('node:os')).tmpdir(), 'ascend-update-'));
  const file = path.join(dir, asset.name);
  fs.writeFileSync(file, buf);
  const spawn = spawnImpl || (await import('node:child_process')).spawn;
  const go = (cmd, args) => { const c = spawn(cmd, args, { detached: true, stdio: 'ignore' }); c.unref?.(); return c; };
  if (platform === 'win32') {
    // Silent install (/S), then reopen the app. The app exe sits next to this engine sidecar.
    const exeDir = path.dirname(execPath);
    let appExe = null;
    try { appExe = fs.readdirSync(exeDir).find(n => /\.exe$/i.test(n) && !/engine|uninstall/i.test(n)); } catch {}
    const ps = s => `'${String(s).replace(/'/g, "''")}'`;
    const cmd = [
      parentPid ? `Wait-Process -Id ${parentPid} -ErrorAction SilentlyContinue` : `Start-Sleep 2`,
      `Start-Process -Wait -FilePath ${ps(file)} -ArgumentList '/S'`,
      appExe ? `Start-Process -FilePath ${ps(path.join(exeDir, appExe))}` : '',
    ].filter(Boolean).join('; ');
    go('powershell.exe', ['-NoProfile', '-WindowStyle', 'Hidden', '-Command', cmd]);
    if (parentPid) { try { process.kill(parentPid); } catch {} }
    return { started: true, file, how: 'silent-installer', relaunch: appExe };
  }
  const app = appBundleOf(execPath);
  if (!app) throw new Error('Cannot find the installed MCAT Ascend.app to replace');
  const q = s => `'${String(s).replace(/'/g, `'\\''`)}'`;
  const mnt = path.join(dir, 'mnt');
  const script = [
    `set -e`,
    parentPid ? `while kill -0 ${parentPid} 2>/dev/null; do sleep 1; done` : `sleep 2`,
    `hdiutil attach -nobrowse -readonly -mountpoint ${q(mnt)} ${q(file)}`,
    `src=$(ls -d ${q(mnt)}/*.app | head -n 1)`,
    `rm -rf ${q(app + '.old')}; mv ${q(app)} ${q(app + '.old')}`,
    `ditto "$src" ${q(app)} || { mv ${q(app + '.old')} ${q(app)}; hdiutil detach ${q(mnt)}; exit 1; }`,
    `hdiutil detach ${q(mnt)} || true`,
    `xattr -dr com.apple.quarantine ${q(app)} 2>/dev/null || true`,
    `rm -rf ${q(app + '.old')}`,
    `open ${q(app)}`,
  ].join('\n');
  fs.writeFileSync(path.join(dir, 'install.sh'), script, { mode: 0o755 });
  go('/bin/sh', [path.join(dir, 'install.sh')]);
  if (parentPid) { try { process.kill(parentPid, 'SIGTERM'); } catch {} }
  return { started: true, file, how: 'replace-app', app };
}
