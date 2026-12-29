// Spreadsheet-style tracker views built only from stored attempts (Question Review, Weak Topic Tracker, Cross-Exam Patterns).
import { canonList, NEEDS_REASON } from './errorTypes.js';
const SESSION_RE = /^(.+?) \d{4}-\d{2}-\d{2}/;
export function sessionLabel(source, externalId) {
  const m = SESSION_RE.exec(externalId || '');
  // 'other' is a question from a site the extension doesn't recognise, not an error type
  return m ? m[1] : source === 'other' ? 'Other site' : String(source || 'manual').toUpperCase();
}
function rows(db) {
  return db.prepare(`SELECT a.id, a.attempted_at, a.correct, a.seconds, a.confidence, a.my_answer, a.correct_answer, a.reasoning, q.stem_note, q.source, q.external_id, q.section,
      coalesce(nullif(trim(q.topic_label),''), c.name, t.name) topic, mr.guessed, mr.id missed_id,
      (SELECT group_concat(category) FROM error_classification e WHERE e.missed_id = mr.id) cats
    FROM question_attempt a JOIN question_record q ON q.id = a.question_id
    LEFT JOIN concept c ON c.id = q.concept_id LEFT JOIN topic t ON t.id = coalesce(q.topic_id, c.topic_id)
    LEFT JOIN missed_review mr ON mr.attempt_id = a.id ORDER BY a.attempted_at, a.id`).all()
    .map(r => ({ ...r, cats: canonList(r.cats?.split(',')) }));
}
const LABELS = [['mine', 'My reasoning'], ['gap', 'Reasoning gap'], ['aamc', 'AAMC logic'], ['move', '528 move']];
export function parseReasoning(text) {
  const out = {}; if (!text) return out;
  const re = new RegExp(`^(${LABELS.map(l => l[1]).join('|')}):\\s*`, 'i'); let cur = 'mine';
  for (const line of String(text).split('\n')) {
    const m = re.exec(line);
    if (m) { cur = LABELS.find(l => l[1].toLowerCase() === m[1].toLowerCase())[0]; line.slice(m[0].length) && (out[cur] = ((out[cur] ? out[cur] + '\n' : '') + line.slice(m[0].length))); }
    else if (line.trim()) out[cur] = (out[cur] ? out[cur] + '\n' : '') + line;
  }
  return out;
}
// A full-length session: its label or source names an FL / full-length / sample test.
const FL_RE = /\bFL\s?\d*\b|full[- ]?length|sample test|practice exam/i;
export const isFullLength = r => FL_RE.test(sessionLabel(r.source, r.external_id)) || FL_RE.test(r.source || '');
function patterns(all) {
  const sessions = [], grid = {};
  for (const r of all) {
    const s = sessionLabel(r.source, r.external_id);
    if (!sessions.includes(s)) sessions.push(s);
    if (r.correct) continue;
    for (const c of r.cats.length ? r.cats : [NEEDS_REASON]) { grid[c] ??= {}; grid[c][s] = (grid[c][s] || 0) + 1; }
  }
  const sum = c => Object.values(grid[c]).reduce((x, y) => x + y, 0);
  const categories = Object.keys(grid).sort((a, b) => sum(b) - sum(a)).map(c => ({ category: c, total: sum(c), by_session: grid[c],
    streak: Math.max(0, ...sessions.map((_, i) => { let n = 0; while (i + n < sessions.length && grid[c][sessions[i + n]]) n++; return n; })) }));
  return { sessions, categories };
}
const priority = (missed, pct) => missed >= 3 || (pct < 0.5 && missed >= 2) ? 'High' : missed >= 2 || pct < 0.7 ? 'Medium' : 'Low';
export function trackerReport(db) {
  const all = rows(db);
  const n = all.length, k = all.reduce((s, r) => s + r.correct, 0);
  const guesses = all.filter(r => r.guessed === 1 || r.confidence === 1).length;
  const topics = new Map();
  for (const r of all) {
    if (!r.topic) continue;
    const key = `${r.section || ''}|${r.topic.trim().toUpperCase()}`;
    const t = topics.get(key) || { topic: r.topic.trim(), section: r.section || null, seen: 0, missed: 0, last: null };
    t.seen++; if (!r.correct) t.missed++; t.last = r.attempted_at; topics.set(key, t);
  }
  const list = [...topics.values()].map(t => ({ ...t, correct: t.seen - t.missed, pct_correct: (t.seen - t.missed) / t.seen, priority: priority(t.missed, (t.seen - t.missed) / t.seen) }));
  const most_missed = list.filter(t => t.missed > 0).sort((a, b) => b.missed - a.missed || a.pct_correct - b.pct_correct || b.seen - a.seen).map((t, i) => ({ rank: i + 1, ...t }));
  const lowest_accuracy = list.filter(t => t.seen >= 2).sort((a, b) => a.pct_correct - b.pct_correct || b.seen - a.seen).map((t, i) => ({ rank: i + 1, ...t }));
  const pat = patterns(all), fl = patterns(all.filter(r => isFullLength(r)));
  const { sessions, categories } = pat;
  const log = all.slice(-200).reverse().map(r => ({ id: r.id, reasoning: r.reasoning, date: r.attempted_at, session: sessionLabel(r.source, r.external_id), section: r.section, topic: r.topic,
    result: r.correct ? 'Y' : (r.guessed === 1 || r.confidence === 1) ? 'G' : 'N', seconds: r.seconds, category: r.correct ? null : r.cats.join(', ') || NEEDS_REASON,
    missed_id: r.missed_id,
    confidence: r.confidence, my_answer: r.my_answer, correct_answer: r.correct_answer, summary: r.stem_note, responses: parseReasoning(r.reasoning) }));
  return { totals: { logged: n, pct_correct: n ? k / n : null, guess_rate: n ? guesses / n : null,
      avg_seconds: (() => { const t = all.filter(r => r.seconds > 0); return t.length ? t.reduce((s, r) => s + r.seconds, 0) / t.length : null; })() },
    most_missed, lowest_accuracy, sessions, categories, full_lengths: fl, log };
}
