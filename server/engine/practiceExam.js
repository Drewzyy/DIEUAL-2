// Practice exam sets built only from VERIFIED generated questions (generated_question.status='verified').
// A set freezes its question list; the answer key never leaves the server until the set is finished.
// Attempts are written through recordAttempt at finish, so misses reach Missed Questions exactly like any other logged miss.
import { tx, getMeta, setMeta } from '../db.js';
import { recordAttempt, ValidationError } from './services.js';

// Real MCAT pacing: science 95 min / 59 questions, CARS 90 min / 53 questions; scaled to the set size.
export const PACE_SEC = { science: 95 * 60 / 59, CARS: 90 * 60 / 53 };
export const paceFor = section => section === 'CARS' ? PACE_SEC.CARS : PACE_SEC.science;
const need = (c, m) => { if (!c) throw new ValidationError(m); };
const SECTIONS = ['CP', 'CARS', 'BB', 'PS'];
// the question last on screen, so a resumed set reopens there
const curKey = id => `exam_cur_${+id}`;
const dropCur = (db, id) => db.prepare('DELETE FROM app_meta WHERE key=?').run(curKey(id));
const TIME_UP = 'Time is up. The set was scored with what was saved before the limit.';

/** Highlight ranges in passage offsets: clamped to the passage, empty or malformed ones dropped, sorted, overlaps merged. */
function cleanRanges(list, len) {
  const out = [];
  const ranges = list.filter(h => Array.isArray(h) && Number.isFinite(h[0]) && Number.isFinite(h[1]))
    .map(h => [Math.max(0, Math.floor(h[0])), Math.min(len, Math.floor(h[1]))]).filter(h => h[1] > h[0]).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  for (const r of ranges) { const last = out.at(-1); if (last && r[0] <= last[1]) last[1] = Math.max(last[1], r[1]); else out.push(r); }
  return out.slice(0, 200);
}

export const EMPTY_HELP = 'No verified questions yet. Generate some in Question Lab → Original practice: pick a concept and press Generate. Each question is written and then solved blind by a second model; only agreeing ones are kept. This needs Claude Code signed in with your Claude account (Settings → AI). Nothing is made up here.';

/** What can be put in a set right now, straight from the table. */
export function availability(db) {
  const rows = db.prepare(`SELECT g.concept_id, c.name, t.section, count(*) n FROM generated_question g JOIN concept c ON c.id=g.concept_id
    JOIN topic t ON t.id=c.topic_id JOIN generated_answer_key k ON k.question_id=g.id WHERE g.status='verified' GROUP BY g.concept_id ORDER BY t.section, c.name`).all();
  const by_section = {};
  for (const r of rows) by_section[r.section] = (by_section[r.section] || 0) + r.n;
  return { total: rows.reduce((a, r) => a + r.n, 0), by_section, concepts: rows, empty: rows.length === 0, help: rows.length ? null : EMPTY_HELP,
    pace: { science_sec_per_q: Math.round(PACE_SEC.science * 10) / 10, cars_sec_per_q: Math.round(PACE_SEC.CARS * 10) / 10 } };
}

export function timeLimitFor(sections) {
  return Math.round(sections.reduce((a, s) => a + paceFor(s), 0));
}

/** Build and store a set. opts: {section?, concept_ids?, count, timed, rng?}. Unseen questions are preferred, then the least recently answered. */
export function buildSet(db, { section, concept_ids, count = 10, timed = true, title } = {}, { rng = Math.random } = {}) {
  need(section == null || section === '' || SECTIONS.includes(section), 'section must be CP, CARS, BB or PS');
  const ids = Array.isArray(concept_ids) ? concept_ids.filter(Boolean) : [];
  count = Math.floor(+count); need(count >= 1 && count <= 100, 'choose 1 to 100 questions');
  const where = ["g.status='verified'"], args = [];
  if (section) { where.push('t.section=?'); args.push(section); }
  if (ids.length) { where.push(`g.concept_id IN (${ids.map(() => '?').join(',')})`); args.push(...ids); }
  const pool = db.prepare(`SELECT g.id, t.section, g.concept_id,
      (SELECT count(*) FROM question_record q JOIN question_attempt a ON a.question_id=q.id WHERE q.source='generated' AND q.external_id=g.uid) seen
    FROM generated_question g JOIN concept c ON c.id=g.concept_id JOIN topic t ON t.id=c.topic_id JOIN generated_answer_key k ON k.question_id=g.id
    WHERE ${where.join(' AND ')}`).all(...args);
  need(pool.length > 0, 'There are no verified questions for that choice. ' + EMPTY_HELP);
  // unseen first, shuffled within each tier
  const shuffled = a => a.map(x => [rng(), x]).sort((p, q) => p[0] - q[0]).map(x => x[1]);
  const picked = [...shuffled(pool.filter(p => !p.seen)), ...shuffled(pool.filter(p => p.seen))].slice(0, count);
  const order = shuffled(picked);
  const limit = timed ? timeLimitFor(order.map(o => o.section)) : null;
  return tx(db, () => {
    const id = Number(db.prepare('INSERT INTO exam_set(title,section,concept_ids,timed,time_limit_sec,question_total) VALUES (?,?,?,?,?,?)')
      .run(title || defaultTitle(section, ids, order.length), section || null, JSON.stringify(ids), timed ? 1 : 0, limit, order.length).lastInsertRowid);
    const ins = db.prepare('INSERT INTO exam_set_item(set_id,idx,generated_id,concept_id,section) VALUES (?,?,?,?,?)');
    order.forEach((o, i) => ins.run(id, i, o.id, o.concept_id, o.section));
    return { ...getSet(db, id), short_by: Math.max(0, count - order.length) };
  });
}
const defaultTitle = (section, ids, n) => `${section || 'Mixed'} set${ids.length ? ` · ${ids.length} concept${ids.length > 1 ? 's' : ''}` : ''} · ${n} Q`;

