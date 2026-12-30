// Daily mission planner. Candidates come only from stored data; each task carries its reason.
import { tx } from '../db.js';
import { getProfile, listResources, dueMisses, isImported, lastReviewDay, conceptMastery, topicMastery, examTrajectory, today, daysBetween, awardXp, dropXp, sourceForProvider, amount, countTowardQbank } from './services.js';
import { takenFullLengths, plannedFullLengths, blockedDay, uworldPace, getPlanPhases, blockHow } from './planReopt.js';
import { fullLengthSlots, reviewedExamOn, reviewDates, addDays } from './calendarPlan.js';
import { ankiSummary } from './anki.js';
import { getArsenal, preferredResource } from './arsenal.js';
import { mediaCandidate } from './media.js';
import { UNTOUCHED, taskUids, ensureTaskUids } from './taskIds.js';

export function buildCandidates(db, now = new Date()) {
  const p = getProfile(db), c = [];
  const daysToExam = p.exam_date ? Math.ceil(daysBetween(today(now), p.exam_date)) : null;

  const anki = ankiSummary(db, now);
  if (anki.due_today > 0) {
    const secPer = anki.avg_seconds || 10;
    c.push({ kind: 'anki', priority: 1, title: `Clear ${anki.due_today} due Anki reviews`,
      minutes: Math.max(5, Math.round(anki.due_today * secPer / 60)), question_count: anki.due_today, resource: 'Anki',
      objective: 'Keep scheduled retention on track', success_criteria: 'Due count reaches 0; note any card you fail twice',
      reason: `${anki.due_today} cards due per last Anki sync${anki.avg_seconds ? `; your average is ${anki.avg_seconds.toFixed(1)}s/card` : ''}. Skipping reviews compounds tomorrow's load.` });
  }

  // review day after a full-length: that exam's questions come first and new-question load drops
  const review = fullLengthReview(db, now, p);
  if (review) c.push(review.task);
  const open = dueMisses(db).items.filter(m => !review?.attemptIds.has(m.attempt_id));
  if (open.length) {
    const n = Math.min(open.length, 6);
    c.push({ kind: 'missed_review', priority: 1, title: `Diagnose ${n} unreviewed missed question${n > 1 ? 's' : ''}`,
      minutes: n * 6, question_count: n, resource: 'Missed Questions',
      objective: 'Classify each error and write the corrected understanding',
      success_criteria: 'Each entry has error categories, why-wrong, and corrected understanding',
      reason: `${open.length} missed/guessed question${open.length > 1 ? 's are' : ' is'} still undiagnosed. Undiagnosed misses tend to repeat.` });
  }

  const mastery = conceptMastery(db, now);
  const due = mastery.filter(m => m.due_now).sort((a, b) => (a.retrievability ?? 1) - (b.retrievability ?? 1)).slice(0, 3);
  for (const m of due) c.push({ kind: 'retrieval', priority: 2, concept_id: m.id, title: `Retrieval check: ${m.name}`,
    minutes: 12, question_count: 5, resource: (r => r ? `${r} (tag this concept), or generated questions` : 'Generated questions or your qbank (tag this concept)')(preferredResource(db, m.section, now)),
    objective: 'Answer without notes first, then check', success_criteria: '4/5 correct with confidence ≥ 3',
    reason: m.due_capped ? `Last check before your exam. Estimated recall is ${Math.round((m.retrievability ?? 0) * 100)}% since ${m.last_review?.slice(0, 10)}.`
      : `Estimated recall has decayed to ${Math.round((m.retrievability ?? 0) * 100)}% since ${m.last_review?.slice(0, 10)}; reviewing at this point strengthens memory most.` });

  const weak = mastery.filter(m => m.n >= 3 && m.accuracy_smoothed < 0.6 && !due.find(d => d.id === m.id))
    .sort((a, b) => a.accuracy_smoothed - b.accuracy_smoothed).slice(0, 2);
  for (const m of weak) c.push({ kind: 'remediate', priority: 2, concept_id: m.id, title: `Rebuild: ${m.name}`,
    minutes: 30, question_count: 8, resource: (r => r ? `AI Tutor + ${r}` : 'AI Tutor + targeted practice')(preferredResource(db, m.section, now)),
    objective: 'Re-learn the concept, then prove transfer on new question formats',
    success_criteria: 'Explain it back to the tutor, then ≥ 6/8 on varied questions',
    reason: `${m.k}/${m.n} correct (${Math.round(m.raw_accuracy * 100)}%)${m.overconfident ? `, ${m.overconfident} confident miss${m.overconfident > 1 ? 'es' : ''} (misconception risk)` : ''}.` });

  // Misses with a topic but no concept get the same retrieval and rebuild tasks at topic level, unless a concept in that topic already has one.
  const covered = new Set(c.filter(x => x.concept_id).map(x => mastery.find(m => m.id === x.concept_id)?.topic_id));
  const topics = topicMastery(db, now).filter(t => !covered.has(t.id));
  const tagless = section => (r => r ? `${r} (questions on this topic)` : 'Your qbank (questions on this topic)')(preferredResource(db, section, now));
  const topicDue = topics.filter(t => t.due_now).sort((a, b) => a.retrievability - b.retrievability).slice(0, 2);
  for (const t of topicDue) c.push({ kind: 'retrieval', priority: 2, topic_id: t.id, title: `Retrieval check: ${t.name}`,
    minutes: 12, question_count: 5, resource: tagless(t.section), objective: 'Answer without notes first, then check', success_criteria: '4/5 correct with confidence ≥ 3',
    reason: `Estimated recall for this topic is ${Math.round(t.retrievability * 100)}% since ${t.last_review.slice(0, 10)}. It holds misses with no concept tag.` });
  for (const t of topics.filter(t => t.n >= 3 && t.accuracy_smoothed < 0.6 && !topicDue.includes(t)).sort((a, b) => a.accuracy_smoothed - b.accuracy_smoothed).slice(0, 1))
    c.push({ kind: 'remediate', priority: 2, topic_id: t.id, title: `Rebuild: ${t.name}`, minutes: 30, question_count: 8, resource: tagless(t.section),
      objective: 'Re-learn the topic, then prove transfer on new questions', success_criteria: '≥ 6/8 on varied questions',
      reason: `${t.k}/${t.n} correct (${Math.round(t.raw_accuracy * 100)}%) in this topic, including misses with no concept tag.` });

  // Hypercorrection follow-up (Learning Science rule 5): a miss made with confidence >= 3 is re-tested about a week later, on the same concept,
  // unless the concept has been attempted again since (>= 5 days after the miss). Only stored attempts decide this.
  // The re-test replaces a plain retrieval check on the same concept (same action, sharper reason); a full "Rebuild" task already covers it.
  for (const t of retestCandidates(db, now)) {
    const same = x => t.concept_id ? x.concept_id === t.concept_id : !x.concept_id && x.topic_id === t.topic_id;
    if (c.some(x => same(x) && x.kind === 'remediate')) continue;
    const i = c.findIndex(x => same(x) && x.kind === 'retrieval'); if (i >= 0) c.splice(i, 1);
    c.push(t);
  }

  // A second source for the weakest concept that has a library entry (priority 3: only fills time left over).
  const mc = mediaCandidate(db, now); if (mc) c.push(mc);

  // UWorld is paced to its finish-by date (which replaces the access-expiry pace for UWorld)
  // Before the plan's first phase that allows UWorld starts, today's mission has no UWorld question task.
  const uwStart = getPlanPhases(db).filter(x => x.allow?.includes('uworld')).map(x => x.from).sort()[0];
  const uwWaiting = !!uwStart && today(now) < uwStart;
  const uw = uworldPace(db, now);
  if (uw.remaining > 0 && !uwWaiting) {
    const n = Math.min(uw.needed_per_day, 80); // never ask for more than 80 in one day; the warning still gives the real number
    c.push({ kind: 'resource', priority: uw.warning ? 1 : 3, title: `UWorld: ${n} questions${blockHow(today(now))}`, minutes: Math.round(n * 3.1), question_count: n, resource: 'UWorld', trim: true,
      objective: `Finish UWorld by ${uw.finish_by}`, success_criteria: 'Log each attempt with confidence; send misses to review',
      reason: uw.warning || uw.note || `${uw.remaining} left; ${uw.needed_per_day} a day finishes by ${uw.finish_by}.` });
  }
  for (const r of listResources(db, now)) if (r.per_day_needed && !r.expired && r.kind === 'qbank' && !(uwWaiting && /^uworld/i.test(r.provider)) && !(uw.remaining != null && /^uworld/i.test(r.provider) && r.total_items > 0)) c.push({
    kind: 'resource', priority: r.expiring_soon ? 1 : 3, title: `${r.provider}: ${r.per_day_needed} questions${blockHow(today(now), `${r.provider} ${r.name}`)}`,
    minutes: Math.round(r.per_day_needed * 1.6 + r.per_day_needed * 1.5), question_count: r.per_day_needed, resource: `${r.provider} ${r.name}`,
    objective: 'Stay on pace to finish before access expires', success_criteria: 'Log each attempt with confidence; send misses to review',
    reason: `${r.remaining} left, ${r.days_left} days until ${r.expires_on}.` });

  // Resources from the user's own plan file that expire soon and still have unfinished planned tasks.
  const arsenal = getArsenal(db, now);
  for (const g of arsenal.groups) if (g.days_left != null && g.days_left >= 0 && g.days_left <= 30) {
    const left = g.rows.reduce((a, r) => a + r.pace.remaining, 0);
    if (left > 0) c.push({ kind: 'resource', priority: 1, title: `Use ${g.provider} before it expires`, minutes: 40, question_count: null, resource: g.rows.map(r => r.name).slice(0, 3).join(' / '),
      objective: 'Finish what your plan still has in this resource while you have access', success_criteria: 'Planned tasks for this resource checked off',
      reason: `Access ends ${g.expires_on} (${g.days_left} days); ${left} planned task${left > 1 ? 's' : ''} still unfinished.` });
  }
  // Full-lengths: on the plan's date, or on a date counted back from the exam (about 7 days before it, then every 7-10 days).
  if (daysToExam != null && daysToExam > 0 && !review) {
    const t = today(now), taken = takenFullLengths(db, t), planned = plannedFullLengths(db, p.exam_date);
    const slots = fullLengthSlots({ examDate: p.exam_date, today: t, lastTaken: taken.at(-1), blocked: blockedDay(db, p.rest_days) });
    const nearPlanned = planned.some(d => d > t && d <= addDays(t, 6));
    if (!taken.includes(t) && (planned.includes(t) || (slots.includes(t) && !nearPlanned))) {
      const lastFL = examTrajectory(db).exams.at(-1)?.taken_on;
      c.push({ kind: 'full_length', priority: 0, title: 'Full-length practice exam', minutes: 450, resource: 'AAMC or third-party FL',
        objective: 'Measure under test conditions', success_criteria: 'Complete all four sections in one sitting and log scores',
        reason: `${lastFL ? `Last full-length was ${lastFL}; ` : 'No full-length score logged yet; '}${daysToExam} days to the exam. Dates counted back from it: ${slots.join(', ') || 'none left'}. Save AAMC exams for the last ones.` });
    }
  }
  if (review) { // lighter new-question load: no baseline or rebuild sets, and question-bank targets halved
    for (let i = c.length - 1; i >= 0; i--) {
      const x = c[i];
      if (x.kind === 'remediate') c.splice(i, 1);
      else if (x.kind === 'resource') c[i] = { ...x, minutes: Math.ceil(x.minutes / 2), question_count: x.question_count && Math.ceil(x.question_count / 2),
        title: x.question_count ? x.title.replace(/\d+ questions/, `${Math.ceil(x.question_count / 2)} questions`) : x.title, reason: `${x.reason} Halved: today is a full-length review day.` };
    }
  }

  const attempts = db.prepare('SELECT count(*) n FROM question_attempt').get().n;
  if (attempts < 20 && !review) c.push({ kind: 'diagnostic', priority: 1, title: `Build your baseline: log practice questions${blockHow(today(now))}`,
    minutes: 60, question_count: 20, resource: preferredResource(db, null, now) || 'Any qbank you own',
    objective: 'Give the engine enough data to find weaknesses', success_criteria: '20 attempts logged with confidence and concept',
    reason: `Only ${attempts} attempts logged. Recommendations stay generic until there is real performance data.` });
  return { candidates: c, profile: p, daysToExam };
}

