// The user's imported study plan: daily checklist, rollovers, phases, and the coach mood.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { tx, getMeta, setMeta } from '../db.js';
import { parseCommandCenter } from './planImport.js';
import { getProfile, updateProfile, today as isoToday, awardXp, dropXp, xpRoom, amount, countTowardQbank, isDate, examBefore } from './services.js';
import { SYNC_DIR } from './sync.js';
import { importArsenal, importStratNotes, looksLikeStratNotes } from './arsenal.js';

export const COACH_DIR = `${SYNC_DIR}/coach`;
// Unchecked items in these categories carry forward to today (mirrors the original Command Center).
const ROLLOVER_CATS = new Set(['read', 'anki', 'uworld', 'review']);
export const rolloverEligible = it => ROLLOVER_CATS.has(it.cat) && !(it.cat === 'anki' && /due reviews/i.test(it.label));
const DEFAULT_MOODS = [
  { min: 0, text: 'Nothing checked off yet today. Start with the first task.', water: 6 },
  { min: 0.01, text: 'A few things done, plenty left.', water: 18 },
  { min: 0.25, text: 'Quarter of today done.', water: 32 },
  { min: 0.5, text: 'Halfway there.', water: 55 },
  { min: 0.75, text: 'Almost done with today.', water: 78 },
  { min: 1, text: 'Today: complete.', water: 100 },
];

export const EXAM_DAY_TEXT = 'Exam day. No study tasks needed. Good luck.';
const EMPTY_DAY_TEXT = 'Nothing on the list for this day.';

export const itemUid = (date, idx, label) => crypto.createHash('sha1').update(`${date}|${idx}|${label}`).digest('hex').slice(0, 32);
const legacyKey = (label, idx) => label ? `${label.replace(/\s+/g, '_')}__${idx}` : null; // original page's itemKey()

// Deleting a done item takes its XP back. The row is kept here so that undoing the delete puts the same one back (date and points).
const stashKey = uid => `xp_removed:${uid}`;
const restoredKey = uid => `restored:${uid}`; // set when a delete is undone, so it is undone only once
function takeXp(db, uid) {
  const ref = `plan:${uid}`;
  const x = db.prepare("SELECT occurred_at,kind,points FROM xp_event WHERE ref=?1 OR ref GLOB ?1||'@*' ORDER BY ref=?1 DESC LIMIT 1").get(ref);
  if (x) setMeta(db, stashKey(uid), JSON.stringify(x));
  dropXp(db, ref);
}
function restoreXp(db, from, to) {
  const x = JSON.parse(getMeta(db, stashKey(from)) || 'null');
  if (!x) return;
  // the daily cap still applies to the day it was earned: other tasks may have filled it since the delete
  const points = Math.min(x.points, xpRoom(db, x.kind, x.occurred_at));
  if (points) db.prepare('INSERT OR IGNORE INTO xp_event(occurred_at,kind,points,ref) VALUES (?,?,?,?)').run(x.occurred_at, x.kind, points, `plan:${to}`);
  db.prepare('DELETE FROM app_meta WHERE key=?').run(stashKey(from));
}

/** Load parsed plan into the DB. Replaces plan structure but keeps completion state of identical items. */
export function loadPlan(db, plan) {
  return tx(db, () => {
    // carry every existing item's state forward; brand-new items get epoch so an import never outranks a real check/uncheck on another device
    const keep = new Map(db.prepare('SELECT uid, done_at, updated_at, actual, counted FROM plan_item').all().map(r => [r.uid, r]));
    db.exec('DELETE FROM plan_item; DELETE FROM plan_day;');
    db.exec("DELETE FROM app_meta WHERE key GLOB 'restored:*'"); // nothing is deleted after an import, so no undo is pending
    const insD = db.prepare('INSERT INTO plan_day(date,dow,type,phase,note) VALUES (?,?,?,?,?)');
    const insI = db.prepare("INSERT INTO plan_item(uid,date,idx,label,cat,source_key,done_at,updated_at,actual,counted) VALUES (?,?,?,?,?,?,?,coalesce(?, '1970-01-01T00:00:00.000Z'),?,?)");
    let items = 0;
    for (const d of plan.days) {
      insD.run(d.date, d.dow, d.type, d.phase, d.note);
      d.items.forEach((it, i) => {
        const uid = itemUid(d.date, i, it.label), k = keep.get(uid);
        insI.run(uid, d.date, i, it.label, it.cat, legacyKey(d.label, i), k?.done_at ?? null, k?.updated_at ?? null, k?.actual ?? null, k?.counted ?? 0);
        if (k?.done_at) restoreXp(db, uid, uid); // a re-import brings removed items back
        items++;
      });
    }
    return { days: plan.days.length, items, kept_progress: [...keep.values()].filter(k => k.done_at).length };
  });
}

