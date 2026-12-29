// Anki "Notes in Plain Text" export (.txt) and simple front/back CSV/TSV files -> flashcards.
// No review history and no Anki ids exist in these files, so rows are stored with source='text' and deduped on (deck, front).
import { tx } from '../db.js';
import { stripHtml } from './anki.js';

const MAX_ROWS = 100_000;
const SEPARATORS = { tab: '\t', comma: ',', semicolon: ';', space: ' ', pipe: '|', colon: ':' };

/** Leading `#key:value` header lines Anki writes (#separator:tab, #html:true, #guid column:1, ...). Returns { meta, body }. */
export function parseHeaders(text) {
  const meta = {}; let i = 0;
  const lines = text.split(/\r?\n/);
  for (; i < lines.length; i++) {
    const m = /^#\s*([a-z][a-z ]*?)\s*:\s*(.*)$/i.exec(lines[i]);
    if (!m) break;
    meta[m[1].toLowerCase()] = m[2];
  }
  return { meta, body: lines.slice(i).join('\n'), headerLines: i };
}

/** RFC-4180-style rows with a one-character delimiter; quoted fields may hold the delimiter, quotes ("") and newlines. */
export function parseDelimited(text, delim) {
  const rows = []; let row = [], field = '', q = false, any = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) { if (ch === '"') { if (text[i + 1] === '"') { field += '"'; i++; } else q = false; } else field += ch; continue; }
    if (ch === '"' && field === '') { q = true; any = true; }
    else if (ch === delim) { row.push(field); field = ''; any = true; }
    else if (ch === '\n' || ch === '\r') { if (ch === '\r' && text[i + 1] === '\n') i++; if (any || field) { row.push(field); rows.push(row); } row = []; field = ''; any = false; if (rows.length > MAX_ROWS + 5) break; }
    else { field += ch; any = true; }
  }
  if (any || field) { row.push(field); rows.push(row); }
  return rows;
}

const colIndex = (meta, key) => { const v = meta[`${key} column`]; const n = v == null ? NaN : parseInt(v, 10); return n >= 1 ? n - 1 : null; };

/** Decide whether `text` is an Anki text export / front-back table. Returns null if not, else the parsed table. */
export function parseAnkiText(text, { name = '' } = {}) {
  const { meta, body, headerLines } = parseHeaders(text.replace(/^﻿/, ''));
  const hasAnkiHeader = headerLines > 0 && Object.keys(meta).some(k => /^(separator|html|guid column|notetype column|deck column|tags column|notetype|deck|tags|columns)$/.test(k));
  let delim = null;
  if (meta.separator) delim = SEPARATORS[meta.separator.trim().toLowerCase()] ?? (meta.separator.length === 1 ? meta.separator : null);
  const sample = body.split(/\r?\n/).filter(l => l.trim()).slice(0, 30);
  if (!sample.length) return null;
  if (!delim) {
    if (sample.every(l => l.includes('\t'))) delim = '\t';
    else if (/\.csv$/i.test(name)) { // comma/semicolon are only trusted for files that say they are CSV
      for (const d of [',', ';']) { const rows = parseDelimited(sample.join('\n'), d); if (rows.length >= 1 && rows[0].length >= 2 && rows.every(r => r.length === rows[0].length)) { delim = d; break; } }
    }
  }
  if (!delim) return null;
  const rows = parseDelimited(body, delim);
  if (!rows.length) return null;
  const width = rows[0].length;
  const consistent = rows.slice(0, 30).every(r => r.length === width);
  if (!hasAnkiHeader && (width < 2 || !consistent)) return null; // an unmarked file must look like a clean table
  return { meta, rows, delim, width, hasAnkiHeader };
}

// A first row of column names is a header, never a card.
const HEADER_WORDS = new Set(['front', 'back', 'question', 'answer', 'term', 'definition', 'prompt', 'response', 'word', 'meaning', 'concept', 'explanation', 'description',
  'card', 'deck', 'tags', 'tag', 'note', 'notes', 'extra', 'notetype', 'note type', 'guid', 'date', 'source', 'section', 'subject', 'topic', 'correct', 'time', '#', 'q #', 'miss category']);
