// Tools the tutor can use. Reads run right away; writes become proposals the student must confirm.
// Out of bounds on purpose: Anki scheduling, overwriting or deleting vault notes, any delete,
// vault path, sync/Discord/calendar settings, AI login, updates and restarts.
import crypto from 'node:crypto';
import * as S from './services.js';
import { getMission, generateMission, setTaskDone } from './missions.js';
import { syncAnki, addCard, ankiSummary } from './anki.js';
import { searchVault, readNote, writeNewNote } from './vault.js';
import { planToday, setItemDone } from './plan.js';
import { buildSession } from './session.js';
import { reoptimizePlan } from './planReopt.js';
import { saveStratNote } from './arsenal.js';

const bad = m => Object.assign(new Error(m), { status: 400 });
const str = (v, name, max = 4000) => { if (typeof v !== 'string' || !v.trim()) throw bad(`${name} required`); return v.slice(0, max); };
const int = (v, name) => { const n = Number(v); if (!Number.isInteger(n) || n <= 0) throw bad(`${name} must be an id`); return n; };

export const TOOLS = {
  // ---- reads ----
  profile: { kind: 'read', desc: 'Exam date, target score, daily hours.', run: e => S.getProfile(e.db) },
  weak_concepts: { kind: 'read', desc: 'Concept mastery, weakest first.', run: e => S.conceptMastery(e.db).slice().sort((a, b) => (a.mastery ?? 0) - (b.mastery ?? 0)).slice(0, 15) },
  error_patterns: { kind: 'read', desc: 'Miss reasons over the last 60 days.', run: e => S.errorPatterns(e.db) },
  today_session: { kind: 'read', desc: "Today's session: plan items, mission tasks (with ids).", run: e => buildSession(e.db, e.vaultDir) },
  mission: { kind: 'read', desc: "Today's mission tasks with ids.", run: e => getMission(e.db, S.today()) || generateMission(e.db) },
  plan_today: { kind: 'read', desc: "Today's plan items with ids.", run: e => planToday(e.db, e.vaultDir) },
  missed_queue: { kind: 'read', desc: 'Missed questions waiting for review (ids, source, concept).', run: e => S.listMissed(e.db, { archived: false }) },
  resources: { kind: 'read', desc: 'Qbanks and books with progress.', run: e => S.listResources(e.db) },
  anki_summary: { kind: 'read', desc: 'Anki counts from the last sync.', run: e => ankiSummary(e.db) },
  vault_search: { kind: 'read', desc: 'Search vault notes. args: {q}', run: (e, a) => searchVault(e.db, str(a.q, 'q', 200), 8) },
  vault_read: { kind: 'read', desc: 'Read one vault note. args: {path}', run: (e, a) => readNote(e.vaultDir, str(a.path, 'path', 400)) },
  // ---- writes (need confirm) ----
  update_profile: { kind: 'write', desc: 'Change exam_date, target_score or daily_hours. args: {exam_date?, target_score?, daily_hours?}',
    check: a => { const o = {}; for (const k of ['exam_date', 'target_score', 'daily_hours']) if (a[k] != null) o[k] = a[k]; if (!Object.keys(o).length) throw bad('nothing to change'); return o; },
    run: (e, a) => S.updateProfile(e.db, a) },
  mission_task_done: { kind: 'write', desc: 'Mark a mission task done or not. args: {id, done}', check: a => ({ id: int(a.id, 'id'), done: a.done !== false }), run: (e, a) => setTaskDone(e.db, a.id, a.done) },
  plan_item_done: { kind: 'write', desc: 'Mark a plan item done or not. args: {id, done}', check: a => ({ id: int(a.id, 'id'), done: a.done !== false }), run: (e, a) => setItemDone(e.db, a.id, a.done) },
  review_missed: { kind: 'write', desc: 'Fill in a missed-question review. args: {id, why_wrong?, corrected_understanding?, takeaway?, testing_what?, path_to_correct?}',
    check: a => { const o = { id: int(a.id, 'id') }; for (const k of ['testing_what', 'asking_what', 'why_wrong', 'path_to_correct', 'corrected_understanding', 'takeaway', 'mindset']) if (typeof a[k] === 'string') o[k] = a[k].slice(0, 4000); return o; },
    run: (e, { id, ...b }) => S.reviewMissed(e.db, id, b) },
  archive_old_missed: { kind: 'write', desc: 'Archive missed questions older than 3 days.', check: () => ({}), run: e => S.archiveOldMissed(e.db) },
  add_anki_card: { kind: 'write', desc: 'Add a new Anki card (new cards only, scheduling untouched). args: {front, back} or {text} for cloze, optional tags',
    check: a => a.text ? { type: 'cloze', text: str(a.text, 'text'), tags: Array.isArray(a.tags) ? a.tags.slice(0, 10).map(String) : [] }
      : { type: 'basic', front: str(a.front, 'front'), back: str(a.back, 'back'), tags: Array.isArray(a.tags) ? a.tags.slice(0, 10).map(String) : [] },
    run: async (e, a) => { if (!e.ankiClient) throw bad('Anki not connected'); const r = await addCard(e.ankiClient, a); await syncAnki(e.db, e.ankiClient).catch(() => {}); return r; } },
  anki_sync: { kind: 'write', desc: 'Pull fresh Anki stats.', check: () => ({}), run: e => { if (!e.ankiClient) throw bad('Anki not connected'); return syncAnki(e.db, e.ankiClient); } },
  new_vault_note: { kind: 'write', desc: 'Create a NEW vault note (never overwrites). args: {path (.md), content}',
    check: a => { const p = str(a.path, 'path', 300); if (!/\.md$/i.test(p)) throw bad('path must end in .md'); return { path: p, content: str(a.content, 'content', 30000) }; },
    run: (e, a) => writeNewNote(e.vaultDir, a.path, a.content) },
  strategy_note: { kind: 'write', desc: 'Replace a strategy notes section. args: {key, body}', check: a => ({ key: str(a.key, 'key', 60), body: String(a.body ?? '').slice(0, 30000) }), run: (e, a) => saveStratNote(e.db, a.key, a.body) },
  add_resource: { kind: 'write', desc: 'Add or update a resource. args: {id?, provider, name, total_items?, completed_items?}', check: a => ({ ...a, provider: str(a.provider, 'provider', 100), name: str(a.name, 'name', 200) }), run: (e, a) => S.saveResource(e.db, a) },
  regenerate_mission: { kind: 'write', desc: "Rebuild today's mission.", check: () => ({}), run: e => generateMission(e.db, new Date(), { force: true }) },
  reoptimize_preview: { kind: 'write', desc: 'Preview a plan reoptimization (dry run, changes nothing).', check: () => ({}), run: e => reoptimizePlan(e.db, { dryRun: true }) },
  navigate: { kind: 'client', desc: 'Open an app tab. args: {view: today|missed|anki|vault|plan|settings|stats}', check: a => ({ view: str(a.view, 'view', 30) }) }
};