/** Full import from the Command Center HTML text. Writes coach images into the vault (not the repo). */
export function importCommandCenter(db, html, { vaultDir, progressJson } = {}) {
  const plan = parseCommandCenter(html);
  // remember the original "Oct 8" labels so legacy checkbox keys can be matched
  const labels = [...html.matchAll(/"date"\s*:\s*"([A-Z][a-z]{2} \d{1,2})"/g)].map(m => m[1]);
  if (labels.length === plan.days.length) plan.days.forEach((d, i) => (d.label = labels[i]));
  const report = { ...loadPlan(db, plan), exam_date: plan.examDate, first_day: plan.days[0].date, last_day: plan.days.at(-1).date, warnings: [...plan.warnings] };

  // profile: only fill fields the user hasn't set
  const p = getProfile(db), set = {};
  if (!p.exam_date && plan.examDate) set.exam_date = plan.examDate;
  if (!p.target_score && /Target\s+528|target[^0-9]{0,20}528/i.test(html)) set.target_score = 528;
  if (Object.keys(set).length) updateProfile(db, set);
  report.profile_filled = Object.keys(set);

  // coach images + moods into the vault so every synced device gets them
  report.coach_images = 0;
  if (vaultDir && plan.images.length) {
    const dir = path.join(vaultDir, COACH_DIR);
    fs.mkdirSync(dir, { recursive: true });
    plan.images.forEach((im, i) => { fs.writeFileSync(path.join(dir, `mood-${i}.${im.mime.split('/')[1]}`), Buffer.from(im.data, 'base64')); report.coach_images++; });
    const moods = (plan.moods || DEFAULT_MOODS).map((m, i) => ({ min: +m.min || 0, text: String(m.text || ''), water: +m.water || 0,
      image: plan.images[i] ? `mood-${i}.${plan.images[i].mime.split('/')[1]}` : null }));
    fs.writeFileSync(path.join(dir, 'moods.json'), JSON.stringify(moods, null, 1));
    const name = /([A-Z][a-z]+) is parched/.exec(JSON.stringify(plan.moods || ''))?.[1];
    if (name && (!p.coach_name || p.coach_name === 'Coach')) updateProfile(db, { coach_name: name });
  }
  report.arsenal = plan.resources?.length || plan.links && Object.keys(plan.links).length || plan.strategies?.advice?.length ? importArsenal(db, plan) : null;
  if (progressJson) report.progress = importProgress(db, progressJson);
  return report;
}

/** Import checkmarks exported from the original page's localStorage. */
export function importProgress(db, json) {
  let store;
  try { store = typeof json === 'string' ? JSON.parse(json) : json; } catch { throw Object.assign(new Error('progress is not valid JSON'), { status: 400 }); }
  // Strategy notes from the original page (localStorage "mcat_strat_notes" = {cars, cp, bb, ps, general}) may be pasted on their own
  // or inside the progress object as {strat_notes: {...}} (or a JSON string of it).
  let noteObj = null;
  if (looksLikeStratNotes(store)) noteObj = store;
  else if (store?.strat_notes) { try { noteObj = typeof store.strat_notes === 'string' ? JSON.parse(store.strat_notes) : store.strat_notes; } catch { throw Object.assign(new Error('strat_notes is not valid JSON'), { status: 400 }); } }
  const notes = noteObj ? importStratNotes(db, noteObj) : null;
  const checks = store?.checks;
  if (!notes && (!checks || typeof checks !== 'object')) throw Object.assign(new Error('no "checks" object (or strategy notes) found in pasted progress'), { status: 400 });
  let matched = 0, unmatched = 0;
  if (checks && typeof checks === 'object') tx(db, () => {
    const upd = db.prepare("UPDATE plan_item SET done_at = coalesce(done_at, date || 'T23:00:00.000Z'), updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE source_key = ?");
    for (const [k, v] of Object.entries(checks)) if (v) { if (upd.run(k).changes) matched++; else unmatched++; }
  });
  const exams = checks ? importScores(db, store.scores || {}) : { imported: 0, skipped: [] };
  const handled = new Set(['checks', 'scores', 'scoresHidden', 'strat_notes']);
  const ignored = checks ? Object.keys(store).filter(k => !handled.has(k) && store[k] && typeof store[k] === 'object' && (Array.isArray(store[k]) ? store[k].length : Object.keys(store[k]).length)) : [];
  return { checks_imported: checks ? matched : undefined, checks_unmatched: checks ? unmatched : undefined, exams_imported: exams.imported, exams_skipped: exams.skipped, not_imported_fields: ignored,
    ...(notes ? { strat_notes: notes } : {}) };
}

