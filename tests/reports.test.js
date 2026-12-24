import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../server/db.js';
import { seedCurriculum } from '../server/engine/curriculum.js';
import * as S from '../server/engine/services.js';
import { buildReport } from '../server/engine/reports.js';
import { startReview, finishReview } from '../server/engine/review.js';

const fresh = () => { const db = openDb(':memory:'); seedCurriculum(db); return db; };
const NOW = new Date('2026-12-03T15:00:00Z'); // week = Nov 27 - Dec 3, previous week = Nov 20 - Nov 26
const at = (day, h = 12) => `${day}T${String(h).padStart(2, '0')}:00:00Z`;
const att = (db, day, concept, correct, extra = {}) => S.recordAttempt(db, { source: 'manual', concept_id: concept, correct, confidence: extra.confidence ?? 3, seconds: extra.seconds, attempted_at: at(day, extra.h), error_categories: extra.cats });

test('empty database: every section says what is missing and nothing is invented', () => {
  const r = buildReport(fresh(), { now: NOW });
  assert.equal(r.enough_data, false); assert.ok(r.summary_note);
  assert.equal(r.questions.n, 0); assert.equal(r.questions.accuracy, null); assert.equal(r.questions.delta, null); assert.match(r.questions.note, /Only 0 questions/);
  assert.equal(r.time.any, false); assert.equal(r.plan.pct, null); assert.match(r.plan.note, /No plan imported/);
  assert.equal(r.anki.retention, null); assert.match(r.anki.note, /No Anki/);
  assert.deepEqual(r.concepts.improving, []); assert.match(r.concepts.note, /Not enough/);
  assert.match(r.full_lengths.note, /No full-length/);
  assert.equal(r.questions.weekly.length, 8);
  assert.throws(() => buildReport(fresh(), { period: 'year' }), /week or month/);
  assert.throws(() => buildReport(fresh(), { end: 'nope' }), /YYYY/);
});

test('questions: accuracy by section and week, trend vs previous period, and the minimum-sample rule', () => {
  const db = fresh();
  // previous week: 10 on BB (enzyme-inhibition), 4 correct. This week: 10 on BB, 7 correct; 5 on PS (operant-conditioning), 5 correct
  for (let i = 0; i < 10; i++) att(db, '2026-11-22', 'enzyme-inhibition', i < 4, { seconds: 60 });
  for (let i = 0; i < 10; i++) att(db, '2026-12-01', 'enzyme-inhibition', i < 7, { seconds: 90 });
  for (let i = 0; i < 5; i++) att(db, '2026-12-02', 'operant-conditioning', true, { seconds: 30 });
  const r = buildReport(db, { now: NOW }), q = r.questions;
  assert.equal(q.n, 15); assert.equal(q.k, 12); assert.ok(Math.abs(q.accuracy - 0.8) < 1e-9);
  assert.equal(q.prev.n, 10); assert.ok(Math.abs(q.delta - (0.8 - 0.4)) < 1e-9);
  const bb = q.by_section.find(s => s.section === 'BB'), ps = q.by_section.find(s => s.section === 'PS');
  assert.equal(bb.n, 10); assert.ok(Math.abs(bb.delta - 0.3) < 1e-9); assert.equal(bb.avg_seconds, 90);
  assert.equal(ps.n, 5); assert.equal(ps.delta, null, 'PS has no previous attempts, so no delta');
  const last = q.weekly.at(-1), before = q.weekly.at(-2);
  assert.equal(last.n, 15); assert.equal(before.n, 10); assert.equal(last.by_section.PS.n, 5);
  assert.equal(r.time.question_minutes, Math.round((10 * 90 + 5 * 30) / 60));
  // month covers both weeks, previous 30 days empty
  const m = buildReport(db, { period: 'month', now: NOW });
  assert.equal(m.questions.n, 25); assert.equal(m.questions.delta, null); assert.match(m.questions.note, /previous period/);
  // an earlier window via `end`
  assert.equal(buildReport(db, { end: '2026-11-26', now: NOW }).questions.n, 10);
});