/** Student view. The key, explanation and distractor notes appear only after finishing. */
export function getSet(db, id) {
  const s = db.prepare('SELECT * FROM exam_set WHERE id=?').get(id);
  if (!s) return null;
  const finished = s.status === 'finished';
  const items = db.prepare(`SELECT i.*, g.passage, g.stem, g.choices, c.name concept_name, k.answer, k.explanation, k.distractor_notes
    FROM exam_set_item i JOIN generated_question g ON g.id=i.generated_id JOIN concept c ON c.id=i.concept_id
    JOIN generated_answer_key k ON k.question_id=g.id WHERE i.set_id=? ORDER BY i.idx`).all(id).map(r => {
    const base = { idx: r.idx, generated_id: r.generated_id, concept_id: r.concept_id, concept_name: r.concept_name, section: r.section,
      passage: r.passage, stem: r.stem, choices: JSON.parse(r.choices), choice: r.choice, confidence: r.confidence, flagged: !!r.flagged,
      struck: JSON.parse(r.struck || '[]'), highlights: JSON.parse(r.highlights || '[]'), seconds: r.seconds };
    if (!finished) return base;
    return { ...base, correct_answer: r.answer, correct: r.choice != null && r.choice === r.answer, explanation: r.explanation,
      distractor_notes: JSON.parse(r.distractor_notes || '{}'), missed_id: r.missed_id };
  });
  const cur = finished ? undefined : getMeta(db, curKey(id));
  return { ...s, ...(cur === undefined ? {} : { current_idx: +cur }), timed: !!s.timed, concept_ids: JSON.parse(s.concept_ids || '[]'), items, ...(finished ? { summary: summarize(s, items) } : {}) };
}

function summarize(s, items) {
  const answered = items.filter(i => i.choice != null), correct = items.filter(i => i.correct).length;
  const secs = items.reduce((a, i) => a + (i.seconds || 0), 0);
  return { total: items.length, answered: answered.length, unanswered: items.length - answered.length, correct,
    score: items.length ? correct / items.length : null, flagged: items.filter(i => i.flagged).length,
    total_seconds: secs, avg_seconds: answered.length ? Math.round(answered.reduce((a, i) => a + (i.seconds || 0), 0) / answered.length) : null,
    expected_seconds: timeLimitFor(items.map(i => i.section)), missed: items.filter(i => i.choice != null && !i.correct).length };
}

export function listSets(db) {
  return db.prepare('SELECT id,title,section,timed,time_limit_sec,question_total,status,created_at,finished_at,score_correct,elapsed_sec FROM exam_set ORDER BY id DESC LIMIT 50').all()
    .map(r => ({ ...r, timed: !!r.timed }));
}

