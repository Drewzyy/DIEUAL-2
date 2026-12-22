// Prompt-driven schedule editing: the user types what they want, Claude (through the keyless CLI login)
// proposes a list of add/edit/move/remove ops, the user previews them, then applies. Nothing changes until apply.
import { tx } from '../db.js';
import { addPlanItem, editPlanItem, removePlanItem } from './plan.js';

const NOW_SQL = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_OPS = 200;

export function planSnapshot(db, from, days = 70) {
  const to = new Date(Date.parse(from + 'T00:00:00Z') + days * 864e5).toISOString().slice(0, 10);
  const items = db.prepare(`SELECT id,date,label,cat,done_at FROM plan_item WHERE status!='dropped' AND date>=? AND date<=? ORDER BY date,idx`).all(from, to);
  const dayRows = db.prepare('SELECT date,type,phase,note FROM plan_day WHERE date>=? AND date<=? ORDER BY date').all(from, to);
  const byDay = new Map(dayRows.map(d => [d.date, { ...d, items: [] }]));
  for (const it of items) {
    if (!byDay.has(it.date)) byDay.set(it.date, { date: it.date, items: [] });
    byDay.get(it.date).items.push({ id: it.id, label: it.label, cat: it.cat || undefined, done: it.done_at ? true : undefined });
  }
  return [...byDay.values()].sort((a, b) => a.date < b.date ? -1 : 1);
}

const SYSTEM = `You edit an MCAT study schedule. You get today's date, the schedule as JSON (days with items, each item has an id), and the student's request.
Reply with ONLY a JSON object, no prose, no code fences:
{"summary":"one or two plain sentences on what you changed","ops":[...]}
Allowed ops:
{"op":"add","date":"YYYY-MM-DD","label":"text","cat":"optional category"}
{"op":"edit","id":123,"label":"new text"}
{"op":"move","id":123,"date":"YYYY-MM-DD"}
{"op":"remove","id":123}
Rules: only use ids that appear in the schedule. Never touch items marked done. Never schedule before today. Keep labels short and in the same style as existing ones. Do exactly what was asked and nothing else. If the request is unclear, return no ops and explain in summary.`;

export function parseOps(text) {
  const s = String(text || ''); const a = s.indexOf('{'), b = s.lastIndexOf('}');
  if (a < 0 || b <= a) throw Object.assign(new Error('Claude did not return a schedule change. Try rewording.'), { status: 502 });
  let j; try { j = JSON.parse(s.slice(a, b + 1)); } catch { throw Object.assign(new Error('Claude returned unreadable output. Try again.'), { status: 502 }); }
  return { summary: String(j.summary || '').slice(0, 1000), ops: Array.isArray(j.ops) ? j.ops : [] };
}

// Keep only ops that are safe to apply; describe each in plain words.
export function validateOps(db, ops, today) {
  const ok = [], rejected = [];
  const get = db.prepare("SELECT id,date,label,done_at FROM plan_item WHERE id=? AND status!='dropped'");
  for (const o of ops.slice(0, MAX_OPS)) {
    const why = r => rejected.push({ op: o, reason: r });
    if (!o || typeof o !== 'object') { why('not an object'); continue; }
    if (o.op === 'add') {
      const label = String(o.label || '').trim();
      if (!DATE.test(o.date || '') || o.date < today) { why('bad or past date'); continue; }
      if (!label) { why('empty label'); continue; }
      ok.push({ op: 'add', date: o.date, label: label.slice(0, 500), cat: o.cat ? String(o.cat).slice(0, 40) : null, text: `Add "${label}" on ${o.date}` });
      continue;
    }
    const it = get.get(+o.id);
    if (!it) { why('unknown item'); continue; }
    if (it.done_at) { why('item already done'); continue; }
    if (o.op === 'edit') {
      const label = String(o.label || '').trim();
      if (!label || label === it.label) { why('no change'); continue; }
      ok.push({ op: 'edit', id: it.id, label: label.slice(0, 500), text: `Rename "${it.label}" to "${label}" (${it.date})` });
    } else if (o.op === 'move') {
      if (!DATE.test(o.date || '') || o.date < today) { why('bad or past date'); continue; }
      if (o.date === it.date) { why('same day'); continue; }
      ok.push({ op: 'move', id: it.id, date: o.date, text: `Move "${it.label}" from ${it.date} to ${o.date}` });
    } else if (o.op === 'remove') {
      ok.push({ op: 'remove', id: it.id, text: `Remove "${it.label}" (${it.date})` });
    } else why('unknown op');
  }
  return { ops: ok, rejected };
}

export async function proposePlanChanges(db, { prompt, today, run }) {
  prompt = String(prompt || '').trim();
  if (!prompt) throw Object.assign(new Error('Type what you want changed'), { status: 400 });
  const schedule = planSnapshot(db, today);
  const user = `Today: ${today}\nSchedule:\n${JSON.stringify(schedule)}\n\nRequest: ${prompt.slice(0, 4000)}`;
  const { text } = await run({ system: SYSTEM, prompt: user });
  const { summary, ops } = parseOps(text);
  return { summary, ...validateOps(db, ops, today) };
}

export function movePlanItem(db, id, date) {
  db.prepare('INSERT OR IGNORE INTO plan_day(date) VALUES (?)').run(date);
  const idx = (db.prepare('SELECT max(idx) m FROM plan_item WHERE date=?').get(date)?.m ?? -1) + 1;
  return db.prepare(`UPDATE plan_item SET date=?, idx=?, orig_date=coalesce(orig_date,date), status_note='moved by you', updated_at=${NOW_SQL} WHERE id=?`).run(date, idx, id).changes;
}

// Re-validates against the current DB so a stale preview cannot apply unsafe ops.
export function applyPlanChanges(db, { ops, today }) {
  const { ops: good, rejected } = validateOps(db, Array.isArray(ops) ? ops : [], today);
  tx(db, () => {
    for (const o of good) {
      if (o.op === 'add') addPlanItem(db, o);
      else if (o.op === 'edit') editPlanItem(db, o.id, { label: o.label });
      else if (o.op === 'move') movePlanItem(db, o.id, o.date);
      else if (o.op === 'remove') removePlanItem(db, o.id);
    }
  });
  db.prepare("INSERT OR REPLACE INTO app_meta(key,value) VALUES ('plan_ai_last',?)").run(JSON.stringify({ at: new Date().toISOString(), applied: good.length }));
  return { applied: good.length, rejected };
}
