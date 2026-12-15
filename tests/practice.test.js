import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, MIGRATIONS } from '../server/db.js';
import { seedCurriculum } from '../server/engine/curriculum.js';
import * as S from '../server/engine/services.js';
import * as PX from '../server/engine/practiceExam.js';

const fresh = () => { const db = openDb(':memory:'); seedCurriculum(db); return db; };
// test fixtures only: rows written straight into the tables the generator would fill
function addQ(db, concept_id, { status = 'verified', answer = 'A', passage = null, key = true } = {}) {
  const id = Number(db.prepare('INSERT INTO generated_question(concept_id,mode,difficulty,passage,stem,choices,status) VALUES (?,?,?,?,?,?,?)')
    .run(concept_id, passage ? 'passage' : 'discrete', 3, passage, 'Stem ' + Math.random(), JSON.stringify({ A: 'a', B: 'b', C: 'c', D: 'd' }), status).lastInsertRowid);
  if (key) db.prepare('INSERT INTO generated_answer_key(question_id,answer,explanation,distractor_notes) VALUES (?,?,?,?)').run(id, answer, 'because', JSON.stringify({ B: 'lure' }));
  return id;
}
const sectionOf = (db, c) => db.prepare('SELECT t.section s FROM concept c JOIN topic t ON t.id=c.topic_id WHERE c.id=?').get(c).s;

test('migration 8 adds exam_set tables', () => {
  const db = fresh();
  assert.ok(MIGRATIONS.length >= 8);
  assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE name='exam_set_item'").get());
});

test('empty state: no verified questions means availability.empty and a clear error, never invented questions', () => {
  const db = fresh();
  addQ(db, 'enzyme-inhibition', { status: 'rejected' });
  addQ(db, 'enzyme-inhibition', { status: 'pending' });
  const a = PX.availability(db);
  assert.equal(a.empty, true); assert.equal(a.total, 0); assert.match(a.help, /Claude/);
  assert.throws(() => PX.buildSet(db, { count: 5 }), /no verified questions/);
  assert.equal(PX.listSets(db).length, 0);
});

test('only verified questions with a key are offered; section and concept filters; pace scales', () => {
  const db = fresh();
  const bb = sectionOf(db, 'enzyme-inhibition');
  for (let i = 0; i < 3; i++) addQ(db, 'enzyme-inhibition');
  addQ(db, 'enzyme-inhibition', { status: 'rejected' });
  addQ(db, 'enzyme-inhibition', { key: false });
  const a = PX.availability(db);
  assert.equal(a.total, 3); assert.equal(a.by_section[bb], 3);
  const set = PX.buildSet(db, { section: bb, count: 10, timed: true });
  assert.equal(set.items.length, 3); assert.equal(set.short_by, 7);
  assert.equal(set.time_limit_sec, Math.round(3 * 95 * 60 / 59));
  assert.ok(!('answer' in set.items[0]) && !('explanation' in set.items[0]), 'key must not leak before finish');
  assert.throws(() => PX.buildSet(db, { section: 'CARS', count: 3 }), /no verified/);
  assert.equal(PX.buildSet(db, { count: 2, timed: false }).time_limit_sec, null);
  assert.throws(() => PX.buildSet(db, { count: 0 }), /1 to 100/);
});

test('CARS pace is 90 min / 53 questions', () => {
  assert.equal(PX.timeLimitFor(Array(53).fill('CARS')), 90 * 60);
  assert.equal(PX.timeLimitFor(Array(59).fill('CP')), 95 * 60);
});

test('autosave validates, then finish records attempts through recordAttempt; misses and guesses reach Missed Questions', () => {
  const db = fresh();
  const q = [addQ(db, 'enzyme-inhibition', { answer: 'A', passage: 'Alpha beta gamma delta' }), addQ(db, 'enzyme-inhibition', { answer: 'B' }),
    addQ(db, 'enzyme-inhibition', { answer: 'C' }), addQ(db, 'enzyme-inhibition', { answer: 'D' })];
  const set = PX.buildSet(db, { count: 4, timed: false }, { rng: () => 0.5 });
  const byGen = Object.fromEntries(set.items.map(i => [i.generated_id, i.idx]));
  const ans = { [q[0]]: ['A', 4, 40], [q[1]]: ['C', 4, 70], [q[2]]: ['C', 1, 20] }; // q0 right, q1 confident miss, q2 right but guessed, q3 unanswered
  assert.throws(() => PX.saveItem(db, set.id, 0, { choice: 'Z' }), /unknown choice/);
  assert.throws(() => PX.saveItem(db, set.id, 0, { confidence: 9 }), /1-4/);
  for (const [gid, [choice, confidence, seconds]] of Object.entries(ans)) PX.saveItem(db, set.id, byGen[gid], { choice, confidence, seconds });
  PX.saveItem(db, set.id, byGen[q[0]], { flagged: true, struck: ['B', 'D', 'X'], highlights: [[0, 5], [3, 999], [-1, 2]] });
  const mid = PX.getSet(db, set.id);
  assert.deepEqual(mid.items[byGen[q[0]]].struck, ['B', 'D']); assert.deepEqual(mid.items[byGen[q[0]]].highlights, [[0, 5]]);
  assert.equal(db.prepare('SELECT count(*) n FROM question_attempt').get().n, 0, 'nothing recorded until finish');
  const done = PX.finishSet(db, set.id, { elapsed_sec: 200 });
  assert.equal(done.status, 'finished'); assert.equal(done.summary.correct, 2); assert.equal(done.summary.unanswered, 1);
  assert.equal(done.summary.missed, 1); assert.equal(done.summary.flagged, 1); assert.equal(done.score_correct, 2); assert.equal(done.elapsed_sec, 200);
  assert.equal(done.items[byGen[q[1]]].correct_answer, 'B'); assert.equal(done.items[byGen[q[1]]].explanation, 'because');
  assert.equal(db.prepare('SELECT count(*) n FROM question_attempt').get().n, 3, 'unanswered is not logged as an attempt');
  const missed = S.listMissed(db);
  assert.equal(missed.length, 3); // every attempt enters review
  assert.equal(missed.filter(m => m.kind === "correct").length, 1);
  assert.ok(missed.some(m => m.correct === 0 && m.my_answer === 'C' && m.source === 'generated'));
  assert.ok(missed.some(m => m.correct === 1 && m.confidence === 1));
  assert.ok(done.items[byGen[q[1]]].missed_id);
  assert.throws(() => PX.finishSet(db, set.id), /already finished/);
  assert.throws(() => PX.saveItem(db, set.id, 0, { choice: 'A' }), /finished/);
  assert.throws(() => PX.abandonSet(db, set.id), /record/);
  // seen questions are de-prioritised in the next set
  addQ(db, 'enzyme-inhibition');
  const next = PX.buildSet(db, { count: 1, timed: false });
  assert.ok(!q.slice(0, 3).includes(next.items[0].generated_id));
});

test('abandon removes an in-progress set and its items', () => {
  const db = fresh(); addQ(db, 'enzyme-inhibition');
  const set = PX.buildSet(db, { count: 1 });
  assert.equal(PX.abandonSet(db, set.id).deleted, 1);
  assert.equal(db.prepare('SELECT count(*) n FROM exam_set_item').get().n, 0);
  assert.equal(PX.getSet(db, set.id), null);
});
