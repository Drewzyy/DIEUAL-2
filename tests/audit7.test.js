// Audit 7: dropped-item actuals, stale restore marks, graph-reading notes, exam day, and a two-week missed-review run. All records are invented.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb, getMeta } from '../server/db.js';
import { seedCurriculum } from '../server/engine/curriculum.js';
import * as S from '../server/engine/services.js';
import { addPlanItem, removePlanItem, setPlanActual, loadPlan, planToday, EXAM_DAY_TEXT } from '../server/engine/plan.js';
import { classifyNote } from '../server/engine/errorTypes.js';
import { generateMission, retestCandidates } from '../server/engine/missions.js';
import { startReview, finishReview } from '../server/engine/review.js';
import { buildContext } from '../server/engine/tutor.js';
import { createApp } from '../server/app.js';

const dev = () => { const db = openDb(':memory:'); seedCurriculum(db); return db; };
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ascend-a7-'));
const shift = n => { const d = new Date(`${S.today()}T12:00:00`); d.setDate(d.getDate() + n); return S.today(d); };

test('recording an amount on a deleted item is refused and changes nothing', () => {
  const db = dev(), date = S.today();
  const it = addPlanItem(db, { date, label: 'UWorld: 40 questions' });
  removePlanItem(db, it.id);
  assert.throws(() => setPlanActual(db, it.id, 40), e => e.status === 409);
  assert.equal(db.prepare('SELECT actual FROM plan_item WHERE id=?').get(it.id).actual, null);
});

test('a plan re-import clears the marks left by undone deletes', () => {
  const db = dev(), date = S.today();
  const it = addPlanItem(db, { date, label: 'Read' });
  removePlanItem(db, it.id);
  addPlanItem(db, { date, label: 'Read', from: it.id });
  assert.ok(getMeta(db, `restored:${it.uid}`));
  loadPlan(db, { days: [{ date, dow: 'Mon', type: 'Study', phase: 'p', note: '', items: [{ label: 'Read', cat: 'read' }] }] });
  assert.equal(db.prepare("SELECT count(*) n FROM app_meta WHERE key LIKE 'restored:%'").get().n, 0);
});

test('not being able to read a graph, figure, table or axis is a passage comprehension miss', () => {
  for (const note of ["I couldn't read the graph", "couldn't interpret the figure", 'I could not understand the table', "I can't read the axis",
    'i didnt know how to read the graph', 'I had trouble interpreting the figure', 'I struggled with the table', 'I misread the x axis', "couldn't make sense of the diagram"])
    assert.equal(classifyNote(note), 'passage_comprehension', note);
  assert.equal(classifyNote("i didn't know how to calculate it"), 'equation_math');
});

test('the coach never points at a first task on exam day or on an empty list', () => {
  const db = dev(), vault = tmp(), date = S.today();
  db.prepare('INSERT INTO plan_day(date) VALUES (?)').run(date);
  assert.doesNotMatch(planToday(db, vault).mood.text, /first task/);
  S.updateProfile(db, { exam_date: date });
  assert.equal(planToday(db, vault).mood.text, EXAM_DAY_TEXT);
  addPlanItem(db, { date, label: 'typed by hand' });
  assert.equal(planToday(db, vault).mood.text, EXAM_DAY_TEXT);
  S.updateProfile(db, { exam_date: shift(3) });
  assert.match(planToday(db, vault).mood.text, /first task/);
});

test('the dashboard never reports negative days to the exam, and the tutor is told it passed', async () => {
  const dir = tmp(), app = createApp({ dataDir: path.join(dir, 'data'), vaultDir: path.join(dir, 'vault') });
  const server = app.server, db = app.db, vault = path.join(dir, 'vault');
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const dash = async exam => { db.prepare('UPDATE user_profile SET exam_date=? WHERE id=1').run(exam);
    const d = await (await fetch(`http://127.0.0.1:${server.address().port}/api/dashboard`, { headers: { 'x-ascend-token': app.token } })).json(); return [d.days_to_exam, d.exam_passed]; };
  try {
    assert.deepEqual(await dash(shift(-5)), [0, true]);
    assert.match(buildContext(db, vault, 'hi').contextText, /\(already passed\)/);
    assert.deepEqual(await dash(shift(0)), [0, false]);
    assert.deepEqual(await dash(shift(4)), [4, false]);
    assert.deepEqual(await dash(null), [null, false]);
  } finally { server.close(); }
});

