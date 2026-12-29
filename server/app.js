// HTTP layer for the local intelligence engine. Binds to loopback only; every /api call needs the install token.
import { suggestTags, tagMiss } from './engine/missTags.js';
import { motivation } from './engine/motivation.js';
import { getReflection, saveReflection } from './engine/reflections.js';
import http from 'node:http';
import { trackerReport } from './engine/tracker.js';
import { installFetchFallback } from './engine/httpFetch.js';
installFetchFallback(); // jitless (macOS) has no WebAssembly, so the built-in fetch can't run
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb, backup, ensureToken } from './db.js';
import { seedCurriculum } from './engine/curriculum.js';
import * as S from './engine/services.js';
import { ERROR_LABELS, reclassifyMisses } from './engine/errorTypes.js';
import { generateMission, getMission, updateTask, removeTask } from './engine/missions.js';
import { AnkiClient, syncAnki, addCard, ankiSummary, ankiProgress, ankiDecks, recordAnkiLive, ankiLive } from './engine/anki.js';
import { indexVault, searchVault, readNote, coverage } from './engine/vault.js';
import { askTutor, routeModel } from './engine/tutor.js';
import { confirmProposal } from './engine/tutor-tools.js';
import { generateQuestion, listGenerated, revealKey, suggestCard } from './engine/generator.js';
import { createClaude, installClaude, MODELS, normalizeImages } from './engine/claude.js';
import { createProviders } from './engine/providers.js';
import { createDrill } from './engine/drill.js';
import * as G from './engine/gcal.js';
import { createGcalScheduler } from './engine/gcal.js';
import { CALENDAR_NAME } from './engine/calendarPlan.js';

import os from 'node:os';
import * as sea from 'node:sea';
import { getMeta, setMeta } from './db.js';
import { seedVault, guessConcepts } from './engine/vault.js';
import { reoptimizePlan, getPlanSettings, setPlanSettings } from './engine/planReopt.js';
import { buildSession } from './engine/session.js';
import { importCommandCenter, importProgress, planToday, planSchedule, setItemDone, addPlanItem, editPlanItem, movePlanItemToDay, removePlanItem, reorderPlanItems, COACH_DIR, setPlanActual } from './engine/plan.js';
import { proposePlanChanges, applyPlanChanges } from './engine/planPrompt.js';
import { checkForUpdate, stageUpdate, installDesktopUpdate } from './engine/updater.js';
import { importTracker } from './engine/trackerImport.js';
import { importAuto, MAX_IMPORT_BYTES } from './engine/importAuto.js';
import { importImage, imageType } from './engine/imageImport.js';
import { spawn } from 'node:child_process';
import { getArsenal, getStrategies, saveStratNote } from './engine/arsenal.js';
import { writeArsenalNotes } from './engine/arsenalVault.js';
import { bulkAttempts } from './engine/bulkAttempts.js';
import * as PX from './engine/practiceExam.js';
import { buildReport } from './engine/reports.js';
import { startReview, finishReview, reviewTarget, openTopics } from './engine/review.js';
import { topicPage, setTopicLink } from './engine/topic.js';
import * as M from './engine/media.js';
import * as N from './engine/notifications.js';
import * as D from './engine/discord.js';
import * as LM from './engine/methods.js';
import { startSyncLoop, syncStatus, importSyncFiles, writeSyncFile } from './engine/sync.js';

