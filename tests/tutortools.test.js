import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../server/db.js';
import { seedCurriculum } from '../server/engine/curriculum.js';
import * as S from '../server/engine/services.js';
import { askTutor, MAX_TOOL_STEPS } from '../server/engine/tutor.js';
import { parseAction, vet, confirmProposal, pendingProposal } from '../server/engine/tutor-tools.js';
import { generateMission, getMission } from '../server/engine/missions.js';

const fresh = () => { const db = openDb(':memory:'); seedCurriculum(db); return db; };
const act = (tool, args = {}) => `ok\n\`\`\`action\n${JSON.stringify({ tool, args })}\n\`\`\``;
// Fake model: returns replies in order and records every prompt it saw.
const fake = replies => { const seen = []; const fn = async ({ prompt }) => { seen.push(prompt); return { text: replies[Math.min(seen.length - 1, replies.length - 1)], usage: { input_tokens: 1, output_tokens: 1 } }; }; fn.seen = seen; return fn; };
const ask = (db, runClaude, question = 'what is on my plan?') => askTutor({ db, vaultDir: '/nonexistent', question, runClaude, toolEnv: { db, vaultDir: '/nonexistent' } });

test('parseAction: trailing block parsed, bad JSON degrades to text', () => {
  assert.deepEqual(parseAction(act('profile')).call, { tool: 'profile', args: {} });
  const b = parseAction('hi\n```action\n{nope\n```');
  assert.equal(b.call, null); assert.ok(b.error); assert.equal(b.text, 'hi');
  assert.equal(parseAction('plain answer').call, null);
});

test('vet: unknown and excluded tools rejected, teaching blocks writes', () => {
  assert.throws(() => vet({ tool: 'nope' }), /unknown tool/);
  assert.throws(() => vet({ tool: 'delete' }), /not allowed/);
  assert.throws(() => vet({ tool: 'anki_schedule' }), /not allowed/);
  assert.throws(() => vet({ tool: 'update_profile', args: { target_score: 520 } }, { teaching: true }), /teaching/);
  assert.equal(vet({ tool: 'profile' }, { teaching: true }).kind, 'read');
});

