// Tools the tutor can use. Reads run right away; writes become proposals the student must confirm.
// Schedule items and daily tasks can be removed (plan items are marked 'dropped', which hides them everywhere).
// Out of bounds on purpose: Anki scheduling, overwriting or deleting vault notes, vault path, sync/Discord/calendar settings, AI login, updates and restarts.
import crypto from 'node:crypto';
import { tx } from '../db.js';
import * as S from './services.js';
import { getMission, generateMission, setTaskDone, updateTask, removeTask } from './missions.js';
import { syncAnki, addCard, ankiSummary, ankiSnapshotForTutor } from './anki.js';
import { searchVault, readNote, writeNewNote } from './vault.js';
import { planToday, setItemDone, itemUid, plannedCount, setPlanActual } from './plan.js';
import { buildSession } from './session.js';
import { reoptimizePlan, normalizeHours } from './planReopt.js';
import { saveStratNote } from './arsenal.js';
import { applyPlanChanges } from './planPrompt.js';
import { AAMC_QBANK_RE } from './qbankNames.js';

const bad = m => Object.assign(new Error(m), { status: 400 });
const str = (v, name, max = 4000) => { if (typeof v !== 'string' || !v.trim()) throw bad(`${name} required`); return v.slice(0, max); };
const date = (v, name) => { if (!S.isDate(v)) throw bad(`${name} must be YYYY-MM-DD (a real calendar date)`); return v; };
/** Nothing is scheduled past the exam. */
const onSchedule = (db, d) => { if (!S.isDate(d)) throw bad(`${d} is not a real calendar date`); const exam = db && S.examBefore(db, d); if (exam) throw bad(`${d} is after your exam date (${exam})`); return d; };
const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const addDays = (d, n) => new Date(Date.parse(d + 'T00:00:00Z') + n * 864e5).toISOString().slice(0, 10);
const NOW = () => "strftime('%Y-%m-%dT%H:%M:%fZ','now')";
function ensureDay(db, d) {
  if (db.prepare('SELECT 1 FROM plan_day WHERE date=?').get(d)) return;
  // Inherit type/phase from the nearest earlier day so new days never show blank or "null".
  const prev = db.prepare('SELECT type, phase FROM plan_day WHERE date<? ORDER BY date DESC LIMIT 1').get(d);
  db.prepare("INSERT INTO plan_day(date,dow,type,phase,note) VALUES (?,?,?,?,'')").run(d, DOW[new Date(d + 'T00:00:00Z').getUTCDay()], prev?.type || 'Study', prev?.phase || 'other');
}
/** Build a repeating daily schedule: each task x count on every chosen day in [start,end]. replace drops (never deletes) undone items already there. */
const CATS = ['read', 'anki', 'uworld', 'review', 'life', 'fl', 'cars', 'other'];
export function inferCat(label, cat) {
  const c = String(cat || '').toLowerCase();
  if (CATS.includes(c) && c !== 'other') return c;
  const l = String(label || '');
  if (/anki|flashcard/i.test(l)) return 'anki';
  if (/uworld|qpack|q-pack|question|passage|section bank/i.test(l) || AAMC_QBANK_RE.test(l)) return 'uworld';
  if (/full.?length|\bfl\b/i.test(l)) return 'fl';
  if (/cars/i.test(l)) return 'cars';
  if (/review|missed/i.test(l)) return 'review';
  if (/content|chapter|read|video|kaplan|khan/i.test(l)) return 'read';
  return 'other';
}
export function setSchedule(db, { start, end, tasks, weekdays, replace }) {
  onSchedule(db, end);
  return tx(db, () => {
    let dropped = 0, added = 0, days = 0;
    for (let d = start; d <= end; d = addDays(d, 1)) {
      if (weekdays && !weekdays.includes(new Date(d + 'T00:00:00Z').getUTCDay())) continue;
      ensureDay(db, d); days++;
      if (replace) dropped += db.prepare(`UPDATE plan_item SET status='dropped', orig_date=coalesce(orig_date,date), status_note='replaced by tutor schedule', updated_at=${NOW()} WHERE date=? AND done_at IS NULL AND status!='dropped' AND cat IS NOT 'life'`).run(d).changes;
      for (const t of tasks) {
        const label = t.count ? `${t.label}: ${t.count}${t.unit ? ' ' + t.unit : ''}` : t.label, idx = nextIdx(db, d);
        db.prepare(`INSERT INTO plan_item(uid,date,idx,label,cat,updated_at) VALUES (?,?,?,?,?,${NOW()})`).run(itemUid(d, idx, label + '|' + crypto.randomBytes(4).toString('hex')), d, idx, label, inferCat(t.label, t.cat));
        added++;
      }
    }
    return { days, added, dropped };
  });
}
const nextIdx = (db, d) => (db.prepare('SELECT max(idx) m FROM plan_item WHERE date=?').get(d)?.m ?? -1) + 1;
function moveItem(db, id, to) {
  const it = db.prepare('SELECT id,date FROM plan_item WHERE id=?').get(id);
  if (!it) throw bad(`no plan item ${id}`);
  if (it.date === to) return false;
  onSchedule(db, to);
  ensureDay(db, to);
  db.prepare(`UPDATE plan_item SET date=?, idx=?, status=CASE WHEN status='dropped' THEN status ELSE 'rescheduled' END, orig_date=coalesce(orig_date, date), status_note=?, updated_at=${NOW()} WHERE id=?`)
    .run(to, nextIdx(db, to), `moved by tutor from ${it.date}`, id);
  return true;
}
/** Parse "Anki: Biology Ch3 ..." -> {subject, chapter}. */
export function ankiChapter(label) {
  const m = /^\s*Anki\s*:\s*(.*?)\s*\bCh(?:apter)?\.?\s*(\d+)/i.exec(String(label || ''));
  return m ? { subject: m[1].trim(), chapter: Number(m[2]) } : null;
}
function planRange(db, { from, to, q, undone_only, include_dropped } = {}) {
  const w = include_dropped ? [] : ["status!='dropped'"], p = [];
  if (from) { w.push('date>=?'); p.push(from); }
  if (to) { w.push('date<=?'); p.push(to); }
  if (q) { w.push('label LIKE ?'); p.push(`%${q}%`); }
  if (undone_only) w.push('done_at IS NULL');
  return db.prepare(`SELECT id,date,label,cat,done_at IS NOT NULL done,status FROM plan_item ${w.length ? 'WHERE ' + w.join(' AND ') : ''} ORDER BY date, idx LIMIT 400`).all(...p)
    .map(r => ({ id: r.id, date: r.date, label: r.label, done: !!r.done, ...(r.status !== 'active' ? { status: r.status } : {}) }));
}
/** Put undone Anki chapter items in chapter order (all Ch1s, then Ch2s...). Reuses the same day slots unless per_day is given. */
export function reorderAnki(db, { order = 'chapter', start_date, per_day } = {}) {
  return tx(db, () => {
    const all = db.prepare("SELECT id,date,idx,label FROM plan_item WHERE done_at IS NULL AND status!='dropped' AND label LIKE 'Anki%' ORDER BY date, idx").all()
      .map(r => ({ ...r, ch: ankiChapter(r.label) })).filter(r => r.ch);
    if (!all.length) return { moved: 0, note: 'no unfinished Anki chapter items found' };
    const sorted = all.slice().sort((a, b) => order === 'subject'
      ? a.ch.subject.localeCompare(b.ch.subject) || a.ch.chapter - b.ch.chapter
      : a.ch.chapter - b.ch.chapter || a.ch.subject.localeCompare(b.ch.subject));
    const today = S.today();
    let slots;
    if (per_day) { const st = start_date || today; slots = sorted.map((_, i) => addDays(st, Math.floor(i / per_day))); }
    else { slots = all.map(r => r.date < today ? today : r.date).sort(); if (start_date) { const sh = Math.round((Date.parse(start_date) - Date.parse(slots[0])) / 864e5); slots = slots.map(d => addDays(d, sh)); } }
    let moved = 0; const byDay = {};
    sorted.forEach((r, i) => { if (moveItem(db, r.id, slots[i])) moved++; (byDay[slots[i]] ||= []).push(r.label.replace(/\s+[—-].*$/, '')); });
    return { moved, total: all.length, schedule: byDay };
  });
}
const missing = (what, id) => { throw bad(`no ${what} ${id}`); };
const int = (v, name) => { const n = Number(v); if (!Number.isInteger(n) || n <= 0) throw bad(`${name} must be an id`); return n; };

