// Guided daily session: one ordered run-through of today built from stored records only
// (imported plan items + rollovers, adaptive mission tasks, Anki due count, open missed questions).
// Order follows a retrieval-first day: Anki, content, timed practice, review of misses, CARS, reflection.
import { planToday, plannedCount } from './plan.js';
import { getMission, generateMission } from './missions.js';
import { ankiSummary } from './anki.js';
import { dueMisses, getProfile, today } from './services.js';

export const STAGES = ['anki', 'read', 'uworld', 'review', 'cars', 'other'];
const STAGE_LABEL = { anki: 'Anki', read: 'Content', uworld: 'Timed practice', review: 'Review', cars: 'CARS', other: 'Other' };
const STAGE_MIN = { anki: 30, read: 45, uworld: 60, review: 45, cars: 30, other: 30 };
const TASK_STAGE = { anki: 'anki', missed_review: 'review', fl_review: 'review', retrieval: 'review', retest: 'review', remediate: 'read', media: 'read', resource: 'uworld', diagnostic: 'uworld', full_length: 'uworld' };
export const stageOf = cat => (STAGES.includes(cat) ? cat : cat === 'content' ? 'read' : cat === 'blocks' || cat === 'qpack' ? 'uworld' : 'other');

const SCRIPT = {
  anki: 'Open Anki and clear your due reviews first. Do not add new cards until the due count is zero.',
  read: 'Content block. Read actively, then close the source and write down what you remember before checking.',
  uworld: 'Timed practice. Treat this like test day: timer on, no notes, flag what you guess.',
  review: 'Review every miss and every guess. For each one, write why your answer was wrong and what the right reasoning is.',
  cars: 'CARS. Timed passages, no highlighting marathons. After each passage, say the main idea in one sentence.',
  other: 'Next item on your plan.',
};

const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
function step(o) { return { minutes: STAGE_MIN[o.stage] ?? 30, script: SCRIPT[o.stage] || SCRIPT.other, ...o }; }

export function buildSession(db, vaultDir, now = new Date()) {
  const date = today(now);
  const profile = getProfile(db);
  const rest = (profile.rest_days || []).includes(now.getDay());
  const plan = planToday(db, vaultDir, now);
  const mission = getMission(db, date) || generateMission(db, now);
  const anki = ankiSummary(db, now);
  const openMissed = dueMisses(db).count;
  const steps = [];

  const planItems = plan && plan.is_real_today ? [...plan.rollovers.map(i => ({ ...i, rollover: true })), ...plan.today] : [];
  const covered = new Set();
  for (const i of planItems) {
    if (i.cat === 'life') continue;
    const stage = stageOf(i.cat);
    covered.add(stage);
    steps.push(step({ key: `plan:${i.id}`, source: 'plan', ref_id: i.id, stage, title: i.label, date: i.date, rollover: !!i.rollover, done: !!i.done_at, planned: plannedCount(i.label), actual: i.actual }));
  }
  for (const t of mission?.tasks || []) {
    const stage = TASK_STAGE[t.kind] || 'other';
    if (covered.has(stage) && (stage === 'anki' || t.kind === 'missed_review')) continue; // plan already covers it
    steps.push(step({ key: `task:${t.id}`, source: 'mission', ref_id: t.id, stage, title: t.title, minutes: t.minutes || STAGE_MIN[stage], reason: t.reason, done: !!t.done, planned: t.question_count, actual: t.actual }));
  }
  if (!steps.some(s => s.stage === 'anki') && anki.due_today > 0)
    steps.push(step({ key: 'anki', source: 'anki', stage: 'anki', title: `Clear ${anki.due_today} due Anki reviews`, done: false }));

  steps.sort((a, b) => STAGES.indexOf(a.stage) - STAGES.indexOf(b.stage));
  // Anki step is done when the last sync says nothing is due.
  for (const s of steps) if (s.stage === 'anki' && s.source === 'anki') s.done = anki.due_today === 0;

  // breaks after content and after review blocks, only between real work
  const out = [];
  steps.forEach((s, i) => {
    out.push(s);
    const next = steps[i + 1];
    if (next && next.stage !== s.stage && (s.stage === 'read' || s.stage === 'review'))
      out.push({ key: `break:${i}`, source: 'break', stage: 'break', title: 'Break', minutes: 10, script: 'Ten minute break. Stand up, get water, no phone scrolling.', done: false });
  });
  if (out.length) {
    const things = out.filter(s => s.source !== 'break').length;
    const start = { key: 'start', source: 'start', stage: 'start', title: 'Plan check', minutes: 5, done: false };
    out.unshift(start);
    out.push({ key: 'reflect', source: 'reflect', stage: 'reflect', title: 'Reflection', minutes: 10,
      script: 'Last step. Make Anki cards from today\'s misses, then write one sentence: what cost you the most points today?', done: false });
    // the same total as the list shows
    const hours = Math.round(out.reduce((a, s) => a + (s.minutes || 0), 0) / 6) / 10;
    start.script = `Today is ${date}. You have ${plural(things, 'thing')} to do, about ${plural(hours, 'hour')}. ${anki.due_today ? `${plural(anki.due_today, 'Anki card')} ${anki.due_today === 1 ? 'is' : 'are'} due.` : ''} ${openMissed ? `${plural(openMissed, 'missed question')} still ${openMissed === 1 ? 'needs' : 'need'} review.` : ''} Phone away. Let's go.`.replace(/\s+/g, ' ').trim();
  }
  const work = out.filter(s => !['start', 'break', 'reflect'].includes(s.source));
  return {
    date, rest, day: plan?.is_real_today ? plan.day : null, plan_imported: !!plan,
    anki_due: anki.due_today, anki_due_as_of: anki.due_as_of, anki_due_known: anki.due_known, open_missed: openMissed,
    steps: out, total_minutes: out.reduce((a, s) => a + (s.minutes || 0), 0),
    done: work.filter(s => s.done).length, total: work.length,
    stage_labels: STAGE_LABEL,
  };
}
