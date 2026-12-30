// MCAT Ascend side panel. Reads the active page (all frames) while open and adapts: question pages pre-fill the log,
// suggest the concept, and give the tutor full context. Nothing read from the page is stored unless you log/save it.
import { readPage, probePage, skeletonPage } from './reader.js';
import { readResultsPage } from './tablereader.js';

const $ = id => document.getElementById(id);
const SITES = [
  [/uworld\.com$/, 'uworld', 'UWorld'], [/aamc\.org$/, 'aamc', 'AAMC'], [/mcatofficialprep\.org$/, 'aamc', 'AAMC'], [/blueprintprep\.com$/, 'blueprint', 'Blueprint'],
  [/jackwestin\.com$/, 'jackwestin', 'Jack Westin'], [/khanacademy\.org$/, 'khan', 'Khan Academy'], [/kaptest\.com$/, 'kaplan', 'Kaplan'],
  [/princetonreview\.com$/, 'princeton', 'Princeton Review'],
];
const KIND_LABEL = { question: 'Question', 'passage-question': 'Passage question', article: 'Article', page: 'Page' };
let cfg = { key: '', port: 4317 }, concepts = [];
let page = { source: 'other', label: '—', snap: null, sig: '', guesses: [] };
const pick = { result: '0', conf: '3', mine: '', keyans: '' };
let userTouched = {}; // never overwrite a field the user edited
let q = { start: Date.now(), answeredAt: null, cardRequested: false }; // per-question timer + card state

const toast = (m, kind = '') => { const t = $('toast'); t.textContent = m; t.className = 'show ' + kind; clearTimeout(toast.t); toast.t = setTimeout(() => (t.className = ''), 2800); };
const base = () => `http://127.0.0.1:${cfg.port}`;
async function api(path, opts = {}) {
  const r = await fetch(base() + '/api' + path, { ...opts, headers: { 'content-type': 'application/json', 'x-ascend-token': cfg.key },
    body: opts.body ? JSON.stringify(opts.body) : undefined });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
  return j;
}
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
const setStatus = (cls, text) => { $('status').className = 'status ' + cls; $('status').querySelector('b').textContent = text; };

// ---------- self-update: the app ships this extension; when the app is newer, reload from its folder ----------
const cmpVer = (a, b) => { const x = String(a).split('.').map(Number), y = String(b).split('.').map(Number); for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) - (y[i] || 0); return 0; };
async function maybeSelfUpdate(info) {
  const mine = chrome.runtime.getManifest().version;
  const banner = $('extupdate');
  if (!info?.version || cmpVer(info.version, mine) <= 0) { banner.hidden = true; return false; }
  const { lastReloadFor } = await chrome.storage.local.get('lastReloadFor');
  if (lastReloadFor !== info.version) {           // first time we see this app version: reload from disk
    await chrome.storage.local.set({ lastReloadFor: info.version });
    chrome.runtime.reload();
    return true;
  }
  // already reloaded once and still older: Chrome is loading this extension from a different folder
  banner.hidden = false;
  $('extupdatepath').textContent = info.extension_dir || 'the MCAT Ascend Data\\extension folder';
  $('extupdateopen').onclick = () => api('/ext/open-folder', { method: 'POST' }).catch(e => toast('Could not open the folder: ' + e.message, 'bad'));
  return false;
}

// ---------- connection ----------
async function connect() {
  try {
    const info = await api('/ext/info');
    if (await maybeSelfUpdate(info)) return;
    setStatus('ok', 'Connected');
    $('setup').hidden = true; $('ui').hidden = false;
    loadConcepts(); refreshAnki(); refreshToday(); scan(true);
  } catch (e) {
    const wrongKey = /token|401/i.test(e.message);
    setStatus('bad', wrongKey ? 'Wrong key' : 'App closed');
    $('setupwhy').innerHTML = wrongKey
      ? 'That key didn’t work. Copy it again from <b>Settings → Browser extension</b> in the app.'
      : 'Open MCAT Ascend on this computer, then go to <b>Settings → Browser extension</b> and copy the key.';
    $('setup').hidden = false; $('ui').hidden = true;
  }
}
async function loadConcepts() {
  try {
    const topics = await api('/curriculum');
    concepts = topics.flatMap(t => t.concepts.map(c => ({ id: c.id, label: `${c.name} (${t.id})` })));
    $('concepts').replaceChildren(...concepts.map(c => Object.assign(document.createElement('option'), { value: c.label })));
  } catch {}
}
async function refreshAnki() {
  try {
    const a = await api('/anki');
    $('ankiinfo').textContent = a.connected ? `Anki · ${a.total} cards · ${a.due_today} due${a.retention_30d != null ? ` · ${Math.round(a.retention_30d * 100)}% retention` : ''}` : 'Anki not synced yet. Open Anki with the AnkiConnect add-on.';
  } catch {}
}
async function refreshToday() {
  try {
    const p = await api('/plan/today'); if (!p) return;
    $('today').hidden = false;
    $('todaylabel').textContent = `Today · ${(p.day.type || 'Plan').replace(/\s+—.*/, '')}`;
    $('todaycount').textContent = `${p.done}/${p.total}`;
    $('todaybar').style.width = `${Math.round(p.frac * 100)}%`;
  } catch {}
}

