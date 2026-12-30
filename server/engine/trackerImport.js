// Imports the user's "MCAT Q Tracker" spreadsheet (Question Review sheet) as real attempts and miss diagnoses.
// Idempotent and sync-safe: every row gets a deterministic uid, so re-importing (or importing on two devices) never duplicates.
// Never invents data: Y/N rows have no confidence; G = correct but guessed (confidence 1). No XP for history.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { tx } from '../db.js';
import { readWorkbook, serialToDate } from './xlsx.js';
import { mapTopic, normalizeLabel } from './topicMap.js';
import { rebuildConceptStates, isDate } from './services.js';
import { parseHeaders, parseDelimited } from './ankiText.js';
import { categoryFromLabel, autoClassify } from './errorTypes.js';
import { AAMC_QBANK_RE } from './qbankNames.js';

const sha = s => crypto.createHash('sha1').update(s).digest('hex').slice(0, 32);
const SUBJ_SECTION = { B: 'BB', BC: 'BB', GC: 'CP', OC: 'CP', P: 'CP', PS: 'PS' };
function sourceCode(s) {
  const u = String(s || '').toUpperCase();
  return /^UW/.test(u) ? 'uworld' : /^BP|BLUEPRINT/.test(u) ? 'blueprint' : /AAMC/.test(u) || AAMC_QBANK_RE.test(u) ? 'aamc' : /^JW|JACK/.test(u) ? 'jackwestin' : /KHAN/.test(u) ? 'khan' : /KAP/.test(u) ? 'kaplan' : 'other';
}
const clean = v => v == null ? null : String(v).trim() || null;

const headerNames = row => (row || []).map(h => String(h ?? '').toUpperCase().replace(/\s+/g, ' ').trim());

/** A tracker sheet saved as CSV/TSV: { rows } when the first line has Date, Source and Correct columns, else null. */
export function trackerCsv(text) {
  const { body } = parseHeaders(String(text).replace(/^\uFEFF/, ''));
  const first = body.slice(0, body.search(/\r|\n|$/));
  for (const delim of [',', '\t', ';']) {
    const head = headerNames(parseDelimited(first, delim)[0]);
    if (['DATE', 'SOURCE', 'CORRECT'].every(n => head.some(h => h.startsWith(n)))) return { rows: parseDelimited(body, delim) };
  }
  return null;
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
/** A date cell (Excel serial, YYYY-MM-DD, M/D/YYYY or "Mon D, YYYY") -> { date, ambiguous, dayFirst, monthFirst }. date is null when unreadable. */
export function trackerDate(v, date1904 = false) {
  if (typeof v === 'number') { const d = v > 0 && v < 100000 ? serialToDate(v, date1904) : null; return { date: isDate(d) ? d : null }; }
  const s = String(v).trim();
  const make = (y, m, d) => { const iso = `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`; return isDate(iso) ? iso : null; };
  let m = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T].*)?$/.exec(s);
  if (m) return { date: make(m[1], m[2], m[3]) };
  m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})(?: .*)?$/.exec(s);
  if (m) return { date: make(m[3], m[1], m[2]), ambiguous: +m[1] <= 12 && +m[2] <= 12 && +m[1] !== +m[2], dayFirst: +m[1] > 12 && +m[2] <= 12, monthFirst: +m[1] <= 12 && +m[2] > 12 };
  m = /^([a-z]{3,9})\.? (\d{1,2}),? (\d{4})$/i.exec(s);
  const month = m ? MONTHS.indexOf(m[1].slice(0, 3).toLowerCase()) + 1 : 0;
  return { date: month ? make(m[3], month, m[2]) : null };
}

const DAY = 86400000;
const apart = (a, b) => Math.abs(Date.parse(a) - Date.parse(b)) / DAY;
/** Text dates that could be month/day or day/month, judged by the dated cells around them.
 *  cells: [{ rowNo, raw, date, swapped }] in sheet order. Returns rowNo -> { date, fixed } for the ones worth telling the user about.
 *  Corrected only when two neighbours (one each side, or the two nearest at an end of the sheet) sit within 14 days of the day-first
 *  reading and more than 31 days from the month/day one, and no cell in the sheet can only be month/day (e.g. 1/15).
 *  Otherwise, including a single such neighbour, it is only flagged. */
