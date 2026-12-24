// Deterministic study-calendar planner. PURE functions only: no database, no clock, no network, no Claude.
// The app decides the schedule here; Claude is only ever used (in gcal.js) as a courier for the resulting create/update/delete
// operations. All times are "naive local" strings (YYYY-MM-DDTHH:MM): the user's own wall clock, no UTC offsets, so the
// schedule is identical on every device and the calendar connector resolves the user's time zone itself.
import crypto from 'node:crypto';

export const CALENDAR_NAME = 'MCAT Ascend';
export const MARKER_PREFIX = 'ascend:key=';
export const DEFAULT_SETTINGS = Object.freeze({ enabled: false, start: '09:00', end: '21:00', break_minutes: 10, break_every: 60, horizon_days: 7 });

const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;
export const toMin = hhmm => { const m = HHMM.exec(hhmm); return m ? +m[1] * 60 + +m[2] : null; };
const pad = n => String(n).padStart(2, '0');
const fromMin = m => `${pad(Math.floor(m / 60))}:${pad(m % 60)}`;

/** Validate user input into full settings. Throws a message fit for the UI. */
export function normalizeSettings(raw = {}) {
  const s = { ...DEFAULT_SETTINGS, ...Object.fromEntries(Object.entries(raw || {}).filter(([k, v]) => k in DEFAULT_SETTINGS && v != null && v !== '')) };
  s.enabled = s.enabled === true || s.enabled === 'true' || s.enabled === 1;
  if (toMin(s.start) == null || toMin(s.end) == null) throw new Error('study window times must look like 09:00');
  if (toMin(s.end) - toMin(s.start) < 60) throw new Error('the study window must be at least one hour');
  s.break_minutes = Math.round(+s.break_minutes); s.break_every = Math.round(+s.break_every); s.horizon_days = Math.round(+s.horizon_days);
  if (!(s.break_minutes >= 0 && s.break_minutes <= 60)) throw new Error('break length must be 0-60 minutes');
  if (!(s.break_every >= 20 && s.break_every <= 240)) throw new Error('break interval must be 20-240 minutes');
  if (!(s.horizon_days >= 1 && s.horizon_days <= 14)) throw new Error('days ahead must be 1-14');
  return s;
}