// ---------- reading the page ----------
function mergeFrames(results) {
  const snaps = results.map(r => r.result).filter(Boolean);
  if (!snaps.length) return null;
  const rank = s => ({ 'passage-question': 3, question: 2, article: 1, page: 0 }[s.kind] * 1e6 + s.length);
  const best = snaps.sort((a, b) => rank(b) - rank(a))[0];
  const top = snaps.find(s => !s.frame) || best;
  const merged = { ...best, url: top.url, title: top.title, host: top.host, selection: snaps.map(s => s.selection).find(Boolean) || '' };
  // passage often lives in a sibling frame: take another frame's passage, else the longest choice-less text block of another frame
  if (merged.stem && !merged.passage) {
    const others = snaps.filter(s => s !== best);
    merged.passage = others.map(s => s.passage).filter(Boolean).sort((a, b) => b.length - a.length)[0]
      || others.filter(s => !Object.keys(s.choices || {}).length && (s.text || '').length >= 600).map(s => s.text).sort((a, b) => b.length - a.length)[0]?.slice(0, 12000) || null;
    if (merged.passage && merged.kind === 'question') merged.kind = 'passage-question';
  }
  // choices can sit in a different frame than the best-ranked one (stem/passage frame): never lose them
  const richest = snaps.map(x => x.choices || {}).sort((a, b) => Object.keys(b).length - Object.keys(a).length)[0] || {};
  if (Object.keys(richest).length > Object.keys(merged.choices || {}).length) {
    const from = snaps.find(x => x.choices === richest);
    merged.choices = richest;
    for (const k of ['stem', 'chosen', 'correct', 'verdict', 'marks']) if (merged[k] == null || merged[k] === '' || k === 'marks') merged[k] = from[k] ?? merged[k];
  }
  const union = (k, cap, total) => { const out = []; let n = 0; for (const x of snaps.flatMap(s => s[k] || [])) { if (out.includes(x) || out.length >= cap || (total && n + x.length > total)) continue; out.push(x); n += x.length + 1; } return out; };
  merged.figures = union('figures', 40, 3000);
  merged.images = []; for (const im of snaps.flatMap(x => x.images || [])) if (merged.images.length < 3 && !merged.images.some(o => o.src && o.src === im.src)) merged.images.push(im);
  merged.highlights = union('highlights', 30);
  merged.struck = [...new Set(snaps.flatMap(s => s.struck || []))].sort();
  for (const k of ['timeSpent', 'difficulty', 'confidence', 'contentCategory', 'foundationalConcept', 'skill', 'subject']) if (merged[k] == null) merged[k] = snaps.map(s => s[k]).find(v => v != null && v !== '') ?? merged[k];
  return merged;
}
let probeSig = null, scanning = false, rescan = null;
async function scan(force = false) {
  if (scanning) { rescan = rescan || force; return; } // never overlap; remember that another pass (forced?) was asked for
  scanning = true;
  try { await scanOnce(force); } finally { scanning = false; }
  if (rescan != null) { const f = rescan; rescan = null; scan(f); }
}
async function scanOnce(force) {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.url || !/^https?:/.test(tab.url)) { probeSig = null; renderPage(null, 'Open a web page to read it'); return; }
  let snap = null;
  try {
    // Cheap signature first (URL, text length, checked/selected count, selection length per frame): full parse only when it changed.
    const probes = (await chrome.scripting.executeScript({ target: { tabId: tab.id, allFrames: true }, func: probePage })).map(r => r.result).filter(Boolean);
    if (!force && probes.length && probes.every(p => p.vis === 'hidden')) return; // tab hidden (minimized window): nothing can have changed for the user
    const ps = probes.map(p => [p.url, p.len, p.state, p.sel, p.title].join('~')).join('||');
    if (!force && ps === probeSig && page.snap) return;
    probeSig = ps;
    snap = mergeFrames(await chrome.scripting.executeScript({ target: { tabId: tab.id, allFrames: true }, func: readPage }));
  } catch { probeSig = null; renderPage(null, 'This page can’t be read by extensions'); return; }
  if (!snap) return;
  const sig = [snap.url, snap.kind, snap.length, snap.chosen, snap.correct, snap.verdict, snap.qid, snap.selection.length].join('|');
  if (!force && sig === page.sig) return;
  // A question's identity: its id, else its stem, else its choice texts. Qbanks often keep one URL for a whole block,
  // so a change in any of these (or the URL) is a new question. Without any fingerprint, fall back to the URL alone.
  const fp = x => x ? (x.qid || x.stem || Object.values(x.choices || {}).join('|') || '') : '';
  const newQuestion = !page.snap || page.snap.url !== snap.url || (fp(snap) !== fp(page.snap) && (!!fp(snap) || !!fp(page.snap)));
  const m = SITES.find(([re]) => re.test(snap.host));
  if (newQuestion) stashQuestion(page.snap); // save the question being left, before `page` points at the new one
  page = { ...page, snap, sig, source: m ? m[1] : 'other', label: m ? m[2] : snap.host };
  if (newQuestion) { page.qtok = (page.qtok || 0) + 1; userTouched = {}; page.guesses = []; for (const id of ['mine', 'keyans']) setLetter(id, ''); for (const id of ['result', 'conf']) setSeg(id, ''); q = { start: Date.now(), answeredAt: null, cardRequested: false }; clearAuto(); $('reason').value = ''; $('cardpicks').textContent = ''; $('explain').value = ''; $('rule').value = ''; $('expfb').hidden = true; $('skipexp').hidden = true; $('logq').textContent = 'Log attempt'; $('pathint').hidden = true; if (!restoreQuestion(snap)) guessConcept(); }
  if (snap.chosen && !q.answeredAt) q.answeredAt = Date.now();
  renderPage(snap);
  autofill(snap);
  // AI notes wait for the student's own reasoning: they are drafted only after Enter in "My reasoning"
}
// Leaving a question (switching tabs) and coming back should not wipe what you typed: keep a draft per question.
const keepFields = () => [...AUTO_FIELDS, 'reason', 'explain', 'rule'];
const drafts = new Map();
function questionKey(s) { return s ? (s.qid ? `${s.host}#${s.qid}` : s.stem ? `${s.url}#${s.stem.slice(0, 300)}` : null) : null; }
function stashQuestion(s) {
  const k = questionKey(s); if (!k) return;
  drafts.delete(k);
  drafts.set(k, { q, userTouched, guesses: page.guesses, values: Object.fromEntries(keepFields().map(id => [id, $(id).value])),
    auto: keepFields().filter(id => $(id).classList.contains('auto')), expfb: $('expfb').hidden ? null : $('expfb').innerHTML,
    skipexp: !$('skipexp').hidden, logq: $('logq').textContent });
  while (drafts.size > 40) drafts.delete(drafts.keys().next().value);
}
function restoreQuestion(s) {
  const d = drafts.get(questionKey(s)); if (!d) return false;
  q = d.q; userTouched = d.userTouched; page.guesses = d.guesses;
  for (const id of keepFields()) { $(id).value = d.values[id] ?? ''; $(id).classList.toggle('auto', d.auto.includes(id)); }
  if (d.expfb != null) { $('expfb').innerHTML = d.expfb; $('expfb').hidden = false; }
  $('skipexp').hidden = !d.skipexp; $('logq').textContent = d.logq;
  return true;
}
async function guessConcept() {
  const s = page.snap, tok = page.qtok; if (!s) return;
  const hint = [s.subject, s.system, s.topic, ...(s.breadcrumb || [])].filter(Boolean).join(' ');
  const text = s.stem ? [hint, s.passage, s.stem, ...Object.values(s.choices)].filter(Boolean).join('\n') : s.text;
  let g; try { g = await api('/concept/guess', { method: 'POST', body: { text: text.slice(0, 8000) } }); } catch { g = []; }
  if (page.qtok !== tok) return; // the question changed while guessing: drop the stale answer
  page.guesses = g; renderPage(page.snap); autofill(page.snap);
}

function renderPage(s, msg) {
  $('site').textContent = s ? page.label : '—';
  const kind = $('kind'), box = $('detected');
  if (!s) { kind.className = 'kind'; kind.textContent = msg || ''; box.replaceChildren(); $('actions').hidden = true; return; }
  kind.className = 'kind live'; kind.textContent = `${KIND_LABEL[s.kind]}${s.position ? ` · ${s.position}` : ''}`;
  const facts = el('div', 'facts');
  const n = Object.keys(s.choices).length;
  if (n) facts.append(el('span', 'fact', `${n} choices`));
  if (s.qid) facts.append(el('span', 'fact', `ID ${s.qid}`));
  if (s.chosen) facts.append(el('span', 'fact' + (s.correct ? (s.chosen === s.correct ? ' good' : ' bad') : ''), `You: ${s.chosen}`));
  if (s.correct) facts.append(el('span', 'fact good', `Correct: ${s.correct}`));
  
  for (const g of page.guesses.slice(0, 2)) {
    const c = el('span', 'fact concept', `◆ ${g.name}${g.subject ? ` · ${g.subject}${g.chapter ? ` › ${g.chapter}` : ''}` : ''}`); c.title = 'Use this concept in the log';
    c.onclick = () => { const x = concepts.find(k => k.id === g.id); if (x) { $('concept').value = x.label; userTouched.concept = true; toast('Concept set'); } };
    facts.append(c);
  }
  const parts = [];
  if (s.stem) parts.push(el('p', 'stem', s.stem));
  else if (s.kind === 'article') parts.push(el('p', 'stem', s.title));
  box.replaceChildren(...parts, facts);
  $('actions').hidden = false;
  renderDetail(s);
  $('whywrong').hidden = !(s.chosen && s.correct && s.chosen !== s.correct);
  const sel = $('selection');
  sel.hidden = !s.selection; sel.textContent = s.selection ? `Highlighted: ${s.selection}` : '';
}

// What the reader saw, for the user to check. Shown only; nothing here is sent anywhere or saved.
function renderDetail(s) {
  const d = $('detail'), body = $('detailbody');
  const letters = Object.keys(s.choices || {});
  if (!letters.length && !s.explanation) { d.hidden = true; body.replaceChildren(); return; }
  d.hidden = false;
  const rows = letters.map(l => {
    const m = s.marks?.[l] || {};
    const isRight = s.correct === l, isMine = s.chosen === l;
    const r = el('div', 'row' + (isRight ? ' is-correct' : isMine && s.correct ? ' is-wrong' : ''));
    r.append(el('b', '', l), el('span', '', s.choices[l]));
    const tags = [isMine ? 'your pick' : '', isRight ? 'correct' : ''].filter(Boolean).join(', ');
    if (tags) r.lastChild.append(el('span', 'mark', tags));
    return r;
  });
  const parts = [...rows];
  if (s.explanation) parts.push(el('div', 'expl', s.explanation));
  const det = s.detection || {};
  const how = [det.choices && `choices: ${det.choices}`, det.correct && `correct: ${det.correct}`, det.chosen && `yours: ${det.chosen}`, det.stem && `stem: ${det.stem}`, det.explanation && `explanation: ${det.explanation}`].filter(Boolean).join(' · ');
  if (how) parts.push(el('div', 'meta', `Found via ${how}`));
  const lab = [s.timeSpent != null && `time ${s.timeSpent}s`, s.difficulty && `difficulty ${s.difficulty}`, s.confidence && `confidence ${s.confidence}`, s.contentCategory && `category ${s.contentCategory}`,
    s.foundationalConcept && `foundational concept ${s.foundationalConcept}`, s.skill && `skill ${s.skill}`, s.figures?.length && `${s.figures.length} figure/table item${s.figures.length > 1 ? 's' : ''}`,
    s.highlights?.length && `${s.highlights.length} highlight${s.highlights.length > 1 ? 's' : ''}`, s.struck?.length && `crossed out ${s.struck.join(', ')}`].filter(Boolean).join(' · ');
  if (lab) parts.push(el('div', 'meta', `Also detected: ${lab}`));
  if (s.breadcrumb?.length) parts.push(el('div', 'meta', s.breadcrumb.join(' › ')));
  body.replaceChildren(...parts);
}

