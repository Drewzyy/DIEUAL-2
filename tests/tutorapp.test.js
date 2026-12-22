import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../server/db.js';
import { seedCurriculum } from '../server/engine/curriculum.js';
import * as S from '../server/engine/services.js';
import { teachingPlan, askTutor } from '../server/engine/tutor.js';
import { isPlanIntent } from '../server/engine/tutor-app.js';
import { TOOLS, vet, confirmProposal } from '../server/engine/tutor-tools.js';

const fresh = () => { const db = openDb(':memory:'); seedCurriculum(db); return db; };
const u = content => ({ role: 'user', content }), a = content => ({ role: 'assistant', content });
const act = (tool, args = {}) => `ok\n\`\`\`action\n${JSON.stringify({ tool, args })}\n\`\`\``;
const fake = (replies = ['ok']) => { const seen = []; const fn = async o => { seen.push(o); return { text: replies[Math.min(seen.length - 1, replies.length - 1)], usage: {}, model: o.model }; }; fn.seen = seen; return fn; };
const APP = { surface: 'app' };
const ask = (db, runClaude, question, extra = {}) => askTutor({ db, vaultDir: '/nonexistent', question, ctx: APP, runClaude, toolEnv: { db, vaultDir: '/nonexistent' }, ...extra });
const day = n => new Date(Date.parse(S.today() + 'T00:00:00Z') + n * 864e5).toISOString().slice(0, 10);
const addItem = (db, n, label) => TOOLS.add_plan_item.run({ db }, vet({ tool: 'add_plan_item', args: { date: day(n), label } }).args).id;

test('app: "teach me X" explains in plain language instead of asking first', async () => {
  const db = fresh(), rc = fake();
  const r = await ask(db, rc, 'teach me enzyme inhibition');
  assert.equal(r.teaching, null);
  assert.doesNotMatch(rc.seen[0].system, /Do NOT explain|TEACHING PROTOCOL|Teach in layers/);
  assert.match(rc.seen[0].system, /plain language/); assert.match(rc.seen[0].system, /On the MCAT:/);
  assert.match(rc.seen[0].prompt, /Today: \w+day \d{4}-\d{2}-\d{2}/);
  const r2 = await ask(db, rc, 'so it lowers Vmax?', { history: [u('teach me enzyme inhibition'), a('...')] });
  assert.equal(r2.teaching, null);
});

test('app: why-was-I-wrong keeps the hint ladder, and a later teach/plan/style message leaves it', () => {
  assert.equal(teachingPlan('Why was I wrong on this?', [], APP).stage, 'ask');
  const h = [u('Why was I wrong?'), a('what did you think?')];
  assert.equal(teachingPlan('I picked B', h, APP).stage, 'hint1');
  assert.equal(teachingPlan('teach me osmosis', h, APP), null);
  assert.equal(teachingPlan('move anki to tomorrow', h, APP), null);
  assert.equal(teachingPlan('hmm', h, { ...APP, style: 'simpler' }), null);
  assert.equal(teachingPlan('ok', [...h, u('teach me osmosis'), a('...')], APP), null);
});

test('app: follow-up styles change the prompt; unknown values are ignored', async () => {
  const db = fresh(), rc = fake();
  for (const style of ['simpler', 'example', 'quiz', 'deeper', 'constructor']) await ask(db, rc, 'again please', { ctx: { ...APP, style } });
  assert.match(rc.seen[0].system, /make it simpler/); assert.match(rc.seen[1].system, /new concrete example/);
  assert.match(rc.seen[2].system, /quiz the student/); assert.match(rc.seen[3].system, /go deeper/);
  assert.doesNotMatch(rc.seen[4].system, /FOLLOW-UP|function Object/);
});

test('plan intent: commands match, science questions do not', () => {
  for (const q of ['move uworld to Saturday', 'Can you delete the CARS block?', 'add 20 questions tomorrow', 'reschedule my anki', 'what is on my plan?',
    "I can't study Friday", 'push everything back a day', 'rename that task to CARS x2', 'plan my week', 'skip anki today',
    'today is too much, move uworld to Friday', 'Thursday is packed. Push CARS to Friday', 'can we move uworld to Saturday'])
    assert.ok(isPlanIntent(q), q);
  for (const q of ['teach me schedules of reinforcement', 'what is a variable ratio schedule?', 'why do electrons move through the chain?',
    'what does a phosphatase remove?', 'teach me enzyme inhibition', 'add water to an alkene: what forms?', 'how do plants make ATP?'])
    assert.ok(!isPlanIntent(q), q);
  const h = [u('move uworld to Saturday'), a('proposed'), u('[Applied edit_plan]')];
  assert.ok(isPlanIntent('actually make it Sunday', h));
  assert.ok(!isPlanIntent('what is pH?', h));
});