// ---- naive-local time arithmetic (minutes since 1970-01-01 00:00 local; no DST, no zones) ----
export const absMin = (date, min = 0) => { const [y, m, d] = date.split('-').map(Number); return Date.UTC(y, m - 1, d) / 60000 + min; };
export const parseNaive = s => { const m = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2})/.exec(s || ''); return m ? absMin(m[1], +m[2] * 60 + +m[3]) : null; };
export const fmtNaive = abs => { const d = new Date(abs * 60000); return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}T${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`; };
export const addDays = (date, n) => fmtNaive(absMin(date) + n * 1440).slice(0, 10);
export const dowOf = date => new Date(absMin(date) * 60000).getUTCDay();
const roundUp = (n, step) => Math.ceil(n / step) * step;

// ---- category model ----
export const CAT_ORDER = ['anki', 'uworld', 'review', 'cars', 'read', 'other'];
export const CAT_MINUTES = { anki: 30, uworld: 60, review: 45, cars: 45, read: 60, other: 45 };
const CAT_LABEL = { anki: 'Anki', uworld: 'Practice', review: 'Review', cars: 'CARS', read: 'Content', other: 'Study' };
const catOf = c => (CAT_ORDER.includes(c) ? c : c === 'content' ? 'read' : c === 'blocks' ? 'uworld' : 'other');
const TASK_CAT = { anki: 'anki', fl_review: 'review', missed_review: 'review', retrieval: 'review', retest: 'review', media: 'read', remediate: 'read', resource: 'uworld', diagnostic: 'uworld' };
export const FL_MINUTES = 450;

const sha = s => crypto.createHash('sha1').update(s).digest('hex');
const clip = (s, n) => (String(s).length > n ? String(s).slice(0, n - 1) + '…' : String(s));
export const taskKey = (date, t) => `task:${date}:${t.kind}:${sha(`${t.concept_id ?? ''}|${t.title}`).slice(0, 8)}`;
export const isExamDay = (day, examDate) => !!day && (/exam\s*day/i.test(day.type || '') || day.phase === 'exam' || (!!examDate && day.date === examDate));
// ---- full-length calendar, counted back from the exam ----
export const FL_GAPS = [7, 8, 9, 10];           // days between full-lengths, tried in order (rest days push to the next one)
export const FL_MIN_AFTER_TAKEN = 6;            // a new one is not placed sooner than this after one already taken
/** Ascending full-length dates from today to the exam: the last about 7 days before it, earlier ones 7-10 days apart.
 *  Counted from the exam date, so the dates stay put from one day to the next. blocked(date) marks rest/off days. */
export function fullLengthSlots({ examDate, today, lastTaken = null, blocked = () => false }) {
  if (!examDate) return [];
  let min = today;
  if (lastTaken && addDays(lastTaken, FL_MIN_AFTER_TAKEN) > min) min = addDays(lastTaken, FL_MIN_AFTER_TAKEN);
  const out = [];
  let d = [7, 8, 6, 9, 10].map(n => addDays(examDate, -n)).find(x => !blocked(x));
  while (d && d >= min) {
    out.unshift(d);
    const from = d;
    d = FL_GAPS.map(n => addDays(from, -n)).find(x => !blocked(x));
  }
  return out;
}
/** The one or two review days after a full-length: the next two days, minus rest days and anything on/after the exam. */
export function reviewDates(flDate, { examDate = null, restDays = [] } = {}) {
  return [1, 2].map(n => addDays(flDate, n)).filter(d => !restDays.includes(dowOf(d)) && (!examDate || d < examDate));
}
/** The full-length (most recent first) that `date` is a review day for, or null. */
export const reviewedExamOn = (date, flDates, opts) => [...flDates].sort().reverse().find(f => reviewDates(f, opts).includes(date)) || null;

export const isOffDay = day => !!day && /\boff\b/i.test(day.type || '');

export function eventHash(e) { return sha(JSON.stringify([e.summary, e.start, e.end, !!e.allDay, e.done ? 1 : 0])).slice(0, 16); }
const description = key => `Planned by MCAT Ascend. Edits you make here are overwritten.\n${MARKER_PREFIX}${key}`;
export const markerOf = text => { const m = new RegExp(`${MARKER_PREFIX}([^\\s<"]+)`).exec(String(text || '').replace(/<[^>]*>/g, ' ')); return m ? m[1] : null; };

/** Busy intervals from the primary calendar -> per-date list clipped to that date, sorted and merged. */
export function busyForDate(busy, date) {
  const lo = absMin(date), hi = lo + 1440, out = [];
  for (const b of busy || []) { const s = parseNaive(b.start), e = parseNaive(b.end); if (s == null || e == null || e <= s) continue; if (e > lo && s < hi) out.push([Math.max(s, lo), Math.min(e, hi)]); }
  out.sort((a, b) => a[0] - b[0]);
  const merged = [];
  for (const iv of out) { const last = merged.at(-1); if (last && iv[0] <= last[1]) last[1] = Math.max(last[1], iv[1]); else merged.push([...iv]); }
  return merged;
}

/**
 * One day's blocks.
 * day: { date, type, phase, items:[{uid,label,cat,done}], rollovers:[{uid,label,cat}], tasks:[{id,kind,title,minutes,done,concept_id}] }
 * ctx: { settings, restDays:[0-6], dailyHours, busy:[{start,end}], examDate, now: naive "YYYY-MM-DDTHH:MM" (only used when date is today) }
 * Returns { blocks:[{key,summary,start,end,allDay,done,cat}], unscheduled:[{key,summary}], reason }.
 */
export function planDay(day, ctx) {
  const { settings: st, restDays = [], dailyHours = 0, busy = [], examDate = null, now = null } = ctx;
  const date = day.date, out = { blocks: [], unscheduled: [], reason: null };
  const mk = (key, summary, startAbs, endAbs, done, cat, allDay = false) => ({ key, summary: (done ? '✓ ' : '') + clip(summary, 110),
    start: allDay ? date : fmtNaive(startAbs), end: allDay ? addDays(date, 1) : fmtNaive(endAbs), allDay, done: !!done, cat });
  if (isExamDay(day, examDate)) { out.blocks.push(mk(`exam:${date}`, 'MCAT exam day', 0, 0, false, 'fl', true)); out.reason = 'exam day'; return out; }
  if (restDays.includes(dowOf(date))) { out.reason = 'rest day'; return out; }
  if (isOffDay(day)) { out.reason = 'off day'; return out; }

  const winStart = absMin(date, toMin(st.start)), winEnd = absMin(date, toMin(st.end));
  const real = (day.items || []).filter(i => i.cat !== 'life');
  const fl = real.filter(i => i.cat === 'fl');
  const flTask = (day.tasks || []).find(t => t.kind === 'full_length');
  if (fl.length || flTask) { // full-length day: one long block, nothing else competes with it
    const done = fl.length ? fl.every(i => i.done) : !!flTask.done;
    const simName = /\bsim\b|full.?length|\bfl\b/i; // a re-planned exam can land on an ordinary study day, so its own name comes first
    const title = [fl[0]?.label, day.type].find(x => x && simName.test(x)) || 'Full-length practice exam';
    out.blocks.push(mk(`fl:${date}`, title, winStart, winStart + FL_MINUTES, done, 'fl'));
    out.reason = 'full-length day'; return out;
  }

  // work list, in the fixed category order (stable within a category: plan order, then rollovers, then adaptive tasks)
  const hasPlanAnki = real.some(i => catOf(i.cat) === 'anki');
  const work = [];
  real.forEach((i, n) => work.push({ key: `plan:${i.uid}`, label: i.label, cat: catOf(i.cat), min: CAT_MINUTES[catOf(i.cat)], done: !!i.done, ord: n }));
  (day.rollovers || []).forEach((i, n) => work.push({ key: `plan:${i.uid}`, label: `${i.label} (carried over)`, cat: catOf(i.cat), min: CAT_MINUTES[catOf(i.cat)], done: false, ord: 1000 + n }));
  (day.tasks || []).forEach((t, n) => { const cat = TASK_CAT[t.kind]; if (!cat || (cat === 'anki' && hasPlanAnki)) return;
    work.push({ key: taskKey(date, t), label: t.title, cat, min: Math.max(10, Math.round(+t.minutes || CAT_MINUTES[cat])), done: !!t.done, ord: 2000 + n }); });
  // review day after a full-length: review that exam, and halve new questions
  const reviewTask = (day.tasks || []).some(t => t.kind === 'fl_review');
  if (day.reviewOf && !reviewTask) work.push({ key: taskKey(date, { kind: 'fl_review', title: day.reviewOf }), label: `Full-length from ${day.reviewOf}`, cat: 'review', min: 120, done: false, ord: -1 });
  const reviewDay = !!day.reviewOf || reviewTask;
  if (reviewDay) for (const w of work) if (w.cat === 'uworld') w.min = Math.ceil(w.min / 2);
  work.sort((a, b) => CAT_ORDER.indexOf(a.cat) - CAT_ORDER.indexOf(b.cat) || a.ord - b.ord);
  if (!work.length) { out.reason = 'nothing planned'; return out; }

  // scale to the daily budget, keep blocks on a 5-minute grid
  const total = work.reduce((a, w) => a + w.min, 0), budget = dailyHours > 0 ? dailyHours * 60 : total, k = Math.min(1, budget / total);
  for (const w of work) w.min = Math.max(w.cat === 'anki' ? 10 : 15, roundUp(Math.round(w.min * k), 5));

  const iv = busyForDate(busy, date);
  // Pass 1 lays out the entire day from the window start: every block (done or not) gets a slot that does not depend on what is checked,
  // so ticking a task never makes the others jump. Breaks sit between blocks as gaps.
  const place = (list, fixed, from) => {
    const placed = []; let cur = from, worked = 0;
    for (const w of list) {
      for (;;) {
        const hit = [...iv, ...fixed].filter(([bs, be]) => cur < be && cur + w.min > bs).sort((a, b) => a[1] - b[1]).at(-1);
        if (!hit) break; cur = Math.max(cur, hit[1]); worked = 0;
      }
      if (cur + w.min > winEnd) { out.unscheduled.push({ key: w.key, summary: w.label }); continue; }
      placed.push({ w, s: cur, e: cur + w.min }); cur += w.min; worked += w.min;
      if (st.break_minutes && worked >= st.break_every) { cur += st.break_minutes; worked = 0; }
    }
    return placed;
  };
  const nowAbs = now ? parseNaive(now) : null, isToday = nowAbs != null && nowAbs >= absMin(date) && nowAbs < absMin(date) + 1440;
  let placed = place(work, [], winStart);
  if (isToday) {
    // Today only: a block that is not done and whose slot has already started is re-placed after "now" (rounded to 15 min so the
    // schedule does not creep every few minutes). Done blocks keep their slot and are treated as occupied.
    const stale = new Set(placed.filter(p => !p.w.done && p.s < nowAbs).map(p => p.w.key));
    if (stale.size) {
      const keep = placed.filter(p => !stale.has(p.w.key)), fixed = keep.map(p => [p.s, p.e]);
      out.unscheduled = [];
      const redo = place(work.filter(w => stale.has(w.key)), fixed, Math.max(winStart, roundUp(nowAbs, 15)));
      const kept = new Set(keep.map(p => p.w.key));
      placed = [...keep, ...redo].sort((a, b) => a.s - b.s);
      for (const w of work) if (!kept.has(w.key) && !redo.find(r => r.w.key === w.key) && !out.unscheduled.find(u => u.key === w.key)) out.unscheduled.push({ key: w.key, summary: w.label });
    }
  }
  out.blocks = placed.map(({ w, s, e }) => mk(w.key, w.cat === 'anki' || /^(anki|uworld|cars)/i.test(w.label) ? w.label : `${CAT_LABEL[w.cat]}: ${w.label}`, s, e, w.done, w.cat));
  return out;
}

/** Whole horizon. days: [{date,...planDay input}] already restricted to the dates to schedule. Returns {desired:Map key->event, unscheduled, byDate}. */
export function planRange(days, ctx) {
  const desired = new Map(), unscheduled = [], byDate = {};
  for (const d of days) {
    const r = planDay(d, ctx); byDate[d.date] = r.reason || `${r.blocks.length} blocks`;
    for (const b of r.blocks) if (!desired.has(b.key)) desired.set(b.key, { ...b, description: description(b.key), hash: eventHash(b), date: d.date });
    for (const u of r.unscheduled) unscheduled.push({ ...u, date: d.date });
  }
  return { desired, unscheduled, byDate };
}

/**
 * Diff the desired events against what is actually on the app calendar.
 * listed: events read back from the MCAT Ascend calendar: [{id, summary, start, end, allDay, marker}] (marker = key found in the description).
 * mapping: stored rows [{key,event_id}] (only used to recognise an event whose description marker was lost).
 * today: 'YYYY-MM-DD'. Events dated before today are history and are never deleted or moved by the diff (only their ✓ is added when
 * doneKeys says the item has since been completed). Events without our marker (the user's own entries on that calendar) are never touched.
 */
export function diffPlan({ desired, listed, mapping = [], calendarId, today, doneKeys = new Set(), maxOps = 40 }) {
  if (!calendarId || calendarId === 'primary') throw new Error('refusing to plan operations without the dedicated calendar id');
  const byId = new Map(mapping.filter(m => !m.deleted).map(m => [m.event_id, m.key]));
  const present = new Map(), dupes = [];
  for (const ev of listed || []) {
    const key = ev.marker || byId.get(ev.id) || null; if (!key) continue; // not ours
    if (present.has(key)) dupes.push({ ...ev, key }); else present.set(key, ev);
  }
  const ops = [];
  for (const [key, want] of desired) {
    const have = present.get(key);
    if (!have) { ops.push({ op: 'create', key, calendarId, summary: want.summary, start: want.start, end: want.end, allDay: want.allDay, description: want.description }); continue; }
    const norm = (v, allDay) => (allDay ? String(v).slice(0, 10) : String(v).slice(0, 16));
    const same = have.summary === want.summary && !!have.allDay === want.allDay && norm(have.start, want.allDay) === want.start && norm(have.end, want.allDay) === want.end;
    if (!same)
      ops.push({ op: 'update', key, calendarId, eventId: have.id, summary: want.summary, start: want.start, end: want.end, allDay: want.allDay, description: want.description });
  }
  for (const [key, ev] of present) {
    if (desired.has(key)) continue;
    const date = String(ev.start).slice(0, 10);
    if (date < today) { // history: leave it, only add the tick
      if (doneKeys.has(key) && !/^✓/.test(ev.summary || '')) ops.push({ op: 'update', key, calendarId, eventId: ev.id, summary: '✓ ' + ev.summary, start: String(ev.start).slice(0, ev.allDay ? 10 : 16), end: String(ev.end).slice(0, ev.allDay ? 10 : 16), allDay: !!ev.allDay, description: description(key) });
      continue;
    }
    ops.push({ op: 'delete', key, calendarId, eventId: ev.id });
  }
  for (const ev of dupes) ops.push({ op: 'delete', key: ev.key, calendarId, eventId: ev.id, duplicate: true });
  const order = { delete: 0, update: 1, create: 2 };
  ops.sort((a, b) => order[a.op] - order[b.op] || (a.key < b.key ? -1 : 1));
  return { ops: ops.slice(0, maxOps), deferred: Math.max(0, ops.length - maxOps) };
}

/** Last line of defence before anything is sent: every operation must name the dedicated calendar and an app-owned key. */
export function assertSafeOps(ops, calendarId, primaryIds = []) {
  if (!calendarId) throw new Error('no dedicated calendar id');
  for (const o of ops) {
    if (o.calendarId !== calendarId) throw new Error(`operation targets calendar ${o.calendarId}, not the MCAT Ascend calendar`);
    if (primaryIds.includes(o.calendarId) || o.calendarId === 'primary') throw new Error('operation targets the primary calendar');
    if (!['create', 'update', 'delete'].includes(o.op)) throw new Error('unknown operation ' + o.op);
    if (o.op !== 'create' && !o.eventId) throw new Error('update/delete without an event id');
    if (!o.key || !/^(plan|task|fl|exam):/.test(o.key)) throw new Error('operation without an app-owned key');
  }
  return true;
}