const deleted = () => Object.assign(new Error('this item was deleted'), { status: 409 });
export function setItemDone(db, id, done) {
  // a deleted item must not earn XP again (undoing the delete would then count it twice)
  if (db.prepare("SELECT 1 FROM plan_item WHERE id=? AND status='dropped'").get(id)) throw deleted();
  const r = db.prepare("UPDATE plan_item SET done_at = CASE WHEN ? THEN strftime('%Y-%m-%dT%H:%M:%fZ','now') END, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=?").run(done ? 1 : 0, id);
  if (!r.changes) return null;
  const ref = `plan:${db.prepare('SELECT uid FROM plan_item WHERE id=?').get(id).uid}`;
  if (done) awardXp(db, 'mission_task', 3, ref); else dropXp(db, ref);
  return db.prepare('SELECT * FROM plan_item WHERE id=?').get(id);
}

/** The planned amount written in a label ("Anki reviews: 150 cards", "UWorld 20 Qs"), or null. */
export function plannedCount(label) {
  const l = String(label || ''), m = /:\s*(\d+)\b/.exec(l) || /(\d+)\s*(?:new\s+)?(?:Qs?|questions?|passages?|cards?|reviews?)\b/i.exec(l);
  return m ? Number(m[1]) : null;
}
/** Record what was actually done on a plan item (null clears it). Reaching the planned amount ticks it. */
export function setPlanActual(db, id, value) {
  const actual = amount(value);
  return tx(db, () => {
    const it = db.prepare('SELECT * FROM plan_item WHERE id=?').get(id);
    if (!it) return null;
    if (it.status === 'dropped') throw deleted();
    const questions = it.cat === 'uworld' || it.cat === 'blocks' || /\bqs?\b|questions?/i.test(it.label);
    const counted = countTowardQbank(db, questions ? it.label : null, it.counted, actual);
    db.prepare("UPDATE plan_item SET actual=?, counted=?, updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=?").run(actual, counted, id);
    const planned = plannedCount(it.label);
    if (planned && actual >= planned && !it.done_at) setItemDone(db, id, true);
    return db.prepare('SELECT * FROM plan_item WHERE id=?').get(id);
  });
}

/** "Today" = the plan day matching the real date; otherwise the first day not fully done. */
export function todayIndex(days, items, now = new Date()) {
  const t = isoToday(now);
  const exact = days.findIndex(d => d.date === t);
  if (exact >= 0) return exact;
  if (days.length && t < days[0].date) return 0;
  const first = days.findIndex(d => items.filter(i => i.date === d.date).some(i => !i.done_at));
  return first >= 0 ? first : days.length - 1;
}

export function readMoods(vaultDir) {
  try { return JSON.parse(fs.readFileSync(path.join(vaultDir, COACH_DIR, 'moods.json'), 'utf8')); } catch { return null; }
}

