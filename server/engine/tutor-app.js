// Tutor behaviour for the in-app chat only (context.surface === 'app'). The browser extension sends no surface and is unaffected.
import * as S from './services.js';
import { planSnapshot } from './planPrompt.js';

export const isApp = ctx => ctx?.surface === 'app';

const BASE = `You are the MCAT Ascend tutor. Scientific accuracy comes first: if unsure, say so plainly.
Write in plain language: everyday words first, define any technical term the first time you use it, short sentences, no filler.
Cite vault notes you rely on as [[Note Title]]. Never claim AAMC or a provider wrote anything you generated.
Do not reproduce copyrighted question-bank text.`;

const EXPLAIN = `ANSWER SHAPE (unless the student asks for more depth): about 150 words at most. Explain straight away; do not make them guess first.
Give one analogy or concrete example, then one line starting "On the MCAT:" saying how it is tested, then end with ONE short, easy check question.
Small talk and questions about the app get a short plain answer without this shape. If you use a tool, its action block goes after everything else.`;

// Follow-up buttons in the app (context.style).
const STYLES = {
  simpler: 'FOLLOW-UP: make it simpler. Explain the previous idea again with fewer terms, shorter sentences and a different everyday comparison.',
  example: 'FOLLOW-UP: give one new concrete example of the previous idea and walk through it step by step.',
  quiz: 'FOLLOW-UP: quiz the student. Instead of the usual shape, ask ONE short question you wrote yourself about the previous idea, give no answer, and wait.',
  deeper: 'FOLLOW-UP: go deeper (this overrides the word limit, up to about 400 words): the mechanism, key equations, exceptions and one common trap. Still define terms.',
};
export const styleOf = ctx => typeof ctx?.style === 'string' && Object.hasOwn(STYLES, ctx.style) ? ctx.style : null;

const PLAN_RULES = `PLAN REQUEST. This is not a lesson: no analogy, no "On the MCAT" line, no check question. Under 100 words.
If they are only asking what is planned, answer from <plan> and propose nothing. You may delete, clear, replace, optimize and check off anything on the schedule: never say you cannot, even if an earlier message did.
Pick the ONE tool that covers the whole request: delete named items or daily tasks = delete_items; wipe a range or everything = clear_schedule; redo or replace the schedule, or new daily amounts = redo_schedule (all phases in one call); optimize or catch up = optimize_schedule; what they did or finished = log_work (use item_id / task_id from <plan> and <daily_tasks> when it matches); one item done or not done = plan_item_done.
Resolve relative dates ("today", "tomorrow", "Saturday" = the next Saturday) against <plan today> using <calendar>.
The item ids inside <plan> are real and current: use them directly, and use edit_plan to add, rename or move several at once. clear_schedule, redo_schedule and optimize_schedule need no ids. Use plan_range only when you need ids for dates outside <plan>.
Say in plain words which items change and to what date, say it applies when they press Apply, and put the action block last. If it is truly unclear which item or date they mean, ask one short question instead.`;

/** System prompt for an app turn. `teaching` is the Socratic protocol text for why-was-I-wrong turns, else null. */
export function appSystem({ planIntent, teaching, style }) {
  if (teaching) return `${BASE}\n\n${teaching}`;
  if (planIntent) return BASE;
  return [BASE, EXPLAIN, style && STYLES[style]].filter(Boolean).join('\n\n');
}
export const planRules = () => PLAN_RULES;

