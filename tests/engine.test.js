import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb, MIGRATIONS } from '../server/db.js';
import { seedCurriculum } from '../server/engine/curriculum.js';
import * as S from '../server/engine/services.js';
import { nextState, retrievability, intervalFor, W } from '../server/engine/fsrs.js';
import { generateMission } from '../server/engine/missions.js';
import { syncAnki, ankiSummary, addCard } from '../server/engine/anki.js';
import { indexVault, searchVault, parseFrontmatter, writeNewNote } from '../server/engine/vault.js';
import { routeModel } from '../server/engine/tutor.js';
import { generateQuestion, listGenerated } from '../server/engine/generator.js';

const fresh = () => { const db = openDb(':memory:'); seedCurriculum(db); return db; };

test('migrations are idempotent and curriculum covers all AAMC categories', () => {
  const db = fresh();
  assert.equal(db.prepare('SELECT max(version) v FROM schema_version').get().v, MIGRATIONS.length);
  const ids = db.prepare('SELECT id FROM topic').all().map(r => r.id);
  for (const id of ['1A', '1B', '1C', '1D', '2A', '2B', '2C', '3A', '3B', '4A', '4B', '4C', '4D', '4E', '5A', '5B', '5C', '5D', '5E', '6A', '6B', '6C', '7A', '7B', '7C', '8A', '8B', '8C', '9A', '9B', '10A'])
    assert.ok(ids.includes(id), id);
  assert.equal(seedCurriculum(db), false);
});

test('FSRS: initial stability, R at t=S is 0.9, success grows stability, lapse shrinks it', () => {
  const s0 = nextState(null, 3, 0);
  assert.equal(s0.stability, W[2]);
  assert.ok(Math.abs(retrievability(10, 10) - 0.9) < 1e-9);
  assert.equal(intervalFor(10, 0.9), 10);
  const good = nextState(s0, 3, s0.stability);
  assert.ok(good.stability > s0.stability);
  const lapse = nextState(good, 1, good.stability);
  assert.ok(lapse.stability < good.stability && lapse.difficulty > good.difficulty);
});

test('profile validation rejects bad input', () => {
  const db = fresh();
  assert.throws(() => S.updateProfile(db, { target_score: 600 }), /472-528/);
  assert.throws(() => S.updateProfile(db, { exam_date: '05/01/2027' }), /YYYY/);
  const p = S.updateProfile(db, { exam_date: '2027-04-24', target_score: 520, rest_days: [0] });
  assert.equal(p.target_score, 520); assert.deepEqual(p.rest_days, [0]);
});

test('resource pacing computes questions/day from real dates', () => {
  const db = fresh();
  S.saveResource(db, { provider: 'UWorld', name: 'QBank', total_items: 2900, completed_items: 900, expires_on: '2027-01-10' });
  const [r] = S.listResources(db, new Date('2026-12-01T12:00:00Z'));
  assert.equal(r.remaining, 2000); assert.equal(r.days_left, 40); assert.equal(r.per_day_needed, 50);
  assert.throws(() => S.saveResource(db, { provider: 'x', name: 'y', total_items: 5, completed_items: 9 }), /exceed/);
});

test('resource shows logged questions by provider and bumps completed', () => {
  const db = fresh();
  const id = S.saveResource(db, { provider: 'UWorld', name: 'QBank', total_items: 10, completed_items: 8, start_date: '2026-11-01' });
  S.recordAttempt(db, { source: 'uworld', external_id: 'a', correct: true, attempted_at: '2026-11-02T10:00:00Z' });
  S.recordAttempt(db, { source: 'uworld', external_id: 'a', correct: false, attempted_at: '2026-11-03T10:00:00Z' });
  S.recordAttempt(db, { source: 'uworld', external_id: 'b', correct: true, attempted_at: '2026-10-01T10:00:00Z' });
  S.recordAttempt(db, { source: 'aamc', external_id: 'c', correct: true });
  const [r] = S.listResources(db);
  assert.deepEqual(r.logged, { source: 'uworld', questions: 1, attempts: 2, correct: 1 });
  assert.equal(S.sourceForProvider('Jack Westin'), 'jackwestin'); assert.equal(S.sourceForProvider('Random'), null);
  assert.equal(S.bumpResource(db, id, 5), 10); assert.equal(S.bumpResource(db, id, -3), 7);
  assert.throws(() => S.bumpResource(db, id, 0), /non-zero/);
});