test('app plan turn after teach-me: date, item ids, deep model, and the edit applies', async () => {
  const db = fresh();
  const id = addItem(db, 0, 'UWorld 20 Qs'), late = addItem(db, -2, 'Kaplan chapter 3');
  const rc = fake([act('edit_plan', { ops: [{ op: 'move', id, date: day(3) }] })]);
  const r = await ask(db, rc, 'move uworld to later this week', { history: [u('teach me buffers'), a('...')] });
  const { system, prompt, model } = rc.seen[0];
  assert.equal(r.teaching, null); assert.equal(r.tier, 'deep'); assert.equal(model, 'sonnet');
  assert.ok(prompt.includes(`<plan today="${S.today()}"`));
  assert.ok(prompt.includes(`"id":${id},`) && prompt.includes(`"id":${late},`));
  assert.match(system, /PLAN REQUEST/); assert.doesNotMatch(system, /On the MCAT:" saying|teaching turn/);
  assert.equal(r.actions.length, 1);
  await confirmProposal({ db }, r.actions[0].id);
  assert.equal(db.prepare('SELECT date FROM plan_item WHERE id=?').get(id).date, day(3));
});

test('app plan turn: lookups stay on the deep model and long plan reads are not cut', async () => {
  const db = fresh();
  let last; for (let i = 0; i < 200; i++) last = addItem(db, i % 40, `Task number ${i} with a fairly long label to fill space`);
  const rc = fake([act('plan_range'), 'done']);
  await ask(db, rc, 'reschedule my plan');
  assert.equal(rc.seen[1].model, 'sonnet');
  assert.doesNotMatch(rc.seen[1].prompt, /\[cut\]/);
  assert.ok(rc.seen[1].prompt.includes(`"id":${last},`));
});

test('edit_plan can change an item that was already moved once', () => {
  const db = fresh(); const id = addItem(db, 0, 'CARS');
  TOOLS.move_plan_items.run({ db }, { moves: [{ id, date: day(1) }] });
  const r = TOOLS.edit_plan.run({ db }, { ops: [{ op: 'move', id, date: day(2) }] });
  assert.equal(r.applied, 1);
});

test('app context includes miss counts and exam scores, never question notes', async () => {
  const db = fresh(), rc = fake();
  S.recordAttempt(db, { source: 'manual', concept_id: 'enzyme-inhibition', correct: false, stem_note: 'SECRET-NOTE', reasoning: 'SECRET-REASON' });
  db.prepare("INSERT INTO exam(taken_on,provider,total,cp,cars,bb,ps,notes) VALUES ('2026-12-01','AAMC',508,127,126,128,127,'SECRET-EXAM')").run();
  await ask(db, rc, 'how am I doing?');
  assert.match(rc.seen[0].prompt, /Missed questions, last 14 days: 1/);
  assert.match(rc.seen[0].prompt, /AAMC: 508/);
  assert.doesNotMatch(rc.seen[0].prompt, /SECRET/);
});

test('without surface (extension) nothing changes', async () => {
  const db = fresh(), rc = fake(); addItem(db, 0, 'UWorld 20 Qs');
  const r = await ask(db, rc, 'Teach me enzyme inhibition', { ctx: {} });
  assert.equal(r.teaching.stage, 'ask'); assert.match(rc.seen[0].system, /Teach in layers[\s\S]*STAGE ask/);
  await ask(db, rc, 'move uworld to Saturday', { ctx: {} });
  const o = rc.seen[1];
  assert.match(o.system, /Teach in layers/); assert.doesNotMatch(o.system, /PLAN REQUEST|plain language/);
  assert.doesNotMatch(o.prompt, /<plan today|Today's plan:/); assert.equal(o.model, 'haiku');
});

test('app: answers to a clarifying question and chains of follow-ups stay in plan mode', async () => {
  const db = fresh(), rc = fake(); addItem(db, 0, 'UWorld 20 Qs');
  await ask(db, rc, 'the first one', { history: [u('move my block to Saturday'), a('Which block do you mean?')] });
  await ask(db, rc, 'no, Monday', { history: [u('move uworld to Saturday'), a('Proposed.'), u('[Applied edit_plan]'), u('actually make it Sunday'), a('Proposed.')] });
  for (const o of rc.seen) { assert.equal(o.model, 'sonnet'); assert.ok(o.prompt.includes('<plan today=')); }
});
