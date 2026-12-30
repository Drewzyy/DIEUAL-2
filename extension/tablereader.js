// "Import this page": reads the table of questions on a qbank results/review page, once, when the user presses the button.
// Self-contained (chrome.scripting serializes the function). Read-only: never clicks, navigates or fetches. Only cells of columns it
// recognises (id/number, subject/system/topic, result, time, % others) are read, short ones only: question text is never collected.
export function readResultsPage() {
  const MAXROWS = 600;
  const clean = s => String(s || '').replace(/ /g, ' ').replace(/\s+/g, ' ').trim();
  const shown = el => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden';
  const HEAD = [
    ['flag', /^(flag(ged)?|marked|mark(ed)? for review)\??$|^[⚑🚩]$/i],
    ['pct_others', /(%|percent|pct).*(others|peers|students|users|nation|all)|(others|peers|students|users|national|average).*(%|correct)|%\s*(correct|right)\b|\bpeer/i],
    ['correct_answer', /(correct|right)\s*(answer|choice|option)|answer\s*key/i],
    ['my_answer', /(your|my|student|selected|chosen)\s*(answer|choice|response)/i],
    ['time', /\btime\b|seconds|duration|\bsecs?\b|elapsed/i],
    ['result', /^(result|results|correct\??|correctness|outcome|status|score|answered|right\/wrong|✓|✗)$|\b(result|outcome)\b/i],
    ['system', /\bsystems?\b/i],
    ['topic', /topic|sub-?topic|concept|chapter|foundational|content\s*category|skill/i],
    ['subject', /subject|discipline|\bcategory\b|\bsection\b|\bdiscipline\b/i],
    ['qid', /^(question\s*)?(id|#|no\.?|num(ber)?)$|^q\s*(id|#|no\.?|num(ber)?)?$|question\s*(id|#|no\.?|num(ber)?)|^question$|^item(\s*(id|#|no\.?|number))?$/i],
  ];
  const roleOf = h => { const t = clean(h); if (!t) return null; for (const [r, re] of HEAD) if (re.test(t)) return r; return null; };

  // candidate structures: <table>, and ARIA grids made of role=row
  const seen = new Set(), cands = [];
  const add = rows => rows.length >= 2 && cands.push(rows);
  for (const t of document.querySelectorAll('table')) { seen.add(t); add([...t.rows].map(tr => [...tr.cells])); }
  for (const g of document.querySelectorAll('[role=grid],[role=table],[role=treegrid]')) {
    if (seen.has(g)) continue;
    add([...g.querySelectorAll('[role=row]')].map(r => [...r.querySelectorAll('[role=columnheader],[role=rowheader],[role=gridcell],[role=cell],th,td')]));
  }
  const parseSecs = t => {
    t = clean(t).toLowerCase(); if (!t) return null;
    let m = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(t); if (m) return m[3] != null ? +m[1] * 3600 + +m[2] * 60 + +m[3] : +m[1] * 60 + +m[2];
    m = /^(?:(\d+)\s*h(?:ours?|rs?)?)?\s*(?:(\d+)\s*m(?:in(?:ute)?s?)?)?\s*(?:(\d+)\s*s(?:ec(?:ond)?s?)?)?$/.exec(t);
    if (m && (m[1] || m[2] || m[3])) return +(m[1] || 0) * 3600 + +(m[2] || 0) * 60 + +(m[3] || 0);
    m = /^(\d+(?:\.\d+)?)$/.exec(t); return m ? Math.round(+m[1]) : null; // a bare number is taken as seconds
  };
  // The qbank's flag mark, only when the page says it is set: a flag button that is off, or an empty flag cell, is not a flag.
  // Reads attributes and the flag cell, never other cell text.
  const FLAG_CLASS = /^((is|q|row|question)-)?(flagged|marked)$|^flag(-icon)?[-_]+(on|active|filled|set)$/i;
  const FLAG_LABEL = /^(question )?(is )?(flagged|marked)( for review)?$/i;
  const flagSet = (row, cell) => {
    for (const n of [row, ...row.querySelectorAll('*')]) {
      const cls = n.getAttribute('class') || '', label = clean(n.getAttribute('aria-label') || n.getAttribute('title') || '');
      const state = n.getAttribute('aria-pressed') || n.getAttribute('aria-checked') || (n.matches('input[type=checkbox]') ? String(n.checked) : '');
      if (state === 'false') continue;
      if (state === 'true' && ((cell && cell.contains(n)) || /(^|[^a-z])(flag|mark)/i.test(`${label} ${cls}`))) return true;
      if ((FLAG_LABEL.test(label) || cls.split(/\s+/).some(c => FLAG_CLASS.test(c))) && shown(n)) return true;
    }
    return !!cell && /^(yes|y|true|1|flagged|marked|✓|✔|⚑|🚩)$/i.test(clean(cell.textContent));
  };
  // a plain flag icon counts only when other rows of the flag column have none (an icon on every row is just the button)
  const flagIcon = cell => [...cell.querySelectorAll('[class]')].some(n => { const c = n.getAttribute('class'); return /(^|[\s_-])flag([\s_-]|$)/i.test(c) && !/(^|[\s_-])(o|outline|regular|off|inactive|empty)([\s_-]|$)/i.test(c) && shown(n); });
  const resultOf = cell => {
    const bits = [cell.textContent, cell.getAttribute('aria-label'), cell.getAttribute('title'), cell.className && String(cell.className)];
    for (const n of cell.querySelectorAll('[aria-label],[title],[class],svg title')) bits.push(n.getAttribute?.('aria-label'), n.getAttribute?.('title'), typeof n.className === 'string' ? n.className : '', n.tagName === 'title' ? n.textContent : '');
    const sig = clean(bits.filter(Boolean).join(' ')).toLowerCase();
    if (/\b(incorrect|wrong|missed|failed|not correct)\b|✗|✘|✕|✖|\bx-?mark\b/.test(sig)) return false;
    if (/\b(correct|right|passed)\b|✓|✔|\bcheck-?mark\b|\btick\b/.test(sig)) return true;
    const t = clean(cell.textContent).toLowerCase();
    if (t === '1' || t === 'yes' || t === 'y') return true;
    if (t === '0' || t === 'no' || t === 'n') return false;
    return null; // omitted / unanswered / unknown: left out, never guessed
  };
  let best = null;
  for (const rows of cands) {
    let hi = -1, roles = [];
    for (let i = 0; i < Math.min(rows.length, 4); i++) {
      const r = rows[i].map(c => roleOf(c.textContent));
      if (new Set(r.filter(Boolean)).size >= 2 && new Set(r.filter(Boolean)).size > new Set(roles.filter(Boolean)).size) { hi = i; roles = r; }
    }
    if (hi < 0) continue;
    const set = new Set(roles.filter(Boolean));
    if (!(set.has('result') || set.has('qid')) || set.size < 2) continue;
    // one column per role (first wins)
    const colOf = {}; roles.forEach((r, i) => { if (r && !(r in colOf)) colOf[r] = i; });
    const out = [], icons = []; let seenRows = 0, bare = false;
    for (const cells of rows.slice(hi + 1)) {
      if (!cells.length || !shown(cells[0])) continue;
      if (cells.every(c => c.tagName === 'TH' && roleOf(c.textContent))) continue; // repeated header
      seenRows++;
      const row = {}, txt = r => (r in colOf && cells[colOf[r]]) ? clean(cells[colOf[r]].textContent) : '';
      let q = txt('qid'); if (q.length > 30) q = ''; // an id/number is short; a whole question is not
      row.qid = q;
      for (const k of ['subject', 'system', 'topic']) { const v = txt(k); row[k] = v.length > 100 ? '' : v; }
      if ('result' in colOf && cells[colOf.result]) row.correct = resultOf(cells[colOf.result]);
      else row.correct = null;
      if ('time' in colOf) row.seconds = parseSecs(txt('time'));
      if ('pct_others' in colOf) { const m = /(\d{1,3}(?:\.\d+)?)\s*%?/.exec(txt('pct_others')); row.pct_others = m && +m[1] <= 100 ? Math.round(+m[1]) : null; }
      const flagCell = 'flag' in colOf ? cells[colOf.flag] : null;
      if (flagSet(cells[0].closest('tr,[role=row]'), flagCell)) row.flagged = true;
      else if (flagCell) { if (flagIcon(flagCell)) icons.push(row); else if (!flagCell.querySelector('*') && !clean(flagCell.textContent)) bare = true; }
      out.push(row);
      if (out.length >= MAXROWS) break;
    }
    if (bare) for (const row of icons) row.flagged = true;
    const usable = out.filter(r => r.qid && r.correct !== null).length;
    const score = usable * 10 + out.length + set.size * 3;
    if (!out.length) continue;
    if (!best || score > best.score) best = { score, columns: Object.keys(colOf), headers: Object.fromEntries(Object.entries(colOf).map(([r, i]) => [r, clean(rows[hi][i].textContent).slice(0, 40)])), rows: out, truncated: seenRows > out.length };
  }
  // identify the test from page address + title, not from row content (volatile paging/sort params dropped)
  const u = new URL(location.href);
  for (const k of ['page', 'sort', 'order', 'tab', 'filter', 'q', 'search', 'ts', 'token']) u.searchParams.delete(k);
  u.searchParams.sort();
  return { found: !!best, ...(best || {}), host: location.hostname.replace(/^www\./, ''), test_id: `${u.hostname}${u.pathname}${u.search} | ${clean(document.title).slice(0, 120)}`, title: clean(document.title).slice(0, 120), candidates: cands.length };
}
