// Page reader. Injected into every frame of the active tab while the side panel is open.
// Pure function of the DOM: returns a structured snapshot. Stores nothing, sends nothing by itself.
// Must stay self-contained (chrome.scripting serializes the function).

/**
 * Cheap change probe, run in every frame before the full read: a handful of O(1)/O(n-small) lookups, no layout, no cloning, no regexes.
 * The side panel only runs readPage when the combined signature differs from the last one (or the user pressed Re-read).
 * Self-contained for chrome.scripting.
 */
export function probePage() {
  const root = document.querySelector('main, [role="main"], article, #main, .main-content') || document.body;
  const state = document.querySelectorAll('input:checked, [aria-checked="true"], [aria-selected="true"], [aria-pressed="true"]').length;
  return { url: location.href, len: root ? (root.textContent || '').length : 0, state, sel: String(getSelection() || '').length,
    title: document.title, vis: document.visibilityState };
}

export function readPage() {
  const CAP = 30000; // text handed to the regexes below; huge pages are never fully scanned
  const clean = s => String(s || '').replace(/ /g, ' ').replace(/[ \t]+/g, ' ').replace(/\n\s*\n\s*\n+/g, '\n\n').trim();
  const visible = el => { const r = el.getBoundingClientRect(); const cs = getComputedStyle(el); return r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none'; };
  const host = location.hostname.replace(/^www\./, '');

  // Main content: prefer semantic containers, fall back to body. Drop nav/chrome.
  const root = document.querySelector('main, [role="main"], article, #main, .main-content') || document.body;
  let text = '', fullLength = 0;
  if (root) {
    let raw = root.innerText;
    if (!raw) { // no layout text (hidden/detached): fall back to the DOM text without nav/chrome, cloning only in this rare case
      const clone = root.cloneNode(true);
      clone.querySelectorAll('script, style, noscript, nav, header, footer, aside, [role="navigation"], [aria-hidden="true"]').forEach(n => n.remove());
      raw = clone.textContent;
    }
    raw = String(raw || '');
    fullLength = raw.length;
    text = clean(raw.slice(0, CAP * 2)).slice(0, CAP); // cap BEFORE the regexes; clean() shrinks whitespace so read twice the cap
  }
  const selection = clean(String(getSelection() || ''));

  // ---------- answer choices: several strategies, best sequential result wins ----------
  const detection = { choices: null, correct: null, chosen: null, explanation: null, stem: null, crumbs: 0 };
  const choiceRe = /^\s*\(?([A-E])[\).:]\s+([\s\S]{1,400})$/;
  const cap1 = s => s.slice(0, 420);
  const visibleText = el => clean(el.innerText || '');
  let choices = {}, groupEl = null;
  const isSeqEarly = obj => { const ls = Object.keys(obj).sort(); return ls.length >= 3 && ls.every((l, i) => l === 'ABCDE'[i]); };
  // S0: answer-choice buttons (mcatofficialprep.org Vue app). Only visible wrappers, so hidden cards are skipped.
  let s0Chosen = null, s0Correct = null, s0Stem = null;
  for (const w of document.querySelectorAll('.answer-button-wrapper')) {
    if (!visible(w)) continue;
    const letter = clean(w.querySelector('.answer-choice-value')?.textContent || '').replace(/[^A-E]/g, '');
    const txt = clean(w.querySelector('.answer-choice-text')?.innerText || '');
    if (!/^[A-E]$/.test(letter) || !txt || choices[letter]) continue;
    choices[letter] = { text: cap1(txt), el: w };
    if (w.classList.contains('is-selected') || w.querySelector('button[aria-pressed="true"]')) s0Chosen = letter;
    if (w.classList.contains('correct') || w.querySelector('.icon-check')) s0Correct = letter;
  }
  if (Object.keys(choices).length) {
    const q = [...document.querySelectorAll('#content-question-start')].find(visible);
    if (q) s0Stem = clean(q.innerText).slice(0, 1200) || null;
  }
  if (!isSeqEarly(choices)) { choices = {}; s0Chosen = s0Correct = s0Stem = null; } else detection.choices = 'buttons';
  // S1: elements whose own text starts with an "A." / "(B)" style marker.
  for (const el of document.querySelectorAll('li, label, [role="radio"], [role="option"], [class*="choice" i], [class*="answer" i], [class*="option" i], tr, div, p')) {
    if (el.children.length > 6 || (el.textContent || '').length > 600 || !visible(el)) continue; // cheap length test before layout work
    const t = clean(el.innerText);
    const m = choiceRe.exec(t);
    if (m && !t.includes('\n\n') && !/\n\s*\(?[B-E][.)]\s/.test(t) && t.length < 420 && !choices[m[1]]) choices[m[1]] = { text: clean(m[2]), el };
  }
  const isSeq = isSeqEarly;

  if (!detection.choices && isSeq(choices)) detection.choices = 'prefix';
  // S2: structure. Radio groups, role=radiogroup/listbox, ordered/unordered lists, and sibling blocks with choice-like classes.
  const MARKER_CLS = /(^|[\s_-])(letter|label|marker|key|index|bullet|prefix|ordinal|choice-?id)([\s_-]|$)/i;
  const CHOICE_CLS = /choice|option|answer|distractor|response|alternative/i;
  const groupFromItems = items => {
    const out = {};
    let i = 0;
    for (const it of items) {
      if (!visible(it)) continue;
      let t = visibleText(it);
      if (!t || t.length > 420 || t.includes('\n\n')) return null;
      let letter = null;
      const mk = [...it.querySelectorAll('*')].slice(0, 12).find(c => c.children.length === 0 && MARKER_CLS.test(typeof c.className === 'string' ? c.className : '') && /^\(?[A-E][\).:]?\)?$/.test(clean(c.textContent)));
      if (mk) { letter = /[A-E]/.exec(mk.textContent)[0]; t = clean(t.replace(clean(mk.textContent), '')); }
      else { const m = /^\(?([A-E])[\).:]\s*([\s\S]+)$/.exec(t); if (m) { letter = m[1]; t = clean(m[2]); } }
      t = t.replace(/^[✓✔✗✘×]\s*|\s*[✓✔✗✘×]$/g, '').trim();
      t = t.replace(/\s*(correct answer|correct choice|your answer)$/i, '').trim();
      letter ||= 'ABCDE'[i];
      if (letter !== 'ABCDE'[i]) return null; // out of order: not a choice list
      out[letter] = { text: t, el: it }; i++;
      if (i > 5) return null;
    }
    return i >= 3 ? out : null;
  };
  if (!isSeq(choices)) {
    const candidates = [];
    const radios = {};
    for (const r of document.querySelectorAll('input[type="radio"]')) (radios[r.name || '_'] ||= []).push(r);
    for (const rs of Object.values(radios)) {
      if (rs.length < 3 || rs.length > 5) continue;
      const items = rs.map(r => { let e = r; while (e.parentElement && rs.filter(x => e.parentElement.contains(x)).length === 1 && e.parentElement !== document.body) e = e.parentElement; return e === r ? r.parentElement : e; });
      if (items.every(Boolean) && new Set(items).size === items.length) candidates.push(items);
    }
    for (const g of document.querySelectorAll('[role="radiogroup"], [role="listbox"], [role="group"], ol, ul, [class*="choices" i], [class*="options" i], [class*="answers" i]')) {
      const kids = [...g.children].filter(c => /^(LI|DIV|LABEL|BUTTON|A|P|TR|SPAN)$/.test(c.tagName) || c.getAttribute('role'));
      if (kids.length < 3 || kids.length > 5) continue;
      const gcls = typeof g.className === 'string' ? g.className : '';
      const evidence = /radiogroup|listbox/.test(g.getAttribute('role') || '') || kids.every(k => /radio|option/.test(k.getAttribute('role') || ''))
        || CHOICE_CLS.test(gcls) || kids.every(k => CHOICE_CLS.test(typeof k.className === 'string' ? k.className : '')) || g.querySelector('input[type="radio"]')
        || (g.tagName === 'OL' && /alpha/.test(getComputedStyle(g).listStyleType || ''));
      if (evidence) candidates.push(kids);
    }
    // sibling blocks with choice-like class names under one parent
    for (const p of new Set([...document.querySelectorAll('[class*="choice" i], [class*="option" i], [class*="answer" i]')].map(e => e.parentElement).filter(Boolean))) {
      const kids = [...p.children].filter(c => CHOICE_CLS.test(typeof c.className === 'string' ? c.className : ''));
      if (kids.length >= 3 && kids.length <= 5) candidates.push(kids);
    }
    let best = null;
    for (const items of candidates) { const g = groupFromItems(items); if (g && (!best || Object.keys(g).length > Object.keys(best).length)) best = g; }
    if (best && detection.choices !== 'buttons') { choices = best; detection.choices = 'structure'; }
  }
  if (Object.keys(choices).length < 3) for (const line of text.split('\n')) {
    const m = choiceRe.exec(line);
    if (m && !choices[m[1]] && line.length < 420) { choices[m[1]] = { text: clean(m[2]) }; detection.choices = 'text'; }
  }
  const letters = Object.keys(choices).sort();
  const sequential = letters.length >= 3 && letters.every((l, i) => l === 'ABCDE'[i]);
  if (sequential) { const els = letters.map(l => choices[l].el).filter(Boolean); if (els.length >= 2) { let a = els[0].parentElement; while (a && !els.every(e => a.contains(e))) a = a.parentElement; groupEl = a; } }

  // ---------- which choice is chosen / correct ----------
  const letterOf = el => {
    for (const [l, c] of Object.entries(choices)) if (c.el && (c.el === el || c.el.contains(el) || el.contains(c.el))) return l;
    const m = choiceRe.exec(clean(el.innerText || el.closest('label,li,tr,div')?.innerText));
    return m?.[1] || null;
  };
  const NEG = /\b(incorrect|wrong|not correct|missed|error)\b/i;
  const clsCorrect = /(^|[\s_-])(correct|right|is-correct|answer-correct|correct-answer)([\s_-]|$)/i, clsWrong = /incorrect|(^|[\s_-])(wrong|is-wrong|error|danger|missed)([\s_-]|$)/i;
  const clsChosen = /(^|[\s_-])(selected|chosen|checked|picked|user-?answer|your-?answer|my-?answer|is-selected|user-?selected)([\s_-]|$)/i;
  const marksOf = el => {
    const m = { correct: null, wrong: null, chosen: null };
    const nodes = [el, ...[...el.querySelectorAll('*')].slice(0, 25)];
    for (const n of nodes) {
      const cls = typeof n.className === 'string' ? n.className : (n.getAttribute?.('class') || '');
      if (cls) {
        if (clsWrong.test(cls)) m.wrong ||= 'class'; else if (clsCorrect.test(cls)) m.correct ||= 'class';
        if (clsChosen.test(cls)) m.chosen ||= 'class';
      }
      const lab = [n.getAttribute('aria-label'), n.title, n.getAttribute('data-state'), n.getAttribute('data-status'), n.getAttribute('data-result')].filter(Boolean).join(' ');
      if (lab) {
        if (NEG.test(lab)) m.wrong ||= 'aria'; else if (/\bcorrect\b/i.test(lab)) m.correct ||= 'aria';
        if (/\b(your (answer|choice|selection|response)|selected|chosen|you (picked|chose|selected))\b/i.test(lab)) m.chosen ||= 'aria';
      }
      const dc = n.getAttribute('data-correct') ?? n.getAttribute('data-is-correct') ?? n.getAttribute('data-iscorrect'); if (dc === 'true') m.correct ||= 'data';
      const ds = n.getAttribute('data-selected') ?? n.getAttribute('data-chosen') ?? n.getAttribute('data-user-answer'); if (ds === 'true') m.chosen ||= 'data';
      if (n.children.length === 0 && n !== el) { // hidden / badge labels inside a choice: "Correct answer", "Your answer"
        const lt = clean(n.textContent);
        if (lt.length < 40) { if (/^(correct( answer| choice)?|right answer)$/i.test(lt)) m.correct ||= 'text'; if (/^(your (answer|choice)|you (selected|chose|picked))$/i.test(lt)) m.chosen ||= 'text'; if (/^(incorrect|wrong)( answer)?$/i.test(lt)) m.wrong ||= 'text'; }
      }
      if (n.matches?.('input[type="radio"]:checked, input[type="checkbox"]:checked, [aria-checked="true"], [aria-selected="true"]')) m.chosen ||= 'state';
    }
    // icons (svg / font icons / images) and green-red colouring, which many qbanks use instead of words
    for (const n of nodes) {
      const tag = n.tagName?.toLowerCase();
      if (/^(svg|i|img|use|span|em|path)$/.test(tag)) {
        const sig = [typeof n.className === 'string' ? n.className : n.getAttribute?.('class'), n.getAttribute?.('src'), n.getAttribute?.('alt'), n.getAttribute?.('data-icon'), n.getAttribute?.('href'), n.getAttribute?.('xlink:href'), n.getAttribute?.('data-testid')].filter(Boolean).join(' ').toLowerCase();
        if (sig && !/checkbox/.test(sig)) {
          if (/(^|[^a-z])(times|xmark|x-mark|cross|close|wrong|incorrect|cancel|clear)([^a-z]|$)|-x([^a-z]|$)/.test(sig)) m.wrong ||= 'icon';
          else if (/(^|[^a-z])(check|checkmark|tick|correct|done)([^a-z]|$)|check-?circle|circle-?check/.test(sig)) m.correct ||= 'icon';
        }
      }
    }
    const t = (el.textContent || '').slice(0, 500);
    if (/[✓✔]/.test(t)) m.correct ||= 'icon';
    if (/[✗✘×]/.test(t)) m.wrong ||= 'icon';
    if (/(^|\s)(correct answer|correct choice|right answer)(\s|$)/i.test(t) && t.length < 500) m.correct ||= 'text';
    if (/(^|\s)(your answer|you selected|you chose|your choice)(\s|$)/i.test(t)) m.chosen ||= 'text';
    return m;
  };
  // colour: green / red background, border or icon fill on exactly one choice
  const tone = c => {
    const m = /rgba?\(([\d.]+),\s*([\d.]+),\s*([\d.]+)(?:,\s*([\d.]+))?/.exec(c || ''); if (!m) return null;
    if (m[4] !== undefined && +m[4] < 0.12) return null;
    const [r, g, b] = [+m[1] / 255, +m[2] / 255, +m[3] / 255], mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn;
    if (d < 0.12 || mx < 0.25) return null;
    let h = mx === r ? ((g - b) / d) % 6 : mx === g ? (b - r) / d + 2 : (r - g) / d + 4; h = (h * 60 + 360) % 360;
    if (h >= 85 && h <= 170) return 'green'; if (h <= 15 || h >= 340) return 'red'; return null;
  };
  const styleOf = el => {
    const out = { green: 0, red: 0, sig: '', set: new Set() };
    const nodes = [el, ...[...el.querySelectorAll('*')].slice(0, 20)];
    nodes.forEach((n, i) => {
      if (!visible(n)) return;
      const cs = getComputedStyle(n);
      const isIcon = /^(svg|path|i|circle|use)$/i.test(n.tagName);
      const cols = [cs.backgroundColor, cs.borderLeftColor !== cs.color && parseFloat(cs.borderLeftWidth) >= 2 ? cs.borderLeftColor : null, cs.borderTopColor !== cs.color && parseFloat(cs.borderTopWidth) >= 1 ? cs.borderTopColor : null, isIcon ? (cs.fill || cs.color) : null];
      for (const c of cols) { const t = tone(c); if (t) out[t]++; }
      if (i < 3) { // only visual emphasis counts, so rows with different nesting but no highlight compare equal
        if (!/rgba\(0, 0, 0, 0\)|transparent/.test(cs.backgroundColor)) out.set.add('bg:' + cs.backgroundColor);
        if (parseFloat(cs.borderLeftWidth) >= 2) out.set.add('bl:' + cs.borderLeftColor);
        if (parseFloat(cs.borderTopWidth) >= 1) out.set.add('bt:' + cs.borderTopColor);
        if (+cs.fontWeight >= 600) out.set.add('fw');
        if (cs.outlineStyle !== 'none') out.set.add('ol:' + cs.outlineColor);
      }
    });
    out.sig = [...out.set].sort().join(';');
    return out;
  };
  let chosen = s0Chosen, correct = s0Correct;
  if (chosen) detection.chosen = 'buttons'; if (correct) detection.correct = 'buttons';
  const choiceMarks = {};
  // widen each choice to its whole answer row (icons and colour often sit on a sibling or wrapper), stopping before it swallows another choice
  const rowEl = {};
  for (const l of letters) {
    let e = choices[l].el; if (!e) continue;
    const others = letters.filter(o => o !== l && choices[o].el).map(o => choices[o].el);
    while (e.parentElement && e.parentElement !== document.body && !others.some(o => e.parentElement.contains(o))) e = e.parentElement;
    rowEl[l] = e;
  }
  for (const l of letters) if (rowEl[l]) choiceMarks[l] = marksOf(rowEl[l]);
  const styles = {};
  for (const l of letters) if (rowEl[l]) try { styles[l] = styleOf(rowEl[l]); } catch {}
  const greens = letters.filter(l => styles[l]?.green && !styles[l]?.red), reds = letters.filter(l => styles[l]?.red && !styles[l]?.green);
  if (greens.length === 1 && !letters.some(l => choiceMarks[l]?.correct)) choiceMarks[greens[0]].correct = 'color';
  if (reds.length === 1 && !letters.some(l => choiceMarks[l]?.wrong)) choiceMarks[reds[0]].wrong = 'color';
  const wrongs = letters.filter(l => choiceMarks[l]?.wrong), rights = letters.filter(l => choiceMarks[l]?.correct), picks = letters.filter(l => choiceMarks[l]?.chosen);
  if (rights.length === 1) { correct = rights[0]; detection.correct = choiceMarks[correct].correct; }
  if (picks.length === 1) { chosen = picks[0]; detection.chosen = choiceMarks[chosen].chosen; }
  // a lone "incorrect" marker is the student's wrong pick; when every wrong option is marked it says nothing about the pick
  if (!chosen && wrongs.length === 1) { chosen = wrongs[0]; detection.chosen = 'wrong-marker'; }
  // a correct marker on a single option together with a "chosen" marker on the same one means the student got it right
  for (const el of document.querySelectorAll('input[type="radio"]:checked, [aria-checked="true"], [aria-selected="true"]')) { if (!chosen) { chosen = letterOf(el); if (chosen) detection.chosen = 'state'; } }
  for (const el of document.querySelectorAll('[class]')) {
    const cls = typeof el.className === 'string' ? el.className : '';
    if (!cls || !visible(el)) continue;
    if (!correct && /(^|[\s_-])(correct|right)([\s_-]|$)|correct-answer|is-correct/i.test(cls) && !/incorrect|wrong/i.test(cls)) { correct = letterOf(el); if (correct) detection.correct = 'class'; }
    if (!chosen && /(^|[\s_-])(selected|chosen|user-answer|your-answer)([\s_-]|$)/i.test(cls)) { chosen = letterOf(el); if (chosen) detection.chosen = 'class'; }
  }
  // one choice styled differently from all the others (highlighted pick before grading, or the pick on a page that colours only it)
  if (!chosen) {
    const sigs = letters.filter(l => styles[l]).map(l => [l, styles[l].sig]);
    if (sigs.length >= 3) {
      const count = {}; for (const [, g] of sigs) count[g] = (count[g] || 0) + 1;
      const odd = sigs.filter(([, g]) => count[g] === 1);
      if (odd.length === 1 && sigs.length - 1 === Math.max(...Object.values(count)) && odd[0][0] !== correct) { chosen = odd[0][0]; detection.chosen = 'style'; }
    }
  }
  // Letters in prose must be capital and end the phrase, so "the correct answer is a competitive ..." is not read as choice A.
  const LET = '\\(?([A-E])(?:\\)|\\b)(?=[\\s]*[.:,;)\\n\\u2014\\u2013-]|\\s*$|\\s+(?:and|because|since|as|is|was)\\b)';
  const caRe = new RegExp('(?:[Cc]orrect\\s+(?:[Aa]nswer|[Cc]hoice|[Oo]ption)(?:\\s+(?:is|was))?|[Tt]he\\s+(?:[Aa]nswer|[Kk]ey)\\s+is|[Aa]nswer\\s*[:]|[Cc]orrect\\s*[:])[:\\s]+' + LET);
  const yaRe = new RegExp('(?:[Yy]our\\s+(?:[Aa]nswer|[Cc]hoice|[Ss]election|[Rr]esponse)(?:\\s+was)?|[Yy]ou\\s+(?:[Ss]elected|[Cc]hose|[Pp]icked|[Aa]nswered)(?:\\s+(?:choice|option))?)[:\\s]+' + LET);
  const ca = caRe.exec(text); if (ca && !correct) { correct = ca[1]; detection.correct = 'text'; }
  // a visible question container graded as a whole (class token "correct"/"incorrect", e.g. AAMC review) is the strongest verdict
  let boxVerdict = null;
  for (const e of document.querySelectorAll('[class*="question" i][class*="correct" i], [class*="answer-container" i][class*="correct" i]')) {
    // AAMC keeps an "is-hidden" class on the shown box and puts the choices in a sidebar, so check the parent too and skip the choice test
    if (!(visible(e) || (e.parentElement && visible(e.parentElement))) || (e.textContent || '').trim().length < 20) continue;
    if (e.classList.contains('incorrect') || e.classList.contains('wrong')) { boxVerdict = 'wrong'; break; }
    if (e.classList.contains('correct')) boxVerdict ||= 'right';
  }
  // page-wide prose ("Your answer: A") can come from other hidden or offscreen views, so it never overrides a container graded right
  const ya = yaRe.exec(text); if (ya && !chosen && boxVerdict !== 'right') { chosen = ya[1]; detection.chosen = 'text'; }
  // page-level verdict ("Correct", "You answered correctly", "Incorrect"): when you get it right most qbanks only mark the one green choice
  let verdict = boxVerdict;
  if (verdict) detection.verdict = 'container';
  const vEls = [...document.querySelectorAll('[class*="status" i], [class*="result" i], [class*="verdict" i], [class*="feedback" i], [role="status"], [aria-live], h1, h2, h3, h4, strong, b, span, div')].filter(e => e.children.length <= 2);
  for (const e of verdict ? [] : vEls) {
    const t = (e.textContent || '').trim();
    if (t.length > 40) continue;
    if (/^(incorrect|wrong|not correct|you answered incorrectly|your answer (is|was) (incorrect|wrong))[.!]?$/i.test(t)) { verdict = 'wrong'; break; }
    if (/^(correct|correct!|you answered correctly|your answer (is|was) correct|well done)[.!]?$/i.test(t)) verdict ||= 'right';
  }
  if (!verdict) { if (/\byou answered (this )?(question )?incorrectly\b|\byour answer (is|was) (incorrect|wrong)\b/i.test(text)) verdict = 'wrong'; else if (/\byou answered (this )?(question )?correctly\b|\byour answer (is|was) correct\b/i.test(text)) verdict = 'right'; }
  if (verdict && !detection.verdict) detection.verdict = 'text';
  // a single correct marker and no wrong marker anywhere: you picked the right one
  if (!verdict && correct && !chosen && wrongs.length === 0 && rights.length === 1) { verdict = 'right'; detection.verdict = 'no-wrong-mark'; }
  if (verdict === 'right' && correct && !chosen) { chosen = correct; detection.chosen = 'verdict'; }
  if (chosen && correct) verdict = chosen === correct ? 'right' : 'wrong';

  // ---------- question id / position ----------
  let qid = (/question\s*id[:#\s]*([A-Za-z0-9-]{3,})/i.exec(text) || /\bQID[:#\s]*(\d{3,})/i.exec(text))?.[1] || null;
  if (!qid) { const d = document.querySelector('[data-question-id], [data-qid], [data-item-id], [data-itemid]'); qid = d?.getAttribute('data-question-id') || d?.getAttribute('data-qid') || d?.getAttribute('data-item-id') || d?.getAttribute('data-itemid') || null; }
  if (!qid) qid = /[?&](?:qid|question_?id|item_?id)=([\w-]{3,})/i.exec(location.search)?.[1] || /\/questions?\/(\d{3,})/i.exec(location.pathname)?.[1] || null;
  const pos = /question\s+(\d{1,3})\s+of\s+(\d{1,3})/i.exec(text) || /\bitem\s+(\d{1,3})\s+of\s+(\d{1,3})/i.exec(text);

  // ---------- explanation: class/id markers, then "Explanation" headings and their following blocks, then plain text ----------
  const HEAD_RE = /^(?:answer\s+)?(explanation|rationale|solution|educational objective|why (?:this|the) (?:answer|choice)[\w ]*|detailed (?:explanation|solution)|review)\s*:?\s*$/i;
  const choiceEls = new Set(letters.map(l => choices[l].el).filter(Boolean));
  const holdsChoices = e => [...choiceEls].filter(c => e.contains(c)).length >= 2;
  let explanation = null;
  {
    let bestEl = null, bestLen = 0;
    for (const e of document.querySelectorAll('[class*="explanation" i], [id*="explanation" i], [class*="rationale" i], [id*="rationale" i], [data-testid*="explanation" i], [aria-label*="explanation" i], [data-section*="explanation" i]')) {
      if (!visible(e) || holdsChoices(e) || [...choiceEls].some(c => c.contains(e))) continue;
      const n = (e.innerText || '').length;
      if (n > bestLen && n < 8000) { bestEl = e; bestLen = n; }
    }
    if (bestEl) { explanation = clean(visibleText(bestEl).replace(/^(?:answer\s+)?(explanation|rationale)\s*:?\s*\n?/i, '')).slice(0, 2500) || null; if (explanation) detection.explanation = 'class'; }
    if (!explanation) for (const h of document.querySelectorAll('h1, h2, h3, h4, h5, h6, [role="heading"], strong, b, dt, summary, .title, [class*="heading" i]')) {
      if (!HEAD_RE.test(clean(h.textContent)) || !visible(h)) continue;
      let parts = [], len = 0, n = h.nextElementSibling;
      if (!n && h.parentElement && h.parentElement.children.length === 1) n = h.parentElement.nextElementSibling; // heading wrapped in a lone div
      for (; n && len < 2500; n = n.nextElementSibling) {
        if (/^H[1-6]$/.test(n.tagName) || n.getAttribute('role') === 'heading') break;
        if (holdsChoices(n)) break;
        const t = visibleText(n); if (t) { parts.push(t); len += t.length; }
      }
      if (!parts.length && h.tagName === 'SUMMARY' && h.parentElement) parts.push(clean(visibleText(h.parentElement).replace(clean(h.textContent), '')));
      const t = clean(parts.join('\n')).slice(0, 2500);
      if (t) { explanation = t; detection.explanation = 'heading'; break; }
    }
    if (!explanation) {
      const ex = /(?:^|\n)\s*(explanation|rationale|solution|educational objective)\b[:\s]*/i.exec(text);
      if (ex) { explanation = clean(text.slice(ex.index + ex[0].length, ex.index + ex[0].length + 2500).split(/\n\s*time\s*spent/i)[0]) || null; if (explanation) detection.explanation = 'text'; }
    }
    if (explanation) explanation = explanation.split(/\n\s*time\s*spent/i)[0].trim() || null;
  }
  const hasExplanation = !!explanation || (/\b(explanation|educational objective|rationale|solution)\b/i.test(text) && (correct != null || /correct answer/i.test(text)));

  // ---------- subject / system / topic: labelled fields, breadcrumbs, topic-ish classes ----------
  const LABELS = { subject: /^(subject|discipline|section)$/i, system: /^(system|organ system)$/i, topic: /^(topic|subtopic|sub-topic|concept|content category|foundational concept|category|chapter|lesson|unit)$/i };
  const found = {};
  const take = (k, v, how) => { v = clean(v).replace(/^[:\-\s]+/, ''); if (v && v.length >= 2 && v.length <= 90 && !found[k]) { found[k] = v; } };
  for (const n of [...document.querySelectorAll('dt, th, label, strong, b, span, div, td, li')].slice(0, 1500)) {
    if (n.children.length > 2) continue;
    const own = clean(n.textContent);
    if (own.length > 120 || own.length < 3) continue;
    const inline = /^([A-Za-z -]{3,22})\s*[:\t]\s*(.{2,90})$/.exec(own);
    for (const [k, re] of Object.entries(LABELS)) {
      if (found[k]) continue;
      if (inline && re.test(inline[1].trim())) { take(k, inline[2]); continue; }
      if (re.test(own.replace(/\s*:$/, ''))) { const v = n.nextElementSibling; if (v && v.children.length <= 2) take(k, v.textContent); }
    }
  }
  const GENERIC_CRUMB = /^(home|dashboard|qbank|question\s*bank|tests?|review|results?|my\s+\w+|practice|study|menu|back|exam|assessments?|questions?|\d+)$/i;
  let breadcrumb = [];
  for (const b of document.querySelectorAll('[aria-label*="breadcrumb" i], nav.breadcrumb, .breadcrumb, .breadcrumbs, [class*="breadcrumb" i], [itemtype*="BreadcrumbList"]')) {
    const items = [...b.querySelectorAll('li, a, [itemprop="name"]')].map(i => clean(i.textContent)).filter(t => t && t.length <= 60 && !/^[>/»›|]+$/.test(t));
    const uniq = items.filter((t, i) => items.indexOf(t) === i);
    if (uniq.length >= 2) { breadcrumb = uniq.slice(0, 8); break; }
    const flat = clean(b.textContent).split(/\s*[>»›\/|]\s*/).map(clean).filter(t => t && t.length <= 60);
    if (flat.length >= 2) { breadcrumb = flat.slice(0, 8); break; }
  }
  const useful = breadcrumb.filter(c => !GENERIC_CRUMB.test(c));
  if (!found.topic) for (const e of document.querySelectorAll('[class*="topic" i], [class*="category" i], [data-topic], [class*="subject" i]')) {
    if (e.children.length > 2 || !visible(e)) continue;
    const t = clean(e.textContent); if (t.length >= 3 && t.length <= 70 && !/\n/.test(t) && !/^(topic|subject|category)s?:?$/i.test(t)) { (/subject/i.test(typeof e.className === 'string' ? e.className : '') && !found.subject ? (found.subject = t) : (found.topic = t)); if (found.topic) break; }
  }
  const subject = found.subject || (useful.length >= 2 ? useful[0] : null), systemName = found.system || null, topic = found.topic || (useful.length ? useful.at(-1) : null);
  detection.crumbs = breadcrumb.length;

  // ---------- stem: dedicated element, text before the first choice, then the blocks above the choice list ----------
  let stem = s0Stem, passage = null;
  if (stem) detection.stem = 'buttons';
  if (sequential) {
    const idx = text.search(new RegExp(`(^|\\n)\\s*\\(?${letters[0]}[\\).:]\\s`));
    if (idx > 0) {
      const before = text.slice(0, idx).trim();
      const parts = before.split(/\n\s*\n/).map(clean).filter(Boolean);
      stem = parts.at(-1)?.slice(-1200) || null;
      const rest = parts.slice(0, -1).join('\n\n');
      if (rest.length > 600) passage = rest.slice(0, 12000);
      if (stem) detection.stem = 'text';
    }
    if (!stem) for (const e of document.querySelectorAll('[class*="stem" i], [class*="question-text" i], [class*="questiontext" i], [class*="question-body" i], [data-testid*="stem" i], [data-testid*="question-text" i], [id*="stem" i]')) {
      if (!visible(e) || holdsChoices(e)) continue;
      const t = visibleText(e); if (t.length >= 15 && t.length <= 1500) { stem = t; detection.stem = 'class'; break; }
    }
    if (!stem && groupEl) { // nearest preceding text block above the choices, walking up
      const blocks = [];
      for (let a = groupEl; a && a !== document.body && blocks.length < 4; a = a.parentElement) {
        for (let p = a.previousElementSibling; p && blocks.length < 4; p = p.previousElementSibling) {
          const t = visibleText(p); if (t.length >= 25 && !HEAD_RE.test(t) && !/^question id/i.test(t)) blocks.push(t);
        }
        if (blocks.length) break;
      }
      if (blocks.length) { stem = blocks[0].slice(-1200); const rest = blocks.slice(1).reverse().join('\n\n'); if (rest.length > 600) passage = rest.slice(0, 12000); detection.stem = 'structure'; }
    }
  }

  // Time spent on this question, when the page shows it ("Time Spent: 1 min 32 sec", "Time spent 01:32", "1m 32s").
  let timeSpent = null;
  const ts = /time\s*spent[:\s]*(?:(\d{1,2}):(\d{2})(?::(\d{2}))?|(?:(\d+)\s*(?:min|m)\w*)?\s*(?:(\d+)\s*(?:sec|s)\w*)?)/i.exec(text);
  if (ts) {
    if (ts[1] != null) timeSpent = ts[3] != null ? +ts[1] * 3600 + +ts[2] * 60 + +ts[3] : +ts[1] * 60 + +ts[2];
    else if (ts[4] != null || ts[5] != null) timeSpent = (+ts[4] || 0) * 60 + (+ts[5] || 0);
    if (!(timeSpent > 0 && timeSpent < 4 * 3600)) timeSpent = null;
  }

  // Flagged / marked for review: an active flag control usually means the student was unsure.
  let flagged = false;
  for (const el of document.querySelectorAll('[aria-pressed="true"], [aria-checked="true"], input[type="checkbox"]:checked, [class*="flag" i], [class*="mark" i]')) {
    const label = (el.getAttribute('aria-label') || el.title || el.innerText || el.closest('label')?.innerText || '').toLowerCase();
    const cls = typeof el.className === 'string' ? el.className.toLowerCase() : '';
    const active = el.matches('[aria-pressed="true"], [aria-checked="true"], :checked') || /(flagged|marked|is-flagged|is-marked|active|selected)/.test(cls);
    if (active && /(flag|mark)/.test(label + ' ' + cls) && !/bookmark/.test(label + cls)) { flagged = true; break; }
  }

  // ---------- figures, tables, highlights, struck choices, labelled fields (generic DOM signals only) ----------
  const scope = root || document;
  const rowOf = l => rowEl[l] || choices[l].el || null;
  const inChoice = e => letters.some(l => { const r = rowOf(l); return r && r.contains(e); });
  const squash = s => clean(s).replace(/\s*\n\s*/g, ' ');
  const figures = [], figSeen = new Set(); let figLen = 0;
  const addFig = (s, keepNl) => {
    s = keepNl ? clean(s) : squash(s); const room = 3000 - figLen - 1;
    if (!s || room < 12 || figSeen.has(s)) return;
    figSeen.add(s); s = s.slice(0, room); figures.push(s); figLen += s.length + 1;
  };
  const LABEL_FIRST = /^(time( spent| taken)?|elapsed|difficulty|confidence|content category|foundational concept|skill|subject|section|category|topic|question id|status)\s*:?$/i;
  const tableToRows = t => {
    if (t.querySelector('table') || holdsChoices(t)) return null;
    const rows = [...t.rows].slice(0, 40).map(r => [...r.cells].map(c => squash(c.innerText || c.textContent)).join(' | ')).filter(r => r.replace(/[\s|]/g, ''));
    if (rows.length < 2 || !rows.some(r => r.includes(' | '))) return null;
    if (rows.every(r => LABEL_FIRST.test(r.split(' | ')[0]))) return null; // a label/value metadata table, not data
    return rows.join('\n');
  };
  const CAP_RE = /^(?:figure|fig\.?|table|exhibit)\s*\d+[A-Za-z]?(?:\s*[.:\u2013\u2014-]|\s*$)/i;
  try {
    for (const im of [...scope.querySelectorAll('img')].slice(0, 80)) {
      const t = squash(im.getAttribute('alt') || im.getAttribute('title') || '');
      const r = im.getBoundingClientRect();
      if (t.length < 3 || r.width < 30 || r.height < 30 || /^(image|figure|picture|photo|logo|icon|spacer|graphic)$/i.test(t) || im.closest('nav, header, footer')) continue;
      addFig('Image: ' + t);
    }
    for (const c of [...scope.querySelectorAll('figcaption, caption')].slice(0, 40)) if (visible(c)) addFig('Caption: ' + (c.innerText || c.textContent));
    for (const n of [...scope.querySelectorAll('p, div, span, small, em, i, b, strong, td, th, h1, h2, h3, h4, h5, h6')].slice(0, 2500)) {
      if (n.children.length > 3 || inChoice(n)) continue;
      const t = squash(n.textContent);
      if (t.length >= 6 && t.length <= 300 && CAP_RE.test(t) && visible(n)) addFig('Caption: ' + t);
    }
    for (const sv of [...scope.querySelectorAll('svg')].slice(0, 20)) {
      if (!visible(sv)) continue;
      const t = squash([...sv.querySelectorAll('text')].map(x => x.textContent).join(' '));
      if (t.length >= 2) addFig('Graphic text: ' + t.slice(0, 500));
    }
    for (const tb of [...scope.querySelectorAll('table')].slice(0, 12)) {
      if (!visible(tb)) continue;
      const rows = tableToRows(tb); if (rows) addFig('Table:\n' + rows, true);
    }
  } catch {}

  // figure images the tutor can actually look at: up to 3 sizeable <img>/<canvas>/<svg> in the page body (no icons, logos or nav chrome).
  // Only the address and the on-screen box are returned here; the service worker downloads and shrinks the pixels.
  const images = [];
  try {
    const NOT_FIG = /logo|icon|avatar|sprite|favicon|badge|emoji|spinner|loader|banner|button|\bhdr\b|header/i;
    const seen = new Set();
    for (const el of [...scope.querySelectorAll('img, canvas, svg')].slice(0, 120)) {
      if (images.length >= 3) break;
      const tag = el.tagName.toLowerCase();
      if (tag === 'svg' && el.closest('svg') !== el) continue; // nested svg: the outer one is the figure
      const r = el.getBoundingClientRect();
      if (r.width < 80 || r.height < 80 || !visible(el) || el.closest('nav, header, footer, button, [role="button"]')) continue;
      if (tag === 'svg' && (r.width < 120 || r.height < 120)) continue;
      let src = null, svg = tag === 'svg';
      if (tag === 'img') {
        if (el.complete && !el.naturalWidth && !/\.svg(?:[?#]|$)/i.test(el.currentSrc || el.src)) continue; // broken image
        src = el.currentSrc || el.src || null;
        if (!src || NOT_FIG.test(`${el.getAttribute('alt') || ''} ${el.className || ''} ${el.id || ''} ${src.startsWith('data:') ? '' : src.split(/[?#]/)[0]}`)) continue;
        svg = /\.svg(?:[?#]|$)|^data:image\/svg/i.test(src);
        if (src.startsWith('data:') && src.length > 6e6) src = null; // too big to carry; the screenshot fallback will do
        if (src) { if (seen.has(src)) continue; seen.add(src); }
      } else if (NOT_FIG.test(`${el.className?.baseVal ?? el.className ?? ''} ${el.id || ''}`)) continue;
      images.push({ kind: tag, src, svg, x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height),
        vw: innerWidth, vh: innerHeight, frame: window !== window.top, alt: squash(el.getAttribute?.('alt') || '').slice(0, 120) });
    }
  } catch {}

  // highlights: <mark>, and inline elements painted differently from the block around them
  const highlights = [];
  try {
    const bgOf = el => { const b = getComputedStyle(el).backgroundColor; return /^rgba\(\s*\d+,\s*\d+,\s*\d+,\s*0\s*\)$|^transparent$/.test(b) ? null : b; };
    const blockBg = el => { for (let a = el.parentElement; a; a = a.parentElement) { const b = bgOf(a); if (b) return b; } return null; };
    const taken = [];
    for (const n of [...scope.querySelectorAll('mark, span, em, b, strong, font, u, i, a')].slice(0, 2500)) {
      if (highlights.length >= 30) break;
      if (n.closest('button, label, nav, header, footer, select, [role="radio"], [role="option"], [role="button"]') || inChoice(n)) continue;
      if (n.closest('[class*="explanation" i], [id*="explanation" i], [class*="rationale" i], [id*="rationale" i]')) continue;
      const t = squash(n.textContent); if (t.length < 2 || !visible(n)) continue;
      const isMark = n.tagName === 'MARK';
      if (!isMark) { const own = bgOf(n); if (!own || own === blockBg(n)) continue; }
      if (taken.some(x => x.contains(n) || n.contains(x))) continue;
      taken.push(n); highlights.push(t.slice(0, 300));
    }
  } catch {}

  // choices the student crossed out (strike-through on the choice or anything inside it)
  let struck = [];
  try {
    struck = letters.filter(l => { const r = rowOf(l); return r && [r, ...[...r.querySelectorAll('*')].slice(0, 25)].some(n => /line-through/.test(getComputedStyle(n).textDecorationLine || '')); });
    if (struck.length === letters.length) struck = []; // everything struck = page styling, not the student
  } catch {}

  // labelled fields: "Label: value" in one element, or a label element followed by its value sibling. Only what is on the page.
  const FIELDS = {
    timeSpent: /^(time spent|time taken|time|elapsed(?: time)?)$/i, difficulty: /^(difficulty(?: level)?)$/i, confidence: /^(confidence(?: level)?)$/i,
    contentCategory: /^content category$/i, foundationalConcept: /^foundational concept$/i,
    skill: /^(?:scientific inquiry (?:and|&) reasoning )?skill$|^scientific inquiry (?:and|&) reasoning$/i, subject: /^(subject|section)$/i,
  };
  const labeled = {};
  const parseTime = v => {
    v = String(v || '').trim(); let m;
    if ((m = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(v))) return m[3] != null ? +m[1] * 3600 + +m[2] * 60 + +m[3] : +m[1] * 60 + +m[2];
    if ((m = /^(?:(\d+)\s*(?:min|m)\w*\.?)?\s*(?:(\d+)\s*(?:sec|s)\w*\.?)?$/i.exec(v)) && (m[1] || m[2])) return (+m[1] || 0) * 60 + (+m[2] || 0);
    return null;
  };
  const putLabel = (k, v) => {
    v = squash(v).replace(/^[:\-\s]+/, '');
    if (labeled[k] != null || !v || v.length > 90) return;
    if (k === 'timeSpent') { const s = parseTime(v); if (s > 0 && s < 4 * 3600) labeled[k] = s; return; }
    labeled[k] = v;
  };
  try {
    for (const n of [...scope.querySelectorAll('dt, th, label, strong, b, span, div, td, li, p, small')].slice(0, 2500)) {
      if (n.children.length > 3) continue;
      const own = squash(n.textContent); if (own.length < 3 || own.length > 120) continue;
      const inline = /^([A-Za-z][A-Za-z &\/-]{2,60}?)\s*:\s*(.{1,90})$/.exec(own);
      for (const [k, re] of Object.entries(FIELDS)) {
        if (labeled[k] != null) continue;
        if (inline && re.test(inline[1].trim())) { putLabel(k, inline[2]); continue; }
        if (re.test(own.replace(/\s*:$/, ''))) { const v = n.nextElementSibling; if (v && v.children.length <= 2) putLabel(k, v.textContent); }
      }
    }
  } catch {}
  if (timeSpent == null && labeled.timeSpent != null) timeSpent = labeled.timeSpent;

  const kind = sequential ? (passage ? 'passage-question' : 'question') : text.length > 1500 ? 'article' : 'page';
  return {
    url: location.href, host, title: document.title, frame: window !== window.top,
    kind, stem, passage, choices: Object.fromEntries(letters.map(l => [l, choices[l].text])), chosen, correct, verdict, qid,
    marks: Object.fromEntries(Object.entries(choiceMarks).map(([l, m]) => [l, { correct: !!m.correct, wrong: !!m.wrong, chosen: !!m.chosen }])),
    subject: subject || labeled.subject || null, system: systemName, topic, breadcrumb, detection,
    figures, images, highlights: highlights.slice(0, 30), struck,
    difficulty: labeled.difficulty, confidence: labeled.confidence, contentCategory: labeled.contentCategory, foundationalConcept: labeled.foundationalConcept, skill: labeled.skill,
    position: pos ? `${pos[1]} of ${pos[2]}` : null, hasExplanation, explanation, timeSpent, flagged, selection, text, length: Math.max(fullLength, text.length),
  };
}

/**
 * Structure-only snapshot for the "Debug detection" button: tags, ids/classes/roles, attribute NAMES, input state and text-length buckets.
 * Never returns text, attribute values (except a fixed set of state words) or URLs. Self-contained for chrome.scripting.
 */
export function skeletonPage() {
  const MAX = 900, SKIP = /^(SCRIPT|STYLE|NOSCRIPT|LINK|META|HEAD|TEMPLATE|PATH|DEFS)$/;
  const STATE = /^(true|false|correct|incorrect|selected|checked|radio|checkbox|button|listbox|option|radiogroup|group|heading|navigation|main|list|listitem|tab|tabpanel|article|region)$/i;
  const tok = s => String(s || '').split(/\s+/).filter(Boolean).map(t => t.replace(/\d{4,}/g, '#')).slice(0, 8).join('.');
  const bucket = n => n === 0 ? '0' : n < 20 ? '<20' : n < 100 ? '<100' : n < 400 ? '<400' : n < 1500 ? '<1500' : '1500+';
  const lines = []; let count = 0;
  const walk = (el, depth) => {
    if (count >= MAX || depth > 40) return;
    if (SKIP.test(el.tagName.toUpperCase())) return;
    count++;
    const tag = el.tagName.toLowerCase();
    const id = el.id ? '#' + tok(el.id).replace(/\./g, '_') : '';
    const cls = typeof el.className === 'string' && el.className ? '.' + tok(el.className) : '';
    const attrs = [];
    for (const a of el.attributes || []) {
      const n = a.name;
      if (n === 'class' || n === 'id' || n === 'style') continue;
      if (n === 'role' || n === 'type' || n === 'aria-checked' || n === 'aria-selected' || n === 'aria-pressed' || n === 'aria-expanded' || /^data-(correct|selected|state|status|result|chosen|is-correct)$/.test(n)) attrs.push(`${n}=${STATE.test(a.value) ? a.value : '*'}`);
      else if (n.startsWith('aria-') || n.startsWith('data-') || n === 'name' || n === 'for' || n === 'itemprop' || n === 'itemtype') attrs.push(n.replace(/\d{4,}/g, '#'));
    }
    const own = [...el.childNodes].filter(c => c.nodeType === 3).reduce((n, c) => n + c.textContent.trim().length, 0);
    const flags = [];
    if (el.matches && el.matches(':checked')) flags.push('checked');
    if (own) flags.push('t' + bucket(own));
    lines.push(`${'  '.repeat(depth)}${tag}${id}${cls}${attrs.length ? '[' + attrs.join(' ') + ']' : ''}${flags.length ? ' {' + flags.join(' ') + '}' : ''}`);
    for (const c of el.children) walk(c, depth + 1);
  };
  walk(document.body || document.documentElement, 0);
  return { frame: window !== window.top, host: location.hostname.replace(/^www\./, ''), nodes: count, truncated: count >= MAX, lines };
}