// ---- delete / clear / redo / optimize / log. Each covers a whole request, because a turn gets one Apply card. ----
const MAX_SPAN = 400;
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
const dropSql = () => `UPDATE plan_item SET status='dropped', orig_date=coalesce(orig_date,date), status_note=?, updated_at=${NOW()} WHERE id=?`;
const sample = (rows, f, n = 8) => [...rows.slice(0, n).map(f), ...(rows.length > n ? [`…and ${rows.length - n} more`] : [])];
/** Run fn and undo every change: the Apply card shows exactly what the real run will do. */
function dryRun(db, fn) {
  db.exec('SAVEPOINT preview');
  try { return fn(); } finally { db.exec('ROLLBACK TO preview; RELEASE preview'); }
}
/** Unfinished, visible, non-life plan items in an optional date range. */
const openItems = (db, from, to) => db.prepare("SELECT id,date,label,cat FROM plan_item WHERE done_at IS NULL AND status!='dropped' AND cat IS NOT 'life' AND date>=? AND date<=? ORDER BY date,idx")
  .all(from || '0000-00-00', to || '9999-99-99');
function dropItems(db, rows, note) { const st = db.prepare(dropSql()); for (const r of rows) st.run(note, r.id); }
const covers = (from, to, d) => (!from || from <= d) && (!to || to >= d);
function removeOpenTasks(db, date) {
  const rows = db.prepare('SELECT id,title FROM mission_task WHERE mission_date=? AND done=0 AND removed=0').all(date);
  for (const t of rows) removeTask(db, t.id);
  return rows;
}
const removedLines = (items, tasks) => [...sample(items, r => `Remove ${r.date}: ${r.label}`), ...sample(tasks, t => `Remove today's task: ${t.title}`, 5)];

