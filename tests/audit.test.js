// Audit fixes: exams, attempts, dates, XP, reflections. All records are invented.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { openDb, migrate, MIGRATIONS } from '../server/db.js';
import { seedCurriculum } from '../server/engine/curriculum.js';
import * as S from '../server/engine/services.js';
import { addPlanItem, movePlanItemToDay, planToday, removePlanItem } from '../server/engine/plan.js';
import { validateOps } from '../server/engine/planPrompt.js';
import { TOOLS, vet } from '../server/engine/tutor-tools.js';
import { generateMission } from '../server/engine/missions.js';
import { buildSession } from '../server/engine/session.js';
import { getReflection, saveReflection } from '../server/engine/reflections.js';
import { exportSnapshot, mergeSnapshot } from '../server/engine/sync.js';

const fresh = () => { const db = openDb(':memory:'); seedCurriculum(db); return db; };
const day = n => S.today(new Date(Date.now() + n * 864e5));
const count = (db, sql, ...a) => db.prepare(`SELECT count(*) n FROM ${sql}`).get(...a).n;
const xp = (db, kind) => db.prepare('SELECT coalesce(sum(points),0) p FROM xp_event WHERE kind=?').get(kind).p;
const miss = (db, extra = {}) => S.recordAttempt(db, { source: 'uworld', external_id: 'q1', concept_id: 'enzyme-inhibition', correct: false, confidence: 3, my_answer: 'B', ...extra });

test('exams: real past date, no exact duplicate, edit and delete, XP once per sitting', () => {
  const db = fresh();
  assert.throws(() => S.saveExam(db, { taken_on: day(1), provider: 'AAMC' }), /future/);
  assert.throws(() => S.saveExam(db, { taken_on: '2026-02-30', provider: 'AAMC' }), /real date/);
  const a = S.saveExam(db, { taken_on: day(-3), provider: 'AAMC', total: 508 });
  assert.throws(() => S.saveExam(db, { taken_on: day(-3), provider: 'aamc ', total: 508 }), /already logged/);
  const b = S.saveExam(db, { taken_on: day(-3), provider: 'AAMC', total: 509 });
  assert.equal(xp(db, 'full_length'), 60, 'a second entry for the same sitting earns nothing');
  S.saveExam(db, { taken_on: day(-9), provider: 'Kaplan', total: 500 });
  assert.equal(xp(db, 'full_length'), 60, 'daily cap');
  assert.throws(() => S.updateExam(db, b, { total: 508 }), /already logged/);
  assert.throws(() => S.updateExam(db, b, { taken_on: day(2) }), /future/);
  assert.equal(S.updateExam(db, b, { cp: 128, cars: 128, bb: 128, ps: 128 }).total, 512, 'sections replace the old total');
  assert.equal(S.updateExam(db, 999, {}), null);
  S.deleteExam(db, b);
  assert.equal(xp(db, 'full_length'), 60, 'the other entry for that sitting keeps the XP');
  S.deleteExam(db, a);
  assert.equal(xp(db, 'full_length'), 0);
  assert.equal(count(db, "sync_tombstone WHERE kind='exam'"), 2);
  assert.equal(S.deleteExam(db, a), null);
});

test('daily XP cap counts the local day, the same clock as today()', () => {
  const db = fresh();
  const local = new Date(); local.setHours(0, 30, 0, 0); // just after local midnight, stored in UTC
  db.prepare("INSERT INTO xp_event(occurred_at,kind,points,ref) VALUES (?, 'mission_task', 40, 'x')").run(local.toISOString().slice(0, 19).replace('T', ' '));
  assert.equal(S.awardXp(db, 'mission_task', 5, 'y'), 0);
  db.prepare("UPDATE xp_event SET occurred_at=? WHERE ref='x'").run(new Date(local - 3600e3).toISOString().slice(0, 19).replace('T', ' '));
  assert.equal(S.awardXp(db, 'mission_task', 5, 'z'), 5, 'yesterday evening does not count toward today');
});

test('attempts: no future time or impossible seconds; a repeated post returns the first attempt', () => {
  const db = fresh();
  assert.throws(() => miss(db, { attempted_at: new Date(Date.now() + 20 * 60000).toISOString() }), /future/);
  assert.throws(() => miss(db, { attempted_at: day(2) }), /future/);
  for (const seconds of [-1, 3601, 'abc']) assert.throws(() => miss(db, { seconds }), /seconds/);
  const a = miss(db, { seconds: 3600, attempted_at: new Date(Date.now() + 5 * 60000).toISOString() });
  const b = miss(db);
  assert.deepEqual([b.attempt_id, b.missed_id, b.duplicate], [a.attempt_id, a.missed_id, true]);
  assert.equal(count(db, 'question_attempt'), 1);
  assert.notEqual(miss(db, { correct: true, my_answer: 'A' }).attempt_id, a.attempt_id, 'a different result is a retake');
  assert.notEqual(miss(db, { attempted_at: day(-4) }).attempt_id, a.attempt_id, 'another day is a retake');
  assert.throws(() => db.prepare('INSERT INTO question_attempt(question_id,correct,idem_key) SELECT question_id,0,idem_key FROM question_attempt WHERE id=?').run(a.attempt_id), /UNIQUE/);
});