/** On a day after a full-length: the review task for that exam's logged questions, split over the review days left. */
export function fullLengthReview(db, now = new Date(), p = getProfile(db)) {
  const t = today(now), opts = { examDate: p.exam_date, restDays: p.rest_days };
  const date = reviewedExamOn(t, takenFullLengths(db, t), opts);
  if (!date) return null;
  const exam = db.prepare('SELECT name, provider FROM exam WHERE substr(taken_on,1,10)=? ORDER BY id DESC').get(date);
  const name = exam?.name || (exam ? `${exam.provider} full-length` : 'full-length');
  // the app does not link questions to an exam, so "that exam's questions" = those logged with its date (from its provider when known)
  const src = sourceForProvider(exam?.provider);
  const rows = db.prepare("SELECT a.id, a.attempted_at, q.source FROM question_attempt a JOIN question_record q ON q.id=a.question_id WHERE q.source != 'generated'").all()
    .filter(r => (src ? r.source === src : r.source !== 'uworld') && (r.attempted_at.length === 10 ? r.attempted_at
      : today(new Date(r.attempted_at.includes('T') ? r.attempted_at : r.attempted_at.replace(' ', 'T') + 'Z'))) === date);
  const attemptIds = new Set(rows.map(r => r.id));
  const open = dueMisses(db).items.filter(m => attemptIds.has(m.attempt_id)).length;
  const daysLeft = reviewDates(date, opts).filter(d => d >= t).length;
  const n = Math.ceil(open / daysLeft);
  const [title, minutes, count, done] = !rows.length ? [`Review your ${date} ${name}: log its questions first`, 180, null, 'Every missed and guessed question is logged and diagnosed']
    : open ? [`Review ${name} (${date}): ${n} missed or guessed question${n > 1 ? 's' : ''}`, Math.max(30, n * 6), n, 'Each has why-wrong and the corrected understanding']
      : [`Review ${name} (${date}): second pass`, 60, rows.length, 'Misses are diagnosed; re-read the takeaways and check the lucky or slow correct answers'];
  return { date, attemptIds, task: { kind: 'fl_review', priority: 0, title, minutes, question_count: count, resource: 'Past problems', trim: true,
    objective: 'Turn the full-length into corrections before adding new material', success_criteria: done,
    reason: `You took ${name} on ${date}. ${rows.length ? `${rows.length} question${rows.length > 1 ? 's' : ''} logged from that day, ${open} still to diagnose.` : 'No questions from that day are logged yet.'}` } };
}

