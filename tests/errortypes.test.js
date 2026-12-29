// Miss types read from the student's own words. All note text here is invented.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, MIGRATIONS } from '../server/db.js';
import { seedCurriculum } from '../server/engine/curriculum.js';
import * as S from '../server/engine/services.js';
import { classifyNote, categoryFromLabel, studentNotes, reclassifyMisses, ERROR_CATEGORIES, ERROR_LABELS } from '../server/engine/errorTypes.js';
import { trackerReport } from '../server/engine/tracker.js';
import { SHORT_NOTES, SENTENCE_NOTES } from './fixtures/miss-notes.js';

const fresh = () => { const db = openDb(':memory:'); seedCurriculum(db); return db; };
const typesOf = (db, id) => S.listMissed(db).find(m => m.id === id).categories;
let n = 0;
const miss = (db, reasoning, extra = {}) => S.recordAttempt(db, { source: 'other', external_id: `e${n++}`, correct: false, confidence: 2, reasoning, ...extra });

const CASES = {
  content_gap: ['i didnt know what an isozyme was', 'never learned this', "I haven't studied the kidney yet", 'Forgot which hormone does that', 'content gap',
    'total knowledge gap for me', 'mixed up anabolic with catabolic', 'i didnt understand the concept', 'dint know the term', 'Contnet gap', 'i forogt what ligase does', 'did not know it'],
  logic_reasoning: ['fell for the trap answer', 'my reasoning was off', 'I overthought it', 'i assumed the two things were linked', 'jumped to a conclusion', 'bad logic on my part',
    'picked the one that sounded right', 'had it down to two and changed my answer', 'i confused myself between B and C', 'logic/reasoning', 'i over thinked it', 'i asumed wrong'],
  passage_comprehension: ['the passage said the opposite and i missed it', 'didnt understand the passage', 'skimmed the second paragraph', 'misread the graph', 'passage comprehension',
    'i could not follow what the study did', 'it was right there in the figure', 'pasage comprehention', 'missed the authors point', 'didnt understand what the passage was saying',
    'didnt really get the experiment', 'i looked at the wrong graph'],
  question_comprehension: ["didn't understand what it was asking", 'misread the question', 'i didnt get what the question wanted', 'answered a different question', 'missed the word EXCEPT',
    'question comprehension', 'question comprehjeshtion', 'quesiotn comprehension', 'did not understand the stem', 'confused by the wording', 'didnt undrstand the questoin', 'missread the q',
    'forgot to read the except', 'i didnt see that it said least', 'i misunderstood what they were asking'],
  equation_math: ['forgot the formula', 'messed up the math', 'used the wrong equation', 'unit conversion error', 'calculation mistake', 'didnt know how to solve it', 'equation', 'eqwuaiton',
    'i plugged it in wrong', 'messed up teh calculaton', 'forgot teh formla', 'screwed up the algebra'],
  timing: ['ran out of time', 'i rushed', 'took too long on the passage before', 'spent way too much time', 'timing', 'not enough time so i guessed', 'the time ran out', 'timming'],
  carelessness: ['picked wrong one by accident', 'silly mistake', 'careless', 'calreles sness', 'carless error', 'i misclicked', 'meant to pick B', 'wasnt paying attention', 'i knew it but clicked too fast', 'accidentaly chose A', 'misread the units'],
};
for (const [cat, notes] of Object.entries(CASES)) test(`own-words note reads as ${ERROR_LABELS[cat]}`, () => {
  for (const note of notes) assert.equal(classifyNote(note), cat, note);
});

test('the seven types, and nothing is invented from an empty or vague note', () => {
  assert.equal(ERROR_CATEGORIES.length, 7);
  for (const note of ['', '   ', 'idk', 'i got it wrong', 'confused', 'not sure why', 'i chose C', 'i knew the content', 'it was not careless'])
    assert.equal(classifyNote(note), null, JSON.stringify(note));
});