export const IS_SEA = (() => { try { return sea.isSea(); } catch { return false; } })();
// Version: package.json is embedded as an asset in the exe; read from disk in development.
export const VERSION = (() => { try {
  return JSON.parse(IS_SEA ? Buffer.from(sea.getAsset('package.json')).toString() : fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
} catch { return '0.0.0'; } })();
const ROOT = IS_SEA ? path.dirname(process.execPath) : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// Packaged app keeps user data in the home folder so updates never touch it.
// Portable: the packaged app keeps everything in a folder beside the exe (same drive). ASCEND_HOME overrides.
export const DEFAULT_HOME = process.env.ASCEND_HOME || (IS_SEA ? portableHome() : ROOT);
export function portableHome(execPath = process.execPath, platform = process.platform, home = os.homedir()) {
  // macOS: a quarantined binary run from Downloads/DMG is App-Translocated to a read-only mount; use a stable folder instead.
  const fallback = platform === 'darwin' ? path.join(home, 'Documents', 'MCAT Ascend') : path.join(home, 'MCAT Ascend');
  if (platform === 'darwin' && execPath.includes('/AppTranslocation/')) return fallback;
  const dir = path.join(path.dirname(execPath), 'MCAT Ascend Data');
  try { fs.mkdirSync(dir, { recursive: true }); fs.accessSync(dir, fs.constants.W_OK); return dir; }
  catch { return fallback; } // exe folder not writable (read-only volume, DMG)
}
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json', '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8' };

export function createApp({ dataDir = path.join(DEFAULT_HOME, 'data'), vaultDir: vaultArg, dbFile, anki, fetchImpl, claude, gcalRun } = {}) {
  const db = openDb(dbFile || path.join(dataDir, 'ascend.sqlite'));
  let vaultDir = vaultArg || process.env.ASCEND_VAULT || getMeta(db, 'vault_path') || path.join(DEFAULT_HOME, 'vault');
  // Notes the app has offered before are remembered, so a note you deleted is not brought back by a later update.
  const bundledNotes = () => IS_SEA ? readSeaVault() : readDirFiles(path.join(ROOT, 'vault'));
  function offerNewNotes(dir) {
    const offered = new Set(JSON.parse(getMeta(db, 'offered_notes') || '[]'));
    const all = bundledNotes(), fresh = Object.fromEntries(Object.entries(all).filter(([rel]) => !offered.has(rel)));
    const added = seedVault(dir, fresh);
    setMeta(db, 'offered_notes', JSON.stringify([...new Set([...offered, ...Object.keys(all)])]));
    return added;
  }
  if (IS_SEA && !fs.existsSync(vaultDir)) offerNewNotes(vaultDir);
  // After an app update: refresh the bundled extension folder and add new starter notes to the vault (never overwrite).
  const extDir = IS_SEA ? path.join(DEFAULT_HOME, 'extension') : path.join(ROOT, 'extension');
  const componentUpdate = { extension: null, vault_notes_added: 0 };
  if (getMeta(db, 'components_version') !== VERSION) {
    try { if (IS_SEA) componentUpdate.extension = writeBundledExtension(extDir); } catch (e) { componentUpdate.extension_error = e.message; }
    try { if (fs.existsSync(vaultDir)) componentUpdate.vault_notes_added = offerNewNotes(vaultDir); } catch (e) { componentUpdate.vault_error = e.message; }
    setMeta(db, 'components_version', VERSION);
    componentUpdate.updated_to = VERSION;
  }
  seedCurriculum(db);
  if (getMeta(db, 'rebuild_concepts') === '1') { S.rebuildConceptStates(db); setMeta(db, 'rebuild_concepts', '0'); } // a migration removed repeated attempts
  reclassifyMisses(db); // misses logged before types were read from the student's note
  M.seedMedia(db);
  const token = ensureToken(db);
  // Claude first; Codex then Gemini only when Claude fails and those CLIs are installed and signed in. Tests inject `claude` and get no fallback.
  const ai = claude ? claude : createProviders({ claude: createClaude(), getPrefer: () => getMeta(db, 'ai_prefer') || 'claude' });
  const ankiClient = anki || new AnkiClient(process.env.ANKICONNECT_URL);
  try { indexVault(db, vaultDir); } catch (e) { console.warn('vault index:', e.message); }

  const routes = [];
  const on = (method, pattern, fn, opts = {}) => routes.push({ method, re: new RegExp('^' + pattern.replace(/:(\w+)/g, '(?<$1>[^/]+)') + '$'), fn, opts });
  const today = () => S.today();

  on('GET', '/api/profile', () => S.getProfile(db));
  on('PUT', '/api/profile', ({ body }) => S.updateProfile(db, body, { rejectPast: true }));
  on('GET', '/api/dashboard', () => {
    const p = S.getProfile(db);
    const mastery = S.conceptMastery(db);
    const tested = mastery.filter(m => m.n > 0);
    const attempts = db.prepare(`SELECT count(*) n, sum(correct) k, sum(date(attempted_at)>=date('now','-6 days')) week FROM question_attempt`).get();
    const studyMin = db.prepare(`SELECT coalesce(sum((julianday(ended_at)-julianday(started_at))*1440),0) m, sum(date(started_at)>=date('now','-6 days')) week FROM study_session WHERE ended_at IS NOT NULL`).get();
    const daysLeft = p.exam_date ? Math.ceil(S.daysBetween(today(), p.exam_date)) : null;
    return {
      profile: p, days_to_exam: daysLeft == null ? null : Math.max(0, daysLeft), exam_passed: daysLeft != null && daysLeft < 0,
      mission: getMission(db, today()), sections: S.sectionSummary(db), calibration: S.calibration(db),
      weak_topics: S.weakTopics(db),
      weakest: tested.filter(m => m.n >= 2).sort((a, b) => a.accuracy_smoothed - b.accuracy_smoothed).slice(0, 5),
      concepts_tested: tested.length, concepts_total: mastery.length,
      attempts, study_minutes: Math.round(studyMin.m), resources: S.listResources(db).filter(r => !r.origin), arsenal: getArsenal(db), exams: S.examTrajectory(db),
      anki: ankiSummary(db), streak: S.streakInfo(db), patterns: S.errorPatterns(db), media_recs: M.recommendMedia(db),
      open_missed: S.dueMisses(db).count,
    };
  });
  on('GET', '/api/resources', () => S.listResources(db));
  on('POST', '/api/resources', ({ body }) => ({ id: S.saveResource(db, body) }));
  on('POST', '/api/resources/:id/progress', ({ params, body }) => ({ completed_items: S.bumpResource(db, params.id, body.n) }));
  on('DELETE', '/api/resources/:id', ({ params }) => ({ deleted: db.prepare('DELETE FROM resource WHERE id=?').run(+params.id).changes }));
  on('GET', '/api/curriculum', () => {
    const topics = db.prepare('SELECT * FROM topic ORDER BY section, foundational_concept, id').all();
    const m = S.conceptMastery(db);
    return topics.map(t => ({ ...t, concepts: m.filter(c => c.topic_id === t.id) }));
  });
  on('GET', '/api/meta', () => ({ error_categories: S.ERROR_CATEGORIES, error_labels: ERROR_LABELS, sources: S.SOURCES }));
  on('POST', '/api/attempts', ({ body }) => S.recordAttempt(db, body));
  on('POST', '/api/attempts/bulk', ({ body }) => bulkAttempts(db, body));
  on('PUT', '/api/attempts/:id', ({ params, body }) => S.updateAttempt(db, +params.id, body) || err(404, 'attempt not found'));
  on('DELETE', '/api/attempts/:id', ({ params }) => S.deleteAttempt(db, +params.id) || err(404, 'attempt not found'));
  on('GET', '/api/reflection', ({ query }) => getReflection(db, query.get('date') || undefined));
  on('PUT', '/api/reflection', ({ body }) => saveReflection(db, body));
  on('GET', '/api/media', ({ query }) => ({ items: M.listMedia(db, { kind: query.get('kind') || undefined, concept_id: query.get('concept') || undefined }), recommended: M.recommendMedia(db),
    note: 'Curated rows were fetched and confirmed on the date shown. Rows you add are marked as yours and are only called reachable after you press Check link and the fetch succeeds.' }));
  on('POST', '/api/media', ({ body }) => M.addMedia(db, body));
  on('DELETE', '/api/media/:id', ({ params }) => M.deleteMedia(db, +params.id));
  on('POST', '/api/media/:id/check', async ({ params }) => M.checkMedia(db, +params.id, { fetchImpl: fetchImpl || globalThis.fetch }));
  // End-of-day weak-topic drill. `run(prompt,{tier,system})` adapts the AI runner (tests inject a fake through `claude.run`).
  const drill = createDrill(db, { run: async (prompt, { tier = 'standard', system } = {}) => ({ text: (await ai.run({ model: MODELS[tier] || MODELS.fast, system, prompt })).text, provider: 'cli' }) });
  on('GET', '/api/drill/weak', () => ({ concepts: drill.weak(), stats: drill.stats() }));
  on('GET', '/api/drill/state', () => drill.state());
  on('POST', '/api/drill/start', ({ body }) => drill.start({ concept: body?.concept }));
  on('POST', '/api/drill/answer', ({ body }) => drill.answer(body || {}));
  on('POST', '/api/media/:id/question', async ({ params }) => M.makeQuestion(db, +params.id, { runClaude: ai.run }));
  on('GET', '/api/notifications/settings', () => ({ ...N.getSettings(db), in_shell: process.env.ASCEND_SHELL === 'tauri', labels: N.TYPE_LABEL }));
  on('PUT', '/api/notifications/settings', ({ body }) => ({ ...N.saveSettings(db, body), in_shell: process.env.ASCEND_SHELL === 'tauri', labels: N.TYPE_LABEL }));
  on('GET', '/api/notifications/due', ({ query }) => N.pollDue(db, new Date(), { via: query.get('via') === 'shell' ? 'shell' : 'web' }));
  on('GET', '/api/notifications/preview', () => N.preview(db, new Date()));
  on('POST', '/api/notifications/:id/respond', ({ params, body }) => N.respond(db, +params.id, body, new Date()));
  on('POST', '/api/notifications/opened', () => N.opened(db, new Date()));
  on('POST', '/api/notifications/pause', ({ body }) => N.pause(db, body, new Date()));
  on('GET', '/api/notifications/history', () => N.history(db));
  // Discord webhook (notifications only; no bot). The URL is saved to a local secrets file and is never returned, exported or synced.
  on('GET', '/api/discord', () => D.state(db, dataDir));
  on('PUT', '/api/discord', ({ body }) => { if (body?.url != null && body.url !== '') D.setWebhookUrl(dataDir, body.url); D.saveSettings(db, body || {}); return D.state(db, dataDir); });
  on('DELETE', '/api/discord/url', () => { D.removeWebhookUrl(dataDir); D.saveSettings(db, { enabled: false }); setMeta(db, 'discord_backoff', '{}'); return D.state(db, dataDir); });
  on('POST', '/api/discord/test', async () => { const r = await D.sendTest({ db, dataDir, fetchImpl }); return { ok: r.ok, status: r.status, error: r.message || null, retry_after: r.retry_after ?? null, ...D.state(db, dataDir) }; });
  on('GET', '/api/methods', () => LM.methodReport(db));
  on('GET', '/api/tracker', () => trackerReport(db));
  on('GET', '/api/patterns/answers', ({ query }) => S.answerPatterns(db, { q_type: query.get('q_type') || undefined, section: query.get('section') || undefined }));
  on('GET', '/api/nav', () => { try { return JSON.parse(getMeta(db, 'nav_layout') || 'null') || { primary: null }; } catch { return { primary: null }; } });
  on('PUT', '/api/nav', ({ body }) => { const p = Array.isArray(body?.primary) ? body.primary.filter(x => typeof x === 'string' && /^[a-z]+$/.test(x)).slice(0, 30) : null; setMeta(db, 'nav_layout', JSON.stringify({ primary: p })); return { primary: p }; });
  on('GET', '/api/arsenal', () => getArsenal(db));
  on('GET', '/api/strategies', () => getStrategies(db));
  on('PUT', '/api/strategies/notes/:key', ({ params, body }) => saveStratNote(db, params.key, body.body));
  on('POST', '/api/arsenal/notes', () => writeArsenalNotes(db, vaultDir));
  on('GET', '/api/missed', ({ query }) => S.listMissed(db, { status: query.get('status') || undefined, days: +query.get('days') || undefined, archived: query.get('archived') !== '0' }));
  on('GET', '/api/missed/due', () => { const d = S.dueMisses(db); return { ...d, items: d.items.map(m => m.concept_id ? m : { ...m, suggestions: suggestTags(db, m) }) }; });
  on('PUT', '/api/missed/:id/tag', ({ params, body }) => tagMiss(db, +params.id, body));
  on('POST', '/api/missed/archive-old', ({ body }) => S.archiveOldMissed(db, { days: +body?.days || 3 }));
  on('PUT', '/api/missed/:id', ({ params, body }) => S.reviewMissed(db, +params.id, body));
  on('GET', '/api/patterns', () => S.errorPatterns(db));
  on('GET', '/api/errors/week', () => S.weekErrorTypes(db));
  on('POST', '/api/review/start', ({ body }) => startReview(db, body.attempt_id));
  on('POST', '/api/review/:id/finish', ({ params, body }) => finishReview(db, +params.id, { understood: body.understood }));
  on('GET', '/api/review/target', () => reviewTarget(db));
  on('GET', '/api/review/open-topics', () => openTopics(db));
  on('GET', '/api/topic/:id', ({ params }) => topicPage(db, params.id));
  on('POST', '/api/topic/:id/link', ({ params, body }) => setTopicLink(db, params.id, body));
  on('GET', '/api/mission', () => generateMission(db));
  on('POST', '/api/mission/regenerate', () => generateMission(db, new Date(), { force: true }));
  on('PUT', '/api/mission/task/:id', ({ params, body }) => updateTask(db, +params.id, body) || err(404, 'task not found'));
  on('DELETE', '/api/mission/task/:id', ({ params }) => removeTask(db, +params.id) || err(404, 'task not found'));
  on('GET', '/api/exams', () => S.examTrajectory(db));
  on('POST', '/api/exams', ({ body }) => ({ id: S.saveExam(db, body) }));
  on('PUT', '/api/exams/:id', ({ params, body }) => S.updateExam(db, +params.id, body) || err(404, 'exam not found'));
  on('DELETE', '/api/exams/:id', ({ params }) => S.deleteExam(db, +params.id) || err(404, 'exam not found'));
  on('POST', '/api/sessions', ({ body }) => ({ id: S.saveSession(db, body) }));
  on('GET', '/api/streak', () => S.streakInfo(db));
  on('GET', '/api/motivation', () => motivation(db));
  on('GET', '/api/anki', () => ankiSummary(db));
  // Events from the MCAT Ascend Anki add-on (anki-addon/). Read-only mirror of what is on screen; never touches scheduling.
  on('POST', '/api/anki/live', ({ body }) => { const r = recordAnkiLive(db, body || {}); if (r.pull) syncAnki(db, ankiClient).catch(() => {}); return r; });
  on('GET', '/api/anki/live', () => ankiLive(db));
  on('GET', '/api/anki/progress', () => ankiProgress(db));
  on('GET', '/api/anki/decks', async () => ankiDecks(db, ankiClient));
  on('POST', '/api/anki/sync', async ({ body }) => syncAnki(db, ankiClient, { query: body.query || 'deck:*', full: !!body.full }));
  on('POST', '/api/anki/card', async ({ body }) => {
    const r = await addCard(ankiClient, body);
    if (r.added) syncAnki(db, ankiClient).catch(() => {}); // refresh local stats right away
    return r;
  });
  on('GET', '/api/update', () => ({ version: VERSION, packaged: IS_SEA, shell: process.env.ASCEND_SHELL || null, ...updateState }));
  on('POST', '/api/update/check', async () => runUpdate(true));
  // Desktop app: only runs when the user clicks "Update now". Downloads the installer and hands off to it.
  on('POST', '/api/update/install', async () => {
    if (process.env.ASCEND_SHELL !== 'tauri') err(400, 'Install from the desktop app only');
    const info = await checkForUpdate(VERSION, { fetchImpl: fetchImpl || fetch });
    Object.assign(updateState, { status: 'installing', latest: info.latest, error: null });
    try { const r = await installDesktopUpdate(info, { fetchImpl: fetchImpl || fetch }); Object.assign(updateState, { status: r.started ? 'installing' : 'current' }); return { ...r, latest: info.latest }; }
    catch (e) { Object.assign(updateState, { status: 'error', error: e.message }); err(502, e.message); }
  });
  on('POST', '/api/restart', () => {
    if (!IS_SEA || process.env.ASCEND_SHELL === 'tauri') err(400, 'restart is only available in the standalone app');
    setTimeout(() => { spawn(process.execPath, [], { detached: true, stdio: 'ignore', env: { ...process.env, ASCEND_RESTARTED: '1' } }).unref(); process.exit(0); }, 300);
    return { restarting: true };
  });
  on('POST', '/api/cards/suggest', async ({ body }) => (await suggestCard(body || {}, { allowAI: !!body?.allow_ai, runClaude: ai.run })) || err(422, 'not enough on the page to make a card'));
  on('POST', '/api/concept/guess', ({ body }) => guessConcepts(db, body.text));
  on('GET', '/api/ext/info', () => ({ app: 'MCAT Ascend', version: VERSION, extension_dir: extDir }));
  on('GET', '/api/components', () => ({ version: VERSION, extension_dir: extDir, extension_present: fs.existsSync(path.join(extDir, 'manifest.json')), last_update: componentUpdate }));
  on('POST', '/api/ext/open-folder', () => {
    if (!fs.existsSync(extDir)) err(404, 'extension folder not found');
    spawn(process.platform === 'win32' ? 'explorer' : process.platform === 'darwin' ? 'open' : 'xdg-open', [extDir], { detached: true, stdio: 'ignore' }).unref();
    return { opened: extDir };
  });
  on('GET', '/api/vault/search', ({ query }) => searchVault(db, query.get('q') || '', 10));
  on('POST', '/api/vault/reindex', () => indexVault(db, vaultDir));
  on('PUT', '/api/vault/path', ({ body }) => {
    const p = String(body.path || '').trim().replace(/^"|"$/g, '');
    if (!p || !path.isAbsolute(p)) err(400, 'give the full folder path, e.g. D:\\Obsidian\\MyVault');
    if (!fs.existsSync(p) || !fs.statSync(p).isDirectory()) err(400, 'folder not found: ' + p);
    const added = body.add_starter_notes ? seedVault(p, IS_SEA ? readSeaVault() : readDirFiles(path.join(ROOT, 'vault'))) : 0;
    vaultDir = p; setMeta(db, 'vault_path', p);
    db.exec('DELETE FROM vault_note; DELETE FROM vault_fts;');
    return { vault: p, starter_notes_added: added, ...indexVault(db, vaultDir) };
  });
  on('GET', '/api/vault/note', ({ query }) => ({ path: query.get('path'), content: readNote(vaultDir, query.get('path')) }));
  on('GET', '/api/vault/coverage', () => ({ vault: vaultDir, notes: db.prepare('SELECT count(*) n FROM vault_note').get().n, topics: coverage(db) }));
  const aiUsage = () => db.prepare("SELECT model, count(*) n, sum(input_tokens) input, sum(output_tokens) output, avg(latency_first_ms) first_ms FROM tutor_message WHERE role='assistant' GROUP BY model").all();
  on('GET', '/api/ai', async () => ({ ...(await ai.status()), provider: 'claude-cli', usage: aiUsage() }));
  on('GET', '/api/ai/usage', () => ({ usage: aiUsage() }));
  on('POST', '/api/ai/check', async () => ai.status({ force: true }));
  // Sign-in only runs when the user clicks a provider's Sign in button.
  on('POST', '/api/ai/prefer', ({ body }) => { const p = String(body?.provider || ''); if (!['claude', 'codex', 'gemini'].includes(p)) err(400, 'provider must be claude, codex or gemini'); setMeta(db, 'ai_prefer', p); return { preferred: p }; });
  on('POST', '/api/ai/install', async ({ body }) => { if (body?.confirm !== true) err(400, 'confirm required'); const r = await installClaude(); return { ...r, ...(await ai.status({ force: true })) }; });
  on('POST', '/api/ai/login', async ({ body }) => { if (!ai.login) err(400, 'not available'); try { return await ai.login(String(body?.provider || '')); } catch (e) { err(e.status || 400, e.message); } });
  on('POST', '/api/plan/import', ({ body }) => {
    if (typeof body.html !== 'string' || body.html.length < 100) err(400, 'choose your Command Center .html file');
    return importCommandCenter(db, body.html, { vaultDir, progressJson: body.progress || null });
  });
  on('POST', '/api/import/tracker', ({ body }) => {
    if (typeof body.data !== 'string' || !body.data) err(400, 'choose your tracker .xlsx file');
    const buf = Buffer.from(body.data, 'base64');
    if (buf.length < 100) err(400, 'file is empty');
    return importTracker(db, buf, { vaultDir });
  });
  // One door for every importer: the file's content decides what it is (see engine/importAuto.js). Accepts the JSON form
  // {name, data(base64)} and, for large Anki packages, a raw body (content-type application/octet-stream, ?name=...).
  on('POST', '/api/import/auto', ({ body, query }) => {
    const buf = Buffer.isBuffer(body.data) ? body.data : Buffer.from(String(body.data || ''), 'base64');
    if (!buf.length) err(400, 'the file is empty');
    const name = String(body.name || query.get('name') || 'file').slice(0, 200);
    if (imageType(buf)) return importImage(db, { name, buf }, { vaultDir }).catch(e => err(e.status || 412, `Could not read "${name}": ${e.message}`));
    return importAuto(db, { name: String(body.name || query.get('name') || 'file').slice(0, 200), buf }, { vaultDir });
  }, { limit: Math.ceil(MAX_IMPORT_BYTES * 1.4), upload: true });
  on('POST', '/api/plan/progress', ({ body }) => importProgress(db, body.progress));
  on('GET', '/api/plan/today', () => planToday(db, vaultDir));
  on('GET', '/api/session/today', () => buildSession(db, vaultDir));
  on('GET', '/api/plan/schedule', () => planSchedule(db));
  on('GET', '/api/plan/settings', () => getPlanSettings(db));
  on('PUT', '/api/plan/settings', ({ body }) => setPlanSettings(db, body));
  on('POST', '/api/plan/reoptimize', ({ body }) => reoptimizePlan(db, { dryRun: !!body.dry_run, includeDropped: !!body.include_dropped, hours: body.hours, phases: body.phases }));
  on('PUT', '/api/plan/item/:id', ({ params, body }) => {
    if ('label' in body || 'cat' in body) { if (!editPlanItem(db, +params.id, body)) return err(404, 'item not found'); }
    if ('date' in body && !movePlanItemToDay(db, +params.id, body.date)) return err(404, 'item not found');
    if ('actual' in body) return setPlanActual(db, +params.id, body.actual) || err(404, 'item not found');
    if ('done' in body) return setItemDone(db, +params.id, !!body.done) || err(404, 'item not found');
    return db.prepare('SELECT * FROM plan_item WHERE id=?').get(+params.id) || err(404, 'item not found');
  });
  on('POST', '/api/plan/item', ({ body }) => addPlanItem(db, body));
  on('DELETE', '/api/plan/item/:id', ({ params }) => removePlanItem(db, +params.id) || err(404, 'item not found'));
  on('POST', '/api/plan/ai', async ({ body }) => {
    try { return await proposePlanChanges(db, { prompt: body.prompt, today: today(), run: async ({ system, prompt }) => ({ text: (await ai.run({ model: MODELS.deep, system, prompt })).text }) }); }
    catch (e) { err(e.status || 503, e.message); }
  });
  on('POST', '/api/plan/ai/apply', ({ body }) => applyPlanChanges(db, { ops: body.ops, today: today() }));
  on('PUT', '/api/plan/reorder', ({ body }) => reorderPlanItems(db, body.date, body.ids));
  // Google Calendar through the Claude login (Settings → Google Calendar). Off by default; nothing is written until the user enables it.
  const gcalState = () => ({ settings: G.getSettings(db), status: G.getStatus(db), calendar_name: CALENDAR_NAME, calendar_id: getMeta(db, 'gcal_calendar_id') || null,
    mapped_events: db.prepare('SELECT count(*) n FROM gcal_event WHERE deleted=0').get().n,
    requirement: 'Connect Google Calendar in claude.ai → Settings → Connectors, sign in to Claude Code with the same account, and create a calendar named "MCAT Ascend" in Google Calendar.' });
  on('GET', '/api/gcal', gcalState);
  on('PUT', '/api/gcal', ({ body }) => { try { G.setSettings(db, body || {}); } catch (e) { throw err(400, e.message); } if (G.getSettings(db).enabled) gcal?.runNow().catch(() => {}); return gcalState(); });
  on('POST', '/api/gcal/run', async () => { if (!gcal) throw err(409, 'Calendar scheduler is not running in this mode'); if (!G.getSettings(db).enabled) throw err(409, 'Turn Google Calendar on first'); await gcal.runNow(); return gcalState(); });
  on('POST', '/api/gcal/remove', async ({ body }) => { if (body?.confirm !== true) throw err(400, 'confirm required'); if (!gcal) throw err(409, 'Calendar scheduler is not running in this mode');
    const r = await gcal.remove(); if (r.ok) G.setSettings(db, { enabled: false }); return { removed: r.status?.removed ?? 0, ok: !!r.ok, ...gcalState() }; });
  on('GET', '/api/sync', () => syncStatus(db, vaultDir));
  on('POST', '/api/sync/now', () => { const imported = importSyncFiles(db, vaultDir, { force: true }); const written = writeSyncFile(db, vaultDir); return { imported, written, ...syncStatus(db, vaultDir) }; });
  on('PUT', '/api/sync', ({ body }) => {
    if ('enabled' in body) setMeta(db, 'sync_enabled', body.enabled ? '1' : '0');
    if (body.device_name != null) { const n = String(body.device_name).trim().slice(0, 40); if (!n) err(400, 'name required'); setMeta(db, 'device_name', n); setMeta(db, 'sync_warning', ''); }
    sync?.runNow(); return syncStatus(db, vaultDir);
  });
  on('GET', '/api/tutor/route', ({ query }) => ({ tier: routeModel(query.get('q') || '') }));
  on('POST', '/api/generate', async ({ body }) => generateQuestion(db, body, { runClaude: ai.run }));
  on('GET', '/api/generated', ({ query }) => listGenerated(db, { concept_id: query.get('concept') || undefined, status: query.get('status') || 'verified' }));
  on('POST', '/api/generated/:id/answer', ({ params, body }) => {
    const key = revealKey(db, +params.id); if (!key) err(404, 'not found');
    const g = db.prepare('SELECT uid, concept_id FROM generated_question WHERE id=?').get(+params.id);
    const correct = body.choice === key.answer;
    const rec = S.recordAttempt(db, { source: 'generated', external_id: g.uid, concept_id: g.concept_id, correct, confidence: body.confidence, seconds: body.seconds > 0 && body.seconds <= 3600 ? body.seconds : undefined, my_answer: body.choice, correct_answer: key.answer });
    return { correct, ...key, distractor_notes: JSON.parse(key.distractor_notes || '{}'), ...rec };
  });
  // Practice exam sets (verified generated questions only). The key stays server-side until a set is finished.
  on('GET', '/api/exam-sets/availability', () => PX.availability(db));
  on('GET', '/api/exam-sets', () => PX.listSets(db));
  on('POST', '/api/exam-sets', ({ body }) => PX.buildSet(db, body || {}));
  on('GET', '/api/exam-sets/:id', ({ params }) => PX.getSet(db, +params.id) || err(404, 'set not found'));
  on('PUT', '/api/exam-sets/:id/items/:idx', ({ params, body }) => PX.saveItem(db, +params.id, +params.idx, body || {}));
  on('POST', '/api/exam-sets/:id/finish', ({ params, body }) => PX.finishSet(db, +params.id, body || {}));
  on('DELETE', '/api/exam-sets/:id', ({ params }) => PX.abandonSet(db, +params.id));
  on('GET', '/api/report', ({ query }) => buildReport(db, { period: query.get('period') || 'week', end: query.get('end') || undefined }));
  on('POST', '/api/backup', () => ({ file: path.basename(backup(db, path.join(dataDir, 'backups'), 'manual')) }));
  on('GET', '/api/export', () => {
    const out = {};
    for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'vault_fts%' AND name NOT LIKE 'sqlite_%'").all())
      out[name] = name === 'app_meta' ? db.prepare("SELECT * FROM app_meta WHERE key!='api_token'").all() : db.prepare(`SELECT * FROM "${name}"`).all();
    return { exported_at: new Date().toISOString(), tables: out };
  });

  // Obsidian notes for the arsenal are regenerated (debounced) after any change that can alter them: imports, plan checkmarks, logged attempts, notes.
  let arsenalTimer = null;
  const scheduleArsenalNotes = () => {
    clearTimeout(arsenalTimer);
    arsenalTimer = setTimeout(() => { try { writeArsenalNotes(db, vaultDir); } catch (e) { setMeta(db, 'arsenal_notes_error', e.message); } }, 1500);
    arsenalTimer.unref?.();
  };
  const err = (status, message) => { throw Object.assign(new Error(message), { status }); };

  async function handle(req, res) {
    const url = new URL(req.url, 'http://localhost');
    const host = (req.headers.host || '').split(':')[0];
    if (!['127.0.0.1', 'localhost'].includes(host)) { res.writeHead(421).end('bad host'); return; } // DNS-rebinding guard
    const coach = /^\/api\/coach\/(mood-\d{1,2}\.(png|jpeg|gif|webp))$/.exec(url.pathname);
    if (coach) {
      const f = path.join(vaultDir, COACH_DIR, coach[1]);
      if (!fs.existsSync(f)) { res.writeHead(404).end(); return; }
      res.writeHead(200, { 'content-type': 'image/' + coach[2], 'cache-control': 'max-age=300', 'x-content-type-options': 'nosniff' }); res.end(fs.readFileSync(f)); return;
    }
    if (!url.pathname.startsWith('/api/')) return serveStatic(url.pathname, res);
    const origin = req.headers.origin || '';
    if (/^chrome-extension:\/\/[a-p]{32}$/.test(origin)) {
      res.setHeader('access-control-allow-origin', origin);
      res.setHeader('access-control-allow-headers', 'content-type, x-ascend-token');
      res.setHeader('access-control-allow-methods', 'GET, POST, PUT, DELETE');
      if (req.method === 'OPTIONS') { res.writeHead(204).end(); return; }
    } else if (origin && origin !== `http://${req.headers.host}`) { return json(res, 403, { error: 'origin not allowed' }); }
    // The desktop shell polls for due notifications with its own per-launch secret (ASCEND_SHELL_TOKEN), valid for that one read-only-ish route only.
    const shellOk = !!process.env.ASCEND_SHELL_TOKEN && url.pathname === '/api/notifications/due' && req.headers['x-ascend-token'] === process.env.ASCEND_SHELL_TOKEN;
    if (req.headers['x-ascend-token'] !== token && !shellOk) return json(res, 401, { error: 'missing or invalid token' });
    const route = routes.find(r => r.method === req.method && r.re.test(url.pathname));
    if (url.pathname === '/api/tutor' && req.method === 'POST') return tutorStream(req, res);
    { const m = /^\/api\/tutor\/action\/([0-9a-f]{16})\/confirm$/.exec(url.pathname);
      if (m && req.method === 'POST') { try { const r = await confirmProposal({ db, vaultDir, ankiClient }, m[1]); sync?.markDirty(); gcal?.markDirty(); scheduleArsenalNotes(); return json(res, 200, r); } catch (e) { return json(res, errorStatus(e), { error: e.message }); } } }
    if (!route) return json(res, 404, { error: 'not found' });
    try {
      const raw = route.opts?.upload && /^application\/octet-stream/i.test(req.headers['content-type'] || '');
      const body = !['POST', 'PUT'].includes(req.method) ? {} : raw ? { data: await readRaw(req, MAX_IMPORT_BYTES) } : await readBody(req, route.opts?.limit);
      const result = await route.fn({ params: route.re.exec(url.pathname).groups || {}, query: url.searchParams, body });
      if (req.method !== 'GET' && !url.pathname.startsWith('/api/sync') && url.pathname !== '/api/anki/live') { sync?.markDirty(); if (!url.pathname.startsWith('/api/gcal')) gcal?.markDirty(); if (url.pathname !== '/api/arsenal/notes') scheduleArsenalNotes(); }
      json(res, 200, result ?? null);
    } catch (e) {
      json(res, errorStatus(e),
        { error: e.message, ...(e.kind ? { kind: e.kind } : {}), ...(e.hint ? { hint: e.hint } : {}) });
    }
  }

  async function tutorStream(req, res) {
    // Up to 3 figure images of 4 MB each arrive base64-encoded in the JSON body: this route alone gets a 20 MB limit (the default is 16 MB).
    let body; try { body = await readBody(req, 20_000_000); } catch (e) { return json(res, e.status === 413 ? 413 : 400, { error: e.message }); }
    if (!body.question?.trim()) return json(res, 400, { error: 'question required' });
    let images; try { images = normalizeImages(body.images); } catch (e) { return json(res, 400, { error: e.message }); }
    if (body.context && typeof body.context === 'object') delete body.context.images; // never part of the stored context
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
    const ac = new AbortController(); res.on('close', () => { if (!res.writableEnded) ac.abort(); });
    const send = (ev, d) => res.write(`event: ${ev}\ndata: ${JSON.stringify(d)}\n\n`);
    try {
      const r = await askTutor({ db, vaultDir, question: body.question, ctx: body.context || {}, history: body.history || [], images, runClaude: ai.run, signal: ac.signal,
        toolEnv: body.tools === false || body.context?.no_store ? null : { db, vaultDir, ankiClient }, onAction: a => send('action', a),
        onText: t => send('text', t) });
      send('done', { text: r.text, model: r.model, tier: r.tier, citations: r.citations, firstTokenMs: r.firstTokenMs, offline: !!r.offline, figures: r.figures || null, teaching: r.teaching || null, method: r.method || null });
    } catch (e) { send('error', { error: e.message }); }
    res.end();
  }

  function serveStatic(p, res) {
    if (p === '/') p = '/index.html';
    const file = path.resolve(ROOT, 'web', '.' + p);
    let data;
    if (IS_SEA) { try { data = Buffer.from(sea.getAsset('web' + path.posix.normalize(p))); } catch { res.writeHead(404).end('not found'); return; } }
    else {
      if (!file.startsWith(path.join(ROOT, 'web')) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404).end('not found'); return; }
      data = fs.readFileSync(file);
    }
    if (p === '/index.html') data = data.toString().replace('__ASCEND_TOKEN__', token);
    res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream',
      'content-security-policy': "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; connect-src 'self'" + (process.env.ASCEND_SHELL === 'tauri' ? ' ipc: http://ipc.localhost' : '') + "; frame-src https://www.youtube-nocookie.com",
      'x-content-type-options': 'nosniff' });
    res.end(data);
  }

  const server = http.createServer((req, res) => handle(req, res).catch(e => { try { json(res, 500, { error: e.message }); } catch {} }));
  let sync = null, ankiTimer = null, gcal = null, discord = null;
  const updateState = { status: 'idle' };
  async function runUpdate(manual) {
    if (!(process.env.ASCEND_SHELL === 'tauri') && (!IS_SEA || !['win32', 'darwin'].includes(process.platform))) { Object.assign(updateState, { status: 'unsupported' }); return updateState; }
    try {
      Object.assign(updateState, { status: 'checking', error: null });
      const info = await checkForUpdate(VERSION, { fetchImpl: fetchImpl || fetch });
      Object.assign(updateState, { latest: info.latest, notes: info.notes, url: info.url });
      if (!info.newer) return Object.assign(updateState, { status: 'current' });
      // Desktop app (Tauri): the engine lives inside a signed/read-only app bundle, so never swap it. Offer the release page instead.
      if (process.env.ASCEND_SHELL === 'tauri') return Object.assign(updateState, { status: 'available' });
      Object.assign(updateState, { status: 'downloading' });
      const r = await stageUpdate(info, process.execPath, { fetchImpl: fetchImpl || fetch });
      return Object.assign(updateState, { status: r.applied ? 'ready' : 'current' });
    } catch (e) { return Object.assign(updateState, { status: 'error', error: e.message }); }
  }
  // On every launch: merge other devices, pull Anki, check for an app update. All failures are recorded, never fatal.
  function startAutoSync(opts) {
    sync = startSyncLoop(app, opts);
    const pullAnki = () => syncAnki(db, ankiClient).catch(() => {});
    gcal = createGcalScheduler(app, { run: gcalRun }); gcal.start();
    discord = D.createDiscordScheduler(app, { fetchImpl }); discord.start();
    pullAnki(); ankiTimer = setInterval(pullAnki, 10 * 60 * 1000); ankiTimer.unref?.();
    if (!process.env.ASCEND_NO_UPDATE) runUpdate(false);
  }
  const app = { server, db, token, dataDir, getVaultDir: () => vaultDir, get vaultDir() { return vaultDir; },
    startSync: opts => startAutoSync(opts), syncNow: () => sync?.runNow(), discordTick: now => D.tick({ db, dataDir, vaultDir, fetchImpl: fetchImpl || globalThis.fetch, now }),
    stopSync: () => { clearTimeout(arsenalTimer); sync?.stop(); gcal?.stop(); discord?.stop(); clearInterval(ankiTimer); } };
  return app;
}