export function clearSchedule(db, { from, to }) {
  return tx(db, () => {
    const items = openItems(db, from, to);
    dropItems(db, items, 'removed by tutor');
    const tasks = covers(from, to, S.today()) ? removeOpenTasks(db, S.today()) : [];
    const fl = items.filter(i => i.cat === 'fl').length;
    return { removed: items.length, tasks_removed: tasks.length,
      message: `Removed ${plural(items.length, 'plan item')} and ${plural(tasks.length, "daily task")}${fl ? ` (includes ${plural(fl, 'full-length item')})` : ''}. Finished items are kept.`,
      lines: removedLines(items, tasks) };
  });
}

export function redoSchedule(db, { phases, clear_later }) {
  return tx(db, () => {
    const today = S.today();
    const start = phases.map(p => p.start).sort()[0], end = phases.map(p => p.end).sort().at(-1);
    // Starting today also clears older unfinished items, otherwise the old work comes back as "carried over".
    const from = start <= addDays(today, 1) ? null : start;
    const old = openItems(db, from, clear_later ? null : end);
    dropItems(db, old, 'replaced by tutor schedule');
    const tasks = covers(from, end, today) ? removeOpenTasks(db, today) : [];
    let added = 0; const days = new Set();
    for (const p of phases) {
      added += setSchedule(db, { ...p, replace: false }).added;
      for (let d = p.start; d <= p.end; d = addDays(d, 1)) if (!p.weekdays || p.weekdays.includes(new Date(d + 'T00:00:00Z').getUTCDay())) days.add(d);
    }
    const later = clear_later ? 0 : openItems(db, addDays(end, 1), null).length;
    const describe = p => `${p.start} to ${p.end}${p.weekdays ? ` (${p.weekdays.map(n => DOW[n]).join(', ')})` : ''}: ${p.tasks.map(t => t.count ? `${t.label}: ${t.count}${t.unit ? ' ' + t.unit : ''}` : t.label).join(', ')}`;
    const fl = old.filter(i => i.cat === 'fl').length;
    return { days: days.size, added, removed: old.length, tasks_removed: tasks.length,
      message: `New schedule: ${plural(added, 'item')} over ${plural(days.size, 'day')}. Removed ${plural(old.length, 'old item')}${fl ? ` (includes ${plural(fl, 'full-length item')})` : ''} and ${plural(tasks.length, 'daily task')}.${later ? ` ${plural(later, 'item')} after ${end} kept.` : ''}`,
      lines: [...phases.map(describe), ...removedLines(old, tasks)] };
  });
}

export function deleteItems(db, { ids = [], task_ids = [] }) {
  return tx(db, () => {
    const lines = []; let removed = 0, tasks = 0;
    for (const id of ids) {
      const it = db.prepare("SELECT id,date,label FROM plan_item WHERE id=? AND status!='dropped'").get(id);
      if (!it) continue;
      dropItems(db, [it], 'removed by tutor'); removed++; lines.push(`Remove ${it.date}: ${it.label}`);
    }
    for (const id of task_ids) {
      const t = db.prepare('SELECT title FROM mission_task WHERE id=? AND removed=0').get(id);
      if (!t) continue;
      removeTask(db, id); tasks++; lines.push(`Remove daily task: ${t.title}`);
    }
    if (!removed && !tasks) throw bad('none of those ids are on the schedule');
    return { removed, tasks_removed: tasks, message: `Removed ${plural(removed, 'plan item')} and ${plural(tasks, 'daily task')}.`, lines };
  });
}

