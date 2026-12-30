// MCAT Ascend UI. No framework; DOM built with h() so user text is never parsed as HTML.
import * as LM from './labs-math.js';
import { parseRoute } from './route.js';
const TOKEN = document.querySelector('meta[name=ascend-token]').content;
const $ = s => document.querySelector(s);
const api = async (path, opts = {}) => {
  const r = await fetch('/api' + path, { ...opts, headers: { 'content-type': 'application/json', 'x-ascend-token': TOKEN, ...(opts.headers || {}) },
    body: opts.body && typeof opts.body !== 'string' ? JSON.stringify(opts.body) : opts.body });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(j.error || `HTTP ${r.status}`), { kind: j.kind, hint: j.hint, status: r.status });
  return j;
};
// A submit or button that posts must not post again (double click, double Enter) while its first request is still out.
const oneAtATime = fn => { let busy = false; return async function (e) {
  if (e?.type === 'submit') e.preventDefault();
  if (busy) return; busy = true;
  try { await fn.call(this, e); } finally { busy = false; }
}; };
// Toggle chips: the look ('on') and aria-pressed change together.
const setOn = (el, on) => { el.classList.toggle('on', !!on); el.setAttribute('aria-pressed', String(!!on)); };
const chip = (on, attrs, ...kids) => h('span', { class: 'chip' + (on ? ' on' : ''), role: 'button', tabindex: 0, 'aria-pressed': String(!!on), ...attrs }, ...kids);
// Anything that only claims to be a button gets a real button's keys.
document.addEventListener('keydown', e => {
  if ((e.key !== 'Enter' && e.key !== ' ') || e.ctrlKey || e.metaKey || e.altKey || !e.target.matches?.('[role=button]:not(button, a, input)')) return;
  e.preventDefault();
  if (!e.repeat) e.target.click();
});
const localToday = () => new Date().toLocaleDateString('en-CA');
function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'onsubmit') el.addEventListener('submit', oneAtATime(v));
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const k of kids.flat(Infinity)) if (k != null && k !== false) el.append(k instanceof Node ? k : String(k));
  return el;
}
// replaceChildren/append print null and false as text ("nullnull"). Skip them the same way h() does.
for (const m of ['replaceChildren', 'append']) { const orig = Element.prototype[m]; Element.prototype[m] = function (...k) { return orig.apply(this, k.filter(x => x != null && x !== false)); }; }
const pct = (x, d = 0) => x == null ? '—' : `${(x * 100).toFixed(d)}%`;
const fmtDate = s => s ? new Date(s.length === 10 ? s + 'T12:00:00' : s).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) : '—';
const toast = msg => { const t = $('#toast'); t.textContent = msg; t.classList.add('show'); clearTimeout(toast.t); toast.t = setTimeout(() => t.classList.remove('show'), 2600); };
const fail = e => toast(e.message || String(e));
const SECTION_NAMES = { CP: 'Chem/Phys', CARS: 'CARS', BB: 'Bio/Biochem', PS: 'Psych/Soc', ALL: 'Reasoning skills' };
const repSection = s => s === '?' ? 'No concept tagged' : SECTION_NAMES[s] || s;
let META = { error_categories: [], sources: [] }, PROFILE = {}, CONCEPTS = [];

// ---------- contextual help ----------
const INFO = {
  dashboard: ['Dashboard', 'Your command center. Every number here is computed from records you logged or synced: question attempts, Anki reviews, exams, sessions. Empty cards mean no data yet, never a guess.'],
  mission: ["Today's mission", 'Built each morning from your data: due Anki reviews, undiagnosed misses, concepts whose estimated recall has decayed, weak concepts, and resource pace. Each task states why it is there. It fits your daily hours and skips rest days. Regenerate after logging new work. You can rename or delete any row (the ☰ button), change its planned amount and record what you actually did; Regenerate keeps those changes. An amount on a UWorld or other question-bank row is added to that bank\'s done count.'],
  readiness: ['Score trajectory', 'Full-length scores over time with a 3-exam rolling average. A trend line is only shown after three scored exams, and it is descriptive, not a prediction.'],
  sections: ['Section accuracy', 'Share of your logged attempts answered correctly, per MCAT section. Small samples are noisy; the n shows how many attempts back each number.'],
  weakest: ['Weakest concepts', 'Concepts with at least 2 attempts, ranked by smoothed accuracy (correct+1)/(attempts+2). Smoothing stops a single attempt from reading as 0% or 100%.'],
  calibration: ['Confidence calibration', 'How accurate you are at each confidence level (1 = guess, 4 = certain). Well calibrated: accuracy rises with confidence. High-confidence misses usually mean a misconception, not a gap.'],
  streak: ['Streak and XP', 'A day counts if you logged questions, Anki reviews, or a completed focus session. XP rewards confident correct answers, diagnosed and resolved misses, completed tasks, and full-lengths. Daily caps stop farming trivial actions.'],
  strategies: ['Strategies', 'Timing grids and targeted advice imported from your Command Center file, and your own notes per section. Notes are stored in the app, sync between devices, and are written to your Obsidian vault.'],
  arsenal: ['Your arsenal', 'The resources, decks and links from your Command Center file. Progress is derived, never typed: planned tasks checked off (matched to each resource by name and dates) and questions you logged here. Pace is what is left divided by days until access ends. Links are only checked for obvious placeholders; the app never opens them, so none is ever shown as confirmed working.'],
  resources: ['Resource bank', 'Each resource you own, most urgent first: items left, percent done, days until access ends and the daily pace needed. "Done" is the count you enter (type a number and press Update; negative undoes). "Logged here" counts questions you recorded in this app under that source since the start date, shown separately so you can see the gap.'],
  missed: ['Question analytics', 'Your stats and, for every question you logged (mostly from the extension), what you said: your answer vs the key, confidence, time, and your reasoning, gap, AAMC logic and 528 move. The fix queue underneath holds misses still to resolve. Every question lands there: misses, guesses, and clean correct answers. Correct answers get a 528 tune-up (mindset, strategy, time) and resolve once you write one. Misses and guesses get a full diagnosis: what was tested, why you missed it, the corrected understanding, and error types. It is only marked resolved after you later answer the same concept correctly with confidence on a different day. Reading the explanation is not enough.'],
  topic: ['Topic drill', 'One topic in one place: video links, the questions you missed in it (not yet reviewed first, oldest first), matching Anki tags from your synced cards, and lock-in progress. Locked in means at least 4 of your last 5 attempts in the topic were right and your latest finished review of it said "Yes". Khan Academy links are hand-picked course or unit pages that the app has not checked.'],
  blind: ['Blind review', 'Before checking the answer, re-answer the question untimed. If you get it right on blind review, the issue was likely timing or test conditions; if not, it is a knowledge or reasoning gap.'],
  patterns: ['Error patterns', 'Counts of your error categories in the last 60 days, and concepts you have missed more than once. This is what the planner uses to pick remediation.'],
  practice: ['Practice exams', 'Build a timed or untimed set from your verified original questions (each was solved blind by a second model). Timed sets use the real MCAT pace scaled to your set size: 95 min per 59 science questions, 90 min per 53 CARS. The answer key stays on the server until you finish. Cross out choices, flag questions, rate your confidence, and highlight passage text (highlights are kept only with that set). Finishing logs every answered question as an attempt, so misses and guesses go to Missed Questions.'],
  reports: ['Weekly and monthly report', 'The last 7 or 30 days compared with the period before. Everything comes from stored records: question attempts, finished focus blocks, the imported plan, Anki review answers, classified misses, finished question reviews, concept memory state and full-length scores. A comparison appears only when both periods have enough data; otherwise the card says what is missing. Concept trends compare this period with everything before it and need at least 2 attempts on each side.'],
  questions: ['Question lab', 'Log attempts from any qbank (metadata and your own notes only, not copyrighted question text), or practice original questions generated for your weak concepts. Generated questions are only shown if an independent model solved them blind and agreed with the key.'],
  anki: ['Anki and retention', 'Syncs cards and review history from Anki through the AnkiConnect add-on (code 2055492159): the first sync reads everything, later ones only new reviews and changed cards (Full resync re-reads all). You can also drop an .apkg/.colpkg or a text export anywhere in the app. Retention = share of mature/young review answers not pressed Again in 30 days. Read-only: Ascend never reschedules cards.'],
  curriculum: ['Curriculum', 'The AAMC content outline: foundational concepts and content categories, with a starting set of concepts under each. Coverage shows which concepts have notes in your vault and whether they are verified.'],
  exams: ['Full-length exams', 'Log every full-length. Section scores must be 118-132 and must sum to the total.'],
  tutor: ['AI tutor', 'Ask anything from any screen (Ctrl+/). For "Teach me" and "Why was I wrong?" it works Socratically: you try first, you get at most two hints, then the answer, the reason and one retrieval question (say "just tell me" to skip ahead). The tutor searches your vault, sees your weak concepts and error patterns, and knows which screen you are on. Simple questions go to a fast model; passage, calculation and multi-step questions escalate. Runs through Claude Code signed in with your Claude account (Settings → AI); no API key.'],
  obsidian: ['Obsidian vault', 'Markdown notes are the source of truth. Ascend keeps a local search index and re-indexes only changed files. It never overwrites an existing note.'],
  pomodoro: ['Focus timer', 'Completed focus blocks of 20+ minutes count toward your streak and study time. Interruptions are tracked so you can see focus quality.'],
  sync: ['Sync across devices', 'Works with any free cloud folder (Google Drive, OneDrive, iCloud Drive, Dropbox); Obsidian Sync is not required. Each device writes its own file into your vault every time you change something, and reads the other devices\' files every 20 seconds. Because each file has only one writer, sync services never create conflicting copies. Logged questions, misses, exams, sessions, resources, settings, generated questions, reflections, your plan and the changes you make to daily tasks merge; edits and deletes of attempts and exams carry over, and clearing a reflection clears it everywhere; when the same item was edited on two devices, the most recent edit wins. Not synced: Anki data (each device syncs its own Anki).'],
  videos: ['Video Library', 'Videos, audio and reading you trust, tied to concepts. Curated rows were fetched and confirmed on the date shown (the current set is Wikipedia articles; no Khan Academy or YouTube page could be confirmed from the build environment). Rows you add are labelled "added by you" and are only called reachable after you press Check link and the fetch succeeds. Start times are whatever you type. Suggestions on the dashboard come from your weakest concepts and say why. An audio entry can get one retrieval question from the tutor, written from the concept, not from the audio.'],
  labs: ['Interactive labs', 'Three simplified teaching models that run entirely in this window: amino acid charge vs pH, Michaelis-Menten with inhibitors, and a DC circuit. They are for building intuition and checking your own calculations, not for exam-exact numbers (real pKa values shift with context, and real enzymes and circuits have more going on). Nothing you do here is stored.'],
  notifications: ['Notifications', 'The app can remind you about the morning mission, a study block, an evening check-in, Anki reviews that are due and resources about to expire. Everything is computed from your records; a reminder with nothing to say is not sent. Each reminder can go to this computer, to Discord (see the Discord card), or both. Quiet hours, a daily limit, snooze and pause are yours to set. If a reminder is ignored three days in a row it moves 30 minutes later, never past your latest time. Times are your computer\'s local time.'],
  methods: ['What works for you', 'The tutor explains a concept with one of four methods in rotation (analogy, worked example, diagram description, mnemonic) and remembers which. Attempts you log on that concept at least 2 days later are the delayed check. Nothing is shown for a method until 5 concepts have such attempts, and a comparison needs two methods with enough data. It is a pattern in your own records, not an experiment: concepts differ in difficulty.'],
  weaktopics: ['Weakest topics', 'Your own topic labels from logged questions (including your imported tracker), merged regardless of capitalization, ranked by accuracy. Needs at least 2 attempts. Unlike Weakest concepts, this works even when a label is too broad to map to one curriculum concept.'],
  analytics: ['Analytics', 'Deeper cuts of the same records: timing, calibration, patterns, and per-concept mastery estimates combining accuracy with modeled recall decay (FSRS).'],
};
const info = key => h('button', { class: 'info', 'aria-label': `About ${INFO[key]?.[0]}`, title: 'What is this?', onclick: () => modal(INFO[key][0], h('p', {}, INFO[key][1])) }, 'i');
function modal(title, ...body) {
  const back = $('#modal'); back.replaceChildren(h('div', { class: 'modal', role: 'dialog', 'aria-modal': 'true' }, h('h2', {}, title), ...body,
    h('div', { class: 'row', style: { justifyContent: 'flex-end', marginTop: '14px' } }, h('button', { onclick: () => (back.hidden = true) }, 'Close'))));
  back.hidden = false; back.onclick = e => { if (e.target === back) back.hidden = true; };
  back.querySelector('button:last-child').focus({ preventScroll: true });
}

// ---------- score privacy ----------
// One preference hides exam scores everywhere. Toggling rewrites the page in place so typed input is kept.
const scoresHidden = () => localStorage.getItem('hideScores') === '1';
const scoreText = v => scoresHidden() ? '•••' : String(v ?? '—');
const scoreSpan = v => v == null || v === '' ? '—' : h('span', { 'data-score': String(v) }, scoreText(v));
function applyScores() {
  const off = scoresHidden();
  document.body.classList.toggle('hide-scores', off);
  document.querySelectorAll('[data-score]').forEach(e => (e.textContent = scoreText(e.dataset.score)));
  document.querySelectorAll('input[data-score-input]').forEach(e => (e.type = off ? 'password' : 'number'));
  document.querySelectorAll('button.eye').forEach(b => { b.textContent = off ? '🙈' : '👁'; b.setAttribute('aria-label', off ? 'Show scores' : 'Hide scores'); b.title = b.getAttribute('aria-label'); });
}
function eyeButton() {
  const off = scoresHidden(), label = off ? 'Show scores' : 'Hide scores';
  return h('button', { type: 'button', class: 'eye', 'aria-label': label, title: label, onclick: () => { try { localStorage.setItem('hideScores', scoresHidden() ? '0' : '1'); } catch {} applyScores(); } }, off ? '🙈' : '👁');
}
const scoreChart = (points, opts) => h('div', { class: 'score-chart' }, lineChart(points, opts));
applyScores();

// ---------- routing ----------
const ROUTES = [
  ['dashboard', 'Dashboard', '◎'], ['session', 'Today', '▷'], ['calendar', 'Calendar', '▦'], ['tutor', 'Tutor', '✦'], ['practice', 'Practice Exams', '◴'],
  ['missed', 'Past problems', '✕'], ['drill', 'Learn / practice', '⚡'], ['plan', 'Plan Re-optimizer', '⇄'], ['anki', 'Anki', '↻'], ['curriculum', 'Curriculum', '≡'], ['exams', 'Full-Length Exams', '◷'],
  ['strategies', 'Strategy', '◈'], ['videos', 'Video Library', '▶'], ['labs', 'Labs', '⚗'], ['analytics', 'Stats', '∿'], ['reports', 'Reports', '▤'], ['obsidian', 'Obsidian', '◆'], ['settings', 'Settings', '⚙'], ['help', 'Help Center', '¿'],
];
const VIEWS = {};
let current = 'session', currentParam = null;
let goSeq = 0;
async function go(route) {
  let { view, param } = parseRoute(route);
  if (view === 'missions') view = 'session'; // old links: the checklist lives in Today
  if (view === 'topic' && !param && current === 'topic') param = currentParam; // go(current) redraws the same topic
  if (!VIEWS[view] || (view === 'topic' && !param)) { view = 'session'; param = null; }
  if (view !== 'session') document.body.classList.remove('focus-mode');
  // Re-rendering the same view (e.g. after ticking a checkbox) keeps the scroll position instead of jumping to the top.
  const same = view === current && param === currentParam && $('#main').childElementCount > 0;
  const keep = same ? [window.scrollY, $('#main').scrollTop, document.scrollingElement?.scrollTop || 0] : null;
  current = view; currentParam = param;
  const hash = param ? `${view}/${param}` : view;
  if (location.hash.slice(1) !== hash) history.replaceState(null, '', '#' + hash);
  renderNav();
  const main = $('#main');
  if (!keep) main.replaceChildren(h('p', { class: 'skel' }, 'Loading…'));
  const tok = ++goSeq;
  try { const [v, tt] = await Promise.all([VIEWS[current](currentParam), tabTasks(current)]); if (tok !== goSeq) return; if (tt && v.children.length) v.insertBefore(tt, [...v.children].find(c => c.tagName !== 'H1' && !c.classList.contains('sub')) || null); main.replaceChildren(v); } catch (e) { main.replaceChildren(h('div', { class: 'card' }, h('h2', {}, 'Something went wrong'), h('p', { class: 'bad' }, e.message), h('button', { onclick: () => go(current) }, 'Retry'))); }
  main.focus({ preventScroll: true });
  if (keep) { main.scrollTop = keep[1]; if (document.scrollingElement) document.scrollingElement.scrollTop = keep[2]; window.scrollTo(0, keep[0]); }
  renderCountdown(); updateMini();
}
const refreshCurrentView = () => go(current);
// Error type names, the same everywhere. A miss with no type is waiting for the student's reason.
const catLabel = c => META.error_labels?.[c] || (c === 'needs_reason' ? 'Needs your reason' : c);
const catLabels = list => String(list).split(', ').map(catLabel).join(', ');
// One click types a miss. Shown wherever a miss has none.
function reasonPicker(missedId) {
  const save = async c => {
    try {
      document.querySelectorAll('[data-draft]').forEach(el => el.stashDraft()); // the redraw must not lose typed notes
      await api(`/missed/${missedId}`, { method: 'PUT', body: { categories: [c] } });
      if (drafts.get(missedId)) drafts.get(missedId).cats = null;
      toast(`Saved as ${catLabel(c)}`); go(current);
    } catch (e) { fail(e); }
  };
  return h('div', { class: 'chips', 'data-testid': 'reason-picker', 'data-miss': missedId, style: { marginTop: '8px', alignItems: 'center' } },
    h('span', { class: 'tag warn' }, 'Needs your reason'),
    META.error_categories.map(c => h('button', { class: 'chip', 'data-cat': c, onclick: () => save(c) }, catLabel(c))));
}
let openMissed = 0;
const PRIMARY = ['session', 'calendar', 'missed', 'analytics', 'drill', 'strategies', 'tutor', 'anki', 'settings'];
function renderNav() {
  const link = ([id, label, icon]) => h('a', { href: '#' + id, class: id === current ? 'active' : '', 'data-tour': 'nav-' + id, 'aria-current': id === current ? 'page' : null },
    h('span', { 'aria-hidden': 'true', style: { width: '16px', textAlign: 'center' } }, icon), label, id === 'missed' && openMissed ? h('span', { class: 'badge' }, openMissed) : null);
  const main = PRIMARY.map(id => ROUTES.find(r => r[0] === id)).filter(Boolean), rest = ROUTES.filter(r => !PRIMARY.includes(r[0]));
  const more = h('details', { class: 'nav-more', open: rest.some(r => r[0] === current) ? '' : null }, h('summary', {}, 'More tools'), ...rest.map(link));
  $('#nav').replaceChildren(...main.map(link), more);
}
function renderCountdown() {
  const el = $('#countdown');
  if (!PROFILE.exam_date) { el.replaceChildren(h('div', { class: 'muted' }, 'No exam date'), h('a', { href: '#settings' }, 'Set it')); return; }
  if (PROFILE.exam_date < localToday()) { el.replaceChildren(h('div', { class: 'muted' }, 'Exam date has passed'), h('a', { href: '#settings' }, 'Update it')); return; }
  const d = Math.round((Date.parse(PROFILE.exam_date) - Date.parse(localToday())) / 86400000); // whole calendar days, as the server counts them
  el.replaceChildren(h('div', { class: 'big' }, d >= 0 ? d : 0, h('small', { class: 'muted', style: { fontSize: '13px', fontWeight: 500 } }, ' days')),
    h('div', { class: 'muted' }, `to ${fmtDate(PROFILE.exam_date)}${PROFILE.target_score ? ` · target ${PROFILE.target_score}` : ''}`));
}
window.addEventListener('hashchange', () => go(location.hash.slice(1)));
const page = (title, key, sub, ...body) => h('div', {}, h('h1', {}, title, key ? info(key) : null), sub ? h('p', { class: 'sub' }, sub) : null, ...body);

// ---------- charts (inline SVG) ----------
function lineChart(points, { w = 520, hgt = 160, min, max, label = v => v } = {}) {
  if (!points.length) return h('div', { class: 'empty' }, 'No data yet');
  const ys = points.map(p => p.y), lo = min ?? Math.min(...ys) - 2, hi = max ?? Math.max(...ys) + 2;
  const x = i => 30 + (points.length === 1 ? (w - 40) / 2 : i * (w - 40) / (points.length - 1)), y = v => 10 + (hgt - 30) * (1 - (v - lo) / (hi - lo || 1));
  const ns = 'http://www.w3.org/2000/svg', svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', `0 0 ${w} ${hgt}`); svg.setAttribute('width', '100%'); svg.setAttribute('role', 'img');
  const add = (t, a, txt) => { const e = document.createElementNS(ns, t); for (const k in a) e.setAttribute(k, a[k]); if (txt != null) e.textContent = txt; svg.append(e); return e; };
  for (const v of [lo, (lo + hi) / 2, hi]) { add('line', { x1: 30, x2: w - 10, y1: y(v), y2: y(v), stroke: 'currentColor', 'stroke-opacity': .1 }); add('text', { x: 0, y: y(v) + 3, class: 'y-val' }, Math.round(v)); }
  const series = (key, color, dash) => { const pts = points.filter(p => p[key] != null); if (!pts.length) return;
    add('polyline', { points: pts.map(p => `${x(points.indexOf(p))},${y(p[key])}`).join(' '), fill: 'none', stroke: color, 'stroke-width': 2, 'stroke-dasharray': dash || '' });
    for (const p of pts) add('circle', { cx: x(points.indexOf(p)), cy: y(p[key]), r: 3, fill: color }); };
  series('y', 'var(--accent)'); series('y2', 'var(--faint)', '4 4');
  points.forEach((p, i) => { if (points.length < 9 || i % Math.ceil(points.length / 8) === 0) add('text', { x: x(i) - 12, y: hgt - 4 }, label(p.x)); });
  svg.setAttribute('aria-label', `Line chart, ${points.length} points`);
  return svg;
}
function bars(items) {
  if (!items.length) return h('div', { class: 'empty' }, 'No data yet');
  return h('div', {}, items.map(it => h('div', { style: { margin: '8px 0' } },
    h('div', { class: 'row between' }, h('span', {}, it.label), h('span', { class: 'muted' }, it.value)),
    h('div', { class: 'bar' }, h('i', { style: { width: `${Math.max(2, Math.min(100, it.frac * 100))}%`, background: it.color || '' } })))));
}

// ---------- Dashboard ----------
function motivationCard(m) {
  const cmp = (a, b, unit = '') => a == null ? 'no data yet' : b == null ? `${a}${unit}` : `${a}${unit} (last week ${b}${unit})`;
  return h('div', { class: 'card', style: { marginBottom: '16px' } },
    h('h2', {}, 'Momentum'),
    h('div', { class: 'row', style: { gap: '18px', flexWrap: 'wrap' } },
      h('div', {}, h('div', { class: 'muted' }, 'Streak'), h('b', {}, `${m.streak} day${m.streak === 1 ? '' : 's'}`)),
      h('div', {}, h('div', { class: 'muted' }, 'Questions this week'), h('b', {}, cmp(m.this_week.questions, m.last_week.questions))),
      h('div', {}, h('div', { class: 'muted' }, 'Accuracy this week'), h('b', {}, cmp(m.this_week.accuracy, m.last_week.accuracy, '%'))),
      h('div', {}, h('div', { class: 'muted' }, 'Today'), h('b', {}, `${m.today.questions} questions, plan ${m.today.plan_done}/${m.today.plan_total}`)),
      h('div', {}, h('div', { class: 'muted' }, 'Concepts mastered in drills'), h('b', {}, String(m.drill_mastered))),
      h('div', {}, h('div', { class: 'muted' }, 'Best day'), h('b', {}, m.best_day ? `${m.best_day.n} questions (${m.best_day.d})` : 'no data yet'))),
    h('div', { class: 'row', style: { gap: '4px', marginTop: '8px' } }, ...m.last7.map(d => h('span', { title: d.date, style: { width: '14px', height: '14px', borderRadius: '3px', background: d.active ? 'var(--good, #3a3)' : 'var(--line, #444)' } }))),
    m.wins.length ? h('ul', { style: { margin: '8px 0 0' } }, ...m.wins.map(w => h('li', {}, w))) : null,
    m.next ? h('p', { style: { margin: '8px 0 0' } }, h('b', {}, 'Next: '), m.next) : null);
}
VIEWS.dashboard = async () => {
  await api('/mission'); // ensures today's mission exists
  const [dash, plan] = await Promise.all([api('/dashboard'), api('/plan/today')]);
  openMissed = dash.open_missed; renderNav();
  const a = dash.attempts, s = dash.streak, ex = dash.exams, anki = dash.anki;
  const latest = ex.exams.filter(e => e.total).at(-1);
  const coach = PROFILE.coach_image ? h('img', { src: PROFILE.coach_image, alt: '' }) : null;
  const nextTask = dash.mission?.tasks.find(t => !t.done);
  const nextPlan = plan?.today.find(i => !i.done_at);
  const mot = await api('/motivation').catch(() => null);
  const [openTopic, nextTopic] = await api('/review/open-topics');
  return page(greeting(), 'dashboard', null,
    h('div', { class: 'card', style: { marginBottom: '16px' } }, h('button', { class: 'primary', 'data-testid': 'start-session', onclick: () => go('session') }, "▷ Start today's session"), ' One ordered list for the day, read aloud, with timers.'),
    openTopic ? h('div', { class: 'card', style: { marginBottom: '16px' }, 'data-testid': 'open-topic' }, h('h2', {}, 'Open topic'),
      h('a', { href: '#topic/' + openTopic.topic_id }, `${openTopic.topic_id} · ${openTopic.name}`),
      h('div', { class: 'muted' }, `Last review: ${openTopic.understood === 'no' ? 'No' : 'Partly'} · ${fmtDate(openTopic.reviewed_at)}`),
      nextTopic ? h('p', { style: { margin: '8px 0 0' } }, h('a', { href: '#topic/' + nextTopic.topic_id, title: nextTopic.name }, 'Next topic →')) : null) : null,
    mot ? motivationCard(mot) : null,
    !plan?.imported ? h('div', { class: 'card', style: { marginBottom: '16px' }, 'data-testid': 'no-plan' }, h('h2', {}, 'No plan imported'),
      h('p', { class: 'muted' }, 'Plan progress appears once a study plan is imported.'), h('a', { href: '#settings' }, 'Go to Settings')) : null,
    plan?.imported ? h('div', { class: 'grid', style: { marginBottom: '16px' } },
      h('div', { class: 'card', style: { gridColumn: 'span 9' } },
        h('div', { class: 'row', style: { gap: '28px', alignItems: 'flex-start' } },
          h('div', {}, h('div', { class: 'stat' }, plan.remaining), h('div', { class: 'muted' }, 'plan tasks remaining')),
          h('div', {}, h('div', { class: 'stat' }, pct(1 - plan.remaining / plan.all_total)), h('div', { class: 'muted' }, 'of plan complete')),
          h('div', { class: 'grow' }, h('div', { class: 'muted', style: { fontSize: '12px' } }, 'Next up today'),
            h('div', { style: { fontWeight: 600 } }, nextPlan ? nextPlan.label : plan.done === plan.total ? 'Today is done.' : 'Clear your rollovers.'),
            h('a', { href: '#missions' }, 'Open checklist'))),
        h('h3', {}, 'Phase progress'),
        h('div', { class: 'phases' }, plan.phases.filter(p => p.phase !== 'exam').map(p => h('div', { class: 'phase-pill' + (plan.day.date >= p.start && plan.day.date <= p.end && p.phase !== 'fl' ? ' current' : '') },
          h('b', {}, p.phase === 'fl' ? 'Full-lengths' : p.phase === 'taper' ? 'Taper' : p.label || 'Other'), h('div', { class: 'muted', style: { fontSize: '12px' } }, `${fmtDate(p.start)} – ${fmtDate(p.end)} · ${p.done}/${p.total}`),
          h('div', { class: 'bar', style: { marginTop: '6px' } }, h('i', { style: { width: pct(p.done / p.total) } }))))),
        h('h3', {}, 'Resource progress'),
        h('div', { class: 'phases' }, plan.categories.filter(c => !['life', 'fl'].includes(c.cat)).map(c => h('div', { class: 'phase-pill' },
          h('div', { class: 'stat', style: { fontSize: '22px' } }, `${c.done}/${c.total}`), h('div', { class: 'muted', style: { fontSize: '12px' } }, `${CAT_LABEL[c.cat] || c.cat || 'Other'} tasks`),
          h('div', { class: 'bar', style: { marginTop: '6px' } }, h('i', { style: { width: pct(c.done / c.total) } })))))),
      h('div', { style: { gridColumn: 'span 3' } }, coachCard(plan))) : null,
    h('div', { class: 'card', style: { marginBottom: '16px' } }, h('div', { class: 'coach' }, plan?.imported ? null : coach,
      h('div', { class: 'grow' }, h('div', { class: 'muted', style: { fontSize: '12px' } }, `${PROFILE.coach_name || 'Coach'} · highest-value next step`),
        h('div', { style: { fontSize: '16px', fontWeight: 600 } }, nextTask ? nextTask.title : dash.mission?.tasks.length ? 'All tasks done today. Log what you did and rest.' : dash.exam_passed ? 'Exam date has passed. Update it in Settings.' : PROFILE.exam_date === localToday() ? 'Exam day. No study tasks needed. Good luck.' : 'Set your exam date and daily hours in Settings, then log some practice.'),
        nextTask ? h('div', { class: 'why' }, nextTask.reason) : null),
      h('button', { class: 'primary', onclick: () => go('missions') }, 'Open mission'))),
    h('div', { class: 'grid' },
      h('div', { class: 'card c3' }, h('h2', {}, 'Latest full-length', info('readiness'), eyeButton()), h('div', { class: 'stat' }, scoreSpan(latest?.total), latest ? h('small', {}, fmtDate(latest.taken_on)) : null),
        h('div', { class: 'muted' }, PROFILE.target_score && latest ? [scoreSpan(PROFILE.target_score - latest.total > 0 ? `${PROFILE.target_score - latest.total} below` : 'at or above'), ' target'] : `${ex.exams.length} logged`)),
      h('div', { class: 'card c3' }, h('h2', {}, 'Questions'), h('div', { class: 'stat' }, a.n || 0, ' ', h('small', {}, a.n ? pct(a.k / a.n) + ' correct' : '')), h('div', { class: 'muted' }, `${a.week || 0} this week · `, h('a', { href: '#reports', id: 'dash-report-link' }, 'Weekly report'))),
      h('div', { class: 'card c3' }, h('h2', {}, 'Anki retention', info('anki')), h('div', { class: 'stat' }, pct(anki.retention_30d), h('small', {}, '30d')), h('div', { class: 'muted' }, anki.total ? `${anki.due_known ? `${anki.due_today} due · ` : ''}${anki.total} cards` : 'Not synced')),
      h('div', { class: 'card c3' }, h('h2', {}, 'Streak', info('streak')), h('div', { class: 'stat' }, s.streak, h('small', {}, `days · L${s.level}`)),
        h('div', { class: 'week', style: { marginTop: '6px' } }, s.last7.map(x => h('span', { class: x.active ? 'on' : '', title: x.date }, 'SMTWTFS'[new Date(x.date + 'T12:00:00').getDay()])))),
      h('div', { class: 'card c7' }, h('h2', {}, 'Score trajectory', info('readiness'), eyeButton()),
        scoreChart(ex.exams.filter(e => e.total).map((e, i) => ({ x: e.taken_on, y: e.total, y2: ex.rolling[i]?.avg3 })), { min: 472, max: 528, label: fmtDate }),
        h('div', { class: 'muted', style: { fontSize: '12px' } }, ex.enough_data ? ['Trend ', scoreSpan(`${ex.trend_per_30d >= 0 ? '+' : ''}${ex.trend_per_30d.toFixed(1)}`), ' pts / 30 days · SD ', scoreSpan(ex.sd.toFixed(1)), ' (descriptive, not a prediction)'] : 'Trend appears after 3 scored exams.')),
      h('div', { class: 'card c5' }, h('h2', {}, 'Section accuracy', info('sections')),
        bars(dash.sections.filter(x => x.section !== '?').map(x => ({ label: SECTION_NAMES[x.section] || x.section, value: `${pct(x.accuracy)} · n=${x.n}`, frac: x.accuracy })))),
      h('div', { class: 'card c6' }, h('h2', {}, 'Weakest concepts', info('weakest')), dash.weakest.length ? h('table', {}, h('tr', {}, h('th', {}, 'Concept'), h('th', {}, 'Record'), h('th', {}, 'Recall est.')),
        dash.weakest.map(w => h('tr', {}, h('td', {}, w.name), h('td', {}, `${w.k}/${w.n}`), h('td', {}, pct(w.retrievability))))) : h('div', { class: 'empty' }, 'Need at least 2 attempts on a concept.')),
      dash.media_recs?.length ? h('div', { class: 'card c6' }, h('h2', {}, 'Suggested from your weak concepts', info('videos')),
        dash.media_recs.map(r => h('div', { style: { marginBottom: '8px' } }, h('div', {}, h('a', { href: r.open_url, target: '_blank', rel: 'noopener noreferrer' }, r.title), ' ', h('span', { class: 'tag' }, MEDIA_KINDS[r.kind]), r.added_by_you ? h('span', { class: 'tag' }, 'added by you') : null),
          h('div', { class: 'muted', style: { fontSize: '12px' } }, r.reason), h('div', { class: 'muted', style: { fontSize: '12px' } }, r.trust_label))),
        h('a', { href: '#videos' }, 'Open Video Library')) : null,
      dash.weak_topics.length ? h('div', { class: 'card c6' }, h('h2', {}, 'Weakest topics', info('weaktopics')), h('table', {}, h('tr', {}, h('th', {}, 'Topic (your label)'), h('th', {}, 'Missed'), h('th', {}, 'Correct')),
        dash.weak_topics.map(w => h('tr', {}, h('td', {}, w.label), h('td', {}, `${w.missed}/${w.n}`), h('td', { class: w.accuracy < 0.5 ? 'bad' : w.accuracy < 0.7 ? 'warn' : '' }, pct(w.accuracy)))))) : null,
      arsenalCard(dash.arsenal),
      resourceCard(dash.resources),
      h('div', { class: 'card c4' }, h('h2', {}, 'Study activity'), h('div', { class: 'stat' }, Math.round(dash.study_minutes / 60 * 10) / 10, h('small', {}, 'focus hours')),
        h('div', { class: 'muted' }, `${s.xp} XP · ${dash.concepts_tested}/${dash.concepts_total} concepts practiced`)),
      h('div', { class: 'card c4' }, h('h2', {}, 'Open misses', info('missed')), h('div', { class: 'stat' }, dash.open_missed), h('a', { href: '#missed' }, 'Open analytics')),
      h('div', { class: 'card c4' }, h('h2', {}, 'Top error types', h('span', { class: 'muted', style: { fontSize: '12px', fontWeight: 400, fontFamily: 'Inter' } }, 'last 60 days'), info('patterns')), dash.patterns.byCategory.length ? bars(dash.patterns.byCategory.slice(0, 4).map(x => ({ label: catLabel(x.category), value: x.n, frac: x.n / dash.patterns.byCategory[0].n }))) : h('div', { class: 'empty' }, 'No classified errors yet.')),
    ));
};
// ---------- Resource bank: what's left in each ----------
function resourceCard(list) {
  if (!list.length) return h('div', { class: 'card c12' }, h('h2', {}, 'Resource bank', info('resources')), h('div', { class: 'empty' }, 'No resources yet. Add them in Settings with their total and how many you have done.'));
  const rank = r => r.expired ? 1e6 : r.remaining === 0 ? 2e6 : r.days_left ?? 5e5;
  const rows = [...list].sort((a, b) => rank(a) - rank(b) || b.remaining - a.remaining);
  const counted = list.filter(r => r.total_items);
  const total = counted.reduce((a, r) => a + r.total_items, 0), done = counted.reduce((a, r) => a + Math.min(r.completed_items, r.total_items), 0);
  const bump = async (r, n) => { if (!n) return; try { await api(`/resources/${r.id}/progress`, { method: 'POST', body: { n } }); go('dashboard'); } catch (e) { toast(e.message); } };
  return h('div', { class: 'card c12' }, h('h2', {}, 'Resource bank', info('resources')),
    total ? h('div', { class: 'muted', style: { marginBottom: '10px' } }, `${done} of ${total} items done across ${counted.length} resource${counted.length > 1 ? 's' : ''} · ${total - done} left (${pct(done / total)})`) : null,
    rows.map(r => {
      const cls = r.expired ? 'bad' : r.expiring_soon ? 'warn' : 'muted';
      const inp = h('input', { type: 'number', placeholder: '+done', style: { width: '80px' }, 'aria-label': `Add done to ${r.name}` });
      return h('div', { class: 'arsenal-row res-row' },
        h('div', { class: 'row between', style: { gap: '8px', flexWrap: 'wrap' } },
          h('b', {}, `${r.provider} · ${r.name}`),
          h('span', { class: cls, style: { whiteSpace: 'nowrap' } }, r.expires_on ? (r.expired ? `Expired ${fmtDate(r.expires_on)}` : `${r.days_left}d left`) : 'No expiry')),
        r.total_items ? h('div', { class: 'bar', style: { margin: '6px 0 4px' } }, h('i', { style: { width: pct(r.completion ?? 0) } })) : null,
        h('div', { class: 'row', style: { gap: '12px', flexWrap: 'wrap', fontSize: '13px' } },
          r.total_items ? h('span', {}, h('b', {}, r.remaining), ` left · ${r.completed_items}/${r.total_items} done (${pct(r.completion)})`) : h('span', { class: 'muted' }, 'No total set, so nothing to measure against. Edit it in Settings.'),
          r.remaining === 0 && r.total_items ? h('span', { class: 'tag good' }, 'Finished') : null,
          r.per_day_needed && !r.expired ? h('span', { class: cls }, `${r.per_day_needed}/day to finish before expiry`) : null,
          r.logged ? h('span', { class: 'muted', title: 'Questions you logged in this app with this source, since the start date. Separate from the done count above, which you enter yourself.' },
            r.logged.attempts ? `Logged here: ${r.logged.questions} questions, ${r.logged.correct}/${r.logged.attempts} correct` : 'Nothing logged here yet') : null),
        h('div', { class: 'row', style: { gap: '6px', marginTop: '6px' } }, inp,
          h('button', { class: 'ghost', onclick: () => bump(r, Math.trunc(+inp.value)) }, 'Update'),
          r.logged?.questions > r.completed_items && r.total_items ? h('button', { class: 'ghost', title: 'Set done to the number of questions logged here', onclick: () => bump(r, Math.min(r.total_items, r.logged.questions) - r.completed_items) }, `Use logged count (${r.logged.questions})`) : null));
    }));
}
// ---------- Your arsenal ----------
const fmtFull = s => s ? new Date(s + 'T12:00:00').toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }) : '';
function linkView(l) {
  if (!l) return null;
  if (l.state === 'unverified') return h('span', { class: 'tag warn', title: `${l.url}\n${l.reason}` }, `Link unverified: ${l.reason}`);
  return h('span', {}, h('a', { href: l.url, target: '_blank', rel: 'noopener noreferrer' }, 'Open link'), h('span', { class: 'faint', style: { fontSize: '11px', marginLeft: '6px' }, title: l.reason }, 'not checked'));
}
function arsenalRow(r, g) {
  const p = r.plan, pc = r.pace;
  const bits = [];
  if (p.tracked) bits.push(`${p.done}/${p.total} planned tasks`);
  if (p.qs_planned) bits.push(`${p.qs_done}/${p.qs_planned} planned questions`);
  if (r.score) bits.push(h('span', {}, 'scored ', scoreSpan(r.score)));
  if (r.cards) bits.push(`${r.cards.count} cards in Anki`);
  return h('div', { class: 'arsenal-row' },
    h('div', { class: 'row between', style: { gap: '8px' } }, h('b', {}, r.name), h('span', { class: 'row', style: { gap: '6px' } }, r.complete ? h('span', { class: 'tag good' }, 'All planned tasks done') : null, r.status ? h('span', { class: 'tag' }, r.status) : null)),
    r.detail ? h('div', { class: 'muted', style: { fontSize: '12px' } }, r.detail + (r.phase ? ` · ${r.phase}` : '')) : null,
    p.tracked ? h('div', { class: 'bar', style: { margin: '6px 0 4px' } }, h('i', { style: { width: pct(p.done / p.total) } })) : h('div', { class: 'muted', style: { fontSize: '12px', margin: '4px 0' } }, 'No plan items match this resource, so no progress is shown.'),
    h('div', { class: 'row', style: { gap: '12px', flexWrap: 'wrap', fontSize: '12px' } },
      bits.length ? h('span', {}, bits.map((b, i) => [i ? ' · ' : '', b])) : null,
      p.overdue ? h('span', { class: 'warn' }, `${p.overdue} overdue`) : null,
      pc.per_day != null && pc.remaining ? h('span', { class: g.level === 'critical' ? 'warn' : 'muted' }, `needs ${pc.per_day}/day${pc.qs_per_day ? ` (${pc.qs_per_day} Qs/day)` : ''} to finish by ${fmtDate(g.expires_on)}`) : null,
      pc.scheduled_after_expiry ? h('span', { class: 'bad' }, `${pc.scheduled_after_expiry} unfinished tasks are scheduled after it expires`) : null,
      linkView(r.link)));
}
function arsenalCard(ar) {
  if (!ar?.has_data) return h('div', { class: 'card c12' }, h('h2', {}, 'Your arsenal', info('arsenal')),
    h('p', { class: 'muted', style: { margin: 0 } }, 'Not set up. Import your Command Center file (Settings → Import data) to see your resources, expiry dates and progress here.'));
  return h('div', { class: 'c12', id: 'arsenal', style: { gridColumn: 'span 12' } }, h('h2', { style: { margin: '4px 0 10px' } }, 'Your arsenal', info('arsenal')),
    h('div', { class: 'grid' }, ar.groups.map(g => {
      const left = g.rows.reduce((a, r) => a + r.pace.remaining, 0), per = g.days_left > 0 ? Math.ceil(left / g.days_left * 10) / 10 : null;
      return h('div', { class: 'card c6 arsenal-group' + (g.level === 'critical' || g.level === 'expired' ? ' alert' : '') },
        h('div', { class: 'row between' }, h('h3', { style: { margin: 0 } }, g.provider),
          g.expires_on ? h('span', { class: 'tag ' + (g.level === 'expired' || g.level === 'critical' ? 'bad' : g.level === 'soon' ? 'warn' : '') }, g.days_left < 0 ? 'Expired' : `${g.days_left} days left`) : h('span', { class: 'tag' }, 'No expiry listed')),
        g.level === 'critical' || g.level === 'expired' ? h('div', { class: 'arsenal-banner', role: 'alert' },
          g.level === 'expired' ? `Access ended ${fmtFull(g.expires_on)}.` : `Access ends ${fmtFull(g.expires_on)}, in ${g.days_left} days.`,
          left ? ` ${left} planned task${left > 1 ? 's' : ''} still unfinished${per && g.level === 'critical' ? `: about ${per} per day to finish them` : ''}.` : ' Everything planned is done.') : g.expires_on ? h('div', { class: 'muted', style: { fontSize: '12px', margin: '4px 0' } }, `Access ends ${fmtFull(g.expires_on)}`) : null,
        g.logged.length ? h('div', { class: 'muted', style: { fontSize: '12px', margin: '4px 0' } }, `Logged here: ${g.logged.map(x => `${x.source} ${x.correct}/${x.n} correct`).join(', ')}`) : null,
        ...g.rows.map(r => arsenalRow(r, g)));
    })));
}
function greeting() { const hr = new Date().getHours(); return `Good ${hr < 12 ? 'morning' : hr < 18 ? 'afternoon' : 'evening'}${PROFILE.name ? ', ' + PROFILE.name : ''}`; }