test('time studied: focus sessions, no summing of overlapping measures', () => {
  const db = fresh();
  S.saveSession(db, { started_at: at('2026-12-02', 9), ended_at: at('2026-12-02', 9).replace('09:00', '09:45'), completed: true });
  S.saveSession(db, { started_at: at('2026-11-25', 9), ended_at: at('2026-11-25', 9).replace('09:00', '09:30'), completed: true });
  S.saveSession(db, { started_at: at('2026-12-02', 14) }); // never ended: not counted
  const t = buildReport(db, { now: NOW }).time;
  assert.equal(t.focus_minutes, 45); assert.equal(t.prev_focus_minutes, 30); assert.equal(t.focus_sessions, 1); assert.equal(t.any, true);
  assert.equal(t.total_minutes, undefined);
});

test('plan completion counts only scheduled, non-life items in the period', () => {
  const db = fresh();
  db.exec(`INSERT INTO plan_day(date,dow,type,phase) VALUES ('2026-12-01','Tue','study','P1'),('2026-12-02','Wed','study','P1'),('2026-11-25','Wed','study','P1')`);
  const ins = db.prepare('INSERT INTO plan_item(uid,date,idx,label,cat,done_at) VALUES (?,?,?,?,?,?)');
  ins.run('a', '2026-12-01', 0, 'one', 'anki', '2026-12-01T10:00:00Z'); ins.run('b', '2026-12-01', 1, 'two', 'uworld', null);
  ins.run('c', '2026-12-02', 0, 'three', 'cars', '2026-12-02T10:00:00Z'); ins.run('d', '2026-12-02', 1, 'lunch', 'life', null);
  ins.run('e', '2026-11-25', 0, 'prev', 'cars', '2026-11-25T10:00:00Z');
  const p = buildReport(db, { now: NOW }).plan;
  assert.equal(p.total, 3); assert.equal(p.done, 2); assert.ok(Math.abs(p.pct - 2 / 3) < 1e-9); assert.equal(p.prev.total, 1); assert.equal(p.note, null);
});

test('Anki retention: review answers only, with a minimum sample', () => {
  const db = fresh();
  const ins = db.prepare('INSERT INTO flashcard_review(anki_review_id,anki_card_id,reviewed_at,ease,review_type,time_ms) VALUES (?,?,?,?,?,?)');
  let id = 1;
  for (let i = 0; i < 30; i++) ins.run(id++, 1, at('2026-12-01'), i < 27 ? 3 : 1, 1, 8000); // 27/30 = 90%
  for (let i = 0; i < 25; i++) ins.run(id++, 1, at('2026-11-24'), i < 20 ? 3 : 1, 1, 8000); // 80%
  ins.run(id++, 1, at('2026-12-01'), 1, 0, 8000); // learning step: excluded from retention
  const a = buildReport(db, { now: NOW }).anki;
  assert.equal(a.n, 30); assert.ok(Math.abs(a.retention - 0.9) < 1e-9); assert.ok(Math.abs(a.delta - 0.1) < 1e-9); assert.equal(a.reviews_all_types, 31);
  assert.equal(a.weekly.at(-1).n, 30); assert.equal(a.note, null);
  const db2 = fresh(); ins.run; db2.prepare('INSERT INTO flashcard_review(anki_review_id,anki_card_id,reviewed_at,ease,review_type) VALUES (1,1,?,3,1)').run(at('2026-12-01'));
  assert.match(buildReport(db2, { now: NOW }).anki.note, /Only 1 review/);
});