export const RETEST_AFTER_DAYS = 7, RETEST_MIN_GAP_DAYS = 5, RETEST_LOOKBACK_DAYS = 45;
// the attempts that practice what was missed: the same concept, or (miss with no concept) anything in the same topic
const SAME_TARGET = `(CASE WHEN q.concept_id IS NOT NULL THEN r.concept_id=q.concept_id ELSE coalesce(r.topic_id, rc.topic_id)=q.topic_id END)`;
/** Concepts (or topics, for misses with no concept) with a high-confidence miss that is due for its ~1 week re-test and has not been practiced since. At most 3, oldest first.
 *  Imported misses with no confidence count too, after the confident ones. Never later than the day before the exam; none from exam day on. */
export function retestCandidates(db, now = new Date()) {
  const exam = getProfile(db).exam_date, cap = lastReviewDay(exam);
  if (cap && today(now) >= exam) return [];
  const lastChance = cap != null && today(now) >= cap; // misses too recent for the 7-day wait come forward to this day
  const dueBy = new Date(now - RETEST_AFTER_DAYS * 86400000).toISOString(), floor = new Date(now - RETEST_LOOKBACK_DAYS * 86400000).toISOString();
  const rows = db.prepare(`SELECT q.concept_id, t.id topic_id, q.external_id, coalesce(c.name, t.name) name, t.section, a.attempted_at, a.confidence FROM question_attempt a JOIN question_record q ON q.id=a.question_id
    LEFT JOIN concept c ON c.id=q.concept_id JOIN topic t ON t.id=coalesce(c.topic_id, q.topic_id)
    WHERE a.correct=0 AND (a.confidence>=3 OR a.confidence IS NULL) AND julianday(a.attempted_at)<=julianday(?) AND julianday(a.attempted_at)>=julianday(?)
      AND NOT EXISTS (SELECT 1 FROM question_attempt b JOIN question_record r ON r.id=b.question_id LEFT JOIN concept rc ON rc.id=r.concept_id WHERE ${SAME_TARGET}
        AND julianday(b.attempted_at) >= julianday(a.attempted_at) + ?)
    ORDER BY a.confidence IS NULL, a.attempted_at`).all(lastChance ? now.toISOString() : dueBy, floor, RETEST_MIN_GAP_DAYS)
    .filter(r => r.confidence != null || isImported(r.external_id));
  const practicedToday = db.prepare(`SELECT a.attempted_at FROM question_attempt a JOIN question_record r ON r.id=a.question_id
    LEFT JOIN concept rc ON rc.id=r.concept_id WHERE (r.concept_id=? OR (? IS NULL AND coalesce(r.topic_id, rc.topic_id)=?)) AND julianday(a.attempted_at)>julianday(?)`);
  const key = r => r.concept_id ?? `topic:${r.topic_id}`;
  const seen = new Set(), out = [];
  for (const r of rows) {
    if (seen.has(key(r))) continue;
    const early = r.attempted_at > dueBy;
    // a brought-forward re-test is done once the concept is practiced again that day
    if (early && practicedToday.all(r.concept_id, r.concept_id, r.topic_id, r.attempted_at).some(b => today(new Date(b.attempted_at)) >= cap)) continue;
    seen.add(key(r));
    const n = rows.filter(x => key(x) === key(r)).length, noun = r.concept_id ? 'concept' : 'topic';
    out.push({ kind: 'retest', priority: 2, concept_id: r.concept_id, topic_id: r.topic_id, title: `Re-test: ${r.name}`, minutes: 10, question_count: 3,
      resource: r.concept_id ? (x => x ? `${x} (tag this concept), or generated questions` : 'Generated questions or your qbank (tag this concept)')(preferredResource(db, r.section, now))
        : (x => x ? `${x} (questions on this topic)` : 'Your qbank (questions on this topic)')(preferredResource(db, r.section, now)),
      objective: `Re-test a ${noun} you missed while sure of your answer`, success_criteria: `3 new questions on this ${noun}; rate confidence before checking; at least 2 of 3 correct`,
      reason: (r.confidence == null ? `You missed this in an imported set on ${r.attempted_at.slice(0, 10)}${n > 1 ? ` (and ${n - 1} more miss${n > 2 ? 'es' : ''})` : ''}; the import has no confidence rating.`
        : `You missed this with confidence ${r.confidence}/4 on ${r.attempted_at.slice(0, 10)}${n > 1 ? ` (and ${n - 1} more miss${n > 2 ? 'es' : ''})` : ''}.`)
        + (early ? ' This is your last chance to re-test it before the exam.' : ' A re-test about a week later is when the correction sticks.') });
    if (out.length === 3) break;
  }
  return out;
}