/** Write the extension bundled in the exe to a fixed folder (app-owned: overwritten on every update). */
function writeBundledExtension(dir) {
  const files = JSON.parse(Buffer.from(sea.getAsset('extension-files.json')).toString());
  const tmp = dir + '.new';
  fs.rmSync(tmp, { recursive: true, force: true });
  for (const rel of files) {
    const out = path.join(tmp, rel);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, Buffer.from(sea.getAsset('extension/' + rel)));
  }
  try { fs.rmSync(dir, { recursive: true, force: true }); fs.renameSync(tmp, dir); }
  catch { // Windows may hold the folder open while Chrome uses it: overwrite the files in place instead
    for (const rel of files) { const out = path.join(dir, rel); fs.mkdirSync(path.dirname(out), { recursive: true }); fs.copyFileSync(path.join(tmp, rel), out); }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  return { dir, files: files.length };
}

function readSeaVault() {
  try { return JSON.parse(Buffer.from(sea.getAsset('vault.json')).toString()); } catch { return {}; }
}
function readDirFiles(dir, base = dir, out = {}) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) readDirFiles(p, base, out); else if (e.name.endsWith('.md')) out[path.relative(base, p).split(path.sep).join('/')] = fs.readFileSync(p, 'utf8');
  }
  return out;
}
export { readDirFiles };

function json(res, status, obj) { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); }
/** Whole request body as a Buffer. Over the limit: keep draining (so the client gets a readable 413, not a reset) and reject at the end. */
function readRaw(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0, over = false; const chunks = [];
    req.on('data', c => { size += c.length; if (size > limit) { over = true; chunks.length = 0; } else if (!over) chunks.push(c); });
    req.on('end', () => over ? reject(Object.assign(new Error(`file is larger than ${Math.round(limit / 1048576)} MB`), { status: 413 })) : resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
export function errorStatus(e) {
  return e.status || (e instanceof S.ValidationError || /constraint failed/i.test(e.message) ? 400 : e.kind === 'timeout' ? 504 : e.kind || /AnkiConnect|ECONNREFUSED|fetch failed/.test(e.message) ? 502 : 500);
}

function readBody(req, limit = 16_000_000) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => { size += c.length; if (size > limit) { reject(Object.assign(new Error('body too large'), { status: 413 })); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { if (!chunks.length) return resolve({}); try { const v = JSON.parse(Buffer.concat(chunks).toString()); if (!v || typeof v !== 'object' || Array.isArray(v)) throw 0; resolve(v); } catch { reject(Object.assign(new Error('body must be a JSON object'), { status: 400 })); } });
  });
}