test('error categories shift between periods; undiagnosed misses are called out, not guessed', () => {
  const db = fresh();
  att(db, '2026-11-22', 'enzyme-inhibition', false, { cats: ['content_gap'] }); att(db, '2026-11-23', 'enzyme-inhibition', false, { cats: ['content_gap'] });
  att(db, '2026-12-01', 'enzyme-inhibition', false, { cats: ['timing'] }); att(db, '2026-12-02', 'enzyme-inhibition', false, { cats: ['timing', 'content_gap'] });
  att(db, '2026-12-02', 'enzyme-inhibition', false); // undiagnosed
  const e = buildReport(db, { now: NOW }).errors;
  const t = e.categories.find(c => c.category === 'timing'), g = e.categories.find(c => c.category === 'content_gap');
  assert.deepEqual([t.n, t.prev_n, t.delta], [2, 0, 2]); assert.deepEqual([g.n, g.prev_n, g.delta], [1, 2, -1]);
  assert.equal(e.categories[0].category, 'timing'); assert.equal(e.undiagnosed_in_period, 1);
  const none = buildReport(fresh(), { now: NOW }).errors; assert.equal(none.categories.length, 0);
});

test('concepts are classified improving / stagnating / declining from attempts, with concept_state recall alongside', () => {
  const db = fresh();
  // earlier history (before Nov 27), then this week
  const hist = (day, c, pattern) => pattern.forEach(ok => att(db, day, c, ok));
  hist('2026-11-10', 'enzyme-inhibition', [false, false, false, true]); hist('2026-12-01', 'enzyme-inhibition', [true, true, true, true]);     // 25% -> 100% improving
  hist('2026-11-10', 'operant-conditioning', [true, true, true, true]); hist('2026-12-01', 'operant-conditioning', [false, false, true, false]); // 100% -> 25% declining
  hist('2026-11-10', 'mendelian-inheritance', [true, false, true, false]); hist('2026-12-01', 'mendelian-inheritance', [true, false, false, true]); // 50% -> 50% stagnating, stuck_low
  hist('2026-12-01', 'dna-replication', [true, true]); // no earlier attempts: not classified
  const c = buildReport(db, { now: NOW }).concepts;
  assert.deepEqual(c.improving.map(x => x.concept_id), ['enzyme-inhibition']);
  assert.deepEqual(c.declining.map(x => x.concept_id), ['operant-conditioning']);
  assert.deepEqual(c.stagnating.map(x => x.concept_id), ['mendelian-inheritance']);
  assert.equal(c.stagnating[0].stuck_low, true); assert.equal(c.classified, 3); assert.equal(c.insufficient, 1);
  assert.ok(c.improving[0].recall > 0 && c.improving[0].recall <= 1, 'recall comes from concept_state');
  assert.equal(c.note, null);
});

test('full-length scores: in-period list and change vs the previous exam', () => {
  const db = fresh();
  S.saveExam(db, { taken_on: '2026-11-01', provider: 'AAMC', name: 'FL1', total: 500 });
  S.saveExam(db, { taken_on: '2026-12-02', provider: 'AAMC', name: 'FL2', total: 507, cp: 126, cars: 125, bb: 128, ps: 128 });
  const f = buildReport(db, { now: NOW }).full_lengths;
  assert.equal(f.in_period.length, 1); assert.deepEqual(f.latest_delta, { total: 7, from: '2026-11-01', from_total: 500 }); assert.equal(f.note, null);
  const old = buildReport(db, { end: '2026-11-20', now: NOW }).full_lengths;
  assert.equal(old.in_period.length, 0); assert.match(old.note, /No full-length in this period/);
});

test('performance view: accuracy by topic with sample flag, and full-length totals over time', () => {
  const db = fresh();
  for (let i = 0; i < 6; i++) att(db, '2026-12-01', 'enzyme-inhibition', i < 3);
  att(db, '2026-12-02', 'operant-conditioning', true);
  const q = buildReport(db, { now: NOW }).questions;
  const enz = q.by_topic.find(t => t.n === 6), op = q.by_topic.find(t => t.n === 1);
  assert.ok(enz && op, 'both topics listed'); assert.equal(enz.section, 'BB'); assert.equal(enz.k, 3); assert.equal(enz.enough, true); assert.equal(op.enough, false);
  assert.equal(q.by_topic[0], enz, 'sorted by volume');
  db.prepare("INSERT INTO exam (taken_on, provider, name, total) VALUES ('2026-11-01','AAMC','FL1',500),('2026-11-20','AAMC','FL2',506),('2026-11-25','AAMC','FL3',NULL)").run();
  const fl = buildReport(db, { now: NOW }).full_lengths;
  assert.deepEqual(fl.series.map(e => e.total), [500, 506], 'only scored exams, oldest first');
});