test('migration removes exact repeats, keeps the earliest and anything written on', () => {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON; CREATE TABLE schema_version (version INTEGER NOT NULL)');
  for (let v = 0; v < 21; v++) { db.exec(MIGRATIONS[v]); db.prepare('INSERT INTO schema_version VALUES (?)').run(v + 1); }
  db.exec("INSERT INTO question_record(id,source,external_id) VALUES (1,'uworld','q1')");
  const add = (id, at, note) => { db.prepare("INSERT INTO question_attempt(id,question_id,attempted_at,correct,my_answer) VALUES (?,1,?,0,'B')").run(id, at); db.prepare('INSERT INTO missed_review(attempt_id,why_wrong) VALUES (?,?)').run(id, note); };
  add(1, '2026-12-01T10:00:00Z', null); add(2, '2026-12-01T10:00:05Z', null); add(3, '2026-12-01T11:00:00Z', 'mixed up Km'); add(4, '2026-12-03T10:00:00Z', null);
  migrate(db);
  assert.deepEqual(db.prepare('SELECT id FROM question_attempt ORDER BY id').all().map(r => r.id), [1, 3, 4]);
  assert.equal(count(db, 'missed_review'), 3);
  assert.equal(count(db, "sync_tombstone WHERE kind='attempt'"), 1);
  assert.equal(db.prepare("SELECT value FROM app_meta WHERE key='rebuild_concepts'").get().value, '1');
});

test('editing an attempt updates review state and XP; deleting removes what hangs off it', () => {
  const db = fresh();
  const m = miss(db, { attempted_at: new Date(Date.now() - 3 * 864e5).toISOString() });
  S.reviewMissed(db, m.missed_id, { why_wrong: 'x', corrected_understanding: 'y', categories: ['content_gap'] });
  const win = miss(db, { correct: true, confidence: 4, my_answer: 'A' });
  const status = () => db.prepare('SELECT status FROM missed_review WHERE id=?').get(m.missed_id).status;
  assert.equal(status(), 'resolved');
  assert.equal(xp(db, 'correct_confident'), 4);
  S.updateAttempt(db, win.attempt_id, { correct: false });
  assert.equal(status(), 'reviewed', 'the proof is gone');
  assert.deepEqual([xp(db, 'correct_confident'), xp(db, 'miss_resolved')], [0, 0]);
  assert.equal(db.prepare('SELECT correct FROM question_attempt WHERE id=?').get(win.attempt_id).correct, 0);
  assert.throws(() => S.updateAttempt(db, win.attempt_id, { seconds: 4000 }), /seconds/);
  assert.throws(() => S.updateAttempt(db, win.attempt_id, { confidence: 9 }), /confidence/);
  S.updateAttempt(db, win.attempt_id, { correct: true });
  assert.equal(status(), 'resolved');
  S.deleteAttempt(db, win.attempt_id);
  assert.equal(status(), 'reviewed');
  S.deleteAttempt(db, m.attempt_id);
  assert.deepEqual([count(db, 'question_attempt'), count(db, 'missed_review'), count(db, 'error_classification'), count(db, 'concept_state'), count(db, 'xp_event')], [0, 0, 0, 0, 0]);
  assert.equal(S.deleteAttempt(db, m.attempt_id), null);
});

test('sync carries attempt edits, deletes of attempts and exams, and reflections', () => {
  const a = fresh(), b = fresh();
  const at = miss(a), exam = S.saveExam(a, { taken_on: day(-1), provider: 'AAMC', total: 510 });
  saveReflection(a, { body: 'rushed the last passage' });
  const snap = db => ({ ...exportSnapshot(db), device: db === a ? 'aaaa' : 'bbbb' });
  const old = snap(a);
  mergeSnapshot(b, old);
  assert.equal(getReflection(b).body, 'rushed the last passage');
  S.updateAttempt(a, at.attempt_id, { seconds: 90 });
  mergeSnapshot(b, snap(a));
  assert.equal(b.prepare('SELECT seconds FROM question_attempt').get().seconds, 90);
  S.deleteAttempt(a, at.attempt_id); S.deleteExam(a, exam);
  mergeSnapshot(b, snap(a));
  assert.deepEqual([count(b, 'question_attempt'), count(b, 'missed_review'), count(b, 'exam')], [0, 0, 0]);
  mergeSnapshot(a, { ...old, device: 'cccc' }); // a stale file cannot bring them back
  assert.deepEqual([count(a, 'question_attempt'), count(a, 'exam')], [0, 0]);
});

