// Third audit: sync reconciliation, stable device id, tracker dates and CSV, classification sources, double submit.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb } from '../server/db.js';
import { createApp } from '../server/app.js';
import { seedCurriculum } from '../server/engine/curriculum.js';
import * as S from '../server/engine/services.js';
import { writeSyncFile, importSyncFiles, deviceInfo, syncStatus, parseSyncFile, SYNC_DIR } from '../server/engine/sync.js';
import { generateMission, updateTask } from '../server/engine/missions.js';
import { addPlanItem, setItemDone } from '../server/engine/plan.js';
import { saveReflection, getReflection } from '../server/engine/reflections.js';
import { classifyNote, studentNotes } from '../server/engine/errorTypes.js';
import { parseTracker, importTracker, trackerDate } from '../server/engine/trackerImport.js';
import { importAuto, sniff } from '../server/engine/importAuto.js';
import { importAnkiText } from '../server/engine/ankiText.js';

const dev = () => { const db = openDb(':memory:'); seedCurriculum(db); return db; };
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'audit3-'));
const sync = (v, ...dbs) => { for (let i = 0; i < 2; i++) for (const db of dbs) { importSyncFiles(db, v, { force: true }); writeSyncFile(db, v); } };
const tick = () => new Promise(r => setTimeout(r, 5));
const xp = db => S.streakInfo(db).xp;
const one = (db, sql, ...a) => db.prepare(sql).get(...a);
const attempt = (db, ext, over = {}) => S.recordAttempt(db, { source: 'uworld', external_id: ext, concept_id: 'titration', correct: true, confidence: 4, ...over });
const idOf = (db, ext) => one(db, 'SELECT a.id FROM question_attempt a JOIN question_record q ON q.id=a.question_id WHERE q.external_id=?', ext).id;

test('1: XP follows edits and deletes made on either device', async () => {
  const v = tmp(), a = dev(), b = dev();
  const first = attempt(a, '1');
  S.saveSession(a, { started_at: '2026-11-01T10:00:00Z', ended_at: '2026-11-01T11:00:00Z', completed: true });
  sync(v, a, b);
  assert.equal(xp(a), 9); assert.equal(xp(b), 9);
  await tick();
  S.updateAttempt(b, idOf(b, '1'), { confidence: 1 }); // made on a, edited on b
  importSyncFiles(b, v, { force: true });
  assert.equal(xp(b), 5, 'a file written before the edit does not bring the XP back');
  sync(v, a, b);
  assert.equal(xp(a), 5); assert.equal(xp(b), 5);
  await tick();
  S.updateAttempt(b, idOf(b, '1'), { confidence: 4 });
  sync(v, a, b);
  assert.equal(xp(a), 9); assert.equal(xp(b), 9, 'counted once although the ref now comes from b');
  await tick();
  S.updateAttempt(a, first.attempt_id, { confidence: 2 });
  sync(v, a, b);
  assert.equal(xp(a), 5); assert.equal(xp(b), 5);
  attempt(a, '2');
  sync(v, a, b);
  S.deleteAttempt(b, idOf(b, '2'));
  sync(v, a, b);
  assert.equal(xp(a), 5); assert.equal(xp(b), 5);
  const before = b.prepare('SELECT ref FROM xp_event ORDER BY ref').all();
  assert.deepEqual(importSyncFiles(b, v, { force: true }).map(r => r.added + r.updated), [0], 'an unchanged ledger is not a change');
  assert.deepEqual(b.prepare('SELECT ref FROM xp_event ORDER BY ref').all(), before);
});

test('1: unticking a daily task or plan item drops its XP on every device; one task counts once', async () => {
  const v = tmp(), a = dev(), b = dev();
  const taskA = generateMission(a).tasks[0];
  sync(v, a, b);
  updateTask(a, taskA.id, { done: true });
  const taskB = generateMission(b, new Date(), { force: true }).tasks.find(t => t.kind === taskA.kind);
  updateTask(b, taskB.id, { done: true }); // ticked on both before either synced
  sync(v, a, b);
  assert.equal(xp(a), 5); assert.equal(xp(b), 5);
  await tick();
  const onB = one(b, 'SELECT id FROM mission_task WHERE uid=?', one(a, 'SELECT uid FROM mission_task WHERE id=?', taskA.id).uid);
  updateTask(b, onB.id, { done: false });
  assert.equal(xp(b), 0);
  importSyncFiles(b, v, { force: true });
  assert.equal(xp(b), 0);
  sync(v, a, b);
  assert.equal(xp(a), 0); assert.equal(xp(b), 0);
  updateTask(a, taskA.id, { done: true });
  assert.equal(xp(a), 5, 'ticking again earns it again');

  const item = addPlanItem(a, { label: 'Invented reading block', date: S.today() });
  setItemDone(a, item.id, true);
  setItemDone(a, item.id, false);
  assert.equal(xp(a), 5);
});