export function planToday(db, vaultDir, now = new Date()) {
  const days = db.prepare('SELECT * FROM plan_day ORDER BY date').all();
  if (!days.length) return null;
  const items = db.prepare("SELECT * FROM plan_item WHERE status != 'dropped' ORDER BY date, idx").all(); // dropped items stay in the DB (history) but leave the checklist
  const ti = todayIndex(days, items, now), day = days[ti];
  const todays = items.filter(i => i.date === day.date);
  const rollovers = items.filter(i => i.date < day.date && !i.done_at && rolloverEligible(i)).reverse();
  const total = todays.length + rollovers.length, done = todays.filter(i => i.done_at).length;
  const frac = total ? done / total : 0;
  const moods = readMoods(vaultDir) || DEFAULT_MOODS;
  let mood = [...moods].reverse().find(m => frac >= m.min) || moods[0];
  // a plan exists when there are dated plan days, not only items typed by hand on today
  const imported = days.some(d => d.type) && items.some(i => i.cat !== 'life');
  // never point at a first task that is not there, and on exam day without a plan do not ask for one
  if (!imported && getProfile(db).exam_date === isoToday(now)) mood = { ...mood, text: EXAM_DAY_TEXT };
  else if (!total) mood = { ...mood, text: EMPTY_DAY_TEXT };
  const phases = {};
  for (const d of days) {
    const key = d.phase || 'other', its = items.filter(i => i.date === d.date && i.cat !== 'life');
    const ph = phases[key] ||= { phase: key, label: d.type, start: d.date, end: d.date, total: 0, done: 0 };
    ph.end = d.date; ph.total += its.length; ph.done += its.filter(i => i.done_at).length;
    if (key === 'phase1' || key === 'phase2') ph.label = d.type.startsWith('PHASE') ? d.type : ph.label;
  }
  const cats = {};
  for (const i of items) { const c = cats[i.cat] ||= { cat: i.cat, total: 0, done: 0 }; c.total++; if (i.done_at) c.done++; }
  const remaining = items.filter(i => !i.done_at && i.cat !== 'life').length;
  return { imported, day, today: todays, rollovers, done, total, frac, mood: { ...mood, image: mood.image ? `/api/coach/${encodeURIComponent(mood.image)}` : null },
    phases: Object.values(phases).filter(p => p.total), categories: Object.values(cats), remaining, all_total: items.filter(i => i.cat !== 'life').length,
    is_real_today: day.date === isoToday(now), dropped_count: db.prepare("SELECT count(*) n FROM plan_item WHERE status='dropped'").get().n,
    plan_notes: (() => { try { return JSON.parse(db.prepare("SELECT value FROM plan_setting WHERE key='last_reoptimize'").get()?.value || 'null')?.notes || []; } catch { return []; } })() };
}

export function planSchedule(db) {
  const items = db.prepare('SELECT id,date,idx,label,cat,done_at,status,orig_date,status_note FROM plan_item ORDER BY date, idx').all();
  return db.prepare('SELECT * FROM plan_day ORDER BY date').all().map(d => ({ ...d, items: items.filter(i => i.date === d.date) }));
}

/** Full-length scores from the original page: store.scores["Oct_17"] = {cp, cars, bb, ps}. Idempotent via a uid per test day. */
export function importScores(db, scores) {
  let imported = 0; const skipped = [];
  for (const [key, sc] of Object.entries(scores)) {
    const secs = ['cp', 'cars', 'bb', 'ps'].map(k => sc?.[k] === '' || sc?.[k] == null ? null : +sc[k]);
    if (secs.every(x => x == null)) continue;
    if (secs.some(x => x != null && !(x >= 118 && x <= 132))) { skipped.push(`${key}: section score out of range`); continue; }
    const day = db.prepare("SELECT d.date, d.type FROM plan_item i JOIN plan_day d ON d.date = i.date WHERE substr(i.source_key, 1, ?) = ? LIMIT 1").get(key.length + 2, key + '__');
    if (!day) { skipped.push(`${key}: no matching plan day`); continue; }
    const total = secs.every(x => x != null) ? secs.reduce((a, b) => a + b, 0) : null;
    const provider = /blueprint/i.test(day.type) ? 'Blueprint' : /aamc/i.test(day.type) ? 'AAMC' : 'Other';
    const uid = crypto.createHash('sha1').update('cc-score|' + key).digest('hex').slice(0, 32);
    if (db.prepare('SELECT 1 FROM sync_tombstone WHERE uid=?').get(uid)) { skipped.push(`${key}: you deleted this exam`); continue; }
    const existing = db.prepare('SELECT id FROM exam WHERE uid=?').get(uid);
    if (existing) db.prepare('UPDATE exam SET total=?, cp=?, cars=?, bb=?, ps=? WHERE id=?').run(total, ...secs, existing.id);
    else db.prepare('INSERT INTO exam(taken_on,provider,name,total,cp,cars,bb,ps,notes,uid) VALUES (?,?,?,?,?,?,?,?,?,?)')
      .run(day.date, provider, day.type.replace(/\s+SIM$/i, ''), total, ...secs, 'Imported from Command Center', uid);
    imported++;
  }
  return { imported, skipped };
}

