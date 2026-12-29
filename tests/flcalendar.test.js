import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../server/db.js';
import { seedCurriculum } from '../server/engine/curriculum.js';
import * as S from '../server/engine/services.js';
import * as P from '../server/engine/calendarPlan.js';
import { buildCandidates, generateMission } from '../server/engine/missions.js';
import { reoptimizePlan, setPlanSettings, uworldPace, uworldFinishBy } from '../server/engine/planReopt.js';

const EXAM = '2027-02-12';
const later = { now: new Date('2027-03-01T00:00:00Z') }; // these records are dated after the real clock
const at = d => new Date(`${d}T17:00:00Z`);
const gap = (a, b) => (Date.parse(b) - Date.parse(a)) / 86400000;
function build(items = [], { from = '2027-01-01', hours = 6 } = {}) {
  const db = openDb(':memory:'); seedCurriculum(db);
  S.updateProfile(db, { exam_date: EXAM, daily_hours: hours, rest_days: [] });
  const insD = db.prepare('INSERT INTO plan_day(date,dow,type,phase,note) VALUES (?,?,?,?,?)');
  for (let d = from; d <= EXAM; d = P.addDays(d, 1)) insD.run(d, 'x', 'STUDY', d === EXAM ? 'exam' : 'p', '');
  items.forEach(([uid, date, label, cat], i) => db.prepare('INSERT INTO plan_item(uid,date,idx,label,cat) VALUES (?,?,?,?,?)').run(uid, date, i, label, cat));
  return db;
}
const dateOf = (db, uid) => db.prepare('SELECT date FROM plan_item WHERE uid=?').get(uid).date;
const miss = (db, source, when, correct = false) => S.recordAttempt(db, { source, correct, confidence: 3, attempted_at: `${when}T18:00:00Z` }, later);

test('full-length dates count back from the exam, 7-10 days apart, around rest days', () => {
  const s = P.fullLengthSlots({ examDate: EXAM, today: '2027-01-01' });
  assert.deepEqual(s, ['2027-01-01', '2027-01-08', '2027-01-15', '2027-01-22', '2027-01-29', '2027-02-05']);
  const rest = P.fullLengthSlots({ examDate: EXAM, today: '2027-01-01', blocked: d => P.dowOf(d) === 5 }); // no Fridays
  assert.equal(rest.at(-1), '2027-02-04');
  for (let i = 1; i < rest.length; i++) assert.ok(gap(rest[i - 1], rest[i]) >= 7 && gap(rest[i - 1], rest[i]) <= 10);
  assert.equal(P.fullLengthSlots({ examDate: EXAM, today: '2027-01-24', lastTaken: '2027-01-24' })[0], '2027-02-05');
});

test('re-planned full-lengths take the counted-back dates, AAMC last, and January does not block them', () => {
  const db = build([['a1', '2027-02-02', 'AAMC FL 1', 'fl'], ['b1', '2027-02-09', 'Blueprint FL 3', 'fl'], ['a2', '2027-02-10', 'AAMC FL 2', 'fl'], ['old', '2027-01-02', 'Blueprint FL 2', 'fl']]);
  const r = reoptimizePlan(db, { now: at('2027-01-10') });
  assert.deepEqual(['old', 'b1', 'a1', 'a2'].map(u => dateOf(db, u)), ['2027-01-15', '2027-01-22', '2027-01-29', '2027-02-05']);
  assert.equal(r.dropped, 0);
  const again = reoptimizePlan(db, { now: at('2027-01-10') });
  assert.equal(again.moved, 0);
  // too few dates left: the third-party sitting is the one dropped
  const late = build([['a1', '2027-02-01', 'AAMC FL 1', 'fl'], ['b1', '2027-02-02', 'Blueprint FL', 'fl']]);
  reoptimizePlan(late, { now: at('2027-01-31') });
  assert.equal(dateOf(late, 'a1'), '2027-02-05');
  assert.equal(late.prepare("SELECT status FROM plan_item WHERE uid='b1'").get().status, 'dropped');
});

test('the mission suggests a full-length on its counted-back date, even when it is longer than a study day', () => {
  const db = build([], { hours: 4 });
  assert.ok(generateMission(db, at('2027-01-29')).tasks.some(t => t.kind === 'full_length'));
  assert.equal(buildCandidates(db, at('2027-01-30')).candidates.some(c => c.kind === 'full_length'), false);
  assert.equal(buildCandidates(db, at('2027-02-07')).candidates.some(c => c.kind === 'full_length'), false);
});

test('the two days after a full-length review that exam and take fewer new questions', () => {
  const db = build();
  S.saveResource(db, { provider: 'UWorld', name: 'QBank', total_items: 1000, completed_items: 100 });
  S.saveExam(db, { taken_on: '2027-01-15', provider: 'Blueprint', name: 'BP FL1' }, later);
  for (let i = 0; i < 9; i++) miss(db, 'blueprint', '2027-01-15');
  miss(db, 'uworld', '2027-01-15'); // not part of the exam
  const normal = buildCandidates(db, at('2027-01-20')).candidates.find(c => c.resource === 'UWorld');
  const day1 = buildCandidates(db, at('2027-01-16')).candidates;
  const rev = day1.find(c => c.kind === 'fl_review');
  assert.equal(rev.question_count, 5); assert.match(rev.title, /BP FL1/); assert.match(rev.reason, /9 question/);
  assert.equal(day1.find(c => c.kind === 'missed_review').question_count, 1);
  assert.ok(day1.find(c => c.resource === 'UWorld').question_count < normal.question_count);
  assert.equal(day1.some(c => c.kind === 'diagnostic' || c.kind === 'remediate'), false);
  assert.equal(buildCandidates(db, at('2027-01-17')).candidates.find(c => c.kind === 'fl_review').question_count, 9);
  assert.equal(buildCandidates(db, at('2027-01-18')).candidates.some(c => c.kind === 'fl_review'), false);
  assert.equal(generateMission(db, at('2027-01-16')).tasks[0].kind, 'fl_review');
});

