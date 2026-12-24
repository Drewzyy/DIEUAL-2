// Weekly / monthly report. Every number is computed from stored records at read time; nothing is cached or invented.
// A period is the last 7 (week) or 30 (month) local days ending on `end` (default today), compared with the equally long period before it.
// Comparisons need a minimum sample on both sides; below it the field says why instead of showing a delta.
import { today, conceptMastery } from './services.js';
import { UNDERSTOOD, median } from './review.js';

export const MIN = { questions: 10, section: 5, anki: 20, concept_each: 2, plan_items: 3 };
const DELTA = 0.15; // concept accuracy change that counts as moving

const addDays = (d, n) => { const x = new Date(d + 'T12:00:00'); x.setDate(x.getDate() + n); return today(x); };
// stored timestamps are UTC (ISO or SQLite "YYYY-MM-DD HH:MM:SS"); the report buckets by the user's local day like the streak does
const localDay = ts => { const t = String(ts); return today(new Date(/[zZ]|[+-]\d\d:?\d\d$/.test(t) ? t : (t.includes('T') ? t : t.replace(' ', 'T')) + (t.includes('T') ? '' : 'Z'))); };
// imported labels: blank and "n/a" mean no topic; case and spacing do not make a new topic (same rule as weakTopics)
const cleanLabel = l => { const s = String(l ?? '').trim(); return ['', 'n/a', 'na'].includes(s.toLowerCase()) ? null : s; };
const acc = (k, n) => n ? k / n : null;
const inR = (d, a, b) => d >= a && d <= b;
const bad = (msg) => Object.assign(new Error(msg), { status: 400 });