/** Autosave while the exam runs. Never reveals anything. Once the time limit is used up an answer change scores the set instead. */
export function saveItem(db, setId, idx, b = {}) {
  const s = db.prepare('SELECT status, timed, time_limit_sec FROM exam_set WHERE id=?').get(setId);
  need(s, 'set not found'); need(s.status === 'in_progress', 'this set is finished');
  const it = db.prepare('SELECT i.*, g.choices FROM exam_set_item i JOIN generated_question g ON g.id=i.generated_id WHERE set_id=? AND idx=?').get(setId, idx);
  need(it, 'question not found');
  const keys = Object.keys(JSON.parse(it.choices));
  const choice = 'choice' in b ? (b.choice === null || b.choice === '' ? null : String(b.choice)) : it.choice;
  if (choice != null) need(keys.includes(choice), 'unknown choice');
  const confidence = 'confidence' in b ? (b.confidence == null ? null : +b.confidence) : it.confidence;
  if (confidence != null) need([1, 2, 3, 4].includes(confidence), 'confidence must be 1-4');
  const struck = 'struck' in b ? [...new Set((b.struck || []).map(String))].filter(k => keys.includes(k)) : JSON.parse(it.struck || '[]');
  let highlights = 'highlights' in b ? b.highlights : JSON.parse(it.highlights || '[]');
  const plen = (db.prepare('SELECT passage FROM generated_question WHERE id=?').get(it.generated_id).passage || '').length;
  need(Array.isArray(highlights), 'highlights must be a list');
  highlights = cleanRanges(highlights, plen);
  const flagged = 'flagged' in b ? (b.flagged ? 1 : 0) : it.flagged;
  // time spent only grows: a late or out-of-order save must not give time back
  let seconds = 'seconds' in b ? Math.max(it.seconds, Math.min(36000, Math.round(+b.seconds) || 0)) : it.seconds;
  if (s.timed) {
    const spent = db.prepare('SELECT coalesce(sum(seconds),0) n FROM exam_set_item WHERE set_id=?').get(setId).n;
    if (spent >= s.time_limit_sec) {
      const changed = choice !== it.choice || confidence !== it.confidence || flagged !== it.flagged
        || JSON.stringify(struck) !== (it.struck || '[]') || JSON.stringify(highlights) !== (it.highlights || '[]');
      if (!changed) { if (b.viewing) setMeta(db, curKey(setId), idx); return { ok: true }; }
      finishSet(db, setId);
      return { ok: false, time_up: true, error: TIME_UP };
    }
    seconds = Math.min(seconds, it.seconds + s.time_limit_sec - spent);
  }
  const answeredAt = choice != null ? (choice !== it.choice || !it.answered_at ? new Date().toISOString() : it.answered_at) : null;
  db.prepare('UPDATE exam_set_item SET choice=?,confidence=?,flagged=?,struck=?,highlights=?,seconds=?,answered_at=? WHERE set_id=? AND idx=?')
    .run(choice, confidence, flagged, JSON.stringify(struck), JSON.stringify(highlights), seconds, answeredAt, setId, idx);
  if (b.viewing) setMeta(db, curKey(setId), idx);
  return { ok: true };
}

/** Grade, record attempts for every answered question (misses and guessed-correct go to Missed Questions), freeze the set. */
export function finishSet(db, setId, { elapsed_sec } = {}) {
  return tx(db, () => {
    const s = db.prepare('SELECT * FROM exam_set WHERE id=?').get(setId);
    need(s, 'set not found'); need(s.status === 'in_progress', 'this set is already finished');
    const rows = db.prepare(`SELECT i.*, k.answer, g.uid generated_uid FROM exam_set_item i JOIN generated_answer_key k ON k.question_id=i.generated_id JOIN generated_question g ON g.id=i.generated_id WHERE i.set_id=? ORDER BY i.idx`).all(setId);
    let correct = 0;
    for (const r of rows) {
      const ok = r.choice != null && r.choice === r.answer; if (ok) correct++;
      if (r.choice == null) continue; // unanswered questions count as wrong in the score but are not logged as attempts
      const rec = recordAttempt(db, { source: 'generated', external_id: r.generated_uid, concept_id: r.concept_id, correct: ok, confidence: r.confidence ?? undefined,
        seconds: r.seconds > 0 && r.seconds <= 3600 ? r.seconds : undefined, my_answer: r.choice, correct_answer: r.answer, attempted_at: r.answered_at || undefined });
      db.prepare('UPDATE exam_set_item SET attempt_id=?, missed_id=? WHERE id=?').run(rec.attempt_id, rec.missed_id, r.id);
    }
    const spent = rows.reduce((a, r) => a + (r.seconds || 0), 0);
    const took = Number.isFinite(+elapsed_sec) && +elapsed_sec > 0 ? Math.round(+elapsed_sec) : spent;
    db.prepare("UPDATE exam_set SET status='finished', finished_at=?, score_correct=?, elapsed_sec=? WHERE id=?")
      .run(new Date().toISOString(), correct, s.timed ? Math.min(took, s.time_limit_sec) : took, setId);
    dropCur(db, setId);
    return getSet(db, setId);
  });
}

export function abandonSet(db, setId) {
  const s = db.prepare('SELECT status FROM exam_set WHERE id=?').get(setId);
  need(s, 'set not found'); need(s.status === 'in_progress', 'finished sets are kept as a record');
  dropCur(db, setId); // the next set may reuse this id
  return { deleted: db.prepare('DELETE FROM exam_set WHERE id=?').run(setId).changes };
}