export function optimizeSchedule(db, { hours } = {}, { dry = false } = {}) {
  const r = reoptimizePlan(db, { dryRun: dry, ...(hours ? { hours } : {}) });
  return { moved: r.moved, dropped: r.dropped, kept: r.kept, warnings: r.warnings,
    message: `Re-optimized: ${r.moved} moved, ${r.dropped} removed because they do not fit, ${r.kept} unchanged.`,
    lines: [...r.warnings, ...sample(r.drops, d => `Remove ${d.from}: ${d.label} (${d.reason})`, 10), ...sample(r.moves, m => `Move ${m.label}: ${m.from} → ${m.to}`, 10)] };
}

export { plannedCount };

/** Record what the student says they did. Ticks planned items only when the full amount was done; otherwise adds a finished
 *  item with the real amount. Never creates question attempts or Anki reviews: those come from question logging and Anki sync. */
export function logWork(db, { date: day, entries }) {
  return tx(db, () => {
    const today = S.today(), d = day || today;
    const stamp = d === today ? new Date().toISOString() : `${d}T12:00:00.000Z`;
    const finish = id => { setItemDone(db, id, true); if (d !== today) db.prepare('UPDATE plan_item SET done_at=? WHERE id=?').run(stamp, id); };
    const lines = []; let ticked = 0, added = 0, minutes = 0;
    for (const e of entries) {
      const text = e.count ? `${e.label}: ${e.count}${e.unit ? ' ' + e.unit : ''}` : e.label;
      if (e.task_id) {
        const t = db.prepare('SELECT title,done,question_count FROM mission_task WHERE id=? AND removed=0').get(e.task_id);
        if (!t) throw bad(`no daily task ${e.task_id}`);
        if (e.count && !e.item_id) { updateTask(db, e.task_id, { actual: e.count }); lines.push(`Record ${e.count} done on daily task: ${t.title}`); }
        if (!t.done && !(t.question_count && e.count && e.count < t.question_count)) { setTaskDone(db, e.task_id, true); ticked++; lines.push(`Check off daily task: ${t.title}`); }
      }
      let it = null;
      if (e.item_id) {
        it = db.prepare("SELECT id,label,cat,done_at FROM plan_item WHERE id=? AND status!='dropped'").get(e.item_id);
        if (!it) throw bad(`no plan item ${e.item_id}`);
      }
      const planned = it && plannedCount(it.label);
      if (it && it.done_at) lines.push(`Already checked off: ${it.label}`);
      else if (it && !(planned && e.count && e.count < planned)) { finish(it.id); ticked++; lines.push(`Check off: ${it.label}`); }
      else if (it || !e.task_id) {
        ensureDay(db, d);
        const label = `Logged: ${text}`, idx = nextIdx(db, d);
        const r = db.prepare(`INSERT INTO plan_item(uid,date,idx,label,cat,updated_at) VALUES (?,?,?,?,?,${NOW()})`)
          .run(itemUid(d, idx, label + '|' + crypto.randomBytes(4).toString('hex')), d, idx, label, it?.cat || inferCat(e.label, e.cat));
        finish(Number(r.lastInsertRowid)); added++;
        lines.push(`Record as done on ${d}: ${text}${it ? ` (short of "${it.label}", which stays open)` : ''}`);
      }
      if (e.minutes) {
        const end = new Date(stamp);
        S.saveSession(db, { started_at: new Date(end - e.minutes * 60000).toISOString(), ended_at: stamp, task: text.slice(0, 200), planned_minutes: e.minutes, completed: true });
        minutes += e.minutes; lines.push(`Record ${e.minutes} minutes of study time`);
      }
    }
    return { ticked, added, minutes, message: `Logged for ${d}: ${ticked} checked off, ${added} added as done${minutes ? `, ${minutes} minutes` : ''}.`, lines };
  });
}