const day = i => S.today(new Date(2026, 10, 2 + i, 12));
const at = (i, h = 10) => new Date(2026, 10, 2 + i, h);

test('two weeks of misses and reviews give sensible queue counts and due dates', () => {
  const db = dev(), A = 'enzyme-inhibition', B = 'digestive-system';
  S.updateProfile(db, { exam_date: '2026-11-25', daily_hours: 6 });
  const log = (i, concept_id, correct, confidence, h = 10) => S.recordAttempt(db, { source: 'uworld', concept_id, correct, confidence, attempted_at: at(i, h).toISOString() }, { now: at(i, 20) });
  const diag = m => S.reviewMissed(db, m.missed_id, { why_wrong: 'mixed up', corrected_understanding: 'fixed', categories: ['content_gap'] });
  const state = (id, i) => S.conceptMastery(db, at(i, 20)).find(c => c.id === id);
  const due = (id, i) => S.today(new Date(state(id, i).due));
  // [open misses, concepts due, concepts with a re-test] at the end of the day, with the daily mission agreeing
  const check = (i, open, dueNow, retest = []) => {
    assert.equal(S.dueMisses(db).count, open, `open on ${day(i)}`);
    assert.deepEqual([A, B].filter(id => state(id, i)?.due_now), dueNow, `due on ${day(i)}`);
    assert.deepEqual(retestCandidates(db, at(i, 20)).map(r => r.concept_id).sort(), [...retest].sort(), `re-test on ${day(i)}`);
    const t = generateMission(db, at(i, 20)).tasks.find(x => x.kind === 'missed_review');
    if (t) assert.equal(t.question_count, Math.min(open, 6), `mission count on ${day(i)}`);
  };

  const a0 = log(0, A, false, 3), b0 = log(0, B, false, 2);
  check(0, 2, []);
  assert.equal(due(A, 0), day(1));
  diag(a0);
  check(1, 1, [A, B]);
  log(2, A, true, 4);
  check(2, 1, [B]);
  const aDue = due(A, 2);
  assert.ok(aDue > day(6), `a confident correct answer pushes the date out (${aDue})`);
  const b3 = log(3, B, false, 3);
  log(3, A, false, 3, 11); // wrong again: back within days
  check(3, 3, []);
  assert.ok(due(A, 3) < aDue);
  const before = state(A, 3);
  log(1, A, false, 3, 9); // yesterday's miss typed in late
  assert.equal(state(A, 3).last_review, before.last_review, 'a late entry does not move the last review back');
  const incremental = db.prepare('SELECT * FROM concept_state ORDER BY concept_id').all();
  S.rebuildConceptStates(db);
  assert.deepEqual(db.prepare('SELECT * FROM concept_state ORDER BY concept_id').all(), incremental, 'same state as a replay in time order');
  assert.equal(S.dueMisses(db).count, 4);
  finishReview(db, startReview(db, b0.attempt_id).id, { understood: 'no' });
  check(4, 4, [B, ...(due(A, 4) <= day(4) ? [A] : [])].sort((x, y) => [A, B].indexOf(x) - [A, B].indexOf(y)));
  finishReview(db, startReview(db, b0.attempt_id).id, { understood: 'yes' });
  diag(b3);
  log(5, B, true, 3);
  assert.equal(db.prepare('SELECT status FROM missed_review WHERE id=?').get(b3.missed_id).status, 'resolved');
  assert.equal(S.dueMisses(db).count, 2);
  log(8, A, true, 3, 12); // five or more days after the misses: that is the re-test
  log(9, B, false, 4);
  assert.equal(S.dueMisses(db).count, 3);
  assert.deepEqual(retestCandidates(db, at(15, 20)).map(r => r.concept_id), [], 'B was missed 6 days ago');
  assert.deepEqual(retestCandidates(db, at(16, 20)).map(r => r.concept_id), [B]);
  assert.equal(due(B, 9), day(10));
  assert.equal(state(B, 14).due_now, true, 'an overdue concept stays due');
  assert.equal(state(B, 23).due_now, false, 'nothing is due on exam day');
});