test('read result is fed into the next prompt', async () => {
  const db = fresh(); S.updateProfile(db, { target_score: 528 });
  const rc = fake([act('profile'), 'Your target is 528.']);
  const r = await ask(db, rc);
  assert.equal(rc.seen.length, 2);
  assert.match(rc.seen[1], /<tool_result tool="profile">.*528/);
  assert.match(r.text, /Your target is 528/);
  assert.doesNotMatch(r.text, /```action/);
});

test('write stays pending until confirmed, then runs once', async () => {
  const db = fresh(); generateMission(db);
  const task = getMission(db, S.today()).tasks[0];
  const r = await ask(db, fake([act('mission_task_done', { id: task.id, done: true })]));
  assert.equal(r.actions.length, 1);
  const id = r.actions[0].id;
  assert.ok(pendingProposal(id));
  assert.equal(db.prepare('SELECT done FROM mission_task WHERE id=?').get(task.id).done, 0, 'nothing changed before confirm');
  await confirmProposal({ db }, id);
  assert.equal(db.prepare('SELECT done FROM mission_task WHERE id=?').get(task.id).done, 1);
  await assert.rejects(confirmProposal({ db }, id), e => e.status === 404, 'reusing an id fails');
});

test('step cap stops endless lookups', async () => {
  const db = fresh();
  const rc = fake([act('profile')]);
  const r = await ask(db, rc);
  assert.equal(rc.seen.length, MAX_TOOL_STEPS);
  assert.match(r.text, /Stopped after several lookups/);
});

test('excluded tool in a reply is refused, not run', async () => {
  const db = fresh();
  const r = await ask(db, fake([act('delete', { what: 'all' })]));
  assert.match(r.text, /Can't do that/); assert.equal(r.actions.length, 0);
});

import { reorderAnki, ankiChapter, TOOLS } from '../server/engine/tutor-tools.js';
const seedPlan = db => {
  const d = S.today(), add = (n) => new Date(Date.parse(d + 'T00:00:00Z') + n * 864e5).toISOString().slice(0, 10);
  const items = [[0, 'Anki: Biology Ch2 — 30 new cards'], [0, 'Anki: Chemistry Ch1 — 20 new cards'], [1, 'Anki: Biology Ch3 — 30 new cards'], [1, 'Anki: Physics Ch1 — 10 new cards'], [2, 'Anki: Biology Ch1 — 25 new cards'], [2, 'UWorld 20 Qs']];
  for (const n of [0, 1, 2]) db.prepare("INSERT INTO plan_day(date,dow,type) VALUES (?,?,'Study')").run(add(n), 'Mon');
  items.forEach(([n, l], i) => db.prepare("INSERT INTO plan_item(uid,date,idx,label,cat,updated_at) VALUES (?,?,?,?,'anki','x')").run('u' + i, add(n), i, l));
  db.prepare("UPDATE plan_item SET done_at='x' WHERE label LIKE '%Biology Ch2%'").run();
  return add;
};

test('ankiChapter parses labels', () => {
  assert.deepEqual(ankiChapter('Anki: Biology Ch3 — 30 new'), { subject: 'Biology', chapter: 3 });
  assert.equal(ankiChapter('UWorld 20 Qs'), null);
});

test('anki_chapters read shows done vs not done', async () => {
  const db = fresh(); seedPlan(db);
  const r = await TOOLS.anki_chapters.run({ db });
  assert.deepEqual(r.done, ['Biology Ch2']);
  assert.equal(r.not_done.length, 4);
});

test('reorderAnki puts Ch1s first, leaves done and non-Anki items alone', () => {
  const db = fresh(); const add = seedPlan(db);
  const r = reorderAnki(db, { order: 'chapter' });
  assert.equal(r.total, 4);
  const rows = db.prepare("SELECT date,label FROM plan_item WHERE label LIKE 'Anki%' AND done_at IS NULL ORDER BY date, idx").all();
  assert.deepEqual(rows.map(x => ankiChapter(x.label).chapter), [1, 1, 1, 3]);
  assert.equal(db.prepare("SELECT date FROM plan_item WHERE label LIKE '%Biology Ch2%'").get().date, add(0));
  assert.equal(db.prepare("SELECT date FROM plan_item WHERE label LIKE 'UWorld%'").get().date, add(2));
  assert.ok(db.prepare("SELECT orig_date FROM plan_item WHERE label LIKE '%Biology Ch3%'").get().orig_date);
});

test('move/add/edit plan tools go through confirm', async () => {
  const db = fresh(); const add = seedPlan(db);
  const id = db.prepare("SELECT id FROM plan_item WHERE label LIKE 'UWorld%'").get().id;
  const v = vet({ tool: 'move_plan_items', args: { moves: [{ id, date: add(5) }] } });
  assert.equal(v.kind, 'write');
  await TOOLS.move_plan_items.run({ db }, v.args);
  assert.equal(db.prepare('SELECT date FROM plan_item WHERE id=?').get(id).date, add(5));
  assert.ok(db.prepare('SELECT 1 FROM plan_day WHERE date=?').get(add(5)));
  assert.throws(() => vet({ tool: 'move_plan_items', args: { moves: [{ id, date: 'tomorrow' }] } }), /YYYY-MM-DD/);
  const a = TOOLS.add_plan_item.run({ db }, vet({ tool: 'add_plan_item', args: { date: add(1), label: 'Extra CARS' } }).args);
  TOOLS.edit_plan_item.run({ db }, vet({ tool: 'edit_plan_item', args: { id: a.id, status: 'dropped' } }).args);
  assert.equal(db.prepare('SELECT status FROM plan_item WHERE id=?').get(a.id).status, 'dropped');
});

test('set_schedule: builds daily checkbox items, replace drops not deletes, no null day fields', async () => {
  const { setSchedule } = await import('../server/engine/tutor-tools.js');
  const db = fresh();
  db.prepare("INSERT INTO plan_day(date,dow,type,phase,note) VALUES ('2026-12-15','Tue','QPacks + Anki','phase1','')").run();
  db.prepare("INSERT INTO plan_day(date,dow,type,phase,note) VALUES ('2026-12-16','Wed','QPacks + Anki','phase1','')").run();
  db.prepare("INSERT INTO plan_item(uid,date,idx,label,cat) VALUES ('old1','2026-12-16',0,'old thing','other')").run();
  const v = vet({ tool: 'set_schedule', args: { start: '2026-12-16', end: '2026-12-18', replace: true, tasks: [{ label: 'QPack passages', count: 3 }, { label: 'Anki reviews', count: 150, unit: 'cards', cat: 'anki' }] } });
  assert.equal(v.kind, 'write');
  const r = setSchedule(db, v.args);
  assert.deepEqual(r, { days: 3, added: 6, dropped: 1 });
  assert.equal(db.prepare("SELECT status FROM plan_item WHERE uid='old1'").get().status, 'dropped');
  const items = db.prepare("SELECT label FROM plan_item WHERE date='2026-12-17' ORDER BY idx").all().map(x => x.label);
  assert.deepEqual(items, ['QPack passages: 3', 'Anki reviews: 150 cards']);
  const day = db.prepare("SELECT * FROM plan_day WHERE date='2026-12-18'").get();
  assert.equal(day.type, 'QPacks + Anki'); assert.equal(day.phase, 'phase1'); assert.equal(day.note, '');
  assert.throws(() => vet({ tool: 'set_schedule', args: { start: '2026-12-16', end: '2027-06-01', tasks: [{ label: 'x' }] } }), /120 days/);
  const wk = setSchedule(db, vet({ tool: 'set_schedule', args: { start: '2026-12-21', end: '2026-12-27', weekdays: [1, 3], tasks: [{ label: 'CARS' }] } }).args);
  assert.equal(wk.days, 2);
});

test('inferCat maps labels to the tab they belong in', async () => {
  const { inferCat } = await import('../server/engine/tutor-tools.js');
  assert.equal(inferCat('Anki reviews: 100'), 'anki');
  assert.equal(inferCat('QPack passages: 2'), 'uworld');
  assert.equal(inferCat('UWorld block', 'other'), 'uworld');
  assert.equal(inferCat('Kaplan chapter'), 'read');
  assert.equal(inferCat('Walk', 'life'), 'life');
  assert.equal(inferCat('Something odd'), 'other');
});

test('edit_plan: one proposal adds, renames, moves and removes; skips bad ops', async () => {
  const db = fresh(); const add = seedPlan(db);
  const id = db.prepare("SELECT id FROM plan_item WHERE label LIKE 'UWorld%'").get().id;
  assert.throws(() => vet({ tool: 'edit_plan', args: { ops: [] } }), /ops required/);
  const a = TOOLS.add_plan_item.run({ db }, vet({ tool: 'add_plan_item', args: { date: add(1), label: 'Extra CARS' } }).args);
  const v = vet({ tool: 'edit_plan', args: { ops: [
    { op: 'move', id, date: add(4) }, { op: 'edit', id: a.id, label: 'CARS x2' },
    { op: 'add', date: add(2), label: 'P/S Anki block', cat: 'anki' }, { op: 'remove', id: 999999 }, { op: 'nuke' }] } });
  assert.equal(v.kind, 'write'); assert.equal(v.args.ops.length, 4);
  const r = TOOLS.edit_plan.run({ db }, v.args);
  assert.equal(r.applied, 3); assert.equal(r.skipped, 1);
  assert.equal(db.prepare('SELECT date FROM plan_item WHERE id=?').get(id).date, add(4));
  assert.equal(db.prepare('SELECT label FROM plan_item WHERE id=?').get(a.id).label, 'CARS x2');
  assert.ok(db.prepare("SELECT 1 FROM plan_item WHERE label='P/S Anki block' AND date=?").get(add(2)));
  TOOLS.edit_plan.run({ db }, vet({ tool: 'edit_plan', args: { ops: [{ op: 'remove', id: a.id }] } }).args);
  assert.equal(db.prepare('SELECT status FROM plan_item WHERE id=?').get(a.id).status, 'dropped');
});