function checkPhases(list) {
  if (!Array.isArray(list) || !list.length) throw bad('phases required: [{start, end, tasks}]');
  const today = S.today();
  const phases = list.slice(0, 12).map((p, n) => {
    let start = date(p?.start, `phases[${n}].start`); const end = date(p?.end, `phases[${n}].end`);
    if (end < today) throw bad(`phases[${n}] ends before today (${today})`);
    if (start < today) start = today;
    if (end < start) throw bad('end before start');
    if ((Date.parse(end) - Date.parse(today)) / 864e5 > MAX_SPAN) throw bad(`phases cannot reach more than ${MAX_SPAN} days ahead`);
    if (!Array.isArray(p.tasks) || !p.tasks.length) throw bad(`phases[${n}].tasks required`);
    const o = { start, end, tasks: checkTasks(p.tasks) }, wd = checkWeekdays(p.weekdays);
    if (wd) o.weekdays = wd;
    return o;
  });
  return phases;
}
const checkTasks = list => list.slice(0, 15).map((t, i) => ({ label: str(t?.label, `tasks[${i}].label`, 200), ...(t.count ? { count: int(t.count, 'count') } : {}), ...(t.unit ? { unit: String(t.unit).slice(0, 30) } : {}), cat: t.cat ? String(t.cat).slice(0, 40) : 'other' }));
const checkWeekdays = w => Array.isArray(w) && w.length ? [...new Set(w.map(Number).filter(n => Number.isInteger(n) && n >= 0 && n <= 6))] : null;
const idList = (v, name) => (v == null ? [] : (Array.isArray(v) ? v : [v])).slice(0, 500).map(x => int(x, name));
/** Show a write's effect on its Apply card without making it. */
const previewOf = run => (e, a) => { const r = dryRun(e.db, () => run(e.db, a)); return { summary: r.message, lines: r.lines }; };
const applied = run => (e, a) => { const { lines, ...r } = run(e.db, a); return r; };