export function generateMission(db, now = new Date(), { force = false } = {}) {
  const date = today(now);
  // a day with no generated_at only holds changes synced from another device: it still needs building
  const existing = db.prepare('SELECT * FROM daily_mission WHERE date=?').get(date);
  if (existing?.generated_at && !force) return getMission(db, date);
  const { candidates, profile } = buildCandidates(db, now);
  const rest = profile.rest_days.includes(now.getDay());
  const daily = rest ? 0 : Math.round((profile.daily_hours || 0) * 60);
  return tx(db, () => {
    ensureTaskUids(db, date);
    // Whatever the student touched (ticked, edited, removed, logged) stays as they left it, keeps its share of the day and is not proposed again.
    const kept = db.prepare('SELECT uid, minutes FROM mission_task WHERE mission_date=? AND updated_at>?').all(date, UNTOUCHED);
    const have = new Set(kept.map(k => k.uid));
    let budget = daily - kept.reduce((a, k) => a + (k.minutes || 0), 0);
    candidates.sort((a, b) => a.priority - b.priority);
    const uids = taskUids(date, candidates), chosen = [];
    // Kept tasks keep every choice the student made; only the "why" is re-read from today's records (it is never typed by hand).
    const why = db.prepare('UPDATE mission_task SET reason=? WHERE uid=? AND mission_date=?');
    candidates.forEach((c, i) => { if (have.has(uids[i])) why.run(c.reason, uids[i], date); });
    const logged = db.prepare('SELECT count(*) n FROM question_attempt').get().n;
    if (!candidates.some(c => c.kind === 'diagnostic')) db.prepare("UPDATE mission_task SET reason=? WHERE mission_date=? AND kind='diagnostic' AND updated_at>?")
      .run(`${logged} attempts logged so far.`, date, UNTOUCHED);
    for (const [i, c] of candidates.entries()) {
      if (rest) break;
      if (have.has(uids[i])) continue;
      const t = { ...c, uid: uids[i] };
      // a full-length is longer than a study day; anki always fits; review and UWorld-pace tasks shrink to the time left
      if (t.minutes <= budget || (t.kind === 'full_length' && daily > 0) || (t.kind === 'anki' && daily > 0)) { chosen.push(t); budget -= t.minutes; }
      else if (t.trim && budget >= 30) {
        const count = t.question_count && Math.max(1, Math.floor(t.question_count * budget / t.minutes));
        chosen.push({ ...t, minutes: budget, question_count: count, title: t.kind === 'resource' ? t.title.replace(/\d+ questions/, `${count} questions`) : t.title }); budget = 0;
      }
    }
    db.prepare('DELETE FROM mission_task WHERE mission_date=? AND updated_at<=?').run(date, UNTOUCHED);
    const summary = rest ? 'Rest day. Recovery is part of the plan.' : chosen.length ? `${chosen.length} tasks, ~${chosen.reduce((a, t) => a + t.minutes, 0)} min` : 'Nothing data-driven to schedule yet.';
    db.prepare('INSERT INTO daily_mission(date,generated_at,summary) VALUES (?,?,?) ON CONFLICT(date) DO UPDATE SET generated_at=excluded.generated_at, summary=excluded.summary').run(date, new Date().toISOString(), summary);
    const ins = db.prepare('INSERT INTO mission_task(mission_date,kind,title,objective,reason,resource,minutes,question_count,success_criteria,concept_id,priority,uid,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)');
    for (const t of chosen) ins.run(date, t.kind, t.title, t.objective, t.reason, t.resource, t.minutes, t.question_count ?? null, t.success_criteria, t.concept_id ?? null, t.priority, t.uid, UNTOUCHED);
    return getMission(db, date);
  });
}

