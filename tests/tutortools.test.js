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