test('plan dates must be real; moving stays on or before the exam', () => {
  const db = fresh();
  assert.throws(() => addPlanItem(db, { date: '2027-02-30', label: 'x' }), /real date/);
  S.updateProfile(db, { exam_date: day(30) });
  const it = addPlanItem(db, { date: day(0), label: 'Read' });
  assert.throws(() => movePlanItemToDay(db, it.id, '2027-13-01'), /real date/);
  assert.throws(() => movePlanItemToDay(db, it.id, day(31)), /after your exam/);
  assert.equal(movePlanItemToDay(db, it.id, day(30)).date, day(30));
  removePlanItem(db, it.id);
  assert.equal(movePlanItemToDay(db, it.id, day(1)), null);

  const other = addPlanItem(db, { date: day(0), label: 'Cards' });
  const r = validateOps(db, [{ op: 'add', date: day(31), label: 'late' }, { op: 'move', id: other.id, date: '2027-02-30' }, { op: 'move', id: other.id, date: day(40) }, { op: 'add', date: day(2), label: 'fine' }], day(0));
  assert.deepEqual(r.rejected.map(x => x.reason), ['after your exam date', 'bad or past date', 'after your exam date']);
  assert.equal(r.ops.length, 1);
  const bad = (tool, args, re) => assert.throws(() => vet({ tool, args }, { db }), re);
  bad('add_plan_item', { date: '2027-02-30', label: 'x' }, /real calendar date/);
  bad('add_plan_item', { date: day(31), label: 'x' }, /after your exam/);
  bad('move_plan_items', { moves: [{ id: other.id, date: day(31) }] }, /after your exam/);
  bad('set_schedule', { start: day(1), end: day(31), tasks: [{ label: 'a' }] }, /after your exam/);
  bad('redo_schedule', { phases: [{ start: day(1), end: day(31), tasks: [{ label: 'a' }] }] }, /after your exam/);
  assert.throws(() => TOOLS.reorder_anki_chapters && (addPlanItem(db, { date: day(1), label: 'Anki: Bio Ch1' }), TOOLS.reorder_anki_chapters.run({ db }, { order: 'chapter', start_date: day(40) })), /after your exam/);
});

test('a plan counts as imported only when it has plan days, not items typed on a day', () => {
  const db = fresh();
  addPlanItem(db, { date: day(0), label: 'typed' });
  assert.equal(planToday(db, '/nonexistent').imported, false);
  db.prepare("UPDATE plan_day SET type='STUDY'").run();
  assert.equal(planToday(db, '/nonexistent').imported, true);
});

test('regenerate refreshes the reason on a task the student edited, and nothing else', () => {
  const db = fresh();
  const task = () => db.prepare("SELECT * FROM mission_task WHERE kind='diagnostic'").get();
  generateMission(db);
  db.prepare("UPDATE mission_task SET title='My baseline', updated_at=? WHERE kind='diagnostic'").run(new Date().toISOString());
  const before = task();
  miss(db);
  generateMission(db, new Date(), { force: true });
  assert.match(task().reason, /Only 1 attempts logged/);
  assert.deepEqual([task().title, task().updated_at, task().minutes], ['My baseline', before.updated_at, before.minutes]);
});

test('plan check pluralizes and states the same total as the list', () => {
  const db = fresh();
  S.updateProfile(db, { daily_hours: 0 });
  addPlanItem(db, { date: day(0), label: 'One thing', cat: 'other' });
  const s = buildSession(db, '/nonexistent');
  assert.equal(s.total_minutes, 45);
  assert.match(s.steps[0].script, /You have 1 thing to do, about 0\.8 hours\./);
  addPlanItem(db, { date: day(0), label: 'Read', cat: 'read' }); // 30 + 45 + break 10 + 15
  const t = buildSession(db, '/nonexistent');
  assert.match(t.steps[0].script, new RegExp(`2 things to do, about ${Math.round(t.total_minutes / 6) / 10} hours`));
});

test('reflections: saved per day, past ones listed, future refused', () => {
  const db = fresh();
  saveReflection(db, { date: day(-2), body: 'two days ago' });
  saveReflection(db, { date: day(-1), body: '   ' });
  saveReflection(db, { body: 'today' });
  const r = saveReflection(db, { body: 'today, revised' });
  assert.equal(r.body, 'today, revised');
  assert.deepEqual(r.history.map(x => x.body), ['two days ago']);
  assert.throws(() => saveReflection(db, { date: day(1), body: 'x' }), /future/);
  assert.throws(() => getReflection(db, 'yesterday'), /YYYY/);
});