function checkDayFirst(cells) {
  const monthFirst = cells.some(c => c.monthFirst);
  const out = new Map();
  cells.forEach((c, i) => {
    if (!c.swapped) return;
    const side = step => { const found = []; for (let j = i + step; cells[j] && found.length < 2; j += step) if (cells[j].raw !== c.raw) found.push(cells[j]); return found; };
    const before = side(-1), after = side(1);
    const near = before.length && after.length ? [before[0], after[0]] : [...before, ...after];
    const dayFirst = n => apart(n.date, c.swapped) <= 14 && apart(n.date, c.date) > 31;
    if (!monthFirst && near.length === 2 && near.every(dayFirst)) out.set(c.rowNo, { date: c.swapped, fixed: true });
    else if (near.some(dayFirst)) out.set(c.rowNo, { date: c.date, fixed: false });
  });
  return out;
}

// Excel time cells arrive as a day fraction; CSV cells as "m:ss" or "h:mm:ss" text. Either way "1:42" typed means 1 min 42 s.
function clockParts(v) {
  if (typeof v === 'number') { const t = Math.round(v * 86400); return [Math.floor(t / 3600), Math.floor(t % 3600 / 60), t % 60]; }
  const m = /^(\d{1,3}):([0-5]\d)(?::([0-5]\d))?$/.exec(String(v ?? '').trim());
  return !m ? null : m[3] == null ? [+m[1], +m[2], 0] : [+m[1], +m[2], +m[3]];
}

