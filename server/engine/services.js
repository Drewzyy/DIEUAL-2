// Domain services. Every metric here is computed from stored records; nothing is hardcoded.
import { tx } from '../db.js';
import { nextState, gradeFromAttempt, retrievability, intervalFor } from './fsrs.js';
import { ERROR_CATEGORIES, canonCategory, canonList, autoClassify } from './errorTypes.js';

export { ERROR_CATEGORIES };
export const Q_TYPES = ['main_idea', 'detail', 'inference', 'function', 'strengthen_weaken', 'apply', 'tone_attitude', 'data_interpretation', 'experimental_design', 'calculation', 'recall'];
export const ANSWER_LOCS = ['question_stem', 'passage_intro', 'passage_middle', 'passage_conclusion', 'figure_or_table', 'methods', 'results', 'outside_knowledge'];
export const SOURCES = ['aamc', 'uworld', 'blueprint', 'jackwestin', 'khan', 'kaplan', 'princeton', 'generated', 'manual', 'other'];

// Local calendar date: the engine runs on the user's own machine, so "today" is their day, not UTC's.
const today = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const daysBetween = (a, b) => (new Date(b) - new Date(a)) / 86400000;
/** Last day the app schedules anything: the day before the exam, or null with no exam date. Anki scheduling is never touched. */
export const lastReviewDay = examDate => isDate(examDate) ? today(new Date(new Date(`${examDate}T12:00:00`) - 86400000)) : null;
const parseUTC = s => new Date(s.includes('T') ? s : s.replace(' ', 'T') + 'Z');
export class ValidationError extends Error { constructor(m) { super(m); this.status = 400; } }
const need = (cond, msg) => { if (!cond) throw new ValidationError(msg); };
// A real calendar date (2026-02-30 is not one).
export const isDate = s => typeof s === 'string' && /^20\d{2}-\d{2}-\d{2}$/.test(s) && (d => !isNaN(d) && d.toISOString().slice(0, 10) === s)(new Date(s + 'T00:00:00Z'));
/** The exam date when `date` falls after it (and the exam is still ahead), else null. Nothing gets scheduled past the exam. */
export function examBefore(db, date) {
  const exam = db.prepare('SELECT exam_date FROM user_profile WHERE id=1').get()?.exam_date;
  return isDate(exam) && exam >= today() && date > exam ? exam : null;
}
const localDay = ts => String(ts).length === 10 ? String(ts) : today(parseUTC(String(ts)));

// Stored attempt times are UTC ISO (Z), so they compare correctly as strings. A date-only value is a local day and stays as it is.
export function utcStamp(v) {
  const s = String(v);
  if (/^\d{4}-\d\d-\d\d$/.test(s)) return s;
  const d = new Date(/^\d{4}-\d\d-\d\d \d\d:\d\d(:\d\d(\.\d+)?)?$/.test(s) ? s.replace(' ', 'T') + 'Z' : s); // SQLite's form is UTC
  return Number.isNaN(d.getTime()) ? s : d.toISOString();
}

