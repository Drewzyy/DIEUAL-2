// The tutor must be able to delete, redo, optimize and log against the schedule, end to end through the Apply step.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb } from '../server/db.js';
import { seedCurriculum } from '../server/engine/curriculum.js';
import * as S from '../server/engine/services.js';
import { askTutor } from '../server/engine/tutor.js';
import { isPlanIntent } from '../server/engine/tutor-app.js';
import { TOOLS, TOOL_PROMPT, vet, propose, confirmProposal, plannedCount } from '../server/engine/tutor-tools.js';
import { addPlanItem, planToday } from '../server/engine/plan.js';
import { generateMission, getMission } from '../server/engine/missions.js';
import { createApp } from '../server/app.js';

const fresh = () => { const db = openDb(':memory:'); seedCurriculum(db); return db; };
const day = n => new Date(Date.parse(S.today() + 'T00:00:00Z') + n * 864e5).toISOString().slice(0, 10);
const add = (db, n, label, cat = null) => addPlanItem(db, { date: day(n), label, cat }).id;
const row = (db, id) => db.prepare('SELECT * FROM plan_item WHERE id=?').get(id);
const open = db => db.prepare("SELECT date,label FROM plan_item WHERE status!='dropped' AND done_at IS NULL ORDER BY date,idx").all().map(r => `${r.date} ${r.label}`);
const act = (tool, args = {}) => `ok\n\`\`\`action\n${JSON.stringify({ tool, args })}\n\`\`\``;
const fake = replies => { const seen = []; const fn = async o => { seen.push(o); return { text: replies[Math.min(seen.length - 1, replies.length - 1)], usage: {}, model: o.model }; }; fn.seen = seen; return fn; };
const ask = (db, runClaude, question, extra = {}) => askTutor({ db, vaultDir: '/nonexistent', question, ctx: { surface: 'app' }, runClaude, toolEnv: { db, vaultDir: '/nonexistent' }, ...extra });
const apply = async (db, tool, args) => confirmProposal({ db }, propose(tool, vet({ tool, args }).args));
const run = async (db, question, tool, args) => {
  const rc = fake([act(tool, args)]);
  const r = await ask(db, rc, question);
  assert.equal(r.actions.length, 1, r.text);
  return { r, rc, a: r.actions[0], confirm: () => confirmProposal({ db }, r.actions[0].id) };
};