test('missed question lifecycle: open → reviewed → resolved only by later confident correct', () => {
  const db = fresh();
  const miss = S.recordAttempt(db, { source: 'uworld', external_id: 'q1', concept_id: 'enzyme-inhibition', correct: false, confidence: 3, attempted_at: '2026-11-20T10:00:00Z', error_categories: ['conceptual_misunderstanding'] });
  assert.ok(miss.missed_id);
  // correct the next day but miss not yet reviewed -> stays open
  S.recordAttempt(db, { source: 'manual', concept_id: 'enzyme-inhibition', correct: true, confidence: 4, attempted_at: '2026-11-21T10:00:00Z' });
  assert.equal(S.listMissed(db)[0].status, 'open');
  S.reviewMissed(db, miss.missed_id, { why_wrong: 'confused Vmax/Km effects', corrected_understanding: 'competitive raises apparent Km, Vmax unchanged', categories: ['conceptual_misunderstanding', 'data_interpretation'] });
  assert.equal(S.listMissed(db).find(m => m.id === miss.missed_id).status, 'reviewed');
  // same-hour correct doesn't count
  S.recordAttempt(db, { source: 'manual', concept_id: 'enzyme-inhibition', correct: true, confidence: 4, attempted_at: '2026-11-20T11:00:00Z' });
  assert.equal(S.listMissed(db).find(m => m.id === miss.missed_id).status, 'reviewed');
  // low-confidence correct doesn't count
  S.recordAttempt(db, { source: 'manual', concept_id: 'enzyme-inhibition', correct: true, confidence: 2, attempted_at: '2026-11-23T10:00:00Z' });
  assert.equal(S.listMissed(db).find(m => m.id === miss.missed_id).status, 'reviewed');
  S.recordAttempt(db, { source: 'manual', concept_id: 'enzyme-inhibition', correct: true, confidence: 4, attempted_at: '2026-11-24T10:00:00Z' });
  assert.equal(S.listMissed(db).find(m => m.id === miss.missed_id).status, 'resolved');
});

test('guessed-correct answers enter review; duplicate external ids reuse the question record', () => {
  const db = fresh();
  const a = S.recordAttempt(db, { source: 'aamc', external_id: 'SB-12', concept_id: 'titration', correct: true, confidence: 1 });
  assert.ok(a.missed_id);
  const b = S.recordAttempt(db, { source: 'aamc', external_id: 'SB-12', concept_id: 'titration', correct: true, confidence: 4 });
  assert.equal(a.question_id, b.question_id);
  assert.throws(() => S.recordAttempt(db, { source: 'aamc', correct: true, concept_id: 'nope' }), /unknown concept/);
});

test('error patterns and mastery are derived from records', () => {
  const db = fresh();
  for (let i = 0; i < 3; i++) S.recordAttempt(db, { source: 'manual', concept_id: 'electrochemical-cells', correct: false, confidence: 3, error_categories: ['conceptual_misunderstanding'] });
  S.recordAttempt(db, { source: 'manual', concept_id: 'electrochemical-cells', correct: true, confidence: 3 });
  const p = S.errorPatterns(db);
  assert.equal(p.byCategory[0].n, 3);
  assert.equal(p.recurringConcepts[0].misses, 3);
  const m = S.conceptMastery(db).find(c => c.id === 'electrochemical-cells');
  assert.equal(m.n, 4); assert.equal(m.raw_accuracy, 0.25); assert.equal(m.overconfident, 3);
  assert.ok(Math.abs(m.accuracy_smoothed - 2 / 6) < 1e-9);
});

test('exam totals must match section sums; trajectory withholds trend under 3 exams', () => {
  const db = fresh();
  assert.throws(() => S.saveExam(db, { taken_on: '2026-10-01', provider: 'AAMC', total: 510, cp: 127, cars: 127, bb: 127, ps: 127 }), /does not equal/);
  S.saveExam(db, { taken_on: '2026-10-01', provider: 'AAMC', cp: 126, cars: 125, bb: 127, ps: 128 });
  assert.equal(S.examTrajectory(db).enough_data, false);
  S.saveExam(db, { taken_on: '2026-10-15', provider: 'AAMC', total: 509 });
  S.saveExam(db, { taken_on: '2026-10-29', provider: 'AAMC', total: 512 });
  const t = S.examTrajectory(db);
  assert.equal(t.enough_data, true); assert.ok(t.trend_per_30d > 0);
});