export const TOOLS = {
  // ---- reads ----
  profile: { kind: 'read', desc: 'Exam date, target score, daily hours.', run: e => S.getProfile(e.db) },
  weak_concepts: { kind: 'read', desc: 'Concept mastery, weakest first.', run: e => S.conceptMastery(e.db).slice().sort((a, b) => (a.mastery ?? 0) - (b.mastery ?? 0)).slice(0, 15) },
  error_patterns: { kind: 'read', desc: 'Miss reasons over the last 60 days.', run: e => S.errorPatterns(e.db) },
  today_session: { kind: 'read', desc: "Today's session: plan items, mission tasks (with ids).", run: e => buildSession(e.db, e.vaultDir) },
  mission: { kind: 'read', desc: "Today's mission tasks with ids.", run: e => getMission(e.db, S.today()) || generateMission(e.db) },
  plan_today: { kind: 'read', desc: "Today's plan items with ids.", run: e => planToday(e.db, e.vaultDir) },
  missed_queue: { kind: 'read', desc: 'Missed questions waiting for review (ids, source, concept).', run: e => S.dueMisses(e.db).items },
  resources: { kind: 'read', desc: 'Qbanks and books with progress.', run: e => S.listResources(e.db) },
  anki_summary: { kind: 'read', desc: 'Anki counts from the last sync, plus live_snapshot from the add-on (current deck, per-deck due, totals, today).', run: e => ({ ...ankiSummary(e.db), live_snapshot: ankiSnapshotForTutor(e.db) }) },
  vault_search: { kind: 'read', desc: 'Search vault notes. args: {q}', run: (e, a) => searchVault(e.db, str(a.q, 'q', 200), 8) },
  vault_read: { kind: 'read', desc: 'Read one vault note. args: {path}', run: (e, a) => readNote(e.vaultDir, str(a.path, 'path', 400)) },
  plan_range: { kind: 'read', clip: 12000, desc: 'Plan items across dates with ids, done flag, status. args: {from?, to? (YYYY-MM-DD), q? (label text), undone_only?, include_dropped? (also removed items)}',
    run: (e, a) => planRange(e.db, { from: a.from && date(a.from, 'from'), to: a.to && date(a.to, 'to'), q: a.q ? String(a.q).slice(0, 100) : null, undone_only: !!a.undone_only, include_dropped: !!a.include_dropped }) },
  anki_chapters: { kind: 'read', clip: 12000, desc: 'Every Anki chapter item in the plan: subject, chapter, date, done or not.',
    run: e => { const r = planRange(e.db, { q: 'Anki' }).map(i => ({ ...i, ...ankiChapter(i.label) })).filter(i => i.chapter != null);
      return { done: r.filter(i => i.done).map(i => `${i.subject} Ch${i.chapter}`), not_done: r.filter(i => !i.done).map(i => ({ id: i.id, date: i.date, subject: i.subject, chapter: i.chapter })) }; } },
  reoptimize_preview: { kind: 'read', clip: 6000, desc: 'What re-optimizing the plan would move and remove (changes nothing).', run: e => optimizeSchedule(e.db, {}, { dry: true }) },
  // ---- writes (need confirm) ----
  delete_items: { kind: 'write', title: 'Delete from your schedule', desc: 'Delete chosen plan items and/or daily mission tasks. args: {ids?:[plan item id], task_ids?:[mission task id]}',
    check: a => { const o = { ids: idList(a.ids, 'id'), task_ids: idList(a.task_ids, 'task id') }; if (!o.ids.length && !o.task_ids.length) throw bad('ids or task_ids required'); return o; },
    preview: previewOf(deleteItems), run: applied(deleteItems) },
  clear_schedule: { kind: 'write', title: 'Clear your schedule', desc: "Delete every unfinished item in a date range, or the whole schedule (plus today's daily tasks when today is in range). Finished and life items are kept. args: {from?, to? (YYYY-MM-DD)} or {all:true}",
    check: a => { const o = { ...(a.from ? { from: date(a.from, 'from') } : {}), ...(a.to ? { to: date(a.to, 'to') } : {}) };
      if (!o.from && !o.to && a.all !== true) throw bad('give from and/or to, or all:true'); if (o.from && o.to && o.to < o.from) throw bad('to is before from'); return o; },
    preview: previewOf(clearSchedule), run: applied(clearSchedule) },
  redo_schedule: { kind: 'write', title: 'Replace your schedule', desc: "Redo/replace the schedule in ONE proposal: removes the unfinished items in the covered dates (and older unfinished ones), then adds the new daily checklist. One phase per block of different tasks. Items after the last phase are kept unless clear_later. args: {phases:[{start, end (YYYY-MM-DD), tasks:[{label, count?, unit?, cat?}], weekdays?:[0-6, 0=Sun]}], clear_later?}",
    check: (a, db) => { const phases = checkPhases(a.phases); phases.forEach(p => onSchedule(db, p.end)); return { phases, clear_later: a.clear_later === true }; },
    preview: previewOf(redoSchedule), run: applied(redoSchedule) },
  optimize_schedule: { kind: 'write', title: 'Optimize your schedule', desc: 'Re-pack unfinished and overdue items by priority within daily study hours; what cannot fit is removed. args: {hours?:[7 numbers Sun..Sat] for this run}',
    check: a => a.hours != null ? { hours: normalizeHours(a.hours) } : {},
    preview: (e, a) => { const r = optimizeSchedule(e.db, a, { dry: true }); return { summary: r.message, lines: r.lines }; },
    run: (e, a) => { const { lines, ...r } = optimizeSchedule(e.db, a); return r; } },
  log_work: { kind: 'write', title: 'Log what you did', desc: "Record what the student actually did. Give item_id (plan) or task_id (daily task) when an entry matches one; the planned item is checked off only if the full count was done. minutes only if the student said how long. args: {date? (default today), entries:[{label, count?, unit?, cat?, item_id?, task_id?, minutes?}]}",
    check: a => { if (!Array.isArray(a.entries) || !a.entries.length) throw bad('entries required');
      const o = { entries: a.entries.slice(0, 30).map((x, i) => ({ label: str(x?.label, `entries[${i}].label`, 200), ...(x.count ? { count: int(x.count, 'count') } : {}), ...(x.unit ? { unit: String(x.unit).slice(0, 30) } : {}), ...(x.cat ? { cat: String(x.cat).slice(0, 40) } : {}),
        ...(x.item_id ? { item_id: int(x.item_id, 'item_id') } : {}), ...(x.task_id ? { task_id: int(x.task_id, 'task_id') } : {}), ...(x.minutes ? { minutes: Math.min(960, int(x.minutes, 'minutes')) } : {}) })) };
      if (a.date) { o.date = date(a.date, 'date'); if (o.date > S.today()) throw bad('cannot log work in the future'); }
      return o; },
    preview: previewOf(logWork), run: applied(logWork) },
  move_plan_items: { kind: 'write', desc: 'Move plan items to other dates (keeps done state, remembers original date). args: {moves:[{id, date}]}',
    check: (a, db) => { if (!Array.isArray(a.moves) || !a.moves.length) throw bad('moves required'); return { moves: a.moves.slice(0, 300).map(m => ({ id: int(m.id, 'id'), date: onSchedule(db, date(m.date, 'date')) })) }; },
    run: (e, a) => tx(e.db, () => ({ moved: a.moves.filter(m => moveItem(e.db, m.id, m.date)).length })) },
  reorder_anki_chapters: { kind: 'write', desc: "Redistribute unfinished Anki chapter items: order 'chapter' = all Ch1s, then Ch2s...; 'subject' = one subject at a time. Done chapters stay put. args: {order?, start_date?, per_day?}",
    check: a => ({ order: a.order === 'subject' ? 'subject' : 'chapter', ...(a.start_date ? { start_date: date(a.start_date, 'start_date') } : {}), ...(a.per_day ? { per_day: Math.min(20, int(a.per_day, 'per_day')) } : {}) }),
    run: (e, a) => reorderAnki(e.db, a) },
  add_plan_item: { kind: 'write', desc: 'Add a plan item on a date. args: {date, label, cat?}',
    check: (a, db) => ({ date: onSchedule(db, date(a.date, 'date')), label: str(a.label, 'label', 300), cat: inferCat(a.label, a.cat) }),
    run: (e, a) => tx(e.db, () => { onSchedule(e.db, a.date); ensureDay(e.db, a.date); const idx = nextIdx(e.db, a.date);
      const r = e.db.prepare(`INSERT INTO plan_item(uid,date,idx,label,cat,updated_at) VALUES (?,?,?,?,?,${NOW()})`).run(itemUid(a.date, idx, a.label + '|' + crypto.randomBytes(4).toString('hex')), a.date, idx, a.label, a.cat);
      return { id: Number(r.lastInsertRowid) }; }) },
  set_schedule: { kind: 'write', desc: "Make a repeating daily schedule the student ticks off each day. Each task becomes a checklist item on every day in the range; replace:true also removes unfinished items on those days. Use redo_schedule to redo the whole schedule. args: {start, end (YYYY-MM-DD, max 120 days), tasks:[{label, count?, unit?, cat?}], weekdays?:[0-6, 0=Sun], replace?}",
    check: (a, db) => { const start = date(a.start, 'start'), end = onSchedule(db, date(a.end, 'end'));
      if (end < start) throw bad('end before start'); if ((Date.parse(end) - Date.parse(start)) / 864e5 > 120) throw bad('range over 120 days');
      if (!Array.isArray(a.tasks) || !a.tasks.length) throw bad('tasks required');
      const o = { start, end, tasks: checkTasks(a.tasks), replace: !!a.replace }, wd = checkWeekdays(a.weekdays);
      if (wd) o.weekdays = wd;
      return o; },
    run: (e, a) => setSchedule(e.db, a) },
  edit_plan_item: { kind: 'write', desc: "Rename a plan item or set status 'dropped' (removes it) / 'active' (brings it back). args: {id, label?, status?}",
    check: a => { const o = { id: int(a.id, 'id') }; if (a.label) o.label = str(a.label, 'label', 300); if (['dropped', 'active'].includes(a.status)) o.status = a.status; if (Object.keys(o).length < 2) throw bad('nothing to change'); return o; },
    run: (e, a) => { const r = e.db.prepare(`UPDATE plan_item SET label=coalesce(?,label), status=coalesce(?,status), updated_at=${NOW()} WHERE id=?`).run(a.label ?? null, a.status ?? null, a.id); if (!r.changes) throw bad(`no plan item ${a.id}`); return { ok: true }; } },
  edit_plan: { kind: 'write', clip: 4000, desc: "Change many plan items in ONE proposal: any mix of add, rename, move and remove. Done items and past dates are skipped. args: {ops:[{op:'add',date,label,cat?} | {op:'edit',id,label} | {op:'move',id,date} | {op:'remove',id}]} (max 200)",
    check: a => { if (!Array.isArray(a.ops) || !a.ops.length) throw bad('ops required');
      const ops = a.ops.slice(0, 200).filter(o => o && ['add', 'edit', 'move', 'remove'].includes(o.op));
      if (!ops.length) throw bad('no valid ops'); return { ops }; },
    run: (e, a) => { const r = applyPlanChanges(e.db, { ops: a.ops, today: S.today() }); return { applied: r.applied, skipped: r.rejected.length, skipped_why: r.rejected.slice(0, 10).map(x => x.reason) }; } },
  update_profile: { kind: 'write', desc: 'Change exam_date, target_score or daily_hours. args: {exam_date?, target_score?, daily_hours?}',
    check: a => { const o = {}; for (const k of ['exam_date', 'target_score', 'daily_hours']) if (a[k] != null) o[k] = a[k]; if (!Object.keys(o).length) throw bad('nothing to change'); return o; },
    run: (e, a) => S.updateProfile(e.db, a) },
  mission_task_done: { kind: 'write', desc: 'Mark a mission task done or not. args: {id, done}', check: a => ({ id: int(a.id, 'id'), done: a.done !== false }), run: (e, a) => setTaskDone(e.db, a.id, a.done) || missing('daily task', a.id) },
  plan_item_done: { kind: 'write', desc: 'Mark a plan item done or not. args: {id, done}', check: a => ({ id: int(a.id, 'id'), done: a.done !== false }), run: (e, a) => setItemDone(e.db, a.id, a.done) || missing('plan item', a.id) },
  review_missed: { kind: 'write', desc: 'Fill in a missed-question review. args: {id, why_wrong?, corrected_understanding?, takeaway?, testing_what?, path_to_correct?}',
    check: a => { const o = { id: int(a.id, 'id') }; for (const k of ['testing_what', 'asking_what', 'why_wrong', 'path_to_correct', 'corrected_understanding', 'takeaway', 'mindset']) if (typeof a[k] === 'string') o[k] = a[k].slice(0, 4000); return o; },
    run: (e, { id, ...b }) => S.reviewMissed(e.db, id, b) },
  archive_old_missed: { kind: 'write', desc: 'Archive question-review entries older than 3 days. Misses still due stay in the queue.', check: () => ({}), run: e => S.archiveOldMissed(e.db) },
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
  navigate: { kind: 'client', desc: 'Open an app tab. args: {view: today|missed|anki|vault|plan|settings|stats}', check: a => ({ view: str(a.view, 'view', 30) }) }
};