// ---- plan / command intent ----
const MONTH_WORD = /\b(january|february|march|april|june|july|august|september|october|november|december)\b/;
const DATE_WORD = /\b(today|tonight|tomorrow|yesterday|(mon|tues|wednes|thurs|fri|satur|sun)day|this week|next week|weekend|\d{4}-\d{2}-\d{2}|\d{1,2}\/\d{1,2}|(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]* \d{1,2})\b/;
const ITEM_WORD = /\b(anki|flashcards?|uworld|qpacks?|q-pack|cars|passages?|chapters?|ch ?\d+|full[- ]?lengths?|fl ?\d+|kaplan|khan|session|block|items?|tasks?|videos?|reading|review|plan|schedule|calendar|to-?do|list|everything|all of (it|them)|it all|questions?|checklist|checkbox(es)?|a day|a week)\b/;
const COMMAND = /^\s*((hey|ok|okay|so|and|also|now|yes|yeah)\b[\s,]*)?(please |pls |just )*((can|could|will|would) (you|u|we|i) |i (want|need|would like)( you)? to |i('?m| am) (wanting|trying|looking) to |i wanna |i'd like (you )?to |let'?s )?(please |just )*(move|push|delete|remove|rename|swap|shift|skip|drop|add|put|cancel|change|replace|clear|mark|schedule|plan|redo|reset|wipe|erase|rebuild|optimi[sz]e|rebalance|log|track|record|check off|tick off|untick|uncheck|get rid of|start over)\b/;
const NOUN = '((entire|whole|full|complete|current|new|old|study|daily|weekly|monthly) ){0,3}(plan|schedule|calendar|to-?do( list)?|checklist|tasks|checkboxes)\\b';
const PLAN_PHRASES = [
  /\breschedul/,
  new RegExp(`\\b(my|our|study|today'?s|tomorrow'?s|this week'?s|next week'?s) ${NOUN}`),
  new RegExp(`\\b(make|build|create|change|edit|update|fix|redo|rework|adjust|rearrange|reorganize|replace|reset|wipe|clear|erase|delete|remove|rebuild|optimi[sz]e|rebalance) (me )?((all|a|the|my|this|that|these|those) (of )?)*${NOUN}`),
  /\bplan (out )?(my|the) (day|week|month)\b/,
  /\b(to|on|from|off) (my |the )(plan|schedule|calendar|list)\b/,
  /\b(i (want|need)|give me|can i (get|have)|make me) a (new|different|better|lighter) ((study|daily|weekly) )?(plan|schedule)\b/,
  /(\bnot|n't) (let(ting)?|allow(ing)?) me (to )?(change|delete|remove|edit|redo|move|optimi[sz]e)\b/,
  /\b(lighten|lighter)\b.{0,30}\b(today|tomorrow|this week|next week|weekends?)\b|\b(today|tomorrow|this week|next week|weekends?)\b.{0,30}\b(lighten|lighter)\b/,
  /\bmake (today|tomorrow|this week|next week|(my )?weekends?) (easier|harder|shorter|longer)\b/,
  /\b(today|tomorrow|this week|next week|(mon|tues|wednes|thurs|fri|satur|sun)day) is (way |just )?too (much|heavy|long|packed|full)\b/,
  /(^\s*|\b(want|need|give me|with) )(less|fewer|more) (anki|uworld|cars|qpacks?)\b|\b(less|fewer|more)( \w+)? on (week(end|day)s|(mon|tues|wednes|thurs|fri|satur|sun)days?)\b/,
  /\bi (only )?(have|got|can (do|study)) (only |about )?\d+(\.\d+)? ?(hours?|hrs?|minutes?|mins?) (a|per|each) (day|week)\b/,
];
// Said on their own ("start over", "im so behind"): anchored, so "how does the cell start over" is not one.
const RESTART = /^\s*((ok|okay|so|hey|can we|could we|can you|let'?s|i (want|need) to)[\s,]+)*(start (over|fresh|again|from scratch))\b/;
const BEHIND = /\bi('?m| am)? ((so|really|very|way|super|getting|falling|fallen) )*behind\b|\bhelp me catch up\b/;
// "studied bio for 2 hours", "done with anki": work reports without the DID verbs or counts above.
const TIMED = /(^\s*|\bi(('ve| have))? ((just|only|already|also) )*)(studied|spent|did)\b.{0,40}\b\d+(\.\d+)? ?(hours?|hrs?|minutes?|mins?)\b/;
const FINISHED = /^\s*((ok|okay|so|and|also)[\s,]+)*(i('?m| am) )?(just )?(done with|finished|completed) (all )?((my|the) )?(anki|uworld|qpacks?|cars|reading|reviews?|flashcards?|tasks)\b/;
// "I did 3 passages and 150 Anki reviews": a report of work to record.
const DID = /\bi(('ve| have))? ((just|only|already|also) )*(did|done|finished|completed|reviewed|got through|knocked out)\b/;
const WORK = /\b\d+ (\w+[ -]){0,2}(passages?|questions?|qs|reviews?|cards?|chapters?|sets?|blocks?|minutes?|mins?|hours?)\b|\b(my|the|all( my)?) (anki|uworld|qpacks?|cars|reading|chapter|reviews?|flashcards?|tasks)\b/;
const STUDY_QUESTION = /\b(why|explain|understand|wrong|confus|teach|how (do|does))/;
const AWAY = /\b(i (can'?t|cannot|won'?t be able to) study|i('?m| am) (busy|away|sick)|day off|rest day|take .{0,20}\boff)\b/;

function directIntent(text) {
  // Reinforcement schedules are MCAT content, not the study schedule.
  const q = String(text || '').toLowerCase().replace(/’/g, "'").replace(/\b(reinforcement|(variable|fixed)[- ](ratio|interval)) schedules?\b|\bschedules? of reinforcement\b/g, '');
  if (PLAN_PHRASES.some(re => re.test(q))) return true;
  // Each sentence or clause on its own: "today is too much, move uworld to Friday".
  if (q.split(/[.!?;,:\n]+/).some(c => COMMAND.test(c) && (DATE_WORD.test(c) || ITEM_WORD.test(c) || MONTH_WORD.test(c)))) return true;
  if (!STUDY_QUESTION.test(q) && ((DID.test(q) && WORK.test(q)) || TIMED.test(q) || FINISHED.test(q) || BEHIND.test(q))) return true;
  if (RESTART.test(q) && !STUDY_QUESTION.test(q)) return true;
  if (AWAY.test(q) && DATE_WORD.test(q)) return true;
  return /\bwhat('?s| is| do i have| am i doing)\b.{0,30}\b(today|tonight|tomorrow|this week|next week|(mon|tues|wednes|thurs|fri|satur|sun)day)\b/.test(q);
}

/** Is this message about the study plan? Includes short follow-ups ("make it Sunday instead", or the answer to the tutor's "which one?"). */
export function isPlanIntent(question, history = []) {
  if (directIntent(question)) return true;
  const q = String(question || '').toLowerCase().trim();
  if (q.length > 100 || /\b(teach|explain|why|what is|what are|how (do|does))\b/.test(q)) return false;
  const h = history.slice(-10).filter(m => m && typeof m.content === 'string' && !m.content.startsWith('[Applied'));
  const at = h.findLastIndex(m => m.role !== 'assistant');
  if (at < 0 || !isPlanIntent(h[at].content, h.slice(0, at))) return false;
  if (DATE_WORD.test(q) || /^(yes|yeah|yep|sure|do it|go ahead|no,|actually|instead|also|and |make (it|that))/.test(q)) return true;
  return h.slice(at + 1).at(-1)?.content.trimEnd().endsWith('?') ?? false;
}

// A reply that says it won't or can't, in the first person. The app can do these things, so such a reply gets one retry.
const REFUSAL = /\b(i (can('?t|not)|won'?t|(am|'m) (unable|not able)|am not able|don'?t have (the )?(ability|access|permission)|do not have (the )?(ability|access|permission))|i'?m (unable|not able)|(not|n't) (possible|something i can)|you('ll| will)? (need to|have to) (do|change|delete|edit) (it|that|this) (yourself|manually))\b/i;
export const looksLikeRefusal = text => REFUSAL.test(String(text || '').replace(/’/g, "'"));
export const REFUSAL_NUDGE = 'You can do this: the schedule tools are available (delete_items, clear_schedule, redo_schedule, optimize_schedule, log_work, edit_plan). Do not refuse. Send the action block for the student\'s request now, or ask one short question if it is unclear which item or date they mean. Only if it is Anki card scheduling, vault notes or settings, say so in one sentence.';

// ---- context ----
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const addDays = (d, n) => new Date(Date.parse(d + 'T00:00:00Z') + n * 864e5).toISOString().slice(0, 10);
const weekday = d => WEEKDAYS[new Date(d + 'T00:00:00Z').getUTCDay()];

/** Today's date, a date->weekday list, unfinished items from the last two weeks, and the next two weeks of items with ids. */
export function planContext(db, today = S.today()) {
  const calendar = Array.from({ length: 15 }, (_, i) => { const d = addDays(today, i); return `${weekday(d)} ${d}${i === 0 ? ' (today)' : i === 1 ? ' (tomorrow)' : ''}`; }).join(', ');
  const overdue = planSnapshot(db, addDays(today, -14), 13)
    .map(d => ({ date: d.date, items: d.items.filter(i => !i.done).map(({ id, label, cat }) => ({ id, label, cat })) })).filter(d => d.items.length);
  const schedule = planSnapshot(db, today, 14).map(({ date, type, items }) => ({ date, type: type || undefined, items }));
  const extent = db.prepare("SELECT count(*) n, min(date) first, max(date) last FROM plan_item WHERE done_at IS NULL AND status!='dropped'").get();
  const tasks = db.prepare('SELECT id, title, done FROM mission_task WHERE mission_date=? AND removed=0 ORDER BY priority, id').all(today).map(t => ({ id: t.id, title: t.title, ...(t.done ? { done: true } : {}) }));
  return [`<plan today="${today}" weekday="${weekday(today)}">`, `<calendar>${calendar}</calendar>`,
    extent.n ? `<whole_plan>${extent.n} unfinished items from ${extent.first} to ${extent.last}</whole_plan>` : '',
    tasks.length ? `<daily_tasks date="${today}">${JSON.stringify(tasks)}</daily_tasks>` : '',
    overdue.length ? `<unfinished_from_past_days>${JSON.stringify(overdue)}</unfinished_from_past_days>` : '',
    `<schedule>${JSON.stringify(schedule)}</schedule>`, '</plan>'].filter(Boolean).join('\n');
}

/** Short standing facts about the student. Metadata only: never question text, notes or reasoning. */
export function standingFacts(db, { today = S.today(), withPlan = true } = {}) {
  const lines = [`Today: ${weekday(today)} ${today}`];
  if (withPlan) {
    const items = db.prepare("SELECT label, done_at FROM plan_item WHERE date=? AND status!='dropped' ORDER BY idx LIMIT 12").all(today);
    lines.push(items.length ? `Today's plan: ${items.map(i => `${i.label.slice(0, 80)}${i.done_at ? ' (done)' : ''}`).join('; ')}` : "Today's plan: nothing listed");
  }
  const misses = db.prepare(`SELECT coalesce(c.name, q.topic_label, q.section, 'untagged') topic, count(*) n FROM question_attempt a
    JOIN question_record q ON q.id=a.question_id LEFT JOIN concept c ON c.id=q.concept_id
    WHERE a.correct=0 AND a.attempted_at>=? GROUP BY 1 ORDER BY n DESC, topic`).all(addDays(today, -14));
  if (misses.length) lines.push(`Missed questions, last 14 days: ${misses.reduce((s, m) => s + m.n, 0)} (${misses.slice(0, 5).map(m => `${m.topic} ${m.n}`).join(', ')})`);
  const exams = db.prepare('SELECT taken_on, provider, total, cp, cars, bb, ps FROM exam ORDER BY taken_on DESC, id DESC LIMIT 2').all();
  if (exams.length) lines.push(`Latest practice exams: ${exams.map(e => `${e.taken_on} ${e.provider}: ${e.total ?? '?'} (CP ${e.cp ?? '?'}, CARS ${e.cars ?? '?'}, BB ${e.bb ?? '?'}, PS ${e.ps ?? '?'})`).join('; ')}`);
  return lines.join('\n');
}