// ---------- three invented weeks, every card checked against its own tally of the seeded rows ----------
// W0 = Nov 13-19, W1 = Nov 20-26 (previous), W2 = Nov 27 - Dec 3 (current). [n, correct] per group per week.
const DAY = i => new Date(Date.UTC(2026, 10, 13 + i, 12)).toISOString().slice(0, 10); // 0 = Nov 13
const GROUPS = [
  { key: 'enz', concept: 'enzyme-inhibition', section: 'BB', weeks: [[30, 15], [15, 6], [20, 15]] },
  { key: 'op', concept: 'operant-conditioning', section: 'PS', weeks: [[15, 8], [5, 4], [12, 6]] },
  { key: 'men', concept: 'mendelian-inheritance', section: 'BB', weeks: [[0, 0], [4, 2], [5, 4]] }, // 4 before: no delta
  { key: 'dna', concept: 'dna-replication', section: 'BB', weeks: [[4, 1], [6, 3], [4, 4]] },       // 4 now: not enough
  { key: 'optics', label: ['Optics', 'optics ', 'OPTICS'], section: 'CP', weeks: [[0, 0], [8, 4], [7, 3]] },
  { key: 'kin', label: ['Kinematics'], section: 'CP', weeks: [[0, 0], [5, 2], [0, 0]] },            // previous week only
  { key: 'na', label: ['N/A', 'na', ' '], section: 'CARS', weeks: [[0, 0], [0, 0], [3, 1]] },       // placeholder = untagged
  { key: 'bare', section: 'CP', weeks: [[0, 0], [3, 3], [4, 2]] },
];
const span = (from, to) => r => r.day >= from && r.day <= to;
const CUR = ['2026-11-27', '2026-12-03'], PREV = ['2026-11-20', '2026-11-26'];
const tally = rows => { let k = 0; for (const r of rows) if (r.ok) k++; return { n: rows.length, k, accuracy: rows.length ? k / rows.length : null }; };
const near = (a, b, msg) => b == null ? assert.equal(a, null, msg) : assert.ok(Math.abs(a - b) < 1e-9, `${msg}: ${a} != ${b}`);
const middle = v => { const s = [...v].sort((a, b) => a - b), m = s.length >> 1; return !s.length ? null : s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2); };

// 09:00Z is the same calendar day from UTC-9 to UTC+14, and `end` pins the window, so the tally holds in any of those zones
const morning = day => at(day, 9);

function seed() {
  const db = fresh(), rows = [];
  for (const g of GROUPS) g.weeks.forEach(([n, k], w) => { for (let i = 0; i < n; i++) rows.push({ g, day: DAY(w * 7 + (i % 7)), ok: i < k, seconds: i % 9 === 8 ? null : 40 + (i * 7) % 60, i }); });
  rows.sort((a, b) => a.day.localeCompare(b.day));
  for (const r of rows) {
    const out = S.recordAttempt(db, { source: 'manual', concept_id: r.g.concept, section: r.g.concept ? undefined : r.g.section, correct: r.ok, confidence: 3, seconds: r.seconds ?? undefined, attempted_at: morning(r.day) });
    r.id = out.attempt_id ?? db.prepare('SELECT max(id) id FROM question_attempt').get().id;
    if (r.g.label) db.prepare('UPDATE question_record SET topic_label=? WHERE id=(SELECT question_id FROM question_attempt WHERE id=?)').run(r.g.label[r.i % r.g.label.length], r.id);
  }
  return { db, rows };
}

