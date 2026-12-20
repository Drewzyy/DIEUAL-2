import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb } from '../server/db.js';
import { seedCurriculum } from '../server/engine/curriculum.js';
import * as S from '../server/engine/services.js';
import { extractLiteral, parseLiteral, inferDates, parseCommandCenter } from '../server/engine/planImport.js';
import { importCommandCenter, importProgress, planToday, setItemDone, todayIndex, addPlanItem, editPlanItem, removePlanItem, reorderPlanItems } from '../server/engine/plan.js';
import { writeSyncFile, importSyncFiles } from '../server/engine/sync.js';

// Synthetic fixture with the same shape as the user's Command Center file (no personal data, no art).
const FIXTURE = fs.readFileSync(new URL('./fixtures/command-center.html', import.meta.url), 'utf8');

const fresh = () => { const db = openDb(':memory:'); seedCurriculum(db); return db; };
const tmp = p => fs.mkdtempSync(path.join(os.tmpdir(), p));

test('literal extraction ignores brackets inside strings and trailing code; parses JS object syntax without eval', () => {
  const t = extractLiteral(FIXTURE, 'DATA');
  assert.ok(t.endsWith('}'));
  assert.equal(JSON.parse(t).days.length, 4);
  assert.deepEqual(parseLiteral("[{min:0, text:'it\\'s', ok:true,}]"), [{ min: 0, text: "it's", ok: true }]);
  assert.throws(() => parseLiteral('[alert(1)]'), /non-literal/);
  assert.equal(extractLiteral(FIXTURE, 'NOPE'), null);
});

test('dates roll over the new year and stop at the exam', () => {
  assert.deepEqual(inferDates(['Dec 30', 'Jan 1'], 2026), ['2026-12-30', '2027-01-01']);
  const p = parseCommandCenter(FIXTURE);
  assert.equal(p.examDate, '2027-01-03');
  assert.deepEqual(p.days.map(d => d.date), ['2026-12-30', '2026-12-31', '2027-01-01', '2027-01-03']);
  assert.deepEqual(p.warnings, []);
  assert.equal(p.images.length, 2); assert.equal(p.moods.length, 2); assert.equal(p.storeKey, 'mcat_test_v1');
});

test('import fills unset profile fields only, writes coach to vault, rollovers + mood follow real completion', () => {
  const db = fresh(), vault = tmp('planvault-');
  S.updateProfile(db, { target_score: 515 });
  const r = importCommandCenter(db, FIXTURE, { vaultDir: vault });
  assert.equal(r.items, 7); assert.equal(r.days, 4);
  assert.deepEqual(r.profile_filled, ['exam_date']);
  assert.equal(S.getProfile(db).target_score, 515);
  assert.equal(S.getProfile(db).coach_name, 'Turtle');
  assert.ok(fs.existsSync(path.join(vault, 'MCAT Ascend Sync/coach/mood-0.png')));
  // on Jan 1: UWorld from Dec 30 rolls over; "due reviews" and CARS do not
  const jan1 = new Date('2027-01-01T15:00:00Z');
  let t = planToday(db, vault, jan1);
  assert.equal(t.day.date, '2027-01-01');
  assert.deepEqual(t.rollovers.map(i => i.label), ['UWorld: 40 Qs timed — Biochem [B/B] {x}']);
  assert.equal(t.total, 3); assert.equal(t.mood.water, 6); assert.match(t.mood.image, /mood-0\.png/);
  for (const i of t.today) setItemDone(db, i.id, true);
  t = planToday(db, vault, jan1);
  assert.equal(t.done, 2); assert.equal(t.mood.water, 55);
  // re-import keeps progress
  importCommandCenter(db, FIXTURE, { vaultDir: vault });
  assert.equal(planToday(db, vault, jan1).done, 2);
});