test('the reason given after the miss outweighs a passing mention, and AI-drafted notes are never read', () => {
  assert.equal(classifyNote('i knew the content but ran out of time'), 'timing');
  assert.equal(classifyNote(studentNotes({ why_wrong: 'silly mistake', reasoning: 'i did not know the term' })), 'carelessness');
  const drafted = 'My reasoning: C looked fine\nReasoning gap: You ran out of time and forgot the formula.\nAAMC logic: content gap\n528 move: careless';
  assert.equal(classifyNote(studentNotes({ reasoning: drafted })), null);
  assert.equal(classifyNote(studentNotes({ reasoning: drafted + '\nNext time: I will read what the question is asking, i misread the question' })), 'question_comprehension');
  // explaining each wrong choice is not a reason; a first-person sentence in it is
  assert.equal(classifyNote(studentNotes({ reasoning: 'Explained (approved, try 1): B is a trap answer. The passage says C.' })), null);
  assert.equal(classifyNote(studentNotes({ reasoning: 'Explained (approved, try 1): B is a trap answer. I forgot the formula.' })), 'equation_math');
});

test('spreadsheet labels, including the ones that used to be dropped', () => {
  for (const [label, cat] of [['Content Gap', 'content_gap'], ['Logic/Reasoning', 'logic_reasoning'], ['Equation/Math', 'equation_math'], ['Calculation', 'equation_math'],
    ['Passage Comprehension', 'passage_comprehension'], ['Question Comprehension', 'question_comprehension'], ['Time', 'timing'], ['Careless/Silly Error', 'carelessness'], ['???', null]])
    assert.equal(categoryFromLabel(label), cat, label);
});

test('a miss logged with only a note is typed on every screen; a picked type is never changed', () => {
  const db = fresh();
  const a = miss(db, 'i ran out of time');
  assert.deepEqual(a.categories, ['timing']); assert.equal(a.needs_reason, false);
  assert.deepEqual(S.errorPatterns(db).byCategory, [{ category: 'timing', n: 1 }]);
  assert.deepEqual(S.weekErrorTypes(db).tags.map(t => t.category), ['timing']);
  assert.deepEqual(trackerReport(db).categories.map(c => c.category), ['timing']);

  const b = miss(db, 'ran out of time', { error_categories: ['content_gap'] });
  assert.deepEqual(typesOf(db, b.missed_id), ['content_gap']);
  S.reviewMissed(db, b.missed_id, { why_wrong: 'silly mistake', categories: ['content_gap'] }); // the form echoes what it shows
  assert.deepEqual(typesOf(db, b.missed_id), ['content_gap']);
  reclassifyMisses(db);
  assert.deepEqual(typesOf(db, b.missed_id), ['content_gap']);

  // a type read from the note follows the note until the student picks one
  S.reviewMissed(db, a.missed_id, { why_wrong: 'actually i misread the question', categories: ['timing'] });
  assert.deepEqual(typesOf(db, a.missed_id), ['question_comprehension']);
  S.reviewMissed(db, a.missed_id, { categories: ['carelessness'] });
  S.reviewMissed(db, a.missed_id, { why_wrong: 'ran out of time', categories: ['carelessness'] });
  assert.deepEqual(typesOf(db, a.missed_id), ['carelessness']);

  const c = miss(db, undefined);
  assert.equal(c.needs_reason, true);
  assert.equal(S.weekErrorTypes(db).needs_reason, 1);
  assert.ok(trackerReport(db).categories.some(x => x.category === 'needs_reason'));
  S.reviewMissed(db, c.missed_id, { categories: ['logic_reasoning'] }); // the one-click picker
  assert.deepEqual(typesOf(db, c.missed_id), ['logic_reasoning']);
  assert.equal(S.weekErrorTypes(db).needs_reason, 0);

  const right = S.recordAttempt(db, { source: 'other', correct: true, confidence: 1, reasoning: 'i didnt know it' });
  assert.deepEqual(right.categories, []); assert.equal(right.needs_reason, false);
});

test('types from earlier versions are read as one of the seven', () => {
  const db = fresh();
  const a = miss(db, undefined);
  for (const c of ['misreading', 'mathematics', 'equation_selection']) db.prepare('INSERT INTO error_classification VALUES (?,?)').run(a.missed_id, c);
  assert.deepEqual(typesOf(db, a.missed_id).sort(), ['equation_math', 'question_comprehension']);
  assert.deepEqual(S.errorPatterns(db).byCategory.map(c => [c.category, c.n]).sort(), [['equation_math', 1], ['question_comprehension', 1]]);
});