test('1: moving an exam moves its XP, here and on the other device', async () => {
  const v = tmp(), a = dev(), b = dev();
  const id = S.saveExam(a, { taken_on: '2026-11-01', provider: 'AAMC', total: 505 });
  sync(v, a, b);
  await tick();
  S.updateExam(b, one(b, 'SELECT id FROM exam').id, { taken_on: '2026-11-02', provider: 'Blueprint' });
  sync(v, a, b);
  for (const db of [a, b]) {
    assert.equal(xp(db), 60);
    assert.deepEqual([...new Set(db.prepare('SELECT ref FROM xp_event').all().map(r => r.ref.split('@')[0]))], ['exam:2026-11-02|blueprint']);
  }
  S.deleteExam(a, id);
  sync(v, a, b);
  assert.equal(xp(a), 0); assert.equal(xp(b), 0);
});

test('1: a row id from an older app\'s file is not mistaken for a local one', () => {
  const v = tmp(), a = dev(), b = dev();
  attempt(a, '1');
  writeSyncFile(a, v);
  const f = path.join(v, SYNC_DIR, `${deviceInfo(a).id}.md`), snap = parseSyncFile(fs.readFileSync(f, 'utf8'));
  snap.xp = [{ occurred_at: '2026-11-01 10:00:00', kind: 'correct_confident', points: 4, ref: 'attempt:1' }];
  fs.writeFileSync(f, '```json\n' + JSON.stringify(snap) + '\n```\n');
  attempt(b, '9'); // b's own attempt 1
  importSyncFiles(b, v, { force: true });
  assert.equal(xp(b), 8);
});

test('2: the device id survives a hostname change and past ids are never imported', () => {
  const v = tmp(), a = dev();
  const real = os.hostname, id = deviceInfo(a).id;
  attempt(a, '1'); writeSyncFile(a, v);
  try {
    os.hostname = () => 'renamed-machine';
    assert.equal(deviceInfo(a).id, id);
    writeSyncFile(a, v);
  } finally { os.hostname = real; }
  assert.deepEqual(fs.readdirSync(path.join(v, SYNC_DIR)), [`${id}.md`]);
  a.prepare("UPDATE app_meta SET value='aaaaaaaaaaaa' WHERE key='device_id'").run(); // an id change, however it came about
  writeSyncFile(a, v);
  assert.deepEqual(importSyncFiles(a, v, { force: true }), []);
  assert.equal(xp(a), 4);
  fs.copyFileSync(path.join(v, SYNC_DIR, `${id}.md`), path.join(v, SYNC_DIR, 'conflicted-copy.md'));
  assert.deepEqual(importSyncFiles(a, v, { force: true }), []);
  assert.deepEqual(syncStatus(a, v).others, []);
});

const CSV = [
  'Date,Source,Q #,Topic,Correct,Miss Category,Time',
  '12/1/2025,UW,1,Titration,N,Q comp,1:42',
  '2025-12-02,UW,2,Kinetics,Y,,',
  '"Dec 3, 2025",UW,3,Kinetics,N,Silly,',
  'sometime,UW,4,Kinetics,N,Silly,',
  ',UW,5,Kinetics,Y,,',
  '2/30/2025,UW,6,Kinetics,Y,,',
  '12/25/2025,UW,7,Kinetics,Y,,',
].join('\n');