export function buildReport(db, { period = 'week', end, now = new Date() } = {}) {
  if (!['week', 'month'].includes(period)) throw bad('period must be week or month');
  const endD = end || today(now);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(endD) || isNaN(new Date(endD))) throw bad('end must be YYYY-MM-DD');
  const days = period === 'week' ? 7 : 30;
  const start = addDays(endD, -(days - 1)), pEnd = addDays(start, -1), pStart = addDays(start, -days);
  const cur = d => inR(d, start, endD), prev = d => inR(d, pStart, pEnd);

  // ----- questions
  const attempts = db.prepare(`SELECT a.id, a.attempted_at, a.correct, a.confidence, a.seconds, q.concept_id, coalesce(q.section,'?') section, t.name topic_name, q.topic_label, q.topic_id
    FROM question_attempt a JOIN question_record q ON q.id=a.question_id LEFT JOIN topic t ON t.id=q.topic_id`).all().map(r => ({ ...r, topic: r.topic_name || cleanLabel(r.topic_label) || r.topic_id, day: localDay(r.attempted_at) }));
  for (const r of attempts) r.topic_key = r.topic?.toLowerCase();
  const agg = rows => ({ n: rows.length, k: rows.reduce((a, r) => a + r.correct, 0), accuracy: acc(rows.reduce((a, r) => a + r.correct, 0), rows.length) });
  const A = attempts.filter(r => cur(r.day)), P = attempts.filter(r => prev(r.day));
  const a = agg(A), p = agg(P);
  const delta = (x, y, min) => x.n >= min && y.n >= min ? x.accuracy - y.accuracy : null;
  const secs = [...new Set([...A, ...P].map(r => r.section))].sort();
  const by_section = secs.map(s => { const x = agg(A.filter(r => r.section === s)), y = agg(P.filter(r => r.section === s));
    return { section: s, ...x, prev_n: y.n, prev_accuracy: y.accuracy, delta: delta(x, y, MIN.section), avg_seconds: (v => v.length ? v.reduce((q, r) => q + r.seconds, 0) / v.length : null)(A.filter(r => r.section === s && r.seconds)) }; });
  const weekly = [...Array(8)].map((_, i) => { const e = addDays(endD, -7 * (7 - i)), s = addDays(e, -6), rows = attempts.filter(r => inR(r.day, s, e));
    return { start: s, end: e, ...agg(rows), by_section: Object.fromEntries([...new Set(rows.map(r => r.section))].sort().map(sec => [sec, agg(rows.filter(r => r.section === sec))])) }; });
  const questions = { ...a, prev: p, delta: delta(a, p, MIN.questions),
    note: a.n < MIN.questions ? `Only ${a.n} question${a.n === 1 ? '' : 's'} in this period; accuracy needs at least ${MIN.questions} to mean anything.`
      : p.n < MIN.questions ? `The previous period has ${p.n} question${p.n === 1 ? '' : 's'}, so there is nothing to compare with yet (needs ${MIN.questions}).` : null,
    by_section, weekly,
    by_topic: [...new Set(A.filter(r => r.topic_key).map(r => r.topic_key))].map(key => { const rows = A.filter(r => r.topic_key === key), x = agg(rows), y = agg(P.filter(r => r.topic_key === key));
      return { topic: rows[0].topic, section: rows[0].section, ...x, prev_n: y.n, delta: delta(x, y, MIN.section), enough: x.n >= MIN.section }; }).sort((a, b) => b.n - a.n || a.topic.localeCompare(b.topic)),
    untagged: A.filter(r => !r.topic).length };

  // ----- time studied (three separate measures: they overlap, so they are never added together)
  const sess = db.prepare('SELECT started_at, ended_at, completed FROM study_session WHERE ended_at IS NOT NULL AND completed=1').all()
    .map(r => ({ day: localDay(r.started_at), min: Math.max(0, (new Date(r.ended_at) - new Date(r.started_at)) / 60000) }));
  const rev = db.prepare('SELECT reviewed_at, time_ms, ease, review_type FROM flashcard_review WHERE coalesce(review_type,0)<4').all().map(r => ({ ...r, day: localDay(r.reviewed_at) }));
  const sum = (rows, f) => rows.reduce((t, r) => t + f(r), 0);
  const time = {
    focus_minutes: Math.round(sum(sess.filter(r => cur(r.day)), r => r.min)), prev_focus_minutes: Math.round(sum(sess.filter(r => prev(r.day)), r => r.min)),
    focus_sessions: sess.filter(r => cur(r.day)).length,
    question_minutes: Math.round(sum(A, r => r.seconds || 0) / 60), prev_question_minutes: Math.round(sum(P, r => r.seconds || 0) / 60),
    anki_minutes: Math.round(sum(rev.filter(r => cur(r.day)), r => Math.min(r.time_ms || 0, 60000)) / 60000), prev_anki_minutes: Math.round(sum(rev.filter(r => prev(r.day)), r => Math.min(r.time_ms || 0, 60000)) / 60000),
    note: 'Focus = timed focus blocks you finished; questions = seconds recorded on attempts; Anki = review time (each card capped at 60 s). They can overlap, so they are not summed.' };
  time.any = time.focus_minutes + time.question_minutes + time.anki_minutes > 0;

  // ----- timed reviews of logged questions: finished ones only, counted on the day they were finished
  const reviews = db.prepare('SELECT ended_at, seconds, understood FROM question_review WHERE ended_at IS NOT NULL').all().map(r => ({ ...r, day: localDay(r.ended_at) }));
  const reviewAgg = rows => ({ n: rows.length, minutes: Math.round(sum(rows, r => r.seconds) / 60), median_seconds: median(rows.map(r => r.seconds)),
    understood: Object.fromEntries(UNDERSTOOD.map(u => [u, rows.filter(r => r.understood === u).length])) });
  const review_time = { ...reviewAgg(reviews.filter(r => cur(r.day))), prev: reviewAgg(reviews.filter(r => prev(r.day))) };

  // ----- plan completion (imported plan, items on days that have already come; "life" rows excluded like the dashboard)
  const planRows = db.prepare(`SELECT d.date, i.done_at FROM plan_item i JOIN plan_day d ON d.date=i.date WHERE coalesce(i.cat,'') != 'life' AND coalesce(i.status,'') != 'dropped' AND d.date BETWEEN ? AND ?`).all(pStart, endD);
  const planAgg = (s, e) => { const r = planRows.filter(x => inR(x.date, s, e)); return { total: r.length, done: r.filter(x => x.done_at).length, pct: acc(r.filter(x => x.done_at).length, r.length) }; };
  const plan = { ...planAgg(start, endD), prev: planAgg(pStart, pEnd), imported: !!db.prepare('SELECT 1 FROM plan_day LIMIT 1').get() };
  plan.note = !plan.imported ? 'No plan imported yet (Settings → Import your plan).' : plan.total < MIN.plan_items ? 'Your plan has almost no tasks scheduled in this period.' : null;

  // ----- Anki retention (review answers only, not learning steps: share not marked Again)
  const ar = rows => ({ n: rows.length, passed: rows.filter(r => r.ease > 1).length, retention: acc(rows.filter(r => r.ease > 1).length, rows.length) });
  const R = rev.filter(r => r.review_type === 1);
  const ac = ar(R.filter(r => cur(r.day))), ap = ar(R.filter(r => prev(r.day)));
  const anki = { ...ac, reviews_all_types: rev.filter(r => cur(r.day)).length, prev: ap, delta: ac.n >= MIN.anki && ap.n >= MIN.anki ? ac.retention - ap.retention : null,
    weekly: weekly.map(w => ({ start: w.start, end: w.end, ...ar(R.filter(r => inR(r.day, w.start, w.end))) })),
    note: !rev.length ? 'No Anki reviews synced yet.' : ac.n < MIN.anki ? `Only ${ac.n} review answers in this period (needs ${MIN.anki} for a retention figure).` : ap.n < MIN.anki ? 'The previous period has too few reviews to compare with.' : null };

  // ----- error categories (diagnosed misses only)
  const cats = db.prepare(`SELECT e.category, a.attempted_at FROM error_classification e JOIN missed_review m ON m.id=e.missed_id JOIN question_attempt a ON a.id=m.attempt_id`).all().map(r => ({ ...r, day: localDay(r.attempted_at) }));
  const catRows = [...new Set(cats.filter(r => cur(r.day) || prev(r.day)).map(r => r.category))].map(c => { const n = cats.filter(r => r.category === c && cur(r.day)).length, pn = cats.filter(r => r.category === c && prev(r.day)).length; return { category: c, n, prev_n: pn, delta: n - pn }; })
    .sort((x, y) => Math.abs(y.delta) - Math.abs(x.delta) || y.n - x.n);
  const undiag = db.prepare(`SELECT a.attempted_at FROM missed_review m JOIN question_attempt a ON a.id=m.attempt_id WHERE m.status='open' AND a.correct=0 AND NOT EXISTS (SELECT 1 FROM error_classification e WHERE e.missed_id=m.id)`).all().filter(r => cur(localDay(r.attempted_at))).length;
  const errors = { categories: catRows, undiagnosed_in_period: undiag,
    note: !catRows.length ? (undiag ? `${undiag} miss${undiag === 1 ? '' : 'es'} from this period still need a diagnosis (Missed Questions), so no error types are counted yet.` : 'No classified misses in this period or the one before.')
      : catRows.every(r => r.prev_n === 0) ? 'Nothing classified in the previous period, so shifts cannot be shown yet.' : null };

  // ----- concepts: this period's accuracy vs everything before it, with the memory model's current recall alongside
  const mastery = Object.fromEntries(conceptMastery(db, now).map(m => [m.id, m]));
  const byConcept = new Map();
  for (const r of attempts) if (r.concept_id) { if (!byConcept.has(r.concept_id)) byConcept.set(r.concept_id, { recent: [], earlier: [] }); const g = byConcept.get(r.concept_id);
    if (cur(r.day)) g.recent.push(r); else if (r.day < start) g.earlier.push(r); }
  const conceptRows = []; let insufficient = 0;
  for (const [id, g] of byConcept) {
    if (!g.recent.length) continue;
    if (g.recent.length < MIN.concept_each || g.earlier.length < MIN.concept_each) { insufficient++; continue; }
    const x = agg(g.recent), y = agg(g.earlier), d = x.accuracy - y.accuracy, m = mastery[id] || {};
    conceptRows.push({ concept_id: id, name: m.name || id, section: m.section, recent: { n: x.n, k: x.k, accuracy: x.accuracy }, earlier: { n: y.n, k: y.k, accuracy: y.accuracy }, delta: d,
      trend: d >= DELTA ? 'improving' : d <= -DELTA ? 'declining' : 'stagnating', recall: m.retrievability ?? null, due_now: !!m.due_now, lapses: m.lapses ?? 0, stuck_low: d > -DELTA && d < DELTA && x.accuracy < 0.6 });
  }
  const pick = t => conceptRows.filter(c => c.trend === t).sort((x, y) => t === 'declining' ? x.delta - y.delta : t === 'improving' ? y.delta - x.delta : x.recent.accuracy - y.recent.accuracy).slice(0, 10);
  const concepts = { improving: pick('improving'), stagnating: pick('stagnating'), declining: pick('declining'), classified: conceptRows.length, insufficient,
    method: `A concept is compared only if it has at least ${MIN.concept_each} attempts in this period and ${MIN.concept_each} before it. Improving/declining = accuracy moved by ${DELTA * 100}+ points; otherwise stagnating. Recall is the memory model's estimate right now.`,
    note: !conceptRows.length ? 'Not enough repeated attempts per concept yet. Log at least 2 attempts on a concept in this period and 2 earlier.' : null };

  // ----- full-length scores
  const exams = db.prepare('SELECT taken_on, provider, name, total, cp, cars, bb, ps FROM exam WHERE taken_on <= ? ORDER BY taken_on, id').all(endD);
  const inPeriod = exams.filter(e => cur(e.taken_on)), before = exams.filter(e => e.taken_on < start);
  const lastIn = inPeriod.filter(e => e.total).at(-1), prevExam = (lastIn ? exams.filter(e => e.total && (e.taken_on < lastIn.taken_on || (e.taken_on === lastIn.taken_on && e !== lastIn))) : before.filter(e => e.total)).at(-1);
  const fl = { in_period: inPeriod, recent: exams.slice(-6), series: exams.filter(e => e.total), latest_delta: lastIn && prevExam ? { total: lastIn.total - prevExam.total, from: prevExam.taken_on, from_total: prevExam.total } : null,
    note: !exams.length ? 'No full-length scores logged yet.' : !inPeriod.length ? `No full-length in this period. The most recent was ${exams.at(-1).taken_on}${exams.at(-1).total ? ` (${exams.at(-1).total})` : ''}.` : null };

  const enough = a.n >= MIN.questions;
  return { period, days, start, end: endD, prev_start: pStart, prev_end: pEnd, generated_at: now.toISOString(), enough_data: enough,
    summary_note: enough ? null : 'Not enough data in this period for most comparisons. The sections below say exactly what is missing.',
    questions, time, review_time, plan, anki, errors, concepts, full_lengths: fl, min_samples: MIN };
}