// ---------- profile ----------
const isTimeZone = z => { try { new Intl.DateTimeFormat('en-US', { timeZone: String(z) }); return true; } catch { return false; } };
export function getProfile(db) {
  const p = db.prepare('SELECT * FROM user_profile WHERE id=1').get();
  return { ...p, rest_days: JSON.parse(p.rest_days || '[]'), onboarding: JSON.parse(p.onboarding || '{}') };
}
export function updateProfile(db, b, { rejectPast = false } = {}) {
  const allowed = ['name', 'exam_date', 'target_score', 'daily_hours', 'rest_days', 'timezone', 'theme', 'accent', 'coach_name', 'coach_image', 'onboarding'];
  if (b.exam_date != null && b.exam_date !== '') need(isDate(b.exam_date), 'exam_date must be YYYY-MM-DD');
  // an already stored past date may be sent back unchanged, so saving other settings still works
  if (rejectPast && b.exam_date) need(b.exam_date >= today() || b.exam_date === getProfile(db).exam_date, 'exam_date is in the past');
  if (b.timezone != null && b.timezone !== '') need(isTimeZone(b.timezone), 'timezone is not a known time zone');
  if (b.target_score != null && b.target_score !== '') need(+b.target_score >= 472 && +b.target_score <= 528, 'target_score must be 472-528');
  if (b.daily_hours != null) need(+b.daily_hours >= 0 && +b.daily_hours <= 16, 'daily_hours must be 0-16');
  if (b.theme != null) need(['system', 'light', 'dark'].includes(b.theme), 'theme invalid');
  if (b.accent != null) need(/^#[0-9a-f]{6}$/i.test(b.accent), 'accent must be hex color');
  if (b.coach_image != null) need(b.coach_image === '' || /^data:image\/(png|jpeg);base64,[A-Za-z0-9+/=]+$/.test(b.coach_image) && b.coach_image.length < 3_000_000, 'coach image must be PNG/JPG under ~2MB');
  const sets = [], vals = [];
  for (const k of allowed) if (k in b) {
    let v = b[k];
    if (k === 'rest_days') { need(Array.isArray(v) && v.every(x => Number.isInteger(x) && x >= 0 && x <= 6), 'rest_days must be weekday numbers 0-6'); v = JSON.stringify(v); }
    if (k === 'onboarding') v = JSON.stringify(v ?? {});
    if (v === '') v = null;
    sets.push(`${k}=?`); vals.push(v);
  }
  if (sets.length) db.prepare(`UPDATE user_profile SET ${sets.join(',')}, updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=1`).run(...vals);
  return getProfile(db);
}

// ---------- resources ----------
export function listResources(db, now = new Date()) {
  return db.prepare('SELECT * FROM resource ORDER BY priority, expires_on').all().map(r => ({ ...resourcePace(r, now), logged: loggedFor(db, r) }));
}
// Questions logged in this app whose source matches the resource's provider (e.g. "UWorld" -> uworld), counted since start_date.
export function sourceForProvider(provider) {
  const k = String(provider || '').toLowerCase().replace(/[^a-z]/g, '');
  return SOURCES.find(s => s !== 'other' && s !== 'manual' && s !== 'generated' && (k === s || k.startsWith(s))) || null;
}
function loggedFor(db, r) {
  const source = sourceForProvider(r.provider);
  if (!source) return null;
  const row = db.prepare(`SELECT COUNT(DISTINCT q.id) AS questions, COUNT(a.id) AS attempts, COALESCE(SUM(a.correct),0) AS correct
    FROM question_attempt a JOIN question_record q ON q.id=a.question_id WHERE q.source=? AND (? IS NULL OR a.attempted_at >= ?)`).get(source, r.start_date, r.start_date);
  return { source, questions: row.questions, attempts: row.attempts, correct: row.correct };
}
// Adds n to completed_items, capped at total (0 total = uncapped). Manual count stays the source of truth.
export function bumpResource(db, id, n) {
  const r = db.prepare('SELECT * FROM resource WHERE id=?').get(+id);
  need(r, 'unknown resource'); n = Math.trunc(+n); need(Number.isFinite(n) && n !== 0, 'n must be a non-zero number');
  const done = Math.max(0, r.total_items ? Math.min(r.total_items, r.completed_items + n) : r.completed_items + n);
  db.prepare('UPDATE resource SET completed_items=? WHERE id=?').run(done, r.id);
  return done;
}
/** The amount actually done on a Today row, checked. null clears it. */
export function amount(v, name = 'actual') {
  if (v === null || v === '') return null;
  const n = Number(v); need(Number.isInteger(n) && n >= 0 && n <= 100000, `${name} must be a whole number`);
  return n;
}
/** Keep a question bank's done count in step with the amount recorded on a Today row that names it. Only question counts:
 *  review, redo and passage work is skipped. `counted` is what this row already added; returns what it has added now. */
export function countTowardQbank(db, text, counted, actual) {
  const t = String(text || '').toLowerCase();
  if (/passage|review|miss|redo|anki/.test(t)) text = null;
  const banks = text == null ? [] : db.prepare("SELECT id,provider,completed_items FROM resource WHERE kind='qbank' AND total_items>0 ORDER BY id").all();
  const bank = banks.find(b => b.provider && t.includes(b.provider.toLowerCase()));
  const delta = (actual ?? 0) - counted;
  if (!bank || !delta) return counted;
  return counted + bumpResource(db, bank.id, delta) - bank.completed_items;
}
export function resourcePace(r, now = new Date()) {
  const remaining = Math.max(0, r.total_items - r.completed_items);
  const daysLeft = r.expires_on ? Math.ceil(daysBetween(today(now), r.expires_on)) : null;
  const perDay = daysLeft && daysLeft > 0 ? Math.ceil(remaining / daysLeft) : null;
  return {
    ...r, subjects: JSON.parse(r.subjects || '[]'), remaining, days_left: daysLeft, per_day_needed: perDay,
    completion: r.total_items ? r.completed_items / r.total_items : null,
    expiring_soon: daysLeft != null && daysLeft <= 14 && daysLeft >= 0, expired: daysLeft != null && daysLeft < 0,
  };
}
export function saveResource(db, b) {
  need(b.provider && b.name, 'provider and name required');
  for (const k of ['start_date', 'expires_on']) if (b[k]) need(isDate(b[k]), `${k} must be YYYY-MM-DD`);
  const total = +b.total_items || 0, done = +b.completed_items || 0;
  need(total >= 0 && done >= 0 && done <= Math.max(total, done) && (total === 0 || done <= total), 'completed cannot exceed total');
  const vals = [b.provider, b.name, b.kind || 'qbank', b.start_date || null, b.expires_on || null, total, done, +b.priority || 2, JSON.stringify(b.subjects || [])];
  if (b.id) { db.prepare('UPDATE resource SET provider=?,name=?,kind=?,start_date=?,expires_on=?,total_items=?,completed_items=?,priority=?,subjects=? WHERE id=?').run(...vals, b.id); return b.id; }
  return Number(db.prepare('INSERT INTO resource(provider,name,kind,start_date,expires_on,total_items,completed_items,priority,subjects) VALUES (?,?,?,?,?,?,?,?,?)').run(...vals).lastInsertRowid);
}

// ---------- questions & attempts ----------
// `now` is the clock the date checks use (tests simulate later days).
export function recordAttempt(db, b, { now = new Date() } = {}) {
  need(SOURCES.includes(b.source), 'unknown source');
  need(b.correct === true || b.correct === false || b.correct === 0 || b.correct === 1, 'correct must be boolean');
  if (b.confidence != null) need([1, 2, 3, 4].includes(+b.confidence), 'confidence must be 1-4');
  if (b.attempted_at) {
    need(!Number.isNaN(Date.parse(b.attempted_at)), 'attempted_at must be a date');
    const s = String(b.attempted_at);
    need(s.length === 10 ? s <= today(now) : Date.parse(s) <= +now + 10 * 60000, 'attempted_at cannot be in the future');
  }
  checkSeconds(b.seconds);
  if (b.concept_id) need(db.prepare('SELECT 1 FROM concept WHERE id=?').get(b.concept_id), 'unknown concept');
  // unknown labels are dropped, not rejected: they come from an AI draft and must never block logging
  const qType = Q_TYPES.includes(b.question_type) ? b.question_type : null;
  const loc = ANSWER_LOCS.includes(b.answer_loc) ? b.answer_loc : null;
  const whereNote = typeof b.where_note === 'string' && b.where_note.trim() ? b.where_note.trim().slice(0, 400) : null;
  if (b.idem_key != null) need(typeof b.idem_key === 'string' && /^[\w-]{8,100}$/.test(b.idem_key), 'idem_key must be 8-100 letters, digits or dashes');
  const clientKey = b.idem_key ? `client:${b.idem_key}` : null;
  return tx(db, () => {
    // the same submit posted again (double click, retry): hand back what it stored the first time
    const sent = clientKey && db.prepare('SELECT id, question_id, correct FROM question_attempt WHERE idem_key=?').get(clientKey);
    if (sent) return alreadyLogged(db, sent.question_id, sent.id, sent.correct);
    let qid;
    if (b.external_id) qid = db.prepare('SELECT id FROM question_record WHERE source=? AND external_id=?').get(b.source, String(b.external_id))?.id;
    const topic = b.concept_id ? db.prepare('SELECT topic_id FROM concept WHERE id=?').get(b.concept_id).topic_id : (b.topic_id || null);
    const section = b.section || (topic ? db.prepare('SELECT section FROM topic WHERE id=?').get(topic)?.section : null);
    if (!qid) qid = Number(db.prepare('INSERT INTO question_record(source,external_id,concept_id,topic_id,section,question_type,stem_note) VALUES (?,?,?,?,?,?,?)')
      .run(b.source, b.external_id ? String(b.external_id) : null, b.concept_id || null, topic, section, qType, b.stem_note ? String(b.stem_note).slice(0, 1000) : null).lastInsertRowid);
    else if (qType) db.prepare('UPDATE question_record SET question_type=? WHERE id=? AND question_type IS NULL').run(qType, qid);
    if (b.stem_note) db.prepare("UPDATE question_record SET stem_note=? WHERE id=? AND (stem_note IS NULL OR stem_note='')").run(String(b.stem_note).slice(0, 1000), qid);
    const at = b.attempted_at ? utcStamp(b.attempted_at) : new Date().toISOString();
    const correct = b.correct ? 1 : 0, conf = b.confidence != null ? +b.confidence : null;
    // The same question, on the same day, with the same result and answer is one attempt posted twice: hand back the first.
    // A retake on another day, or with a different result or answer, is a new attempt.
    let idemKey = null;
    if (b.external_id) {
      const day = localDay(at), mine = String(b.my_answer || '');
      const prior = db.prepare("SELECT id, attempted_at FROM question_attempt WHERE question_id=? AND correct=? AND coalesce(my_answer,'')=? ORDER BY id")
        .all(qid, correct, mine).find(a => localDay(a.attempted_at) === day);
      if (prior) return alreadyLogged(db, qid, prior.id, correct);
      idemKey = `${day}|${correct}|${mine}`;
    }
    const aid = Number(db.prepare('INSERT INTO question_attempt(question_id,attempted_at,correct,confidence,seconds,my_answer,correct_answer,reasoning,answer_loc,where_note,idem_key) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
      .run(qid, at, correct, conf, b.seconds ? +b.seconds : null, b.my_answer || null, b.correct_answer || null, b.reasoning || null, loc, whereNote, clientKey ?? idemKey).lastInsertRowid);
    const q = db.prepare('SELECT q.concept_id, coalesce(q.topic_id, c.topic_id) topic_id FROM question_record q LEFT JOIN concept c ON c.id=q.concept_id WHERE q.id=?').get(qid);
    if (q.concept_id) updateConceptState(db, q.concept_id, gradeFromAttempt(correct, conf), at);
    // every attempt enters review: misses and guesses get diagnosed, correct answers get a 528 tune-up (mindset, strategy, time)
    let missedId = null;
    const guessed = b.guessed === true || b.guessed === 1 ? 1 : b.guessed === false || b.guessed === 0 ? 0 : null;
    const mindset = typeof b.mindset === 'string' && b.mindset.trim() ? b.mindset.trim().slice(0, 300) : null;
    {
      missedId = Number(db.prepare('INSERT INTO missed_review(attempt_id,mindset,guessed) VALUES (?,?,?)').run(aid, mindset, guessed).lastInsertRowid);
      for (const c of b.error_categories || []) need(canonCategory(c), `unknown error category ${c}`);
      const picked = canonList(b.error_categories);
      for (const c of picked) db.prepare('INSERT OR IGNORE INTO error_classification VALUES (?,?)').run(missedId, c);
      if (picked.length) db.prepare("UPDATE missed_review SET category_source='user' WHERE id=?").run(missedId);
      else autoClassify(db, missedId);
    }
    if (correct) tryResolve(db, q.concept_id, aid, at, conf, q.topic_id);
    if (correct && conf >= 3) awardXp(db, 'correct_confident', 4, `attempt:${aid}`);
    const categories = canonList(db.prepare('SELECT category FROM error_classification WHERE missed_id=?').all(missedId).map(x => x.category));
    return { question_id: qid, attempt_id: aid, missed_id: missedId, categories, needs_reason: !correct && !categories.length };
  });
}

function alreadyLogged(db, questionId, attemptId, correct) {
  const m = db.prepare('SELECT id FROM missed_review WHERE attempt_id=?').get(attemptId);
  const categories = m ? canonList(db.prepare('SELECT category FROM error_classification WHERE missed_id=?').all(m.id).map(x => x.category)) : [];
  return { question_id: questionId, attempt_id: attemptId, missed_id: m?.id ?? null, categories, needs_reason: !correct && !categories.length, duplicate: true };
}

function checkSeconds(v) {
  if (v != null && v !== '') need(Number.isFinite(+v) && +v >= 0 && +v <= 3600, 'seconds must be between 0 and 3600');
}

// A ref from another device's ledger is "<ref>@<12-hex device id>". Everything that drops or counts XP works on the part before it.
export const dropXp = (db, ...refs) => { for (const r of refs) db.prepare(`DELETE FROM xp_event WHERE ref=?1 OR (length(ref)=length(?1)+13 AND substr(ref,1,length(?1)+1)=?1||'@')`).run(r); };
const HEX = '[0-9a-f]'.repeat(12);
/** The ledger with each thing counted once, however many devices recorded it. */
const XP_ONCE = `SELECT max(points) points, min(kind) kind, min(occurred_at) occurred_at FROM xp_event
  GROUP BY coalesce(CASE WHEN ref GLOB '*@${HEX}' THEN substr(ref,1,length(ref)-13) ELSE ref END, 'row ' || id)`;
/** Misses that only count as resolved because of this attempt go back to waiting. */
function reopenResolvedBy(db, attemptId) {
  for (const m of db.prepare('SELECT id FROM missed_review WHERE resolved_by_attempt=?').all(attemptId)) {
    db.prepare("UPDATE missed_review SET status=CASE WHEN reviewed_at IS NULL THEN 'open' ELSE 'reviewed' END, resolved_at=NULL, resolved_by_attempt=NULL WHERE id=?").run(m.id);
    dropXp(db, `resolve:${m.id}`);
  }
}

/** Correct a logged attempt. Only the given fields change; review state, XP and memory state follow from the new values. */
export function updateAttempt(db, id, b) {
  const a = db.prepare('SELECT * FROM question_attempt WHERE id=?').get(id);
  if (!a) return null;
  const n = { ...a };
  if ('correct' in b) { need([true, false, 0, 1].includes(b.correct), 'correct must be boolean'); n.correct = b.correct ? 1 : 0; }
  if ('confidence' in b) { const c = b.confidence === '' ? null : b.confidence; if (c != null) need([1, 2, 3, 4].includes(+c), 'confidence must be 1-4'); n.confidence = c == null ? null : +c; }
  if ('seconds' in b) { checkSeconds(b.seconds); n.seconds = b.seconds == null || b.seconds === '' ? null : Math.round(+b.seconds); }
  for (const [k, max] of [['my_answer', 200], ['correct_answer', 200], ['reasoning', 20000]]) if (k in b) n[k] = String(b[k] ?? '').slice(0, max) || null;
  return tx(db, () => {
    const now = new Date().toISOString();
    db.prepare('UPDATE question_attempt SET correct=?, confidence=?, seconds=?, my_answer=?, correct_answer=?, reasoning=?, updated_at=?, edited_at=?, idem_key=NULL WHERE id=?')
      .run(n.correct, n.confidence, n.seconds, n.my_answer, n.correct_answer, n.reasoning, now, now, id);
    const m = db.prepare('SELECT * FROM missed_review WHERE attempt_id=?').get(id);
    if (m && n.correct !== a.correct) {
      db.prepare("UPDATE missed_review SET status='open', resolved_at=NULL, resolved_by_attempt=NULL, reviewed_at=NULL WHERE id=?").run(m.id);
      dropXp(db, `review:${m.id}`, `resolve:${m.id}`);
      if (n.correct && m.category_source === 'auto') db.prepare('DELETE FROM error_classification WHERE missed_id=?').run(m.id);
    }
    if (m && !n.correct) autoClassify(db, m.id);
    const confident = n.correct && n.confidence >= 3;
    if (confident) awardXp(db, 'correct_confident', 4, `attempt:${id}`); else dropXp(db, `attempt:${id}`);
    if (!n.correct || (n.confidence != null && n.confidence < 3)) reopenResolvedBy(db, id);
    rebuildConceptStates(db);
    const q = db.prepare('SELECT q.concept_id, coalesce(q.topic_id, c.topic_id) topic_id FROM question_record q LEFT JOIN concept c ON c.id=q.concept_id WHERE q.id=?').get(a.question_id);
    if (n.correct) tryResolve(db, q.concept_id, id, a.attempted_at, n.confidence, q.topic_id);
    return db.prepare('SELECT * FROM question_attempt WHERE id=?').get(id);
  });
}

/** Remove a logged attempt and what hangs off it. The delete leaves a tombstone, so sync and re-imports do not bring it back. */
export function deleteAttempt(db, id) {
  if (!db.prepare('SELECT 1 FROM question_attempt WHERE id=?').get(id)) return null;
  return tx(db, () => {
    reopenResolvedBy(db, id);
    for (const m of db.prepare('SELECT id FROM missed_review WHERE attempt_id=?').all(id)) {
      dropXp(db, `review:${m.id}`, `resolve:${m.id}`);
      db.prepare('DELETE FROM missed_review WHERE id=?').run(m.id);
    }
    db.prepare('DELETE FROM question_review WHERE attempt_id=?').run(id);
    db.prepare('UPDATE exam_set_item SET attempt_id=NULL, missed_id=NULL WHERE attempt_id=?').run(id);
    dropXp(db, `attempt:${id}`);
    db.prepare('DELETE FROM question_attempt WHERE id=?').run(id);
    rebuildConceptStates(db);
    return { ok: true };
  });
}

function updateConceptState(db, conceptId, grade, at) {
  const s = db.prepare('SELECT * FROM concept_state WHERE concept_id=?').get(conceptId);
  // an attempt older than the last one applied (logged late) must not move the review date back: replay this concept in time order
  if (s?.last_review && daysBetween(at, s.last_review) > 0) return rebuildConceptStates(db, conceptId);
  const elapsed = s?.last_review ? Math.max(0, daysBetween(s.last_review, at)) : 0;
  // same-day repeats barely change memory; FSRS handles small elapsed values via R≈1
  const n = nextState(s, grade, elapsed);
  const due = new Date(new Date(at).getTime() + intervalFor(n.stability) * 86400000).toISOString();
  db.prepare(`INSERT INTO concept_state(concept_id,stability,difficulty,last_review,due,reps,lapses) VALUES (?,?,?,?,?,1,?)
    ON CONFLICT(concept_id) DO UPDATE SET stability=excluded.stability,difficulty=excluded.difficulty,last_review=excluded.last_review,due=excluded.due,reps=reps+1,lapses=lapses+excluded.lapses`)
    .run(conceptId, n.stability, n.difficulty, at, due, grade === 1 ? 1 : 0);
}

/** Recompute memory state from all attempts in time order (after merging another device; one concept after a late entry). */
export function rebuildConceptStates(db, only = null) {
  db.prepare('DELETE FROM concept_state WHERE ?1 IS NULL OR concept_id=?1').run(only);
  const rows = db.prepare(`SELECT q.concept_id, a.correct, a.confidence, a.attempted_at FROM question_attempt a JOIN question_record q ON q.id=a.question_id
    WHERE q.concept_id IS NOT NULL AND (?1 IS NULL OR q.concept_id=?1) ORDER BY julianday(a.attempted_at), a.id`).all(only);
  for (const r of rows) updateConceptState(db, r.concept_id, gradeFromAttempt(r.correct, r.confidence), r.attempted_at);
}

// A miss is resolved only by a later confident, correct attempt on the same concept at least ~20h after the miss.
// A miss with a topic but no concept is resolved the same way by any attempt in that topic.
export function tryResolve(db, conceptId, attemptId, at, conf, topicId = null) {
  if (conf != null && conf < 3) return;
  const open = db.prepare(`SELECT m.id, a.attempted_at FROM missed_review m JOIN question_attempt a ON a.id=m.attempt_id
    JOIN question_record q ON q.id=a.question_id WHERE (q.concept_id=? OR (q.concept_id IS NULL AND q.topic_id=?)) AND m.status!='resolved' AND m.status!='open'`).all(conceptId ?? null, topicId);
  for (const m of open) if (daysBetween(m.attempted_at, at) >= 0.8) {
    db.prepare("UPDATE missed_review SET status='resolved', resolved_at=?, resolved_by_attempt=? WHERE id=?").run(at, attemptId, m.id);
    awardXp(db, 'miss_resolved', 25, `resolve:${m.id}`);
  }
}

export function listMissed(db, { status, days, archived = true, now = new Date() } = {}) {
  const where = [], args = [];
  if (status) { where.push('m.status=?'); args.push(status); }
  if (!archived) where.push('m.archived_at IS NULL');
  if (days) { where.push('a.attempted_at>=?'); args.push(new Date(+now - days * 864e5).toISOString()); }
  const rows = db.prepare(`SELECT m.*, a.attempted_at, a.correct, a.confidence, a.seconds, a.my_answer, a.correct_answer, a.reasoning,
    a.blind_review_answer, a.blind_review_correct,
    (SELECT understood FROM question_review WHERE attempt_id=a.id AND ended_at IS NOT NULL ORDER BY ended_at DESC, id DESC LIMIT 1) understood, q.source, q.external_id, q.concept_id, q.topic_id, q.section, q.stem_note, q.topic_label, c.name concept_name,
    (SELECT name FROM topic WHERE id=q.topic_id) topic_name
    FROM missed_review m JOIN question_attempt a ON a.id=m.attempt_id JOIN question_record q ON q.id=a.question_id
    LEFT JOIN concept c ON c.id=q.concept_id ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY a.attempted_at DESC`).all(...args);
  const cats = db.prepare('SELECT category FROM error_classification WHERE missed_id=?');
  return rows.map(r => { const categories = canonList(cats.all(r.id).map(x => x.category));
    return { ...r, kind: reviewKind(r), categories, needs_reason: !r.correct && !categories.length }; })
    // imported correct answers (older imports queued them all) need no review unless guessed or since marked by the user
    .filter(r => !(r.kind === 'correct' && r.guessed == null && isImported(r.external_id)));
}
/** Bulk-imported questions are the ones keyed "<12 hex test key>/<question id>". */
function dueFields(r, now, cap, examReached) {
  if (!r.due) return { due_now: false, due_capped: false };
  const capped = cap != null && today(parseUTC(r.due)) >= cap; // on the last day itself: due from its start, not from the stored hour
  const due = capped ? new Date(`${cap}T00:00:00`).toISOString() : r.due;
  // a capped review is done once it has been practiced on or after the last review day
  const due_now = !examReached && (capped ? today(now) >= cap && today(parseUTC(r.last_review)) < cap : parseUTC(due) <= now);
  return { due, due_now, due_capped: capped };
}
export const isImported = externalId => /^[0-9a-f]{12}\//.test(externalId || '');
/** The fix queue: every wrong or guessed answer, any age, until it is diagnosed or its latest timed review says "yes". Oldest first. */
export function dueMisses(db) {
  const items = listMissed(db, { status: 'open' }).filter(m => m.kind !== 'correct' && m.understood !== 'yes').reverse();
  return { count: items.length, items };
}
export function reviewKind(r) {
  if (!r.correct) return 'wrong';
  // a flagged right answer is as shaky as a guess and takes the same review path
  return r.guessed === 1 || r.flagged === 1 || (r.confidence != null && r.confidence <= 1) ? 'guessed' : 'correct';
}
// Archive entries older than the review window, never ones still due. Nothing is deleted; archived rows stay queryable.
export function archiveOldMissed(db, { days = 3, now = new Date() } = {}) {
  const cut = new Date(+now - days * 864e5).toISOString();
  const due = new Set(dueMisses(db).items.map(m => m.id));
  // only rows the lists can show, so the count matches the button
  const ids = JSON.stringify(listMissed(db, { archived: false }).filter(m => m.attempted_at < cut && !due.has(m.id)).map(m => m.id));
  const r = db.prepare('UPDATE missed_review SET archived_at=? WHERE id IN (SELECT value FROM json_each(?))').run(now.toISOString(), ids);
  return { archived: r.changes };
}
export function reviewMissed(db, id, b) {
  const m = db.prepare('SELECT * FROM missed_review WHERE id=?').get(id);
  need(m, 'not found');
  return tx(db, () => {
    const f = ['testing_what', 'asking_what', 'why_wrong', 'path_to_correct', 'corrected_understanding', 'takeaway'];
    const vals = f.map(k => b[k] ?? m[k]);
    if (b.mindset != null) db.prepare('UPDATE missed_review SET mindset=? WHERE id=?').run(String(b.mindset), id);
    if (b.guessed != null) db.prepare('UPDATE missed_review SET guessed=? WHERE id=?').run(b.guessed ? 1 : 0, id);
    for (const k of ['strategy_note', 'time_note']) if (b[k] != null) db.prepare(`UPDATE missed_review SET ${k}=? WHERE id=?`).run(String(b[k]).slice(0, 2000), id);
    if (b.blind_review_answer != null) db.prepare('UPDATE question_attempt SET blind_review_answer=?, blind_review_correct=?, updated_at=? WHERE id=?')
      .run(b.blind_review_answer, b.blind_review_correct == null ? null : (b.blind_review_correct ? 1 : 0), new Date().toISOString(), m.attempt_id);
    // the form sends the types it is showing, so only a change from them is the student picking
    if (Array.isArray(b.categories)) {
      for (const c of b.categories) need(canonCategory(c), `unknown error category ${c}`);
      const picked = canonList(b.categories);
      const have = canonList(db.prepare('SELECT category FROM error_classification WHERE missed_id=?').all(id).map(x => x.category));
      if ([...picked].sort().join() !== [...have].sort().join()) {
        db.prepare('DELETE FROM error_classification WHERE missed_id=?').run(id);
        for (const c of picked) db.prepare('INSERT INTO error_classification VALUES (?,?)').run(id, c);
        // clearing every type is not a pick: the note may type the miss again
        db.prepare('UPDATE missed_review SET category_source=? WHERE id=?').run(picked.length ? 'user' : 'auto', id);
      }
    }
    const a = db.prepare('SELECT correct, confidence FROM question_attempt WHERE id=?').get(m.attempt_id);
    const cur = db.prepare('SELECT * FROM missed_review WHERE id=?').get(id);
    if (reviewKind({ ...a, guessed: cur.guessed, flagged: cur.flagged }) === 'correct') {
      // a correct answer has nothing to prove later: one improvement note (mindset, strategy, time, takeaway) closes it
      const done = [cur.mindset, cur.strategy_note, cur.time_note, vals[5]].some(x => x && String(x).trim());
      const st = done ? 'resolved' : 'open';
      db.prepare(`UPDATE missed_review SET ${f.map(k => k + '=?').join(',')}, status=?, reviewed_at=CASE WHEN ?='resolved' THEN coalesce(reviewed_at, datetime('now')) ELSE reviewed_at END,
        resolved_at=CASE WHEN ?='resolved' THEN coalesce(resolved_at, datetime('now')) ELSE NULL END WHERE id=?`).run(...vals, st, st, st, id);
      if (done) awardXp(db, 'correct_reviewed', 4, `review:${id}`);
      return listMissed(db).find(x => x.id === id);
    }
    db.prepare('UPDATE missed_review SET why_wrong=?, takeaway=? WHERE id=?').run(vals[2], vals[5], id);
    autoClassify(db, id);
    const complete = vals[2] && vals[4] && db.prepare('SELECT 1 FROM error_classification WHERE missed_id=?').get(id);
    const status = m.status === 'resolved' ? 'resolved' : complete ? 'reviewed' : 'open';
    db.prepare(`UPDATE missed_review SET ${f.map(k => k + '=?').join(',')}, status=?, reviewed_at=CASE WHEN ?='reviewed' THEN coalesce(reviewed_at, datetime('now')) ELSE reviewed_at END WHERE id=?`)
      .run(...vals, status, status, id);
    if (status === 'reviewed') awardXp(db, 'miss_reviewed', 10, `review:${id}`);
    return listMissed(db).find(x => x.id === id);
  });
}

/** One row per miss per type, in the seven current types (two old types that mean the same count once). */
export function missCategories(db, where = '1', ...args) {
  const seen = new Set();
  return db.prepare(`SELECT e.missed_id, e.category, a.attempted_at, a.correct, m.takeaway FROM error_classification e
    JOIN missed_review m ON m.id=e.missed_id JOIN question_attempt a ON a.id=m.attempt_id WHERE ${where}`).all(...args)
    .map(r => ({ ...r, category: canonCategory(r.category) }))
    .filter(r => r.category && !seen.has(`${r.missed_id}|${r.category}`) && seen.add(`${r.missed_id}|${r.category}`));
}

export function errorPatterns(db, days = 60) {
  const since = new Date(Date.now() - days * 86400000).toISOString();
  const tagged = missCategories(db, 'a.attempted_at>=?', since);
  const counts = new Map();
  for (const t of tagged) counts.set(t.category, (counts.get(t.category) || 0) + 1);
  const byCategory = [...counts].map(([category, n]) => ({ category, n })).sort((a, b) => b.n - a.n);
  const recurringConcepts = db.prepare(`SELECT q.concept_id, c.name, count(*) misses,
    sum(m.status='resolved') resolved FROM missed_review m JOIN question_attempt a ON a.id=m.attempt_id
    JOIN question_record q ON q.id=a.question_id JOIN concept c ON c.id=q.concept_id
    WHERE a.attempted_at>=? AND a.correct=0 GROUP BY q.concept_id HAVING misses>=2 ORDER BY misses DESC`).all(since);
  const blind = db.prepare(`SELECT count(*) n, sum(blind_review_correct) fixed FROM question_attempt WHERE blind_review_answer IS NOT NULL`).get();
  return { byCategory, recurringConcepts, blindReview: { reviewed: blind.n, corrected: blind.fixed || 0 } };
}

/** Most frequent miss tags over today and the six days before it (local dates), with the takeaways written on those misses. */
export function weekErrorTypes(db, now = new Date(), limit = 3) {
  const start = new Date(now); start.setDate(start.getDate() - 6);
  const from = today(start), to = today(now);
  const inWeek = r => { const d = today(r.at); return d >= from && d <= to; };
  const rows = missCategories(db, 'a.correct=0').map(r => ({ ...r, at: parseUTC(r.attempted_at) })).filter(inWeek).sort((a, b) => b.at - a.at);
  const needs_reason = db.prepare(`SELECT a.attempted_at FROM missed_review m JOIN question_attempt a ON a.id=m.attempt_id
    WHERE a.correct=0 AND NOT EXISTS (SELECT 1 FROM error_classification e WHERE e.missed_id=m.id)`).all()
    .filter(r => inWeek({ at: parseUTC(r.attempted_at) })).length;
  const tags = new Map();
  for (const r of rows) {
    const t = tags.get(r.category) || { category: r.category, count: 0, latest: +r.at, takeaways: [] };
    t.count++;
    const note = r.takeaway?.trim();
    if (note && !t.takeaways.includes(note)) t.takeaways.push(note);
    tags.set(r.category, t);
  }
  return { from, to, needs_reason, tags: [...tags.values()].sort((a, b) => b.count - a.count || b.latest - a.latest || a.category.localeCompare(b.category))
    .slice(0, limit).map(({ latest, ...t }) => t) };
}

// ---------- mastery ----------
export function conceptMastery(db, now = new Date()) {
  const rows = db.prepare(`SELECT c.id, c.name, c.topic_id, t.section, c.subject_id, c.verification,
    count(a.id) n, coalesce(sum(a.correct),0) k, avg(a.seconds) avg_sec,
    sum(CASE WHEN a.confidence>=3 AND a.correct=0 THEN 1 ELSE 0 END) overconfident,
    sum(CASE WHEN a.confidence<=2 AND a.correct=1 THEN 1 ELSE 0 END) underconfident,
    s.stability, s.last_review, s.due, s.lapses
    FROM concept c JOIN topic t ON t.id=c.topic_id
    LEFT JOIN question_record q ON q.concept_id=c.id LEFT JOIN question_attempt a ON a.question_id=q.id
    LEFT JOIN concept_state s ON s.concept_id=c.id GROUP BY c.id`).all();
  // the exam cap is applied on read, so changing exam_date re-caps everything already stored
  const exam = db.prepare('SELECT exam_date FROM user_profile WHERE id=1').get()?.exam_date;
  const cap = lastReviewDay(exam), examReached = cap != null && today(now) >= exam;
  return rows.map(r => {
    const acc = r.n ? (r.k + 1) / (r.n + 2) : null; // Laplace-smoothed; avoids 1/1 = 100%
    const R = r.stability ? retrievability(Math.max(0, daysBetween(r.last_review, now.toISOString())), r.stability) : null;
    return { ...r, accuracy_smoothed: acc, raw_accuracy: r.n ? r.k / r.n : null, retrievability: R,
      mastery: acc == null ? null : acc * (R ?? 1), ...dueFields(r, now, cap, examReached) };
  });
}

/** Topic-level mastery for topics holding a miss with no concept. Every attempt in the topic counts (concept-tagged too).
 *  Memory state is replayed from the attempts on read, so nothing extra is stored. */
export function topicMastery(db, now = new Date()) {
  const topics = db.prepare(`SELECT t.id, t.name, t.section FROM topic t WHERE EXISTS (SELECT 1 FROM question_attempt a JOIN question_record q ON q.id=a.question_id
    WHERE a.correct=0 AND q.concept_id IS NULL AND q.topic_id=t.id)`).all();
  const attempts = db.prepare(`SELECT a.correct, a.confidence, a.attempted_at FROM question_attempt a JOIN question_record q ON q.id=a.question_id
    LEFT JOIN concept c ON c.id=q.concept_id WHERE coalesce(q.topic_id, c.topic_id)=? ORDER BY julianday(a.attempted_at), a.id`);
  const exam = db.prepare('SELECT exam_date FROM user_profile WHERE id=1').get()?.exam_date;
  const cap = lastReviewDay(exam), examReached = cap != null && today(now) >= exam;
  return topics.map(t => {
    const rows = attempts.all(t.id), n = rows.length, k = rows.filter(a => a.correct).length;
    let s = null, last = null;
    for (const a of rows) {
      s = nextState(s, gradeFromAttempt(a.correct, a.confidence), last ? Math.max(0, daysBetween(last, a.attempted_at)) : 0);
      last = a.attempted_at;
    }
    const due = new Date(new Date(last).getTime() + intervalFor(s.stability) * 86400000).toISOString();
    const acc = (k + 1) / (n + 2), R = retrievability(Math.max(0, daysBetween(last, now.toISOString())), s.stability);
    return { ...t, n, k, accuracy_smoothed: acc, raw_accuracy: k / n, retrievability: R, mastery: acc * R,
      overconfident: rows.filter(a => !a.correct && a.confidence >= 3).length, last_review: last, ...dueFields({ due, last_review: last }, now, cap, examReached) };
  });
}

/** Weak topics by the user's own labels (case/space-insensitive), like their tracker's Weak Topic Tracker. Min 2 attempts. */
export function weakTopics(db, limit = 8) {
  return db.prepare(`SELECT min(q.topic_label) label, lower(trim(q.topic_label)) k, count(*) n, sum(1 - a.correct) missed, avg(a.correct) accuracy,
      max(q.topic_id) topic_id FROM question_attempt a JOIN question_record q ON q.id=a.question_id
    WHERE q.topic_label IS NOT NULL AND lower(trim(q.topic_label)) NOT IN ('', 'n/a', 'na') GROUP BY k HAVING n >= 2
    ORDER BY accuracy ASC, missed DESC LIMIT ?`).all(limit);
}

export function sectionSummary(db) {
  return db.prepare(`SELECT coalesce(q.section,'?') section, count(*) n, sum(a.correct) k, avg(a.seconds) avg_sec
    FROM question_attempt a JOIN question_record q ON q.id=a.question_id GROUP BY q.section`).all()
    .map(r => ({ ...r, accuracy: r.n ? r.k / r.n : null }));
}

export function calibration(db) {
  return db.prepare(`SELECT confidence, count(*) n, avg(correct) accuracy FROM question_attempt WHERE confidence IS NOT NULL GROUP BY confidence ORDER BY confidence`).all();
}

// ---------- exams ----------
// Every missing section still has to be 118-132.
const totalFits = (total, secs) => {
  const given = secs.filter(s => s != null), sum = given.reduce((a, c) => a + c, 0), missing = secs.length - given.length;
  return total >= sum + 118 * missing && total <= sum + 132 * missing;
};
function examFields(db, b, id = null, now = new Date()) {
  need(isDate(b.taken_on), 'taken_on must be a real date (YYYY-MM-DD)');
  need(b.taken_on <= today(now), 'exam date cannot be in the future');
  need(b.provider && String(b.provider).trim(), 'provider required');
  const secs = ['cp', 'cars', 'bb', 'ps'].map(k => b[k] === '' || b[k] == null ? null : +b[k]);
  for (const s of secs) if (s != null) need(Number.isInteger(s) && s >= 118 && s <= 132, 'section scores must be whole numbers 118-132');
  let total = b.total ? +b.total : null;
  if (secs.every(s => s != null)) {
    const sum = secs.reduce((a, c) => a + c, 0);
    need(total == null || total === sum, `total ${total} does not equal section sum ${sum}`);
    total = sum;
  }
  need(total == null || (Number.isInteger(total) && total >= 472 && total <= 528), 'total must be a whole number 472-528');
  if (total != null) need(totalFits(total, secs), `total ${total} is impossible with the section scores given`);
  const same = db.prepare(`SELECT 1 FROM exam WHERE taken_on=? AND lower(trim(provider))=lower(trim(?)) AND id IS NOT ? AND total IS ?
    AND (total IS NOT NULL OR (cp IS ? AND cars IS ? AND bb IS ? AND ps IS ?))`).get(b.taken_on, b.provider, id, total, ...(total != null ? [null, null, null, null] : secs));
  need(!same, 'this exam is already logged (same date, provider and score)');
  return [b.taken_on, String(b.provider).trim(), b.name || null, total, ...secs, b.minutes || null, b.confidence || null, b.notes || null];
}
const EXAM_COLS = ['taken_on', 'provider', 'name', 'total', 'cp', 'cars', 'bb', 'ps', 'minutes', 'confidence', 'notes'];
// XP is for sitting an exam, once: keyed by date and provider, not by row, so re-logging it earns nothing extra.
const examXpRef = (day, provider) => `exam:${day}|${String(provider).trim().toLowerCase()}`;
const sameSitting = (db, day, provider) => db.prepare('SELECT count(*) n FROM exam WHERE taken_on=? AND lower(trim(provider))=lower(trim(?))').get(day, provider).n;
export function saveExam(db, b, { now = new Date() } = {}) {
  return tx(db, () => {
    const vals = examFields(db, b, null, now), had = sameSitting(db, vals[0], vals[1]);
    const id = Number(db.prepare(`INSERT INTO exam(${EXAM_COLS.join(',')}) VALUES (${EXAM_COLS.map(() => '?').join(',')})`).run(...vals).lastInsertRowid);
    if (!had) awardXp(db, 'full_length', 60, examXpRef(vals[0], vals[1]));
    return id;
  });
}
export function updateExam(db, id, b) {
  const old = db.prepare('SELECT * FROM exam WHERE id=?').get(id);
  if (!old) return null;
  const next = { ...old, ...b };
  // new section scores without a total: all four present recompute it, otherwise the old total stays if it can still be true
  if (!('total' in b) && ['cp', 'cars', 'bb', 'ps'].some(k => k in b)) {
    const secs = ['cp', 'cars', 'bb', 'ps'].map(k => next[k] === '' || next[k] == null ? null : +next[k]);
    if (secs.every(s => s != null) || (next.total != null && !totalFits(next.total, secs))) next.total = null;
  }
  return tx(db, () => {
    const vals = examFields(db, next, id);
    db.prepare(`UPDATE exam SET ${EXAM_COLS.map(k => k + '=?').join(',')} WHERE id=?`).run(...vals, id);
    if (moveExamXp(db, old, { taken_on: vals[0], provider: vals[1] })) awardXp(db, 'full_length', 60, examXpRef(vals[0], vals[1]));
    return db.prepare('SELECT * FROM exam WHERE id=?').get(id);
  });
}
/** Keep the sitting's XP on the sitting after an exam's date or provider changed (the row is already updated).
 *  Returns true when the new sitting is one that has earned nothing yet because the old one keeps its XP. */
export function moveExamXp(db, from, to) {
  const a = examXpRef(from.taken_on, from.provider), b = examXpRef(to.taken_on, to.provider);
  if (a === b) return false;
  if (sameSitting(db, from.taken_on, from.provider)) return sameSitting(db, to.taken_on, to.provider) === 1;
  db.prepare('UPDATE OR IGNORE xp_event SET ref = ?1 || substr(ref, length(?2)+1) WHERE ref=?2 OR (length(ref)=length(?2)+13 AND substr(ref,1,length(?2)+1)=?2||\'@\')').run(b, a);
  dropXp(db, a);
  return false;
}
export function deleteExam(db, id) {
  const e = db.prepare('SELECT * FROM exam WHERE id=?').get(id);
  if (!e) return null;
  return tx(db, () => {
    db.prepare('DELETE FROM exam WHERE id=?').run(id);
    dropXp(db, `exam:${id}`);
    if (!sameSitting(db, e.taken_on, e.provider)) dropXp(db, examXpRef(e.taken_on, e.provider));
    return { ok: true };
  });
}
export function examTrajectory(db) {
  const exams = db.prepare('SELECT * FROM exam ORDER BY taken_on').all();
  const scored = exams.filter(e => e.total);
  const rolling = scored.map((e, i) => { const w = scored.slice(Math.max(0, i - 2), i + 1); return { taken_on: e.taken_on, avg3: w.reduce((a, x) => a + x.total, 0) / w.length }; });
  let trend = null;
  if (scored.length >= 3) { // least-squares slope, points per 30 days; descriptive only
    const xs = scored.map(e => daysBetween(scored[0].taken_on, e.taken_on)), ys = scored.map(e => e.total);
    const mx = xs.reduce((a, b) => a + b) / xs.length, my = ys.reduce((a, b) => a + b) / ys.length;
    const den = xs.reduce((a, x) => a + (x - mx) ** 2, 0);
    if (den > 0) trend = 30 * xs.reduce((a, x, i) => a + (x - mx) * (ys[i] - my), 0) / den;
    const sd = Math.sqrt(ys.reduce((a, y) => a + (y - my) ** 2, 0) / (ys.length - 1));
    return { exams, rolling, trend_per_30d: trend, sd, enough_data: true };
  }
  return { exams, rolling, trend_per_30d: null, sd: null, enough_data: false };
}

// ---------- sessions, xp, streaks ----------
export function saveSession(db, b) {
  need(b.started_at, 'started_at required');
  // the same block sent twice (a timer restored after a reload, or two tabs) is one session
  const dup = db.prepare('SELECT id, ended_at, completed FROM study_session WHERE started_at=? AND kind=? AND task IS ?').get(b.started_at, b.kind || 'focus', b.task || null);
  let id = dup?.id, ended = b.ended_at || null, completed = b.completed ? 1 : 0;
  if (dup) {
    // the later of the two wins; an older copy arriving late changes nothing. "Completed" describes the copy it came from:
    // it carries over only if the merged block is no longer than that copy, so the longer copy's own flag decides.
    const at = t => (t ? new Date(t).getTime() : -Infinity);
    const later = !!ended && at(ended) > at(dup.ended_at);
    if (at(ended) === at(dup.ended_at)) completed = Math.max(completed, dup.completed || 0);
    else if (!later) completed = dup.completed || 0;
    if (!later) ended = dup.ended_at;
    if (later || completed !== dup.completed) db.prepare('UPDATE study_session SET ended_at=?, completed=?, planned_minutes=coalesce(?, planned_minutes), interruptions=max(?, coalesce(interruptions,0)) WHERE id=?')
      .run(ended, completed, (later && b.planned_minutes) || null, b.interruptions || 0, id);
  } else id = Number(db.prepare('INSERT INTO study_session(started_at,ended_at,kind,task,planned_minutes,interruptions,completed) VALUES (?,?,?,?,?,?,?)')
    .run(b.started_at, ended, b.kind || 'focus', b.task || null, b.planned_minutes || null, b.interruptions || 0, completed).lastInsertRowid);
  const mins = ended ? (new Date(ended) - new Date(b.started_at)) / 60000 : 0;
  if (completed && mins >= 20) awardXp(db, 'focus_session', 5, `session:${id}`);
  return id;
}

const XP_DAILY_CAP = { correct_confident: 120, focus_session: 30, mission_task: 40, full_length: 60 };
/** XP of this kind still allowed on the local day of `at` (default now). Infinity for uncapped kinds. */
export function xpRoom(db, kind, at = null) {
  const cap = XP_DAILY_CAP[kind];
  if (!cap) return Infinity;
  // the day is the same local day everywhere (today()); stored times are UTC
  const day = at ? localDay(at) : today();
  const got = db.prepare(`SELECT occurred_at t, points FROM (${XP_ONCE}) WHERE kind=? AND occurred_at >= datetime(?,'-2 days')`).all(kind, at || 'now')
    .filter(r => localDay(r.t) === day).reduce((a, r) => a + r.points, 0);
  return Math.max(0, cap - got);
}
export function awardXp(db, kind, points, ref) {
  points = Math.min(points, xpRoom(db, kind));
  if (!points) return 0;
  const r = db.prepare('INSERT OR IGNORE INTO xp_event(kind,points,ref) VALUES (?,?,?)').run(kind, points, ref);
  return r.changes ? points : 0;
}
export function streakInfo(db, now = new Date()) {
  // Local dates are computed in JS (same clock as today()), not SQLite 'localtime', which ignores a TZ set at runtime on Windows.
  const localDay = ts => { const t = String(ts); return today(new Date(/[zZ]|[+-]\d\d:?\d\d$/.test(t) ? t : t.replace(' ', 'T') + 'Z')); };
  const days = new Set([
    ...db.prepare('SELECT attempted_at t FROM question_attempt').all().filter(r => r.t).map(r => localDay(r.t)),
    ...db.prepare(`SELECT reviewed_at t FROM flashcard_review WHERE coalesce(review_type,0)<4 UNION SELECT started_at FROM study_session WHERE completed=1
      UNION SELECT done_at FROM plan_item WHERE done_at IS NOT NULL`).all().filter(r => r.t).map(r => localDay(r.t))]);
  let streak = 0; const d = new Date(now);
  if (!days.has(today(d))) d.setDate(d.getDate() - 1); // today not yet studied doesn't break streak
  while (days.has(today(d))) { streak++; d.setDate(d.getDate() - 1); }
  const xp = db.prepare(`SELECT coalesce(sum(points),0) p FROM (${XP_ONCE})`).get().p;
  const level = Math.floor(Math.sqrt(xp / 50)) + 1;
  const last7 = [...Array(7)].map((_, i) => { const x = new Date(now); x.setDate(x.getDate() - (6 - i)); return { date: today(x), active: days.has(today(x)) }; });
  return { streak, xp, level, next_level_xp: 50 * level * level, last7 };
}

export { today, daysBetween };

// Answer-location patterns: for each section + question type, where in the passage the answer was actually given,
// counted from logged attempts only. A tip is shown once a type has MIN_N located attempts and one location holds
// at least 40% of them. Accuracy per location shows whether you already look there.
const MIN_N = 3;
export function answerPatterns(db, { q_type, section } = {}) {
  const rows = db.prepare(`SELECT COALESCE(r.section,'unknown') section, r.question_type q_type, a.answer_loc loc, a.correct, a.where_note, a.attempted_at
    FROM question_attempt a JOIN question_record r ON r.id=a.question_id
    WHERE a.answer_loc IS NOT NULL AND r.question_type IS NOT NULL ORDER BY a.attempted_at DESC`).all()
    .filter(r => (!q_type || r.q_type === q_type) && (!section || r.section === section));
  const groups = new Map();
  for (const r of rows) {
    const k = `${r.section}|${r.q_type}`;
    if (!groups.has(k)) groups.set(k, { section: r.section, q_type: r.q_type, n: 0, correct: 0, locs: {} });
    const g = groups.get(k); g.n++; g.correct += r.correct;
    const l = g.locs[r.loc] ??= { loc: r.loc, n: 0, correct: 0, notes: [] };
    l.n++; l.correct += r.correct; if (r.where_note && l.notes.length < 3) l.notes.push(r.where_note);
  }
  const out = [...groups.values()].map(g => {
    const locs = Object.values(g.locs).map(l => ({ ...l, share: l.n / g.n, accuracy: l.correct / l.n })).sort((a, b) => b.n - a.n);
    const top = locs[0];
    let tip = null;
    if (g.n >= MIN_N && top.share >= 0.4) {
      tip = `Check the ${top.loc.replace(/_/g, ' ')} first: the answer was there ${top.n}/${g.n} times.`;
      const weak = locs.find(l => l.n >= 2 && l.accuracy < 0.5);
      if (weak) tip += ` You miss most when it sits in the ${weak.loc.replace(/_/g, ' ')} (${weak.correct}/${weak.n} right).`;
    }
    return { section: g.section, q_type: g.q_type, n: g.n, accuracy: g.correct / g.n, top: top.loc, top_share: top.share, locations: locs, tip, enough: g.n >= MIN_N };
  }).sort((a, b) => b.n - a.n);
  return { min_n: MIN_N, located: rows.length, groups: out };
}