export const EXCLUDED = ['delete', 'anki_schedule', 'overwrite_note', 'vault_path', 'sync_settings', 'discord', 'gcal_remove', 'ai_login', 'install_update', 'restart'];

export function catalogText() {
  return Object.entries(TOOLS).map(([n, t]) => `- ${n} (${t.kind === 'read' ? 'read' : 'needs student confirm'}): ${t.desc}`).join('\n');
}

export const TOOL_PROMPT = `TOOLS. You can read and change the student's app data. To use a tool, END your reply with exactly one block:
\`\`\`action
{"tool":"name","args":{...}}
\`\`\`
Read tools run and you get the result in <tool_result>. Write tools are shown to the student as a card to Apply; they do not run until the student confirms, so say what you proposed. Use ids from reads, never guess ids. Only use a tool when it helps. anki_summary includes live_snapshot (what Anki is open on now, per-deck due counts) when the add-on has reported recently; check its fresh flag. You CAN see the whole study plan (plan_range, anki_chapters) and you have full control of it. Deleting plan items, daily tasks/checkboxes, date ranges or the whole schedule is allowed, and so is replacing or optimizing it: never say you cannot, even if an earlier message in this conversation did. Only ONE write tool runs per reply, so choose the one that covers the whole request:
- delete specific items or daily tasks: delete_items
- delete/clear/wipe a range or everything: clear_schedule
- redo, replace or restructure the schedule, or "make this my schedule" with daily amounts: redo_schedule with every phase in one call (to only add repeating tasks on top: set_schedule)
- optimize, rebalance or catch up: optimize_schedule
- the student says what they did or finished: log_work
- add, rename or move a few items: edit_plan (or move_plan_items, add_plan_item, edit_plan_item; reorder_anki_chapters reshuffles Anki chapters)
If dates or counts are not stated, pick sensible ones and say what you chose; ask only if truly unclear. Set cat so each task shows in its tab: anki = Anki tab, uworld = Question Review (QPacks, UWorld, passages), read = Curriculum, fl = Full-Length Exams, review = Question Review. If you leave cat out it is guessed from the label. For plan questions read first, then propose. The only things you cannot do: change Anki's own card scheduling, overwrite or delete vault notes, or change sync, calendar, login or update settings.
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
export function vet(call, { teaching = false, db } = {}) {
  const t = TOOLS[call.tool];
  if (!t) throw bad(call.tool === 'delete' ? 'delete is not allowed as a tool name; to delete schedule items use delete_items or clear_schedule'
    : EXCLUDED.includes(call.tool) ? `${call.tool} is not allowed` : `unknown tool ${call.tool}`);
  if (teaching && t.kind !== 'read') throw bad('no changes during a teaching turn');
  return { tool: call.tool, kind: t.kind, args: t.check ? t.check(call.args || {}, db) : call.args || {} };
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