test('3: text dates are read, unreadable rows are skipped, day-first ambiguity is warned', () => {
  assert.equal(trackerDate('September 9, 2025').date, '2025-09-09');
  assert.equal(trackerDate('Sep 9 2025').date, '2025-09-09');
  for (const bad of ['sometime', '13/13/2025', '25/12/2025', 'Foo 3, 2025', 1e12]) assert.equal(trackerDate(bad).date, null, String(bad));
  const p = parseTracker(Buffer.from(CSV));
  assert.deepEqual(p.rows.map(r => r.date), ['2025-12-01', '2025-12-02', '2025-12-03', '2025-12-25']);
  assert.equal(p.rows[0].seconds, 102);
  assert.equal(p.skipped.length, 3);
  assert.match(p.skipped[0], /date "sometime" not read/);
  assert.match(p.skipped[1], /date "sometime"/, 'a blank date under an unreadable one does not inherit an older date');
  assert.match(p.dateWarnings[0], /day-first/);
  const db = dev(), rep = importTracker(db, Buffer.from(CSV));
  assert.equal(rep.added, 4); assert.equal(rep.date_warnings.length, 1);
  const dayFirst = parseTracker(Buffer.from('Date,Source,Correct\n25/12/2025,UW,Y\n3/4/2025,UW,Y'));
  assert.match(dayFirst.dateWarnings[0], /suggests this sheet is day-first/);
});

test('4: only the student\'s own fields are classified', () => {
  for (const k of ['corrected_understanding', 'path_to_correct', 'takeaway', 'mindset'])
    assert.equal(classifyNote(studentNotes({ [k]: 'I ran out of time and forgot the formula' })), null, k);
  for (const k of ['reasoning', 'why_wrong', 'time_note', 'strategy_note']) assert.equal(classifyNote(studentNotes({ [k]: 'ran out of time' })), 'timing', k);
  const db = dev();
  const miss = S.recordAttempt(db, { source: 'uworld', correct: false });
  const r = S.reviewMissed(db, miss.missed_id, { corrected_understanding: 'Competitive inhibitors raise Km. Remember this formula.' });
  assert.deepEqual(r.categories, []);
});

test('5: a CSV with tracker headers is a tracker import, and no header row becomes a card', () => {
  assert.equal(sniff('tracker.csv', Buffer.from(CSV)).kind, 'tracker');
  assert.equal(sniff('notes.txt', Buffer.from('\uFEFFDATE\tSOURCE\tCORRECT\n12/1/2025\tUW\tY\n')).kind, 'tracker');
  const db = dev(), res = importAuto(db, { name: 'tracker.csv', buf: Buffer.from(CSV) });
  assert.equal(res.kind, 'tracker'); assert.equal(res.report.added, 4);
  assert.equal(one(db, 'SELECT count(*) n FROM flashcard').n, 0);
  assert.equal(importAuto(db, { name: 'tracker.csv', buf: Buffer.from(CSV) }).report.added, 0);
  for (const head of ['front,back', 'Question,Answer', 'Term,Definition', 'Date,Source,Topic']) {
    const d = dev();
    importAnkiText(d, `${head}\ninvented front,invented back,${head.split(',').length > 2 ? 'x' : ''}`.replace(/,$/, ''), { name: 'c.csv' });
    assert.deepEqual(d.prepare('SELECT front FROM flashcard').all().map(r => r.front), ['invented front'], head);
  }
});

