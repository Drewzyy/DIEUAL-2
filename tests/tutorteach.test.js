import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../server/db.js';
import { seedCurriculum } from '../server/engine/curriculum.js';
import * as S from '../server/engine/services.js';
import { teachingPlan, teachingPrompt, askTutor, TEACH_RE } from '../server/engine/tutor.js';
import { buildCandidates, generateMission, retestCandidates } from '../server/engine/missions.js';

const fresh = () => { const db = openDb(':memory:'); seedCurriculum(db); return db; };
const u = content => ({ role: 'user', content }), a = content => ({ role: 'assistant', content });

test('teaching requests are detected; ordinary questions are not', () => {
  for (const q of ['Teach me enzyme inhibition', 'why was I wrong on this?', 'Why did I miss this one', 'where did I go wrong', 'Diagnose my misconception and teach the fix.'])
    assert.ok(TEACH_RE.test(q) || /teach/.test(q), q);
  assert.equal(teachingPlan('What is the Km of an enzyme?', []), null);
  assert.equal(teachingPlan('ok thanks', [u('what is pH?'), a('...')]), null);
});

test('ladder: ask first, at most 2 hints, then final; the answer is only allowed at the end', () => {
  const h = [];
  const step = q => { const p = teachingPlan(q, h); h.push(u(q), a('reply')); return p; };
  assert.equal(step('Teach me buffers').stage, 'ask');
  assert.equal(step('I think the pH goes up').stage, 'hint1');
  assert.equal(step('maybe the base consumes H+?').stage, 'hint2');
  const fin = step('still not sure');
  assert.equal(fin.stage, 'final'); assert.equal(fin.hintsGiven, 2);
  assert.equal(teachingPlan('thanks, so what about acids?', h), null, 'after the final turn it is ordinary conversation again');
  assert.equal(teachingPlan('Teach me osmosis', h).stage, 'ask', 'a new teach request restarts the ladder');
});

test('"just tell me" jumps to the final turn and ends the ladder', () => {
  const h = [u('Teach me glycolysis'), a('what do you think?')];
  assert.equal(teachingPlan('Just tell me the answer', h).stage, 'final');
  h.push(u('Just tell me the answer'), a('answer...'));
  assert.equal(teachingPlan('why does that matter?', h), null);
});

test('stage prompts: ask never answers; hints are capped; final = answer + reason + exactly one retrieval question', () => {
  const ask = teachingPrompt({ stage: 'ask' }), fin = teachingPrompt({ stage: 'final' });
  assert.match(ask, /Do NOT explain/); assert.match(ask, /attempt it first/);
  assert.match(teachingPrompt({ stage: 'hint2' }), /2 of 2 \(the last hint\)/);
  assert.match(fin, /state the answer/); assert.match(fin, /exactly ONE retrieval question/); assert.match(fin, /no more hints/i);
  assert.ok(ask.length < 600 && fin.length < 700, 'prompts stay small');
  assert.match(teachingPrompt({ stage: 'ask', needConfidence: true }), /1 \(guess\) to 4 \(certain\)/);
});

test('confidence is requested before the reveal only in practice/exam mode and only when not yet given', () => {
  assert.equal(teachingPlan('Why was I wrong on this question?', [], { mode: 'exam', attempted: true }).needConfidence, true);
  assert.equal(teachingPlan('Why was I wrong on this question?', [], { mode: 'exam', confidence: 4 }).needConfidence, false);
  assert.equal(teachingPlan('Teach me this', [], { screen: 'tutor' }).needConfidence, false);
});