test('three weeks of data: every weekly report number matches an independent tally', () => {
  const { db, rows } = seed();
  const miss = id => db.prepare('SELECT id FROM missed_review WHERE attempt_id=?').get(id).id;
  const classify = (r, c) => db.prepare('INSERT INTO error_classification VALUES (?,?)').run(miss(r.id), c);
  const wrongNow = rows.filter(r => !r.ok && span(...CUR)(r)), wrongPrev = rows.filter(r => !r.ok && span(...PREV)(r));
  wrongNow.slice(0, 6).forEach(r => classify(r, 'timing')); wrongNow.slice(6, 8).forEach(r => classify(r, 'content_gap'));
  wrongPrev.slice(0, 5).forEach(r => classify(r, 'content_gap'));

  // focus blocks: [day, minutes, finished]. The stopped one must not count.
  const blocks = [['2026-11-20', 25, true], ['2026-11-26', 50, true], ['2026-11-27', 25, true], ['2026-12-01', 50, true], ['2026-12-03', 30, true], ['2026-12-02', 17, false]];
  for (const [day, m, done] of blocks) S.saveSession(db, { started_at: morning(day), ended_at: new Date(Date.parse(morning(day)) + m * 60000).toISOString(), completed: done });
  const anki = db.prepare('INSERT INTO flashcard_review(anki_review_id,anki_card_id,reviewed_at,ease,review_type,time_ms) VALUES (?,?,?,?,1,?)');
  let rid = 1;
  for (const [day, n, passed] of [['2026-11-22', 25, 20], ['2026-12-01', 40, 34]]) for (let i = 0; i < n; i++) anki.run(rid++, 1, morning(day), i < passed ? 3 : 1, 9000);
  db.exec(`INSERT INTO plan_day(date,dow,type,phase) VALUES ('2026-11-24','Tue','study','P1'),('2026-12-01','Tue','study','P1')`);
  const item = db.prepare('INSERT INTO plan_item(uid,date,idx,label,cat,done_at) VALUES (?,?,?,?,?,?)');
  for (let i = 0; i < 4; i++) item.run('p' + i, '2026-11-24', i, 'x', 'cars', i < 1 ? morning('2026-11-24') : null);
  for (let i = 0; i < 5; i++) item.run('c' + i, '2026-12-01', i, 'x', 'cars', i < 3 ? morning('2026-12-01') : null);
  for (const [d, total] of [['2026-11-14', 498], ['2026-11-22', 503], ['2026-12-01', 508]]) S.saveExam(db, { taken_on: d, provider: 'AAMC', name: d, total });

  const r = buildReport(db, { end: CUR[1], now: NOW }), q = r.questions;
  const A = rows.filter(span(...CUR)), P = rows.filter(span(...PREV)), a = tally(A), p = tally(P);
  // hand counts, so a shared mistake in the tally cannot pass
  assert.deepEqual([rows.length, a.n, a.k, p.n, p.k], [150, 55, 35, 46, 24]);
  assert.deepEqual([q.n, q.k, q.prev.n, q.prev.k], [a.n, a.k, p.n, p.k]);
  near(q.accuracy, a.accuracy, 'accuracy'); near(q.delta, a.accuracy - p.accuracy, 'delta'); assert.equal(q.note, null); assert.equal(r.enough_data, true);

  const delta = (x, y) => x.n >= 5 && y.n >= 5 ? x.accuracy - y.accuracy : null;
  assert.deepEqual(q.by_section.map(s => s.section), ['BB', 'CARS', 'CP', 'PS']);
  for (const s of q.by_section) {
    const mine = A.filter(x => x.g.section === s.section), x = tally(mine), y = tally(P.filter(z => z.g.section === s.section)), t = mine.filter(z => z.seconds);
    assert.deepEqual([s.n, s.k, s.prev_n], [x.n, x.k, y.n], s.section); near(s.delta, delta(x, y), s.section + ' delta'); near(s.prev_accuracy, y.accuracy, s.section);
    near(s.avg_seconds, t.reduce((v, z) => v + z.seconds, 0) / t.length, s.section + ' seconds');
  }

  const conceptTopic = db.prepare('SELECT t.name FROM concept c JOIN topic t ON t.id=c.topic_id WHERE c.id=?');
  const topicOf = x => x.g.concept ? conceptTopic.get(x.g.concept).name : x.g.key === 'optics' ? 'optics' : x.g.key === 'kin' ? 'kinematics' : null;
  const expected = new Map();
  for (const [list, side] of [[A, 'cur'], [P, 'prev']]) for (const x of list) { const t = topicOf(x)?.toLowerCase(); if (!t) continue;
    if (!expected.has(t)) expected.set(t, { cur: [], prev: [] }); expected.get(t)[side].push(x); }
  const shown = [...expected].filter(([, v]) => v.cur.length);
  assert.deepEqual(q.by_topic.map(t => t.topic.toLowerCase()).sort(), shown.map(([t]) => t).sort(), 'one row per topic, none for placeholders or last week only');
  for (const t of q.by_topic) { const v = expected.get(t.topic.toLowerCase()), x = tally(v.cur), y = tally(v.prev);
    assert.deepEqual([t.n, t.k, t.prev_n, t.enough], [x.n, x.k, y.n, x.n >= 5], t.topic); near(t.delta, delta(x, y), t.topic); near(t.accuracy, x.accuracy, t.topic); }
  assert.equal(q.untagged, A.filter(x => !topicOf(x)).length); assert.equal(q.untagged, 7);

  const starts = ['2026-10-09', '2026-10-16', '2026-10-23', '2026-10-30', '2026-11-06', '2026-11-13', '2026-11-20', '2026-11-27'];
  const ends = ['2026-10-15', '2026-10-22', '2026-10-29', '2026-11-05', '2026-11-12', '2026-11-19', '2026-11-26', '2026-12-03'];
  assert.deepEqual(q.weekly.map(w => [w.start, w.end]), starts.map((s, i) => [s, ends[i]]));
  assert.deepEqual(q.weekly.map(w => w.n), [0, 0, 0, 0, 0, 49, 46, 55]);
  for (const w of q.weekly) { const mine = rows.filter(span(w.start, w.end)), x = tally(mine);
    assert.deepEqual([w.n, w.k], [x.n, x.k], w.start); near(w.accuracy, x.accuracy, w.start);
    assert.deepEqual(Object.keys(w.by_section), [...new Set(mine.map(z => z.g.section))].sort());
    for (const [sec, v] of Object.entries(w.by_section)) assert.deepEqual([v.n, v.k], (t => [t.n, t.k])(tally(mine.filter(z => z.g.section === sec)))); }

  const mins = list => Math.round(list.reduce((v, x) => v + (x.seconds || 0), 0) / 60);
  assert.deepEqual([r.time.focus_minutes, r.time.prev_focus_minutes, r.time.focus_sessions], [105, 75, 3]);
  assert.deepEqual([r.time.question_minutes, r.time.prev_question_minutes], [mins(A), mins(P)]);
  assert.deepEqual([r.time.anki_minutes, r.time.prev_anki_minutes], [6, 4]); // 40 x 9 s, 25 x 9 s
  assert.deepEqual([r.plan.done, r.plan.total, r.plan.prev.done, r.plan.prev.total], [3, 5, 1, 4]);
  assert.deepEqual([r.anki.n, r.anki.passed, r.anki.prev.n, r.anki.prev.passed], [40, 34, 25, 20]); near(r.anki.delta, 34 / 40 - 20 / 25, 'anki');
  assert.deepEqual(r.errors.categories.map(c => [c.category, c.n, c.prev_n, c.delta]), [['timing', 6, 0, 6], ['content_gap', 2, 5, -3]]);
  assert.equal(r.errors.undiagnosed_in_period, wrongNow.length - 8, 'correct answers are not misses');

  let classified = 0, insufficient = 0; const trends = {};
  for (const g of GROUPS.filter(x => x.concept)) {
    const now = rows.filter(x => x.g === g && x.day >= CUR[0]), before = rows.filter(x => x.g === g && x.day < CUR[0]);
    if (now.length < 2 || before.length < 2) { insufficient++; continue; }
    classified++; const d = tally(now).accuracy - tally(before).accuracy;
    trends[g.concept] = d >= 0.15 ? 'improving' : d <= -0.15 ? 'declining' : 'stagnating';
  }
  assert.deepEqual([r.concepts.classified, r.concepts.insufficient], [classified, insufficient]);
  for (const t of ['improving', 'stagnating', 'declining']) assert.deepEqual(r.concepts[t].map(c => c.concept_id).sort(), Object.keys(trends).filter(c => trends[c] === t).sort(), t);

  assert.deepEqual(r.full_lengths.series.map(e => e.total), [498, 503, 508]);
  assert.deepEqual(r.full_lengths.in_period.map(e => e.total), [508]);
  assert.deepEqual(r.full_lengths.latest_delta, { total: 5, from: '2026-11-22', from_total: 503 });
});