function setLetter(id, v) { pick[id] = v || ''; for (const x of $(id).children) x.classList.toggle('on', x.dataset.v === pick[id]); }
const AUTO_FIELDS = ['qid', 'subject', 'concept', 'secs', 'tags', 'front', 'back', 'gap', 'aamc', 'move528', 'qtype', 'aloc', 'wherenote'];
function clearAuto() { for (const id of AUTO_FIELDS) { $(id).classList.remove('auto'); if (!userTouched[id] && id !== 'tags') $(id).value = ''; } }
function fill(id, value) { if (userTouched[id] || value == null || value === '') return; if ($(id).value !== String(value)) { $(id).value = value; } $(id).classList.add('auto'); }
// Subject: the page's own label wins (CARS / section names), else the top concept guess's subject.
function guessSubject(s, guesses) {
  const lab = `${s?.contentCategory || ''} ${s?.topic || ''} ${s?.section || ''}`;
  if (/\bcars\b|critical analysis/i.test(lab)) return 'cars';
  const map = [[/organic|orgo/i, 'orgo'], [/biochem/i, 'biochem'], [/physic/i, 'physics'], [/chem/i, 'genchem'], [/psych/i, 'psych'], [/sociol/i, 'soc'], [/biolog/i, 'bio']];
  for (const [re, id] of map) if (re.test(lab)) return id;
  return guesses?.[0]?.subject_id && guesses[0].subject_id !== 'reasoning' ? guesses[0].subject_id : null;
}
function autofill(s) {
  if (!s) return;
  if (s.chosen && !userTouched.mine) setLetter('mine', s.chosen);
  if (s.correct && !userTouched.keyans) setLetter('keyans', s.correct);
  if (!userTouched.result) { if (s.chosen && s.correct) setSeg('result', s.chosen === s.correct ? '1' : '0'); else if (s.verdict) setSeg('result', s.verdict === 'right' ? '1' : '0'); }
  if (s.flagged && !userTouched.conf) setSeg('conf', '2'); // you flagged it on the qbank: treat as unsure
  fill('qid', s.qid);
  if (page.guesses[0]) { const x = concepts.find(k => k.id === page.guesses[0].id); if (x) fill('concept', x.label); }
  const subj = guessSubject(s, page.guesses);
  if (subj) fill('subject', [...$('subject').options].find(o => o.value.startsWith(subj + '|'))?.value);
  // time: the page's own "time spent" wins; otherwise the panel's timer from question shown → answer picked
  const measured = q.answeredAt ? Math.round((q.answeredAt - q.start) / 1000) : null;
  fill('secs', s.timeSpent ?? (measured && measured >= 3 && measured < 3 * 3600 ? measured : null));
  // confidence / difficulty / category shown on the page: only when the page says so, and never over what the student set
  if (s.confidence && !userTouched.conf) { const c = /guess/i.test(s.confidence) ? '1' : /unsure|not (very )?sure|low|somewhat/i.test(s.confidence) ? '2' : /sure|high|confident|certain/i.test(s.confidence) ? '3' : null; if (c) setSeg('conf', c); }
  const slug = v => v && /^[\w. -]{1,14}$/.test(v) ? v.toLowerCase().replace(/[\s.]+/g, '-') : null;
  const tags = [page.guesses[0]?.id, page.source !== 'other' ? page.source : null, s.chosen && s.correct && s.chosen !== s.correct ? 'missed' : null, slug(s.difficulty), slug(s.contentCategory)].filter(Boolean);
  if (tags.length) fill('tags', tags.join(' '));
  if (s.selection) { if (!userTouched.front && !$('front').value) fill('front', s.selection.slice(0, 400)); } // your highlight wins over a drafted card
  else if (s.stem && (s.correct || s.hasExplanation) && !q.cardRequested && !userTouched.front && !userTouched.back) q.cardP = suggestCard(s);
}
async function suggestCard(s) {
  q.cardRequested = true;
  $('cardhint').textContent = 'Drafting a card from this question…';
  try {
    const c = await api('/cards/suggest', { method: 'POST', body: { stem: s.stem, choices: s.choices, correct: s.correct, explanation: s.explanation,
      concept: page.guesses[0]?.name, allow_ai: $('sendpage').checked } });
    if (page.snap?.stem !== s.stem) return; // question changed meanwhile
    fill('front', c.front); fill('back', c.back);
    $('cardhint').textContent = c.source === 'ai' ? 'Drafted by the AI from this question. Edit before adding.' : 'Drafted from the page. Edit before adding.';
  } catch { $('cardhint').textContent = ''; }
}

// ---------- page context for the tutor ----------
// Priority order, so a long explanation is what gets cut: stem+choices, chosen/correct, passage, figures, highlights, crossed-out choices, page fields, explanation.
function pageContext(max = 12000) {
  const s = page.snap; if (!s) return null;
  if (s.stem || Object.keys(s.choices || {}).length) {
    const chosen = pick.mine || s.chosen, correct = pick.keyans || s.correct;
    let out = [s.stem && `Question: ${s.stem}`, ...Object.entries(s.choices || {}).map(([k, v]) => `${k}. ${v}`),
      chosen ? `Student chose: ${chosen}` : 'Student choice: not recorded', correct && `Correct answer: ${correct}`].filter(Boolean).join('\n').slice(0, max);
    const small = [
      s.figures?.length && `Figures:\n${s.figures.join('\n')}`,
      s.highlights?.length && `Student highlighted: ${s.highlights.map(h => `"${h}"`).join('; ')}`,
      s.struck?.length && `Student crossed out: ${s.struck.join(', ')}`,
      (f => f.length && `Page details: ${f.join('; ')}`)([(s.subject || s.topic) && `topic ${[s.subject, s.system, s.topic].filter(Boolean).join(' / ')}`,
        s.timeSpent != null && `time spent ${s.timeSpent} s`, s.difficulty && `difficulty ${s.difficulty}`, s.confidence && `confidence ${s.confidence}`,
        s.contentCategory && `content category ${s.contentCategory}`, s.foundationalConcept && `foundational concept ${s.foundationalConcept}`, s.skill && `skill ${s.skill}`].filter(Boolean)),
    ].filter(Boolean);
    const add = (block, reserve = 0) => { const room = max - out.length - 1 - reserve; if (block && room >= Math.min(block.length, 80)) out += '\n' + block.slice(0, room); };
    if (s.passage) add(`Passage:\n${s.passage}`, small.reduce((n, x) => n + x.length + 1, 0));
    // later blocks take what is left, in order; the explanation is last and is the one that gets cut
    for (const b of small) add(b);
    if (s.explanation) add(`Explanation on page: ${s.explanation.slice(0, 2500)}`);
    return out.slice(0, max);
  }
  return `${s.title}\n\n${s.selection ? `Highlighted: ${s.selection}\n\n` : ''}${s.text}`.slice(0, max);
}
const QUICK = {
  teach: () => page.snap?.stem ? 'What is this question testing? Teach me the concept from ELI5 up to MCAT level, then tell me how to recognize this question type.' : 'Teach me the key MCAT concepts on this page, from ELI5 up to MCAT level.',
  wrong: () => `I picked ${pick.mine || page.snap.chosen} but the answer is ${pick.keyans || page.snap.correct}. Diagnose the specific misconception behind my choice, then teach the fix.`,
  distractors: () => 'Go through every answer choice: why the correct one is right, and exactly why each wrong one is tempting and wrong.',
  cards: () => 'Suggest 3 atomic Anki cards (front / back) that would prevent me from missing this again. Keep answers short.',
};