test('6: the same submit without a question id is stored once', async () => {
  const app = createApp({ dataDir: tmp(), dbFile: ':memory:', vaultDir: tmp(), claude: { run: async () => ({ text: '' }), status: async () => ({}) } });
  await new Promise(r => app.server.listen(0, '127.0.0.1', r));
  const post = body => fetch(`http://127.0.0.1:${app.server.address().port}/api/attempts`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-ascend-token': app.token }, body: JSON.stringify(body) })
    .then(async r => ({ status: r.status, ...await r.json() }));
  try {
    const body = { source: 'uworld', section: 'CP', correct: false, idem_key: 'submit-0001' };
    const [x, y] = await Promise.all([post(body), post(body)]);
    assert.equal(x.attempt_id, y.attempt_id);
    assert.equal([x, y].filter(r => r.duplicate).length, 1);
    assert.notEqual((await post({ ...body, idem_key: 'submit-0002' })).attempt_id, x.attempt_id);
    assert.equal((await post({ ...body, idem_key: 'no spaces!' })).status, 400);
    assert.equal(app.db.prepare('SELECT count(*) n FROM question_attempt').get().n, 2);
  } finally { app.server.close(); }
  // both pages make a key per submit and hold the button while it is out
  const src = f => fs.readFileSync(new URL('../' + f, import.meta.url), 'utf8');
  assert.match(src('web/app.js'), /button\.disabled = true;[\s\S]{0,900}crypto\.randomUUID\(\)[\s\S]{0,100}idem_key: sent\.key/);
  assert.match(src('extension/sidepanel.js'), /if \(cur\.sending\) return;[\s\S]*cur\.sending = true;[\s\S]*idem_key: cur\.sent\.key[\s\S]*cur\.sending = false/);
});

test('7: sessions, generated questions and question notes merge newest-wins', async () => {
  const v = tmp(), a = dev(), b = dev();
  S.saveSession(a, { started_at: '2026-11-01T10:00:00Z' });
  attempt(a, '7', { stem_note: 'first note' });
  a.prepare("INSERT INTO generated_question(concept_id,mode,difficulty,stem,choices,status) VALUES ('titration','discrete',2,'Invented stem','{}','verified')").run();
  a.prepare('INSERT INTO generated_answer_key(question_id,answer,explanation,distractor_notes) VALUES (1,?,?,?)').run('A', 'Invented explanation', '{}');
  sync(v, a, b);
  await tick();
  b.prepare("UPDATE study_session SET ended_at='2026-11-01T11:00:00Z', completed=1").run();
  b.prepare("UPDATE question_record SET stem_note='better note', topic_label='Acids'").run();
  b.prepare("UPDATE question_record SET concept_id='enzyme-inhibition', topic_id=(SELECT topic_id FROM concept WHERE id='enzyme-inhibition')").run();
  b.prepare("UPDATE generated_question SET status='rejected'").run();
  b.prepare("UPDATE generated_answer_key SET answer='B'").run();
  sync(v, a, b);
  for (const db of [a, b]) {
    assert.equal(one(db, 'SELECT completed FROM study_session').completed, 1);
    assert.deepEqual({ ...one(db, 'SELECT stem_note, topic_label, concept_id FROM question_record') }, { stem_note: 'better note', topic_label: 'Acids', concept_id: 'enzyme-inhibition' });
    assert.equal(one(db, 'SELECT status FROM generated_question').status, 'rejected');
    assert.equal(one(db, 'SELECT answer FROM generated_answer_key').answer, 'B');
  }
});

test('8: a blank note on a newer copy of a question does not erase a written one', async () => {
  const v = tmp(), a = dev(), b = dev();
  attempt(a, '8', { stem_note: 'written on a' });
  await tick();
  attempt(b, '8'); // same question, logged later without a note
  sync(v, a, b);
  for (const db of [a, b]) assert.equal(one(db, 'SELECT stem_note FROM question_record').stem_note, 'written on a');
  assert.deepEqual(importSyncFiles(b, v, { force: true }).map(r => r.added + r.updated), [0]);
});

test('9: blind review travels, and survives an edit made without it', async () => {
  const v = tmp(), a = dev(), b = dev();
  const r = attempt(a, '9', { correct: false });
  sync(v, a, b);
  await tick();
  S.reviewMissed(a, r.missed_id, { blind_review_answer: 'C', blind_review_correct: true });
  await tick();
  S.updateAttempt(b, idOf(b, '9'), { seconds: 77 }); // b has not seen the blind review yet
  sync(v, a, b);
  for (const db of [a, b]) assert.deepEqual({ ...one(db, 'SELECT seconds, blind_review_answer, blind_review_correct FROM question_attempt') }, { seconds: 77, blind_review_answer: 'C', blind_review_correct: 1 });
});

test('10: a cleared reflection is deleted everywhere and can be written again', async () => {
  const v = tmp(), a = dev(), b = dev(), c = dev();
  saveReflection(a, { body: 'invented thought' });
  sync(v, a, b, c);
  await tick();
  saveReflection(b, { body: '  ' });
  sync(v, a, b, c);
  for (const db of [a, b, c]) assert.equal(one(db, 'SELECT count(*) n FROM reflection').n, 0);
  await tick();
  saveReflection(a, { body: 'written again' });
  sync(v, a, b, c);
  for (const db of [a, b, c]) assert.equal(getReflection(db).body, 'written again');
  const d = dev();
  saveReflection(d, { body: '' }); // nothing to delete: no tombstone that could remove another device's text
  assert.equal(one(d, 'SELECT count(*) n FROM sync_tombstone').n, 0);
});