test('a past window does not show full-lengths taken after it ended', () => {
  const db = fresh();
  S.saveExam(db, { taken_on: '2026-11-01', provider: 'AAMC', total: 500 });
  S.saveExam(db, { taken_on: '2026-12-02', provider: 'AAMC', total: 507 });
  const f = buildReport(db, { end: '2026-11-20', now: NOW }).full_lengths;
  assert.deepEqual(f.series.map(e => e.total), [500]); assert.equal(f.recent.length, 1); assert.match(f.note, /most recent was 2026-11-01/);
});

test('review time: finished reviews only, count, total minutes, median and understood, against the period before', () => {
  const empty = buildReport(fresh(), { now: NOW }).review_time;
  assert.deepEqual(empty, { n: 0, minutes: 0, median_seconds: null, understood: { yes: 0, partly: 0, no: 0 }, prev: { n: 0, minutes: 0, median_seconds: null, understood: { yes: 0, partly: 0, no: 0 } } });
  const { db, rows } = seed(), seeded = [];
  const review = (end, seconds, understood) => {
    const start = new Date(Date.parse(end) - seconds * 1000);
    const { id } = startReview(db, rows[seeded.length].id, { now: start });
    finishReview(db, id, { understood, now: new Date(end) }); seeded.push({ day: end.slice(0, 10), seconds, understood });
  };
  const U = ['yes', 'partly', 'no'];
  [95, 240, 61, 180, 33, 300, 120, 75, 410, 52, 199, 88].forEach((s, i) => review(morning(DAY(14 + i % 7)), s, U[(i * i + i) % 3])); // 12 this week (even count)
  [100, 20, 260, 45, 130, 90, 70].forEach((s, i) => review(morning(DAY(7 + i)), s, U[i % 3]));                                        // 7 the week before (odd)
  review(morning('2026-11-27'), 86400, 'no'); // starts Nov 26, ends Nov 27: counts in the week it finished
  startReview(db, rows[40].id, { now: new Date(morning('2026-12-02')) }); // never finished: not counted
  review(morning('2026-11-15'), 500, 'yes'); // older than both weeks

  const rt = buildReport(db, { end: CUR[1], now: NOW }).review_time;
  for (const [got, range] of [[rt, CUR], [rt.prev, PREV]]) {
    const mine = seeded.filter(span(...range));
    assert.equal(got.n, mine.length); assert.equal(got.minutes, Math.round(mine.reduce((v, x) => v + x.seconds, 0) / 60));
    assert.equal(got.median_seconds, middle(mine.map(x => x.seconds)));
    assert.deepEqual(got.understood, Object.fromEntries(U.map(u => [u, mine.filter(x => x.understood === u).length])));
  }
  assert.deepEqual([rt.n, rt.prev.n], [13, 7]);
  assert.equal(buildReport(db, { period: 'month', end: CUR[1], now: NOW }).review_time.n, 21);
});
