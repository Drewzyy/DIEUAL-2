// Audit 6: deleted items, backup pruning, exam scores, restore once, profile checks, image names, session merge, XP cap. All records are invented.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb, backup, pruneBackups } from '../server/db.js';
import { seedCurriculum } from '../server/engine/curriculum.js';
import * as S from '../server/engine/services.js';
import { addPlanItem, removePlanItem, setItemDone, setPlanActual } from '../server/engine/plan.js';
import { importImage } from '../server/engine/imageImport.js';
import { createApp } from '../server/app.js';

const dev = () => { const db = openDb(':memory:'); seedCurriculum(db); return db; };
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ascend-a6-'));
const xp = db => db.prepare('SELECT coalesce(sum(points),0) p FROM xp_event').get().p;

test('a deleted item cannot be ticked or unticked, so delete then undo counts its XP once', () => {
  const db = dev(), date = S.today();
  const it = addPlanItem(db, { date, label: 'Read 5 pages' });
  setItemDone(db, it.id, true);
  removePlanItem(db, it.id);
  for (const done of [true, false]) assert.throws(() => setItemDone(db, it.id, done), e => e.status === 409);
  assert.throws(() => setPlanActual(db, it.id, 5), e => e.status === 409);
  assert.equal(xp(db), 0);
  addPlanItem(db, { date, label: it.label, from: it.id });
  assert.equal(xp(db), 3);
});

test('a delete can be undone only once, and again after a new delete', () => {
  const db = dev(), date = S.today();
  const it = addPlanItem(db, { date, label: 'Read' });
  removePlanItem(db, it.id);
  const back = addPlanItem(db, { date, label: 'Read', from: it.id });
  assert.throws(() => addPlanItem(db, { date, label: 'Read', from: it.id }), e => e.status === 409);
  assert.equal(db.prepare("SELECT count(*) n FROM plan_item WHERE status!='dropped'").get().n, 1);
  removePlanItem(db, back.id);
  assert.ok(addPlanItem(db, { date, label: 'Read', from: back.id }));
});

test('undo does not push a day past the 40 XP mission cap', () => {
  const db = dev(), date = S.today();
  const it = addPlanItem(db, { date, label: 'Read' });
  setItemDone(db, it.id, true);
  removePlanItem(db, it.id);
  S.awardXp(db, 'mission_task', 38, 'other');
  addPlanItem(db, { date, label: 'Read', from: it.id });
  assert.equal(xp(db), 40);
});

test('backups are pruned by age, and the newest pre-migration copy is never removed', () => {
  const dir = tmp(), stamp = i => `2026-11-${String(i).padStart(2, '0')}T10-00-00-000Z`;
  const put = (label, i) => fs.writeFileSync(path.join(dir, `ascend-${label}-${stamp(i)}.sqlite`), '');
  put('pre-migration-v3', 1); put('pre-migration-v4', 2); put('manual', 3);
  for (let i = 4; i <= 28; i++) put('auto', i);
  pruneBackups(dir);
  const left = fs.readdirSync(dir);
  assert.equal(left.length, 20);
  assert.ok(left.includes(`ascend-pre-migration-v4-${stamp(2)}.sqlite`));
  assert.ok(!left.some(f => f.includes('v3') || f.includes('manual')));
  assert.ok(left.includes(`ascend-auto-${stamp(28)}.sqlite`) && left.includes(`ascend-auto-${stamp(10)}.sqlite`));
  const made = backup(dev(), dir);
  assert.ok(fs.existsSync(made));
});

const exam = { taken_on: '2026-10-01', provider: 'AAMC' };
test('exam scores are whole numbers and a total must be possible with the sections given', () => {
  const db = dev();
  for (const bad of [{ cp: 127.5 }, { total: 500.5 }, { total: 530 }, { cp: 132, total: 480 }, { cp: 118, cars: 118, bb: 118, total: 500 }])
    assert.throws(() => S.saveExam(db, { ...exam, ...bad }), e => e.status === 400, JSON.stringify(bad));
  assert.ok(S.saveExam(db, { ...exam, cp: 132, total: 486 }));
});

test('adding one section to a total-only exam keeps the total when it can still be true', () => {
  const db = dev(), id = S.saveExam(db, { ...exam, total: 508 });
  assert.equal(S.updateExam(db, id, { cp: 127 }).total, 508);
  assert.equal(S.updateExam(db, id, { cars: 127, bb: 127, ps: 128 }).total, 509);
  const low = S.saveExam(db, { ...exam, provider: 'Blueprint', total: 475 });
  assert.equal(S.updateExam(db, low, { cp: 132 }).total, null);
});

test('PUT /api/profile refuses a past exam date and an unknown time zone', async () => {
  const dir = tmp(), app = createApp({ dataDir: path.join(dir, 'data'), vaultDir: path.join(dir, 'vault') });
  await new Promise(r => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const put = body => fetch(`${base}/api/profile`, { method: 'PUT', headers: { 'content-type': 'application/json', 'x-ascend-token': app.token }, body: JSON.stringify(body) }).then(r => r.status);
  try {
    assert.equal(await put({ exam_date: '2020-01-01' }), 400);
    assert.equal(await put({ timezone: 'Mars/Olympus' }), 400);
    assert.equal(await put({ timezone: 'America/New_York', exam_date: '2099-01-01' }), 200);
    app.db.prepare("UPDATE user_profile SET exam_date='2020-01-01'").run();
    assert.equal(await put({ exam_date: '2020-01-01', name: 'Sam' }), 200, 'an already stored date can be saved back');
  } finally { app.server.closeAllConnections(); app.server.close(); app.db.close(); }
});

test('image notes keep non-English names and get a number instead of overwriting', async () => {
  const vaultDir = tmp(), buf = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0, 0, 0]), now = new Date('2026-11-02T10:00:00Z');
  const run = async () => ({ finalText: 'plain words' });
  const notes = [];
  for (let i = 0; i < 3; i++) notes.push((await importImage(dev(), { name: 'Énzymes 酵素.png', buf }, { vaultDir, run, now })).report.note);
  const stem = 'Inbox/2026-11-02-10-00-00 Énzymes 酵素';
  assert.deepEqual(notes, [`${stem}.md`, `${stem} 2.md`, `${stem} 3.md`]);
});

test('completed carries over only when the longer copy of a session is the completed one', () => {
  const db = dev(), at = m => `2026-11-02T10:${m}:00.000Z`;
  const save = (task, end, completed) => S.saveSession(db, { started_at: at('00'), task, ended_at: at(end), completed });
  const flag = id => db.prepare('SELECT completed FROM study_session WHERE id=?').get(id).completed;
  let id = save('a', '25', true); save('a', '50', false); assert.equal(flag(id), 0);
  id = save('b', '50', false); save('b', '25', true); assert.equal(flag(id), 0);
  id = save('c', '10', false); save('c', '30', true); save('c', '05', false); assert.equal(flag(id), 1);
  id = save('d', '25', true); save('d', '25', false); assert.equal(flag(id), 1);
});