test('mission: empty DB yields a diagnostic task with a reason; rest day yields none', () => {
  const db = fresh();
  S.updateProfile(db, { daily_hours: 3, exam_date: '2027-04-24' });
  const m = generateMission(db, new Date('2026-12-01T09:00:00Z'));
  assert.ok(m.tasks.some(t => t.kind === 'diagnostic'));
  assert.ok(m.tasks.every(t => t.reason && t.reason.length > 10));
  S.updateProfile(db, { rest_days: [2] }); // 2026-12-01 is a Tuesday
  const r = generateMission(db, new Date('2026-12-01T09:00:00Z'), { force: true });
  assert.equal(r.tasks.length, 0);
});

test('mission includes missed review and weak concept remediation from data', () => {
  const db = fresh();
  S.updateProfile(db, { daily_hours: 4 });
  for (let i = 0; i < 4; i++) S.recordAttempt(db, { source: 'manual', concept_id: 'gas-laws-and-partial-pressure', correct: i === 0, confidence: 3 });
  const m = generateMission(db, new Date(), { force: true });
  assert.ok(m.tasks.some(t => t.kind === 'missed_review'));
  assert.ok(m.tasks.some(t => t.kind === 'remediate' || t.kind === 'retrieval'));
});

test('XP: dedup by ref and daily cap', () => {
  const db = fresh();
  assert.equal(S.awardXp(db, 'full_length', 60, 'exam:1'), 60);
  assert.equal(S.awardXp(db, 'full_length', 60, 'exam:1'), 0);
  let total = 0; for (let i = 0; i < 50; i++) total += S.awardXp(db, 'correct_confident', 4, `a:${i}`);
  assert.equal(total, 120);
});

// AnkiConnect protocol double: same request/response shape as AnkiConnect v6.
function fakeAnki() {
  const calls = [];
  const cards = [{ cardId: 11, note: 1, deckName: 'MCAT::Biochem', modelName: 'Basic', tags: ['enzyme'], question: '<b>Competitive inhibitor effect on Km?</b>', answer: 'Increases apparent Km', lapses: 5, reps: 9, interval: 3, due: 100, type: 2, queue: 2 }];
  const revs = { 11: [{ id: 1764500000000, ease: 1, ivl: 1, lastIvl: 4, factor: 2300, time: 14000, type: 1 }, { id: 1764580000000, ease: 3, ivl: 3, lastIvl: 1, factor: 2300, time: 8000, type: 1 }] };
  const fetchImpl = async (url, opts) => {
    const { action, params, version } = JSON.parse(opts.body); calls.push(action);
    assert.equal(version, 6);
    const result = { version: 6, findCards: params?.query?.includes('is:due') ? [11] : [11], cardsInfo: cards, getReviewsOfCards: revs, createDeck: 1, canAddNotes: [true], addNote: 999 }[action];
    return { ok: true, json: async () => ({ result, error: result === undefined ? 'unsupported action' : null }) };
  };
  return { fetchImpl, calls };
}

test('Anki sync imports cards + revlog idempotently; summary derives retention', async () => {
  const db = fresh();
  const { AnkiClient } = await import('../server/engine/anki.js');
  const f = fakeAnki(); const client = new AnkiClient('http://x', f.fetchImpl);
  const s1 = await syncAnki(db, client); assert.equal(s1.new_reviews, 2);
  const s2 = await syncAnki(db, client); assert.equal(s2.new_reviews, 0);
  const sum = ankiSummary(db, new Date(1764600000000));
  assert.equal(sum.total, 1); assert.equal(sum.retention_30d, 0.5); assert.equal(sum.due_today, 1);
  assert.equal(sum.leeches.length, 1);
  assert.equal((await addCard(client, { front: 'Q', back: 'A' })).added, true);
  await assert.rejects(addCard(client, { front: '', back: 'A' }));
});