export function getMission(db, date) {
  const m = db.prepare('SELECT * FROM daily_mission WHERE date=?').get(date);
  if (!m?.generated_at) return null;
  return { ...m, tasks: db.prepare('SELECT * FROM mission_task WHERE mission_date=? AND removed=0 ORDER BY priority, id').all(date) };
}

/** The student's changes to a daily task: {done, removed, title, question_count, actual}. Only the given fields change. */
export function updateTask(db, id, patch = {}) {
  return tx(db, () => {
    const day = db.prepare('SELECT mission_date d FROM mission_task WHERE id=?').get(id);
    if (!day) return null;
    ensureTaskUids(db, day.d);
    const t = db.prepare('SELECT * FROM mission_task WHERE id=?').get(id), n = { ...t };
    if ('removed' in patch) n.removed = patch.removed ? 1 : 0;
    if ('title' in patch) n.title = String(patch.title ?? '').trim().slice(0, 500) || t.title;
    if ('question_count' in patch) {
      n.question_count = amount(patch.question_count, 'question_count');
      // "UWorld: 40 questions" must not keep saying 40
      if (!('title' in patch) && t.question_count != null && n.question_count != null) n.title = t.title.replace(new RegExp(`\\b${t.question_count}\\b`), n.question_count);
    }
    if ('actual' in patch) {
      n.actual = amount(patch.actual);
      // only question-bank tasks have an amount in that bank's unit
      const bank = t.kind === 'resource' && t.question_count != null ? `${t.resource} ${n.title}` : null;
      n.counted = countTowardQbank(db, bank, t.counted, n.actual);
    }
    const done = 'done' in patch ? !!patch.done : !!t.done || ('actual' in patch && n.question_count > 0 && n.actual >= n.question_count);
    n.done_at = done ? t.done_at || new Date().toISOString().slice(0, 19).replace('T', ' ') : null;
    db.prepare('UPDATE mission_task SET title=?, question_count=?, actual=?, counted=?, removed=?, done=?, done_at=?, updated_at=? WHERE id=?')
      .run(n.title, n.question_count, n.actual, n.counted, n.removed, done ? 1 : 0, n.done_at, new Date().toISOString(), id);
    if (done && !t.done) awardXp(db, 'mission_task', 5, `task:${t.uid}`);
    if (!done && t.done) dropXp(db, `task:${t.uid}`);
    return db.prepare('SELECT * FROM mission_task WHERE id=?').get(id);
  });
}
export const setTaskDone = (db, id, done) => updateTask(db, id, { done });
export const removeTask = (db, id) => updateTask(db, id, { removed: true });