test('progress pasted from the original page maps legacy keys; reports what it did not import', () => {
  const db = fresh();
  importCommandCenter(db, FIXTURE, {});
  const r = importProgress(db, JSON.stringify({ checks: { 'Dec_30__1': true, 'Jan_1__0': true, 'Feb_9__0': true, 'Dec_30__2': false }, scores: { fl1: { cp: 125 } }, weaktopics: [] }));
  assert.deepEqual(r, { checks_imported: 2, checks_unmatched: 1, exams_imported: 0, exams_skipped: ['fl1: no matching plan day'], not_imported_fields: [] });
  assert.throws(() => importProgress(db, 'nope'), /valid JSON/);
});

test('today falls back to first unfinished day outside the plan window', () => {
  const days = [{ date: '2026-12-30' }, { date: '2026-12-31' }];
  const items = [{ date: '2026-12-30', done_at: 'x' }, { date: '2026-12-31', done_at: null }];
  assert.equal(todayIndex(days, items, new Date('2026-06-01')), 0);
  assert.equal(todayIndex(days, items, new Date('2027-05-01')), 1);
});

test('checklist completion syncs between devices; same file imported on both does not duplicate', () => {
  const vault = tmp('plansync-'), a = fresh(), b = fresh();
  importCommandCenter(a, FIXTURE, { vaultDir: vault });
  importCommandCenter(b, FIXTURE, { vaultDir: vault });
  const id = a.prepare("SELECT id FROM plan_item WHERE label LIKE 'UWorld%'").get().id;
  setItemDone(a, id, true);
  writeSyncFile(a, vault); writeSyncFile(b, vault);
  importSyncFiles(b, vault, { force: true });
  assert.equal(b.prepare('SELECT count(*) n FROM plan_item').get().n, 7);
  assert.ok(b.prepare("SELECT done_at FROM plan_item WHERE label LIKE 'UWorld%'").get().done_at);
  // a device that never imported gets the whole plan through sync
  const c = fresh(); importSyncFiles(c, vault, { force: true });
  assert.equal(c.prepare('SELECT count(*) n FROM plan_item').get().n, 7);
});

test('importing the plan on a second device later never erases checkmarks made on the first', () => {
  const vault = tmp('plan2nd-'), pc = fresh();
  importCommandCenter(pc, FIXTURE, { vaultDir: vault });
  const id = pc.prepare("SELECT id FROM plan_item WHERE label LIKE 'UWorld%'").get().id;
  setItemDone(pc, id, true);
  pc.prepare("UPDATE plan_item SET updated_at='2026-11-01T10:00:00.000Z' WHERE id=?").run(id); // checked weeks ago
  writeSyncFile(pc, vault);
  const laptop = fresh();
  importCommandCenter(laptop, FIXTURE, { vaultDir: vault }); // imported today
  writeSyncFile(laptop, vault);
  importSyncFiles(pc, vault, { force: true }); importSyncFiles(laptop, vault, { force: true });
  for (const db of [pc, laptop]) assert.ok(db.prepare("SELECT done_at FROM plan_item WHERE label LIKE 'UWorld%'").get().done_at);
  // and an explicit uncheck later still wins
  setItemDone(laptop, laptop.prepare("SELECT id FROM plan_item WHERE label LIKE 'UWorld%'").get().id, false);
  writeSyncFile(laptop, vault); importSyncFiles(pc, vault, { force: true });
  assert.equal(pc.prepare("SELECT done_at FROM plan_item WHERE label LIKE 'UWorld%'").get().done_at, null);
});