test('review days hold back half the day in the re-plan and add a review block on the calendar', () => {
  const qs = Array.from({ length: 12 }, (_, i) => [`u${i}`, '2027-01-16', 'UWorld: 40 Qs timed', 'uworld']);
  const db = build([['a1', '2027-01-15', 'AAMC FL 1', 'fl'], ...qs], { from: '2027-01-15' });
  setPlanSettings(db, { hours: [6, 6, 6, 6, 6, 6, 6] });
  const r = reoptimizePlan(db, { now: at('2027-01-15') });
  const fl = dateOf(db, 'a1');
  assert.equal(fl, '2027-02-05');
  for (const d of P.reviewDates(fl, { examDate: EXAM })) assert.ok(r.days.find(x => x.date === d).review_day);
  assert.equal(r.days.find(x => x.date === '2027-01-16').review_day, false);
  const day = { date: '2027-02-06', type: 'STUDY', items: [{ uid: 'x', label: 'UWorld: 20 Qs', cat: 'uworld' }] };
  const ctx = { settings: P.DEFAULT_SETTINGS, dailyHours: 8 };
  const len = b => P.parseNaive(b.end) - P.parseNaive(b.start);
  const plain = P.planDay(day, ctx).blocks, review = P.planDay({ ...day, reviewOf: fl }, ctx).blocks;
  assert.equal(review.length, 2); assert.match(review[1].summary, /Full-length from 2027-02-05/);
  assert.ok(len(review[0]) < len(plain[0]));
});

test('UWorld finish-by: 18 days before the exam by default, limited to 14-21, with a pace warning from stored records', () => {
  const db = build();
  assert.equal(uworldFinishBy(db), '2027-01-25');
  assert.throws(() => setPlanSettings(db, { uworld_finish_by: '2027-02-01' }), /14-21/);
  assert.equal(setPlanSettings(db, { uworld_finish_by: '2027-01-22' }).uworld.finish_by, '2027-01-22');
  setPlanSettings(db, { uworld_finish_by: null });
  assert.equal(uworldPace(db, at('2027-01-16')).status, 'unknown'); // no question total: no invented pace
  S.saveResource(db, { provider: 'UWorld', name: 'QBank', total_items: 200, completed_items: 90 });
  for (let i = 0; i < 4; i++) miss(db, 'uworld', `2027-01-1${3 + i}`);
  const p = uworldPace(db, at('2027-01-16'));
  assert.deepEqual([p.remaining, p.days_left, p.needed_per_day, p.recent_days, p.recent_per_day, p.status], [110, 10, 11, 16, 5.6, 'behind']);
  assert.match(p.warning, /11 questions a day/);
  const task = generateMission(db, at('2027-01-16')).tasks.find(t => t.resource === 'UWorld');
  assert.equal(task.question_count, 11);
  assert.ok(reoptimizePlan(db, { now: at('2027-01-16'), dryRun: true }).warnings.some(w => /UWorld pace/.test(w)));
  S.bumpResource(db, 1, 110);
  assert.equal(uworldPace(db, at('2027-01-16')).status, 'done');
});

test('UWorld pace before the UWorld phase: start date and rate from then, no verdict; manual count counts after', () => {
  const db = build([], { from: '2026-12-24' });
  S.saveResource(db, { provider: 'UWorld', name: 'QBank', total_items: 260 });
  const p = uworldPace(db, at('2026-12-24'));
  assert.deepEqual([p.status, p.warning, p.starts, p.days_left, p.needed_per_day], ['not_started', null, '2027-01-01', 25, 11]);
  assert.match(p.note, /^UWorld starts 2027-01-01: 11 questions a day/);
  const uwTasks = d => buildCandidates(db, at(d)).candidates.filter(t => /^UWorld.*: \d+ questions/.test(t.title)).length;
  assert.equal(uwTasks('2026-12-24'), 0, 'no UWorld task before the UWorld phase');
  assert.equal(uwTasks('2026-12-31'), 0);
  assert.equal(uwTasks('2027-01-01'), 1, 'from the first day of the phase');
  S.bumpResource(db, 1, 120);
  const q = uworldPace(db, at('2027-01-10'));
  assert.deepEqual([q.recent_per_day, q.recent_source, q.needed_per_day, q.status, q.warning], [12, 'manual', 9, 'on_pace', null]);
});

test('before the UWorld phase an expiring UWorld resource adds no question task either; other banks still do', () => {
  const db = build([], { from: '2026-12-24' });
  S.saveResource(db, { provider: 'UWorld', name: 'QBank', total_items: 260, expires_on: '2027-03-01' });
  S.saveResource(db, { provider: 'Invented Bank', name: 'Set', total_items: 90, expires_on: '2027-03-01' });
  const titles = buildCandidates(db, at('2026-12-24')).candidates.map(c => c.title).join('\n');
  assert.doesNotMatch(titles, /UWorld: \d+ questions/);
  assert.match(titles, /Invented Bank: \d+ questions/);
});