test('askTutor sends the stage protocol to the model, keeps Haiku-sized prompts, and reports the stage', async () => {
  const db = fresh(); const seen = [];
  const runClaude = async o => { seen.push(o); o.onText?.('ok'); return { text: 'ok', usage: {}, model: o.model }; };
  const r1 = await askTutor({ db, vaultDir: '/nonexistent', question: 'Teach me enzyme inhibition', runClaude });
  assert.equal(r1.teaching.stage, 'ask'); assert.match(seen[0].system, /STAGE ask/); assert.ok(seen[0].system.length < 3000);
  assert.equal(seen[0].model, 'haiku');
  const hist = [u('Teach me enzyme inhibition'), a('What do you think?')];
  const r2 = await askTutor({ db, vaultDir: '/nonexistent', question: 'competitive lowers Vmax?', history: hist, runClaude });
  assert.equal(r2.teaching.stage, 'hint1'); assert.match(seen[1].system, /hint 1 of 2/);
  const r3 = await askTutor({ db, vaultDir: '/nonexistent', question: 'What is a Km?', runClaude });
  assert.equal(r3.teaching, null); assert.ok(!/TEACHING PROTOCOL/.test(seen[2].system));
  // a passage-heavy teaching request must not escalate to the deep (Sonnet) tier on its own
  await askTutor({ db, vaultDir: '/nonexistent', question: 'Teach me this: calculate the passage experiment data derive', ctx: { question: 'x'.repeat(500), passage: 'p' }, runClaude });
  assert.equal(seen[3].model, 'haiku');
  assert.ok(db.prepare("SELECT count(*) n FROM tutor_message WHERE context LIKE '%teaching_stage%'").get().n >= 2);
});

// ---- re-test of high-confidence errors via the mission planner ----
const NOW = new Date('2026-12-10T12:00:00Z');
const miss = (db, day, concept, conf, correct = false) => S.recordAttempt(db, { source: 'manual', concept_id: concept, correct, confidence: conf, attempted_at: `${day}T12:00:00Z` });

test('a confident miss becomes a re-test task about a week later, not before', () => {
  const db = fresh();
  miss(db, '2026-12-05', 'enzyme-inhibition', 4); // 5 days ago: not yet
  assert.equal(retestCandidates(db, NOW).length, 0);
  assert.ok(!buildCandidates(db, NOW).candidates.some(c => c.kind === 'retest'));
  miss(db, '2026-12-03', 'operant-conditioning', 3); // 7 days ago: due
  const r = retestCandidates(db, NOW);
  assert.deepEqual(r.map(x => x.concept_id), ['operant-conditioning']);
  assert.match(r[0].reason, /confidence 3\/4 on 2026-12-03/); assert.equal(r[0].kind, 'retest');
  const m = generateMission(db, NOW, { force: true });
  assert.ok(m.tasks.some(t => t.kind === 'retest' && t.concept_id === 'operant-conditioning'), 'planner schedules it in the daily mission');
});

test('low-confidence misses, old ones, and concepts already practiced since are not re-tested', () => {
  const db = fresh();
  miss(db, '2026-12-01', 'enzyme-inhibition', 2); // unsure miss: not a hypercorrection case
  miss(db, '2026-10-01', 'dna-replication', 4); // far past the lookback
  miss(db, '2026-12-01', 'operant-conditioning', 4); miss(db, '2026-12-08', 'operant-conditioning', 3, true); // re-tested already
  assert.equal(retestCandidates(db, NOW).length, 0);
  miss(db, '2026-12-02', 'mendelian-inheritance', 4); // a genuinely due one, and a second concept; cap is 3, oldest first
  miss(db, '2026-12-01', 'transcription', 4); miss(db, '2026-11-30', 'translation', 4); miss(db, '2026-11-29', 'dna-repair', 4);
  assert.deepEqual(retestCandidates(db, NOW).map(x => x.concept_id), ['dna-repair', 'translation', 'transcription']);
});

test('tutor context keeps 12000 chars of page context but never stores passage, figures or highlights', async () => {
  const db = fresh(); let seen = null;
  const runClaude = async o => { seen = o.prompt ?? o.system ?? ''; o.onText?.('ok'); return { text: 'ok', usage: {}, model: o.model }; };
  const big = 'x'.repeat(11000) + 'END-MARK';
  await askTutor({ db, vaultDir: '/nonexistent', question: 'What is a Km?', ctx: { question: big, passage: 'secret passage', figures: ['fig text'], highlights: ['hl text'], screen: 'browser: test' }, runClaude });
  assert.ok(JSON.stringify(seen).includes('END-MARK'), 'text past 4000 chars reaches the prompt');
  const row = db.prepare("SELECT context FROM tutor_message WHERE context IS NOT NULL ORDER BY rowid DESC LIMIT 1").get();
  assert.ok(row && !/secret passage|fig text|hl text|END-MARK/.test(row.context));
});