test('full-length scores from the original page become exams, idempotently, with validation', () => {
  const db = fresh();
  importCommandCenter(db, FIXTURE, {});
  const store = { checks: {}, scores: { Jan_1: { cp: '127', cars: '126', bb: '128', ps: '129' }, Dec_30: { cp: '125' }, Jan_3: { cp: '200' } } };
  let r = importProgress(db, JSON.stringify(store));
  assert.equal(r.exams_imported, 2); assert.deepEqual(r.exams_skipped, ['Jan_3: section score out of range']);
  const ex = db.prepare('SELECT taken_on, total, cp FROM exam ORDER BY taken_on').all().map(e => ({ ...e }));
  assert.deepEqual(ex, [{ taken_on: '2026-12-30', total: null, cp: 125 }, { taken_on: '2027-01-01', total: 510, cp: 127 }]);
  store.scores.Dec_30 = { cp: '125', cars: '125', bb: '125', ps: '125' };
  importProgress(db, JSON.stringify(store));
  assert.equal(db.prepare('SELECT count(*) n FROM exam').get().n, 2);
  assert.equal(db.prepare("SELECT total FROM exam WHERE taken_on='2026-12-30'").get().total, 500);
});

test('checklist editing: add (append and after), edit, remove, reorder', () => {
  const db = fresh(), vault = tmp('pv-'), d = '2026-12-19', now = new Date('2026-12-19T12:00:00');
  const a = addPlanItem(db, { date: d, label: 'A' });
  const c = addPlanItem(db, { date: d, label: 'C' });
  const b = addPlanItem(db, { date: d, label: 'B', after: a.id });
  let t = planToday(db, vault, now).today.map(i => i.label);
  assert.deepEqual(t, ['A', 'B', 'C']);
  editPlanItem(db, b.id, { label: 'B2' });
  assert.equal(editPlanItem(db, 99999, { label: 'x' }), null);
  reorderPlanItems(db, d, [c.id, a.id, b.id]);
  assert.deepEqual(planToday(db, vault, now).today.map(i => i.label), ['C', 'A', 'B2']);
  assert.deepEqual(removePlanItem(db, a.id), { ok: true });
  assert.deepEqual(planToday(db, vault, now).today.map(i => i.label), ['C', 'B2']);
  assert.equal(db.prepare('SELECT status FROM plan_item WHERE id=?').get(a.id).status, 'dropped');
  assert.throws(() => addPlanItem(db, { date: 'nope' }));
});

test('plan AI prompt: propose validates ops, apply re-validates and changes the schedule', async () => {
  const { proposePlanChanges, applyPlanChanges, parseOps } = await import('../server/engine/planPrompt.js');
  const db = fresh();
  const a = addPlanItem(db, { date: '2026-12-21', label: 'CARS passage' });
  const b = addPlanItem(db, { date: '2026-12-21', label: 'Old review' });
  const c = addPlanItem(db, { date: '2026-12-22', label: 'Done thing' }); setItemDone(db, c.id, true);
  let seen = '';
  const run = async ({ prompt }) => { seen = prompt; return { text: 'Sure:\n' + JSON.stringify({ summary: 'ok', ops: [
    { op: 'move', id: a.id, date: '2026-12-23' }, { op: 'remove', id: b.id }, { op: 'edit', id: c.id, label: 'x' },
    { op: 'add', date: '2026-12-24', label: 'P/S Anki' }, { op: 'add', date: '2026-12-01', label: 'past' }, { op: 'remove', id: 99999 }] }) }; };
  const r = await proposePlanChanges(db, { prompt: 'shuffle', today: '2026-12-20', run });
  assert.match(seen, /CARS passage/);
  assert.equal(r.ops.length, 3); assert.equal(r.rejected.length, 3);
  assert.equal(db.prepare('SELECT date FROM plan_item WHERE id=?').get(a.id).date, '2026-12-21', 'preview changes nothing');
  const ap = applyPlanChanges(db, { ops: r.ops, today: '2026-12-20' });
  assert.equal(ap.applied, 3);
  assert.equal(db.prepare('SELECT date FROM plan_item WHERE id=?').get(a.id).date, '2026-12-23');
  assert.equal(db.prepare('SELECT status FROM plan_item WHERE id=?').get(b.id).status, 'dropped');
  assert.equal(db.prepare("SELECT count(*) n FROM plan_item WHERE label='P/S Anki' AND date='2026-12-24'").get().n, 1);
  assert.throws(() => parseOps('no json here'));
});