// ---- Inline checklist editing (Today's session). Removal = status 'dropped' so history stays, like the re-optimizer.
const NOW_SQL = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";
const bad = m => Object.assign(new Error(m), { status: 400 });
export function addPlanItem(db, { date, label = '', cat = null, after = null, from = null }) {
  if (!isDate(date)) throw bad('date must be a real date (YYYY-MM-DD)');
  label = String(label).slice(0, 500);
  return tx(db, () => {
    const src = from != null ? db.prepare('SELECT uid, status FROM plan_item WHERE id=?').get(from) : null;
    if (src && getMeta(db, restoredKey(src.uid))) throw Object.assign(new Error('this item was already restored'), { status: 409 });
    db.prepare('INSERT OR IGNORE INTO plan_day(date) VALUES (?)').run(date);
    let idx;
    const a = after != null ? db.prepare('SELECT idx FROM plan_item WHERE id=? AND date=?').get(after, date) : null;
    if (a) { idx = a.idx + 1; db.prepare(`UPDATE plan_item SET idx=idx+1, updated_at=${NOW_SQL} WHERE date=? AND idx>=?`).run(date, idx); }
    else idx = (db.prepare('SELECT max(idx) m FROM plan_item WHERE date=?').get(date)?.m ?? -1) + 1;
    const uid = itemUid(date, idx, label + '|user|' + crypto.randomBytes(6).toString('hex'));
    const r = db.prepare(`INSERT INTO plan_item(uid,date,idx,label,cat,updated_at) VALUES (?,?,?,?,?,${NOW_SQL})`).run(uid, date, idx, label, cat);
    // undoing a delete: the tick, its XP and the recorded amount move to the new row, so nothing is earned or counted a second time
    const old = src?.status === 'dropped' ? src : null;
    if (old) {
      setMeta(db, restoredKey(old.uid), uid);
      db.prepare('UPDATE plan_item SET (done_at, actual, counted) = (SELECT done_at, actual, counted FROM plan_item WHERE id=?) WHERE id=?').run(from, r.lastInsertRowid);
      db.prepare(`UPDATE plan_item SET done_at=NULL, actual=NULL, counted=0, updated_at=${NOW_SQL} WHERE id=?`).run(from);
      restoreXp(db, old.uid, uid);
    }
    return db.prepare('SELECT * FROM plan_item WHERE id=?').get(r.lastInsertRowid);
  });
}
export function editPlanItem(db, id, { label, cat }) {
  const it = db.prepare('SELECT * FROM plan_item WHERE id=?').get(id);
  if (!it) return null;
  db.prepare(`UPDATE plan_item SET label=?, cat=?, updated_at=${NOW_SQL} WHERE id=?`)
    .run(label != null ? String(label).slice(0, 500) : it.label, cat !== undefined ? cat : it.cat, id);
  return db.prepare('SELECT * FROM plan_item WHERE id=?').get(id);
}
export function movePlanItem(db, id, date) {
  db.prepare('INSERT OR IGNORE INTO plan_day(date) VALUES (?)').run(date);
  const idx = (db.prepare('SELECT max(idx) m FROM plan_item WHERE date=?').get(date)?.m ?? -1) + 1;
  return db.prepare(`UPDATE plan_item SET date=?, idx=?, orig_date=coalesce(orig_date,date), status_note='moved by you', updated_at=${NOW_SQL} WHERE id=?`).run(date, idx, id).changes;
}
/** "Move to day": a real date, not past the exam. Returns the item, or null when there is no such item. */
export function movePlanItemToDay(db, id, date) {
  if (!isDate(date)) throw bad('date must be a real date (YYYY-MM-DD)');
  const it = db.prepare("SELECT * FROM plan_item WHERE id=? AND status!='dropped'").get(id);
  if (!it) return null;
  if (it.date === date) return it;
  const exam = examBefore(db, date);
  if (exam) throw bad(`${date} is after your exam date (${exam})`);
  tx(db, () => movePlanItem(db, id, date));
  return db.prepare('SELECT * FROM plan_item WHERE id=?').get(id);
}
export function removePlanItem(db, id) {
  return tx(db, () => {
    const it = db.prepare('SELECT uid, status FROM plan_item WHERE id=?').get(id);
    if (!it) return null;
    if (it.status !== 'dropped') db.prepare('DELETE FROM app_meta WHERE key=?').run(restoredKey(it.uid)); // a fresh delete can be undone once
    db.prepare(`UPDATE plan_item SET status='dropped', orig_date=coalesce(orig_date,date), status_note='removed by you', updated_at=${NOW_SQL} WHERE id=?`).run(id);
    takeXp(db, it.uid);
    return { ok: true };
  });
}
export function reorderPlanItems(db, date, ids) {
  if (!Array.isArray(ids)) throw bad('ids array required');
  tx(db, () => ids.forEach((id, i) => db.prepare(`UPDATE plan_item SET idx=?, updated_at=${NOW_SQL} WHERE id=? AND date=?`).run(i, +id, date)));
  return { ok: true };
}