test('backfill types old untyped misses from their note, once, leaving old picks and edit times alone', () => {
  assert.ok(MIGRATIONS.some(m => m.includes('ADD COLUMN category_source')));
  const db = fresh();
  const old = miss(db, undefined), picked = miss(db, undefined), blank = miss(db, undefined);
  db.prepare("UPDATE question_attempt SET reasoning='forgot the formula'").run();
  db.prepare("UPDATE question_attempt SET reasoning=NULL WHERE id=(SELECT attempt_id FROM missed_review WHERE id=?)").run(blank.missed_id);
  db.prepare("INSERT INTO error_classification VALUES (?, 'timing')").run(picked.missed_id); // saved before the source column existed
  db.prepare("UPDATE missed_review SET updated_at='2026-01-01T00:00:00.000Z'").run();
  assert.equal(reclassifyMisses(db), 1);
  assert.equal(reclassifyMisses(db), 0);
  assert.deepEqual(typesOf(db, old.missed_id), ['equation_math']);
  assert.deepEqual(typesOf(db, picked.missed_id), ['timing']);
  assert.deepEqual(typesOf(db, blank.missed_id), []);
  assert.deepEqual(db.prepare('SELECT DISTINCT updated_at FROM missed_review').all().map(r => r.updated_at), ['2026-01-01T00:00:00.000Z']);
});

for (const [name, notes] of [['short', SHORT_NOTES], ['sentence', SENTENCE_NOTES]]) test(`at least 85% of the invented ${name} notes are typed correctly`, t => {
  const wrong = notes.filter(([note, cat]) => classifyNote(note) !== cat).map(([note, cat]) => `${note} -> ${classifyNote(note)} (expected ${cat})`);
  t.diagnostic(`${notes.length - wrong.length}/${notes.length} correct`);
  assert.ok((notes.length - wrong.length) / notes.length >= 0.85, wrong.join('\n'));
});

test('first-person patterns, decimals, "idk" and the extra labels', () => {
  for (const [note, cat] of [['I thought enzymes changed delta G', 'content_gap'], ['confused osmolarity with tonicity', 'content_gap'], ['no clue', 'content_gap'],
    ['i got 2.5 but it was 25', 'equation_math'], ['4.5 min on one question', 'timing'], ['1.5 min on it', null], ['idk', null], ['idk the citric acid cycle', 'content_gap'],
    ['eliminated the wrong one', 'logic_reasoning'], ['i guessed', 'logic_reasoning'], ['rushed', 'timing'], ['bubbled the wrong one', 'carelessness'], ["didn't look at the table", 'passage_comprehension']])
    assert.equal(classifyNote(note), cat, note);
  for (const [label, cat] of [['Passage comp', 'passage_comprehension'], ['Passage', 'passage_comprehension'], ['Comprehension', 'passage_comprehension'],
    ['Q comp', 'question_comprehension'], ['Question comp', 'question_comprehension'], ['Silly', 'carelessness']])
    assert.equal(categoryFromLabel(label), cat, label);
});

test('the student\'s other fields are read, and a long time types a miss the words do not', () => {
  for (const k of ['why_wrong', 'reasoning', 'time_note', 'strategy_note'])
    assert.equal(classifyNote(studentNotes({ [k]: 'ran out of time' })), 'timing', k);
  const db = fresh();
  const slow = miss(db, undefined, { seconds: 150 }), quick = miss(db, undefined, { seconds: 149 }), said = miss(db, 'silly mistake', { seconds: 400 });
  assert.deepEqual(slow.categories, ['timing']);
  assert.deepEqual(quick.categories, []);
  assert.deepEqual(said.categories, ['carelessness']);
  assert.equal(db.prepare('SELECT category_source s FROM missed_review WHERE id=?').get(slow.missed_id).s, 'auto');
  S.reviewMissed(db, quick.missed_id, { time_note: 'spent 5 min on this' });
  assert.deepEqual(typesOf(db, quick.missed_id), ['timing']);
});

test('clearing every picked type hands the miss back to the note', () => {
  const db = fresh();
  const a = miss(db, 'silly mistake', { error_categories: ['content_gap'] });
  S.reviewMissed(db, a.missed_id, { categories: [] });
  assert.deepEqual(typesOf(db, a.missed_id), ['carelessness']);
  assert.equal(db.prepare('SELECT category_source s FROM missed_review WHERE id=?').get(a.missed_id).s, 'auto');
  const b = miss(db, undefined, { error_categories: ['timing'] });
  S.reviewMissed(db, b.missed_id, { categories: [] });
  assert.deepEqual(typesOf(db, b.missed_id), []);
  S.reviewMissed(db, b.missed_id, { why_wrong: 'forgot the formula' });
  assert.deepEqual(typesOf(db, b.missed_id), ['equation_math']);
});