export function parseTracker(buf) {
  const csv = buf[0] === 0x50 && buf[1] === 0x4b ? null : trackerCsv(buf.toString('utf8'));
  const wb = csv ? { sheet: n => n === 'Question Review' ? csv.rows : null } : readWorkbook(buf);
  const rows = wb.sheet('Question Review');
  if (!rows) throw Object.assign(new Error('no "Question Review" sheet found'), { status: 400 });
  const head = headerNames(rows[0]);
  const col = name => head.findIndex(h => h.startsWith(name));
  const C = { n: col('#'), date: col('DATE'), source: col('SOURCE'), section: col('SECTION'), q: col('Q #'), subject: col('SUBJECT'), topic: col('TOPIC'),
    correct: col('CORRECT'), time: col('TIME'), mine: col('MY LOGIC'), key: col('AAMC / UW LOGIC') >= 0 ? col('AAMC / UW LOGIC') : col('AAMC'),
    miss: col('MISS CATEGORY'), err: col('SPECIFIC ERROR'), fix: col('ACTION'), effSource: col('EFFSOURCE'), effSection: col('EFFSECTION') };
  for (const k of ['date', 'source', 'correct', ...(csv ? [] : ['topic'])]) if (C[k] < 0) throw Object.assign(new Error(`column "${k}" not found in Question Review`), { status: 400 });
  const out = [], skipped = [], timeWarnings = [];
  let date = null, badDate = null, source = null, section = null;
  let dayFirst = null;
  const cells = [];
  rows.slice(1).forEach((r, i) => {
    const v = r?.[C.date];
    if (v == null || String(v).trim() === '') return;
    const d = trackerDate(v, wb.date1904), m = d.ambiguous && /^(\d+)\/(\d+)\/(\d+)/.exec(String(v).trim());
    if (d.date) cells.push({ rowNo: i + 2, raw: String(v).trim(), date: d.date, monthFirst: d.monthFirst, swapped: m ? trackerDate(`${m[2]}/${m[1]}/${m[3]}`).date : null });
  });
  const checked = checkDayFirst(cells);
  const ambiguous = [], corrected = [], doubtful = [];
  let readAs = null, written = null; // the month/day reading, and the cell's text when it was corrected
  const lastQ = {}, block = {};
  rows.slice(1).forEach((r, i) => {
    const rowNo = i + 2;
    if (!r || r.every(v => v == null || v === '')) return;
    // blank date cells repeat the one above; an unreadable one is never replaced by an older date
    if (r[C.date] != null && String(r[C.date]).trim() !== '') {
      const d = trackerDate(r[C.date], wb.date1904);
      const raw = String(r[C.date]).trim(), check = checked.get(rowNo);
      date = check?.date ?? d.date; badDate = d.date ? null : raw.slice(0, 40);
      readAs = d.date; written = check?.fixed ? raw : null;
      if (check?.fixed) corrected.push(`row ${rowNo}: "${raw}" read day-first as ${date}`);
      else if (d.ambiguous) ambiguous.push(raw);
      if (check && !check.fixed) doubtful.push(`row ${rowNo}: "${raw}" kept as ${date}`);
      if (d.dayFirst) dayFirst ??= String(r[C.date]).trim();
    }
    source = clean(C.effSource >= 0 ? r[C.effSource] : null) || clean(r[C.source]) || source;
    section = clean(C.effSection >= 0 ? r[C.effSection] : null) || clean(r[C.section]) || (clean(r[C.source]) ? null : section);
    const result = clean(r[C.correct])?.toUpperCase();
    if (!['Y', 'G', 'N'].includes(result)) { if (clean(r[C.topic]) || clean(r[C.subject])) skipped.push(`row ${rowNo}: no result (Y/G/N)`); return; }
    if (badDate) { skipped.push(`row ${rowNo}: date "${badDate}" not read`); return; }
    if (!date || !source) { skipped.push(`row ${rowNo}: no date or source`); return; }
    const qCell = csv ? clean(r[C.q]) : r[C.q];
    const q = typeof qCell === 'number' ? qCell : csv && /^\d+$/.test(qCell ?? '') ? Number(qCell) : null;
    // blocks and the row's id use the month/day reading, so importing the same sheet again finds the same rows
    const bk = `${source}|${readAs}`;
    if (q != null) { if (lastQ[bk] != null && q <= lastQ[bk]) block[bk] = (block[bk] || 1) + 1; lastQ[bk] = q; }
    const b = block[bk] || 1;
    let seconds = null;
    const clock = typeof r[C.time] === 'number' || csv ? clockParts(r[C.time]) : null;
    if (clock) {
      const [h, m, s] = clock;
      if (s === 0) seconds = h * 60 + m; // typed "1:42" meaning 1 min 42 s; Excel stored it as 1 h 42 min
      else timeWarnings.push(`row ${rowNo}: time ${h}:${m}:${s} not interpreted`);
    }
    const subject = clean(r[C.subject])?.toUpperCase();
    out.push({ rowNo, date, readAs, written, source, code: sourceCode(source), block: b, q, key: `xlsx|${source}|${readAs}|b${b}|q${q ?? 'r' + rowNo}`,
      section: section || SUBJ_SECTION[subject] || (/CARS/i.test(source) ? 'CARS' : null), subject, topic: clean(r[C.topic]),
      result, seconds, mine: clean(r[C.mine]), keyLogic: clean(r[C.key]), miss: clean(r[C.miss]), err: clean(r[C.err]), fix: clean(r[C.fix]) });
  });
  let strategies = null;
  const st = wb.sheet('Exam Strats');
  if (st) strategies = st.map(r => (r || []).map(c => c == null ? '' : String(c)).filter(Boolean).join(' ')).filter(Boolean);
  const dateWarnings = [];
  if (corrected.length) dateWarnings.push(`Corrected ${corrected.length} date(s) to match the rows around them: ${corrected.slice(0, 8).join('; ')}.`);
  if (doubtful.length) dateWarnings.push(`Check ${doubtful.length} date(s) that may be day-first (not certain enough to change): ${doubtful.slice(0, 8).join('; ')}.`);
  if (ambiguous.length) dateWarnings.push(`${ambiguous.length} date(s) such as "${ambiguous[0]}" could also be read day-first; they were read as month/day.` +
    (dayFirst ? ` "${dayFirst}" suggests this sheet is day-first: check the dates, or write them as YYYY-MM-DD.` : ''));
  return { rows: out, skipped, timeWarnings, dateWarnings, strategies };
}