test('vault indexing, search, and no-overwrite note creation', () => {
  const db = fresh();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-'));
  fs.mkdirSync(path.join(dir, 'Biochemistry'));
  fs.writeFileSync(path.join(dir, 'Biochemistry', 'Enzyme Inhibition.md'), '---\nid: c-enzyme-inhibition\nconcept: enzyme-inhibition\nsubject: biochemistry\nverification: verified\naamc: [1A]\n---\n# Enzyme Inhibition\nCompetitive inhibitors raise apparent Km. See [[Michaelis-Menten Kinetics]].');
  assert.deepEqual(indexVault(db, dir), { indexed: 1, changed: 1 });
  assert.deepEqual(indexVault(db, dir), { indexed: 1, changed: 0 });
  const hits = searchVault(db, 'why does a competitive inhibitor change Km?');
  assert.equal(hits[0].title, 'Enzyme Inhibition');
  assert.equal(db.prepare("SELECT verification FROM concept WHERE id='enzyme-inhibition'").get().verification, 'verified');
  assert.throws(() => writeNewNote(dir, 'Biochemistry/Enzyme Inhibition.md', 'x'), /EEXIST/);
  assert.throws(() => writeNewNote(dir, '../evil.md', 'x'), /invalid/);
  assert.deepEqual(parseFrontmatter('---\na: [x, y]\nb:\n  - z\n---\nbody').data, { a: ['x', 'y'], b: ['z'] });
});

test('model routing escalates only for complex questions', () => {
  assert.equal(routeModel('what is a ketone'), 'fast');
  assert.equal(routeModel('why isn\'t this competitive inhibition?'), 'standard');
  assert.equal(routeModel('In the passage experiment, calculate the current through a 5 ohm resistor and explain the graph', { question: 'x' }), 'deep');
});

test('generator stores verified only when blind verifier agrees; key hidden from list', async () => {
  const db = fresh();
  const q = { passage: null, stem: 'An enzyme assay...?', choices: { A: 'a', B: 'b', C: 'c', D: 'd' }, answer: 'B', explanation: 'because', distractor_notes: { A: 'x' } };
  const models = [];
  const mk = verifierAnswer => async ({ system, model }) => {
    models.push(model);
    const payload = system.includes('independent') ? { answer: verifierAnswer, single_best_answer: true, scientific_errors: [], ambiguities: [], reasoning: 'r' } : q;
    return { text: JSON.stringify(payload) };
  };
  const ok = await generateQuestion(db, { concept_id: 'enzyme-inhibition' }, { runClaude: mk('B') });
  assert.deepEqual(models, ['haiku', 'sonnet']); // generate cheap, verify with the stronger model
  assert.equal(ok.status, 'verified');
  const bad = await generateQuestion(db, { concept_id: 'enzyme-inhibition' }, { runClaude: mk('C') });
  assert.equal(bad.status, 'rejected');
  const list = listGenerated(db);
  assert.equal(list.length, 1); assert.equal(list[0].answer, undefined);
});

test('concept guess from page text picks the right concept for typical question stems', async () => {
  const { guessConcepts } = await import('../server/engine/vault.js');
  const db = fresh();
  indexVault(db, path.resolve('vault'));
  const top = t => guessConcepts(db, t)[0]?.id;
  assert.equal(top('A researcher adds compound X to an enzyme assay. Maximum rate unchanged, half-maximal substrate concentration rises. A competitive inhibitor? A noncompetitive inhibitor?'), 'enzyme-inhibition');
  assert.equal(top('A lens with focal length 20 cm forms an image of an object placed 30 cm away. Is the image real or virtual?'), 'geometric-optics-mirrors-and-lenses');
  assert.equal(top('Under operant conditioning, a rat presses a lever more often when the lever press removes a loud noise.'), 'operant-conditioning');
  assert.equal(top('Glucose is converted to pyruvate yielding net 2 ATP and 2 NADH; hexokinase and phosphofructokinase are regulated.'), 'glycolysis');
  assert.deepEqual(guessConcepts(db, 'hi'), []);
  const hl = guessConcepts(db, 'A radioactive isotope has a half-life of 8 days. A sample starts with 80 g of the isotope. What mass of the sample remains after 24 days? The nucleus emits a beta particle.')[0];
  assert.equal(hl.id, 'nuclear-decay-and-half-life');
  assert.equal(hl.subject, 'Physics'); assert.equal(hl.chapter, 'Atomic and Nuclear Phenomena');
});