test('system prompt allows deleting and redoing the schedule; only the real limits remain', async () => {
  assert.doesNotMatch(TOOL_PROMPT, /delete anything|dropped, not deleted/i);
  assert.match(TOOL_PROMPT, /Deleting plan items, daily tasks\/checkboxes, date ranges or the whole schedule is allowed/);
  for (const limit of [/Anki's own card scheduling/, /overwrite or delete vault notes/, /login/]) assert.match(TOOL_PROMPT, limit);
  for (const t of Object.values(TOOLS)) assert.doesNotMatch(t.desc, /not deleted/);
});

test('the student\'s own phrasings count as schedule requests', () => {
  for (const q of ['redo my entire schedule', 'I want to redo my whole schedule: QPacks and Anki until Dec 31, UWorld in January', "I'm wanting to change my schedule",
    'delete all my tasks', 'clear everything after January 5', 'wipe February', 'can you optimize my schedule', 'optimise my whole study plan',
    'I did 3 passages and 150 Anki reviews', 'i finished my anki today', 'log 20 questions', 'get rid of the checkboxes for today', 'just delete the CARS task'])
    assert.ok(isPlanIntent(q), q);
  for (const q of ['I did a passage on osmosis and I do not understand why', 'how do I optimize enzyme yield?', 'what does a phosphatase remove?', 'teach me buffers'])
    assert.ok(!isPlanIntent(q), q);
});

test('app: a redo request gets the plan prompt on the deep model, with a preview, and replaces the whole schedule on Apply', async () => {
  const db = fresh();
  const overdue = add(db, -3, 'Kaplan chapter 3', 'read'), mine = add(db, 1, 'typed by me'), life = add(db, 1, 'Gym', 'life'), beyond = add(db, 40, 'AAMC FL 3', 'fl');
  const doneId = add(db, 0, 'Morning cards', 'anki'); db.prepare("UPDATE plan_item SET done_at='x' WHERE id=?").run(doneId);
  generateMission(db);
  const phases = [{ start: day(0), end: day(2), tasks: [{ label: 'QPack passages', count: 2 }] }, { start: day(3), end: day(5), tasks: [{ label: 'UWorld questions', count: 40 }], weekdays: [0, 1, 2, 3, 4, 5, 6] }];
  const { rc, a, confirm } = await run(db, 'redo my entire schedule: QPacks for 3 days then UWorld', 'redo_schedule', { phases });
  assert.equal(rc.seen[0].model, 'sonnet');
  assert.match(rc.seen[0].system, /PLAN REQUEST/); assert.match(rc.seen[0].system, /redo_schedule/);
  assert.doesNotMatch(rc.seen[0].system, /delete anything/);
  assert.match(a.preview.summary, /New schedule: 6 items over 6 days\. Removed 2 old items/);
  assert.match(a.preview.summary, /1 item after .* kept/);
  assert.equal(row(db, mine).status, 'active', 'preview changes nothing');
  const res = await confirm();
  assert.equal(res.result.added, 6);
  assert.equal(row(db, overdue).status, 'dropped'); assert.equal(row(db, mine).status, 'dropped', 'items with no category are removed too');
  assert.equal(row(db, life).status, 'active'); assert.equal(row(db, beyond).status, 'active'); assert.equal(row(db, doneId).status, 'active');
  assert.equal(getMission(db, S.today()).tasks.filter(t => !t.done).length, 0);
  const today = planToday(db, '/nonexistent');
  assert.deepEqual(today.today.filter(i => !i.done_at).map(i => i.label), ['QPack passages: 2']);
  assert.equal(today.rollovers.length, 0, 'old work does not come back as carried over');
});

test('clear_schedule wipes a range or everything, delete_items removes chosen items and daily tasks', async () => {
  const db = fresh(); generateMission(db);
  const a = add(db, 1, 'A'), b = add(db, 5, 'B'), c = add(db, 9, 'C');
  const range = await run(db, 'delete everything from tomorrow to next week', 'clear_schedule', { from: day(1), to: day(5) });
  assert.match(range.a.preview.summary, /Removed 2 plan items/);
  await range.confirm();
  assert.deepEqual(open(db), [`${day(9)} C`]);
  assert.equal(row(db, a).status, 'dropped'); assert.equal(row(db, b).status, 'dropped');
  assert.throws(() => vet({ tool: 'clear_schedule', args: {} }), /all:true/);

  const task = getMission(db, S.today()).tasks[0];
  assert.ok(task, 'a fresh profile still gets a daily task');
  const del = await run(db, 'delete C and that daily task', 'delete_items', { ids: [c], task_ids: [task.id] });
  const res = await del.confirm();
  assert.deepEqual([res.result.removed, res.result.tasks_removed], [1, 1]);
  assert.ok(!getMission(db, S.today()).tasks.some(t => t.id === task.id));
  await assert.rejects(apply(db, 'delete_items', { ids: [999999] }), /none of those ids/);

  add(db, 2, 'D'); await apply(db, 'clear_schedule', { all: true });
  assert.deepEqual(open(db), []);
});

test('optimize_schedule: preview lists moves and drops, Apply really moves them', async () => {
  const db = fresh();
  S.updateProfile(db, { exam_date: day(45) });
  const late = add(db, -2, 'UWorld 20 Qs', 'uworld');
  const { a, confirm } = await run(db, 'optimize my schedule', 'optimize_schedule', {});
  assert.match(a.preview.summary, /Re-optimized: \d+ moved, \d+ removed/);
  assert.equal(row(db, late).date, day(-2));
  await confirm();
  const after = row(db, late);
  assert.ok(after.date >= day(0) || after.status === 'dropped');
  const read = await TOOLS.reoptimize_preview.run({ db });
  assert.equal(typeof read.moved, 'number'); assert.equal(TOOLS.reoptimize_preview.kind, 'read');
});

test('log_work records what was done: full amounts tick, short amounts are stored as done and leave the plan open', async () => {
  assert.equal(plannedCount('Anki reviews: 150 cards'), 150); assert.equal(plannedCount('UWorld 20 Qs'), 20); assert.equal(plannedCount('Anki: Biology Ch3 — 30 new cards'), 30);
  const db = fresh();
  const pass = add(db, 0, 'QPack passages: 3', 'uworld'), anki = add(db, 0, 'Anki reviews: 200 cards', 'anki');
  const attempts = () => db.prepare('SELECT (SELECT count(*) FROM question_attempt) + (SELECT count(*) FROM flashcard_review) n').get().n;
  const { a, confirm } = await run(db, 'I did 3 passages and 150 Anki reviews', 'log_work', { entries: [
    { label: 'QPack passages', count: 3, item_id: pass }, { label: 'Anki reviews', count: 150, item_id: anki, minutes: 40 }] });
  assert.ok(a.preview.lines.some(l => /Check off: QPack passages: 3/.test(l)));
  assert.equal(row(db, pass).done_at, null);
  await confirm();
  assert.ok(row(db, pass).done_at); assert.equal(row(db, anki).done_at, null);
  assert.ok(db.prepare("SELECT 1 FROM plan_item WHERE label='Logged: Anki reviews: 150' AND done_at IS NOT NULL AND cat='anki'").get());
  const s = db.prepare('SELECT * FROM study_session').get();
  assert.equal(Math.round((Date.parse(s.ended_at) - Date.parse(s.started_at)) / 60000), 40);
  assert.equal(attempts(), 0, 'no invented attempts or reviews');
  await apply(db, 'log_work', { date: day(-1), entries: [{ label: 'CARS passages', count: 2 }] });
  assert.equal(db.prepare("SELECT done_at FROM plan_item WHERE label='Logged: CARS passages: 2'").get().done_at.slice(0, 10), day(-1));
  assert.throws(() => vet({ tool: 'log_work', args: { date: day(1), entries: [{ label: 'x' }] } }), /future/);
  await assert.rejects(apply(db, 'plan_item_done', { id: 999999 }), /no plan item/);
});

test('a fixable tool error goes back to the model instead of reading as a refusal', async () => {
  const db = fresh(); const id = add(db, 1, 'A');
  const rc = fake([act('delete', { id }), act('delete_items', { ids: [id] })]);
  const r = await ask(db, rc, 'delete A from my schedule');
  assert.match(rc.seen[1].prompt, /use delete_items/);
  assert.doesNotMatch(r.text, /Can't do that/);
  assert.equal(r.actions[0].tool, 'delete_items');
});

test('HTTP Apply runs the new tools and deleted items leave Today', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tutorsched-'));
  let reply = '';
  const claude = { run: async o => { o.onText?.(reply); return { text: reply, model: 'm', usage: {} }; }, status: async () => ({}) };
  const app = createApp({ dataDir: dir, vaultDir: dir, claude });
  await new Promise(r => app.server.listen(0, '127.0.0.1', r));
  const call = (method, url, body) => fetch(`http://127.0.0.1:${app.server.address().port}/api${url}`, { method, headers: { 'content-type': 'application/json', 'x-ascend-token': app.token }, body: body && JSON.stringify(body) });
  const chat = async (question, tool, args) => {
    reply = act(tool, args);
    const sse = await (await call('POST', '/tutor', { question, context: { surface: 'app' } })).text();
    const a = JSON.parse(/event: action\ndata: (.*)/.exec(sse)[1]);
    const r = await call('POST', `/tutor/action/${a.id}/confirm`);
    const j = await r.json(); assert.equal(r.status, 200, j.error); return j.result;
  };
  const today = async () => (await (await call('GET', '/plan/today')).json())?.today.map(i => i.label);
  try {
    await chat('redo my whole schedule', 'redo_schedule', { phases: [{ start: day(0), end: day(2), tasks: [{ label: 'QPack passages', count: 2 }] }] });
    assert.deepEqual(await today(), ['QPack passages: 2']);
    await chat('I did 2 passages', 'log_work', { entries: [{ label: 'QPack passages', count: 1 }] });
    assert.deepEqual(await today(), ['QPack passages: 2', 'Logged: QPack passages: 1']);
    await chat('optimize my schedule', 'optimize_schedule', {});
    await chat('delete my whole schedule', 'clear_schedule', { all: true });
    assert.deepEqual(await today(), ['Logged: QPack passages: 1']);
  } finally { app.server.closeAllConnections(); app.server.close(); app.db.close?.(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('many ways of asking to change or log the schedule route to the plan path', () => {
  for (const q of ['change my schedule', 'remove everything on friday', 'get rid of CARS tasks', 'move all anki to mornings', 'start over', 'rebuild my plan',
    'I want to redo my study plan', 'can you reschedule next week', "delete today's tasks", 'I finished 40 uworld questions', 'mark anki done', 'i studied 2 hours of bio',
    'make it lighter this week', "I'm behind, fix my plan", "I'm wanting to change my schedule", 'can we start over', 'lets start fresh', 'im so behind, help me catch up',
    'make today easier', 'this week is too much', 'lighten tomorrow', 'I spent 45 minutes on CARS', 'studied biochem for 3 hours', 'done with anki', 'finished my cars passages',
    'delete it all', 'I want a new schedule', "it's not letting me delete stuff", 'i need less on weekends', 'less anki please', 'I only have 2 hours a day now', 'push everything back a week'])
    assert.ok(isPlanIntent(q), q);
});

test('content questions stay out of the plan path', () => {
  for (const q of ['explain the krebs cycle', 'what is a variable ratio schedule?', 'explain schedules of reinforcement', 'how does the cell start over after mitosis?',
    "I'm behind on understanding acids, can you explain buffers", 'how do I get rid of a phosphate group?', 'do more anki cards help memory?', 'less oxygen means what for glycolysis?',
    'how many hours does the liver store glycogen?', 'I studied this but still do not get why pKa matters', 'start over and explain it again', "what is Le Chatelier's principle"])
    assert.ok(!isPlanIntent(q), q);
});

test('a refusal to a schedule request is retried once with a nudge to use the tools', async () => {
  const db = fresh(); add(db, 0, 'CARS passages: 3');
  const rc = fake(["I’m unable to change your schedule.", act('clear_schedule', { all: true })]);
  const r = await ask(db, rc, 'delete my whole schedule');
  assert.equal(rc.seen.length, 2);
  assert.match(rc.seen[1].prompt, /Do not refuse/);
  assert.equal(r.actions[0].tool, 'clear_schedule');
  assert.doesNotMatch(r.text, /unable/);

  const twice = fake(['I can\'t do that.']); // still refusing: one retry only, and the reply is shown
  const r2 = await ask(db, twice, 'change my schedule');
  assert.equal(twice.seen.length, 2); assert.match(r2.text, /can't/); assert.equal(r2.actions.length, 0);

  const question = fake(['Which Friday do you mean?']); // a clarifying question is not a refusal
  await ask(db, question, 'remove everything on friday'); assert.equal(question.seen.length, 1);
  const lesson = fake(["I can't be sure without the figure."]); // not a schedule request
  await ask(db, lesson, 'explain the krebs cycle'); assert.equal(lesson.seen.length, 1);
});