// ---------- actions ----------
async function addCard() {
  const b = $('addcard'); b.disabled = true; b.textContent = 'Adding…';
  try {
    const tags = $('tags').value.split(/[\s,]+/).filter(Boolean).map(t => t.replace(/[^\w:-]/g, ''));
    const r = await api('/anki/card', { method: 'POST', body: { front: $('front').value.trim(), back: $('back').value.trim(), tags: [...tags, page.source] } });
    if (r.added) { toast('Added to Anki', 'good'); $('front').value = ''; $('back').value = ''; userTouched.front = userTouched.back = true; $('cardhint').textContent = ''; setTimeout(refreshAnki, 2500); }
    else toast(`Not added: ${r.reason}`, 'bad');
  } catch (e) { toast(e.message, 'bad'); } finally { b.disabled = false; b.textContent = 'Add to Anki'; }
}
function setSeg(id, v) { pick[id] = v; for (const x of $(id).children) x.classList.toggle('on', x.dataset.v === v); }
function segmented(id, toggleable) {
  $(id).addEventListener('click', e => {
    const b = e.target.closest('button'); if (!b) return;
    userTouched[id] = true;
    setSeg(id, toggleable && pick[id] === b.dataset.v ? '' : b.dataset.v);
  });
}
function letters(id) {
  $(id).replaceChildren(...'ABCDE'.split('').map(l => { const b = document.createElement('button'); b.type = 'button'; b.textContent = l; b.dataset.v = l; return b; }));
  segmented(id, true);
}
// Your own notes plus the three short AI-drafted notes. This is the only free text that is stored with an attempt.
function composeNotes() {
  const parts = [['My reasoning', $('reason').value], ['Reasoning gap', $('gap').value], ['AAMC logic', $('aamc').value], ['528 move', $('move528').value]]
    .map(([k, v]) => [k, v.trim().slice(0, k === 'My reasoning' ? 1500 : 2500)]).filter(([, v]) => v);
  const ex = $('explain').value.trim(), rule = $('rule').value.trim();
  if (ex) parts.push([q.explainOk ? `Explained (approved, try ${q.explainTries})` : `Explained (NOT approved after ${q.explainTries || 0} tries)`, ex.slice(0, 1500)]);
  if (rule) parts.push(['Next time', rule.slice(0, 200)]);
  if (parts.length === 1 && parts[0][0] === 'My reasoning') return parts[0][1]; // unchanged format when only your own note exists
  return parts.map(([k, v]) => `${k}: ${v}`).join('\n');
}
// same names as the app (server/engine/errorTypes.js)
const TYPE_LABEL = { content_gap: 'Content gap', logic_reasoning: 'Logic / reasoning', passage_comprehension: 'Passage comprehension', question_comprehension: 'Question comprehension', equation_math: 'Equation / math', timing: 'Timing', carelessness: 'Carelessness' };
async function logQuestion() {
  const cur = q; // the page may move to another question while the request is out
  if (cur.sending) return;
  if (q.logged) return toast('Already logged this question', 'bad');
  if (pick.result !== '1' && pick.result !== '0') return toast('Set Result (right or wrong) first', 'bad');
  if (!['1','2','3'].includes(String(pick.conf))) return toast('Pick your confidence first (Guess, Unsure or Sure)', 'bad');
  if (!q.explainOk && !q.explainSkip) { $('explain').focus(); return toast('Explain it back and get it approved first', 'bad'); }
  const c = concepts.find(x => x.label === $('concept').value);
  if ($('concept').value && !c) return toast('Pick a concept from the list', 'bad');
  cur.sending = true; $('logq').disabled = $('skipexp').disabled = true;
  try {
    const body = { source: page.source, external_id: $('qid').value.trim() || undefined, concept_id: c?.id,
      correct: pick.result === '1', confidence: +pick.conf, seconds: +$('secs').value || undefined,
      my_answer: pick.mine || undefined, correct_answer: pick.keyans || undefined, reasoning: composeNotes() || undefined, guessed: pick.conf === '1' ? true : undefined, stem_note: q.summary || undefined,
      question_type: $('qtype').value || undefined, answer_loc: $('aloc').value || undefined, where_note: $('wherenote').value.trim() || undefined,
      topic_label: page.snap?.topic || undefined, section: $('subject').value.split('|')[1] || undefined };
    // one key per submit; a retry of the same thing after a failure keeps it, so it cannot be stored twice
    const same = JSON.stringify({ ...body, seconds: undefined });
    if (cur.sent?.same !== same) cur.sent = { same, key: crypto.randomUUID() };
    const r = await api('/attempts', { method: 'POST', body: { ...body, idem_key: cur.sent.key } });
    cur.logged = true;
    if (q !== cur) return toast('Logged', 'good');
    $('logq').textContent = 'Logged ✓';
    // a miss is typed from your own note; if the note doesn't say why, the app asks you there
    const why = r.needs_reason ? ' · needs your reason' : pick.result === '0' && r.categories?.length ? ` · ${r.categories.map(c => TYPE_LABEL[c] || c).join(', ')}` : '';
    toast(r.missed_id ? `Logged · sent to Missed Questions${why}` : 'Logged', 'good');
    // keep what was logged on screen; a new question resets the form
    const s = page.snap;
    if (s && s.chosen && s.correct && s.chosen !== s.correct && !q.cardsMade) { showTab('card'); genCards(); } // missed: draft cards for you to pick from
  } catch (e) { toast(e.message, 'bad'); }
  finally { cur.sending = false; $('logq').disabled = $('skipexp').disabled = false; }
}
// Figure images of the current page, fetched and shrunk by the service worker (memory only: never stored, never put in the context text).
// Returns { images, failed, error } and remembers a fully successful result for this page so follow-up questions do not download again.
let figCache = null;
async function figureImages() {
  const s = page.snap, want = s?.images || [];
  if (!want.length) return { images: [], failed: [] };
  const key = `${s.url}|${want.map(i => i.src || `${i.kind}@${i.x},${i.y},${i.w}x${i.h}`).join('|')}`;
  if (figCache?.key === key) return figCache.res;
  let res;
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    res = await chrome.runtime.sendMessage({ type: 'ascend:figures', images: want, tabId: tab?.id, windowId: tab?.windowId });
    if (!res || !Array.isArray(res.images)) throw new Error('no answer from the extension worker');
  } catch (e) { res = { images: [], failed: [`${want.length} figure(s): ${e.message}`] }; }
  figCache = res.failed.length ? null : { key, res };
  return res;
}
// One line telling the student whether the figure pictures reached the tutor. Empty when the page has none.
function figureNote(fig, server) {
  const bits = [];
  if (fig?.failed?.length) bits.push(`could not read ${fig.failed.length} figure image(s) (${fig.failed.join('; ').slice(0, 200)})`);
  if (server && server.attached && !server.sent) bits.push(`the tutor could not use the image${server.attached > 1 ? 's' : ''} (${String(server.error || 'unknown error').slice(0, 160)})`);
  return bits.length ? `Figure not sent: ${bits.join('; ')}. Answered from the page text only.` : '';
}
// Streams one tutor reply. onText gets the text so far. Throws on server/stream errors. `images` = [{media_type,data}] figure pictures.
async function streamTutor(question, ctx, onText, onAction, images = []) {
  const post = imgs => fetch(base() + '/api/tutor', { method: 'POST', headers: { 'content-type': 'application/json', 'x-ascend-token': cfg.key }, body: JSON.stringify({ question, context: ctx, ...(imgs.length ? { images: imgs } : {}), ...(ctx?.no_store ? { tools: false } : {}) }) });
  let r = await post(images), refused = null;
  if (!r.ok && images.length && [400, 413].includes(r.status)) { // the app refused the pictures (too big, wrong type): ask again with the text alone and say so
    refused = (await r.json().catch(() => ({}))).error || `HTTP ${r.status}`;
    r = await post([]);
  }
  if (!r.ok) throw new Error((await r.json()).error);
  const rd = r.body.getReader(), dec = new TextDecoder(); let buf = '', text = '', citations = null, figures = null;
  for (;;) {
    const { value, done } = await rd.read(); if (done) break;
    buf += dec.decode(value, { stream: true }); let i;
    while ((i = buf.indexOf('\n\n')) >= 0) {
      const ev = buf.slice(0, i); buf = buf.slice(i + 2);
      const type = /^event: (\w+)/m.exec(ev)?.[1], data = JSON.parse(/^data: (.*)$/m.exec(ev)?.[1] || 'null');
      if (type === 'text') { text += data; onText?.(text.replace(/```action[\s\S]*?```/g, '').replace(/```action[\s\S]*$/, '').trimEnd()); }
      if (type === 'action') onAction?.(data);
      if (type === 'error') throw new Error(data.error);
      if (type === 'done') { if (typeof data.text === 'string') { text = data.text; onText?.(text); } if (data.citations?.length) citations = data.citations; figures = data.figures || null; }
    }
  }
  if (refused) figures = { attached: images.length, sent: false, error: refused };
  return { text, citations, figures };
}
// A change the tutor proposed. Nothing happens until you press Apply; the server runs it once.
function actionCard(a) {
  const card = document.createElement('div'); card.className = 'meta';
  if (!a.id) { card.textContent = `Tutor suggests opening ${a.args?.view || 'a page'} in the app.`; return card; }
  const label = document.createElement('div'); label.textContent = a.label || a.tool;
  const ok = document.createElement('button'); ok.textContent = 'Apply';
  const no = document.createElement('button'); no.textContent = 'Dismiss';
  ok.onclick = async () => {
    ok.disabled = no.disabled = true;
    try {
      const r = await fetch(base() + `/api/tutor/action/${a.id}/confirm`, { method: 'POST', headers: { 'x-ascend-token': cfg.key } });
      const j = await r.json(); if (!r.ok) throw new Error(j.error);
      label.textContent = 'Done: ' + (a.label || a.tool); ok.remove(); no.remove(); toast('Applied', 'good');
    } catch (e) { ok.disabled = no.disabled = false; toast(e.message, 'bad'); }
  };
  no.onclick = () => card.remove();
  card.append(label);
  // What the change will remove, add or move, so nothing is applied blind.
  if (a.preview) for (const t of [a.preview.summary, ...(a.preview.lines || [])]) { const d = document.createElement('div'); d.textContent = t; card.append(d); }
  card.append(ok, no); return card;
}
// ---------- Screenshots you attach (button, paste, drop) ----------
// Sent with the next tutor or analyze call, ahead of page figures (server takes at most 3 images). Memory only, never stored.
const SHOT_MAX = 3;
let shots = [];
function renderShots() {
  const box = $('shots'); box.replaceChildren();
  shots.forEach((im, i) => {
    const w = document.createElement('span'); w.className = 'shot';
    const img = document.createElement('img'); img.src = `data:${im.media_type};base64,${im.data}`; img.alt = 'screenshot';
    const x = document.createElement('button'); x.textContent = '×'; x.title = 'Remove'; x.onclick = () => { shots.splice(i, 1); renderShots(); };
    w.append(img, x); box.append(w);
  });
}
function addShot(im) {
  if (shots.length >= SHOT_MAX) return toast(`At most ${SHOT_MAX} screenshots per question`, 'bad');
  shots.push(im); renderShots();
}
async function captureShot() {
  const b = $('shotbtn'); b.disabled = true;
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    const r = await chrome.runtime.sendMessage({ type: 'ascend:screenshot', windowId: tab?.windowId });
    if (!r?.image) throw new Error(r?.error || 'could not capture this tab');
    addShot(r.image);
  } catch (e) { toast(`Screenshot failed: ${e.message}. Try a screenshot (Cmd+Shift+4 on Mac, Win+Shift+S on Windows) and paste it here.`, 'bad'); }
  finally { b.disabled = false; }
}
async function addImageFile(file) {
  if (!file || !/^image\//.test(file.type)) return;
  const dataUrl = await new Promise((ok, no) => { const fr = new FileReader(); fr.onload = () => ok(fr.result); fr.onerror = () => no(fr.error); fr.readAsDataURL(file); });
  const r = await chrome.runtime.sendMessage({ type: 'ascend:shrink', dataUrl });
  if (!r?.image) return toast(`Could not read that image: ${r?.error || 'unknown error'}`, 'bad');
  addShot(r.image);
}
$('shotbtn').onclick = captureShot;
$('ask').addEventListener('paste', e => {
  const files = [...(e.clipboardData?.items || [])].filter(i => i.kind === 'file' && /^image\//.test(i.type)).map(i => i.getAsFile());
  if (files.length) { e.preventDefault(); files.forEach(addImageFile); }
});
$('ask').addEventListener('dragover', e => { if ([...(e.dataTransfer?.types || [])].includes('Files')) e.preventDefault(); });
$('ask').addEventListener('drop', e => {
  const files = [...(e.dataTransfer?.files || [])].filter(f => /^image\//.test(f.type));
  if (files.length) { e.preventDefault(); files.forEach(addImageFile); }
});
// Your screenshots first, then page figures, capped at the server's 3.
function withShots(fig) {
  if (!shots.length) return fig;
  const images = [...shots, ...fig.images].slice(0, 3);
  const dropped = shots.length + fig.images.length - images.length;
  return { ...fig, images, failed: dropped > 0 ? [...fig.failed, `${dropped} page figure(s) left out (3 images max)`] : fig.failed };
}

async function askTutor(question) {
  const q = (question ?? $('ask').value).trim(); if (!q) return;
  const out = $('answer'); out.className = 'answer'; out.textContent = 'Thinking…';
  const ctx = { screen: `browser: ${page.label}`, detail: page.snap?.title?.slice(0, 120) };
  let fig = { images: [], failed: [] };
  if ($('sendpage').checked) { const pc = pageContext(12000); if (pc) ctx.question = pc; }
  if (page.guesses[0]) ctx.concept_name = page.guesses[0].name;
  $('asktutor').disabled = true;
  try {
    if ($('sendpage').checked) { out.textContent = 'Reading figures…'; fig = await figureImages(); out.textContent = 'Thinking…'; }
    fig = withShots(fig);
    const r = await streamTutor(q, ctx, t => { out.textContent = t; out.scrollTop = out.scrollHeight; }, a => out.after(actionCard(a)), fig.images);
    const note = figureNote(fig, r.figures);
    if (note) out.append(Object.assign(document.createElement('div'), { className: 'meta', textContent: note }));
    if (r.citations) out.append(Object.assign(document.createElement('div'), { className: 'meta', textContent: 'From your vault: ' + r.citations.map(c => c.title).join(', ') }));
    if (question == null) $('ask').value = '';
    if (shots.length) { out.append(Object.assign(document.createElement('div'), { className: 'meta', textContent: `Sent ${shots.length} screenshot(s).` })); shots = []; renderShots(); }
  } catch (e) { out.textContent = e.message; } finally { $('asktutor').disabled = false; }
}

// ---------- AI analysis: reasoning gap / AAMC logic / 528 move ----------
// The page text goes to the local AI as context (same switch as the tutor). The reply is three short notes in the AI's own words;
// only those notes (and what you type) are ever stored, never the question or explanation.
const PACE_SEC = 95; // real MCAT pace: about 95 s per question (59 in 95 min; CARS 53 in 90 min)
const ANALYZE_PROMPT = `ANALYSIS_JSON You are an MCAT tutor who scored 528. Write for a student who needs it to click, not a summary. Reply with ONLY a JSON object with exactly these string keys, no markdown:
"gap": name the exact misstep. Say what I most likely thought, why that thought felt right, and the specific fact, cue or logic step that breaks it. If I picked a distractor, say what kind of trap it is (too extreme, true but does not answer the question, reversed relationship, out of scope, right concept wrong direction, etc). If I was right, say what I should double-check so it was not luck. If TIMING says I was slow, also name what ate the time;
"aamc_logic": three parts in this order. (1) The concept: name it and state the core rule precisely. (2) ELI5: explain the concept like I am 10, with one everyday analogy. (3) Apply it: walk from what the question gives, through the concept, to why the correct choice must be true, and in one clause each why every other choice fails;
"move_528": numbered steps (1) (2) (3) a 528 scorer takes on this exact item, in order, as a play-by-play. Each step says: what they DO (e.g. "Refer to the passage at paragraph 2, the sentence about X, to check Y"), what they are THINKING at that moment, and about how many seconds it takes. Every time they go back to the passage, use the phrase "Refer to the passage at ..." naming where (paragraph number, figure or table) and why they go there and not elsewhere. Say what they predict before reading the choices and which choices they kill and why. End with the total time and the one-line rule to remember. If TIMING says I was slow, compare my time to theirs and name the step where I lost it and the point at which to commit or flag and move on;
"q_type": exactly one of main_idea, detail, inference, function, strengthen_weaken, apply, tone_attitude, data_interpretation, experimental_design, calculation, recall;
"answer_loc": exactly one of question_stem, passage_intro, passage_middle, passage_conclusion, figure_or_table, methods, results, outside_knowledge: the part of the passage that practically gave the answer away (outside_knowledge if the passage did not);
"where_note": one short sentence saying where in the passage the answer was practically given and what cue there points to it, in your own words, no quoting;
"summary": the key facts of the question and passage I would need to recall it later (what was given, what was asked), paraphrased in at most 3 short sentences.
Be specific to this question, never generic advice like "read carefully". Plain language, no jargon without defining it. Use your own words. Do not quote or copy the question, the answer choices or the explanation verbatim; refer to choices by letter.`;
// only values that exist in the dropdown are accepted; anything else from the AI is dropped
function pick1(v, id) { return typeof v === 'string' && [...$(id).options].some(o => o.value && o.value === v.trim()) ? v.trim() : ''; }
function parseAnalysis(text) {
  const m = /\{[\s\S]*\}/.exec(text || ''); if (!m) return null;
  try {
    const j = JSON.parse(m[0]);
    const f = v => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, 2500) : '');
    const r = { gap: f(j.gap), aamc_logic: f(j.aamc_logic ?? j.aamc), move_528: f(j.move_528 ?? j.move), summary: f(j.summary),
      q_type: pick1(j.q_type, 'qtype'), answer_loc: pick1(j.answer_loc, 'aloc'), where_note: f(j.where_note).slice(0, 400) };
    return r.gap || r.aamc_logic || r.move_528 ? r : null;
  } catch { return null; }
}
$('reason').addEventListener('keydown', e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); analyze(); } });
async function analyze(auto) {
  const s = page.snap;
  if (!s || !(s.stem || s.passage || s.explanation || Object.keys(s.choices || {}).length || s.text)) return auto === true || toast('Open a question first', 'bad');
  if (!$('sendpage').checked) return toast('Turn on “Include this page” in the Tutor tab to let the AI read the question', 'bad');
  const myQ = q; // drafts belong to this question only
  const reason = $('reason').value.trim();
  if (!reason) { showTab('log'); $('reason').focus(); return toast('Write your reasoning first, then press Enter', 'bad'); }
  const secs = +$('secs').value || s.timeSpent || 0, slow = secs > PACE_SEC * 1.5;
  const timing = secs ? `TIMING: I took ${secs} s; target pace is about ${PACE_SEC} s. ${slow ? 'That is significantly slow and must be addressed.' : 'Pace was fine.'}` : '';
  const ctx = { no_store: true, screen: `browser: ${page.label}`, detail: s.title?.slice(0, 120), question: [timing, `Picked: ${pick.mine || s.chosen || '?'}; key: ${pick.keyans || s.correct || '?'}`, reason && `Student's own reasoning: ${reason.slice(0, 600)}`, pageContext(12000 - Math.min(reason.length, 600) - 200)].filter(Boolean).join('\n').slice(0, 12000) };
  if (page.guesses[0]) ctx.concept_name = page.guesses[0].name;
  const btns = [$('analyze'), $('analyzelog')]; btns.forEach(b => { b.disabled = true; });
  const old = $('analyze').textContent; $('analyze').textContent = 'Analyzing…';
  try {
    const fig = withShots(await figureImages());
    const sr = await streamTutor(ANALYZE_PROMPT, ctx, undefined, undefined, fig.images);
    const note = figureNote(fig, sr.figures); if (note) toast(note, 'bad');
    const r = parseAnalysis(sr.text);
    if (!r) throw new Error('The AI did not return the three notes. Try again.');
    if (q !== myQ || page.snap?.stem !== s.stem) return; // moved to another question meanwhile: drop the stale draft
    if (slow && !/\b(time|timing|seconds?|slow|pace)\b/i.test(r.move_528)) r.move_528 = `Timing: ${secs} s vs about ${PACE_SEC} s target. Decide faster: predict the answer first, eliminate, and if still stuck at ~${PACE_SEC} s pick the best remaining choice, flag it, and move on. ` + r.move_528;
    if (slow && !/\b(time|timing|seconds?|slow|pace)\b/i.test(r.gap)) r.gap = `Took ${secs} s (about ${Math.round(secs / PACE_SEC * 10) / 10}x target pace). ` + r.gap;
    fill('gap', r.gap); fill('aamc', r.aamc_logic); fill('move528', r.move_528); q.summary = r.summary;
    fill('qtype', r.q_type); fill('aloc', r.answer_loc); fill('wherenote', r.where_note); showPatternHint();
    toast(auto === true ? 'Notes drafted. Check them, then hit Log attempt' : 'Drafted: check and edit before logging', 'good');
  } catch (e) { toast(e.message, 'bad'); } finally { btns.forEach(b => { b.disabled = false; }); $('analyze').textContent = old; }
}

// Self-explanation gate: you explain, the AI grades against the page, you retry until nothing is missing.
const EXPLAIN_PROMPT = `EXPLAIN_GRADE You are a supportive MCAT tutor checking a student's self-explanation of the question on the page. Grade the core reasoning, not the wording. PASS if they show they get the key idea: why the correct answer is correct (tied to the passage or a principle) and what went wrong with their pick if they missed it. Short, informal, or imperfect wording is fine. Other choices only need a brief reason each; a missing or thin one is a nice-to-add, not a fail. FAIL only if the core idea is missing or wrong. When it fails, do not lecture or give the answer away: write 1 to 3 easier stepping-stone questions that walk them toward the idea one small step at a time, starting with something they can answer quickly (a definition, what the passage or figure shows, what a choice would predict). If this is attempt 3 or later, be generous: pass if they are close. Reply with ONLY JSON: {"pass": true|false, "missing": ["short point", ...], "hints": ["easier question", ...], "feedback": "one or two encouraging sentences"}`;
function parseVerdict(text) {
  const m = /\{[\s\S]*\}/.exec(text || ''); if (!m) return null;
  try {
    const j = JSON.parse(m[0]);
    const missing = Array.isArray(j.missing) ? j.missing.filter(x => typeof x === 'string' && x.trim()).map(x => x.trim().slice(0, 200)).slice(0, 8) : [];
    const hints = Array.isArray(j.hints) ? j.hints.filter(x => typeof x === 'string' && x.trim()).map(x => x.trim().slice(0, 240)).slice(0, 3) : [];
    return { pass: j.pass === true, missing, hints, feedback: typeof j.feedback === 'string' ? j.feedback.trim().slice(0, 600) : '' };
  } catch { return null; }
}
async function checkExplanation() {
  const s = page.snap, ex = $('explain').value.trim();
  if (!s || !(s.stem || s.passage || Object.keys(s.choices || {}).length || s.text)) return toast('Open a question first', 'bad');
  if (ex.length < 40) return toast('Write more: cover your pick, the key, and every other choice', 'bad');
  const myQ = q, btn = $('checkexp'); btn.disabled = true; btn.textContent = 'Checking…';
  const ctx = { no_store: true, screen: `browser: ${page.label}`, question: [`Attempt ${(q.explainTries || 0) + 1}`, `Student picked: ${pick.mine || '?'}; key: ${pick.keyans || '?'}`, `Student's explanation: ${ex.slice(0, 1500)}`, pageContext(12000 - Math.min(ex.length, 1500) - 80)].join('\n').slice(0, 12000) };
  try {
    const v = parseVerdict((await streamTutor(EXPLAIN_PROMPT, ctx)).text);
    if (!v) throw new Error('The AI did not return a verdict. Try again.');
    if (q !== myQ) return;
    q.explainTries = (q.explainTries || 0) + 1; q.explainOk = v.pass;
    const fb = $('expfb'); fb.hidden = false; fb.textContent = '';
    fb.append(v.pass ? 'Approved. ' : 'Not yet. ', v.feedback);
    const list = (title, items) => { if (!items.length) return; const h = document.createElement('div'); h.textContent = title; const ul = document.createElement('ul'); items.forEach(m => { const li = document.createElement('li'); li.textContent = m; ul.append(li); }); fb.append(h, ul); };
    if (!v.pass) list('Answer these first, then add them to your explanation:', v.hints);
    list(v.pass ? 'Worth adding (optional):' : 'Still missing:', v.missing);
    $('skipexp').hidden = v.pass || q.explainTries < 2; // escape hatch after two honest tries
    toast(v.pass ? 'Explanation approved. You can log it.' : 'Close. Work through the hints and try again.', v.pass ? 'good' : 'bad');
  } catch (e) { if (q === myQ) $('skipexp').hidden = false; toast(`${e.message} You can log anyway.`, 'bad'); } finally { btn.disabled = false; btn.textContent = 'Check my explanation'; }
}

// Learned hint: where answers to this question type have sat in your own logged attempts (counts come from the app).
async function showPatternHint() {
  const el = $('pathint'), t = $('qtype').value; el.hidden = true;
  if (!t) return;
  try {
    const r = await api('/patterns/answers?q_type=' + encodeURIComponent(t));
    const g = r.groups[0]; if (!g || $('qtype').value !== t) return;
    if (!g.tip) return; el.textContent = g.tip;
    el.hidden = false;
  } catch { /* app offline: no hint */ }
}
$('qtype').addEventListener('change', showPatternHint);

// ---------- debug detection: structure only, no text ----------
async function debugDetection() {
  const out = $('debugout'), note = $('debugnote');
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.url || !/^https?:/.test(tab.url)) { note.hidden = false; note.textContent = 'Open a web page first.'; return; }
  let frames;
  try { frames = (await chrome.scripting.executeScript({ target: { tabId: tab.id, allFrames: true }, func: skeletonPage })).map(r => r.result).filter(Boolean); }
  catch { note.hidden = false; note.textContent = 'This page can’t be read by extensions.'; return; }
  const s = page.snap;
  const head = ['# MCAT Ascend detection debug: structure only (tags, ids, classes, roles, attribute names, text-length buckets). No page text.',
    `host: ${s?.host || new URL(tab.url).hostname} | frames: ${frames.length} | extension ${chrome.runtime.getManifest().version}`];
  if (s) {
    const det = s.detection || {};
    head.push(`detected: kind=${s.kind} choices=${Object.keys(s.choices).join('') || '-'} chosen=${s.chosen || '-'} correct=${s.correct || '-'} qid=${s.qid ? 'yes' : 'no'} stem=${s.stem ? 'yes' : 'no'} explanation=${s.explanation ? 'yes' : 'no'} subject=${s.subject ? 'yes' : 'no'} topic=${s.topic ? 'yes' : 'no'} crumbs=${det.crumbs || 0}`);
    head.push(`strategies: ${JSON.stringify({ choices: det.choices, correct: det.correct, chosen: det.chosen, stem: det.stem, explanation: det.explanation })}`);
    head.push(`marks: ${Object.entries(s.marks || {}).map(([l, m]) => `${l}:${m.correct ? 'C' : ''}${m.wrong ? 'W' : ''}${m.chosen ? 'S' : ''}`).join(' ') || '-'}`);
  }
  const body = frames.map((f, i) => `\n## frame ${i}${f.frame ? ' (iframe)' : ' (top)'} ${f.host} nodes=${f.nodes}${f.truncated ? ' TRUNCATED' : ''}\n${f.lines.join('\n')}`);
  const txt = [...head, ...body].join('\n');
  out.hidden = false; out.value = txt;
  let copied = false;
  try { await navigator.clipboard.writeText(txt); copied = true; } catch { out.select(); }
  note.hidden = false; note.textContent = copied ? 'Copied the page structure (no text). Paste it where you are tuning detection.' : 'Select all and copy the structure below (no text).';
}

function showTab(name) {
  for (const t of document.querySelectorAll('.tabs button')) t.setAttribute('aria-selected', String(t.dataset.tab === name));
  for (const p of document.querySelectorAll('.pane')) p.hidden = p.dataset.pane !== name;
}

// ---------- import this page (qbank results table) ----------
let imp = null;
const SRC_OPTS = ['uworld', 'aamc', 'blueprint', 'jackwestin', 'khan', 'kaplan', 'princeton', 'other'];
const ROLE_LABEL = { qid: 'Question', subject: 'Subject', system: 'System', topic: 'Topic', result: 'Result', time: 'Time', pct_others: '% others correct', my_answer: 'Your answer', correct_answer: 'Correct answer', flag: 'Flag' };
async function readImportPage() {
  showTab('import');
  $('impresult').hidden = true; $('imppreview').hidden = true; imp = null;
  $('impstatus').textContent = 'Reading this page…';
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.url || !/^https?:/.test(tab.url)) { $('impstatus').textContent = 'Open a web page with your results table first.'; return; }
  let found = null;
  try {
    const res = (await chrome.scripting.executeScript({ target: { tabId: tab.id, allFrames: true }, func: readResultsPage })).map(r => r.result).filter(r => r?.found);
    found = res.sort((a, b) => b.score - a.score)[0] || null;
  } catch { $('impstatus').textContent = 'This page can’t be read by extensions.'; return; }
  if (!found) { $('impstatus').textContent = 'No table of questions found on this page. It needs a header row with columns like Question / Subject / Topic / Result / Time.'; return; }
  imp = found;
  const site = SITES.find(([re]) => re.test(found.host));
  const ok = found.rows.filter(r => r.qid && r.correct !== null);
  const right = ok.filter(r => r.correct).length;
  $('impstatus').textContent = `Found a table with ${found.rows.length} row${found.rows.length === 1 ? '' : 's'}${found.truncated ? ' (first 600 only)' : ''}. Check it, then import.`;
  const facts = $('impfacts'); facts.replaceChildren(
    el('span', 'fact', `Columns: ${found.columns.filter(c => ROLE_LABEL[c]).map(c => ROLE_LABEL[c]).join(', ')}`),
    el('span', 'fact good', `${right} correct`), el('span', 'fact bad', `${ok.length - right} incorrect`),
    el('span', 'fact', `${ok.filter(r => r.flagged).length} flagged`),
    ...(found.rows.length - ok.length ? [el('span', 'fact', `${found.rows.length - ok.length} without id or result (will be skipped)`)] : []));
  const cols = ['qid', 'subject', 'system', 'topic', 'result', 'time', 'pct_others', 'flag'].filter(c => found.columns.includes(c) || (c === 'flag' && found.rows.some(r => r.flagged)));
  const head = el('tr'); for (const c of cols) head.append(el('th', '', ROLE_LABEL[c]));
  const body = found.rows.slice(0, 5).map(r => { const tr = el('tr'); for (const c of cols) tr.append(el('td', '', c === 'flag' ? (r.flagged ? '⚑' : '') : c === 'result' ? (r.correct === null ? '?' : r.correct ? '✓' : '✗') : c === 'time' ? (r.seconds != null ? `${r.seconds}s` : '') : c === 'pct_others' ? (r.pct_others != null ? `${r.pct_others}%` : '') : r[c] || '')); return tr; });
  $('imptable').replaceChildren(head, ...body);
  const sel = $('impsource'); sel.replaceChildren(...SRC_OPTS.map(s => Object.assign(document.createElement('option'), { value: s, textContent: s })));
  sel.value = site ? site[1] : 'other';
  $('imptest').value = found.test_id;
  $('impgo').textContent = `Import ${ok.length} question${ok.length === 1 ? '' : 's'}`; $('impgo').disabled = !ok.length;
  $('imppreview').hidden = false;
}
async function runImport() {
  if (!imp) return;
  const b = $('impgo'); b.disabled = true;
  try {
    const r = await api('/attempts/bulk', { method: 'POST', body: { source: $('impsource').value, test_id: $('imptest').value.trim(),
      rows: imp.rows.filter(x => x.qid && x.correct !== null).map(x => ({ qid: x.qid, subject: x.subject, system: x.system, topic: x.topic, correct: x.correct, seconds: x.seconds ?? undefined, pct_others: x.pct_others ?? undefined, flagged: x.flagged })) } });
    const lines = [`${r.added} new attempt${r.added === 1 ? '' : 's'} imported, ${r.duplicates} already in the app.`,
      r.misses_sent_to_review ? `${r.misses_sent_to_review} missed question${r.misses_sent_to_review === 1 ? '' : 's'} sent to Missed Questions.` : '',
      r.flagged_to_review ? `${r.flagged_to_review} flagged right answer${r.flagged_to_review === 1 ? '' : 's'} also sent to Missed Questions.` : '',
      r.added ? `Topic matched to the AAMC list for ${r.concept_mapped + r.topic_mapped} of ${r.added}; your own topic label is kept on all of them.` : '',
      r.skipped.length ? `Skipped ${r.skipped.length}: ${r.skipped.slice(0, 3).join('; ')}` : ''].filter(Boolean);
    const out = $('impresult'); out.className = 'answer'; out.hidden = false; out.textContent = lines.join('\n');
    $('imppreview').hidden = true; $('impstatus').textContent = 'Done. Importing the same results again today adds nothing. A redo with a different result, or on a later day, is a new attempt.';
    toast('Page imported', 'good');
  } catch (e) { toast(e.message, 'bad'); } finally { b.disabled = false; }
}

// ---------- wiring ----------
$('importpage').onclick = readImportPage;
$('analyze').onclick = analyze;
$('analyzelog').onclick = analyze;
$('debugdet').onclick = debugDetection;
$('impgo').onclick = runImport;
document.querySelector('.tabs').addEventListener('click', e => { const b = e.target.closest('button[data-tab]'); if (b) showTab(b.dataset.tab); });
segmented('result'); segmented('conf'); letters('mine'); letters('keyans');
for (const id of AUTO_FIELDS) $(id).addEventListener('input', () => { userTouched[id] = true; $(id).classList.remove('auto'); });
$('actions').addEventListener('click', e => { const b = e.target.closest('button[data-ask]'); if (!b) return; showTab('tutor'); $('sendpage').checked = true; askTutor(QUICK[b.dataset.ask]()); });
$('reread').onclick = () => scan(true);
$('save').onclick = async () => { cfg = { key: $('key').value.trim(), port: +$('port').value || 4317 }; await chrome.storage.local.set({ cfg }); connect(); };
$('key').addEventListener('keydown', e => { if (e.key === 'Enter') $('save').click(); });
$('disconnect').onclick = async () => { await chrome.storage.local.remove('cfg'); cfg = { key: '', port: 4317 }; $('key').value = ''; connect(); };
$('addcard').onclick = addCard;
$('logq').onclick = logQuestion;
$('checkexp').onclick = checkExplanation;
$('explain').addEventListener('input', () => { q.explainOk = false; }); // editing after approval needs a recheck
$('skipexp').onclick = () => { q.explainSkip = true; logQuestion(); };
$('asktutor').onclick = () => askTutor();
$('ask').addEventListener('keydown', e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); askTutor(); } });
$('openapp').onclick = () => chrome.tabs.create({ url: base() });
chrome.tabs.onActivated.addListener(() => scan(true));
chrome.tabs.onUpdated.addListener((_, info) => { if (info.status === 'complete') scan(true); });
// keep up with single-page apps (qbanks change questions without reloading): cheap re-read while visible
// Paused while the panel or the tab is hidden; 4 s cadence; the probe makes an unchanged tick nearly free.
const panelVisible = () => !$('ui').hidden && document.visibilityState === 'visible';
setInterval(() => { if (panelVisible()) scan(false); }, 4000);
document.addEventListener('visibilitychange', () => { if (panelVisible()) scan(false); });
setInterval(() => { if (panelVisible()) { refreshToday(); refreshAnki(); api('/ext/info').then(maybeSelfUpdate).catch(() => {}); } }, 60000);