test('card suggestion: plain card from the page without AI; AI card when allowed', async () => {
  const { suggestCard } = await import('../server/engine/generator.js');
  const q = { stem: 'Light passes from air into glass. Which quantity stays the same?', choices: { A: 'Wavelength', B: 'Speed', C: 'Frequency' }, correct: 'C',
    explanation: 'Correct answer: C. Frequency is set by the source. Speed and wavelength both drop.' };
  assert.deepEqual(await suggestCard(q), { front: q.stem, back: 'C. Frequency · Frequency is set by the source.', source: 'page' });
  const runClaude = async () => ({ text: '{"front":"What stays constant at a boundary?","back":"Frequency"}' });
  assert.equal((await suggestCard(q, { allowAI: true, runClaude })).source, 'ai');
  assert.equal((await suggestCard(q, { allowAI: false, runClaude })).source, 'page'); // page toggle off → never sent to AI
  assert.equal(await suggestCard({}), null);
});

test('guided session orders plan + mission into one day with breaks and no duplicate Anki', async () => {
  const { loadPlan } = await import('../server/engine/plan.js');
  const { buildSession } = await import('../server/engine/session.js');
  const db = fresh();
  S.updateProfile(db, { daily_hours: 6 });
  loadPlan(db, { days: [
    { date: '2026-12-13', dow: 'Sun', type: 'PHASE 1', phase: 'phase1', note: null, items: [{ label: 'Qpack old', cat: 'uworld' }] },
    { date: '2026-12-14', dow: 'Mon', type: 'PHASE 1', phase: 'phase1', note: null, items: [
      { label: 'CARS 3 passages', cat: 'cars' }, { label: 'Qpack 2 timed', cat: 'uworld' }, { label: 'Anki due reviews', cat: 'anki' }, { label: 'Gym', cat: 'life' }] }] });
  db.prepare("INSERT INTO app_meta(key,value) VALUES ('anki_due', ?)").run(JSON.stringify({ count: 40, at: '2026-12-14T08:00:00Z' }));
  const s = buildSession(db, os.tmpdir(), new Date('2026-12-14T15:00:00Z'));
  const stages = s.steps.map(x => x.stage);
  assert.equal(stages[0], 'start');
  assert.equal(stages.at(-1), 'reflect');
  assert.equal(stages.filter(x => x === 'anki').length, 1, 'plan Anki item replaces the generic Anki step');
  assert.ok(stages.indexOf('anki') < stages.indexOf('uworld') && stages.indexOf('uworld') < stages.indexOf('cars'));
  assert.ok(s.steps.some(x => x.title === 'Qpack old' && x.rollover), 'unfinished earlier practice rolls over');
  assert.ok(!s.steps.some(x => x.title === 'Gym'));
  assert.ok(s.steps.every(x => x.script && x.minutes > 0));
  assert.equal(s.anki_due, 40);
  assert.equal(s.done, 0);
});

test('session open-miss count skips confident correct answers', async () => {
  const { buildSession } = await import('../server/engine/session.js');
  const db = fresh();
  S.recordAttempt(db, { source: 'uworld', external_id: 'w', correct: false, confidence: 3, attempted_at: '2026-12-14T10:00:00Z' });
  S.recordAttempt(db, { source: 'uworld', external_id: 'c', correct: true, confidence: 3, attempted_at: '2026-12-14T10:05:00Z' });
  const s = buildSession(db, os.tmpdir(), new Date('2026-12-14T15:00:00Z'));
  assert.equal(s.open_missed, 1);
});