// ---------- Imported plan ----------
const CAT_LABEL = { anki: 'Anki', read: 'Content', uworld: 'UWorld', review: 'Review', cars: 'CARS', fl: 'Full-length', life: 'Life' };
function coachCard(plan, compact) {
  const m = plan?.mood;
  const img = m?.image ? h('img', { src: m.image, alt: `${PROFILE.coach_name || 'Coach'} mood`, class: 'coach-img' }) : PROFILE.coach_image ? h('img', { src: PROFILE.coach_image, alt: '', class: 'coach-img' }) : null;
  return h('div', { class: 'coach-dock' + (compact ? ' compact' : '') },
    h('div', { class: 'tank' }, h('div', { class: 'water-fill', style: { height: `${m?.water ?? 0}%` } }), img),
    h('div', { class: 'coach-name' }, PROFILE.coach_name || 'Coach'),
    h('div', { class: 'coach-text' }, plan ? (plan.total ? `${m.text} (${plan.done}/${plan.total} today)` : m.text)
      : PROFILE.exam_date === localToday() ? 'Exam day. No study tasks needed. Good luck.' : 'Import your plan in Settings to give me something to track.'),
    plan ? h('div', { class: 'bar', style: { marginTop: '8px' } }, h('i', { style: { width: pct(plan.frac) } })) : null);
}
/** "Move to day": pick a date, then press Move (a date field fires change while the year is still being typed). */
function movePicker(it, after) {
  const exam = PROFILE.exam_date && PROFILE.exam_date >= localToday() ? PROFILE.exam_date : null;
  const date = h('input', { type: 'date', value: it.date, max: exam, class: 'move-date', 'aria-label': `Move ${it.label} to day` });
  return h('span', { class: 'move-day' }, h('span', { class: 'muted small' }, 'Move to day'), date,
    h('button', { type: 'button', class: 'ghost', 'data-testid': 'move-go', onclick: oneAtATime(async () => {
      if (!date.value || date.value === it.date) return toast('Pick a different day');
      try { await api(`/plan/item/${it.id}`, { method: 'PUT', body: { date: date.value } }); toast(`Moved to ${fmtDate(date.value)}`); after?.(); await go(current); } catch (er) { fail(er); }
    }) }, 'Move'));
}
function planItemRow(it, from) {
  return h('label', { class: 'task' + (it.done_at ? ' done' : ''), style: { cursor: 'pointer' } },
    h('input', { type: 'checkbox', checked: !!it.done_at, onchange: async e => { try { await api(`/plan/item/${it.id}`, { method: 'PUT', body: { done: e.target.checked } }); go(current); } catch (er) { fail(er); } } }),
    h('div', {}, h('div', { class: 'ttl' }, it.label), from ? h('div', { class: 'why' }, `rolled over from ${fmtDate(from)}`) : null, movePicker(it)),
    it.cat ? h('span', { class: 'tag cat-' + it.cat }, CAT_LABEL[it.cat] || it.cat) : null);
}
// Plan items that belong to a tab show up at the top of that tab, tickable there.
const TAB_TASKS = {
  anki: { cats: ['anki'], re: /anki|flashcard|cards?\b/i },
  missed: { cats: ['uworld', 'review'], re: /uworld|qpack|q-pack|question|review|passage|cars\s*(q-?bank|qb)\b/i },
  drill: { cats: [], re: /drill|weak/i },
  practice: { cats: [], re: /qpack|q-pack|practice|section bank|aamc|cars\s*(question\s*bank|q-?bank|qb)\b/i },
  curriculum: { cats: ['read'], re: /content|chapter|read|kaplan|khan/i },
  videos: { cats: [], re: /video|khan/i },
  exams: { cats: ['fl'], re: /full.?length|\bfl\b/i },
};
async function tabTasks(route) {
  const m = TAB_TASKS[route]; if (!m) return null;
  let plan; try { plan = await api('/plan/today'); } catch { return null; }
  if (!plan?.today) return null;
  const hit = i => i.cat !== 'life' && (m.cats.includes(i.cat) || m.re.test(i.label || ''));
  const items = [...plan.today.filter(hit).map(i => [i]), ...(plan.rollovers || []).filter(hit).map(i => [i, i.date])];
  if (!items.length) return null;
  const done = items.filter(([i]) => i.done_at).length;
  return h('div', { class: 'card tab-tasks', 'data-testid': 'tab-tasks' },
    h('div', { class: 'row between' }, h('h2', {}, "Today's tasks here"), h('span', { class: 'muted' }, `${done}/${items.length} done`)),
    ...items.map(([i, from]) => planItemRow(i, from)));
}
function planSection(plan) {
  if (!plan) return h('div', { class: 'card', style: { marginBottom: '16px' } }, h('h2', {}, 'Your study plan'),
    h('p', { class: 'muted' }, 'Import your MCAT Command Center file in Settings to see your day-by-day checklist here.'), h('a', { href: '#settings' }, 'Go to Settings'));
  const roll = plan.rollovers, MAX = 12;
  const rollBox = h('div', {});
  const drawRoll = all => rollBox.replaceChildren(...roll.slice(0, all ? roll.length : MAX).map(i => planItemRow(i, i.date)),
    roll.length > MAX && !all ? h('button', { class: 'ghost', onclick: () => drawRoll(true) }, `Show all ${roll.length}`) : '');
  drawRoll(false);
  return h('div', { class: 'card', style: { marginBottom: '16px' } },
    h('div', { class: 'row between' }, h('h2', {}, `${fmtDate(plan.day.date)}${plan.day.type ? ' · ' + plan.day.type : ''}`), h('span', { class: 'muted' }, `${plan.done}/${plan.total} done`)),
    !plan.is_real_today ? h('p', { class: 'warn', style: { marginTop: 0 } }, 'Today is outside your plan dates, so this shows the first unfinished day.') : null,
    plan.day.note ? h('p', { class: 'muted', style: { marginTop: 0 } }, plan.day.note) : null,
    plan.today.map(i => planItemRow(i)),
    roll.length ? h('div', { class: 'rollover' }, h('h3', {}, `⚠ ${roll.length} rolled over from earlier days`), rollBox) : null);
}
VIEWS.schedule = VIEWS['schedule-all'] = () => VIEWS.calendar();
const CAL = { ym: null, sel: null };
VIEWS.calendar = async () => {
  // Deleted (dropped) items stay in the database but must not show as planned.
  const days = (await api('/plan/schedule')).map(d => ({ ...d, items: d.items.filter(i => i.status !== 'dropped') }));
  const n = new Date(), iso = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const today = iso(n);
  if (!CAL.ym) CAL.ym = today.slice(0, 7);
  if (!CAL.sel) CAL.sel = today;
  const byDate = Object.fromEntries(days.map(d => [d.date, d]));
  const [y, m] = CAL.ym.split('-').map(Number);
  const first = new Date(y, m - 1, 1), start = new Date(y, m - 1, 1 - first.getDay());
  const shift = k => { const d = new Date(y, m - 1 + k, 1); CAL.ym = iso(d).slice(0, 7); go('calendar'); };
  const cells = [];
  for (let i = 0; i < 42; i++) {
    const d = new Date(start.getFullYear(), start.getMonth(), start.getDate() + i), ds = iso(d), pd = byDate[ds];
    if (i >= 35 && d.getMonth() !== m - 1) break;
    const items = pd?.items || [], done = items.filter(x => x.done_at).length;
    const big = pd && (pd.phase === 'fl' || /full.?length|\bfl\b|review/i.test(pd.type || ''));
    cells.push(h('button', { class: 'cal-cell' + (d.getMonth() !== m - 1 ? ' out' : '') + (ds === today ? ' today' : '') + (ds === CAL.sel ? ' sel' : '') + (big ? ' big' : ''),
      'data-date': ds, onclick: () => { CAL.sel = ds; go('calendar'); } },
      h('div', { class: 'cal-num' }, String(d.getDate())),
      pd?.type ? h('div', { class: 'tag phase-' + (pd.phase || 'other') }, pd.type) : null,
      items.slice(0, 3).map(x => h('div', { class: 'cal-chip cat-' + x.cat + (x.done_at ? ' done' : '') }, (x.done_at ? '✓ ' : '') + x.label)),
      items.length > 3 ? h('div', { class: 'cal-more' }, `+${items.length - 3} more`) : null,
      items.length ? h('div', { class: 'cal-prog' }, `${done}/${items.length}`) : null));
  }
  const sd = byDate[CAL.sel];
  const detail = h('div', { class: 'card', 'data-testid': 'cal-day' },
    h('div', { class: 'row between' }, h('h3', {}, fmtDate(CAL.sel)), sd?.type ? h('span', { class: 'tag phase-' + (sd.phase || 'other') }, sd.type) : null),
    sd?.note ? h('p', { class: 'sub' }, sd.note) : null,
    sd?.items?.length ? h('div', {}, sd.items.map(it => planItemRow(it))) : h('div', { class: 'empty' }, 'Nothing planned this day.'));
  const label = first.toLocaleString(undefined, { month: 'long', year: 'numeric' });
  return page('Calendar', null, days.length ? 'Tap a day to see and tick its tasks.' : 'No plan imported yet. Settings → Import your plan.',
    h('div', { class: 'row between cal-nav' }, h('button', { class: 'ghost', onclick: () => shift(-1) }, '‹'), h('h2', {}, label),
      h('div', { class: 'row' }, h('button', { class: 'ghost', onclick: () => { CAL.ym = today.slice(0, 7); CAL.sel = today; go('calendar'); } }, 'Today'), h('button', { class: 'ghost', onclick: () => shift(1) }, '›'))),
    h('div', { class: 'cal-grid' }, ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].map(w => h('div', { class: 'cal-dow' }, w)), cells),
    detail);
};

// ---------- Strategies ----------
const NOTE_LABEL = { cars: 'CARS', cp: 'C/P', bb: 'B/B', ps: 'P/S', general: 'General / Test day' };
function stratGrid(title, rows) {
  return h('div', { class: 'card c6' }, h('h2', {}, title), rows.length ? h('table', {}, rows.map(r => h('tr', {}, h('td', {}, h('b', {}, r.k)), h('td', {}, r.v)))) : h('div', { class: 'empty' }, 'Not imported yet.'));
}
VIEWS.drill = async () => {
  const [w, st] = await Promise.all([api('/drill/weak'), api('/drill/state')]);
  const box = h('div', {});
  const show = d => {
    if (!d.session_id) { box.replaceChildren(h('p', { class: 'muted' }, 'No drill running.')); return; }
    if (d.done) { box.replaceChildren(h('p', {}, h('b', {}, 'Drill finished. '), `${d.correct}/${d.answered} correct, ${d.mastered.length} concept(s) mastered.`)); return; }
    const kids = [h('h2', {}, d.concept ? d.concept.name : 'Drill'),
      h('p', { class: 'muted' }, `Level ${d.level}/${d.max_level} · ${d.streak_at_max}/${d.mastery_streak_needed} right at top level to master · ${d.queue.length} more concept(s) queued`)];
    if (d.error) kids.push(h('p', { class: 'bad' }, d.error), h('button', { onclick: () => go('drill') }, 'Try again'));
    if (d.question) {
      const t0 = Date.now();
      kids.push(h('p', {}, d.question.stem), ...Object.entries(d.question.choices).map(([k, v]) => h('button', { style: { display: 'block', margin: '4px 0', textAlign: 'left' }, onclick: async e => {
        box.querySelectorAll('button').forEach(b => b.disabled = true);
        try {
          const r = await api('/drill/answer', { method: 'POST', body: { choice: k, seconds: Math.round((Date.now() - t0) / 1000) } });
          const res = r.result;
          const msg = res.correct ? (res.mastered_concept ? `Correct. ${res.mastered_name} mastered${res.advanced_to ? ', moving on to ' + res.advanced_to.name : ''}.` : 'Correct. Going up a level.') : `Not quite. Answer: ${res.answer}. ${res.explanation || ''}`;
          show(r); box.prepend(h('p', { class: res.correct ? 'good' : 'bad' }, msg));
          if (res.next_error) box.append(h('p', { class: 'bad' }, res.next_error));
        } catch (er) { fail(er); box.querySelectorAll('button').forEach(b => b.disabled = false); }
      } }, `${k}. ${v}`)));
    }
    box.replaceChildren(...kids);
  };
  show(st);
  const startBtn = (concept, label) => h('button', { onclick: async e => { e.target.disabled = true; box.replaceChildren(h('p', { class: 'skel' }, 'Writing a question…')); try { show(await api('/drill/start', { method: 'POST', body: concept ? { concept } : {} })); } catch (er) { fail(er); box.replaceChildren(); } e.target.disabled = false; } }, label);
  return page('Weak-Topic Drill', null, 'Pulls your weakest concepts from logged questions. Questions get harder when you are right and easier when you are wrong. Three right in a row at the top level masters the concept and moves on. Questions are written fresh by your signed-in AI, never copied from a qbank.',
    h('div', { class: 'card', style: { marginBottom: '16px' } }, h('h2', {}, 'Weakest concepts'),
      w.concepts.length ? h('div', {}, ...w.concepts.slice(0, 10).map(c => h('div', { class: 'row', style: { justifyContent: 'space-between', margin: '3px 0' } },
        h('span', {}, `${c.name || c.concept_id} `, h('span', { class: 'muted' }, `${c.correct ?? 0}/${c.attempts} right`)), startBtn(c.concept_id, 'Drill this'))),
        h('div', { style: { marginTop: '8px' } }, startBtn(null, 'Start drill on all weak concepts'))) : h('p', { class: 'muted' }, 'No weak concepts yet. Log some questions first.')),
    h('div', { class: 'card' }, box));
};
VIEWS.plan = async () => {
  const st = await api('/plan/settings');
  const days = Object.keys(st.hours_by_day);
  const inputs = days.map(d => h('input', { type: 'number', min: 0, max: 16, step: 0.5, value: st.hours_by_day[d], style: { width: '60px' } }));
  const out = h('div', {});
  const uw = st.uworld || {};
  const finish = h('input', { type: 'date', value: uw.finish_by || '', 'data-testid': 'uworld-finish-by', disabled: !uw.finish_by, onchange: async e => {
    try { await api('/plan/settings', { method: 'PUT', body: { uworld_finish_by: e.target.value } }); go('plan'); } catch (er) { fail(er); } } });
  const paceText = uw.warning || uw.note || (uw.status === 'done' ? 'UWorld is finished.' : `On pace: ${uw.needed_per_day} questions a day needed, ${uw.recent_per_day} a day ${uw.recent_source === 'manual' ? 'averaged' : 'logged'} over the last ${uw.recent_days} days.`);
  const render = r => out.replaceChildren(...[
    h('p', {}, `${r.moved} moved (${r.rescheduled} rescheduled, ${r.restored} restored), ${r.kept} kept, ${r.dropped} dropped. Days over budget: ${r.before?.days_over_budget ?? '?'} → ${r.after?.days_over_budget ?? '?'}.`),
    ...(r.warnings || []).map(w => h('p', { class: 'bad' }, w)),
    ...(r.notes || []).map(n => h('p', { class: 'muted' }, n.text)),
    r.moves?.length ? h('details', {}, h('summary', {}, `Moves (${r.moves.length})`), h('ul', {}, ...r.moves.slice(0, 200).map(m => h('li', {}, `${m.label}: ${m.from} → ${m.to}`)))) : null,
    r.drops?.length ? h('details', {}, h('summary', {}, `Dropped (${r.drops.length})`), h('ul', {}, ...r.drops.map(d => h('li', {}, `${d.label} (${d.from}): ${d.reason}`)))) : null].filter(Boolean));
  const run = dry => async e => {
    e.target.disabled = true;
    try {
      await api('/plan/settings', { method: 'PUT', body: { hours: inputs.map(i => +i.value) } });
      const r = await api('/plan/reoptimize', { method: 'POST', body: { dry_run: dry } });
      render(r); if (!dry) toast('Plan re-optimized');
    } catch (er) { fail(er); }
    e.target.disabled = false;
  };
  return page('Plan Re-optimizer', null, 'When days pile up, this moves unfinished work forward by priority within your daily hours, keeps AAMC material before its expiry, and drops (never deletes) what cannot fit. Preview first, then apply.',
    h('div', { class: 'card', style: { marginBottom: '16px' } }, h('h2', {}, 'Study hours per day'),
      h('div', { class: 'row', style: { gap: '10px', flexWrap: 'wrap' } }, ...days.map((d, i) => h('label', {}, d + ' ', inputs[i]))),
      ...(st.notes || []).map(n => h('p', { class: 'muted' }, n.text)),
      st.last_reoptimize ? h('p', { class: 'muted' }, `Last applied: ${st.last_reoptimize.at || st.last_reoptimize.date || 'recorded'}`) : null,
      h('div', { class: 'row', style: { gap: '8px', marginTop: '8px' } }, h('label', {}, 'Finish UWorld by ', finish), h('span', { class: 'muted' }, '14 to 21 days before the exam')),
      h('p', { class: uw.warning ? 'bad' : 'muted', 'data-testid': 'uworld-pace' }, paceText),
      h('div', { class: 'row', style: { gap: '8px', marginTop: '8px' } }, h('button', { onclick: run(true) }, 'Preview'), h('button', { class: 'primary', onclick: run(false) }, 'Apply'))),
    planAiCard(),
    h('div', { class: 'card' }, out));
};
function planAiCard() {
  const ta = h('textarea', { rows: 3, 'data-testid': 'plan-ai-prompt', placeholder: 'e.g. "Move all my CARS passages to mornings next week and drop the Saturday review", "Add a P/S Anki block every day until Jan 1"', style: { width: '100%' } });
  const res = h('div', {});
  let pending = null;
  const preview = async e => {
    e.target.disabled = true; res.replaceChildren(h('p', { class: 'muted' }, 'Asking Claude…'));
    try {
      const r = await api('/plan/ai', { method: 'POST', body: { prompt: ta.value } });
      pending = r.ops;
      const apply = h('button', { class: 'primary', 'data-testid': 'plan-ai-apply', disabled: !r.ops.length, onclick: async ev => {
        ev.target.disabled = true;
        try { const a = await api('/plan/ai/apply', { method: 'POST', body: { ops: pending } }); toast(`Applied ${a.applied} change${a.applied === 1 ? '' : 's'}`); go('plan'); } catch (er) { fail(er); ev.target.disabled = false; }
      } }, `Apply ${r.ops.length} change${r.ops.length === 1 ? '' : 's'}`);
      res.replaceChildren(
        r.summary ? h('p', {}, r.summary) : null,
        r.ops.length ? h('ul', { 'data-testid': 'plan-ai-ops' }, r.ops.map(o => h('li', {}, o.text))) : h('p', { class: 'muted' }, 'No changes proposed.'),
        r.rejected.length ? h('p', { class: 'muted' }, `${r.rejected.length} suggested change${r.rejected.length === 1 ? ' was' : 's were'} skipped as unsafe (unknown item, a date in the past or after your exam, or already done).`) : null,
        apply);
    } catch (er) { res.replaceChildren(h('p', { class: 'muted' }, er.message || 'Claude is not available. Sign in under Settings → AI.')); }
    e.target.disabled = false;
  };
  return h('div', { class: 'card', style: { marginBottom: '16px' } }, h('h2', {}, 'Tell Claude how to change your schedule'),
    h('p', { class: 'muted' }, 'Uses your Claude sign-in. You see every change before anything is saved. Removed items are dropped, not deleted.'),
    ta, h('div', { class: 'row', style: { marginTop: '8px' } }, h('button', { 'data-testid': 'plan-ai-preview', onclick: preview }, 'Preview changes')), res);
}
VIEWS.strategies = async () => {
  const st = await api('/strategies');
  const noteBox = k => {
    const ta = h('textarea', { rows: 5, 'aria-label': `${NOTE_LABEL[k]} notes`, placeholder: 'Your own notes for this section…', style: { width: '100%' } }, '');
    ta.value = st.notes[k].body;
    const state = h('span', { class: 'muted', style: { fontSize: '12px' } }, st.notes[k].updated_at ? 'Saved' : '');
    return h('div', { class: 'card c6' }, h('h2', {}, NOTE_LABEL[k]), ta,
      h('div', { class: 'row', style: { marginTop: '8px' } }, h('button', { onclick: async () => { try { await api(`/strategies/notes/${k}`, { method: 'PUT', body: { body: ta.value } }); state.textContent = 'Saved'; toast('Notes saved'); } catch (e) { fail(e); } } }, 'Save'), state));
  };
  const have = st.cars_timing.length || st.sci_timing.length || st.advice.length;
  return page('Strategies', 'strategies', 'Timing and advice from your Command Center file, plus your own notes. Notes sync between your devices and are written into your vault so the tutor can find them.',
    have ? null : h('div', { class: 'card', style: { marginBottom: '14px' } }, h('p', { class: 'muted', style: { margin: 0 } }, 'No strategies imported yet. Import your Command Center file in Settings → Import data. You can still write notes below.')),
    h('div', { class: 'grid' }, stratGrid('CARS timing', st.cars_timing), stratGrid('Science sections timing', st.sci_timing)),
    st.advice.length ? h('div', { class: 'card', style: { margin: '14px 0' } }, h('h2', {}, 'Targeted advice'), st.advice.map(a => h('div', { style: { marginBottom: '10px' } }, h('b', {}, a.topic), h('div', { class: 'muted' }, a.text)))) : null,
    h('h2', { style: { margin: '14px 0 8px' } }, 'My notes'),
    h('div', { class: 'grid' }, ['cars', 'cp', 'bb', 'ps', 'general'].map(noteBox)));
};

// ---------- Missions ----------
// The daily checklist lives inside Today's session. #missions links still land there.
async function checklistBlock(withList = true) {
  const m = await api('/mission');
  const done = m.tasks.filter(t => t.done).length;
  const list = h('div', {}, m.tasks.length ? m.tasks.map(t => h('div', { class: 'task' + (t.done ? ' done' : '') },
    h('input', { type: 'checkbox', checked: !!t.done, 'aria-label': `Mark ${t.title} done`, onchange: async e => { try { await api(`/mission/task/${t.id}`, { method: 'PUT', body: { done: e.target.checked } }); go(current); } catch (er) { fail(er); } } }),
    h('div', {}, h('div', { class: 'ttl' }, t.title), h('div', { class: 'why' }, h('b', {}, 'Why: '), t.reason), h('div', { class: 'why' }, h('b', {}, 'Done when: '), t.success_criteria),
      h('div', { class: 'row', style: { marginTop: '6px' } }, h('span', { class: 'tag' }, t.resource), t.question_count ? h('span', { class: 'tag' }, `${t.question_count} items`) : null,
        t.concept_id ? h('button', { class: 'ghost', onclick: () => openTutor(`Teach me ${t.title.split(': ')[1] || t.title}.`, { screen: 'mission', detail: t.title, concept_id: t.concept_id }) }, 'Teach me') : null)),
    h('div', { class: 'muted', style: { whiteSpace: 'nowrap' } }, `${t.minutes} min`))) : h('div', { class: 'empty' }, m.summary));
  const plan = await api('/plan/today');
  const { uworld } = await api('/plan/settings');
  return [uworld?.warning ? h('p', { class: 'bad', 'data-testid': 'uworld-warning' }, uworld.warning) : null,
    h('div', { class: 'grid', style: { marginTop: '16px' } }, h('div', { style: { gridColumn: 'span 12' } }, coachCard(plan))), withList ? notionChecklist(plan) : null].filter(Boolean);
}
// Notion-style checklist: type to edit, Enter adds below, Backspace on empty deletes, drag to reorder.
function notionChecklist(plan) {
  const date = plan?.day?.date || new Date().toLocaleDateString('en-CA');
  const items = (plan?.today || []).slice();
  const list = h('div', { class: 'nchk-list' });
  const save = (path, method, body) => api(path, { method, body }).catch(fail);
  const ids = () => [...list.querySelectorAll('.nchk')].map(r => +r.dataset.id).filter(Boolean);
  const focusEnd = el => { el.focus(); const r = document.createRange(); r.selectNodeContents(el); r.collapse(false); const s = getSelection(); s.removeAllRanges(); s.addRange(r); };
  let dragging = null;
  // New rows appear and take focus at once; the server id arrives a moment later, so every save waits on it.
  const pending = (body, place) => { const it = { label: '' }; const ready = Promise.resolve(body).then(b => save('/plan/item', 'POST', b)).then(n => { if (n) { it.id = n.id; it.cat = n.cat; r.dataset.id = n.id; } return it.id; }); const r = row(it, ready); place(r); r.querySelector('.nchk-txt').focus(); };
  const row = (it, ready = Promise.resolve(it.id)) => {
    const txt = h('div', { class: 'nchk-txt', contenteditable: 'true', spellcheck: 'true', 'data-placeholder': 'To-do' }, it.label || '');
    let saved = it.label || '';
    const commit = () => { const v = txt.textContent.trim(); if (v !== saved) { saved = v; ready.then(id => id && save(`/plan/item/${id}`, 'PUT', { label: v })); } };
    const del = async () => { const prev = r.previousElementSibling?.querySelector('.nchk-txt'); r.remove(); const id = await ready; if (id) await save(`/plan/item/${id}`, 'DELETE'); if (prev) focusEnd(prev); };
    txt.addEventListener('blur', commit);
    txt.addEventListener('keydown', async e => {
      if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); if (!txt.textContent.trim()) return; commit(); pending(ready.then(id => ({ date, label: '', after: id })), nr => r.after(nr)); }
      else if (e.key === 'Backspace' && !txt.textContent) { e.preventDefault(); del(); }
      else if (e.key === 'ArrowUp' && r.previousElementSibling) { e.preventDefault(); focusEnd(r.previousElementSibling.querySelector('.nchk-txt')); }
      else if (e.key === 'ArrowDown' && r.nextElementSibling) { e.preventDefault(); focusEnd(r.nextElementSibling.querySelector('.nchk-txt')); }
    });
    const r = h('div', { class: 'nchk' + (it.done_at ? ' done' : ''), 'data-id': it.id,
      ondragover: e => { if (!dragging || dragging === r) return; e.preventDefault(); const b = r.getBoundingClientRect(); r.parentNode.insertBefore(dragging, e.clientY < b.top + b.height / 2 ? r : r.nextSibling); } },
      h('span', { class: 'nchk-grip', draggable: 'true', title: 'Drag to reorder', 'aria-label': 'Drag to reorder',
        ondragstart: e => { dragging = r; r.classList.add('dragging'); e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', String(it.id)); },
        ondragend: () => { r.classList.remove('dragging'); dragging = null; save('/plan/reorder', 'PUT', { date, ids: ids() }); } }, '⋮⋮'),
      h('input', { type: 'checkbox', checked: !!it.done_at, 'aria-label': 'Done', onchange: e => { r.classList.toggle('done', e.target.checked); ready.then(id => id && save(`/plan/item/${id}`, 'PUT', { done: e.target.checked })); } }),
      txt,
      it.cat ? h('span', { class: 'tag cat-' + it.cat }, CAT_LABEL[it.cat] || it.cat) : null,
      h('button', { class: 'nchk-del', title: 'Delete', 'aria-label': 'Delete item', onclick: del }, '×'));
    return r;
  };
  items.forEach(it => list.append(row(it)));
  const add = h('div', { class: 'nchk-add', role: 'button', tabindex: 0, onclick: () => {
    const last = list.lastElementChild?.querySelector('.nchk-txt');
    if (last && !last.textContent.trim()) return last.focus(); // one blank row at a time
    pending({ date, label: '' }, nr => list.append(nr));
  } }, '+ Add item');
  const roll = (plan?.rollovers || []).map(it => planItemRow(it, it.date));
  return h('div', { class: 'card', style: { marginTop: '16px' } }, h('h2', {}, "Today's checklist"), list, add,
    roll.length ? [h('h3', { style: { marginTop: '14px' } }, 'Rolled over'), roll] : null);
}
VIEWS.missions = () => VIEWS.session();