chrome.storage.local.get('cfg').then(({ cfg: c }) => { if (c) { cfg = c; $('key').value = c.key; $('port').value = c.port; } connect(); });
// the three AI note boxes grow to fit their text so nothing needs expanding
// Measuring collapses each box for a moment, which shortens the page and drags the scroll up; put the scroll back.
function fitLong() {
  const sc = [document.scrollingElement, ...document.querySelectorAll('.tabpane, main, section')].filter(e => e && e.scrollTop > 0).map(e => [e, e.scrollTop]);
  for (const t of document.querySelectorAll('textarea.long')) { t.style.height = 'auto'; t.style.height = Math.max(130, t.scrollHeight + 2) + 'px'; }
  for (const [e, y] of sc) if (e.scrollTop !== y) e.scrollTop = y;
}
for (const t of document.querySelectorAll('textarea.long')) t.addEventListener('input', fitLong);
new MutationObserver(fitLong).observe(document.body, { subtree: true, attributes: true, attributeFilter: ['class', 'hidden'] });
setInterval(fitLong, 1000);

// ---------- cards from a miss: AI drafts a few, you keep the ones you like ----------
const CARDS_PROMPT = 'I missed this question. Write 5 atomic Anki cards that would stop me missing it again, aimed at the exact misconception behind my pick and the key fact or relationship: 3 basic cards and 2 cloze cards. A cloze card is one sentence stating the key fact with the crucial term(s) hidden as {{c1::term}} (use c2 for a second blank only if it is a separate fact); put a short why in extra. Keep backs short. Do not copy the question wording. Reply with only JSON: {"cards":[{"front":"...","back":"..."},{"cloze":"... {{c1::...}} ...","extra":"..."}]}';
async function genCards() {
  const s = page.snap;
  if (!s || !(s.stem || s.explanation || s.text)) return toast('Open a question first', 'bad');
  if (!$('sendpage').checked) return toast('Turn on “Include this page” in the Tutor tab to let the AI read the question', 'bad');
  q.cardsMade = true; const myQ = q;
  const box = $('cardpicks'), b = $('gencards'); box.textContent = ''; b.disabled = true; b.textContent = 'Drafting cards…';
  try {
    const ctx = { no_store: true, screen: `browser: ${page.label}`, question: [$('gap').value && `My reasoning gap: ${$('gap').value.slice(0, 600)}`, pageContext(11300)].filter(Boolean).join('\n').slice(0, 12000) };
    if (page.guesses[0]) ctx.concept_name = page.guesses[0].name;
    const text = (await streamTutor(CARDS_PROMPT, ctx)).text;
    let cards = [];
    try { cards = JSON.parse(/\{[\s\S]*\}/.exec(text)[0]).cards || []; } catch {}
    const CLOZE = /\{\{c\d+::[\s\S]+?\}\}/;
    cards = cards.filter(c => c && ((typeof c.cloze === 'string' && CLOZE.test(c.cloze)) || (typeof c.front === 'string' && typeof c.back === 'string' && c.front.trim() && c.back.trim()))).slice(0, 6);
    if (q !== myQ) return; // moved to another question meanwhile
    if (!cards.length) throw new Error('The AI did not return any cards. Try again.');
    for (const c of cards) {
      const d = el('div', 'cardpick');
      const isCloze = typeof c.cloze === 'string';
      const f = el('textarea'); f.value = (isCloze ? c.cloze : c.front).trim(); f.maxLength = 400;
      const k = el('textarea'); k.value = String((isCloze ? c.extra : c.back) || '').trim(); k.maxLength = 400;
      const add = el('button', 'btn primary', 'Send to Anki'), skip = el('button', 'btn', 'Skip');
      add.onclick = async () => {
        add.disabled = true; add.textContent = 'Adding…';
        try {
          const tags = $('tags').value.split(/[\s,]+/).filter(Boolean).map(t => t.replace(/[^\w:-]/g, ''));
          const t = [...tags, page.source, 'missed'];
          if (isCloze && !CLOZE.test(f.value)) throw new Error('Keep at least one {{c1::...}} blank in a cloze card');
          const r = await api('/anki/card', { method: 'POST', body: isCloze ? { type: 'cloze', text: f.value.trim(), extra: k.value.trim(), tags: t } : { front: f.value.trim(), back: k.value.trim(), tags: t } });
          if (r.added) { d.remove(); toast('Added to Anki', 'good'); setTimeout(refreshAnki, 2500); }
          else { toast(`Not added: ${r.reason}`, 'bad'); add.disabled = false; add.textContent = 'Send to Anki'; }
        } catch (e) { toast(e.message, 'bad'); add.disabled = false; add.textContent = 'Send to Anki'; }
      };
      skip.onclick = () => d.remove();
      const row = el('div', 'row'); row.append(add, skip);
      d.append(el('span', 'opt', isCloze ? 'Cloze (blanks in {{c1::...}})' : 'Front'), f, el('span', 'opt', isCloze ? 'Extra (optional)' : 'Back'), k, row);
      box.append(d);
    }
  } catch (e) { toast(e.message, 'bad'); q.cardsMade = false; } finally { b.disabled = false; b.textContent = 'Generate cards from what I missed'; }
}
$('gencards').addEventListener('click', genCards);