test('question review: 3-day window, archive old misses, mindset and guess saved', () => {
  const db = fresh();
  const now = new Date('2026-12-14T12:00:00Z');
  const old = S.recordAttempt(db, { source: 'uworld', external_id: 'o1', concept_id: 'enzyme-inhibition', correct: false, confidence: 2, attempted_at: '2026-12-05T10:00:00Z' });
  const recent = S.recordAttempt(db, { source: 'uworld', external_id: 'r1', concept_id: 'enzyme-inhibition', correct: false, confidence: 2, attempted_at: '2026-12-13T10:00:00Z' });
  assert.deepEqual(S.listMissed(db, { days: 3, now }).map(m => m.id), [recent.missed_id]);
  assert.equal(S.archiveOldMissed(db, { days: 3, now }).archived, 0, 'a due miss is never archived');
  S.reviewMissed(db, old.missed_id, { why_wrong: 'w', corrected_understanding: 'c', categories: ['content_gap'] });
  assert.equal(S.archiveOldMissed(db, { days: 3, now }).archived, 1);
  assert.equal(S.archiveOldMissed(db, { days: 3, now }).archived, 0);
  assert.deepEqual(S.listMissed(db, { archived: false }).map(m => m.id), [recent.missed_id]);
  assert.equal(S.listMissed(db).length, 2);
  S.reviewMissed(db, recent.missed_id, { mindset: 'rushed the graph', guessed: true });
  const r = S.listMissed(db).find(m => m.id === recent.missed_id);
  assert.equal(r.mindset, 'rushed the graph'); assert.equal(r.guessed, 1);
  assert.ok(old.missed_id);
});

test('extension attempt carries mindset and guessed; a guessed correct answer enters review', async () => {
  const { openDb } = await import('../server/db.js');
  const { recordAttempt, listMissed } = await import('../server/engine/services.js');
  const db = openDb(':memory:');
  const a = recordAttempt(db, { source: 'uworld', correct: false, confidence: 3, mindset: ' rushed ', guessed: false });
  const b = recordAttempt(db, { source: 'uworld', correct: true, confidence: 3, guessed: true });
  const ms = listMissed(db, {});
  const ma = ms.find(m => m.id === a.missed_id), mb = ms.find(m => m.id === b.missed_id);
  assert.equal(ma.mindset, 'rushed'); assert.equal(ma.guessed, 0);
  assert.ok(mb); assert.equal(mb.guessed, 1);
});

test('correct answers enter review as kind correct; a tune-up note resolves them; missions skip them', () => {
  const db = fresh();
  const a = S.recordAttempt(db, { source: 'uworld', external_id: 'c1', concept_id: 'enzyme-inhibition', correct: true, confidence: 4, attempted_at: '2026-12-14T10:00:00Z' });
  const m = S.listMissed(db).find(x => x.id === a.missed_id);
  assert.equal(m.kind, 'correct'); assert.equal(m.status, 'open');
  S.reviewMissed(db, a.missed_id, { strategy_note: 'skip to the graph first', time_note: '95s, target 70s' });
  const r = S.listMissed(db).find(x => x.id === a.missed_id);
  assert.equal(r.status, 'resolved'); assert.equal(r.strategy_note, 'skip to the graph first'); assert.equal(r.time_note, '95s, target 70s');
});

test('attempt stores a paraphrased question summary and fills it on a repeat if empty', async () => {
  const { openDb } = await import('../server/db.js');
  const S = await import('../server/engine/services.js');
  const db = openDb(':memory:');
  S.recordAttempt(db, { source: 'uworld', external_id: 'q1', correct: false });
  S.recordAttempt(db, { source: 'uworld', external_id: 'q1', correct: true, stem_note: 'Half-life of an isotope given decay data' });
  S.recordAttempt(db, { source: 'uworld', external_id: 'q1', correct: true, stem_note: 'other' });
  assert.equal(db.prepare("SELECT stem_note FROM question_record WHERE external_id='q1'").get().stem_note, 'Half-life of an isotope given decay data');
});

