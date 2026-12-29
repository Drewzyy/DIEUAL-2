// Today's daily tasks: the student can delete, edit and record them, and those changes stick and sync.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb } from '../server/db.js';
import { seedCurriculum } from '../server/engine/curriculum.js';
import * as S from '../server/engine/services.js';
import { generateMission, getMission, updateTask, removeTask } from '../server/engine/missions.js';
import { writeSyncFile, importSyncFiles } from '../server/engine/sync.js';
import { addPlanItem, setPlanActual, removePlanItem } from '../server/engine/plan.js';

const dev = ({ bank = true } = {}) => {
  const db = openDb(':memory:'); seedCurriculum(db);
  S.updateProfile(db, { daily_hours: 8, rest_days: [] });
  if (bank) S.saveResource(db, { provider: 'Kaplan', name: 'Qbank', total_items: 2000, completed_items: 100, expires_on: '2099-01-01' });
  return db;
};
const vault = () => fs.mkdtempSync(path.join(os.tmpdir(), 'taskvault-'));
const roundTrip = (v, a, b) => { writeSyncFile(a, v); writeSyncFile(b, v); importSyncFiles(a, v, { force: true }); importSyncFiles(b, v, { force: true }); };
const uworld = db => db.prepare("SELECT completed_items n FROM resource WHERE provider='Kaplan'").get().n;
const tasks = db => getMission(db, S.today()).tasks;
const bankTask = db => tasks(db).find(t => t.kind === 'resource');
const baseline = db => tasks(db).find(t => t.kind === 'diagnostic');

test('a deleted task stays deleted through reload and rebuild, and can be restored', () => {
  const db = dev(); generateMission(db);
  const gone = baseline(db), n = tasks(db).length;
  removeTask(db, gone.id);
  assert.ok(!generateMission(db).tasks.some(t => t.kind === 'diagnostic'));
  const rebuilt = generateMission(db, new Date(), { force: true });
  assert.ok(!rebuilt.tasks.some(t => t.kind === 'diagnostic'), 'not proposed again the same day');
  assert.equal(rebuilt.tasks.length, n - 1);
  updateTask(db, gone.id, { removed: false });
  assert.equal(baseline(db).id, gone.id);
});

test('edited name and amount survive a rebuild without a second copy', () => {
  const db = dev(); generateMission(db);
  const t = bankTask(db), n = tasks(db).length;
  const edited = updateTask(db, t.id, { question_count: 4 });
  assert.match(edited.title, /Kaplan: 4 questions/);
  updateTask(db, baseline(db).id, { title: 'Ten practice questions' });
  const after = generateMission(db, new Date(), { force: true }).tasks;
  assert.equal(after.length, n);
  assert.equal(after.find(x => x.id === t.id).question_count, 4);
  assert.ok(after.some(x => x.title === 'Ten practice questions'));
  assert.throws(() => updateTask(db, t.id, { question_count: -1 }), /whole number/);
});

test('the amount done is stored and moves the question bank by the difference only', () => {
  const db = dev(); generateMission(db);
  const t = bankTask(db);
  updateTask(db, t.id, { question_count: 4 });
  let r = updateTask(db, t.id, { actual: 3 });
  assert.deepEqual([r.actual, r.done, uworld(db)], [3, 0, 103]);
  r = updateTask(db, t.id, { actual: 4 });
  assert.deepEqual([r.done, uworld(db)], [1, 104], 'the full amount ticks it');
  updateTask(db, t.id, { actual: null });
  assert.equal(uworld(db), 100, 'clearing takes it back');
  updateTask(db, baseline(db).id, { actual: 7 });
  assert.equal(uworld(db), 100, 'a task that names no bank counts toward none');
});

test('plan items record the amount done too', () => {
  const db = dev(), date = S.today();
  const q = addPlanItem(db, { date, label: 'Kaplan: 40 questions' });
  assert.equal(setPlanActual(db, q.id, 30).done_at, null);
  assert.equal(uworld(db), 130);
  assert.ok(setPlanActual(db, q.id, 40).done_at);
  assert.equal(uworld(db), 140);
  removePlanItem(db, q.id);
  const back = addPlanItem(db, { date, label: 'UWorld: 40 questions', from: q.id }); // undo
  assert.equal(setPlanActual(db, back.id, 40).actual, 40);
  assert.equal(uworld(db), 140, 'restoring a deleted item does not count it twice');
  const p = addPlanItem(db, { date, label: 'CARS: 4 passages' });
  assert.equal(setPlanActual(db, p.id, 3).actual, 3);
  setPlanActual(db, addPlanItem(db, { date, label: 'Review Kaplan misses: 10' }).id, 10);
  assert.equal(uworld(db), 140, 'passages and review work are not new Kaplan questions');
});

test('ticks, edits, deletions and amounts on daily tasks sync, newest change winning', async () => {
  const v = vault(), a = dev(), b = dev({ bank: false });
  roundTrip(v, a, b); // the bank itself syncs to the second device
  generateMission(a); generateMission(b);
  updateTask(a, bankTask(a).id, { question_count: 4, actual: 3 });
  removeTask(a, baseline(a).id);
  roundTrip(v, a, b); roundTrip(v, a, b);
  for (const db of [a, b]) {
    assert.deepEqual([bankTask(db).question_count, bankTask(db).actual], [4, 3]);
    assert.ok(!baseline(db));
    assert.equal(uworld(db), 103, 'counted once');
    assert.equal(tasks(db).filter(t => t.kind === 'resource').length, 1);
  }
  await new Promise(r => setTimeout(r, 5));
  updateTask(b, bankTask(b).id, { done: true });
  roundTrip(v, a, b);
  assert.equal(bankTask(a).done, 1);
  await new Promise(r => setTimeout(r, 5));
  updateTask(a, bankTask(a).id, { done: false });
  roundTrip(v, a, b);
  assert.equal(bankTask(b).done, 0);
});

test('a device that syncs before building its day still gets a full mission, minus what was deleted', () => {
  const v = vault(), a = dev(), b = dev({ bank: false });
  roundTrip(v, a, b);
  generateMission(a);
  updateTask(a, bankTask(a).id, { done: true });
  removeTask(a, baseline(a).id);
  writeSyncFile(a, v); importSyncFiles(b, v, { force: true });
  assert.equal(getMission(b, S.today()), null);
  const m = generateMission(b);
  assert.equal(m.tasks.filter(t => t.kind === 'resource').length, 1);
  assert.equal(m.tasks.find(t => t.kind === 'resource').done, 1);
  assert.ok(!m.tasks.some(t => t.kind === 'diagnostic'));
});