const FRONTS = new Set(['front', 'question', 'term', 'prompt', 'word', 'concept']), BACKS = new Set(['back', 'answer', 'definition', 'response', 'meaning', 'explanation', 'description']);
function isHeaderRow(row, fieldCols) {
  const word = v => String(v ?? '').trim().toLowerCase();
  const cells = row.map(word).filter(Boolean);
  return (FRONTS.has(word(row[fieldCols[0]])) && BACKS.has(word(row[fieldCols[1]]))) || (cells.length >= 2 && cells.every(c => HEADER_WORDS.has(c)));
}

/** Table -> cards: front = first field column, back = second. Special columns come from the headers. */
export function tableToCards(t) {
  const { meta, rows } = t;
  const roles = { guid: colIndex(meta, 'guid'), notetype: colIndex(meta, 'notetype'), deck: colIndex(meta, 'deck'), tags: colIndex(meta, 'tags') };
  const special = new Set(Object.values(roles).filter(v => v != null));
  const fieldCols = rows[0].map((_, i) => i).filter(i => !special.has(i));
  const html = String(meta.html || '').toLowerCase() === 'true';
  const clean = v => { const s = String(v ?? '').trim(); return (html || /<\/?[a-z][^>]*>|&nbsp;/i.test(s)) ? stripHtml(s) : s.replace(/\s+/g, ' '); };
  const out = [], skipped = [];
  rows.forEach((r, i) => {
    if (i === 0 && isHeaderRow(r, fieldCols)) return;
    const front = clean(r[fieldCols[0]]).slice(0, 500), back = clean(r[fieldCols[1]]).slice(0, 500);
    if (!front || !back) { skipped.push(`line ${i + 1 + (t.headerOffset || 0)}: needs both a front and a back`); return; }
    out.push({ front, back,
      deck: (roles.deck != null ? clean(r[roles.deck]) : clean(meta.deck)) || 'Imported cards',
      note_type: (roles.notetype != null ? clean(r[roles.notetype]) : clean(meta.notetype)) || null,
      tags: (roles.tags != null ? String(r[roles.tags] || '') : String(meta.tags || '')).trim().split(/\s+/).filter(Boolean) });
  });
  return { cards: out, skipped, fields_per_row: fieldCols.length };
}

export function importAnkiText(db, text, { name = '' } = {}) {
  const t = parseAnkiText(text, { name });
  if (!t) return null;
  if (t.rows.length > MAX_ROWS) throw Object.assign(new Error(`more than ${MAX_ROWS.toLocaleString()} rows; split the file`), { status: 413 });
  const { cards, skipped, fields_per_row } = tableToCards(t);
  if (!cards.length) throw Object.assign(new Error(`This looks like an Anki text export (${t.rows.length} row${t.rows.length === 1 ? '' : 's'}) but no row has both a front and a back. Expected at least two columns of fields.`), { status: 422 });
  const find = db.prepare("SELECT id, back, tags FROM flashcard WHERE source='text' AND deck=? AND front=?");
  const ins = db.prepare("INSERT INTO flashcard(source,deck,note_type,tags,front,back,synced_at) VALUES ('text',?,?,?,?,?,datetime('now'))");
  const upd = db.prepare("UPDATE flashcard SET back=?, tags=?, note_type=COALESCE(?, note_type), synced_at=datetime('now') WHERE id=?");
  const rep = { format: 'anki-text', separator: t.delim === '\t' ? 'tab' : t.delim, rows: t.rows.length, cards: { added: 0, updated: 0, already_present: 0 }, decks: {}, skipped_rows: skipped.length,
    warnings: [], has_review_history: false };
  tx(db, () => { for (const c of cards) {
    const tags = JSON.stringify(c.tags), ex = find.get(c.deck, c.front);
    if (!ex) { ins.run(c.deck, c.note_type, tags, c.front, c.back); rep.cards.added++; }
    else if (ex.back !== c.back || ex.tags !== tags) { upd.run(c.back, tags, c.note_type, ex.id); rep.cards.updated++; }
    else rep.cards.already_present++;
    rep.decks[c.deck] = (rep.decks[c.deck] || 0) + 1;
  } });
  if (skipped.length) rep.warnings.push(`Skipped ${skipped.length} row(s): ${skipped.slice(0, 4).join('; ')}${skipped.length > 4 ? '…' : ''}`);
  if (fields_per_row > 2) rep.warnings.push(`Rows have ${fields_per_row} field columns; the first two became front and back, the rest were ignored`);
  rep.warnings.push('Plain-text exports carry no review history and no Anki ids: these cards count in your total but not in retention. If you also sync this deck through AnkiConnect, the same cards will appear again with their real history.');
  return rep;
}