test('tracker report: session labels, most-missed topics and cross-exam categories come from stored attempts', async () => {
  const { trackerReport, sessionLabel } = await import('../server/engine/tracker.js');
  assert.equal(sessionLabel('bp', 'BP FL1 2026-06-28 b1 q1'), 'BP FL1');
  assert.equal(sessionLabel('uworld', 'x'), 'UWORLD');
  const db = fresh();
  const empty = trackerReport(db);
  assert.equal(empty.totals.logged, 0);
  assert.deepEqual(empty.most_missed, []);
  const q = db.prepare("INSERT INTO question_record (source, external_id, section, topic_label, created_at) VALUES ('bp', ?, 'CP', 'Enzymes', '2026-06-28') RETURNING id");
  const a = db.prepare("INSERT INTO question_attempt (question_id, attempted_at, correct, confidence, seconds) VALUES (?, '2026-06-28T10:00:00Z', ?, 3, 60)");
  a.run(q.get('BP FL1 2026-06-28 b1 q1').id, 0); a.run(q.get('BP FL1 2026-06-28 b1 q2').id, 0); a.run(q.get('BP FL1 2026-06-28 b1 q3').id, 1);
  const r = trackerReport(db);
  assert.equal(r.totals.logged, 3);
  assert.equal(r.most_missed[0].topic.toUpperCase(), 'ENZYMES');
  assert.equal(r.most_missed[0].missed, 2);
  assert.ok(r.sessions.includes('BP FL1'));
  assert.equal(r.log.length, 3);
  // full lengths view: only FL sessions, a qbank session stays out
  a.run(db.prepare("INSERT INTO question_record (source, external_id, section, created_at) VALUES ('uworld', 'u9', 'BB', '2026-06-29') RETURNING id").get().id, 0);
  const r2 = trackerReport(db);
  assert.deepEqual(r2.full_lengths.sessions, ['BP FL1']);
  assert.equal(r2.full_lengths.categories[0].total, 2);
  assert.ok(r2.sessions.includes('UWORLD'));
});

test('tracker log carries what I said for each question (answers + reasoning sections)', async () => {
  const { trackerReport } = await import('../server/engine/tracker.js');
  const db = fresh();
  const qid = db.prepare("INSERT INTO question_record (source, external_id, section, topic_label, stem_note, created_at) VALUES ('uworld', 'u1', 'BB', 'Enzymes', 'Km question summary', '2026-12-01') RETURNING id").get().id;
  db.prepare("INSERT INTO question_attempt (question_id, attempted_at, correct, confidence, seconds, my_answer, correct_answer, reasoning) VALUES (?, '2026-12-01T10:00:00Z', 0, 2, 90, 'B', 'C', ?)")
    .run(qid, 'My reasoning: Km goes up\nReasoning gap: mixed Km and Vmax\nAAMC logic: competitive keeps Vmax\n528 move: check the y-intercept');
  const e = trackerReport(db).log[0];
  assert.equal(e.my_answer, 'B'); assert.equal(e.correct_answer, 'C'); assert.equal(e.summary, 'Km question summary'); assert.equal(e.confidence, 2);
  assert.deepEqual(e.responses, { mine: 'Km goes up', gap: 'mixed Km and Vmax', aamc: 'competitive keeps Vmax', move: 'check the y-intercept' });
});

test('answer-location patterns learn where answers sit per question type, from logged attempts only', () => {
  const db = fresh();
  const log = (i, loc, correct, extra = {}) => S.recordAttempt(db, { source: 'jackwestin', external_id: `cars${i}`, section: 'CARS', correct, question_type: 'inference', answer_loc: loc, ...extra });
  log(1, 'passage_conclusion', true, { where_note: 'last paragraph restates the claim' });
  log(2, 'passage_conclusion', true); log(3, 'passage_conclusion', false); log(4, 'passage_middle', false); log(5, 'passage_middle', false);
  S.recordAttempt(db, { source: 'jackwestin', external_id: 'x', section: 'CARS', correct: true, question_type: 'not_a_type', answer_loc: 'nowhere' }); // AI junk is dropped, logging still works
  const p = S.answerPatterns(db);
  assert.equal(p.located, 5);
  const g = p.groups.find(x => x.q_type === 'inference' && x.section === 'CARS');
  assert.equal(g.n, 5); assert.equal(g.top, 'passage_conclusion'); assert.equal(g.locations[0].n, 3);
  assert.deepEqual(g.locations[0].notes, ['last paragraph restates the claim']);
  assert.match(g.tip, /passage conclusion first: the answer was there 3\/5/);
  assert.match(g.tip, /passage middle \(0\/2 right\)/);
  assert.equal(S.answerPatterns(db, { q_type: 'detail' }).groups.length, 0);
  const one = fresh(); S.recordAttempt(one, { source: 'manual', correct: true, question_type: 'detail', answer_loc: 'results' });
  assert.equal(S.answerPatterns(one).groups[0].tip, null); // below the minimum sample: no tip
});