// ---------- Tutor ----------
const tutorState = { history: [], conversation: 'c' + Date.now() };
VIEWS.tutor = async () => {
  const ai = await api('/ai/usage'); // usage only: never waits on a Claude sign-in probe
  return page('AI Tutor', 'tutor', 'Ask anything. The tutor uses your vault and your performance history. Without Claude Code signed in (Settings → AI) it only lists matching vault notes.',
    h('div', { class: 'grid' }, h('div', { class: 'card c8' }, h('h2', {}, 'Start a session'),
      h('div', { class: 'chips' }, ['Explain enzyme inhibition with ELI5 first', 'Quiz me Socratically on buffers, one question at a time', 'Why is negative reinforcement not punishment?', 'Give me a brutal but accurate mnemonic for anode vs cathode']
        .map(q => h('span', { class: 'chip', role: 'button', tabindex: 0, onclick: () => openTutor(q, { screen: 'tutor' }) }, q))),
      h('p', { class: 'muted' }, 'Open the tutor from any screen with the button at bottom right or Ctrl+/. It sees which screen you are on.')),
      h('div', { class: 'card c4' }, h('h2', {}, 'Usage'), ai.usage.length ? h('table', {}, h('tr', {}, h('th', {}, 'Model'), h('th', {}, 'Calls'), h('th', {}, 'First token')),
        ai.usage.map(u => h('tr', {}, h('td', {}, u.model || 'offline'), h('td', {}, u.n), h('td', {}, u.first_ms ? `${Math.round(u.first_ms)} ms` : '—')))) : h('div', { class: 'empty' }, 'No calls yet'))));
};
function openTutor(prefill = '', ctx = {}) {
  const d = $('#drawer'); d.hidden = false;
  if (!d.firstChild) {
    const msgs = h('div', { class: 'msgs', id: 'msgs' });
    const ta = h('textarea', { id: 'tq', placeholder: 'Ask the tutor…', 'aria-label': 'Question for tutor' });
    const depth = h('select', { id: 'tdepth', 'aria-label': 'Depth' }, h('option', { value: '' }, 'Auto model'), h('option', { value: 'deep' }, 'Deep reasoning'));
    const form = h('form', { onsubmit: e => { e.preventDefault(); sendTutor(ta.value, { ...(d._ctx || {}), depth: depth.value || undefined }); ta.value = ''; } },
      ta, h('div', { class: 'row' }, depth, h('button', { class: 'primary', type: 'submit' }, 'Send')));
    ta.addEventListener('keydown', e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); form.requestSubmit(); } });
    d.append(h('header', { class: 'row between' }, h('b', {}, 'Tutor'), h('span', { class: 'muted', id: 'tctx' }), h('button', { class: 'ghost', onclick: () => (d.hidden = true), 'aria-label': 'Close tutor' }, '✕')), msgs, form);
  }
  d._ctx = { screen: current, ...ctx };
  $('#tctx').textContent = `on ${d._ctx.screen}`;
  if (prefill) sendTutor(prefill, d._ctx); else $('#tq').focus();
}
const FOLLOW_UPS = [['simpler', 'Simpler', 'Explain that more simply.'], ['example', 'Example', 'Give me a concrete example of that.'], ['quiz', 'Quiz me', 'Quiz me on that.'], ['deeper', 'Go deeper', 'Go deeper on that.']];
async function sendTutor(q, ctx) {
  if (!q.trim()) return;
  const { style, ...base } = ctx; // a follow-up style applies to that one question only
  const msgs = $('#msgs');
  msgs.append(h('div', { class: 'msg user' }, q));
  const out = h('div', { class: 'msg' }, ''), meta = h('div', { class: 'meta' }, 'thinking…');
  msgs.append(h('div', {}, out, meta)); msgs.scrollTop = msgs.scrollHeight;
  const t0 = performance.now(); let first = null, text = '';
  try {
    const r = await fetch('/api/tutor', { method: 'POST', headers: { 'content-type': 'application/json', 'x-ascend-token': TOKEN },
      body: JSON.stringify({ question: q, context: { ...ctx, surface: 'app', conversation: tutorState.conversation }, history: tutorState.history }) });
    if (!r.ok) throw new Error((await r.json()).error);
    const rd = r.body.getReader(), dec = new TextDecoder(); let buf = '';
    for (;;) {
      const { value, done } = await rd.read(); if (done) break;
      buf += dec.decode(value, { stream: true }); let i;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const ev = buf.slice(0, i); buf = buf.slice(i + 2);
        const type = /^event: (\w+)/m.exec(ev)?.[1], data = JSON.parse(/^data: (.*)$/m.exec(ev)?.[1] || 'null');
        if (type === 'text') { if (first == null) first = performance.now() - t0; text += data; out.textContent = text.replace(/```action[\s\S]*?```/g, '').replace(/```action[\s\S]*$/, '').trimEnd(); msgs.scrollTop = msgs.scrollHeight; }
        if (type === 'error') throw new Error(data.error);
        if (type === 'action') msgs.append(actionCard(data));
        if (type === 'done' && typeof data.text === 'string') { text = data.text; out.textContent = text; }
        if (type === 'done') meta.replaceChildren(`${data.offline ? 'offline' : data.model}${first ? ` · first text ${Math.round(first)} ms` : ''}`,
          data.teaching ? h('span', { class: 'tag', title: 'Socratic teaching: you attempt first, at most 2 hints, then the answer with the reason and one retrieval question' }, { ask: 'Socratic: your turn to try', hint1: 'Socratic: hint 1 of 2', hint2: 'Socratic: hint 2 of 2', final: 'Answer, reason, retrieval question' }[data.teaching.stage]) : null,
          data.method ? h('span', { class: 'tag', 'data-method': data.method, title: 'The tutor explained this one with a method chosen in rotation and remembered it. Analytics → What works for you compares them after enough of your own data.' }, `Method: ${({ analogy: 'analogy', worked_example: 'worked example', diagram: 'diagram description', mnemonic: 'mnemonic' })[data.method]}`) : null,
          data.teaching && data.teaching.stage !== 'final' ? h('button', { class: 'ghost', style: { fontSize: '11px', padding: '2px 6px' }, onclick: e => { e.target.remove(); sendTutor('Just tell me the answer.', base); } }, 'Just show me the answer') : null,
          ...(data.citations || []).map(c => h('button', { class: 'ghost', style: { fontSize: '11px', padding: '2px 6px' }, onclick: () => showNote(c.path) }, `📄 ${c.title}`)));
      }
    }
    tutorState.history.push({ role: 'user', content: q }, { role: 'assistant', content: text });
    out.parentNode.append(h('div', { class: 'row follow-ups' }, FOLLOW_UPS.map(([k, label, ask]) => h('button', { class: 'ghost', 'data-style': k, onclick: () => sendTutor(ask, { ...base, style: k }) }, label))));
    msgs.scrollTop = msgs.scrollHeight;
  } catch (e) { meta.textContent = ''; out.replaceChildren(h('span', { class: 'bad' }, e.message)); }
}
// One plain sentence per op of a batch plan edit. Item names come from the stored schedule.
function planOpsList(ops) {
  const day = d => d ? new Date(d + 'T12:00:00').toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' }) : 'no date';
  const list = h('ul', { class: 'plan-ops', style: { margin: '6px 0', paddingLeft: '18px', fontSize: '13px' } });
  const draw = names => list.replaceChildren(...ops.map(o => { const name = names.has(+o.id) ? `"${names.get(+o.id)}"` : `item ${o.id}`;
    return h('li', {}, o.op === 'add' ? `Add "${o.label}" on ${day(o.date)}` : o.op === 'move' ? `Move ${name} to ${day(o.date)}` : o.op === 'edit' ? `Rename ${name} to "${o.label}"` : `Remove ${name}`); }));
  draw(new Map());
  api('/plan/schedule').then(days => draw(new Map(days.flatMap(d => d.items.map(i => [i.id, i.label]))))).catch(() => {});
  return list;
}
const appliedText = r => r?.message ? r.message.replace(/\.$/, '') : r?.applied == null ? 'Applied' : `Applied ${r.applied} change${r.applied === 1 ? '' : 's'}${r.skipped ? `, skipped ${r.skipped}: ${(r.skipped_why || []).join('; ')}` : ''}`;
// Plain-language view of a proposed change. Never prints null/undefined.
function actionSummary(a) {
  const x = a.args || {}, dn = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  if (a.preview) return h('div', { class: 'preview', style: { margin: '6px 0', fontSize: '13px' } }, h('div', {}, a.preview.summary),
    h('ul', { style: { margin: '6px 0', paddingLeft: '18px', maxHeight: '220px', overflowY: 'auto' } }, (a.preview.lines || []).map(l => h('li', {}, l))));
  if (a.tool === 'edit_plan') return planOpsList(x.ops || []);
  if (a.tool === 'set_schedule') return h('div', { style: { margin: '6px 0' } },
    h('div', { class: 'muted' }, `${fmtDate(x.start)} to ${fmtDate(x.end)}${x.weekdays ? ' on ' + x.weekdays.map(d => dn[d]).join(', ') : ', every day'}${x.replace ? '. Replaces unfinished items on those days.' : '. Added to what is already there.'}`),
    h('ul', { style: { margin: '6px 0', paddingLeft: '18px' } }, (x.tasks || []).map(t => h('li', {}, t.count ? `${t.label}: ${t.count}${t.unit ? ' ' + t.unit : ''}` : t.label))));
  const rows = Object.entries(x).filter(([, v]) => v != null && v !== '' && !(Array.isArray(v) && !v.length))
    .map(([k, v]) => h('div', {}, h('span', { class: 'muted' }, k.replace(/_/g, ' ') + ': '), typeof v === 'object' ? (Array.isArray(v) ? `${v.length} item(s)` : Object.values(v).filter(z => z != null).join(', ')) : String(v)));
  return rows.length ? h('div', { style: { fontSize: '13px', margin: '6px 0' } }, rows) : null;
}
function actionCard(a) {
  if (a.kind === 'client') { if (a.tool === 'navigate') { try { go(a.args.view); } catch {} } return h('div', { class: 'meta' }, `Opened ${a.args.view}.`); }
  const status = h('span', { class: 'meta' }, '');
  const card = h('div', { class: 'card action-card', style: { padding: '10px', margin: '6px 0' } },
    h('div', {}, h('b', {}, 'Proposed change: '), a.label),
    actionSummary(a),
    h('button', { class: 'primary', onclick: async e => { e.target.disabled = true;
      try { const r = await fetch(`/api/tutor/action/${a.id}/confirm`, { method: 'POST', headers: { 'x-ascend-token': TOKEN } });
        const j = await r.json(); if (!r.ok) throw new Error(j.error); const done = appliedText(j.result); status.textContent = ` ${done}.`; toast(done); refreshCurrentView?.();
        tutorState.history.push({ role: 'user', content: `[Applied ${a.tool}]` });
      } catch (er) { status.textContent = ' ' + er.message; e.target.disabled = false; } } }, 'Apply'),
    h('button', { class: 'ghost', onclick: e => { card.remove(); } }, 'Dismiss'), status);
  return card;
}
async function showNote(p) { try { const n = await api('/vault/note?path=' + encodeURIComponent(p)); modal(p, h('div', { class: 'note-body' }, n.content)); } catch (e) { fail(e); } }
$('#tutorFab').onclick = () => openTutor();
document.addEventListener('keydown', e => { if ((e.ctrlKey || e.metaKey) && e.key === '/') { e.preventDefault(); openTutor(); } if (e.key === 'Escape') { $('#drawer').hidden = true; $('#modal').hidden = true; } });

// ---------- Question lab ----------
function conceptSelect(id, value) {
  const bySection = {}; for (const c of CONCEPTS) (bySection[`${c.topic_id} ${c.topic_name}`] ||= []).push(c);
  return h('select', { id }, h('option', { value: '' }, 'Choose concept…'), Object.entries(bySection).map(([t, cs]) => h('optgroup', { label: t.slice(0, 70) }, cs.map(c => h('option', { value: c.id, selected: c.id === value }, c.name)))));
}
async function questionParts() {
  const gen = await api('/generated');
  const cats = new Set();
  const catChips = h('div', { class: 'chips' }, META.error_categories.map(c => chip(false, { onclick: e => { cats.has(c) ? cats.delete(c) : cats.add(c); setOn(e.currentTarget, cats.has(c)); } }, catLabel(c))));
  const v = id => document.getElementById(id).value;
  let sent = null; // {body, key} of a submit not yet confirmed: sending the same thing again reuses its key
  const logForm = h('form', { onsubmit: async e => { e.preventDefault();
    const button = e.target.querySelector('button[type=submit]');
    button.disabled = true;
    try {
      const correct = v('l-correct') === '1';
      const body = { source: v('l-src'), external_id: v('l-ext') || undefined, concept_id: v('l-concept') || undefined, correct,
        confidence: +v('l-conf'), seconds: +v('l-sec') || undefined, my_answer: v('l-mine') || undefined, correct_answer: v('l-key') || undefined, reasoning: v('l-why') || undefined, stem_note: v('l-note') || undefined, error_categories: [...cats] };
      if (sent?.body !== JSON.stringify(body)) sent = { body: JSON.stringify(body), key: crypto.randomUUID() };
      const r = await api('/attempts', { method: 'POST', body: { ...body, idem_key: sent.key } });
      sent = null;
      toast(r.duplicate ? 'Already logged today with that result.' : r.missed_id ? 'Logged. Added to your review queue.' : 'Logged.'); await go('missed');
    } catch (er) { fail(er); } finally { button.disabled = false; } } },
    h('div', { class: 'form' },
      h('div', {}, h('label', { for: 'l-src' }, 'Source'), h('select', { id: 'l-src' }, META.sources.filter(s => s !== 'generated').map(s => h('option', {}, s)))),
      h('div', {}, h('label', { for: 'l-ext' }, 'Question ID (optional)'), h('input', { id: 'l-ext', placeholder: 'e.g. UW 12345' })),
      h('div', {}, h('label', { for: 'l-concept' }, 'Concept'), conceptSelect('l-concept')),
      h('div', {}, h('label', { for: 'l-correct' }, 'Result'), h('select', { id: 'l-correct' }, h('option', { value: '0' }, 'Incorrect'), h('option', { value: '1' }, 'Correct'))),
      h('div', {}, h('label', { for: 'l-conf' }, 'Confidence'), h('select', { id: 'l-conf' }, h('option', { value: 1 }, '1 · guess'), h('option', { value: 2 }, '2 · unsure'), h('option', { value: 3, selected: true }, '3 · fairly sure'), h('option', { value: 4 }, '4 · certain'))),
      h('div', {}, h('label', { for: 'l-sec' }, 'Seconds spent'), h('input', { id: 'l-sec', type: 'number', min: 0, max: 3600 })),
      h('div', {}, h('label', { for: 'l-mine' }, 'My answer'), h('input', { id: 'l-mine', maxlength: 4 })),
      h('div', {}, h('label', { for: 'l-key' }, 'Correct answer'), h('input', { id: 'l-key', maxlength: 4 }))),
    h('label', { for: 'l-why' }, 'My reasoning at the time'), h('textarea', { id: 'l-why' }),
    h('label', { for: 'l-note' }, 'Your own note on what it tested (no copied question text)'), h('input', { id: 'l-note' }),
    h('label', {}, 'Error type (leave blank and it is read from your reasoning)'), catChips,
    h('div', { style: { marginTop: '12px' } }, h('button', { class: 'primary', type: 'submit' }, 'Log attempt')));
  const genForm = h('div', { class: 'row' }, conceptSelect('g-concept'), h('select', { id: 'g-mode', style: { width: 'auto' } }, ['discrete', 'passage', 'experimental', 'calculation', 'data'].map(m => h('option', {}, m))),
    h('select', { id: 'g-diff', style: { width: 'auto' } }, [1, 2, 3, 4, 5].map(n => h('option', { value: n, selected: n === 3 }, `difficulty ${n}`))),
    h('button', { class: 'primary', onclick: async e => { const b = e.target; if (!v('g-concept')) return toast('Pick a concept');
      b.disabled = true; b.textContent = 'Generating + verifying…';
      try { const r = await api('/generate', { method: 'POST', body: { concept_id: v('g-concept'), mode: v('g-mode'), difficulty: +v('g-diff') } });
        toast(r.status === 'verified' ? 'Verified question added' : `Rejected by verifier: ${[...r.verifier.errors, ...r.verifier.ambiguities].join('; ') || 'answer mismatch'}`); go('missed');
      } catch (er) { fail(er); b.disabled = false; b.textContent = 'Generate'; } } }, 'Generate'));
  return { logForm, gen: h('div', {}, genForm,
    h('p', { class: 'muted', style: { fontSize: '12px' } }, 'Needs Claude Code signed in with your Claude account (Settings → AI). Each question is solved blind by a second model; disagreements are discarded.'),
    gen.length ? gen.slice(0, 20).map(q => practiceItem(q)) : h('div', { class: 'empty' }, 'No verified questions yet.')) };
}
function practiceItem(q) {
  const start = Date.now(); let conf = null;
  const box = h('div', { class: 'card', style: { margin: '10px 0', background: 'var(--panel-2)' } });
  const choices = Object.entries(q.choices).map(([k, t]) => h('button', { class: 'choice', onclick: async () => {
    if (!conf) return toast('Rate your confidence first (1 guess to 4 certain), then choose. It is recorded before the answer is shown.');
    choices.forEach(b => { b.disabled = true; }); // one answer per question: nothing else can be posted while this one is in flight
    try {
      const r = await api(`/generated/${q.id}/answer`, { method: 'POST', body: { choice: k, confidence: conf, seconds: Math.round((Date.now() - start) / 1000) } });
      choices.forEach(b => { b.disabled = true; const key = b.dataset.k; if (key === r.answer) b.classList.add('correct'); else if (key === k) b.classList.add('wrong'); });
      box.append(h('p', {}, h('b', {}, r.correct ? 'Correct. ' : 'Not quite. '), r.explanation), ...Object.entries(r.distractor_notes).map(([dk, dn]) => h('div', { class: 'why' }, `${dk}: ${dn}`)),
        r.correct ? null : h('button', { onclick: () => openTutor('Why was I wrong on this question?', { screen: 'questions', concept_name: q.concept_name, mode: 'practice', attempted: true, confidence: conf,
          question: `${q.passage ? 'Passage: ' + q.passage + '\n' : ''}Question: ${q.stem}\n${Object.entries(q.choices).map(([ck, ct]) => `${ck}. ${ct}`).join('\n')}\nStudent answered: ${k}. Key: ${r.answer}.` }) }, 'Why was I wrong?'));
    } catch (e) { choices.forEach(b => { b.disabled = false; }); fail(e); } }, 'data-k': k }, `${k}. ${t}`));
  box.append(h('div', { class: 'row between' }, h('span', { class: 'tag' }, q.concept_name), h('span', { class: 'tag' }, `${q.mode} · d${q.difficulty}`)),
    q.passage ? h('p', { class: 'note-body' }, q.passage) : null, h('p', { style: { fontWeight: 560 } }, q.stem),
    h('div', { class: 'row' }, h('span', { class: 'muted' }, 'Confidence'), h('select', { style: { width: 'auto' }, 'aria-label': 'Confidence before answering', onchange: e => (conf = +e.target.value || null) }, h('option', { value: '' }, 'rate first…'), [1, 2, 3, 4].map(n => h('option', { value: n }, `${n} · ${CONF_LABELS[n]}`)))), ...choices); // spread: DOM append() would stringify an array (the choices were not clickable before)
  return box;
}

// ---------- Missed ----------
// Rule-based 528 coaching, keyed by error category. No AI call; the tutor button is the optional Claude-login path.
const COACH_528 = {
  content_gap: ['Calm: "I do not know this fact yet, so I will use what the passage gives me."', 'Name the missing fact, learn it once, and make one atomic Anki card for it.'],
  logic_reasoning: ['Follow the argument step by step.', 'Write the premise and conclusion, then test each choice against them.'],
  passage_comprehension: ['"What is the author or experiment actually claiming?"', 'Map each paragraph in five words before the questions. Go back to the line, do not answer from memory.'],
  question_comprehension: ['"What would a correct answer even look like?"', 'Predict the shape of the answer before reading the choices.'],
  equation_math: ['"Which quantities are given, and which one is asked?"', 'Pick the equation whose variables match exactly. Write it before plugging in.'],
  timing: ['Two passes: answer, flag, move.', 'Cap any single question at about 90 seconds, flag and return.'],
  carelessness: ['Before clicking, re-read the ask once.', 'Add a one-second check: does my choice answer the exact question?'],
};
const coachFor = cats => { const list = (cats.length ? cats : ['content_gap']).filter(c => COACH_528[c]);
  return { mindset: list.map(c => COACH_528[c][0]).join(' '), logic: list.map(c => COACH_528[c][1]).join(' ') }; };

VIEWS.missed = async () => {
  const [due, pat, parts, trk, aloc] = await Promise.all([api('/missed/due'), api('/patterns'), questionParts(), api('/tracker'), api('/patterns/answers')]);
  const target = await api('/review/target');
  const [recent, all] = await Promise.all([api('/missed?days=3&archived=0'), api('/missed?archived=0')]);
  // due misses of any age (oldest first), then the last 3 days and anything still awaiting proof
  const dueIds = new Set(due.items.map(i => i.id)), recentIds = new Set(recent.map(i => i.id));
  const items = [...due.items, ...all.filter(i => !dueIds.has(i.id) && (recentIds.has(i.id) || i.status === 'reviewed'))];
  const older = all.filter(i => !dueIds.has(i.id) && !recentIds.has(i.id));
  const toReview = i => dueIds.has(i.id) || (i.status === 'open' && i.kind === 'correct');
  openMissed = due.count; renderNav();
  const clearBtn = h('button', { class: 'ghost', disabled: !older.length, onclick: async () => {
    try { const r = await api('/missed/archive-old', { method: 'POST', body: { days: 3 } }); toast(`Cleared ${r.archived} older item${r.archived === 1 ? '' : 's'}. They stay in your stats.`); go('missed'); } catch (e) { fail(e); } } },
    `Clear older than 3 days (${older.length})`);
  const filter = h('div', { class: 'chips', style: { marginBottom: '12px' } });
  const listEl = h('div', {});
  let kind = '';
  const kindBar = h('div', { class: 'chips', style: { marginBottom: '8px' } });
  for (const [k, l] of [['', 'All kinds'], ['wrong', 'Wrong'], ['guessed', 'Guessed or flagged'], ['correct', 'Correct']]) kindBar.append(chip(k === '', { 'data-k': k, onclick: () => { kind = k; kindBar.querySelectorAll('.chip').forEach(c => setOn(c, c.dataset.k === k)); draw(curSt); } }, `${l} (${k ? items.filter(i => i.kind === k).length : items.length})`));
  let curSt = '', limit = 25;
  const inTab = (i, st) => !st || (st === 'open' ? toReview(i) : i.status === st);
  const draw = st => { if (st !== curSt) limit = 25; curSt = st; filter.querySelectorAll('.chip').forEach(c => setOn(c, c.dataset.s === st));
    listEl.querySelectorAll('[data-draft]').forEach(c => c.stashDraft());
    const match = items.filter(i => i.attempt_id === activeReview?.attempt_id || (inTab(i, st) && (!kind || i.kind === kind)));
    const shown = match.filter((i, n) => n < limit || i.attempt_id === activeReview?.attempt_id);
    listEl.replaceChildren(...shown.map(m => missedCard(m, target, due.items.find(d => d.id === m.id))),
      match.length > shown.length ? h('button', { class: 'ghost', onclick: () => { limit += 25; draw(curSt); } }, `Show more (${match.length - shown.length} left)`) : '',
      shown.length ? '' : h('div', { class: 'empty' }, items.length ? 'Nothing in this filter.' : 'Nothing to review. Misses stay here until you diagnose them or review them with "Yes". Do questions (the extension logs them for you) and they land here.')); };
  for (const [s, l] of [['open', 'To review'], ['reviewed', 'Awaiting proof'], ['resolved', 'Resolved'], ['', 'All']]) filter.append(chip(false, { 'data-s': s, onclick: () => draw(s) }, `${l} (${items.filter(i => inTab(i, s)).length})`));
  draw(items.some(toReview) ? 'open' : '');
  const fold = (title, body, open) => h('details', { class: 'card', open: !!open, style: { marginBottom: '10px' } }, h('summary', {}, h('b', {}, title)), body);
  return page('Question Analytics', 'missed', 'Your stats, and what you said on every question you logged. The extension fills these in; nothing here is typed by the app.',
    trackerStats(trk),
    answerLocations(aloc),
    h('h2', { style: { margin: '18px 0 8px' } }, 'What you said, question by question'), answerLog(trk.log),
    h('details', { class: 'review-queue', open: items.some(toReview), style: { marginTop: '18px' } }, h('summary', {}, h('b', {}, `Fix queue: ${due.count} due, oldest first`)),
    h('div', { class: 'grid', style: { marginTop: '10px' } },
      h('div', { class: 'c8' }, kindBar, h('div', { class: 'row between', style: { marginBottom: '8px' } }, filter, clearBtn), listEl),
      h('div', { class: 'c4' },
        fold('Log a question manually', parts.logForm),
        fold('Error patterns', h('div', {},
          pat.byCategory.length ? bars(pat.byCategory.map(x => ({ label: catLabel(x.category), value: x.n, frac: x.n / pat.byCategory[0].n }))) : h('div', { class: 'empty' }, 'None yet'),
          h('h3', {}, 'Recurring concepts'), pat.recurringConcepts.length ? pat.recurringConcepts.map(r => h('div', { class: 'row between' }, h('span', {}, r.name), h('span', { class: 'muted' }, `${r.misses} misses · ${r.resolved} resolved`))) : h('div', { class: 'empty' }, 'None yet'),
          h('h3', {}, 'Blind review', info('blind')), h('div', {}, pat.blindReview.reviewed ? `${pat.blindReview.corrected}/${pat.blindReview.reviewed} corrected on blind review` : 'Not used yet'))),
        fold('Original practice questions', parts.gen)))));
};
VIEWS.questions = VIEWS.missed;
function trackerStats(t) {
  const T = t.totals, sec = x => x == null ? '—' : `${Math.round(x)}s`;
  const tbl = (cols, rows) => rows.length ? h('table', {}, h('tr', {}, ...cols.map(c => h('th', {}, c[0]))), ...rows.slice(0, 10).map(r => h('tr', {}, ...cols.map(c => h('td', {}, c[1](r)))))) : h('div', { class: 'empty' }, 'Not enough logged yet');
  const topicCols = [['#', r => r.rank], ['Topic', r => r.topic], ['Sec', r => r.section || ''], ['Seen', r => r.seen], ['Missed', r => r.missed], ['% correct', r => pct(r.pct_correct)], ['Priority', r => r.priority]];
  return h('div', { class: 'grid' },
    ...[['Logged', T.logged], ['% correct', pct(T.pct_correct)], ['Guess rate', pct(T.guess_rate)], ['Avg time', sec(T.avg_seconds)]].map(([l, v]) => h('div', { class: 'card c3' }, h('h2', {}, l), h('div', { class: 'stat' }, v))),
    h('div', { class: 'card c6' }, h('h2', {}, 'Most missed topics'), tbl(topicCols, t.most_missed)),
    h('div', { class: 'card c6' }, h('h2', {}, 'Lowest accuracy (seen 2+)'), tbl(topicCols, t.lowest_accuracy)),
    crossExam(t));
}
function crossExam(t) {
  const body = h('div', {}), bar = h('div', { class: 'chips', style: { marginBottom: '8px' } });
  const show = fl => {
    const p = fl ? t.full_lengths : t;
    for (const b of bar.children) setOn(b, (b.dataset.v === 'fl') === fl);
    body.replaceChildren(p.categories.length ? h('table', {}, h('tr', {}, h('th', {}, 'Category'), ...p.sessions.map(x => h('th', {}, x)), h('th', {}, 'Total')),
      ...p.categories.map(c => h('tr', { style: c.streak >= 3 ? { fontWeight: 700 } : {} }, h('td', {}, catLabel(c.category)), ...p.sessions.map(x => h('td', {}, c.by_session[x] || '')), h('td', {}, c.total))))
      : h('div', { class: 'empty' }, fl ? 'No full-length misses logged yet. Sessions count as full lengths when their name has FL, full-length or sample test.' : 'No misses logged yet'));
  };
  bar.append(h('button', { class: 'chip', 'data-v': 'all', onclick: () => show(false) }, 'All sessions'), h('button', { class: 'chip', 'data-v': 'fl', onclick: () => show(true) }, `Full lengths (${t.full_lengths.sessions.length})`));
  show(false);
  return h('div', { class: 'card c12', style: { overflowX: 'auto' } }, h('h2', {}, 'Cross-exam patterns'), h('p', { class: 'muted' }, 'Misses by error category per session. Bold = showed up 3+ sessions in a row.'), bar, body);
}
// Where answers sat in the passage, per section + question type. Counts come from attempts logged with the extension.
function answerLocations(r) {
  const nice = x => String(x).replace(/_/g, ' ');
  if (!r.groups.length) return h('div', { class: 'card', style: { marginTop: '12px' } }, h('h2', {}, 'Where the answer was'),
    h('div', { class: 'empty' }, 'No located answers yet. Hit "Draft the three AI fields" in the extension before logging and it records the question type and where the passage gave the answer.'));
  return h('div', { class: 'card', style: { marginTop: '12px', overflowX: 'auto' } }, h('h2', {}, 'Where the answer was'),
    h('p', { class: 'muted' }, `Learned from ${r.located} logged questions. A tip shows once a type has ${r.min_n}+ located.`),
    h('table', {}, h('tr', {}, ...['Sec', 'Type', 'Seen', '% correct', 'Locations (count, % right)', 'Strategy'].map(x => h('th', {}, x))),
      ...r.groups.map(g => h('tr', {}, h('td', {}, g.section), h('td', {}, nice(g.q_type)), h('td', {}, g.n), h('td', {}, pct(g.accuracy)),
        h('td', {}, g.locations.map(l => `${nice(l.loc)} ${l.n} (${pct(l.accuracy)})`).join(' · ')),
        h('td', {}, g.tip || h('span', { class: 'muted' }, 'Need more data'))))));
}
function answerLog(log) {
  if (!log.length) return h('div', { class: 'empty' }, 'Nothing logged yet. Do questions with the extension open and they show up here.');
  const listEl = h('div', {}), bar = h('div', { class: 'chips', style: { marginBottom: '8px' } });
  const RES = { Y: ['Correct', 'var(--good, #2a9d6a)'], N: ['Wrong', 'var(--bad, #d64545)'], G: ['Guessed', 'var(--warn, #c98a1b)'] };
  const LBL = [['mine', 'My reasoning'], ['gap', 'Reasoning gap'], ['aamc', 'AAMC logic'], ['move', '528 move']];
  const row = e => h('details', { class: 'card', style: { marginBottom: '8px' } },
    h('summary', { class: 'row between' }, h('span', {}, h('b', { style: { color: RES[e.result][1] } }, RES[e.result][0]), ` · ${e.topic || 'No topic'}`, e.section ? ` · ${e.section}` : ''),
      h('span', { class: 'muted' }, `${e.session} · ${String(e.date).slice(0, 10)}`)),
    h('div', { style: { marginTop: '8px' } },
      e.summary ? h('p', { class: 'muted' }, e.summary) : null,
      h('div', { class: 'row', style: { gap: '16px', flexWrap: 'wrap' } }, h('span', {}, `My answer: ${e.my_answer || '—'}`), h('span', {}, `Key: ${e.correct_answer || '—'}`),
        h('span', {}, `Confidence: ${e.confidence ?? '—'}/4`), h('span', {}, `Time: ${e.seconds ? e.seconds + 's' : '—'}`), e.category ? h('span', {}, `Error: ${catLabels(e.category)}`) : null),
      e.category === 'needs_reason' && e.missed_id ? reasonPicker(e.missed_id) : null,
      ...LBL.filter(([k]) => e.responses?.[k]).map(([k, l]) => h('div', { style: { marginTop: '8px' } }, h('b', {}, l), h('div', { style: { whiteSpace: 'pre-wrap' } }, e.responses[k]))),
      LBL.some(([k]) => e.responses?.[k]) ? null : h('div', { class: 'muted', style: { marginTop: '8px' } }, 'No reasoning written for this one.'),
      attemptControls(e)));
  const draw = f => { bar.querySelectorAll('.chip').forEach(c => setOn(c, c.dataset.f === f)); const shown = log.filter(e => !f || e.result === f); listEl.replaceChildren(...shown.map(row), shown.length ? '' : h('div', { class: 'empty' }, 'Nothing in this filter.')); };
  for (const [f, l] of [['', 'All'], ['N', 'Wrong'], ['G', 'Guessed'], ['Y', 'Correct']]) bar.append(chip(false, { 'data-f': f, onclick: () => draw(f) }, `${l} (${f ? log.filter(e => e.result === f).length : log.length})`));
  draw('');
  return h('div', {}, bar, listEl);
}
// Fix or remove a logged attempt. Stats, review queue and XP are recomputed from what is stored afterwards.
function attemptControls(e) {
  const box = h('div', { style: { marginTop: '10px' } });
  const pick = (value, options, name) => h('select', { 'aria-label': name, style: { width: 'auto' } }, options.map(([v, l]) => h('option', { value: v, selected: v === String(value) }, l)));
  const bar = () => box.replaceChildren(h('div', { class: 'row', style: { gap: '8px' } },
    h('button', { class: 'ghost', 'data-testid': 'attempt-edit', onclick: edit }, 'Edit attempt'),
    h('button', { class: 'ghost bad', 'data-testid': 'attempt-delete', onclick: oneAtATime(async () => {
      if (!confirm('Delete this attempt? Its review entry goes with it and your stats are recalculated. This cannot be undone.')) return;
      try { await api(`/attempts/${e.id}`, { method: 'DELETE' }); drafts.delete(e.missed_id); if (activeReview?.attempt_id === e.id) activeReview = null; toast('Attempt deleted'); await go('missed'); } catch (er) { fail(er); }
    }) }, 'Delete attempt')));
  function edit() {
    const correct = pick(e.result === 'N' ? '0' : '1', [['0', 'Incorrect'], ['1', 'Correct']], 'Result');
    const conf = pick(e.confidence ?? '', [['', 'No confidence'], ['1', '1 · guess'], ['2', '2 · unsure'], ['3', '3 · fairly sure'], ['4', '4 · certain']], 'Confidence');
    const secs = h('input', { type: 'number', min: 0, max: 3600, value: e.seconds ?? '', 'aria-label': 'Seconds spent', style: { width: '90px' } });
    const mine = h('input', { value: e.my_answer || '', 'aria-label': 'My answer', maxlength: 4, style: { width: '70px' } });
    const key = h('input', { value: e.correct_answer || '', 'aria-label': 'Correct answer', maxlength: 4, style: { width: '70px' } });
    const why = h('textarea', { rows: 3, 'aria-label': 'My reasoning', style: { width: '100%' } }, e.reasoning || '');
    box.replaceChildren(h('form', { 'data-testid': 'attempt-form', onsubmit: async ev => { ev.preventDefault();
      try {
        await api(`/attempts/${e.id}`, { method: 'PUT', body: { correct: correct.value === '1', confidence: conf.value === '' ? null : +conf.value, seconds: secs.value === '' ? null : +secs.value,
          my_answer: mine.value, correct_answer: key.value, reasoning: why.value } });
        toast('Attempt updated'); await go('missed');
      } catch (er) { fail(er); } } },
      h('div', { class: 'row', style: { gap: '10px', flexWrap: 'wrap' } }, correct, conf, h('label', {}, 'Seconds ', secs), h('label', {}, 'Mine ', mine), h('label', {}, 'Key ', key)),
      why, h('div', { class: 'row', style: { gap: '8px', marginTop: '8px' } }, h('button', { class: 'primary', type: 'submit' }, 'Save attempt'), h('button', { class: 'ghost', type: 'button', onclick: bar }, 'Cancel'))));
  }
  bar();
  return box;
}
function tuneUpCard(m) {
  const f = (k, label, ph, v) => h('div', {}, h('label', {}, label), h('textarea', { 'data-k': k, placeholder: ph }, v ?? m[k] ?? ''));
  const done = m.status === 'resolved';
  const card = h('div', { class: 'card', style: { marginBottom: '10px' } },
    h('div', { class: 'row between' },
      h('div', {}, h('b', {}, m.concept_name || 'Unassigned concept'), h('div', { class: 'muted', style: { fontSize: '12px' } }, `${m.source}${m.external_id && m.source !== 'generated' ? ' · ' + m.external_id : ''} · ${fmtDate(m.attempted_at)} · correct · conf ${m.confidence ?? '—'}${m.seconds ? ` · ${m.seconds}s` : ''}`)),
      h('span', { class: 'tag ' + (done ? 'good' : 'warn') }, done ? 'Tuned up' : '528 tune-up')),
    h('div', { style: { marginTop: '10px' } },
      h('div', {}, h('label', {}, 'Mindset: how did it feel, and how would a 528 scorer feel?'), h('input', { 'data-k': 'mindset', value: m.mindset || '', placeholder: 'calm, second-guessed, overthought…' })),
      f('strategy_note', 'Strategy: how would a 528 scorer get there faster or cleaner?', 'went to the figure first, could have eliminated B and D from the stem…'),
      f('time_note', 'Time: seconds taken vs target, where to cut', m.seconds ? `${m.seconds}s taken. Target ~95s for science, ~100s for CARS.` : 'seconds taken vs ~95s target'),
      f('takeaway', 'One-line takeaway', ''),
      h('div', { class: 'row', style: { marginTop: '8px' } },
        h('button', { class: 'primary', onclick: async () => { const b = {}; card.querySelectorAll('[data-k]').forEach(el => { b[el.dataset.k] = el.value; });
          try { const r = await api(`/missed/${m.id}`, { method: 'PUT', body: b }); drafts.delete(m.id); toast(r.status === 'resolved' ? 'Tune-up saved.' : 'Saved. Write at least one note to mark it tuned up.'); go('missed'); } catch (e) { fail(e); } } }, 'Save tune-up'),
        h('button', { onclick: () => openTutor(`I got a ${m.concept_name || 'question'} question right (confidence ${m.confidence ?? '?'}${m.seconds ? `, ${m.seconds}s` : ''}). My mindset: ${card.querySelector('[data-k=mindset]').value || '(not given)'}. My approach: ${card.querySelector('[data-k=strategy_note]').value || m.reasoning || '(not given)'}. Coach me like a 528 scorer: how to get there faster and with more certainty next time, and the one habit to keep.`, { screen: 'missed', concept_name: m.concept_name, attempted: true, confidence: m.confidence ?? undefined }) }, 'Ask Claude'))));
  keepDraft(card, m);
  return card;
}
// Notes typed but not saved when a review redraws or leaves the page (by missed_review id, or "topic:<id>" for the link form); put back on redraw.
const drafts = new Map();
// Lets a card keep what was typed in it; `cats` is the miss card's picked error types.
function keepDraft(card, m, cats) {
  card.dataset.draft = m.id;
  card.stashDraft = () => {
    const fields = [...card.querySelectorAll('[data-k]')].filter(el => el.value !== String(m[el.dataset.k] ?? '')).map(el => [el.dataset.k, el.value]);
    const catsChanged = !!cats && [...cats].sort().join() !== [...m.categories].sort().join();
    if (fields.length || catsChanged) drafts.set(m.id, { fields, cats: cats ? [...cats] : null }); else drafts.delete(m.id);
  };
  for (const [k, v] of drafts.get(m.id)?.fields || []) card.querySelector(`[data-k=${k}]`).value = v;
}
// Timed review of one miss. The running review lives here so it survives card redraws and saving the diagnosis.
let activeReview = null, redrawReview = null;
const clock = s => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
const elapsedSince = iso => clock(Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000)));
setInterval(() => { const el = $('[data-testid=review-elapsed]'); if (el && activeReview) el.textContent = elapsedSince(activeReview.started_at); }, 1000);
// Starting and finishing redraw only this box, never the page: the card around it may hold unsaved notes.
function reviewBox(m, target, onDone) {
  const box = h('div', { class: 'row', style: { marginTop: '8px', flexWrap: 'wrap' } });
  const busy = on => box.querySelectorAll('button').forEach(b => { b.disabled = on; });
  const start = async () => {
    busy(true);
    try {
      const r = await api('/review/start', { method: 'POST', body: { attempt_id: m.attempt_id } });
      const previous = redrawReview;
      activeReview = r;
      draw();
      previous?.(); // a card whose review was left unfinished goes back to "Review"
    } catch (e) { busy(false); fail(e); }
  };
  const finish = async understood => {
    const { id } = activeReview;
    busy(true);
    try {
      await api(`/review/${id}/finish`, { method: 'POST', body: { understood } });
      activeReview = null;
      Object.assign(target, await api('/review/target'));
      draw();
      if (onDone) { toast('Review saved'); return onDone(); }
      const yes = understood === 'yes';
      if (!yes && !m.topic_id) return toast('Review saved. This question has no topic to drill.');
      document.querySelectorAll('[data-draft]').forEach(c => c.stashDraft()); // redrawing or leaving must not lose typed notes
      if (yes) { toast('Review saved'); return go(current); } // the miss leaves the queue: redraw the list and counts
      location.hash = 'topic/' + m.topic_id;
    } catch (e) {
      // already finished or gone (409/404), or saved before a later request failed: retrying can never work, so offer a new review
      if (activeReview?.id === id && e.status !== 409 && e.status !== 404) busy(false);
      else { if (activeReview?.id === id) activeReview = null; draw(); }
      fail(e);
    }
  };
  const draw = () => {
    if (activeReview?.attempt_id !== m.attempt_id) return box.replaceChildren(h('button', { 'data-testid': 'review-start', onclick: start }, 'Review'));
    redrawReview = draw;
    const label = target.source === 'yours' ? 'your median' : `default ${target.seconds / 60} min`;
    box.replaceChildren(h('span', {}, h('b', { 'data-testid': 'review-elapsed' }, elapsedSince(activeReview.started_at)),
      h('span', { class: 'muted', 'data-testid': 'review-target' }, ` / ${clock(target.seconds)} (${label})`)),
      ...(activeReview.asking
        ? [h('span', {}, 'Do I understand this now?'), ...[['yes', 'Yes'], ['partly', 'Partly'], ['no', 'No']].map(([v, l]) => h('button', { 'data-testid': 'review-' + v, onclick: () => finish(v) }, l))]
        : [h('button', { class: 'primary', 'data-testid': 'review-finish', onclick: () => { activeReview.asking = true; draw(); } }, 'Finish review')]));
  };
  draw();
  return box;
}
// One click puts a concept (or topic) on a due miss that has none, so it can be re-tested and proven.
function tagRow(m, suggestions) {
  const save = async body => {
    try {
      await api(`/missed/${m.id}/tag`, { method: 'PUT', body });
      document.querySelectorAll('[data-draft]').forEach(c => c.stashDraft()); // the redraw must not lose typed notes
      toast('Tagged'); go('missed');
    } catch (e) { fail(e); }
  };
  const other = conceptSelect(`tag-other-${m.id}`);
  other.setAttribute('aria-label', 'Choose another concept'); other.style.width = 'auto';
  other.addEventListener('change', () => other.value && save({ concept_id: other.value }));
  return h('div', { 'data-testid': 'tag-row', 'data-miss': m.id, class: 'chips', style: { marginTop: '8px', alignItems: 'center' } },
    h('span', { class: 'muted' }, 'Tag it:'),
    suggestions.map(s => h('button', { class: 'chip', 'data-testid': 'tag-pick', 'data-id': s.concept_id || s.topic_id, onclick: () => save(s.concept_id ? { concept_id: s.concept_id } : { topic_id: s.topic_id }) }, s.label)),
    other);
}
function missedCard(m, target, dueItem) {
  if (m.kind === 'correct') return tuneUpCard(m);
  const draft = drafts.get(m.id);
  const cats = new Set(draft?.cats || m.categories);
  const f = (k, label, ph) => h('div', {}, h('label', {}, label), h('textarea', { 'data-k': k, placeholder: ph || '' }, m[k] || ''));
  const body = h('div', { hidden: true },
    h('div', { class: 'form' }, h('div', {}, h('label', {}, 'Blind review answer'), h('input', { 'data-k': 'blind_review_answer', value: m.blind_review_answer || '', maxlength: 4 })),
      h('div', {}, h('label', {}, 'Blind review correct?'), h('select', { 'data-k': 'blind_review_correct' }, h('option', { value: '' }, '—'), h('option', { value: '1', selected: m.blind_review_correct === 1 }, 'Yes'), h('option', { value: '0', selected: m.blind_review_correct === 0 }, 'No')))),
    f('testing_what', 'What was it testing?'), f('asking_what', 'What was it actually asking?'),
    f('path_to_correct', 'What would have led me to the right answer?'),
    f('corrected_understanding', 'Corrected understanding (required)'), f('takeaway', 'One-line takeaway'),
    h('label', {}, 'Error types (required, pick all that apply)'),
    h('div', { class: 'chips' }, META.error_categories.map(c => chip(cats.has(c), { onclick: e => { cats.has(c) ? cats.delete(c) : cats.add(c); setOn(e.currentTarget, cats.has(c)); } }, catLabel(c)))),
    h('div', { class: 'row', style: { marginTop: '12px' } },
      h('button', { class: 'primary', 'data-save': '1', onclick: async () => {
        const b = { categories: [...cats] };
        card.querySelectorAll('[data-k]').forEach(el => { b[el.dataset.k] = el.value; });
        if (b.blind_review_answer === '') delete b.blind_review_answer;
        if (b.blind_review_correct === '') delete b.blind_review_correct; else b.blind_review_correct = b.blind_review_correct === '1';
        if (b.guessed === '') delete b.guessed; else b.guessed = b.guessed === '1';
        try { const r = await api(`/missed/${m.id}`, { method: 'PUT', body: b }); drafts.delete(m.id); toast(r.status === 'reviewed' ? 'Diagnosed. Now prove it on a later day.' : 'Saved (needs why-wrong, corrected understanding, and an error type to count as diagnosed)'); go('missed'); } catch (e) { fail(e); } } }, 'Save diagnosis'),
      h('button', { onclick: () => openTutor(`Why was I wrong? I missed a ${m.concept_name || 'question'} question. My reasoning: ${m.reasoning || '(not recorded)'}. I chose ${m.my_answer || '?'}, correct was ${m.correct_answer || '?'}.`, { screen: 'missed', concept_name: m.concept_name, attempted: true, confidence: m.confidence ?? undefined }) }, 'Ask tutor')));
  const st = { open: ['bad', 'To diagnose'], reviewed: ['warn', 'Awaiting proof'], resolved: ['good', 'Resolved'] }[m.status];
  const coachEl = h('div', {});
  const cardForm = h('div', {});
  const tx = k => card.querySelector(`[data-k=${k}]`);
  const quick = h('div', { style: { marginTop: '10px' } },
    h('div', { class: 'form' },
      h('div', {}, h('label', {}, 'My mindset at the time'), h('input', { 'data-k': 'mindset', value: m.mindset || '', placeholder: 'rushed, unsure, overconfident, tired…' })),
      h('div', {}, h('label', {}, 'Did I guess?'), h('select', { 'data-k': 'guessed' }, h('option', { value: '' }, '—'), h('option', { value: '1', selected: m.guessed === 1 }, 'Yes'), h('option', { value: '0', selected: m.guessed === 0 }, 'No')))),
    h('label', {}, 'My logic: why I picked my answer (required)'), h('textarea', { 'data-k': 'why_wrong', placeholder: m.reasoning || 'What I was thinking…' }, m.why_wrong || ''),
    h('div', { class: 'row', style: { marginTop: '8px' } },
      h('button', { onclick: () => { const c = coachFor([...cats]); coachEl.replaceChildren(h('div', { class: 'card', style: { background: 'var(--panel-2)', margin: '8px 0' } },
        h('b', {}, '528 mindset'), h('p', {}, c.mindset), h('b', {}, '528 logic'), h('p', {}, c.logic),
        h('button', { onclick: () => { const t = tx('corrected_understanding'); t.value = (t.value ? t.value + '\n' : '') + c.logic; body.hidden = false; toast('Added to corrected understanding. Edit it to fit this question.'); } }, 'Use as corrected understanding'))); } }, '528 approach'),
      h('button', { onclick: () => openTutor(`Coach me like a 528 scorer. I missed a ${m.concept_name || 'question'} question. My mindset: ${tx('mindset').value || '(not given)'}. Guessed: ${tx('guessed').value === '1' ? 'yes' : 'no'}. My logic: ${tx('why_wrong').value || m.reasoning || '(not given)'}. I chose ${m.my_answer || '?'}, key ${m.correct_answer || '?'}. Give the mindset and the logic a 528 scorer would use, then the one fix.`, { screen: 'missed', concept_name: m.concept_name, attempted: true, confidence: m.confidence ?? undefined }) }, 'Ask Claude'),
      h('button', { onclick: () => go('curriculum') }, 'Fix: review topic'),
      h('button', { onclick: () => { const front = h('input', { placeholder: 'Front: one atomic question', value: m.concept_name ? `${m.concept_name}: ` : '' }), back = h('input', { placeholder: 'Back: short answer', value: tx('corrected_understanding')?.value || '' });
        cardForm.replaceChildren(h('div', { class: 'card', style: { background: 'var(--panel-2)', margin: '8px 0' } }, front, back,
          h('button', { class: 'primary', onclick: oneAtATime(async () => { if (!front.value.trim() || !back.value.trim()) return toast('Fill front and back');
            try { const r = await api('/anki/card', { method: 'POST', body: { front: front.value, back: back.value, tags: 'ascend_review' } }); toast(r.added ? `Card added to "${r.deck}"` : `Not added: ${r.reason}`); if (r.added) cardForm.replaceChildren(); } catch (e) { fail(e); } }) }, 'Add to Anki'))); } }, 'Fix: make Anki card'),
      h('button', { class: 'primary', onclick: () => card.querySelector('[data-save]').click() }, 'Save'),
      h('button', { class: 'ghost', onclick: () => (body.hidden = !body.hidden) }, 'Full diagnosis')),
    reviewBox(m, target), coachEl, cardForm);
  const card = h('div', { class: 'card', style: { marginBottom: '10px' } },
    h('div', { class: 'row between', style: { cursor: 'pointer' }, onclick: () => (body.hidden = !body.hidden) },
      h('div', {}, h('b', {}, m.concept_name || m.topic_name || 'Unassigned concept'), h('div', { class: 'muted', style: { fontSize: '12px' } }, `${m.source}${m.external_id && m.source !== 'generated' ? ' · ' + m.external_id : ''} · ${fmtDate(m.attempted_at)} · ${m.correct ? (m.flagged && m.guessed !== 1 ? 'flagged, correct' : 'guessed correct') : `chose ${m.my_answer || '?'}, key ${m.correct_answer || '?'}`} · conf ${m.confidence ?? '—'}`)),
      h('div', { class: 'row' }, m.categories.map(c => h('span', { class: 'tag', 'data-testid': 'miss-type', title: m.category_source === 'auto' ? 'Read from your own note. Change it under Full diagnosis.' : '' }, catLabel(c))), h('span', { class: 'tag ' + st[0] }, st[1]))), dueItem && !m.concept_id ? tagRow(m, dueItem.suggestions || []) : null, m.needs_reason ? reasonPicker(m.id) : null, quick, body);
  keepDraft(card, m, cats);
  return card;
}

// ---------- Anki ----------
VIEWS.anki = async () => {
  const a = await api('/anki');
  const ANKI_TITLE = { not_running: 'Anki is not running (or AnkiConnect is not installed)', blocked: 'AnkiConnect blocked the request', api_key: 'AnkiConnect needs an API key', timeout: 'Anki did not answer in time' };
  const runSync = (full, label) => async e => {
    const btn = e.target; btn.disabled = true; btn.textContent = full ? 'Resyncing…' : 'Syncing…';
    try { const r = await api('/anki/sync', { method: 'POST', body: { full } }); toast(`${r.mode === 'full' ? 'Full sync' : 'Synced'}: ${r.cards} cards updated, ${r.new_reviews} new reviews`); go('anki'); }
    catch (er) { modal(ANKI_TITLE[er.kind] || 'Could not sync with Anki', h('p', {}, er.message), er.hint ? h('p', { class: 'muted' }, er.hint) : null); btn.disabled = false; btn.textContent = label; go('anki'); } };
  const syncBtn = h('button', { class: 'primary', onclick: runSync(false, 'Sync now') }, 'Sync now');
  const fullBtn = h('button', { class: 'ghost', title: 'Re-read every card and the whole review history. Slower; also picks up cards deleted or moved in Anki.', onclick: runSync(true, 'Full resync') }, 'Full resync');
  const sy = a.sync || {};
  const problem = sy.error ? h('div', { class: 'card', role: 'alert', style: { borderColor: 'var(--bad, #c0392b)', marginBottom: '14px' } },
    h('b', { class: 'bad' }, ANKI_TITLE[sy.error.kind] || 'Last sync failed'), h('div', {}, sy.error.message), sy.error.hint ? h('div', { class: 'muted', style: { marginTop: '4px' } }, sy.error.hint) : null,
    h('div', { class: 'muted', style: { fontSize: '12px', marginTop: '4px' } }, `Tried ${new Date(sy.error.at).toLocaleString()}. Ascend retries every 10 minutes while it is open.`)) : null;
  const [prog, dk, live] = await Promise.all([api('/anki/progress'), api('/anki/decks').catch(() => ({ live: false, decks: [] })), api('/anki/live').catch(() => ({ connected: false, last_24h: { answered: 0, decks: [] } }))]);
  const deckList = [...new Set(['MCAT Ascend', ...dk.decks])];
  const deckSel = h('select', { 'aria-label': 'Deck' }, deckList.map(d => h('option', { value: d }, d)));
  const typeSel = h('select', { 'aria-label': 'Card type', onchange: () => { const c = typeSel.value === 'cloze'; front.placeholder = c ? 'Text with {{c1::deletion}}' : 'Front: one atomic question'; back.placeholder = c ? 'Back extra (optional)' : 'Back: shortest correct answer'; } },
    h('option', { value: 'basic' }, 'Basic'), h('option', { value: 'cloze' }, 'Cloze'));
  const tagsIn = h('input', { placeholder: 'Tags (space separated, optional)', 'aria-label': 'Tags' });
  const front = h('textarea', { placeholder: 'Front: one atomic question' }), back = h('textarea', { placeholder: 'Back: shortest correct answer' });
  const chRow = c => h('tr', {}, h('td', { title: c.path }, c.name), h('td', {}, `${c.started}/${c.total}`), h('td', {}, pct(c.pct_mature)),
    h('td', { class: 'muted' }, `${c.new} new · ${c.learning} lrn · ${c.young} yng`), h('td', {}, c.retention_30d == null ? '—' : pct(c.retention_30d)), h('td', { class: c.active ? 'good' : 'muted' }, c.reviews_7d ? `${c.reviews_7d} this wk` : c.last_review ? fmtDate(c.last_review) : 'not started'));
  const chTable = list => list.length ? h('table', {}, h('tr', {}, ['Chapter', 'Started', 'Mature', 'Stages', 'Ret. 30d', 'Activity'].map(x => h('th', {}, x))), list.slice(0, 25).map(chRow)) : null;
  return page('Anki & Retention', 'anki', a.connected ? `Last due count ${a.due_as_of ? 'from ' + new Date(a.due_as_of).toLocaleString() : 'unknown'}` : a.total ? `${a.total} cards from imported files. Not synced with Anki yet, so the due count is unknown.` : 'Not synced yet.',
    problem,
    h('div', { class: 'row', style: { marginBottom: '16px' } }, syncBtn, fullBtn,
      sy.at ? h('span', { class: 'muted', style: { fontSize: '12px' } }, `Last successful sync ${new Date(sy.at).toLocaleString()} (${sy.mode === 'full' ? 'full' : 'new reviews only'}).${sy.last_full_at && sy.mode !== 'full' ? ` Last full resync ${fmtDate(sy.last_full_at)}.` : ''}`) : null),
    h('div', { class: 'grid' },
      ...[['Due', a.due_known ? a.due_today : '—'], ['Total cards', a.total], ['Mature', a.mature ?? 0], ['Young', a.young ?? 0], ['Learning', a.learning ?? 0], ['New', a.new_cards ?? 0]].map(([l, v]) => h('div', { class: 'card c2', style: { gridColumn: 'span 2' } }, h('div', { class: 'muted' }, l), h('div', { class: 'stat' }, v ?? 0))),
      h('div', { class: 'card c4' }, h('h2', {}, 'Retention (30d)'), h('div', { class: 'stat' }, pct(a.retention_30d, 1)), h('div', { class: 'muted' }, `${a.reviews_30d} reviews · ${a.avg_seconds ? a.avg_seconds.toFixed(1) + 's avg' : '—'}`),
        h('p', { class: 'muted', style: { fontSize: '12px' } }, 'Flashcard retention measures recall of cards, not MCAT application. Compare with Question Lab accuracy.')),
      h('div', { class: 'card c8' }, h('h2', {}, 'Daily reviews'), lineChart(a.daily.map(d => ({ x: d.d, y: d.n })), { min: 0, label: fmtDate })),
      h('div', { class: 'card c6' }, h('h2', {}, 'Retention by deck'), bars(a.byDeck.map(d => ({ label: d.deck, value: `${pct(d.retention)} · n=${d.n}`, frac: d.retention || 0 })))),
      h('div', { class: 'card c6' }, h('h2', {}, 'Leeches (4+ lapses)'), a.leeches.length ? h('table', {}, a.leeches.map(l => h('tr', {}, h('td', {}, l.front), h('td', { class: 'bad' }, l.lapses),
        h('td', {}, h('button', { class: 'ghost', onclick: () => openTutor(`This Anki card keeps failing (${l.lapses} lapses): "${l.front}". Is the card badly written or is this a real concept gap? Suggest a better card if needed.`, { screen: 'anki' }) }, 'Diagnose'))))) : h('div', { class: 'empty' }, 'None')),
      h('div', { class: 'card c6' }, h('h2', {}, 'Slowest cards'), a.slow.length ? h('table', {}, a.slow.map(l => h('tr', {}, h('td', {}, l.front), h('td', { class: 'muted' }, `${(l.avg_ms / 1000).toFixed(1)}s`)))) : h('div', { class: 'empty' }, 'Needs 3+ reviews per card'),
        h('p', { class: 'muted', style: { fontSize: '12px' } }, 'Times over 60 s are capped as idle. Slow is not automatically bad.')),
      h('div', { class: 'card c6' }, h('h2', {}, 'Add a card'), h('div', { class: 'row' }, typeSel, deckSel), tagsIn, front, back, h('button', { class: 'primary', style: { marginTop: '8px' }, onclick: oneAtATime(async () => {
        const cloze = typeSel.value === 'cloze';
        const body = cloze ? { type: 'cloze', text: front.value, extra: back.value } : { type: 'basic', front: front.value, back: back.value };
        try { const r = await api('/anki/card', { method: 'POST', body: { ...body, deck: deckSel.value, tags: tagsIn.value } }); toast(r.added ? `Added to "${r.deck}"` : `Not added: ${r.reason}`); if (r.added) { front.value = ''; back.value = ''; } } catch (e) { fail(e); } }) }, 'Add to Anki'),
        h('p', { class: 'muted', style: { fontSize: '12px' } }, dk.live ? 'Duplicate-checked. Never overwrites existing notes.' : 'Duplicate-checked. Never overwrites existing notes. Deck list is from the last sync because Anki is not reachable right now.')),
      h('div', { class: 'card c12' }, h('h2', {}, 'Studying now (Anki add-on)'),
        !live.connected ? h('div', {}, h('p', { class: 'muted' }, 'The add-on has not reported anything yet. Download MCAT-Ascend-Anki-Addon.ankiaddon from the latest release on GitHub (same page as the app installer), double-click it, restart Anki, then paste this key into the add-on Config (Tools > Add-ons > MCAT Ascend > Config):'),
          h('div', { class: 'row' }, h('code', { style: { userSelect: 'all' } }, TOKEN), h('button', { class: 'ghost', onclick: () => navigator.clipboard?.writeText(TOKEN).then(() => toast('Key copied')) }, 'Copy key')))
        : h('div', {}, live.studying_now ? h('p', {}, h('b', { class: 'good' }, 'In a review session: '), live.studying_now.deck || 'unknown deck', live.studying_now.tags.length ? h('span', { class: 'muted' }, ' · ' + live.studying_now.tags.slice(0, 4).join(' ')) : null)
            : h('p', { class: 'muted' }, `Not reviewing right now. Last event ${new Date(live.last_event_at).toLocaleString()}.`),
          h('p', {}, `Last 24 h from the add-on: ${live.last_24h.answered} answered, ${live.last_24h.again} Again, ${live.last_24h.minutes} min.`),
          live.last_24h.decks.length ? h('table', {}, live.last_24h.decks.map(d => h('tr', {}, h('td', {}, d.deck || '—'), h('td', {}, d.n), h('td', { class: 'muted' }, `${d.again} again`)))) : null,
          ankiSnap(live))),
      h('div', { class: 'card c12' }, h('h2', {}, `Working on now (${prog.working_count})`),
        h('p', { class: 'muted', style: { fontSize: '12px' } }, 'Cards reviewed in the last 7 days or sitting in learning/relearning, as of the last sync.'),
        prog.working_on.length ? h('table', {}, h('tr', {}, ['Card', 'Chapter', 'Stage', 'Reviews 7d', 'Lapses', 'Last'].map(x => h('th', {}, x))),
          prog.working_on.slice(0, 30).map(w => h('tr', {}, h('td', {}, w.front), h('td', { class: 'muted', title: w.chapter || '' }, (w.chapter || '').split('::').pop()), h('td', {}, w.stage), h('td', {}, w.reviews_7d), h('td', { class: w.lapses >= 4 ? 'bad' : '' }, w.lapses), h('td', { class: 'muted' }, w.last_review ? fmtDate(w.last_review) : '—')))) : h('div', { class: 'empty' }, 'No reviews in the last 7 days yet.')),
      h('div', { class: 'card c12' }, h('h2', {}, `Chapters from tags (${prog.tag_chapter_count})`),
        h('p', { class: 'muted', style: { fontSize: '12px' } }, 'From hierarchical tags like AnKing or MileDown (A::B::Chapter). Most active first.'),
        chTable(prog.tag_chapters) || h('div', { class: 'empty' }, 'No hierarchical tags found on synced cards.')),
      h('div', { class: 'card c12' }, h('h2', {}, 'Decks'), chTable(prog.deck_chapters) || h('div', { class: 'empty' }, 'No synced cards yet.'))));
};

function ankiSnap(live) {
  const sn = live.snapshot;
  if (!sn) return h('p', { class: 'muted', style: { fontSize: '12px' } }, 'No deck snapshot yet. Reinstall the add-on from the latest release (version 0.2.0 or newer) to send deck counts.');
  const t = sn.totals || {}, td = sn.today || {};
  const decks = [...(sn.decks || [])].sort((a, b) => (b.review + b.learn + b.new) - (a.review + a.learn + a.new) || a.name.localeCompare(b.name));
  return h('div', { style: { marginTop: '12px' } },
    h('p', { class: live.snapshot_fresh ? 'muted' : 'warn', style: { fontSize: '12px' } }, `Deck snapshot from Anki ${new Date(sn.at).toLocaleString()}${live.snapshot_fresh ? '' : ' (old: Anki is probably closed)'}.`),
    live.snapshot_fresh && sn.current_deck ? h('p', {}, h('b', {}, 'Current deck: '), sn.current_deck.name) : null,
    h('p', {}, `Today in Anki: ${td.studied ?? 0} cards, ${Math.round((td.seconds ?? 0) / 60)} min, ${td.again ?? 0} Again.`),
    h('div', { class: 'grid' }, ...[['Due today', t.due_today], ['New', t.new], ['Learning', t.learning], ['Young', t.young], ['Mature', t.mature], ['Suspended', t.suspended]]
      .map(([l, v]) => h('div', { class: 'card c2', style: { gridColumn: 'span 2' } }, h('div', { class: 'muted' }, l), h('div', { class: 'stat' }, v ?? 0)))),
    decks.length ? h('table', {}, h('tr', {}, ['Deck', 'New', 'Learning', 'Due'].map(x => h('th', {}, x))),
      decks.map(d => h('tr', { class: d.new || d.learn || d.review ? '' : 'muted' }, h('td', {}, d.name), h('td', {}, d.new), h('td', {}, d.learn), h('td', {}, d.review)))) : h('div', { class: 'empty' }, 'No decks reported.'));
}

// ---------- Curriculum ----------
VIEWS.curriculum = async () => {
  const topics = await api('/curriculum');
  const q = h('input', { placeholder: 'Filter concepts…', 'aria-label': 'Filter', oninput: () => draw() });
  const wrap = h('div', {});
  const draw = () => { const f = q.value.toLowerCase(); wrap.replaceChildren(...topics.map(t => {
    const cs = t.concepts.filter(c => !f || c.name.toLowerCase().includes(f) || t.name.toLowerCase().includes(f)); if (!cs.length) return '';
    return h('div', { class: 'card', style: { marginBottom: '12px' } }, h('h2', {}, h('span', { class: 'tag' }, t.id), t.name, h('span', { class: 'tag' }, t.section)),
      h('table', {}, cs.map(c => h('tr', {}, h('td', {}, c.name), h('td', {}, c.n ? `${c.k}/${c.n}` : h('span', { class: 'faint' }, 'untested')),
        h('td', {}, c.retrievability != null ? `recall ${pct(c.retrievability)}` : ''),
        h('td', {}, h('span', { class: 'tag ' + ({ verified: 'good', drafted: 'warn' }[c.verification] || '') }, c.verification === 'outline-only' ? 'no note' : c.verification)),
        h('td', { style: { textAlign: 'right' } }, h('button', { class: 'ghost', onclick: () => openTutor(`Teach me ${c.name} (AAMC ${t.id}). Layer it from ELI5 to MCAT level and end with a retrieval question.`, { screen: 'curriculum', concept_name: c.name, concept_id: c.id }) }, 'Teach'))))));
  })); };
  draw();
  const total = topics.reduce((a, t) => a + t.concepts.length, 0), noted = topics.reduce((a, t) => a + t.concepts.filter(c => c.verification !== 'outline-only').length, 0);
  return page('Curriculum', 'curriculum', `${topics.length} AAMC content categories · ${total} concepts · ${noted} with vault notes`, q, h('div', { style: { height: '12px' } }), wrap);
};

// ---------- Exams ----------
let examEditing = null; // id of the exam loaded into the form, or null when logging a new one
VIEWS.exams = async () => {
  const t = await api('/exams');
  const old = t.exams.find(e => e.id === examEditing) || null;
  if (!old) examEditing = null;
  const v = id => document.getElementById(id).value;
  const FIELDS = [['e-date', 'Date', 'date', '', 'taken_on'], ['e-prov', 'Provider', 'text', 'AAMC', 'provider'], ['e-name', 'Exam name', 'text', 'FL 1', 'name'], ['e-total', 'Total (auto if sections given)', 'number', '', 'total'],
    ['e-cp', 'C/P', 'number', '', 'cp'], ['e-cars', 'CARS', 'number', '', 'cars'], ['e-bb', 'B/B', 'number', '', 'bb'], ['e-ps', 'P/S', 'number', '', 'ps'], ['e-notes', 'Notes', 'text', '', 'notes']];
  const initial = (id, key) => old ? old[key] ?? '' : id === 'e-prov' ? 'AAMC' : id === 'e-date' ? localToday() : null;
  const form = h('form', { class: 'form', id: 'exam-form', onsubmit: async e => { e.preventDefault();
    const btn = e.target.querySelector('[type=submit]'); btn.disabled = true;
    const sections = ['cp', 'cars', 'bb', 'ps'].map(k => v('e-' + k));
    // with all four sections the total is their sum, so a stale total is not sent along
    const body = { taken_on: v('e-date'), provider: v('e-prov'), name: v('e-name'), total: sections.every(Boolean) && old ? null : v('e-total') || null, cp: sections[0], cars: sections[1], bb: sections[2], ps: sections[3], notes: v('e-notes') };
    try {
      await api(old ? `/exams/${old.id}` : '/exams', { method: old ? 'PUT' : 'POST', body });
      toast(old ? 'Exam updated' : 'Exam logged'); examEditing = null; await go('exams');
    } catch (er) { btn.disabled = false; fail(er); } } },
    ...FIELDS.map(([id, l, type, ph, key]) => h('div', {}, h('label', { for: id }, l, id === 'e-total' ? eyeButton() : null), h('input', { id, type: type === 'number' && scoresHidden() ? 'password' : type, 'data-score-input': type === 'number' ? '' : null, inputmode: type === 'number' ? 'numeric' : null, autocomplete: type === 'number' ? 'off' : null, placeholder: ph, value: initial(id, key), min: type === 'number' ? (id === 'e-total' ? 472 : 118) : null, max: type === 'number' ? (id === 'e-total' ? 528 : 132) : id === 'e-date' ? localToday() : null }))),
    h('div', { class: 'row', style: { alignSelf: 'end', gap: '8px' } }, h('button', { class: 'primary', type: 'submit' }, old ? 'Save changes' : 'Log exam'),
      old ? h('button', { class: 'ghost', type: 'button', onclick: () => { examEditing = null; go('exams'); } }, 'Cancel') : null));
  const actions = e => h('div', { class: 'row', style: { gap: '6px' } },
    h('button', { class: 'ghost', 'data-testid': 'exam-edit', 'aria-label': `Edit exam ${e.taken_on} ${e.provider}`, onclick: async () => { examEditing = e.id; await go('exams'); document.getElementById('e-date')?.focus(); } }, 'Edit'),
    h('button', { class: 'ghost bad', 'data-testid': 'exam-delete', 'aria-label': `Delete exam ${e.taken_on} ${e.provider}`, onclick: oneAtATime(async () => {
      if (!confirm(`Delete the ${e.provider} exam from ${fmtDate(e.taken_on)}? This cannot be undone.`)) return;
      try { await api(`/exams/${e.id}`, { method: 'DELETE' }); if (examEditing === e.id) examEditing = null; toast('Exam deleted'); await go('exams'); } catch (er) { fail(er); }
    }) }, 'Delete'));
  return page('Full-Length Exams', 'exams', null, h('div', { class: 'grid' },
    h('div', { class: 'card c12' }, h('h2', {}, 'Trajectory', info('readiness'), eyeButton()), scoreChart(t.exams.filter(e => e.total).map((e, i) => ({ x: e.taken_on, y: e.total, y2: t.rolling[i]?.avg3 })), { min: 472, max: 528, label: fmtDate })),
    h('div', { class: 'card c12' }, h('h2', {}, old ? 'Edit exam' : 'Log an exam'), form),
    h('div', { class: 'card c12', style: { overflowX: 'auto' } }, t.exams.length ? h('table', { 'data-testid': 'exam-table' }, h('tr', {}, ['Date', 'Provider', 'Name', 'Total', 'C/P', 'CARS', 'B/B', 'P/S', 'Notes', ''].map(x => h('th', {}, x))),
      [...t.exams].reverse().map(e => h('tr', {}, [fmtDate(e.taken_on), e.provider, e.name, ...[e.total, e.cp, e.cars, e.bb, e.ps].map(scoreSpan), e.notes].map(x => h('td', {}, x ?? '—')), h('td', {}, actions(e))))) : h('div', { class: 'empty' }, 'No exams yet.'))));
};

// ---------- Analytics ----------
VIEWS.analytics = async () => {
  const [d, cur, mth] = await Promise.all([api('/dashboard'), api('/curriculum'), api('/methods')]);
  const tested = cur.flatMap(t => t.concepts).filter(c => c.n);
  return page('Analytics', 'analytics', null, h('div', { class: 'grid' },
    h('div', { class: 'card c12', id: 'methods-card' }, h('h2', {}, 'What works for you', info('methods')),
      mth.ready ? h('div', {}, h('div', { 'data-methods': 'verdict', style: { marginBottom: '8px' } }, mth.verdict)) : h('div', { class: 'empty', 'data-methods': 'not-enough' }, `${mth.message} Each method needs ${mth.min_concepts} concepts with attempts logged at least ${mth.delay_days} days after the tutor taught them, and a comparison needs two methods.`),
      h('table', {}, h('tr', {}, ['Method', 'Times used', 'Concepts taught', 'Concepts with a delayed check', 'Delayed accuracy'].map(x => h('th', {}, x))),
        mth.methods.map(m => h('tr', {}, h('td', {}, m.label), h('td', {}, m.times_used), h('td', {}, m.concepts_taught), h('td', {}, `${m.concepts_measured} of ${m.need} needed`), h('td', {}, m.enough ? pct(m.delayed_accuracy) : 'not enough data yet')))),
      h('div', { class: 'muted', style: { fontSize: '12px', marginTop: '6px' } }, mth.explain)),
    h('div', { class: 'card c6' }, h('h2', {}, 'Confidence calibration', info('calibration')), d.calibration.length ? h('table', {}, h('tr', {}, h('th', {}, 'Confidence'), h('th', {}, 'Attempts'), h('th', {}, 'Accuracy')),
      d.calibration.map(c => h('tr', {}, h('td', {}, ['', 'guess', 'unsure', 'fairly sure', 'certain'][c.confidence]), h('td', {}, c.n), h('td', {}, pct(c.accuracy)))))
      : h('div', { class: 'empty' }, 'Log attempts with confidence.')),
    h('div', { class: 'card c6' }, h('h2', {}, 'Timing by section'), d.sections.length ? h('table', {}, d.sections.map(s => h('tr', {}, h('td', {}, s.section), h('td', {}, s.avg_sec ? `${Math.round(s.avg_sec)} s avg` : '—'), h('td', {}, `n=${s.n}`)))) : h('div', { class: 'empty' }, 'No data')),
    h('div', { class: 'card c12' }, h('h2', {}, 'Concept mastery estimates'), tested.length ? h('table', {}, h('tr', {}, ['Concept', 'Record', 'Smoothed acc.', 'Recall est.', 'Confident misses', 'Next review'].map(x => h('th', {}, x))),
      tested.sort((a, b) => (a.mastery ?? 1) - (b.mastery ?? 1)).map(c => h('tr', {}, h('td', {}, c.name), h('td', {}, `${c.k}/${c.n}`), h('td', {}, pct(c.accuracy_smoothed)), h('td', {}, pct(c.retrievability)), h('td', { class: c.overconfident ? 'bad' : '' }, c.overconfident), h('td', {}, fmtDate(c.due)))))
      : h('div', { class: 'empty' }, 'Assign concepts when logging attempts to see estimates.'))));
};

// ---------- Obsidian ----------
VIEWS.obsidian = async () => {
  const cov = await api('/vault/coverage');
  const res = h('div', {});
  const q = h('input', { placeholder: 'Search your vault…', 'aria-label': 'Search vault', oninput: async () => {
    if (q.value.length < 2) return res.replaceChildren();
    const t0 = performance.now(); const hits = await api('/vault/search?q=' + encodeURIComponent(q.value)); const ms = performance.now() - t0;
    res.replaceChildren(h('div', { class: 'muted', style: { fontSize: '12px', margin: '6px 0' } }, `${hits.length} results · ${Math.round(ms)} ms`), ...hits.map(x => h('div', { class: 'task', style: { gridTemplateColumns: '1fr auto' } },
      h('div', {}, h('a', { href: '#obsidian', onclick: e => { e.preventDefault(); showNote(x.path); } }, x.title), h('div', { class: 'why' }, x.snippet)), h('span', { class: 'tag' }, x.verification)))); } });
  return page('Obsidian', 'obsidian', `Vault: ${cov.vault} · ${cov.notes} indexed notes`,
    h('div', { class: 'row', style: { marginBottom: '14px' } }, h('div', { class: 'grow' }, q), h('button', { onclick: async () => { const r = await api('/vault/reindex', { method: 'POST' }); toast(`${r.indexed} notes, ${r.changed} changed`); go('obsidian'); } }, 'Re-index')),
    res, vaultPathCard(cov.vault), await syncCard(), h('div', { class: 'card', style: { marginTop: '14px' } }, h('h2', {}, 'Knowledge coverage'),
      h('table', {}, h('tr', {}, ['Category', '', 'Concepts', 'Drafted', 'Verified'].map(x => h('th', {}, x))), cov.topics.map(t => h('tr', {}, h('td', {}, t.topic), h('td', {}, t.name), h('td', {}, t.concepts), h('td', { class: t.drafted ? 'warn' : 'faint' }, t.drafted), h('td', { class: t.verified ? 'good' : 'faint' }, t.verified))))));
};

// Which free cloud folder (if any) the vault lives in. Sync between computers only works if the vault is inside one.
function cloudOf(p) {
  const x = String(p || '').replace(/\\/g, '/').toLowerCase();
  if (/google ?drive|googledrive|\/my drive\//.test(x)) return { name: 'Google Drive', tip: 'On the Mac, right-click the vault folder in Finder → "Available offline" so files are always on disk.' };
  if (/onedrive/.test(x)) return { name: 'OneDrive', tip: 'On both computers, right-click the vault folder → "Always keep on this device".' };
  if (/icloud|mobile documents|com~apple~clouddocs/.test(x)) return { name: 'iCloud Drive', tip: 'Turn off "Optimize Mac Storage" or keep the vault folder downloaded.' };
  if (/dropbox/.test(x)) return { name: 'Dropbox', tip: 'Mark the vault folder "Available offline".' };
  if (/sync/.test(x)) return { name: 'a sync folder', tip: '' };
  return null;
}

async function syncCard() {
  const st = await api('/sync');
  const cloud = cloudOf(st.folder);
  const name = h('input', { value: st.device.name, 'aria-label': 'This device name', style: { maxWidth: '220px' } });
  const ago = t => { if (!t) return 'never'; const m = Math.round((Date.now() - new Date(t)) / 60000); return m < 1 ? 'just now' : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : fmtDate(t); };
  return h('div', { class: 'card', style: { marginTop: '14px' } }, h('h2', {}, 'Sync across devices', info('sync')),
    h('p', { class: 'muted', style: { marginTop: 0 } }, 'Your study data is saved into your vault (folder "MCAT Ascend Sync"). To use it on another computer, keep the vault inside a free cloud folder such as Google Drive or OneDrive, install that app on both computers, and link the same folder here on each. Obsidian Sync is not needed.'),
    cloud ? h('p', { class: 'good', style: { margin: '0 0 8px' } }, `✓ Your vault is inside ${cloud.name}. ${cloud.tip}`)
      : h('p', { class: 'warn', style: { margin: '0 0 8px' } }, '⚠ Your vault does not look like it is inside a cloud folder, so other computers will not see your progress. Move the vault folder into Google Drive or OneDrive, then link the new location below.'),
    h('div', { class: 'row' }, h('span', { class: 'muted' }, 'This device'), name,
      h('button', { onclick: async () => { try { await api('/sync', { method: 'PUT', body: { device_name: name.value } }); toast('Renamed'); } catch (e) { fail(e); } } }, 'Rename'),
      h('button', { class: 'primary', onclick: async () => { try { const r = await api('/sync/now', { method: 'POST' }); const n = r.imported.reduce((a, x) => a + (x.added || 0) + (x.updated || 0), 0);
        toast(`Synced. ${n} change${n === 1 ? '' : 's'} from ${r.imported.length} other device${r.imported.length === 1 ? '' : 's'}.`); go('obsidian'); } catch (e) { fail(e); } } }, 'Sync now'),
      h('label', { class: 'row', style: { gap: '6px', margin: 0 } }, h('input', { type: 'checkbox', checked: st.enabled, style: { width: 'auto' }, onchange: async e => { await api('/sync', { method: 'PUT', body: { enabled: e.target.checked } }); toast(e.target.checked ? 'Auto-sync on' : 'Auto-sync off'); } }), 'Auto-sync')),
    h('div', { class: 'muted', style: { fontSize: '12px', marginTop: '8px' } }, `Last saved to vault: ${ago(st.last_export)}`),
    st.warning ? h('div', { class: 'bad', style: { fontSize: '12px' } }, st.warning) : null,
    st.last_error ? h('div', { class: 'bad', style: { fontSize: '12px' } }, 'Last error: ' + st.last_error) : null,
    h('h3', {}, 'Other devices'), st.others.length ? h('table', {}, st.others.map(o => h('tr', {}, h('td', {}, o.name, o.old_id ? h('div', { class: 'muted', 'data-testid': 'sync-old-id', style: { fontSize: '11px' } },
      `File under this device's earlier id (${o.device}.md), not updated since the id changed`) : null), h('td', { class: 'muted' }, `their last save ${ago(o.exported_at)}`), h('td', { class: 'muted' }, `merged ${ago(o.last_import)}`))))
      : h('div', { class: 'muted' }, 'None seen yet. Install MCAT Ascend on another device and link it to this same vault.'));
}

function vaultPathCard(current) {
  const inp = h('input', { value: current, 'aria-label': 'Vault folder path', placeholder: 'D:\\Obsidian\\MyVault' });
  const starter = h('input', { type: 'checkbox', checked: true, style: { width: 'auto' } });
  return h('div', { class: 'card', style: { marginTop: '14px' } }, h('h2', {}, 'Vault location'),
    h('p', { class: 'muted', style: { marginTop: 0 } }, 'Paste the full path of your Obsidian vault folder. Starter notes and templates are added only where no file with that name exists.'),
    h('div', { class: 'row' }, h('div', { class: 'grow' }, inp),
      // Only the desktop app (Tauri shell) injects this bridge, and only for the engine's own address; in a browser the box above is the way.
      typeof window.__TAURI_INTERNALS__?.invoke === 'function' ? h('button', { id: 'pick-folder', onclick: async () => {
        try { const p = await window.__TAURI_INTERNALS__.invoke('pick_folder'); if (p) { inp.value = p; toast('Folder chosen. Press Link vault to use it.'); } } catch (e) { fail(e); } } }, 'Choose folder…') : null,
      h('button', { class: 'primary', onclick: async () => {
      try { const r = await api('/vault/path', { method: 'PUT', body: { path: inp.value, add_starter_notes: starter.checked } });
        toast(`Linked. ${r.indexed} notes indexed, ${r.starter_notes_added} starter files added.`); go('obsidian'); } catch (e) { fail(e); } } }, 'Link vault')),
    h('label', { class: 'row', style: { gap: '6px' } }, starter, 'Add starter notes and templates'));
}

// ---------- Practice exams (verified generated questions only) ----------
const fmtClock = sec => { sec = Math.max(0, Math.round(sec)); const hh = Math.floor(sec / 3600), m = Math.floor(sec % 3600 / 60), s = sec % 60; return hh ? `${hh}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`; };
let examTimer = null, examFlush = null;
// A reload or closed tab must not give time back.
addEventListener('pagehide', () => examFlush?.());
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') examFlush?.(); });
const CONF_LABELS = ['', 'guess', 'unsure', 'fairly sure', 'certain'];
VIEWS.practice = async () => {
  clearInterval(examTimer);
  const [av, sets] = await Promise.all([api('/exam-sets/availability'), api('/exam-sets')]);
  const pastList = h('div', { class: 'card', style: { marginTop: '16px' } }, h('h2', {}, 'Your sets'),
    sets.length ? h('table', {}, h('tr', {}, ['Set', 'Status', 'Score', 'Time', ''].map(x => h('th', {}, x, x === 'Score' ? eyeButton() : null))), sets.map(s => h('tr', {},
      h('td', {}, s.title, h('div', { class: 'muted', style: { fontSize: '11px' } }, fmtDate(s.created_at))),
      h('td', {}, h('span', { class: 'tag ' + (s.status === 'finished' ? 'good' : 'warn') }, s.status === 'finished' ? 'finished' : 'in progress')),
      h('td', {}, s.status === 'finished' ? scoreSpan(`${s.score_correct}/${s.question_total} (${pct(s.score_correct / s.question_total)})`) : '—'),
      h('td', {}, s.status === 'finished' ? fmtClock(s.elapsed_sec || 0) + (s.timed ? ` of ${fmtClock(s.time_limit_sec)}` : ' untimed') : s.timed ? `${fmtClock(s.time_limit_sec)} limit` : 'untimed'),
      h('td', { class: 'row', style: { justifyContent: 'flex-end' } },
        h('button', { class: s.status === 'finished' ? '' : 'primary', onclick: async () => { try { const full = await api('/exam-sets/' + s.id); full.status === 'finished' ? examReview(full) : examRun(full); } catch (e) { fail(e); } } }, s.status === 'finished' ? 'Review' : 'Resume'),
        s.status === 'finished' ? null : h('button', { class: 'ghost', onclick: async () => { if (!confirm('Discard this unfinished set? Nothing from it has been recorded.')) return; try { await api('/exam-sets/' + s.id, { method: 'DELETE' }); go('practice'); } catch (e) { fail(e); } } }, 'Discard')))))
      : h('div', { class: 'empty' }, 'No sets yet.'));
  if (av.empty) return page('Practice Exams', 'practice', 'Timed or untimed sets built from your verified original questions.',
    h('div', { class: 'card', id: 'px-empty' }, h('h2', {}, 'No verified questions yet'), h('p', {}, av.help),
      h('div', { class: 'row' }, h('a', { class: 'btn primary', href: '#questions' }, 'Open Question Lab'), h('a', { class: 'btn', href: '#settings' }, 'Check Claude login'))), pastList);
  const sec = h('select', { id: 'px-section', 'aria-label': 'Section' }, h('option', { value: '' }, 'All sections'),
    Object.keys(av.by_section).map(s => h('option', { value: s }, `${SECTION_NAMES[s] || s} (${av.by_section[s]})`)));
  const picked = new Set();
  const chipBox = h('div', { class: 'chips' });
  const count = h('input', { id: 'px-count', type: 'number', min: 1, max: 100, value: Math.min(10, av.total), 'aria-label': 'Number of questions' });
  const timed = h('select', { id: 'px-timed', 'aria-label': 'Timing' }, h('option', { value: '1' }, 'Timed (MCAT pace)'), h('option', { value: '0' }, 'Untimed'));
  const info2 = h('p', { class: 'muted', id: 'px-info', style: { fontSize: '12.5px' } });
  const pool = () => av.concepts.filter(c => (!sec.value || c.section === sec.value) && (!picked.size || picked.has(c.concept_id)));
  const refresh = () => {
    for (const id of [...picked]) if (!av.concepts.find(c => c.concept_id === id && (!sec.value || c.section === sec.value))) picked.delete(id);
    chipBox.replaceChildren(...av.concepts.filter(c => !sec.value || c.section === sec.value).map(c => chip(picked.has(c.concept_id), { 'data-id': c.concept_id,
      onclick: () => { picked.has(c.concept_id) ? picked.delete(c.concept_id) : picked.add(c.concept_id); refresh(); chipBox.querySelector(`[data-id="${c.concept_id}"]`)?.focus(); } }, `${c.name} (${c.n})`)));
    const have = pool().reduce((a, c) => a + c.n, 0), n = Math.min(Math.max(1, +count.value || 1), have);
    const perQ = sec.value === 'CARS' ? av.pace.cars_sec_per_q : av.pace.science_sec_per_q;
    info2.textContent = `${have} verified question${have === 1 ? '' : 's'} match.${+count.value > have ? ` Your set will have ${have}.` : ''} ${timed.value === '1' ? `Time limit about ${fmtClock(n * perQ)} (${sec.value === 'CARS' ? '90 min per 53' : '95 min per 59'} questions, scaled).` : 'No clock; time per question is still recorded.'}`;
  };
  sec.onchange = refresh; count.oninput = refresh; timed.onchange = refresh; refresh();
  const start = h('button', { class: 'primary', id: 'px-start', onclick: async e => {
    e.target.disabled = true;
    try { examRun(await api('/exam-sets', { method: 'POST', body: { section: sec.value || undefined, concept_ids: [...picked], count: +count.value, timed: timed.value === '1' } })); }
    catch (er) { fail(er); e.target.disabled = false; } } }, 'Start set');
  return page('Practice Exams', 'practice', 'Timed or untimed sets from your verified original questions. Answers and explanations stay hidden until you finish.',
    h('div', { class: 'card' }, h('h2', {}, 'Build a set'),
      h('div', { class: 'form' }, h('div', {}, h('label', { for: 'px-section' }, 'Section'), sec), h('div', {}, h('label', { for: 'px-count' }, 'Questions'), count), h('div', {}, h('label', { for: 'px-timed' }, 'Timing'), timed)),
      h('label', {}, 'Concepts (optional, none selected = all)'), chipBox, info2, h('div', { class: 'row', style: { marginTop: '8px' } }, start)), pastList);
};

function examRun(set) {
  clearInterval(examTimer);
  const items = set.items; let cur = items[set.current_idx] ? set.current_idx : Math.max(0, items.findIndex(i => i.choice == null)), viewed = null;
  const main = $('#main');
  const elapsed = () => items.reduce((a, i) => a + i.seconds, 0);
  const remaining = () => set.timed ? set.time_limit_sec - elapsed() : null;
  const timerEl = h('span', { class: 'ex-timer', id: 'ex-timer', role: 'timer', 'aria-label': 'Time' });
  const paintTimer = () => { const r = remaining(); timerEl.textContent = set.timed ? fmtClock(r) : fmtClock(elapsed()); timerEl.classList.toggle('low', set.timed && r <= Math.min(300, set.time_limit_sec * 0.1)); };
  const put = (i, patch = {}, opts = {}) => api(`/exam-sets/${set.id}/items/${i.idx}`, { ...opts, method: 'PUT', body: { ...patch, seconds: i.seconds } });
  const save = (i, patch) => put(i, patch).then(async r => {
    if (!r?.time_up || done) return; // the engine scored the set because the limit had passed
    done = true; clearInterval(examTimer); toast(r.error);
    const full = await api('/exam-sets/' + set.id);
    if (document.body.contains(timerEl)) examReview(full);
  }).catch(fail);
  const body = h('div', {});
  let last = Date.now(), done = false;
  const tick = () => {
    if (done) return;
    if (!document.body.contains(timerEl)) { clearInterval(examTimer); save(items[cur]); return; } // navigated away: keep what was spent
    const d = Math.floor((Date.now() - last) / 1000); if (d < 1) return; last += d * 1000;
    items[cur].seconds += set.timed ? Math.min(d, Math.max(0, remaining())) : d; paintTimer();
    if (items[cur].seconds % 15 < d) save(items[cur]);
    if (set.timed && remaining() <= 0) { toast('Time is up. Scoring your set.'); finish(); }
  };
  examTimer = setInterval(tick, 500);
  examFlush = () => {
    if (done || !document.body.contains(timerEl)) return;
    tick();
    if (!done) put(items[cur], {}, { keepalive: true }).catch(() => {});
  };
  async function finish() {
    if (done) return; done = true; clearInterval(examTimer);
    try {
      await put(items[cur]).catch(() => {});
      examReview(await api(`/exam-sets/${set.id}/finish`, { method: 'POST', body: { elapsed_sec: elapsed() } }), { justFinished: true });
    } catch (e) {
      const full = await api('/exam-sets/' + set.id).catch(() => null);
      if (full?.status === 'finished') return examReview(full, { justFinished: true });
      done = false; examTimer = setInterval(tick, 500); fail(e);
    }
  }
  function confirmFinish() {
    const un = items.filter(i => i.choice == null).length, fl = items.filter(i => i.flagged).length, nc = items.filter(i => i.choice != null && !i.confidence).length;
    modal('Finish this set?', h('p', {}, `${items.length - un} of ${items.length} answered.`), un ? h('p', { class: 'warn' }, `${un} unanswered will count as wrong (they are not logged as attempts).`) : null,
      fl ? h('p', {}, `${fl} flagged for review.`) : null, nc ? h('p', { class: 'warn' }, `${nc} answered without a confidence rating, so they will not feed calibration.`) : null,
      h('div', { class: 'row' }, h('button', { class: 'primary', id: 'ex-confirm', onclick: () => { $('#modal').hidden = true; finish(); } }, 'Finish and score')));
  }
  function passagePane(it) {
    const el = h('div', { class: 'ex-passage', id: 'ex-passage', 'aria-label': 'Passage. Select text to highlight it; click a highlight to remove it.' });
    const paint = () => {
      const text = it.passage, rs = it.highlights, out = []; let p = 0;
      for (const [a, b] of rs) { if (a > p) out.push(text.slice(p, a)); out.push(h('mark', { onclick: ev => { ev.stopPropagation(); it.highlights = it.highlights.filter(r => r[0] !== a); save(it, { highlights: it.highlights }); paint(); } }, text.slice(a, b))); p = b; }
      out.push(text.slice(p)); el.replaceChildren(...out);
    };
    el.addEventListener('mouseup', () => {
      const sel = getSelection(); if (!sel.rangeCount || sel.isCollapsed) return;
      const r = sel.getRangeAt(0); if (!el.contains(r.startContainer) || !el.contains(r.endContainer)) return;
      const pre = document.createRange(); pre.selectNodeContents(el); pre.setEnd(r.startContainer, r.startOffset);
      const a = pre.toString().length, b = a + r.toString().length; sel.removeAllRanges();
      const all = [...it.highlights, [a, b]].sort((x, y) => x[0] - y[0]), merged = [];
      for (const x of all) { const l = merged.at(-1); if (l && x[0] <= l[1]) l[1] = Math.max(l[1], x[1]); else merged.push([...x]); }
      it.highlights = merged; save(it, { highlights: merged }); paint();
    });
    paint(); return el;
  }
  function draw() {
    const it = items[cur];
    if (cur !== viewed) { viewed = cur; save(it, { viewing: true }); }
    const choices = Object.entries(it.choices).map(([k, t]) => {
      const struck = it.struck.includes(k);
      return h('div', { class: 'ex-choice' + (it.choice === k ? ' sel' : '') + (struck ? ' struck' : ''), 'data-k': k },
        h('button', { class: 'ex-pick', 'aria-pressed': it.choice === k ? 'true' : 'false', onclick: () => { it.choice = it.choice === k ? null : k; if (it.choice) it.struck = it.struck.filter(x => x !== k); save(it, { choice: it.choice, struck: it.struck }); draw(); } }, `${k}. ${t}`),
        h('button', { class: 'ex-strike', title: struck ? 'Restore this choice' : 'Cross out this choice', 'aria-label': `${struck ? 'Restore' : 'Cross out'} choice ${k}`, onclick: () => {
          it.struck = struck ? it.struck.filter(x => x !== k) : [...it.struck, k]; if (!struck && it.choice === k) it.choice = null; save(it, { struck: it.struck, choice: it.choice }); draw(); } }, struck ? '↺' : '✕'));
    });
    const nav = h('div', { class: 'ex-nav', role: 'group', 'aria-label': 'Question navigator' }, items.map((x, i) => h('button', { class: 'ex-n' + (i === cur ? ' cur' : '') + (x.choice != null ? ' ans' : '') + (x.flagged ? ' flag' : ''),
      'aria-label': `Question ${i + 1}${x.choice != null ? ', answered' : ', unanswered'}${x.flagged ? ', flagged' : ''}`, onclick: () => { save(items[cur]); cur = i; draw(); } }, i + 1)));
    const qpane = h('div', { class: 'ex-q' },
      h('div', { class: 'row between' }, h('b', {}, `Question ${cur + 1} of ${items.length}`),
        h('button', { class: 'ex-flag' + (it.flagged ? ' on' : ''), 'aria-pressed': it.flagged ? 'true' : 'false', onclick: () => { it.flagged = !it.flagged; save(it, { flagged: it.flagged }); draw(); } }, it.flagged ? '⚑ Flagged' : '⚐ Flag for review')),
      h('p', { class: 'ex-stem' }, it.stem), choices,
      h('div', { class: 'row', style: { marginTop: '10px' } }, h('span', { class: 'muted' }, 'Confidence'),
        [1, 2, 3, 4].map(n => h('button', { class: 'ex-conf' + (it.confidence === n ? ' on' : ''), 'aria-pressed': it.confidence === n ? 'true' : 'false', title: CONF_LABELS[n], onclick: () => { it.confidence = it.confidence === n ? null : n; save(it, { confidence: it.confidence }); draw(); } }, `${n} ${CONF_LABELS[n]}`))),
      h('div', { class: 'row between', style: { marginTop: '14px' } },
        h('button', { disabled: cur === 0, onclick: () => { save(items[cur]); cur--; draw(); } }, '← Previous'),
        cur < items.length - 1 ? h('button', { class: 'primary', onclick: () => { save(items[cur]); cur++; draw(); } }, 'Next →') : h('button', { class: 'primary', onclick: confirmFinish }, 'Review and finish')));
    body.replaceChildren(h('div', { class: 'ex-split' + (it.passage ? '' : ' nopass') },
      it.passage ? h('div', { class: 'card ex-left' }, h('div', { class: 'muted', style: { fontSize: '12px', marginBottom: '6px' } }, 'Passage · select text to highlight, click a highlight to remove it'), passagePane(it)) : null,
      h('div', { class: 'card ex-right' }, qpane)), h('div', { class: 'card', style: { marginTop: '12px' } }, nav));
    paintTimer();
  }
  main.replaceChildren(h('div', { class: 'ex-bar' }, h('div', {}, h('b', {}, set.title), h('div', { class: 'muted', style: { fontSize: '12px' } }, set.timed ? 'Timed set. The clock counts only while this screen is open.' : 'Untimed set')),
    h('div', { class: 'row' }, timerEl, h('button', { id: 'ex-finish', onclick: confirmFinish }, 'Finish'))), body);
  draw();
  if (set.timed && remaining() <= 0) { toast('Time is up. Scoring your set.'); finish(); }
}

function examReview(set, { justFinished = false } = {}) {
  clearInterval(examTimer);
  const s = set.summary, main = $('#main');
  const missesLogged = set.items.filter(i => i.missed_id && !(i.correct && i.confidence > 1 && !i.guessed)).length;
  const card = (it) => {
    const st = it.choice == null ? ['warn', 'unanswered'] : it.correct ? ['good', 'correct'] : ['bad', 'wrong'];
    const det = h('details', { open: !it.correct },
      h('summary', {}, h('span', { class: 'tag ' + st[0] }, st[1]), ' ', `Q${it.idx + 1} · ${it.concept_name}`, ' ', h('span', { class: 'muted' }, `${it.seconds}s${it.confidence ? ` · confidence ${it.confidence} (${CONF_LABELS[it.confidence]})` : ''}${it.flagged ? ' · flagged' : ''}`)),
      it.passage ? h('p', { class: 'note-body' }, it.passage) : null, h('p', { style: { fontWeight: 560 } }, it.stem),
      Object.entries(it.choices).map(([k, t]) => h('div', { class: 'choice' + (k === it.correct_answer ? ' correct' : k === it.choice ? ' wrong' : ''), style: { cursor: 'default' } }, `${k}. ${t}`, k === it.choice ? '  (your answer)' : '', k === it.correct_answer ? '  (key)' : '')),
      h('p', {}, h('b', {}, 'Why: '), it.explanation), Object.entries(it.distractor_notes).map(([k, n]) => h('div', { class: 'why' }, `${k}: ${n}`)),
      h('div', { class: 'row', style: { marginTop: '8px' } }, h('button', { onclick: () => openTutor(it.correct ? `Teach me what makes ${it.concept_name} questions like this tricky.` : 'Why was I wrong on this question?',
        { screen: 'practice', concept_name: it.concept_name, mode: 'exam', attempted: it.choice != null, confidence: it.confidence ?? undefined,
          question: `${it.passage ? 'Passage: ' + it.passage + '\n' : ''}Question: ${it.stem}\n${Object.entries(it.choices).map(([k, t]) => `${k}. ${t}`).join('\n')}\nStudent answered: ${it.choice || 'nothing'}. Key: ${it.correct_answer}.` }) }, it.correct ? 'Teach me this' : 'Why was I wrong?'),
        it.missed_id ? h('a', { href: '#missed' }, 'In Missed Questions') : null));
    return h('div', { class: 'card', style: { marginBottom: '10px' } }, det);
  };
  main.replaceChildren(page('Set results', null, set.title,
    h('div', { class: 'grid' },
      h('div', { class: 'card c4' }, h('div', { class: 'row', style: { gap: '4px' } }, h('div', { class: 'stat', id: 'rv-score' }, scoreSpan(`${s.correct}/${s.total}`)), eyeButton()), h('div', { class: 'muted' }, scoreSpan(pct(s.score)), ` correct${s.unanswered ? ` · ${s.unanswered} unanswered counted wrong` : ''}`)),
      h('div', { class: 'card c4' }, h('div', { class: 'stat' }, fmtClock(set.elapsed_sec || s.total_seconds)), h('div', { class: 'muted' }, set.timed ? `of ${fmtClock(set.time_limit_sec)} allowed` : 'untimed', s.avg_seconds ? ` · ${s.avg_seconds}s per answered question (pace ${Math.round(s.expected_seconds / s.total)}s)` : '')),
      h('div', { class: 'card c4' }, h('div', { class: 'stat' }, s.flagged), h('div', { class: 'muted' }, 'flagged for review'),
        missesLogged ? h('div', { style: { marginTop: '6px' } }, h('a', { href: '#missed' }, `${missesLogged} question${missesLogged > 1 ? 's' : ''} sent to Missed Questions`)) : h('div', { class: 'muted' }, 'Nothing sent to Missed Questions'))),
    h('div', { class: 'row', style: { margin: '12px 0' } }, h('button', { class: 'primary', onclick: () => go('practice') }, 'Back to practice exams'),
      s.flagged ? h('span', { class: 'muted' }, 'Flagged questions are marked below.') : null),
    set.items.map(card)));
  if (justFinished) toast('Set scored. Misses were sent to Missed Questions.');
}

// ---------- Weekly / monthly report ----------
let reportPeriod = 'week';
const dTag = (d, { unit = 'pts', scale = 100, goodUp = true } = {}) => d == null ? h('span', { class: 'muted' }, 'no comparison')
  : h('span', { class: Math.abs(d * scale) < 0.5 ? 'muted' : (d > 0) === goodUp ? 'good' : 'bad' }, `${d > 0 ? '+' : ''}${(d * scale).toFixed(unit === 'pts' ? 1 : 0)} ${unit}`);
const nTag = (p, unit) => h('span', { class: 'muted' }, `${p} ${unit} before`);
VIEWS.reports = async () => {
  const r = await api('/report?period=' + reportPeriod);
  const q = r.questions, rng = (a, b) => `${fmtDate(a)} – ${fmtDate(b)}`;
  const note = t => t ? h('p', { class: 'muted', style: { fontSize: '12.5px' } }, t) : null;
  const toggle = h('div', { class: 'chips' }, [['week', 'Last 7 days'], ['month', 'Last 30 days']].map(([k, l]) => chip(reportPeriod === k, { 'data-p': k, onclick: () => { reportPeriod = k; go('reports'); } }, l)));
  const stat = (big, label, sub) => h('div', { class: 'card c3' }, h('div', { class: 'stat' }, big), h('div', { class: 'muted' }, label), sub ? h('div', { style: { fontSize: '12.5px', marginTop: '4px' } }, sub) : null);
  const weeks = q.weekly.filter(w => w.n > 0);
  const concList = (title, rows, empty) => h('div', { class: 'card c4' }, h('h2', {}, title), rows.length ? rows.map(c => h('div', { style: { margin: '8px 0' } },
    h('div', { class: 'row between' }, h('span', {}, c.name), dTag(c.delta)),
    h('div', { class: 'muted', style: { fontSize: '12px' } }, `${c.recent.k}/${c.recent.n} now vs ${c.earlier.k}/${c.earlier.n} before${c.recall != null ? ` · recall est. ${pct(c.recall)}` : ''}${c.stuck_low ? ' · flat and below 60%' : ''}${c.due_now ? ' · review due' : ''}`))) : h('div', { class: 'empty' }, empty));
  return page('Report', 'reports', `${r.period === 'week' ? 'Weekly' : 'Monthly'} report: ${rng(r.start, r.end)}, compared with ${rng(r.prev_start, r.prev_end)}. Computed from your stored records only.`,
    h('div', { style: { marginBottom: '14px' } }, toggle),
    r.summary_note ? h('div', { class: 'card', id: 'rep-nodata', style: { marginBottom: '14px' } }, h('b', {}, 'Not enough data yet. '), r.summary_note) : null,
    h('div', { class: 'grid' },
      stat(q.n ? pct(q.accuracy) : '—', `accuracy · ${q.n} question${q.n === 1 ? '' : 's'}`, q.n ? [dTag(q.delta), ' ', nTag(q.prev.n, 'questions')] : null),
      stat(r.time.any ? `${r.time.focus_minutes} min` : '—', 'focus time', r.time.any ? dTag(r.time.focus_minutes - r.time.prev_focus_minutes, { unit: 'min', scale: 1 }) : null),
      stat(r.plan.pct != null ? pct(r.plan.pct) : '—', `plan complete · ${r.plan.done}/${r.plan.total}`, r.plan.prev.total ? [dTag(r.plan.pct != null && r.plan.prev.pct != null ? r.plan.pct - r.plan.prev.pct : null)] : null),
      stat(r.anki.retention != null ? pct(r.anki.retention) : '—', `Anki retention · ${r.anki.n} reviews`, r.anki.retention != null ? dTag(r.anki.delta) : null)),
    h('div', { class: 'grid', style: { marginTop: '16px' } },
      h('div', { class: 'card c7' }, h('h2', {}, 'Questions by section'), note(q.note),
        q.by_section.length ? h('table', {}, h('tr', {}, ['Section', 'Done', 'Accuracy', 'vs before', 'Avg time'].map(x => h('th', {}, x))),
          q.by_section.map(s => h('tr', {}, h('td', {}, repSection(s.section)), h('td', {}, `${s.k}/${s.n}`), h('td', {}, pct(s.accuracy)), h('td', {}, dTag(s.delta)), h('td', {}, s.avg_seconds ? `${Math.round(s.avg_seconds)} s` : '—')))) : h('div', { class: 'empty' }, 'No questions logged in this period.'),
        h('p', { class: 'muted', style: { fontSize: '12px' } }, `A change is only shown when both periods have at least ${r.min_samples.section} questions in that section.`)),
      h('div', { class: 'card c5' }, h('h2', {}, 'By week (last 8)'),
        weeks.length >= 2 ? lineChart(weeks.map(w => ({ x: fmtDate(w.start), y: w.accuracy * 100 })), { min: 0, max: 100, label: v => v }) : null,
        weeks.length ? h('table', {}, h('tr', {}, h('th', {}, 'Week of'), h('th', {}, 'Done'), h('th', {}, 'Accuracy'), h('th', {}, 'By section')),
          weeks.slice().reverse().map(w => h('tr', {}, h('td', {}, fmtDate(w.start)), h('td', {}, w.n), h('td', {}, pct(w.accuracy)), h('td', { class: 'muted', style: { fontSize: '11.5px' } }, Object.entries(w.by_section).map(([s, x]) => `${s === '?' ? repSection(s) : s} ${x.k}/${x.n}`).join(' · '))))) : h('div', { class: 'empty' }, 'No weekly data yet.')),
      h('div', { class: 'card c7', id: 'rep-topics' }, h('h2', {}, 'Questions by topic'),
        q.by_topic.length ? h('table', {}, h('tr', {}, ['Topic', 'Section', 'Done', 'Accuracy', 'vs before'].map(x => h('th', {}, x))),
          q.by_topic.slice(0, 15).map(t => h('tr', {}, h('td', {}, t.topic), h('td', {}, t.section === '?' ? repSection('?') : t.section), h('td', {}, `${t.k}/${t.n}`), h('td', { class: t.enough ? '' : 'muted' }, pct(t.accuracy)), h('td', {}, dTag(t.delta))))) : h('div', { class: 'empty' }, 'No topic-tagged questions in this period.'),
        h('p', { class: 'muted', style: { fontSize: '12px' } }, `Accuracy is greyed out under ${r.min_samples.section} questions in a topic.${q.untagged ? ` ${q.untagged} question${q.untagged === 1 ? '' : 's'} had no topic.` : ''}`)),
      h('div', { class: 'card c5', id: 'rep-fl-trend' }, h('h2', {}, 'Full-length scores over time'),
        r.full_lengths.series.length >= 2 ? lineChart(r.full_lengths.series.map(e => ({ x: fmtDate(e.taken_on), y: e.total })), { min: 472, max: 528, label: v => v }) : null,
        r.full_lengths.series.length ? h('table', {}, h('tr', {}, ['Date', 'Exam', 'Total'].map(x => h('th', {}, x))), r.full_lengths.series.slice().reverse().map(e => h('tr', {}, h('td', {}, fmtDate(e.taken_on)), h('td', {}, `${e.provider}${e.name ? ' ' + e.name : ''}`), h('td', {}, scoreSpan(e.total))))) : h('div', { class: 'empty' }, 'No full-length scores logged yet.')),
      h('div', { class: 'card c6' }, h('h2', {}, 'Time studied'), r.time.any ? h('table', {}, [['Focus blocks', r.time.focus_minutes, r.time.prev_focus_minutes], ['On questions', r.time.question_minutes, r.time.prev_question_minutes], ['Anki reviews', r.time.anki_minutes, r.time.prev_anki_minutes]]
        .map(([l, a, b]) => h('tr', {}, h('td', {}, l), h('td', {}, `${a} min`), h('td', { class: 'muted' }, `${b} before`)))) : h('div', { class: 'empty' }, 'No finished focus blocks, timed questions or Anki reviews in this period.'), note(r.time.note)),
      h('div', { class: 'card c6', id: 'rep-review' }, h('h2', {}, 'Review time'), r.review_time.n || r.review_time.prev.n ? h('table', {},
        [['Reviews', t => t.n], ['Total time', t => t.n ? (t.minutes ? `${t.minutes} min` : '<1 min') : '—'], ['Median', t => t.n ? `${t.median_seconds} s` : '—'],
          ['Understood: yes', t => t.understood.yes], ['Partly', t => t.understood.partly], ['No', t => t.understood.no]]
          .map(([l, f]) => h('tr', {}, h('td', {}, l), h('td', {}, f(r.review_time)), h('td', { class: 'muted' }, `${f(r.review_time.prev)} before`)))) : h('div', { class: 'empty' }, 'No reviews yet')),
      h('div', { class: 'card c6' }, h('h2', {}, 'Plan'), r.plan.total >= 1 ? h('div', {}, h('div', { class: 'bar' }, h('i', { style: { width: `${(r.plan.pct || 0) * 100}%` } })), h('p', {}, `${r.plan.done} of ${r.plan.total} scheduled tasks checked off`, r.plan.prev.total ? ` (before: ${r.plan.prev.done}/${r.plan.prev.total})` : '')) : h('div', { class: 'empty' }, 'No plan tasks in this period.'), note(r.plan.note)),
      h('div', { class: 'card c6' }, h('h2', {}, 'Anki retention'), r.anki.retention != null ? h('p', {}, h('b', {}, pct(r.anki.retention, 1)), ` of ${r.anki.n} review answers passed`, r.anki.prev.retention != null ? ` (before: ${pct(r.anki.prev.retention, 1)})` : '') : h('div', { class: 'empty' }, 'No retention figure yet.'),
        r.anki.weekly.filter(w => w.n).length >= 2 ? lineChart(r.anki.weekly.filter(w => w.n).map(w => ({ x: fmtDate(w.start), y: w.retention * 100 })), { min: 50, max: 100 }) : null, note(r.anki.note)),
      h('div', { class: 'card c6' }, h('h2', {}, 'Error types'), r.errors.categories.length ? h('table', {}, h('tr', {}, ['Type', 'Now', 'Before', 'Shift'].map(x => h('th', {}, x))),
        r.errors.categories.slice(0, 10).map(c => h('tr', {}, h('td', {}, catLabel(c.category)), h('td', {}, c.n), h('td', { class: 'muted' }, c.prev_n), h('td', { class: c.delta > 0 ? 'bad' : c.delta < 0 ? 'good' : 'muted' }, `${c.delta > 0 ? '+' : ''}${c.delta}`)))) : h('div', { class: 'empty' }, 'No classified misses yet.'), note(r.errors.note)),
      h('div', { class: 'card c6' }, h('h2', {}, 'Full-length scores', eyeButton()), r.full_lengths.in_period.length ? h('table', {}, h('tr', {}, ['Date', 'Exam', 'Total', 'CP', 'CARS', 'BB', 'PS'].map(x => h('th', {}, x))),
        r.full_lengths.in_period.map(e => h('tr', {}, h('td', {}, fmtDate(e.taken_on)), h('td', {}, `${e.provider}${e.name ? ' ' + e.name : ''}`), h('td', {}, scoreSpan(e.total)), ...['cp', 'cars', 'bb', 'ps'].map(k => h('td', {}, scoreSpan(e[k])))))) : h('div', { class: 'empty' }, 'No full-length in this period.'),
        r.full_lengths.latest_delta ? h('p', {}, 'Change vs previous full-length: ', h('b', { class: r.full_lengths.latest_delta.total >= 0 ? 'good' : 'bad' }, scoreSpan(`${r.full_lengths.latest_delta.total > 0 ? '+' : ''}${r.full_lengths.latest_delta.total}`)), ' (', scoreSpan(r.full_lengths.latest_delta.from_total), ` on ${fmtDate(r.full_lengths.latest_delta.from)})`) : null,
        r.full_lengths.note ? h('p', { class: 'muted', style: { fontSize: '12.5px' } }, r.full_lengths.note.split(/\((\d{3})\)/).map((t, i) => i % 2 ? ['(', scoreSpan(t), ')'] : t)) : null)),
    h('h2', { style: { marginTop: '20px' } }, 'Concepts: improving, stagnating, declining'), note(r.concepts.note),
    h('div', { class: 'grid' }, concList('Improving', r.concepts.improving, 'None classified yet.'), concList('Stagnating', r.concepts.stagnating, 'None classified yet.'), concList('Declining', r.concepts.declining, 'None classified yet.')),
    h('p', { class: 'muted', style: { fontSize: '12px' } }, r.concepts.method, r.concepts.insufficient ? ` ${r.concepts.insufficient} concept${r.concepts.insufficient > 1 ? 's' : ''} practiced this period had too few attempts to classify.` : ''));
};

// ---------- Topic drill ----------
VIEWS.topic = async id => {
  const [d, target] = await Promise.all([api('/topic/' + id), api('/review/target')]);
  const own = d.videos.filter(v => v.source !== 'khan'), khan = d.videos.filter(v => v.source === 'khan');
  const link = v => h('a', { href: v.url, target: '_blank', rel: 'noopener noreferrer' }, v.title);
  const saved = own.find(v => v.source === 'topic_link');
  // finishing a review redraws this page: keep a link that was typed but not saved
  const key = `topic:${id}`, typed = drafts.get(key); drafts.delete(key);
  const title = h('input', { 'data-testid': 'topic-link-title', 'aria-label': 'Video title', placeholder: 'Title', maxlength: 200, required: true, value: saved?.title || '' });
  const url = h('input', { 'data-testid': 'topic-link-url', 'aria-label': 'Video link', type: 'url', placeholder: 'https://…', required: true, value: saved?.url || '' });
  if (typed) { title.value = typed.title; url.value = typed.url; }
  const redraw = () => {
    if (title.value !== (saved?.title || '') || url.value !== (saved?.url || '')) drafts.set(key, { title: title.value, url: url.value });
    go(current);
  };
  const form = h('form', { class: 'row', style: { gap: '8px', flexWrap: 'wrap', marginTop: '8px' }, onsubmit: async e => { e.preventDefault();
    try { await api(`/topic/${id}/link`, { method: 'POST', body: { title: title.value, url: url.value } }); toast('Link saved'); await go(current); } catch (er) { fail(er); } } },
    title, url, h('button', { 'data-testid': 'topic-link-save' }, saved ? 'Change link' : 'Add link'));
  const l = d.lockin, mark = ok => h('span', { class: 'tag ' + (ok ? 'good' : 'warn') }, ok ? 'Met' : 'Not yet');
  const row = p => h('div', { class: 'practice-row', 'data-attempt': p.attempt_id, style: { padding: '10px 0', borderBottom: '1px solid var(--line)' } },
    h('div', { class: 'row between' }, h('b', {}, p.concept_name || 'Unassigned concept'),
      h('span', { class: 'tag' }, p.reviewed ? `Reviewed: ${p.understood}` : 'Not reviewed')),
    h('div', { class: 'muted', style: { fontSize: '12px' } }, `${p.source}${p.external_id && p.source !== 'generated' ? ' · ' + p.external_id : ''} · ${fmtDate(p.attempted_at)} · chose ${p.my_answer || '?'}, key ${p.correct_answer || '?'} · conf ${p.confidence ?? '—'}`),
    p.stem_note ? h('div', {}, p.stem_note) : null,
    reviewBox({ attempt_id: p.attempt_id }, target, redraw));
  return page(`${d.topic.id} · ${d.topic.name}`, 'topic', SECTION_NAMES[d.topic.section] || d.topic.section,
    h('div', { class: 'card', 'data-testid': 'topic-lockin' }, h('h2', {}, l.locked ? 'Locked in ✓' : 'Lock-in progress'),
      h('p', {}, `Right in your last ${l.last5_n} attempt${l.last5_n === 1 ? '' : 's'}: ${l.last5_correct}/${l.last5_n} (needs at least 4 of 5) `, mark(l.last5_n === 5 && l.last5_correct >= 4)),
      h('p', {}, 'Latest finished review said "Yes, I understand": ', mark(l.last_review_understood))),
    h('div', { class: 'card', 'data-testid': 'topic-videos' }, h('h2', {}, 'Videos'),
      own.length ? own.map(v => h('div', {}, link(v), ' ', h('span', { class: 'tag' }, v.added_by_you ? 'added by you' : 'curated'), v.concept_name ? h('span', { class: 'muted' }, ` ${v.concept_name}`) : null))
        : h('div', { class: 'empty' }, 'No video linked yet'),
      khan.map(v => h('div', { style: { marginTop: '6px' } }, link(v), ' ', h('span', { class: 'muted' }, 'general course/unit page, not checked by this app'))),
      form),
    h('div', { class: 'card', 'data-testid': 'topic-practice' }, h('h2', {}, `Practice (${d.practice.length} missed)`),
      d.practice.length ? d.practice.map(row) : h('div', { class: 'empty' }, 'No missed questions logged in this topic.')),
    h('div', { class: 'card', 'data-testid': 'topic-anki' }, h('h2', {}, 'Anki'),
      d.anki.built ? h('table', {}, h('tr', {}, h('th', {}, 'Tag'), h('th', {}, 'Cards')), d.anki.tags.map(t => h('tr', {}, h('td', {}, t.tag), h('td', {}, t.cards))))
        : h('div', { class: 'empty' }, 'Not built for this topic yet')));
};

// ---------- Video Library ----------
const MEDIA_KINDS = { video: 'Video', audio: 'Audio', reading: 'Reading' };
let mediaFilter = 'all';
VIEWS.videos = async () => {
  const d = await api('/media');
  const items = d.items.filter(m => mediaFilter === 'all' || m.kind === mediaFilter);
  const val = id => document.getElementById(id).value;
  const row = m => h('div', { class: 'media-row', 'data-media': m.id, style: { padding: '10px 0', borderBottom: '1px solid var(--line)' } },
    h('div', { class: 'row between' },
      h('div', { class: 'grow' }, h('a', { href: m.open_url, target: '_blank', rel: 'noopener noreferrer' }, m.title), ' ',
        h('span', { class: 'tag' }, MEDIA_KINDS[m.kind]), m.added_by_you ? h('span', { class: 'tag', 'data-tag': 'yours' }, 'added by you') : h('span', { class: 'tag' }, 'curated'),
        m.start_label ? h('span', { class: 'tag' }, `starts at ${m.start_label} (typed by you)`) : null),
      h('div', { class: 'row' }, h('button', { class: 'ghost', onclick: async e => { e.target.disabled = true; try { const r = await api(`/media/${m.id}/check`, { method: 'POST' }); toast(r.check_status === 'reachable' ? 'Link reachable' : r.trust_label); go('videos'); } catch (er) { fail(er); e.target.disabled = false; } } }, 'Check link'),
        h('button', { class: 'ghost', 'aria-label': `Remove ${m.title}`, onclick: async () => { if (!confirm('Remove this entry?')) return; try { await api(`/media/${m.id}`, { method: 'DELETE' }); go('videos'); } catch (er) { fail(er); } } }, 'Remove'))),
    h('div', { class: 'muted', style: { fontSize: '12px' } }, `${m.concept_name || 'No concept'} · ${m.trust_label}`),
    m.kind === 'audio' ? (m.question
      ? h('div', { class: 'card', style: { background: 'var(--panel-2)', marginTop: '6px' } }, h('div', { class: 'muted', style: { fontSize: '12px' } }, 'After listening, answer from memory (written by the tutor from the concept, not from the audio):'), h('div', { 'data-q': m.id }, m.question))
      : h('div', { style: { marginTop: '6px' } }, h('button', { class: 'ghost', onclick: async e => { e.target.disabled = true; try { const r = await api(`/media/${m.id}/question`, { method: 'POST' }); if (r.question) go('videos'); else { toast(r.reason || 'No question written'); e.target.disabled = false; } } catch (er) { fail(er); e.target.disabled = false; } } }, 'Write a retrieval question'))) : null);
  const form = h('form', { class: 'form', id: 'media-form', onsubmit: async e => { e.preventDefault();
    try { await api('/media', { method: 'POST', body: { kind: val('m-kind'), title: val('m-title'), url: val('m-url'), concept_id: val('m-concept') || null, start: val('m-start') } }); toast('Added'); await go('videos'); } catch (er) { fail(er); } } },
    h('div', {}, h('label', { for: 'm-kind' }, 'Type'), h('select', { id: 'm-kind' }, Object.entries(MEDIA_KINDS).map(([k, v]) => h('option', { value: k }, v)))),
    h('div', {}, h('label', { for: 'm-title' }, 'Title'), h('input', { id: 'm-title', required: true, maxlength: 200 })),
    h('div', {}, h('label', { for: 'm-url' }, 'Link (https://…)'), h('input', { id: 'm-url', type: 'url', required: true })),
    h('div', {}, h('label', { for: 'm-concept' }, 'Concept'), h('select', { id: 'm-concept' }, h('option', { value: '' }, '(none)'), CONCEPTS.map(c => h('option', { value: c.id }, `${c.name}`)))),
    h('div', {}, h('label', { for: 'm-start' }, 'Start time (optional, e.g. 1:23)'), h('input', { id: 'm-start', placeholder: 'm:ss' })),
    h('div', { style: { alignSelf: 'end' } }, h('button', { class: 'primary' }, 'Add')));
  return page('Video Library', 'videos', 'Links you can trust and where they came from. Nothing here is a guess: curated rows were fetched and confirmed, yours are marked as yours.',
    d.recommended.length ? h('div', { class: 'card', style: { marginBottom: '16px' } }, h('h2', {}, 'Suggested for your weak concepts'), d.recommended.map(r => h('div', { style: { marginBottom: '6px' } },
      h('a', { href: r.open_url, target: '_blank', rel: 'noopener noreferrer' }, r.title), h('div', { class: 'muted', style: { fontSize: '12px' } }, r.reason)))) : null,
    h('div', { class: 'card', style: { marginBottom: '16px' } }, h('h2', {}, 'Add your own'), form,
      h('div', { class: 'muted', style: { fontSize: '12px', marginTop: '6px' } }, 'Videos, podcasts and lectures you found yourself. The app does not fetch them until you press Check link.')),
    h('div', { class: 'card' }, h('div', { class: 'chips', style: { marginBottom: '8px' } }, ['all', 'video', 'audio', 'reading'].map(k => chip(mediaFilter === k, { onclick: () => { mediaFilter = k; go('videos'); } }, k === 'all' ? 'All' : MEDIA_KINDS[k]))),
      items.length ? items.map(row) : h('div', { class: 'empty' }, mediaFilter === 'video' ? 'No videos yet. No video link could be confirmed while building the app, so none are listed. Add ones you trust above.' : 'Nothing here yet.'),
      h('div', { class: 'muted', style: { fontSize: '12px', marginTop: '8px' } }, d.note)));
};

// ---------- Interactive labs (simplified teaching models; the math lives in labs-math.js and is unit-tested) ----------
function labChart({ series, xLabel, yLabel, xMin, xMax, yMin, yMax, vlines = [], hlines = [], w = 560, hgt = 280 }) {
  const ns = 'http://www.w3.org/2000/svg', svg = document.createElementNS(ns, 'svg');
  const L = 48, R = 12, T = 12, B = 38;
  svg.setAttribute('viewBox', `0 0 ${w} ${hgt}`); svg.setAttribute('width', '100%'); svg.setAttribute('role', 'img'); svg.setAttribute('aria-label', `${yLabel} against ${xLabel}`);
  const add = (t, a, txt) => { const e = document.createElementNS(ns, t); for (const k in a) e.setAttribute(k, a[k]); if (txt != null) e.textContent = txt; svg.append(e); return e; };
  const X = v => L + (w - L - R) * (v - xMin) / (xMax - xMin || 1), Y = v => T + (hgt - T - B) * (1 - (v - yMin) / (yMax - yMin || 1));
  const nice = (lo, hi, n = 5) => { const step = (hi - lo) / n, mag = Math.pow(10, Math.floor(Math.log10(step))), f = step / mag, ns = f < 1.5 ? 1 : f < 3 ? 2 : f < 7 ? 5 : 10, st = ns * mag; const out = []; for (let v = Math.ceil(lo / st) * st; v <= hi + 1e-9; v += st) out.push(Math.round(v / st) * st); return out; };
  const fmtT = v => Math.abs(v) >= 1000 || (Math.abs(v) < 0.01 && v !== 0) ? v.toExponential(0) : String(+v.toPrecision(3));
  for (const v of nice(yMin, yMax)) { add('line', { x1: L, x2: w - R, y1: Y(v), y2: Y(v), stroke: 'currentColor', 'stroke-opacity': v === 0 ? .35 : .1 }); add('text', { x: L - 6, y: Y(v) + 3, 'text-anchor': 'end', 'font-size': 10, fill: 'currentColor', 'fill-opacity': .7 }, fmtT(v)); }
  for (const v of nice(xMin, xMax, 6)) { add('line', { x1: X(v), x2: X(v), y1: T, y2: hgt - B, stroke: 'currentColor', 'stroke-opacity': v === 0 ? .35 : .06 }); add('text', { x: X(v), y: hgt - B + 14, 'text-anchor': 'middle', 'font-size': 10, fill: 'currentColor', 'fill-opacity': .7 }, fmtT(v)); }
  add('text', { x: (L + w - R) / 2, y: hgt - 4, 'text-anchor': 'middle', 'font-size': 11, fill: 'currentColor', 'fill-opacity': .8 }, xLabel);
  add('text', { x: 12, y: (T + hgt - B) / 2, 'text-anchor': 'middle', 'font-size': 11, fill: 'currentColor', 'fill-opacity': .8, transform: `rotate(-90 12 ${(T + hgt - B) / 2})` }, yLabel);
  for (const l of vlines) if (l.x >= xMin && l.x <= xMax) { add('line', { x1: X(l.x), x2: X(l.x), y1: T, y2: hgt - B, stroke: l.color || 'var(--amber)', 'stroke-dasharray': '4 4', 'stroke-width': 1.5 }); if (l.label) add('text', { x: X(l.x) + 4, y: T + 10, 'font-size': 10, fill: l.color || 'var(--amber)' }, l.label); }
  for (const l of hlines) add('line', { x1: L, x2: w - R, y1: Y(l.y), y2: Y(l.y), stroke: l.color || 'var(--faint)', 'stroke-dasharray': '2 4' });
  for (const sr of series) {
    const pts = sr.points.filter(p => Number.isFinite(p.y) && p.y >= yMin - 1e-9 && p.y <= yMax + 1e-9);
    add('polyline', { points: pts.map(p => `${X(p.x).toFixed(1)},${Y(p.y).toFixed(1)}`).join(' '), fill: 'none', stroke: sr.color, 'stroke-width': 2, 'stroke-dasharray': sr.dash || '' });
    for (const m of sr.markers || []) if (m.x >= xMin && m.x <= xMax && m.y >= yMin && m.y <= yMax) add('circle', { cx: X(m.x), cy: Y(m.y), r: 4, fill: sr.color });
  }
  return svg;
}
const fmtN = (v, d = 3) => !Number.isFinite(v) ? '—' : Math.abs(v) >= 1e4 || (Math.abs(v) < 1e-3 && v !== 0) ? v.toExponential(2) : String(+v.toFixed(d));
const labState = { tab: 'aa', aa: 'Gly', pH: 7.4, kin: { Vmax: 100, Km: 10, I: 20, Ki: 10, KiPrime: 40, type: 'competitive' }, ckt: { V: 12, R: [100, 200, 300], mode: 'series' } };
function numInput(id, label, value, onchange, { min, max, step = 'any' } = {}) {
  return h('div', {}, h('label', { for: id }, label), h('input', { id, type: 'number', value, min, max, step, onchange: e => { const v = parseFloat(e.target.value); if (Number.isFinite(v)) onchange(v); } }));
}
function labAA() {
  const out = h('div', {}), st = labState;
  const draw = () => {
    const aa = LM.aminoAcid(st.aa), pI = LM.isoelectricPoint(aa), q = LM.netCharge(aa, st.pH);
    const curve = LM.chargeCurve(aa, { from: 0, to: 14, step: 0.1 }).map(p => ({ x: p.pH, y: p.charge }));
    out.replaceChildren(
      labChart({ series: [{ points: curve, color: 'var(--accent)', markers: [{ x: st.pH, y: q }, { x: pI, y: 0 }] }], xLabel: 'pH', yLabel: 'net charge', xMin: 0, xMax: 14, yMin: -2.2, yMax: 2.2,
        vlines: [{ x: pI, label: `pI ${pI.toFixed(2)}`, color: 'var(--amber)' }, { x: st.pH, label: `pH ${st.pH}`, color: 'var(--faint)' }], hlines: [{ y: 0 }] }),
      h('div', { class: 'row', style: { gap: '24px', marginTop: '8px' } },
        h('div', {}, h('div', { class: 'stat', 'data-lab': 'aa-charge' }, (q >= 0 ? '+' : '') + q.toFixed(2)), h('div', { class: 'muted' }, `net charge at pH ${st.pH}`)),
        h('div', {}, h('div', { class: 'stat', 'data-lab': 'aa-pi' }, pI.toFixed(2)), h('div', { class: 'muted' }, 'pI (where net charge = 0)'))),
      h('table', { style: { marginTop: '8px' } }, h('tr', {}, h('th', {}, 'Group'), h('th', {}, 'pKa'), h('th', {}, 'Charge now')),
        LM.groups(aa).map(g => h('tr', {}, h('td', {}, g.label), h('td', {}, g.pKa), h('td', {}, (v => (v >= 0 ? '+' : '') + v.toFixed(2))(LM.groupCharge(g.kind, g.pKa, st.pH)))))),
      h('div', { class: 'muted', style: { fontSize: '12px', marginTop: '6px' } }, `pKa values: ${LM.PKA_SOURCE}`));
  };
  draw();
  return h('div', {}, h('div', { class: 'form', style: { marginBottom: '10px' } },
    h('div', {}, h('label', { for: 'lab-aa' }, 'Amino acid'), h('select', { id: 'lab-aa', onchange: e => { st.aa = e.target.value; draw(); } }, LM.AMINO_ACIDS.map(a => h('option', { value: a.abbr, selected: a.abbr === st.aa }, `${a.name} (${a.abbr})`)))),
    h('div', {}, h('label', { for: 'lab-ph' }, `pH: ${st.pH}`), h('input', { id: 'lab-ph', type: 'range', min: 0, max: 14, step: 0.1, value: st.pH, oninput: e => { st.pH = +e.target.value; e.target.previousSibling.textContent = `pH: ${st.pH}`; draw(); } }))), out,
    h('p', { class: 'muted', style: { fontSize: '12px' } }, 'Model: each ionizable group follows Henderson-Hasselbalch independently with one fixed pKa. Real pKa values shift with neighbours and the protein environment, and groups overlap near their pKa values, so exam answers use the numbers in your passage.'));
}
function labKin() {
  const out = h('div', {}), p = labState.kin;
  const params = () => ({ Vmax: p.Vmax, Km: p.Km, type: p.type, I: p.I, Ki: p.Ki, KiPrime: p.KiPrime });
  const draw = () => {
    let body;
    try {
      const base = { Vmax: p.Vmax, Km: p.Km, type: 'none' }, inh = params(), ap = LM.apparent(inh), Smax = p.Km * 8;
      const mk = (pr, color, dash) => ({ points: LM.rateCurve(pr, { Smax }).map(q => ({ x: q.S, y: q.v })), color, dash });
      const lb0 = LM.lineweaverBurkPoints(base, { invSmin: -1.5 / p.Km, invSmax: 4 / p.Km }), lb1 = LM.lineweaverBurkPoints(inh, { invSmin: -1.5 / p.Km, invSmax: 4 / p.Km });
      const yAll = [...lb0.points, ...lb1.points].map(q => q.invV), lo = Math.min(...yAll, 0), hi = Math.max(...yAll);
      body = [
        h('div', { class: 'grid' },
          h('div', { class: 'c6', style: { gridColumn: 'span 6' } }, h('h3', {}, 'v against [S]'),
            labChart({ series: [mk(base, 'var(--faint)', '5 4'), mk(inh, 'var(--accent)')], xLabel: '[S]', yLabel: 'v', xMin: 0, xMax: Smax, yMin: 0, yMax: p.Vmax * 1.05, hlines: [{ y: p.Vmax }], w: 420, hgt: 260 }),
            h('div', { class: 'muted', style: { fontSize: '12px' } }, 'dashed: no inhibitor · solid: with inhibitor')),
          h('div', { class: 'c6', style: { gridColumn: 'span 6' } }, h('h3', {}, 'Lineweaver-Burk: 1/v against 1/[S]'),
            labChart({ series: [{ points: lb0.points.map(q => ({ x: q.invS, y: q.invV })), color: 'var(--faint)', dash: '5 4' }, { points: lb1.points.map(q => ({ x: q.invS, y: q.invV })), color: 'var(--accent)' }],
              xLabel: '1/[S]', yLabel: '1/v', xMin: -1.5 / p.Km, xMax: 4 / p.Km, yMin: Math.min(lo, 0) * 1.05, yMax: hi * 1.05, w: 420, hgt: 260 }))),
        h('div', { class: 'row', style: { gap: '24px', margin: '8px 0' } },
          h('div', {}, h('div', { class: 'stat', 'data-lab': 'kin-vmax' }, fmtN(ap.Vmax_app)), h('div', { class: 'muted' }, 'Vmax (apparent)')),
          h('div', {}, h('div', { class: 'stat', 'data-lab': 'kin-km' }, fmtN(ap.Km_app)), h('div', { class: 'muted' }, 'Km (apparent)')),
          h('div', {}, h('div', { class: 'stat', style: { fontSize: '22px' } }, `α ${fmtN(ap.alpha, 2)} · α' ${fmtN(ap.alphaPrime, 2)}`), h('div', { class: 'muted' }, 'α = 1 + [I]/Ki, α\' = 1 + [I]/Ki\''))),
        h('div', { 'data-lab': 'kin-summary' }, LM.INHIBITION_SUMMARY[p.type])];
    } catch (e) { body = [h('div', { class: 'bad' }, e.message)]; }
    out.replaceChildren(...body);
  };
  draw();
  const set = k => v => { p[k] = v; draw(); };
  return h('div', {}, h('div', { class: 'form', style: { marginBottom: '10px' } },
    h('div', {}, h('label', { for: 'lab-type' }, 'Inhibition'), h('select', { id: 'lab-type', onchange: e => { p.type = e.target.value; draw(); } }, LM.INHIBITION_TYPES.filter(t => t !== 'none').map(t => h('option', { value: t, selected: t === p.type }, t)))),
    numInput('lab-vmax', 'Vmax', p.Vmax, set('Vmax'), { min: 0 }), numInput('lab-km', 'Km', p.Km, set('Km'), { min: 0 }), numInput('lab-i', '[I]', p.I, set('I'), { min: 0 }),
    numInput('lab-ki', 'Ki', p.Ki, set('Ki'), { min: 0 }), numInput('lab-kip', "Ki' (mixed only)", p.KiPrime, set('KiPrime'), { min: 0 })), out,
    h('p', { class: 'muted', style: { fontSize: '12px' } }, "Model: one substrate, one site, steady state, reversible inhibitor, no substrate inhibition or cooperativity. v = Vmax[S] / (α Km + α'[S]). Competitive: inhibitor binds free enzyme only (α' = 1). Uncompetitive: binds the E·S complex only (α = 1). Pure noncompetitive: binds both equally (Ki = Ki'). Mixed: binds both with different affinities. Units are whatever you enter, as long as Km, [S], [I] and Ki share one."));
}
function labCkt() {
  const out = h('div', {}), c = labState.ckt;
  const draw = () => {
    let body;
    try {
      const r = LM.circuit({ V: c.V, R: c.R, mode: c.mode });
      body = [h('div', { class: 'row', style: { gap: '24px', margin: '8px 0' } },
        h('div', {}, h('div', { class: 'stat', 'data-lab': 'ckt-req' }, `${fmtN(r.Req)} Ω`), h('div', { class: 'muted' }, 'equivalent resistance')),
        h('div', {}, h('div', { class: 'stat', 'data-lab': 'ckt-i' }, `${fmtN(r.I)} A`), h('div', { class: 'muted' }, 'current from the source')),
        h('div', {}, h('div', { class: 'stat', 'data-lab': 'ckt-p' }, `${fmtN(r.P)} W`), h('div', { class: 'muted' }, 'power delivered'))),
        h('table', {}, h('tr', {}, ['Resistor', 'R (Ω)', 'V across (V)', 'I through (A)', 'P (W)'].map(t => h('th', {}, t))),
          r.parts.map(q => h('tr', {}, h('td', {}, q.name), h('td', {}, fmtN(q.R)), h('td', {}, fmtN(q.V)), h('td', {}, fmtN(q.I)), h('td', {}, fmtN(q.P)))),
          h('tr', {}, h('td', {}, h('b', {}, 'Check')), h('td', {}, ''), h('td', {}, c.mode === 'series' ? `ΣV = ${fmtN(r.parts.reduce((a, q) => a + q.V, 0))}` : ''), h('td', {}, c.mode === 'parallel' ? `ΣI = ${fmtN(r.parts.reduce((a, q) => a + q.I, 0))}` : ''), h('td', {}, `ΣP = ${fmtN(r.powerSum)}`))),
        h('div', { class: 'muted', style: { fontSize: '12px', marginTop: '6px' } }, c.mode === 'series' ? 'Series: the same current flows through every resistor; the voltages add up to the source voltage.' : 'Parallel: every resistor has the full source voltage across it; the branch currents add up to the source current.')];
    } catch (e) { body = [h('div', { class: 'bad' }, e.message)]; }
    out.replaceChildren(...body);
  };
  draw();
  return h('div', {}, h('div', { class: 'form', style: { marginBottom: '10px' } },
    h('div', {}, h('label', { for: 'lab-mode' }, 'Connection'), h('select', { id: 'lab-mode', onchange: e => { c.mode = e.target.value; draw(); } }, ['series', 'parallel'].map(m => h('option', { value: m, selected: m === c.mode }, m)))),
    numInput('lab-v', 'Source V (volts)', c.V, v => { c.V = v; draw(); }, { min: 0 }),
    c.R.map((r, i) => numInput(`lab-r${i + 1}`, `R${i + 1} (Ω)`, r, v => { c.R[i] = v; draw(); }, { min: 0 }))), out,
    h('p', { class: 'muted', style: { fontSize: '12px' } }, 'Model: an ideal constant-voltage source and ideal resistors (no internal resistance, wire resistance, heating drift or reactive parts). Series: Req = R1 + R2 + R3. Parallel: 1/Req = 1/R1 + 1/R2 + 1/R3. Ohm\'s law V = IR and P = IV.'));
}
VIEWS.labs = async () => {
  const tabs = [['aa', 'Amino acid charge vs pH', labAA], ['kin', 'Enzyme kinetics and inhibitors', labKin], ['ckt', 'DC circuit', labCkt]];
  const body = h('div', { class: 'card' });
  const show = () => { body.replaceChildren(h('div', { class: 'chips', style: { marginBottom: '10px' } }, tabs.map(([k, t]) => chip(labState.tab === k, { 'data-lab-tab': k, onclick: () => { labState.tab = k; show(); body.querySelector(`[data-lab-tab="${k}"]`)?.focus(); } }, t))),
    h('div', { class: 'tag', style: { marginBottom: '8px' } }, 'Simplified teaching model'), tabs.find(t => t[0] === labState.tab)[2]()); };
  show();
  return page('Labs', 'labs', 'Move the sliders and numbers and watch the curves. Each lab is a simplified model for building intuition, with its assumptions listed underneath.', body);
};

// ---------- Settings ----------
function notifCard(n, pv) {
  const draft = structuredClone({ enabled: n.enabled, max_per_day: n.max_per_day, snooze_minutes: n.snooze_minutes, quiet: n.quiet, types: n.types });
  const save = async patch => { try { await api('/notifications/settings', { method: 'PUT', body: patch }); toast('Saved'); go('settings'); } catch (e) { fail(e); } };
  const paused = pv.paused;
  const pauseBtn = (label, body) => h('button', { class: 'ghost', onclick: async () => { try { await api('/notifications/pause', { method: 'POST', body }); go('settings'); } catch (e) { fail(e); } } }, label);
  const typeRow = t => { const x = draft.types[t.type], sch = pv.types.find(p => p.type === t.type);
    return h('tr', { 'data-notif-type': t.type },
      h('td', {}, h('label', { style: { display: 'flex', gap: '8px', alignItems: 'center' } }, h('input', { type: 'checkbox', style: { width: 'auto' }, checked: x.on, 'aria-label': `${n.labels[t.type]} on`, onchange: e => { x.on = e.target.checked; } }), n.labels[t.type])),
      h('td', {}, h('input', { type: 'checkbox', style: { width: 'auto' }, checked: x.local !== false, 'aria-label': `${n.labels[t.type]} on this computer`, onchange: e => { x.local = e.target.checked; } })),
      h('td', {}, h('input', { type: 'time', value: x.time, 'aria-label': `${n.labels[t.type]} time`, style: { width: '110px' }, onchange: e => { x.time = e.target.value; } })),
      h('td', {}, h('input', { type: 'time', value: x.latest || '', 'aria-label': `${n.labels[t.type]} latest`, style: { width: '110px' }, onchange: e => { if (e.target.value) x.latest = e.target.value; else delete x.latest; } })),
      h('td', { class: 'muted', style: { fontSize: '12px' } }, sch ? `${sch.effective_time}${sch.shift_minutes ? ` (moved +${sch.shift_minutes} min)` : ''}${sch.today.length ? ' · ' + sch.today.join(', ') : ''}` : ''));
  };
  return h('div', { class: 'card c12', id: 'notif-card' }, h('h2', {}, 'Notifications', info('notifications')),
    h('p', { class: 'muted' }, n.in_shell ? 'Shown by the desktop app as system notifications, even when the window is closed to the background.' : 'Shown inside this page while it is open (the desktop app shows system notifications). Times are your computer\'s local time.'),
    paused ? h('div', { class: 'tag', style: { marginBottom: '8px' } }, pv.pause_until === 'indefinite' ? 'Paused until you resume' : `Paused until ${new Date(pv.pause_until).toLocaleString()}`) : null,
    h('div', { class: 'row', style: { marginBottom: '8px' } },
      h('label', { style: { display: 'flex', gap: '8px', alignItems: 'center' } }, h('input', { type: 'checkbox', id: 'notif-master', style: { width: 'auto' }, checked: draft.enabled, onchange: e => { draft.enabled = e.target.checked; } }), 'Notifications on'),
      paused ? pauseBtn('Resume', { off: true }) : [pauseBtn('Pause 1 hour', { minutes: 60 }), pauseBtn('Pause until tomorrow', { until: 'tomorrow' }), pauseBtn('Pause until I resume', { until: 'indefinite' })]),
    h('table', {}, h('tr', {}, h('th', {}, 'Reminder'), h('th', {}, 'On this computer'), h('th', {}, 'Time'), h('th', {}, 'Latest (optional)'), h('th', {}, 'Today')), Object.keys(draft.types).map(t => typeRow({ type: t }))),
    h('div', { class: 'form', style: { marginTop: '10px' } },
      h('div', {}, h('label', { for: 'nq-on' }, 'Quiet hours'), h('label', { style: { display: 'flex', gap: '8px', alignItems: 'center' } }, h('input', { type: 'checkbox', id: 'nq-on', style: { width: 'auto' }, checked: draft.quiet.on, onchange: e => { draft.quiet.on = e.target.checked; } }), 'on')),
      h('div', {}, h('label', { for: 'nq-start' }, 'Quiet from'), h('input', { id: 'nq-start', type: 'time', value: draft.quiet.start, onchange: e => { draft.quiet.start = e.target.value; } })),
      h('div', {}, h('label', { for: 'nq-end' }, 'Quiet until'), h('input', { id: 'nq-end', type: 'time', value: draft.quiet.end, onchange: e => { draft.quiet.end = e.target.value; } })),
      h('div', {}, h('label', { for: 'n-max' }, 'Max per day'), h('input', { id: 'n-max', type: 'number', min: 1, max: 10, value: draft.max_per_day, onchange: e => { draft.max_per_day = +e.target.value; } })),
      h('div', {}, h('label', { for: 'n-snooze' }, 'Snooze (minutes)'), h('input', { id: 'n-snooze', type: 'number', min: 5, max: 240, value: draft.snooze_minutes, onchange: e => { draft.snooze_minutes = +e.target.value; } })),
      h('div', { style: { alignSelf: 'end' } }, h('button', { class: 'primary', id: 'notif-save', onclick: () => save(draft) }, 'Save notification settings'))),
    h('div', { class: 'muted', style: { fontSize: '12px', marginTop: '8px' } }, 'The first box turns a reminder on; "On this computer" is the desktop / in-app route. Discord is a third route, set in the Discord card below. A reminder with nothing real to say (no tasks, nothing due) is skipped. If one is ignored three days in a row it moves 30 minutes later, never past its latest time (or the start of quiet hours); the time you set is not changed.'));
}

function discordCard(d) {
  const draft = { enabled: d.settings.enabled, types: { ...d.settings.types } };
  const save = async (patch, msg = 'Saved') => { try { await api('/discord', { method: 'PUT', body: patch }); toast(msg); go('settings'); } catch (e) { fail(e); } };
  const when = iso => new Date(iso).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  const statusLine = !d.configured ? 'No webhook saved.' : !d.settings.enabled ? 'Saved, but Discord delivery is off.' : d.paused ? 'On, paused (notifications are paused).' : d.backoff_until ? `On. Waiting to retry after ${when(d.backoff_until)}${d.last_error ? `: ${d.last_error}` : ''}.` : 'On.';
  const row = t => h('tr', { 'data-discord-type': t },
    h('td', {}, h('label', { style: { display: 'flex', gap: '8px', alignItems: 'center' } }, h('input', { type: 'checkbox', style: { width: 'auto' }, checked: draft.types[t], 'aria-label': `${d.labels[t]} to Discord`, onchange: e => { draft.types[t] = e.target.checked; } }), d.labels[t])));
  const url = h('input', { id: 'dc-url', type: 'password', autocomplete: 'off', spellcheck: false, placeholder: d.configured ? 'Paste a new URL to replace the saved one' : 'https://discord.com/api/webhooks/…', style: { minWidth: '320px' } });
  return h('div', { class: 'card c12', id: 'discord-card' }, h('h2', {}, 'Discord (notifications only)'),
    h('p', { class: 'muted' }, 'Sends the same reminders to a Discord channel through a webhook you create (Channel settings → Integrations → Webhooks → New Webhook → Copy Webhook URL). This is one-way: the app posts messages and cannot read Discord. Slash commands such as /mission would need a Discord bot, which is not built.'),
    h('div', { class: 'row', style: { marginBottom: '8px' } }, h('span', { class: 'tag', id: 'dc-state' }, d.configured ? `Saved: ${d.masked_url}` : 'No webhook saved'),
      d.configured ? h('button', { class: 'ghost', id: 'dc-remove', onclick: async () => { if (!confirm('Remove the saved webhook URL from this computer and turn Discord off? The webhook itself stays in Discord until you delete it there.')) return;
        try { await api('/discord/url', { method: 'DELETE' }); toast('Webhook removed'); go('settings'); } catch (e) { fail(e); } } }, 'Remove') : null),
    h('div', { class: 'row' }, h('label', { for: 'dc-url', class: 'muted' }, 'Webhook URL'), url,
      h('button', { class: 'primary', id: 'dc-save-url', onclick: () => { if (!url.value.trim()) return fail(new Error('Paste a webhook URL first')); save({ url: url.value.trim() }, 'Webhook saved on this computer'); } }, 'Save URL'),
      h('button', { id: 'dc-test', disabled: !d.configured, onclick: async e => { e.target.disabled = true; e.target.textContent = 'Sending…';
        try { const r = await api('/discord/test', { method: 'POST' }); toast(r.ok ? 'Test message sent' : `Discord did not accept it: ${r.error || r.status}`); } catch (er) { fail(er); } go('settings'); } }, 'Send test message')),
    h('p', { class: 'muted', style: { fontSize: '12px' } }, 'The URL is a secret: anyone who has it can post to that channel. It is stored only on this computer (in the data folder, not in your vault, backups, exports or sync files) and is shown masked. Each device that should post needs its own copy of the URL.'),
    h('div', { class: 'row', style: { marginTop: '8px' } },
      h('label', { style: { display: 'flex', gap: '8px', alignItems: 'center' } }, h('input', { type: 'checkbox', id: 'dc-enabled', style: { width: 'auto' }, checked: draft.enabled, onchange: e => { draft.enabled = e.target.checked; } }), 'Send to Discord'),
      h('span', { class: 'muted', id: 'dc-status' }, statusLine)),
    h('table', { style: { marginTop: '8px' } }, h('tr', {}, h('th', {}, 'Send these to Discord')), d.types.map(row)),
    h('p', { class: 'muted', style: { fontSize: '12px' } }, `Quiet hours (${d.quiet.on ? `${d.quiet.start} to ${d.quiet.end}` : 'off'}), the daily limit (${d.max_per_day} messages, shared with every device), and pause come from the Notifications card above. The weekly report goes out on Sunday from ${d.weekly_at}. Every message uses an embed, no mentions, and neutral wording. If one is not posted, nothing is sent again until the wait shown above passes. If two devices are open, the one that posts first records it and the other stays quiet after the next sync.`),
    h('div', {}, h('button', { class: 'primary', id: 'dc-save', onclick: () => save(draft) }, 'Save Discord settings')),
    h('h3', {}, 'Delivery log'),
    d.log.length ? h('table', { id: 'dc-log' }, h('tr', {}, h('th', {}, 'When'), h('th', {}, 'What'), h('th', {}, 'Result')),
      d.log.map(l => h('tr', { 'data-status': l.status }, h('td', {}, l.at ? when(l.at) : ''), h('td', {}, l.title || l.type), h('td', { class: l.status === 'sent' ? 'good' : 'warn' }, `${l.status}${l.http ? ` (HTTP ${l.http})` : ''}${l.detail ? `: ${l.detail}` : ''}`))))
      : h('p', { class: 'muted', id: 'dc-log-empty' }, 'Nothing has been sent from this computer yet.'),
    d.sent_today.length ? h('p', { class: 'muted', style: { fontSize: '12px' } }, `Posted today: ${d.sent_today.map(x => `${x.title}${x.this_device ? '' : ' (from another device)'}`).join(', ')}.`) : null);
}

// In-app delivery when not in the desktop shell: poll once a minute, show neutral banners with Open / Snooze / Dismiss.
const notifStack = h('div', { class: 'notif-stack', 'aria-live': 'polite' });
function showNotice(it) {
  const done = async action => { notice.remove(); try { await api(`/notifications/${it.id}/respond`, { method: 'POST', body: { action } }); } catch {} };
  const notice = h('div', { class: 'notice', role: 'status', 'data-notif': it.type }, h('div', {}, h('b', {}, it.title), h('div', { class: 'muted' }, it.body)),
    h('div', { class: 'row' }, h('button', { class: 'primary', onclick: () => { done('acted'); location.hash = { morning: 'missions', study: 'missions', evening: 'questions', anki: 'anki', expiry: 'dashboard' }[it.type] || 'dashboard'; } }, 'Open'),
      h('button', { class: 'ghost', onclick: () => done('snooze') }, 'Snooze'), h('button', { class: 'ghost', onclick: () => done('dismissed') }, 'Dismiss')));
  notifStack.append(notice);
}
async function pollNotifications() {
  try { const r = await api('/notifications/due'); for (const it of r.items || []) showNotice(it); } catch {}
}
async function startNotifications() {
  document.body.append(notifStack);
  let st; try { st = await api('/notifications/settings'); } catch { return; }
  if (st.in_shell) { // the shell shows system notifications itself; here we only tell the engine when the window is opened again
    const opened = () => { if (document.visibilityState === 'visible') api('/notifications/opened', { method: 'POST' }).catch(() => {}); };
    document.addEventListener('visibilitychange', opened); window.addEventListener('focus', opened); opened();
    return;
  }
  pollNotifications(); setInterval(pollNotifications, 60000);
}

function gcalCard(g) {
  const st = g.settings, s = g.status || {};
  const num = (k, label, min, max) => h('div', {}, h('label', { for: 'g-' + k }, label), h('input', { id: 'g-' + k, type: 'number', min, max, value: st[k] }));
  const save = async (body, msg = 'Saved') => { try { await api('/gcal', { method: 'PUT', body }); toast(msg); go('settings'); } catch (e) { fail(e); } };
  const ops = s.ops ? `${s.ops.create || 0} created, ${s.ops.update || 0} updated, ${s.ops.delete || 0} removed (${s.ops_applied ?? 0}/${s.ops_total ?? 0} verified)` : null;
  const status = !s.last_run_at && !s.skipped_at ? 'Never run.' : s.ok === false ? `Last run ${new Date(s.last_run_at).toLocaleString()}: failed. ${s.error || ''}` : `Last run ${new Date(s.last_run_at || s.skipped_at).toLocaleString()}: ${ops || s.note || 'nothing to change'}.`;
  return h('div', { class: 'card c12' }, h('h2', {}, 'Google Calendar'),
    h('p', { class: 'muted' }, 'The app builds your study schedule from today’s checklist, carried-over items and adaptive tasks, then asks Claude (your own login, no keys) to put it on a separate calendar named "' + g.calendar_name + '" using your claude.ai Google Calendar connector. It reads your main calendar only to avoid busy times and never edits any other calendar.'),
    h('p', { class: 'muted' }, 'Needs: ', g.requirement),
    h('div', { class: 'row' }, h('label', { style: { display: 'flex', gap: '8px', alignItems: 'center' } }, h('input', { type: 'checkbox', id: 'g-enabled', checked: st.enabled, onchange: e => { if (e.target.checked && !confirm('Turn this on? The app will create and update events on your "' + g.calendar_name + '" Google calendar through your Claude login.')) { e.target.checked = false; return; } save({ enabled: e.target.checked }, e.target.checked ? 'On: first sync running' : 'Off'); } }), 'Keep my Google Calendar up to date')),
    h('div', { class: 'form' }, h('div', {}, h('label', { for: 'g-start' }, 'Study window starts'), h('input', { id: 'g-start', type: 'time', value: st.start })),
      h('div', {}, h('label', { for: 'g-end' }, 'Study window ends'), h('input', { id: 'g-end', type: 'time', value: st.end })),
      num('break_minutes', 'Break length (min)', 0, 60), num('break_every', 'Break after (min of study)', 20, 240), num('horizon_days', 'Days ahead', 1, 14)),
    h('div', { class: 'row', style: { marginTop: '8px' } },
      h('button', { class: 'primary', onclick: () => save({ start: document.getElementById('g-start').value, end: document.getElementById('g-end').value, break_minutes: +document.getElementById('g-break_minutes').value, break_every: +document.getElementById('g-break_every').value, horizon_days: +document.getElementById('g-horizon_days').value }) }, 'Save window and breaks'),
      h('button', { disabled: !st.enabled, onclick: async e => { e.target.disabled = true; e.target.textContent = 'Syncing…'; try { await api('/gcal/run', { method: 'POST' }); go('settings'); } catch (er) { fail(er); e.target.disabled = false; } } }, 'Run now'),
      h('button', { class: 'ghost', onclick: async () => { if (!confirm('Delete every event this app created on the "' + g.calendar_name + '" calendar? Events on other calendars, and events you added yourself, are not touched. This also turns the feature off.')) return;
        try { const r = await api('/gcal/remove', { method: 'POST', body: { confirm: true } }); toast(`Removed ${r.removed} events`); go('settings'); } catch (er) { fail(er); } } }, 'Remove MCAT Ascend events')),
    h('p', { class: 'muted', id: 'gcal-status', style: { marginTop: '8px' } }, status, s.unscheduled ? ` ${s.unscheduled} item(s) did not fit in your study window.` : ''));
}
function aiCard(ai) {
  const ready = ai.installed && ai.signed_in;
  const state = ready ? `Ready. Claude Code ${ai.version || ''} is signed in.` : ai.installed ? 'Claude Code is installed but not signed in.' : 'Claude Code is not installed.';
  const out = h('p', { class: 'muted', id: 'ai-status' }, state + (ai.error && !ready ? ` (${ai.error})` : ''));
  return h('div', { class: 'card c6' }, h('h2', {}, 'AI (account logins, no API keys)'), out,
    h('p', { class: 'muted' }, 'The tutor, question generator and card suggestions run through the Claude Code app on this computer, using your own Claude account. There is no API key. Usage counts against your Claude plan. Fast answers use Haiku; hard multi-step questions use Sonnet.'),
    ready ? null : h('p', { class: 'muted' }, ai.installed ? 'Press Sign in with Claude. Your browser opens the Claude sign-in page. Approve it, then press Check again.' : 'Press Install Claude Code. It downloads Anthropic\'s official installer in the background (about a minute). Then press Sign in with Claude.'),
    ready ? null : h('div', { class: 'row' },
      ai.installed ? null : h('button', { class: 'primary', id: 'ai-install', onclick: async e => { if (!confirm('Download and install Claude Code from claude.ai? No terminal opens.')) return; e.target.disabled = true; e.target.textContent = 'Installing…'; try { await api('/ai/install', { method: 'POST', body: { confirm: true } }); toast('Installed. Now sign in.'); go('settings'); } catch (er) { fail(er); e.target.disabled = false; e.target.textContent = 'Install Claude Code'; } } }, 'Install Claude Code'),
      ai.installed ? h('button', { class: 'primary', id: 'ai-signin', onclick: async e => { e.target.disabled = true; try { const r = await api('/ai/login', { method: 'POST', body: { provider: 'claude' } }); out.textContent = r.hint || ''; if (r.url) out.append(' ', h('a', { href: r.url, target: '_blank', rel: 'noopener' }, 'Open sign-in page')); } catch (er) { fail(er); } e.target.disabled = false; } }, 'Sign in with Claude') : null),
    ai.providers ? h('div', { class: 'row', style: { margin: '8px 0' } }, h('label', { for: 'ai-pref' }, 'Chat and tutor use first: '),
      h('select', { id: 'ai-pref', onchange: async e => { try { await api('/ai/prefer', { method: 'POST', body: { provider: e.target.value } }); toast('Saved. ' + (e.target.value === 'claude' ? 'Claude first.' : `${e.target.selectedOptions[0].textContent} first when signed in, Claude after.`)); } catch (er) { fail(er); } } },
        ai.providers.map(pv => h('option', { value: pv.name, selected: (ai.preferred || 'claude') === pv.name }, pv.label + (pv.signed_in ? '' : ' (not signed in)'))))) : null,
    ai.providers ? h('div', {}, h('h3', { style: { margin: '10px 0 4px', fontSize: '14px' } }, 'Fallback order: Claude, then ChatGPT, then Gemini'),
      h('p', { class: 'muted', style: { margin: '0 0 6px', fontSize: '12px' } }, 'If Claude is out of usage or signed out, the app uses the next one that is installed and signed in. Each uses your own account login, never an API key.' + (ai.last_used ? ` Last answer came from: ${ai.last_used}.` : '')),
      ...ai.providers.map(pv => h('div', { class: 'row', style: { justifyContent: 'space-between', margin: '4px 0' } },
        h('span', {}, `${pv.label}: `, h('b', { class: pv.signed_in ? 'good' : 'muted' }, pv.signed_in ? 'signed in' : pv.installed ? 'not signed in' : 'not installed')),
        pv.installed && !pv.signed_in && pv.name !== 'claude' ? h('button', { onclick: async e => { e.target.disabled = true; try { const r = await api('/ai/login', { method: 'POST', body: { provider: pv.name } }); toast((r.hint || 'Finish signing in in your browser.') + ' Then press Check again.'); if (r.url) e.target.after(h('a', { href: r.url, target: '_blank', rel: 'noopener', style: { marginLeft: '8px' } }, 'Open sign-in page')); } catch (er) { fail(er); } e.target.disabled = false; } }, pv.name === 'gemini' ? 'Sign in with Google' : 'Sign in with ChatGPT') : null))) : null,
    h('div', { class: 'row', style: { marginTop: '8px' } }, h('button', { class: 'primary', onclick: async e => { e.target.disabled = true; out.textContent = 'Checking…'; try { await api('/ai/check', { method: 'POST' }); go('settings'); } catch (er) { fail(er); e.target.disabled = false; } } }, 'Check again')));
}
VIEWS.settings = async () => {
  const [p, ai, res, gcal, notif, notifPv, discord] = await Promise.all([api('/profile'), api('/ai'), api('/resources'), api('/gcal'), api('/notifications/settings'), api('/notifications/preview'), api('/discord')]);
  const field = (k, l, type = 'text', extra = {}) => h('div', {}, h('label', { for: 's-' + k }, l), h('input', { id: 's-' + k, type, value: p[k] ?? '', ...extra }));
  const days = new Set(p.rest_days);
  const save = async body => { try { PROFILE = await api('/profile', { method: 'PUT', body }); applyTheme(); renderCountdown(); toast('Saved'); } catch (e) { fail(e); } };
  const val = id => document.getElementById(id).value;
  const resForm = h('form', { class: 'form', onsubmit: async e => { e.preventDefault(); try { await api('/resources', { method: 'POST', body: { provider: val('r-prov'), name: val('r-name'), kind: val('r-kind'), start_date: val('r-start'), expires_on: val('r-exp'), total_items: val('r-total'), completed_items: val('r-done'), priority: val('r-pri') } }); toast('Resource added'); await go('settings'); } catch (er) { fail(er); } } },
    ...[['r-prov', 'Provider', 'text', 'UWorld'], ['r-name', 'Name', 'text', 'Qbank'], ['r-start', 'Start', 'date'], ['r-exp', 'Expires', 'date'], ['r-total', 'Total items', 'number'], ['r-done', 'Completed', 'number']].map(([id, l, t, ph]) => h('div', {}, h('label', { for: id }, l), h('input', { id, type: t, placeholder: ph || '', min: t === 'number' ? 0 : null }))),
    h('div', {}, h('label', { for: 'r-kind' }, 'Kind'), h('select', { id: 'r-kind' }, ['qbank', 'full-length', 'content', 'video', 'other'].map(k => h('option', {}, k)))),
    h('div', {}, h('label', { for: 'r-pri' }, 'Priority'), h('select', { id: 'r-pri' }, [1, 2, 3].map(n => h('option', { value: n, selected: n === 2 }, n)))),
    h('div', { style: { alignSelf: 'end' } }, h('button', { class: 'primary' }, 'Add resource')));
  const group = (id, title, hint, ...cards) => h('details', { class: 'set-group', open: localStorage.getItem('set-' + id) === '1', ontoggle: e => { try { localStorage.setItem('set-' + id, e.target.open ? '1' : '0'); } catch {} } },
    h('summary', {}, h('b', {}, title), h('span', { class: 'muted small' }, hint)), h('div', { class: 'grid' }, ...cards));
  return page('Settings', null, null, h('div', { class: 'grid' },
    h('div', { class: 'card c6' }, h('h2', {}, 'Profile'), h('div', { class: 'form' }, field('name', 'Name'), field('exam_date', 'Exam date', 'date'), field('target_score', 'Target score', 'number', { min: 472, max: 528 }), field('daily_hours', 'Study hours / day', 'number', { min: 0, max: 16, step: 0.5 })),
      h('label', {}, 'Rest days'), h('div', { class: 'chips' }, 'Sun Mon Tue Wed Thu Fri Sat'.split(' ').map((d, i) => chip(days.has(i), { onclick: e => { days.has(i) ? days.delete(i) : days.add(i); setOn(e.currentTarget, days.has(i)); } }, d))),
      h('button', { class: 'primary', style: { marginTop: '12px' }, onclick: () => save({ name: val('s-name'), exam_date: val('s-exam_date'), target_score: val('s-target_score') || null, daily_hours: +val('s-daily_hours') || 0, rest_days: [...days] }) }, 'Save profile')),
    h('div', { class: 'card c6' }, h('h2', {}, 'Appearance'), h('label', {}, 'Theme'),
      h('div', { class: 'chips' }, ['system', 'light', 'dark'].map(t => chip(p.theme === t, { onclick: () => save({ theme: t }).then(() => go('settings')) }, t))),
      h('label', { for: 's-accent' }, 'Accent'), h('input', { id: 's-accent', type: 'color', value: p.accent, style: { width: '60px', padding: '2px' }, onchange: e => save({ accent: e.target.value }) }),
      h('h3', {}, 'Coach'), field('coach_name', 'Coach name'),
      h('label', {}, 'Coach image (PNG/JPG, under 2 MB)'), h('input', { type: 'file', accept: 'image/png,image/jpeg', onchange: e => { const f = e.target.files[0]; if (!f) return; if (f.size > 2_000_000) return toast('Image too large');
        const r = new FileReader(); r.onload = () => save({ coach_image: r.result }); r.readAsDataURL(f); } }),
      h('button', { style: { marginTop: '10px' }, onclick: () => save({ coach_name: val('s-coach_name') }) }, 'Save coach name')),
  ),
    group('resources', 'Resources', 'Qbanks, books, expiry dates',     h('div', { class: 'card c12' }, h('h2', {}, 'Resources', info('resources')), resForm,
      res.length ? h('table', { style: { marginTop: '12px' } }, res.map(r => h('tr', {}, h('td', {}, `${r.provider} · ${r.name}`), h('td', {}, `${r.completed_items}/${r.total_items}`), h('td', {}, r.expires_on || '—'),
        h('td', {}, h('button', { class: 'ghost', onclick: async () => { if (confirm(`Delete ${r.provider} ${r.name}?`)) { await api('/resources/' + r.id, { method: 'DELETE' }); go('settings'); } } }, 'Delete'))))) : null)),
    group('import', 'Import', 'Plan file, question tracker, Anki exports', importDataCard(), importCard(), trackerCard()),
    group('connect', 'Connections', 'Extension, Claude login, calendar, reminders, Discord', h('div', { class: 'card c6' }, h('h2', {}, 'Browser extension'), extensionInfo()), aiCard(ai), gcalCard(gcal), notifCard(notif, notifPv), discordCard(discord)),
    group('data', 'Backups and updates', 'Daily backup, export, app updates', h('div', { class: 'card c6' }, h('h2', {}, 'Updates'), updateInfo()),
    h('div', { class: 'card c6' }, h('h2', {}, 'Data'), h('p', { class: 'muted' }, 'A backup is made automatically once a day at launch (last 20 kept).'),
      h('div', { class: 'row' }, h('button', { onclick: async () => { const r = await api('/backup', { method: 'POST' }); toast('Backup: ' + r.file); } }, 'Back up now'),
        h('button', { onclick: async () => { const j = await api('/export'); const a = h('a', { href: URL.createObjectURL(new Blob([JSON.stringify(j, null, 1)], { type: 'application/json' })), download: `mcat-ascend-export-${new Date().toISOString().slice(0, 10)}.json` }); a.click(); } }, 'Export JSON')))));
};

function extensionInfo() {
  const box = h('div', {}, 'Loading…');
  api('/components').then(c => box.replaceChildren(...[
    h('p', { class: 'muted', style: { marginTop: 0 } }, 'The extension reads the MCAT page you are on, fills in your log and Anki cards, and opens the tutor. It ships inside this app, so updating the app updates the extension too.'),
    h('ol', { style: { paddingLeft: '18px', margin: '6px 0' } },
      h('li', {}, 'Open ', h('code', {}, 'chrome://extensions'), ' and turn on Developer mode.'),
      h('li', {}, 'Click Load unpacked and choose this folder (once):'),
    ),
    h('div', { class: 'row' }, h('code', { class: 'snippet', style: { wordBreak: 'break-all' } }, c.extension_dir),
      c.extension_present ? h('button', { class: 'ghost', onclick: () => api('/ext/open-folder', { method: 'POST' }).then(() => toast('Folder opened')).catch(fail) }, 'Open folder') : null),
    !c.extension_present ? h('p', { class: 'warn', style: { fontSize: '12px' } }, 'The extension folder appears after the Windows app starts. In development, load the repo\'s extension folder.') : null,
    h('p', { style: { margin: '10px 0 4px' } }, '3. Paste this key into the extension panel:'),
    h('div', { class: 'row' }, h('code', { class: 'snippet' }, TOKEN), h('button', { class: 'ghost', onclick: () => navigator.clipboard?.writeText(TOKEN).then(() => toast('Key copied')) }, 'Copy key')),
    h('p', { class: 'muted', style: { fontSize: '12px' } }, 'If you loaded the extension from a downloaded zip before, remove that copy and load this folder instead. Then updates reach it automatically.'),
  ].filter(Boolean))).catch(() => box.replaceChildren('Unavailable'));
  return box;
}

function updateInfo() {
  const box = h('div', {}, 'Checking…');
  const extra = h('div', {});
  api('/components').then(c => { if (c.last_update?.updated_to) extra.replaceChildren(h('p', { class: 'muted', style: { fontSize: '12px' } },
    `This version also updated: ${c.last_update.extension ? `the browser extension (${c.last_update.extension.files} files)` : 'nothing in the extension folder'}, ${c.last_update.vault_notes_added} new note${c.last_update.vault_notes_added === 1 ? '' : 's'} added to your vault (existing notes untouched).`)); }).catch(() => {});
  const draw = u => box.replaceChildren(h('div', {}, `Installed: v${u.version}${u.latest ? ` · Latest: ${u.latest}` : ''}`),
    h('div', { class: u.status === 'error' ? 'bad' : 'muted', style: { fontSize: '12px', margin: '4px 0 8px' } },
      { current: 'You are up to date.', ready: 'Update downloaded. Restart to use it.', available: `Update available: ${u.latest}. Click Update now: it downloads and installs, then reopens the app.`, installing: 'Installing the update. The app will close and reopen (on Windows, follow the installer).', downloading: 'Downloading update…', checking: 'Checking…', unsupported: 'Automatic updates run in the installed desktop app.', error: 'Update check failed: ' + u.error, idle: 'Checks automatically every time you open the app.' }[u.status] || u.status),
    h('div', { class: 'row' }, h('button', { onclick: async () => { box.firstChild.textContent = 'Checking…'; draw(await api('/update/check', { method: 'POST' }).then(r => ({ version: u.version, ...r })).catch(e => ({ ...u, status: 'error', error: e.message }))); } }, 'Check now'),
      u.status === 'ready' ? h('button', { class: 'primary', onclick: () => api('/restart', { method: 'POST' }).then(() => toast('Restarting…')) }, 'Restart now') : null,
      u.status === 'available' ? h('button', { class: 'primary', onclick: e => installUpdate(e.target) }, 'Update now') : null));
  api('/update').then(draw).catch(() => box.replaceChildren('Unavailable'));
  return h('div', {}, box, extra);
}

function trackerCard() {
  const file = h('input', { type: 'file', accept: '.xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
  const out = h('div', {});
  return h('div', { class: 'card c12' }, h('h2', {}, 'Import your question tracker'),
    h('p', { class: 'muted', style: { marginTop: 0 } }, 'Brings in every logged question from your MCAT Q Tracker spreadsheet (Question Review sheet): results, time, your logic, the correct logic, miss category, error and fix. Safe to re-import after you add rows: nothing is duplicated, and diagnoses you edited in the app are never overwritten.'),
    h('div', { class: 'row' }, file, h('button', { class: 'primary', onclick: async e => {
      const f = file.files[0]; if (!f) return toast('Choose the .xlsx file first');
      e.target.disabled = true; e.target.textContent = 'Importing…';
      try {
        const bytes = new Uint8Array(await f.arrayBuffer()); let bin = '';
        for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
        const r = await api('/import/tracker', { method: 'POST', body: { data: btoa(bin) } });
        out.replaceChildren(reportCard('Import report', trackerReportList(r)));
        toast('Tracker imported');
      } catch (er) { fail(er); } finally { e.target.disabled = false; e.target.textContent = 'Import'; } } }, 'Import')), out);
}

function importCard() {
  const file = h('input', { type: 'file', accept: '.html,.htm,text/html' });
  const prog = h('textarea', { placeholder: 'Optional: paste your saved progress here (see step 2)', style: { minHeight: '48px' } });
  const out = h('div', {});
  const snippet = "copy(localStorage.getItem('mcat_feb12_v1'))";
  const report = r => out.replaceChildren(reportCard('Import report', planReportList(r)));
  return h('div', { class: 'card c12' }, h('h2', {}, 'Import your plan'),
    h('p', { class: 'muted', style: { marginTop: 0 } }, 'Brings in your day-by-day schedule and coach from your MCAT Command Center file. Re-importing keeps checkmarks on unchanged items.'),
    h('label', {}, '1. Choose your Command Center .html file'), file,
    h('label', {}, '2. Optional: bring over checkmarks. Open the old file in the browser you used, press F12 → Console, run this, then paste below:'),
    h('div', { class: 'row' }, h('code', { class: 'snippet' }, "copy(localStorage.getItem('mcat_strat_notes'))"), h('span', { class: 'muted', style: { fontSize: '12px' } }, 'optional, same way: your Strategies notes')),
    h('div', { class: 'row' }, h('code', { class: 'snippet' }, snippet), h('button', { class: 'ghost', onclick: () => navigator.clipboard?.writeText(snippet).then(() => toast('Copied')) }, 'Copy')),
    prog,
    h('div', { class: 'row', style: { marginTop: '10px' } },
      h('button', { class: 'primary', onclick: async e => {
        const f = file.files[0];
        if (!f) { if (!prog.value.trim()) return toast('Choose the .html file first');
          try { report(await api('/plan/progress', { method: 'POST', body: { progress: prog.value.trim() } })); } catch (er) { fail(er); } return; }
        e.target.disabled = true; e.target.textContent = 'Importing…';
        try { report(await api('/plan/import', { method: 'POST', body: { html: await f.text(), progress: prog.value.trim() || undefined } })); PROFILE = await api('/profile'); renderCountdown(); toast('Plan imported'); }
        catch (er) { fail(er); } finally { e.target.disabled = false; e.target.textContent = 'Import'; } } }, 'Import')),
    out);
}


// ---------- import reports (shared by Settings and drop-anywhere) ----------
const reportCard = (title, list) => h('div', { class: 'card', style: { background: 'var(--panel-2)', marginTop: '10px' } }, h('b', {}, title), list);
function planReportList(r) {
  return h('ul', {}, r.items != null ? h('li', {}, `${r.days} days, ${r.items} plan items (${fmtDate(r.first_day)} → ${fmtDate(r.last_day)})`) : null,
    r.kept_progress ? h('li', {}, `${r.kept_progress} existing checkmarks kept`) : null,
    r.profile_filled?.length ? h('li', {}, `Filled in: ${r.profile_filled.join(', ')} (fields you had already set were left alone)`) : null,
    r.coach_images != null ? h('li', {}, `${r.coach_images} coach images saved to your vault`) : null,
    r.arsenal ? h('li', {}, `Your arsenal: ${r.arsenal.resources} new resource${r.arsenal.resources === 1 ? '' : 's'}${r.arsenal.resources_changed ? `, ${r.arsenal.resources_changed} updated` : ''}, ${r.arsenal.strategy_items} strategy items, ${r.arsenal.links} links`) : null,
    (r.progress || r).strat_notes ? h('li', {}, `Strategy notes: imported ${(r.progress || r).strat_notes.imported.join(', ') || 'none'}${(r.progress || r).strat_notes.kept_existing.length ? `; kept what you already wrote in ${(r.progress || r).strat_notes.kept_existing.join(', ')}` : ''}`) : null,
    (r.progress || r).checks_imported != null ? h('li', {}, `${(r.progress || r).checks_imported} checkmarks imported, ${(r.progress || r).checks_unmatched} didn't match a plan item`) : null,
    (r.progress || r).exams_imported ? h('li', {}, `${(r.progress || r).exams_imported} full-length score${(r.progress || r).exams_imported === 1 ? '' : 's'} imported into Full-Length Exams`) : null,
    ...((r.progress || r).exams_skipped || []).map(x => h('li', { class: 'warn' }, `Score not imported: ${x}`)),
    (r.progress || r).not_imported_fields?.length ? h('li', { class: 'warn' }, `Not imported (not supported yet): ${(r.progress || r).not_imported_fields.join(', ')}`) : null,
    ...(r.warnings || []).map(w => h('li', { class: 'warn' }, w)));
}
function trackerReportList(r) {
  return h('ul', {},
    h('li', {}, `${r.graded} graded questions read: ${r.by_result.Y} correct, ${r.by_result.G} guessed, ${r.by_result.N} incorrect`),
    h('li', {}, `${r.added} new, ${r.already_present} already in the app`),
    h('li', {}, `Sources: ${Object.entries(r.by_source).map(([k, v]) => `${k} ${v}`).join(', ')}`),
    h('li', {}, `${r.review_added} new entr${r.review_added === 1 ? 'y' : 'ies'} in Missed Questions (misses, shaky answers and correct answers to tune up)`),
    h('li', {}, `${r.misses} misses and shaky answers in the sheet; ${r.diagnosed} of them diagnosed from your sheet`),
    h('li', {}, `Matched to a specific concept: ${r.concept_mapped}; to an AAMC category only: ${r.topic_only}. Your topic label is kept on every question.`),
    r.unmapped.length ? h('li', { class: 'warn' }, `Not matched (too broad or ambiguous): ${r.unmapped.map(u => `${u.label} (${u.n})`).join(', ')}`) : null,
    r.skipped.length ? h('li', { class: 'warn' }, `Skipped ${r.skipped.length} row(s): ${r.skipped.slice(0, 8).join('; ')}`) : null,
    r.date_warnings?.length ? h('li', { class: 'warn', 'data-testid': 'date-warnings' }, r.date_warnings.join(' ')) : null,
    r.time_warnings.length ? h('li', { class: 'warn' }, `Times not read: ${r.time_warnings.join('; ')}`) : null,
    r.strategies_note ? h('li', {}, `Exam strategies → vault: ${r.strategies_note}`) : null);
}
function ankiPackageReportList(r) {
  const n = x => Number(x).toLocaleString();
  return h('ul', {},
    h('li', {}, `${n(r.cards.in_file)} cards from ${n(r.notes)} notes in ${r.decks} deck${r.decks === 1 ? '' : 's'}: ${n(r.cards.added)} new, ${n(r.cards.updated)} refreshed${r.cards.kept ? `, ${n(r.cards.kept)} kept (the app already had newer numbers)` : ''}`),
    h('li', {}, `${n(r.reviews.added)} reviews added${r.reviews.already_present ? `, ${n(r.reviews.already_present)} already stored` : ''}${r.reviews.first ? ` (${r.reviews.first} → ${r.reviews.last})` : ''}`),
    r.top_decks?.length ? h('li', {}, `Largest decks: ${r.top_decks.map(d => `${d.deck} (${n(d.n)})`).join(', ')}`) : null,
    h('li', { class: 'muted' }, 'Read-only: nothing in Anki was changed. Card ids are Anki’s own, so syncing through AnkiConnect later will not duplicate anything.'),
    ...(r.warnings || []).map(w => h('li', { class: 'warn' }, w)));
}
function ankiTextReportList(r) {
  return h('ul', {},
    h('li', {}, `${r.rows} row${r.rows === 1 ? '' : 's'} read (${r.separator}-separated): ${r.cards.added} new cards, ${r.cards.updated} updated, ${r.cards.already_present} already in the app`),
    h('li', {}, `Decks: ${Object.entries(r.decks).map(([d, c]) => `${d} (${c})`).join(', ')}`),
    ...(r.warnings || []).map(w => h('li', { class: 'warn' }, w)));
}
const imageReportList = r => h('ul', {}, h('li', {}, r?.note ? `Saved the text as a new note: ${r.note}` : 'Text read (no vault set, so it was not saved).'));
const REPORT_LIST = { image_text: imageReportList, plan: planReportList, tracker: trackerReportList, anki_package: ankiPackageReportList, anki_text: ankiTextReportList };
const KIND_LABEL = { plan: 'Study plan', tracker: 'Question tracker', anki_package: 'Anki package', anki_text: 'Anki text export', image_text: 'Image text' };

// ---------- drop anywhere ----------
// A full-window overlay while files are dragged over the app (also inside the Tauri webview, whose own drag-drop handler is disabled so
// these HTML5 events fire). A depth counter copes with dragenter/dragleave firing for every child element; a short silence timer
// recovers if the browser never sends the final dragleave. preventDefault on dragover/drop stops the browser navigating to the file.
const DROP_TYPES = [['Command Center .html', 'your day-by-day plan'], ['Q Tracker .xlsx', 'every logged question'], ['Anki .apkg / .colpkg', 'cards and full review history'], ['Anki text export .txt / .csv', 'flashcards (no history)'], ['Photo or screenshot .jpg / .png', 'read by Claude: flashcards import, other text becomes a note']];
const dropEl = h('div', { id: 'dropzone', class: 'dropzone', hidden: true, 'aria-hidden': 'true' },
  h('div', { class: 'dz-box' }, h('div', { class: 'dz-arrow' }, '⇩'), h('h2', {}, 'Drop to import'),
    h('ul', {}, DROP_TYPES.map(([t, d]) => h('li', {}, h('b', {}, t), ` · ${d}`))),
    h('p', { class: 'muted' }, 'Release anywhere. Files stay on this computer; Ascend works out what each one is.')));
document.body.append(dropEl);
let dropDepth = 0, dropTimer = null;
const dropShow = on => { dropEl.hidden = !on; clearTimeout(dropTimer); if (on) dropTimer = setTimeout(() => { dropDepth = 0; dropEl.hidden = true; }, 1500); if (!on) dropDepth = 0; };
const dragHasFiles = e => [...(e.dataTransfer?.types || [])].includes('Files');
window.addEventListener('dragenter', e => { if (!dragHasFiles(e)) return; e.preventDefault(); dropDepth++; dropShow(true); });
window.addEventListener('dragover', e => { if (!dragHasFiles(e)) return; e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; dropShow(true); });
window.addEventListener('dragleave', e => { if (!dragHasFiles(e)) return; if (--dropDepth <= 0) dropShow(false); });
window.addEventListener('drop', e => { if (!dragHasFiles(e)) return; e.preventDefault(); dropShow(false); importFiles([...e.dataTransfer.files]); });

async function uploadForImport(file) {
  const r = await fetch('/api/import/auto?name=' + encodeURIComponent(file.name), { method: 'POST', headers: { 'content-type': 'application/octet-stream', 'x-ascend-token': TOKEN }, body: file });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(j.error || `HTTP ${r.status}`), { status: r.status });
  return j;
}
let importing = false;
async function importFiles(files) {
  files = files.filter(f => f && (f.size > 0 || f.type)); // a dropped folder arrives as an empty, typeless "file"
  if (!files.length) return toast('Nothing to import: drop files, not folders.');
  if (importing) return toast('An import is already running.');
  importing = true;
  const results = [];
  try {
    for (const [i, f] of files.entries()) {
      modal(`Importing ${i + 1} of ${files.length}`, h('p', {}, f.name), h('p', { class: 'muted' }, 'Reading it and working out what it is…'));
      try { results.push(await uploadForImport(f)); } catch (e) { results.push({ file: f.name, error: e.message }); }
    }
    try { PROFILE = await api('/profile'); renderCountdown(); } catch {}
    go(current); // refresh the screen underneath with the new data
    const ok = results.filter(r => !r.error).length;
    modal(ok === results.length ? 'Import complete' : ok ? 'Import finished with problems' : 'Nothing was imported', ...results.map(r => r.error
      ? h('div', { class: 'card', style: { background: 'var(--panel-2)', marginBottom: '10px' }, role: 'alert' }, h('b', {}, r.file), h('div', { class: 'bad' }, r.error))
      : h('div', { class: 'card import-result', 'data-kind': r.kind, style: { background: 'var(--panel-2)', marginBottom: '10px' } }, h('b', {}, `${r.file} `), h('span', { class: 'tag' }, KIND_LABEL[r.kind] || r.kind),
        h('div', { class: 'muted', style: { fontSize: '12px' } }, `Detected: ${r.detected}`), REPORT_LIST[r.kind]?.(r.report))));
    if (ok) toast(`Imported ${ok} file${ok === 1 ? '' : 's'}`);
  } finally { importing = false; }
}

function importDataCard() {
  const pick = h('input', { type: 'file', multiple: true, id: 'import-pick', style: { display: 'none' }, onchange: e => { importFiles([...e.target.files]); e.target.value = ''; } });
  return h('div', { class: 'card c12', id: 'import-data' }, h('h2', {}, 'Import data'),
    h('p', { class: 'muted', style: { marginTop: 0 } }, 'Drag files from your computer onto this window, on any screen, and Ascend works out what each one is from its contents (not its name). You can drop several at once.'),
    h('ul', { style: { paddingLeft: '18px', margin: '6px 0' } },
      h('li', {}, h('b', {}, 'Command Center .html'), ': your day-by-day plan, coach and full-length scores.'),
      h('li', {}, h('b', {}, 'Q Tracker .xlsx'), ': every logged question (needs the “Question Review” sheet).'),
      h('li', {}, h('b', {}, 'Anki .apkg or .colpkg'), ': cards and full review history, read-only, deduplicated with AnkiConnect. If a package from a recent Anki version cannot be read, export again with “Support older Anki versions” ticked.'),
      h('li', {}, h('b', {}, 'Anki text export .txt / .csv'), ': front/back flashcards only (these files hold no review history).'),
      h('li', {}, h('b', {}, 'Photo or screenshot .jpg / .png'), ': Claude on this computer reads it (your sign-in, no API key). Flashcards or term/definition lists import as cards; any other text is saved as a new note in your vault Inbox.')),
    h('p', { class: 'muted', style: { fontSize: '12px' } }, 'Re-importing is safe: nothing is duplicated. Imports never change Anki, and vault notes are never overwritten. Anything else you drop is refused with a message saying what it looks like.'),
    h('div', { class: 'row' }, h('button', { class: 'primary', onclick: () => pick.click() }, 'Choose files…'), pick, h('span', { class: 'muted', style: { fontSize: '12px' } }, 'or just drop them anywhere')));
}

// ---------- Help center ----------
VIEWS.help = async () => {
  const q = h('input', { placeholder: 'Search help…', 'aria-label': 'Search help', oninput: () => draw() }), list = h('div', {});
  const draw = () => { const f = q.value.toLowerCase(); list.replaceChildren(...Object.entries(INFO).filter(([, [t, b]]) => !f || (t + b).toLowerCase().includes(f)).map(([, [t, b]]) => h('div', { class: 'card', style: { marginBottom: '10px' } }, h('h2', {}, t), h('p', { class: 'muted', style: { margin: 0 } }, b)))); };
  draw();
  return page('Help Center', null, 'Every metric and feature, explained.', h('div', { class: 'row', style: { marginBottom: '14px' } }, h('div', { class: 'grow' }, q), h('button', { class: 'primary', onclick: () => startTour(0) }, 'Start guided tour')),
    h('div', { class: 'card', style: { marginBottom: '10px' } }, h('h2', {}, 'Keyboard'), h('p', { class: 'muted', style: { margin: 0 } }, 'Ctrl+/ open tutor · Esc close panels · Enter send in tutor, Shift+Enter newline')), list);
};

// ---------- Guided tour ----------
const TOUR = [
  ['countdown', 'Exam countdown', 'Always visible. Set your exam date and target in Settings.', 'dashboard'],
  ['nav-session', 'Today', 'Your plan for today, rebuilt from your data with a reason for every task.', 'dashboard'],
  ['tutor', 'AI tutor', 'Ask anything from any screen. It knows where you are and what you struggle with.', 'dashboard'],
  ['nav-questions', 'Question Lab', 'Log every practice question with confidence. This is what makes the system smart.', 'dashboard'],
  ['nav-missed', 'Past problems', 'Your stats and what you said on every question. Misses still to fix sit in the queue below.', 'dashboard'],
  ['nav-anki', 'Anki', 'Sync review history to measure real retention.', 'dashboard'],
  ['nav-strategies', 'Strategies', 'Timing, advice and your own notes per section. The Dashboard shows Your arsenal: resources, expiry countdowns and derived progress.', 'dashboard'],
  ['nav-obsidian', 'Obsidian', 'Your permanent knowledge vault, searchable by you and the tutor.', 'dashboard'],
  ['pomodoro', 'Focus timer', 'Run focus blocks; completed ones count toward your streak.', 'dashboard'],
  ['nav-settings', 'Settings', 'Exam date, study hours, resources, theme, coach, AI (Claude login), backups.', 'dashboard'],
];
function startTour(i) {
  const root = $('#tour');
  const ob = PROFILE.onboarding || {};
  const end = async (completed) => { root.replaceChildren(); await api('/profile', { method: 'PUT', body: { onboarding: { ...ob, tour: completed ? 'done' : 'skipped', tour_step: i } } }).then(p => (PROFILE = p)).catch(() => {}); };
  if (i >= TOUR.length) return end(true);
  const [sel, title, text] = TOUR[i];
  const target = document.querySelector(`[data-tour="${sel}"]`);
  if (!target || !target.offsetParent) return startTour(i + 1);
  const r = target.getBoundingClientRect();
  const pop = h('div', { class: 'tour-pop', role: 'dialog', 'aria-label': title, style: { top: `${Math.min(innerHeight - 180, Math.max(10, r.top))}px`, left: `${r.right + 316 < innerWidth ? r.right + 14 : Math.max(10, r.left - 314)}px` } },
    h('div', { class: 'muted', style: { fontSize: '11px' } }, `${i + 1} of ${TOUR.length}`), h('h2', {}, title), h('p', { style: { margin: '0 0 12px' } }, text),
    h('div', { class: 'row between' }, h('button', { class: 'ghost', onclick: () => end(false) }, 'Skip tour'),
      h('div', { class: 'row' }, i ? h('button', { onclick: () => startTour(i - 1) }, 'Back') : null, h('button', { class: 'primary', onclick: () => startTour(i + 1) }, i === TOUR.length - 1 ? 'Finish' : 'Next'))));
  root.replaceChildren(h('div', { class: 'tour-hl', style: { top: `${r.top - 4}px`, left: `${r.left - 4}px`, width: `${r.width + 8}px`, height: `${r.height + 8}px` } }), pop);
  pop.querySelector('button.primary').focus();
}

// ---------- Pomodoro ----------
const pomo = { presets: [[25, 5], [50, 10], [90, 15]], preset: 0, phase: 'idle', end: 0, started: null, interruptions: 0, timer: null };
function renderPomo() {
  const el = $('#pomo'), [f, b] = pomo.presets[pomo.preset];
  const left = pomo.phase === 'idle' ? f * 60 : Math.max(0, Math.round((pomo.end - Date.now()) / 1000));
  el.replaceChildren(h('div', { class: 'row between' }, h('span', { class: 'muted', style: { fontSize: '12px' } }, pomo.phase === 'break' ? 'Break: stand up, look far away' : pomo.phase === 'focus' ? 'Focus' : 'Focus timer'), info('pomodoro')),
    h('div', { class: 'time' }, `${String(Math.floor(left / 60)).padStart(2, '0')}:${String(left % 60).padStart(2, '0')}`),
    pomo.phase === 'idle' ? h('div', { class: 'row' }, h('select', { style: { width: 'auto', padding: '4px' }, 'aria-label': 'Interval', onchange: e => { pomo.preset = +e.target.value; renderPomo(); } },
      pomo.presets.map(([a, c], i) => h('option', { value: i, selected: i === pomo.preset }, `${a}/${c}`))), h('button', { class: 'primary', onclick: startFocus }, 'Start'))
      : h('div', { class: 'row' }, pomo.phase === 'focus' ? h('button', { onclick: () => { pomo.interruptions++; toast(`Interruption noted (${pomo.interruptions})`); } }, '+ Interrupt') : null, h('button', { onclick: () => stopFocus(false) }, 'Stop')));
}
function startFocus() { pomo.phase = 'focus'; pomo.started = new Date().toISOString(); pomo.interruptions = 0; pomo.end = Date.now() + pomo.presets[pomo.preset][0] * 60000; pomo.timer = setInterval(tick, 1000); renderPomo(); }
async function stopFocus(completed) {
  clearInterval(pomo.timer);
  if (pomo.phase === 'focus' && pomo.started) await api('/sessions', { method: 'POST', body: { started_at: pomo.started, ended_at: new Date().toISOString(), kind: 'focus', planned_minutes: pomo.presets[pomo.preset][0], interruptions: pomo.interruptions, completed } }).catch(fail);
  pomo.phase = 'idle'; pomo.started = null; renderPomo();
}
async function tick() {
  if (Date.now() < pomo.end) { // update only the clock so buttons are not rebuilt under the cursor
    const t = $('#pomo .time'), left = Math.max(0, Math.round((pomo.end - Date.now()) / 1000));
    if (t) { t.textContent = `${String(Math.floor(left / 60)).padStart(2, '0')}:${String(left % 60).padStart(2, '0')}`; return; }
    return renderPomo();
  }
  if (pomo.phase === 'focus') { await stopFocus(true); toast('Focus block done. Take the break away from screens.'); pomo.phase = 'break'; pomo.end = Date.now() + pomo.presets[pomo.preset][1] * 60000; pomo.timer = setInterval(tick, 1000); }
  else { clearInterval(pomo.timer); pomo.phase = 'idle'; toast('Break over'); }
  renderPomo();
}

// ---------- auto-update banner ----------
async function installUpdate(btn) {
  if (btn) { btn.disabled = true; btn.textContent = 'Downloading…'; }
  try { await api('/update/install', { method: 'POST' }); toast('Update downloaded. Installing now: the app will close and reopen.'); }
  catch (e) { if (btn) { btn.disabled = false; btn.textContent = 'Update now'; } fail(e); }
}
// One-click update: the ⟳ next to the title. Spins while it checks, downloads and restarts.
async function quickUpdate(btn) {
  if (btn.classList.contains('spin')) return;
  btn.classList.add('spin');
  const stop = msg => { btn.classList.remove('spin'); if (msg) toast(msg); };
  try {
    const u = await api('/update/check', { method: 'POST' });
    if (u.status === 'current') return stop(`Up to date (${u.latest || u.version || 'latest'}).`);
    if (u.status === 'unsupported') return stop('Updating from here works in the installed app only.');
    if (u.status === 'error') return stop('Update failed: ' + u.error);
    if (u.status === 'available') {
      await api('/update/install', { method: 'POST' });
      toast(`Installing ${u.latest}. The app will close and reopen by itself.`);
      return;
    }
    if (u.status === 'ready') {
      await api('/restart', { method: 'POST' });
      toast(`Restarting into ${u.latest}…`);
      setTimeout(() => location.reload(), 4000);
      return;
    }
    stop('Update status: ' + u.status);
  } catch (e) { stop(); fail(e); }
}
async function watchUpdate() {
  for (let i = 0; i < 40; i++) {
    let u; try { u = await api('/update'); } catch { return; }
    if (u.status === 'ready') {
      document.body.append(h('div', { class: 'update-banner', role: 'status' }, `MCAT Ascend ${u.latest} is downloaded. Restart to use it.`,
        h('button', { class: 'primary', onclick: async () => { await api('/restart', { method: 'POST' }).catch(fail); toast('Restarting…'); setTimeout(() => location.reload(), 4000); } }, 'Restart now')));
      return;
    }
    if (u.status === 'available' && u.url) {
      document.body.append(h('div', { class: 'update-banner', role: 'status' }, `MCAT Ascend ${u.latest} is available.`,
        h('button', { class: 'primary', onclick: e => installUpdate(e.target) }, 'Update now')));
      return;
    }
    if (!['checking', 'downloading', 'idle'].includes(u.status)) return;
    await new Promise(r => setTimeout(r, 15000));
  }
}

// ---------- theme & boot ----------
function applyTheme() {
  const r = document.documentElement;
  if (PROFILE.theme === 'system') r.removeAttribute('data-theme'); else r.dataset.theme = PROFILE.theme;
  if (PROFILE.accent && !['#5e8bff', '#3b6cf6'].includes(PROFILE.accent.toLowerCase())) r.style.setProperty('--accent', PROFILE.accent); else r.style.removeProperty('--accent');
}
(async function boot() {
  try {
    [PROFILE, META] = await Promise.all([api('/profile'), api('/meta')]);
    const cur = await api('/curriculum');
    CONCEPTS = cur.flatMap(t => t.concepts.map(c => ({ ...c, topic_name: t.name })));
  } catch (e) { $('#main').replaceChildren(h('div', { class: 'card' }, h('h2', {}, 'Cannot reach the local engine'), h('p', {}, e.message))); return; }
  applyTheme(); renderPomo(); watchUpdate(); document.getElementById("update-btn")?.addEventListener("click", e => quickUpdate(e.currentTarget)); startNotifications();
  await go(location.hash.slice(1) || 'session');
  if (!PROFILE.onboarding?.tour) setTimeout(() => startTour(0), 400);
})();

// ---------- guided session ----------
// The timer is a timestamp (endsAt while running, pausedLeft while paused), independent of the view:
// list edits, re-renders and page changes never stop it. SESS.key is the step being viewed, SESS.tkey the step being timed.
const SESS = { i: 0, mute: false, key: null, draft: {}, tkey: null, title: '', total: 0, endsAt: null, pausedLeft: null, over: false, started: null, paint: null };
window.SESS = SESS; // exposed for e2e
// The timer is kept in localStorage so a reload does not lose it. A paused or expired one older than 12 hours is dropped.
const TIMER_KEY = 'sess-timer', TIMER_FIELDS = ['tkey', 'title', 'total', 'endsAt', 'pausedLeft', 'over', 'started'];
let timerSaved = null;
function persistTimer() {
  const now = SESS.tkey ? JSON.stringify(Object.fromEntries(TIMER_FIELDS.map(k => [k, SESS[k]]))) : null;
  if (now === timerSaved) return; // an idle second tab never writes over the one running a timer
  timerSaved = now;
  try { now ? localStorage.setItem(TIMER_KEY, now) : localStorage.removeItem(TIMER_KEY); } catch {}
}
try {
  const o = JSON.parse(localStorage.getItem(TIMER_KEY));
  if (o?.tkey && (o.endsAt > Date.now() || Date.now() - Date.parse(o.started) < 12 * 3600e3)) { for (const k of TIMER_FIELDS) SESS[k] = o[k]; SESS.key = o.tkey; persistTimer(); }
  else localStorage.removeItem(TIMER_KEY);
} catch {}
addEventListener('pagehide', persistTimer);
// Another tab changed the timer: follow it, and do not write our old copy back over it.
function adoptTimer(raw) {
  let o = null; try { o = JSON.parse(raw); } catch {}
  for (const k of TIMER_FIELDS) SESS[k] = o?.[k] ?? (k === 'title' ? '' : k === 'total' ? 0 : k === 'over' ? false : null);
  timerSaved = o?.tkey ? raw : null;
  if (!SESS.endsAt) setFocus(false);
  SESS.paint?.(); updateMini();
}
addEventListener('storage', e => { if (e.key === TIMER_KEY || e.key === null) adoptTimer(e.key ? e.newValue : null); });
const speak = text => { try { if (SESS.mute || !('speechSynthesis' in window)) return; speechSynthesis.cancel(); speechSynthesis.speak(new SpeechSynthesisUtterance(text)); } catch {} };
const sessLeft = () => SESS.endsAt ? Math.max(0, Math.ceil((SESS.endsAt - Date.now()) / 1000)) : SESS.pausedLeft || 0;
function startTimer(st, total, left = total) {
  if (SESS.tkey !== st.key) SESS.started = null;
  Object.assign(SESS, { tkey: st.key, title: st.title, total, endsAt: Date.now() + left * 1000, pausedLeft: null, over: false });
  SESS.started ||= new Date().toISOString();
}
function clearTimer() { Object.assign(SESS, { tkey: null, title: '', total: 0, endsAt: null, pausedLeft: null, over: false, started: null }); persistTimer(); setFocus(false); updateMini(); }
function updateMini() {
  const el = $('#mini-timer'); if (!el) return;
  el.hidden = !SESS.tkey || (current === 'session' && SESS.key === SESS.tkey);
  if (el.hidden) return;
  el.querySelector('.mini-title').textContent = SESS.title;
  el.querySelector('.mini-time').textContent = SESS.over ? 'Time!' : `${SESS.endsAt ? '' : '⏸ '}${fmtClock(sessLeft())}`;
}
function sessTick() {
  if (SESS.endsAt && Date.now() >= SESS.endsAt) {
    // a tab that missed the change must not end a timer another tab has since paused or replaced
    let raw = null, o = null; try { raw = localStorage.getItem(TIMER_KEY); o = JSON.parse(raw); } catch {}
    if (o && (o.started !== SESS.started || (!o.over && !o.endsAt))) return adoptTimer(raw);
    SESS.endsAt = null; SESS.pausedLeft = 0; SESS.over = true; setFocus(false);
    if (current !== 'session') toast(`Time: ${SESS.title}`);
    speak('Time. Finished, keep going, or move on?');
  }
  persistTimer(); SESS.paint?.(); updateMini();
}
setInterval(sessTick, 250);
$('#mini-open').onclick = e => { e.preventDefault(); SESS.key = SESS.tkey; go('session'); };
$('#mini-stop').onclick = () => { clearTimer(); SESS.paint?.(); };

// ---- list row gestures (pointer events) ----
function undoToast(msg, undo) {
  document.querySelector('.undo-toast')?.remove();
  let used = false; // a double click must not undo twice
  const el = h('div', { class: 'undo-toast', role: 'status', 'data-testid': 'undo-toast' }, h('span', {}, msg),
    h('button', { onclick: async () => { if (used) return; used = true; el.remove(); try { await undo(); } catch (er) { fail(er); } } }, 'Undo'));
  document.body.append(el); setTimeout(() => el.remove(), 7000);
}
const closeRowMenu = () => document.querySelector('.row-menu')?.remove();
document.addEventListener('pointerdown', e => { if (!e.target.closest?.('.row-menu')) closeRowMenu(); }, true);
document.addEventListener('keydown', e => { if (e.key === 'Escape') closeRowMenu(); });
let wheelLock = 0; // trackpad momentum keeps firing after a row is gone; it must not delete the next one
function rowGestures(row, handle, { onDelete, onEdit, onDrop, moveItem, onMoved }) {
  let held = false; // true once a drag or swipe happened, so the click that follows is ignored
  const release = () => setTimeout(() => (held = false), 0);
  const track = (move, up) => {
    const end = e => { removeEventListener('pointermove', move); removeEventListener('pointerup', end); removeEventListener('pointercancel', end); up(e.type === 'pointercancel'); };
    addEventListener('pointermove', move); addEventListener('pointerup', end); addEventListener('pointercancel', end);
  };
  handle.addEventListener('contextmenu', e => e.preventDefault());
  handle.addEventListener('pointerdown', e => {
    if (e.button) return;
    e.preventDefault(); held = false;
    const x = e.clientX, y = e.clientY; let dragging = false;
    const hold = setTimeout(() => { dragging = held = true; row.classList.add('dragging'); closeRowMenu(); }, 250);
    track(ev => {
      if (!dragging) { if (Math.hypot(ev.clientX - x, ev.clientY - y) > 8) { clearTimeout(hold); held = true; } return; }
      const list = row.parentNode, others = [...list.querySelectorAll('.sess-row')].filter(r => r !== row);
      const before = others.find(r => { const b = r.getBoundingClientRect(); return ev.clientY < b.top + b.height / 2; });
      const ref = before || list.querySelector('.nchk-add');
      if (row.nextElementSibling !== ref) list.insertBefore(row, ref);
    }, cancelled => {
      clearTimeout(hold); row.classList.remove('dragging'); release();
      if (dragging && !cancelled) onDrop([...row.parentNode.querySelectorAll('.sess-row')].map(r => r.dataset.key));
    });
  });
  handle.addEventListener('click', () => {
    if (held) return;
    closeRowMenu();
    const menu = h('div', { class: 'row-menu', role: 'menu' },
      onEdit ? h('button', { role: 'menuitem', onclick: () => { menu.remove(); onEdit(); } }, 'Edit') : null,
      h('button', { role: 'menuitem', class: 'bad', onclick: () => { menu.remove(); onDelete(); } }, 'Delete'),
      moveItem ? movePicker(moveItem, onMoved) : null);
    row.append(menu); menu.querySelector('button').focus({ preventScroll: true });
  });
  const slide = dx => { row.style.transform = dx < 0 ? `translateX(${dx}px)` : ''; row.classList.toggle('swiping', dx < -80); };
  row.addEventListener('dragstart', e => e.preventDefault());
  row.addEventListener('click', e => { if (held && e.target !== handle) { e.preventDefault(); e.stopPropagation(); } }, true);
  row.addEventListener('pointerdown', e => {
    if (e.button || e.target.closest('input, .handle, .row-menu') || e.target === document.activeElement) return; // focused text = selecting, not swiping
    const x = e.clientX, y = e.clientY; let swiping = false, dead = false, dx = 0;
    held = false;
    track(ev => {
      if (dead) return;
      dx = ev.clientX - x; const dy = ev.clientY - y;
      if (!swiping) {
        if (Math.abs(dy) > 10 && Math.abs(dy) > Math.abs(dx)) dead = true;
        else if (dx < -10 && Math.abs(dx) > Math.abs(dy)) { swiping = held = true; if (row.contains(document.activeElement)) document.activeElement.blur(); row.classList.add('swipe-on'); }
        else return;
      }
      if (swiping) { getSelection().removeAllRanges(); slide(dx); }
    }, cancelled => {
      if (!swiping) return;
      release(); row.classList.remove('swipe-on');
      if (!cancelled && dx < -80) onDelete(); else slide(0);
    });
  });
  let acc = 0, idle;
  row.addEventListener('wheel', e => {
    if (Math.abs(e.deltaX) <= Math.abs(e.deltaY)) return;
    e.preventDefault();
    if (Date.now() < wheelLock) { wheelLock = Date.now() + 250; return; }
    acc = Math.max(0, acc + e.deltaX); slide(-acc); clearTimeout(idle);
    if (acc > 80) { acc = 0; wheelLock = Date.now() + 250; onDelete(); }
    else idle = setTimeout(() => { acc = 0; slide(0); }, 200);
  }, { passive: false });
}

// Rows with no record behind them (Anki, breaks, reflection) cannot be deleted from the database, so "delete" hides them for that day.
const hiddenKeys = date => { try { return JSON.parse(localStorage.getItem('sess-hidden-' + date) || '[]'); } catch { return []; } };
const saveHidden = (date, keys) => { try { localStorage.setItem('sess-hidden-' + date, JSON.stringify(keys)); } catch {} };
async function planRows() { const p = await api('/plan/today'); return { today: p?.today || [], all: [...(p?.today || []), ...(p?.rollovers || [])] }; }
async function deleteStep(date, x) {
  if (x.source === 'mission' && x.ref_id) {
    await api('/mission/task/' + x.ref_id, { method: 'DELETE' });
    if (SESS.key === x.key) SESS.key = null;
    await go(current);
    return undoToast(`Deleted: ${x.title}`, async () => { await api('/mission/task/' + x.ref_id, { method: 'PUT', body: { removed: false } }); await go(current); });
  }
  if (x.source !== 'plan' || !x.ref_id) {
    saveHidden(date, [...new Set([...hiddenKeys(date), x.key])]);
    if (SESS.key === x.key) SESS.key = null;
    await go(current);
    return undoToast(`Hidden for today: ${x.title}`, async () => { saveHidden(date, hiddenKeys(date).filter(k => k !== x.key)); await go(current); });
  }
  const { all } = await planRows();
  const row = all.find(i => i.id === x.ref_id);
  if (!row) return go(current);
  const same = all.filter(i => i.date === row.date).sort((a, b) => a.idx - b.idx), at = same.findIndex(i => i.id === row.id);
  await api('/plan/item/' + row.id, { method: 'DELETE' });
  if (SESS.key === x.key) SESS.key = null;
  await go(current);
  undoToast(`Deleted: ${row.label}`, async () => {
    const n = await api('/plan/item', { method: 'POST', body: { date: row.date, label: row.label, cat: row.cat, after: same[at - 1]?.id ?? null, from: row.id } });
    if (row.date === date) await api('/plan/reorder', { method: 'PUT', body: { date, ids: same.map(i => i.id === row.id ? n.id : i.id) } });
    const key = `plan:${n.id}`; // the restored item has a new id: carry its saved position and timer over
    try { const o = JSON.parse(localStorage.getItem('sess-order-' + date) || '[]'); localStorage.setItem('sess-order-' + date, JSON.stringify(o.map(k => k === x.key ? key : k))); } catch {}
    if (SESS.tkey === x.key) SESS.tkey = key;
    await go(current);
  });
}
// Writes the dragged order into the plan too: today's plan rows trade places among their own slots.
async function savePlanOrder(date, keys) {
  const ids = keys.filter(k => k.startsWith('plan:')).map(k => +k.slice(5));
  const { today } = await planRows();
  const rows = today.filter(i => i.date === date).sort((a, b) => a.idx - b.idx);
  const queue = ids.filter(id => rows.some(r => r.id === id));
  if (queue.length < 2) return;
  const moved = new Set(queue);
  await api('/plan/reorder', { method: 'PUT', body: { date, ids: rows.map(r => moved.has(r.id) ? queue.shift() : r.id) } });
}
// Where each session stage sends you. Coming back to #session resumes the same step and remaining time.
const STAGE_LINKS = {
  anki: [['anki', 'Anki']],
  read: [['curriculum', 'Curriculum'], ['videos', 'Videos'], ['tutor', 'AI Tutor']],
  uworld: [['missed', 'Question review'], ['drill', 'Drill']],
  review: [['missed', 'Question review']],
  reflect: [['reports', 'Reports']],
  start: [['plan', 'Plan Re-optimizer']],
};
const confetti = (x, y) => {
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const cols = ['#5b8def', '#3ecf8e', '#f5a623', '#e85d75', '#a78bfa'];
  for (let i = 0; i < 36; i++) {
    const p = h('i', { class: 'confetti' }); const a = Math.random() * Math.PI * 2, d = 60 + Math.random() * 120;
    p.style.cssText = `left:${x}px;top:${y}px;background:${cols[i % 5]};--dx:${Math.cos(a) * d}px;--dy:${Math.sin(a) * d - 60}px;--r:${Math.random() * 720}deg`;
    document.body.append(p); setTimeout(() => p.remove(), 1100);
  }
};
// Top miss tags from the last 7 days, from stored records only.
async function weekErrorsCard() {
  const w = await api('/errors/week');
  return h('div', { class: 'card', style: { marginTop: '16px' }, 'data-testid': 'week-errors' }, h('h2', {}, "This week's top error types"),
    w.tags.length ? w.tags.map(t => h('div', { style: { marginBottom: '8px' } },
      h('div', { class: 'row between' }, h('b', {}, catLabel(t.category)), h('span', { class: 'muted' }, `${t.count} miss${t.count === 1 ? '' : 'es'}`)),
      ...t.takeaways.map(x => h('div', { class: 'why' }, x))))
      : h('div', { class: 'empty' }, 'No tagged misses this week'),
    w.needs_reason ? h('a', { href: '#missed', 'data-testid': 'week-needs-reason' }, `${w.needs_reason} miss${w.needs_reason === 1 ? ' needs' : 'es need'} your reason`) : null);
}
const sessOrder = (date, steps) => {
  let o = []; try { o = JSON.parse(localStorage.getItem('sess-order-' + date) || '[]'); } catch {}
  const pos = k => { const i = o.indexOf(k); return i < 0 ? 1e6 : i; };
  return steps.map((x, i) => [x, i]).sort((p, q) => (pos(p[0].key) - pos(q[0].key)) || (p[1] - q[1])).map(p => p[0]);
};
const saveOrder = (date, steps) => { try { localStorage.setItem('sess-order-' + date, JSON.stringify(steps.map(x => x.key))); } catch {} };
const setFocus = on => document.body.classList.toggle('focus-mode', on);
let addingItem = false; // kept outside the view: a re-render makes a new input while the first add is still going
// End-of-day reflection: saved as you type, with the past few listed under it.
const reflection = { chain: Promise.resolve(), flush: null };
addEventListener('pagehide', () => reflection.flush?.(true));
function reflectionBox(data) {
  data.saved ??= data.body;
  let timer;
  const status = h('span', { class: 'muted small', role: 'status', 'data-testid': 'reflect-status' }, data.body ? (data.body === data.saved ? 'Saved' : 'Saving…') : '');
  const put = body => api('/reflection', { method: 'PUT', body: { date: data.date, body }, keepalive: true });
  const save = leaving => {
    clearTimeout(timer);
    const body = data.body;
    if (body === data.saved) return reflection.chain;
    data.saved = body;
    const done = () => { if (data.body === body) status.textContent = 'Saved'; };
    const failed = er => { data.saved = null; status.textContent = 'Not saved'; fail(er); };
    // one save after another, so an older text never lands on top of a newer one; a closing page cannot wait
    return (reflection.chain = (leaving === true ? put(body) : reflection.chain.then(() => put(body))).then(done, failed));
  };
  reflection.flush = save;
  const ta = h('textarea', { rows: 3, maxlength: 4000, 'aria-label': 'Reflection', 'data-testid': 'reflect-text', placeholder: 'What went wrong today, what to fix tomorrow.',
    oninput: () => { data.body = ta.value; status.textContent = 'Saving…'; clearTimeout(timer); timer = setTimeout(save, 600); }, onblur: () => save() }, data.body);
  return h('div', {}, ta, status,
    data.history.length ? h('details', { 'data-testid': 'reflect-history' }, h('summary', {}, `Past reflections (${data.history.length})`),
      data.history.map(x => h('div', { style: { marginTop: '6px' } }, h('b', {}, fmtDate(x.date)), h('div', { class: 'why', style: { whiteSpace: 'pre-wrap' } }, x.body)))) : null);
}
VIEWS.session = async () => {
  const s = await api('/session/today');
  openMissed = s.open_missed; renderNav();
  const hidden = hiddenKeys(s.date);
  s.steps = sessOrder(s.date, s.steps);
  const allSteps = s.steps.slice();
  s.steps = allSteps.filter(x => !hidden.includes(x.key));
  if (hidden.length) {
    s.total_minutes = s.steps.reduce((a, x) => a + (x.minutes || 0), 0);
    const hours = Math.round(s.total_minutes / 6) / 10;
    for (const x of s.steps) if (x.source === 'start') x.script = x.script.replace(/about [\d.]+ hours?/, `about ${hours} hour${hours === 1 ? '' : 's'}`);
  }
  await reflection.flush?.();
  const reflect = await api('/reflection?date=' + s.date);
  const checklist = await checklistBlock(!s.steps.length);
  const weekErrors = await weekErrorsCard();
  if (!s.steps.length) { SESS.paint = null; SESS.key = null; }
  if (!s.steps.length) return page("Today's session", null, 'Nothing scheduled today. Add items below or import a plan in Plan Re-optimizer.', weekErrors, ...checklist);
  if (SESS.date !== s.date) { SESS.date = s.date; SESS.key = s.steps.some(x => x.key === SESS.tkey) ? SESS.tkey : null; SESS.i = Math.max(0, s.steps.findIndex(x => !x.done)); }
  if (SESS.key) { const k = s.steps.findIndex(x => x.key === SESS.key); if (k >= 0) SESS.i = k; }
  SESS.i = Math.max(0, Math.min(SESS.i, s.steps.length - 1));
  const wrap = h('div', {});
  const persistOrder = () => saveOrder(s.date, [...s.steps, ...allSteps.filter(x => !s.steps.includes(x))]);
  const R = 54, C = 2 * Math.PI * R;
  const finish = async (st, ev) => {
    if (st.source === 'plan' && st.ref_id) await api('/plan/item/' + st.ref_id, { method: 'PUT', body: { done: true } });
    if (st.source === 'mission' && st.ref_id) await api('/mission/task/' + st.ref_id, { method: 'PUT', body: { done: true } });
    if (SESS.started && st.key === SESS.tkey && st.source !== 'break') await api('/sessions', { method: 'POST', body: { started_at: SESS.started, ended_at: new Date().toISOString(), kind: 'focus', planned_minutes: st.minutes, interruptions: 0, completed: true, task: st.title } }).catch(() => {});
    if (st.key === SESS.tkey) clearTimer();
    st.done = true;
    const r = ev?.target?.getBoundingClientRect?.(); confetti(r ? r.left + r.width / 2 : innerWidth / 2, r ? r.top : innerHeight / 2);
  };
  const render = () => {
    const st = s.steps[SESS.i];
    SESS.key = st.key;
    const mine = () => SESS.tkey === st.key;
    const total = () => mine() ? SESS.total : SESS.draft[st.key] ?? st.minutes * 60;
    setFocus(mine() && !!SESS.endsAt);
    const ring = h('div', { class: 'ring' });
    ring.innerHTML = `<svg viewBox="0 0 120 120"><circle cx="60" cy="60" r="${R}" class="ring-bg"/></svg>`;
    const svg = ring.firstChild; const fg = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
    Object.entries({ cx: 60, cy: 60, r: R, class: 'ring-fg' }).forEach(([k, v]) => fg.setAttribute(k, v)); svg.append(fg);
    const clock = h('div', { class: 'ring-clock', 'data-testid': 'session-clock' }); ring.append(clock);
    const paint = () => {
      const t = total(), left = mine() ? sessLeft() : t;
      fg.style.strokeDasharray = C; fg.style.strokeDashoffset = C * (1 - Math.min(1, 1 - left / t)); clock.textContent = fmtClock(left);
      startBtn.textContent = mine() && SESS.endsAt ? 'Pause' : mine() && left > 0 && left < t ? 'Resume' : 'Start';
      choices.hidden = !(mine() && SESS.over);
    };
    const mins = h('input', { type: 'number', min: 1, max: 240, value: Math.round(total() / 60), class: 'mins', 'aria-label': 'Minutes', 'data-testid': 'session-minutes',
      onchange: e => { const sec = Math.max(1, +e.target.value || 1) * 60; SESS.draft[st.key] = sec;
        if (mine()) { SESS.total = sec; SESS.over = false; if (SESS.endsAt) SESS.endsAt = Date.now() + sec * 1000; else SESS.pausedLeft = sec; } paint(); } });
    const choices = h('div', { class: 'row choices', 'data-testid': 'session-choices' },
      h('button', { class: 'primary', onclick: async e => { try { await finish(st, e); next(); } catch (er) { fail(er); } } }, '✓ Finished'),
      h('button', { onclick: () => { startTimer(st, Math.max(1, +mins.value || 5) * 60); render(); } }, 'Keep working'),
      h('button', { 'data-testid': 'session-later', onclick: () => { if (mine()) clearTimer(); const [x] = s.steps.splice(SESS.i, 1); s.steps.push(x); persistOrder(); SESS.key = null; render(); toast('Moved to the bottom'); } }, 'Move on, come back later'));
    const startBtn = h('button', { class: 'primary big-btn', 'data-testid': 'session-start', onclick: () => {
      if (mine() && SESS.endsAt) { SESS.pausedLeft = sessLeft(); SESS.endsAt = null; setFocus(false); }
      else { startTimer(st, total(), mine() && !SESS.over && SESS.pausedLeft > 0 ? SESS.pausedLeft : total()); setFocus(true); }
      paint();
    } });
    paint();
    SESS.paint = () => { if (clock.isConnected) paint(); };
    const next = () => { SESS.i = Math.max(0, s.steps.findIndex(x => !x.done)); render(); }; // always the top unfinished item
    const links = (STAGE_LINKS[st.stage] || []).filter(([v]) => VIEWS[v]);
    const doneCount = s.steps.filter(x => x.done).length;
    const list = h('div', { class: 'sess-list', 'data-testid': 'session-list' }, s.steps.map((x, k) => {
      const isPlan = x.source === 'plan' && x.ref_id, isTask = x.source === 'mission' && x.ref_id, editable = isPlan || isTask;
      const url = isTask ? '/mission/task/' + x.ref_id : '/plan/item/' + x.ref_id;
      const record = async body => { try { await api(url, { method: 'PUT', body }); go(current); } catch (er) { fail(er); } };
      const num = (value, name, key) => h('input', { type: 'number', min: 0, step: 1, value: value ?? '', 'aria-label': name, 'data-testid': 'amt-' + key, onchange: e => record({ [key]: e.target.value === '' ? null : +e.target.value }) });
      const amounts = !editable ? null : h('span', { class: 'amt muted' }, 'did ', num(x.actual, `Amount done for ${x.title}`, 'actual'),
        isTask ? [' of ', num(x.planned, `Planned amount for ${x.title}`, 'question_count')] : x.planned != null ? ` of ${x.planned}` : null);
      const rename = async label => {
        const t = label.trim(); if (!t || t === x.title) return false;
        try { await api(url, { method: 'PUT', body: isTask ? { title: t } : { label: t } }); x.title = t; if (SESS.tkey === x.key) SESS.title = t; return true; } catch (er) { fail(er); return false; }
      };
      const text = editable && !x.done ? h('span', { class: 'nchk-txt', contenteditable: 'true', spellcheck: 'true', 'data-testid': 'sess-edit',
        onkeydown: e => { if (e.key === 'Enter') { e.preventDefault(); e.target.blur(); addBelow(x); } else if (e.key === 'Escape') { e.target.textContent = x.title; e.target.blur(); } },
        onblur: async e => { const t = e.target.textContent.trim(); if (!t) { e.target.textContent = x.title; return; } await rename(t); } }, x.title)
        : h('button', { class: 'linkish', onclick: () => { SESS.i = k; render(); } }, x.title);
      const del = () => { persistOrder(); deleteStep(s.date, x).catch(fail); };
      const edit = !editable ? null : async () => {
        if (!x.done) { text.focus(); const r = document.createRange(); r.selectNodeContents(text); r.collapse(false); getSelection().removeAllRanges(); getSelection().addRange(r); return; }
        const t = prompt('Rename item', x.title); if (t != null && await rename(t)) go(current);
      };
      const handle = h('button', { class: 'handle', title: 'Hold and drag to reorder, click for options', 'aria-label': `Options for ${x.title}` }, '☰');
      const row = h('div', { class: 'sess-row' + (k === SESS.i ? ' active' : '') + (x.done ? ' done' : ''), 'data-key': x.key },
        h('input', { type: 'checkbox', checked: !!x.done, disabled: !!x.done && !editable, 'aria-label': `Mark ${x.title} done`, onchange: async e => { try { if (!e.target.checked) return record({ done: false }); await finish(x, e); if (x === st) next(); else render(); } catch (er) { fail(er); } } }),
        h('div', {}, text, x.rollover ? h('div', { class: 'why' }, 'carried over') : null, x.reason ? h('div', { class: 'why' }, h('b', {}, 'Why: '), x.reason) : null),
        amounts,
        h('span', { class: 'muted' }, `${x.minutes}m`),
        handle);
      // plan rows can be moved to another day; a carried-over row still belongs to its original date
      const moveItem = isPlan ? { id: x.ref_id, date: x.date, label: x.title } : null;
      rowGestures(row, handle, { onDelete: del, onEdit: edit, moveItem, onMoved: () => { if (SESS.key === x.key) SESS.key = null; if (SESS.tkey === x.key) clearTimer(); }, onDrop: keys => {
        s.steps.sort((a, b) => keys.indexOf(a.key) - keys.indexOf(b.key));
        SESS.i = Math.max(0, s.steps.findIndex(y => !y.done)); // the focus card and timer follow the top unfinished item
        if (SESS.tkey && SESS.tkey !== s.steps[SESS.i].key && !SESS.endsAt) clearTimer(); // a paused timer for another item resets
        persistOrder(); render();
        savePlanOrder(s.date, keys).catch(fail);
      } });
      return row;
    }), h('input', { class: 'nchk-add', 'data-testid': 'sess-add', placeholder: '+ Add item (Enter to save)',
      onkeydown: async e => {
        if (e.key !== 'Enter' || !e.target.value.trim() || addingItem) return;
        const input = e.target, label = input.value.trim(); addingItem = true; input.disabled = true;
        try { await api('/plan/item', { method: 'POST', body: { date: s.date, label } }); input.value = ''; SESS.addFocus = true; await go(current); }
        catch (er) { input.disabled = false; fail(er); }
        finally { addingItem = false; }
      } }));
    const addBelow = () => document.querySelector('[data-testid=sess-add]')?.focus();
    wrap.replaceChildren(
      h('div', { class: 'card focus-card focus-keep', 'data-testid': 'session-step' },
        ring,
        h('div', { class: 'focus-body' },
          h('p', { class: 'muted small' }, `Step ${SESS.i + 1} of ${s.steps.length} · ${doneCount} done · `, s.stage_labels?.[st.stage] || st.stage, st.rollover ? ' · carried over' : ''),
          h('h2', {}, st.done ? '✓ ' : '', st.title),
          h('p', { class: 'script' }, st.script),
          h('div', { class: 'row' }, startBtn, h('label', { class: 'muted small' }, mins, ' min'),
            h('button', { class: 'ghost', 'data-testid': 'session-done', onclick: async e => { try { if (!st.done) await finish(st, e); next(); } catch (er) { fail(er); } } }, st.done ? 'Next' : 'Done'),
            h('button', { class: 'ghost', disabled: SESS.i === s.steps.length - 1, onclick: () => { SESS.i++; render(); } }, 'Skip →'),
            h('button', { class: 'ghost', title: 'Read aloud', onclick: () => speak(st.script) }, '🔊')),
          choices,
          links.length ? h('div', { class: 'row', 'data-testid': 'session-links' }, h('span', { class: 'muted small' }, 'Open:'), ...links.map(([v, label]) => h('a', { href: '#' + v, class: 'tag' }, label))) : null,
          st.stage === 'reflect' || st.source === 'reflect' ? reflectionBox(reflect) : null)),
      h('div', { class: 'card focus-keep' }, h('div', { class: 'row between' }, h('h3', {}, `Today's list · ${doneCount}/${s.steps.length} · ${s.total_minutes} min`, info('mission')),
        h('button', { class: 'ghost', onclick: async () => { saveHidden(s.date, hiddenKeys(s.date).filter(k => !k.startsWith('task:'))); await api('/mission/regenerate', { method: 'POST' }); toast('Mission rebuilt from latest data'); go(current); } }, 'Regenerate')), list));
    updateMini();
  };
  render();
  if (SESS.addFocus) { SESS.addFocus = false; setTimeout(() => document.querySelector('[data-testid=sess-add]')?.focus(), 50); }
  return page("Today's session", null, `${s.date}${s.rest ? ' · rest day' : ''}. Set the time, press Start, stay on the task.`, wrap, weekErrors, ...checklist);
};