export const EXCLUDED = ['delete', 'anki_schedule', 'reschedule', 'overwrite_note', 'vault_path', 'sync_settings', 'discord', 'gcal_remove', 'ai_login', 'install_update', 'restart'];

export function catalogText() {
  return Object.entries(TOOLS).map(([n, t]) => `- ${n} (${t.kind === 'read' ? 'read' : 'needs student confirm'}): ${t.desc}`).join('\n');
}

export const TOOL_PROMPT = `TOOLS. You can read and change the student's app data. To use a tool, END your reply with exactly one block:
\`\`\`action
{"tool":"name","args":{...}}
\`\`\`
Read tools run and you get the result in <tool_result>. Write tools are shown to the student as a card to Apply; they do not run until the student confirms, so say what you proposed. Use ids from reads, never guess ids. Only use a tool when it helps. You cannot change Anki scheduling, overwrite or delete notes, delete anything, or change sync, calendar, login or update settings; say so plainly if asked.
${''}Available tools:\n`;

const ACTION_RE = /```action\s*\n?([\s\S]*?)```\s*$/;
/** Pull a trailing action block from model text. Returns {text, call} or {text, call:null, error}. */
export function parseAction(text) {
  const m = ACTION_RE.exec(String(text || '').trimEnd());
  if (!m) return { text, call: null };
  const clean = text.slice(0, m.index).trimEnd();
  try {
    const j = JSON.parse(m[1].trim());
    if (!j || typeof j.tool !== 'string') return { text: clean, call: null, error: 'action had no tool' };
    return { text: clean, call: { tool: j.tool, args: j.args && typeof j.args === 'object' ? j.args : {} } };
  } catch { return { text: clean, call: null, error: 'action was not valid JSON' }; }
}

const proposals = new Map(); // id -> {tool,args,created}
const TTL = 30 * 60 * 1000;
export function propose(tool, args) {
  const now = Date.now();
  for (const [k, p] of proposals) if (now - p.created > TTL) proposals.delete(k);
  const id = crypto.randomBytes(8).toString('hex');
  proposals.set(id, { tool, args, created: now });
  return id;
}
export function pendingProposal(id) { return proposals.get(id) || null; }

/** Check a call. Returns {tool, kind, args} or throws. */
export function vet(call, { teaching = false } = {}) {
  const t = TOOLS[call.tool];
  if (!t) throw bad(EXCLUDED.includes(call.tool) ? `${call.tool} is not allowed` : `unknown tool ${call.tool}`);
  if (teaching && t.kind !== 'read') throw bad('no changes during a teaching turn');
  return { tool: call.tool, kind: t.kind, args: t.check ? t.check(call.args || {}) : call.args || {} };
}

export async function runRead(env, tool, args) { return TOOLS[tool].run(env, args); }

/** Run a confirmed proposal once. */
export async function confirmProposal(env, id) {
  const p = proposals.get(id);
  if (!p) throw Object.assign(new Error('proposal expired or already applied'), { status: 404 });
  proposals.delete(id);
  const result = await TOOLS[p.tool].run(env, p.args);
  return { tool: p.tool, result: result ?? null };
}

export function clip(v, n = 2000) { let s; try { s = JSON.stringify(v); } catch { s = String(v); } return s && s.length > n ? s.slice(0, n) + '…[cut]' : s ?? 'null'; }