export function importTracker(db, buf, { vaultDir } = {}) {
  const p = parseTracker(buf);
  const rep = { graded: p.rows.length, added: 0, already_present: 0, concept_mapped: 0, topic_only: 0, unmapped: {}, misses: 0, review_added: 0, diagnosed: 0,
    by_source: {}, by_result: { Y: 0, G: 0, N: 0 }, categories: {}, skipped: p.skipped, time_warnings: p.timeWarnings, date_warnings: p.dateWarnings, strategies_note: null };
  tx(db, () => {
    for (const r of p.rows) {
      rep.by_source[r.source] = (rep.by_source[r.source] || 0) + 1; rep.by_result[r.result]++;
      const m = r.topic ? mapTopic(r.topic, db) : { topic_id: null, concept_id: null, matched: false };
      if (m.concept_id) rep.concept_mapped++; else if (m.topic_id) rep.topic_only++;
      else if (r.topic) { const k = normalizeLabel(r.topic) ? r.topic : '(blank)'; rep.unmapped[k] = (rep.unmapped[k] || 0) + 1; }
      const section = r.section || (m.topic_id ? db.prepare('SELECT section FROM topic WHERE id=?').get(m.topic_id)?.section : null);
      const qUid = sha(r.key + '|q'), aUid = sha(r.key + '|a'), mUid = sha(r.key + '|m');
      if (db.prepare('SELECT 1 FROM sync_tombstone WHERE uid=?').get(aUid)) { rep.skipped.push(`row ${r.rowNo}: you deleted this attempt`); continue; }
      const ext = `${r.date} B${r.block} Q${r.q ?? 'r' + r.rowNo}${r.written ? ` (written ${r.written})` : ''}`;
      const label = `${r.source} ${ext}`;
      let q = db.prepare('SELECT id FROM question_record WHERE uid=?').get(qUid);
      if (!q) {
        q = { id: Number(db.prepare(`INSERT INTO question_record(source,external_id,concept_id,topic_id,section,topic_label,stem_note,uid,updated_at)
          VALUES (?,?,?,?,?,?,?,?,strftime('%Y-%m-%dT%H:%M:%fZ','now'))`).run(r.code, label, m.concept_id, m.topic_id, section, r.topic, null, qUid).lastInsertRowid) };
      }
      const at = `${r.date}T12:00:00.000Z`;
      const existing = db.prepare('SELECT id, attempted_at FROM question_attempt WHERE uid=?').get(aUid);
      let aid;
      if (existing) {
        aid = existing.id; rep.already_present++;
        // an earlier import stored the month/day reading: move it, unless the time was changed since
        if (r.written && existing.attempted_at === `${r.readAs}T12:00:00.000Z`) {
          db.prepare("UPDATE question_attempt SET attempted_at=?, updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=?").run(at, aid);
          db.prepare("UPDATE question_record SET external_id=?, updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=? AND external_id=?")
            .run(label, q.id, `${r.source} ${r.readAs} B${r.block} Q${r.q ?? 'r' + r.rowNo}`);
        }
      }
      else {
        aid = Number(db.prepare(`INSERT INTO question_attempt(question_id,attempted_at,correct,confidence,seconds,reasoning,uid,updated_at) VALUES (?,?,?,?,?,?,?,strftime('%Y-%m-%dT%H:%M:%fZ','now'))`)
          .run(q.id, at, r.result === 'N' ? 0 : 1, r.result === 'G' ? 1 : null, r.seconds, r.mine, aUid).lastInsertRowid);
        rep.added++;
      }
      if (r.result === 'Y' && !r.miss) { // clean correct answers still get a 528 tune-up slot
        if (!db.prepare('SELECT 1 FROM missed_review WHERE uid=? OR attempt_id=?').get(mUid, aid)) {
          db.prepare(`INSERT INTO missed_review(attempt_id,uid,updated_at) VALUES (?,?,strftime('%Y-%m-%dT%H:%M:%fZ','now'))`).run(aid, mUid);
          rep.review_added++;
        }
        continue;
      }
      rep.misses++;
      // "Logic/Reasoning" is one label, "Content, Timing" is two
      const whole = categoryFromLabel(r.miss);
      const cats = whole && !/[,;]/.test(r.miss) ? [whole] : (r.miss || '').split(/[,/;]+/).map(categoryFromLabel).filter(Boolean);
      for (const c of new Set(cats)) rep.categories[c] = (rep.categories[c] || 0) + 1;
      let mr = db.prepare('SELECT * FROM missed_review WHERE uid=? OR attempt_id=?').get(mUid, aid);
      if (!mr) {
        const id = Number(db.prepare(`INSERT INTO missed_review(attempt_id,uid,updated_at) VALUES (?,?,strftime('%Y-%m-%dT%H:%M:%fZ','now'))`).run(aid, mUid).lastInsertRowid);
        mr = db.prepare('SELECT * FROM missed_review WHERE id=?').get(id);
        rep.review_added++;
      }
      // fill only empty fields: never overwrite a diagnosis edited in the app
      const why = mr.why_wrong || r.err, fix = mr.corrected_understanding || r.keyLogic, take = mr.takeaway || r.fix;
      // the spreadsheet's own category is the student's pick; it replaces only a type read from their note
      let hasCats = db.prepare('SELECT 1 FROM error_classification WHERE missed_id=?').get(mr.id);
      if (cats.length && (mr.category_source === 'auto' || (!hasCats && mr.category_source !== 'user'))) {
        db.prepare('DELETE FROM error_classification WHERE missed_id=?').run(mr.id);
        for (const c of new Set(cats)) db.prepare('INSERT INTO error_classification VALUES (?,?)').run(mr.id, c);
        db.prepare("UPDATE missed_review SET category_source='user' WHERE id=?").run(mr.id);
        hasCats = true;
      }
      db.prepare('UPDATE missed_review SET why_wrong=?, takeaway=? WHERE id=?').run(why, take, mr.id);
      autoClassify(db, mr.id);
      const diagnosed = why && fix && db.prepare('SELECT 1 FROM error_classification WHERE missed_id=?').get(mr.id);
      const status = mr.status === 'resolved' ? 'resolved' : diagnosed ? 'reviewed' : mr.status;
      db.prepare('UPDATE missed_review SET why_wrong=?, corrected_understanding=?, takeaway=?, status=?, reviewed_at=coalesce(reviewed_at, CASE WHEN ?=\'reviewed\' THEN ? END) WHERE id=?')
        .run(why, fix, take, status, status, at, mr.id);
      if (status === 'reviewed') rep.diagnosed++;
    }
    rebuildConceptStates(db);
  });
  if (vaultDir && p.strategies?.length) {
    const rel = 'Question Strategies/My Exam Strategies.md', abs = path.join(vaultDir, rel);
    if (!fs.existsSync(abs)) {
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, `---\nid: my-exam-strategies\ntitle: My Exam Strategies\nknowledge_type: strategy\nprovenance: personal\nverification: n/a\nsource: MCAT Q Tracker (Exam Strats sheet)\n---\n# My Exam Strategies\n\n${p.strategies.map(l => /^[A-Z][A-Za-z ]{0,30}$/.test(l) ? `\n## ${l}` : `- ${l}`).join('\n')}\n`, { flag: 'wx' });
      rep.strategies_note = rel;
    } else rep.strategies_note = 'already exists (left unchanged)';
  }
  rep.unmapped = Object.entries(rep.unmapped).map(([label, n]) => ({ label, n })).sort((a, b) => b.n - a.n);
  return rep;
}
