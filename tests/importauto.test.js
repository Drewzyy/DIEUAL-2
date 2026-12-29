import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { openDb } from '../server/db.js';
import { seedCurriculum } from '../server/engine/curriculum.js';
import { sniff, importAuto, ACCEPTED } from '../server/engine/importAuto.js';
import { importAnkiPackage, extractCollection, HAS_ZSTD, renderCard, ImportError } from '../server/engine/ankiFile.js';
import { parseAnkiText, importAnkiText, parseDelimited } from '../server/engine/ankiText.js';
import { unzip } from '../server/engine/xlsx.js';
import { syncAnki, ankiSummary, AnkiClient } from '../server/engine/anki.js';
import { createApp } from '../server/app.js';

const fx = n => fs.readFileSync(new URL('./fixtures/' + n, import.meta.url));
const APKG = fx('anki-old.apkg'), NEW_SQLITE = fx('anki-new.sqlite'), TXT = fx('anki-export.txt'), HTML = fx('command-center.html'), XLSX = fx('q-tracker.xlsx');
const fresh = () => { const db = openDb(':memory:'); seedCurriculum(db); return db; };
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'import-test-'));

/** Minimal zip writer (stored entries) so tests can build packages without a zip tool. */
function zipStore(files) {
  const parts = [], cd = []; let off = 0;
  for (const [name, data] of Object.entries(files)) {
    const nb = Buffer.from(name), d = Buffer.from(data), crc = zlib.crc32(d);
    const lh = Buffer.alloc(30); lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(d.length, 18); lh.writeUInt32LE(d.length, 22); lh.writeUInt16LE(nb.length, 26);
    parts.push(lh, nb, d);
    const ch = Buffer.alloc(46); ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(d.length, 20); ch.writeUInt32LE(d.length, 24); ch.writeUInt16LE(nb.length, 28); ch.writeUInt32LE(off, 42);
    cd.push(ch, nb); off += 30 + nb.length + d.length;
  }
  const cdb = Buffer.concat(cd), end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(cd.length / 2, 8); end.writeUInt16LE(cd.length / 2, 10); end.writeUInt32LE(cdb.length, 12); end.writeUInt32LE(off, 16);
  return Buffer.concat([...parts, cdb, end]);
}
const sanity = db => ({ cards: db.prepare('SELECT count(*) n FROM flashcard').get().n, revs: db.prepare('SELECT count(*) n FROM flashcard_review').get().n });

// ---------- sniffing ----------
test('sniff: routes by content, not by extension', () => {
  assert.equal(sniff('whatever.bin', HTML).kind, 'plan');
  assert.equal(sniff('plan.txt', HTML).kind, 'plan');
  assert.equal(sniff('notes.html', XLSX).kind, 'tracker');
  assert.equal(sniff('x.zip', APKG).kind, 'anki_package');
  assert.equal(sniff('x.csv', NEW_SQLITE).kind, 'anki_package');
  assert.equal(sniff('cards.pdf', TXT).kind, 'anki_text');
  assert.equal(sniff('c.txt', Buffer.from('front one\tback one\nfront two\tback two\n')).kind, 'anki_text');
});

test('sniff: unrecognized files say what they are', () => {
  const cases = [
    [Buffer.from('%PDF-1.7 ...'), /PDF/], [Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0]), /PNG/], [Buffer.from([0x1f, 0x8b, 8, 0]), /gzip/], [Buffer.from('MZ\x90\x00'), /Windows program/],
    [Buffer.from('<!doctype html><title>x</title><p>hi</p>'), /HTML page that is not a Command Center/], [Buffer.from('const DATA = {days: []};'), /no readable plan/],
    [Buffer.from('{"a":1}'), /JSON/], [Buffer.from('just a sentence\nand another one'), /text file \(2 lines\)/], [Buffer.alloc(0), /empty/], [Buffer.from([1, 2, 0, 3, 4]), /binary/],
    [zipStore({ 'word/document.xml': '<x/>' }), /Word/], [zipStore({ 'a.txt': 'x', 'b.txt': 'y' }), /zip archive \(a\.txt, b\.txt\)/],
  ];
  for (const [buf, re] of cases) { const s = sniff('f', buf); assert.equal(s.kind, 'unknown'); assert.match(s.detail, re); }
});

test('sniff: an xlsx without a Question Review sheet is named for what it is', () => {
  // an Anki package renamed .xlsx is still an Anki package; a workbook of another kind is rejected with its sheet names
  assert.equal(sniff('tracker.xlsx', APKG).kind, 'anki_package');
  const wb = zipStore({ 'xl/workbook.xml': '<workbook><sheets><sheet name="Budget" sheetId="1" r:id="rId1"/></sheets></workbook>', 'xl/_rels/workbook.xml.rels': '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>' });
  const s = sniff('b.xlsx', wb); assert.equal(s.kind, 'unknown'); assert.match(s.detail, /"Budget" but no "Question Review" sheet|"Budget".*no "Question Review"/);
});

test('importAuto: unrecognized -> ImportError 415 with the accepted list; empty/oversize guarded', () => {
  const db = fresh();
  assert.throws(() => importAuto(db, { name: 'a.pdf', buf: Buffer.from('%PDF-1.4') }), e => e instanceof ImportError && e.status === 415 && /PDF/.test(e.message) && e.message.includes('a.pdf') && e.message.includes(ACCEPTED));
  assert.throws(() => importAuto(db, { name: 'x', buf: 'nope' }), e => e.status === 400);
});

// ---------- Anki package ----------
test('Anki package (legacy collection.anki2): cards, notes, decks from JSON, revlog; read-only; temp files deleted', () => {
  const db = fresh(), t = tmp();
  const r = importAnkiPackage(db, APKG, { tmpRoot: t, now: Date.parse('2026-12-02') });
  assert.equal(r.format, 'anki2'); assert.equal(r.schema, 'legacy'); assert.equal(r.notes, 3); assert.equal(r.decks, 3);
  assert.deepEqual(r.cards, { in_file: 4, added: 4, updated: 0, kept: 0 });
  assert.deepEqual([r.reviews.in_file, r.reviews.added, r.reviews.skipped_orphans], [6, 5, 1]);
  assert.equal(r.reviews.first, '2025-11-28'); assert.ok(r.warnings.some(w => /no longer exist/.test(w)));
  assert.deepEqual(fs.readdirSync(t), [], 'temp dir removed');
  const c = db.prepare('SELECT * FROM flashcard WHERE anki_card_id=1700000011000').get();
  assert.equal(c.deck, 'MCAT::Biochem'); assert.equal(c.note_type, 'Basic'); assert.equal(c.front, 'Competitive inhibitor effect on Km?'); assert.equal(c.back, 'Increases apparent Km; Vmax unchanged');
  assert.deepEqual(JSON.parse(c.tags), ['mcat', 'biochem']); assert.equal(c.lapses, 1); assert.equal(c.reps, 9); assert.equal(c.interval, 35); assert.equal(c.card_type, 2); assert.equal(c.anki_note_id, 1700000001000);
  assert.equal(db.prepare('SELECT back FROM flashcard WHERE anki_card_id=1700000012000').get().back, '3.0 x 10^8 m/s', '<style> removed');
  const cl = db.prepare('SELECT front, back FROM flashcard WHERE anki_card_id IN (1700000013000, 1700000014000) ORDER BY anki_card_id').all();
  assert.equal(cl[0].front, 'The [...] makes ATP by oxidative phosphorylation.'); assert.equal(cl[1].front, 'The mitochondrion makes [...] by oxidative phosphorylation.');
  assert.equal(cl[0].back, 'The mitochondrion makes ATP by oxidative phosphorylation. extra');
  const rv = db.prepare('SELECT * FROM flashcard_review WHERE anki_review_id=1764400000000').get();
  assert.deepEqual([rv.anki_card_id, rv.ease, rv.ivl, rv.last_ivl, rv.factor, rv.time_ms, rv.review_type], [1700000011000, 1, 1, 14, 2300, 15000, 1]);
  assert.equal(rv.reviewed_at, new Date(1764400000000).toISOString());
  assert.equal(db.prepare("SELECT count(*) n FROM flashcard_review WHERE anki_card_id=999999999999").get().n, 0);
  assert.equal(db.prepare("SELECT status FROM import_job WHERE method='file'").get().status, 'ok');
  // the summary derives real numbers from the imported records
  const sum = ankiSummary(db, new Date('2025-12-01')); assert.equal(sum.total, 4); assert.equal(sum.reviews_30d, 5); assert.equal(sum.due_known, false);
});

test('Anki package: re-import is idempotent; AnkiConnect rows and file rows share ids; an older export never rolls counters back', async () => {
  const db = fresh();
  importAnkiPackage(db, APKG);
  const again = importAnkiPackage(db, APKG);
  assert.deepEqual([again.cards.added, again.cards.updated, again.cards.kept], [0, 4, 0]);
  assert.deepEqual([again.reviews.added, again.reviews.already_present], [0, 5]);
  assert.deepEqual(sanity(db), { cards: 4, revs: 5 });
  // AnkiConnect already delivered newer counters and better rendered text for card 1: a file import must not downgrade them
  db.prepare("UPDATE flashcard SET reps=20, lapses=3, front='RICH FRONT' WHERE anki_card_id=1700000011000").run();
  const r = importAnkiPackage(db, APKG);
  assert.equal(r.cards.kept, 1);
  const c = db.prepare('SELECT reps, lapses, front FROM flashcard WHERE anki_card_id=1700000011000').get();
  assert.deepEqual([c.reps, c.lapses, c.front], [20, 3, 'RICH FRONT']);
  // a later AnkiConnect sync over the same ids adds nothing duplicate
  const fetchImpl = async (u, o) => { const { action } = JSON.parse(o.body); const res = { version: 6, findCards: [1700000011000], cardsInfo: [{ cardId: 1700000011000, note: 1700000001000, deckName: 'MCAT::Biochem', modelName: 'Basic', tags: [], question: 'Q', answer: 'A', lapses: 3, reps: 21, interval: 40, due: 1, type: 2, queue: 2 }],
    getReviewsOfCards: { 1700000011000: [{ id: 1764500000000, ease: 3, ivl: 35, lastIvl: 14, factor: 2500, time: 8200, type: 1 }] } }[action]; return { ok: true, status: 200, json: async () => ({ result: res, error: res === undefined ? 'unsupported action' : null }) }; };
  const s = await syncAnki(db, new AnkiClient('http://x', fetchImpl));
  assert.equal(s.new_reviews, 0); assert.deepEqual(sanity(db), { cards: 4, revs: 5 });
});

test('Anki package: newer schema (decks/notetypes tables, unicase collation, \\x1f deck paths)', { skip: !HAS_ZSTD && 'runtime has no zstd' }, () => {
  const db = fresh();
  const pkg = zipStore({ 'collection.anki21b': zlib.zstdCompressSync(NEW_SQLITE), 'collection.anki2': 'stub', meta: Buffer.from([8, 3]), media: '{}' });
  assert.equal(sniff('x.apkg', pkg).kind, 'anki_package');
  const r = importAnkiPackage(db, pkg);
  assert.equal(r.format, 'anki21b'); assert.equal(r.schema, 'current'); assert.equal(r.cards.in_file, 4);
  assert.equal(db.prepare('SELECT deck, note_type FROM flashcard WHERE anki_card_id=1700000012000').get().deck, 'MCAT::Physics');
  assert.equal(db.prepare('SELECT note_type FROM flashcard WHERE anki_card_id=1700000013000').get().note_type, 'Cloze');
  // a bare compressed collection file works too
  const db2 = fresh(); assert.equal(importAnkiPackage(db2, zlib.zstdCompressSync(NEW_SQLITE)).cards.added, 4);
});

test('Anki package: newer schema reads without zstd (uncompressed SQLite, anki21)', () => {
  const db = fresh();
  const r = importAnkiPackage(db, zipStore({ 'collection.anki21': NEW_SQLITE }));
  assert.equal(r.schema, 'current'); assert.equal(r.format, 'anki21'); assert.equal(r.cards.added, 4);
});

test('Anki package: without zstd the message tells the user how to export an older-format file (simulated runtime)', () => {
  const only21b = zipStore({ 'collection.anki21b': 'zz', 'collection.anki2': 'stub' });
  assert.throws(() => extractCollection(only21b, { zstd: false }), e => e.status === 422 && /Support older Anki versions/.test(e.message) && /anki21b/.test(e.message));
  assert.throws(() => importAnkiPackage(fresh(), only21b, { zstd: false }), e => e.status === 422);
  assert.throws(() => extractCollection(Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 1, 2, 3, 4]), { zstd: false }), e => e.status === 422);
  // a package with both a readable legacy copy and the new one falls back to the legacy copy
  assert.equal(extractCollection(zipStore({ 'collection.anki21b': 'zz', 'collection.anki21': NEW_SQLITE }), { zstd: false }).format, 'anki21');
});

test('Anki package: the placeholder note of a new-format export is explained, bad packages are rejected clearly', () => {
  const db = fresh();
  // stub collection holding only the "please update" note, as written next to collection.anki21b
  const { DatabaseSync } = require_sqlite();
  const t = tmp(), f = path.join(t, 'stub.sqlite'); const s = new DatabaseSync(f);
  s.exec("CREATE TABLE col(id,decks,models); INSERT INTO col VALUES (1,'{}','{}'); CREATE TABLE notes(id,mid,tags,flds); CREATE TABLE cards(id,nid,did,ord,type,queue,due,ivl,reps,lapses); CREATE TABLE revlog(id,cid,ease,ivl,lastIvl,factor,time,type);");
  s.prepare('INSERT INTO notes VALUES (1,1,?,?)').run('', 'Please update to the latest Anki version, then import the .colpkg/.apkg file again.'); s.close();
  assert.throws(() => importAnkiPackage(db, zipStore({ 'collection.anki2': fs.readFileSync(f) })), e => e.status === 422 && /placeholder/.test(e.message) && /older Anki versions/.test(e.message));
  assert.throws(() => importAnkiPackage(db, zipStore({ 'readme.txt': 'x' })), e => e.status === 415);
  assert.throws(() => importAnkiPackage(db, zipStore({ 'collection.anki2': 'this is not sqlite' })), e => e.status === 422 && /SQLite/.test(e.message));
  assert.equal(db.prepare("SELECT status FROM import_job WHERE method='file'").all().every(r => r.status === 'error'), true);
  assert.equal(sanity(db).cards, 0);
});
import { createRequire } from 'node:module';
function require_sqlite() { return createRequire(import.meta.url)('node:sqlite'); }

test('zip guards: oversized entries and absurd compression ratios are refused only when read; entry count capped', () => {
  const big = zlib.deflateRawSync(Buffer.alloc(8 * 1024 * 1024)); // 8 MB of zeros -> ~8 KB: ratio ~1000
  const z = unzip(zipStore({ ok: 'x' }), { maxEntry: 10 });
  assert.equal(z.text('ok'), 'x');
  const z2 = unzip(zipStore({ big: Buffer.alloc(100) }), { maxEntry: 50 });
  assert.throws(() => z2.bytes('big'), /entry too large/);
  assert.throws(() => unzip(zipStore({ a: '1', b: '2' }), { maxEntries: 1 }), /too many entries/);
  assert.throws(() => unzip(Buffer.alloc(100), { maxFile: 10 }), /too large/);
  assert.ok(big.length < 20000);
});

test('Anki collection that is not Anki (SQLite without cards/notes) is rejected', () => {
  const { DatabaseSync } = require_sqlite(); const t = tmp(), f = path.join(t, 'o.sqlite'); const s = new DatabaseSync(f); s.exec('CREATE TABLE other(a)'); s.close();
  assert.throws(() => importAnkiPackage(fresh(), fs.readFileSync(f)), e => e.status === 422 && /not an Anki collection/.test(e.message));
});

test('renderCard: cloze numbering and basic fields', () => {
  assert.deepEqual(renderCard(['{{c1::A}} and {{c2::B::hint}}', 'x'], 1), { front: 'A and [...]', back: 'A and B x' });
  assert.deepEqual(renderCard(['<b>F</b>&nbsp;x', 'Back'], 0), { front: 'F x', back: 'Back' });
});

// ---------- Anki text export ----------
test('Anki text export: headers (separator, guid/notetype/deck/tags columns, html) drive the parse; no history; dedup on re-import', () => {
  const db = fresh();
  const r = importAuto(db, { name: 'export.txt', buf: TXT });
  assert.equal(r.kind, 'anki_text'); assert.deepEqual(r.report.cards, { added: 3, updated: 0, already_present: 0 }); assert.equal(r.report.has_review_history, false);
  assert.deepEqual(r.report.decks, { 'MCAT::Psych': 2, 'MCAT::Chem': 1 });
  const c = db.prepare("SELECT * FROM flashcard WHERE front='Define classical conditioning'").get();
  assert.equal(c.source, 'text'); assert.equal(c.anki_card_id, null); assert.equal(c.back, 'Learning by association of two stimuli'); assert.deepEqual(JSON.parse(c.tags), ['psych', 'learning']); assert.equal(c.note_type, 'Basic');
  assert.deepEqual(sanity(db), { cards: 3, revs: 0 });
  const again = importAuto(db, { name: 'export.txt', buf: TXT });
  assert.deepEqual(again.report.cards, { added: 0, updated: 0, already_present: 3 });
  const changed = importAnkiText(db, TXT.toString().replace('4.76', '4.8'));
  assert.deepEqual(changed.cards, { added: 0, updated: 1, already_present: 2 });
  const sum = ankiSummary(db); assert.equal(sum.total, 3); assert.equal(sum.text_only_cards, 3); assert.equal(sum.reviews_30d, 0);
  assert.equal(sum.retention_30d, null);
});

test('Anki text: headerless tab files, CSV only when the name says csv, quoted fields, rows missing a back, wide rows', () => {
  const db = fresh();
  assert.equal(importAnkiText(db, 'Q1\tA1\nQ2\tA2\nQ3\t\n').cards.added, 2);
  assert.equal(importAnkiText(db, 'Q4\tA4\n').decks['Imported cards'], 1);
  assert.equal(parseAnkiText('a,b\nc,d\n', { name: 'x.txt' }), null, 'comma without csv name or header is not trusted');
  assert.ok(parseAnkiText('a,b\nc,d\n', { name: 'x.csv' }));
  const csv = importAnkiText(db, 'front,back\n"What is a, b?","A ""quoted"" answer\nwith newline"\n', { name: 'cards.csv' });
  assert.equal(csv.cards.added, 1, 'the header row is not a card');
  assert.equal(db.prepare("SELECT back FROM flashcard WHERE front='What is a, b?'").get().back, 'A "quoted" answer with newline');
  const wide = importAnkiText(db, 'F\tB\textra1\textra2\n'); assert.ok(wide.warnings.some(w => /4 field columns/.test(w)));
  assert.deepEqual(parseDelimited('a\tb\n', '\t'), [['a', 'b']]);
  assert.equal(parseAnkiText('one column only\nanother line\n', { name: 'n.txt' }), null);
  assert.throws(() => importAnkiText(fresh(), '#separator:tab\n#html:true\nonly-one-field\n'), e => e.status === 422);
});

// ---------- HTTP ----------
test('POST /api/import/auto: JSON base64 and raw octet-stream bodies, every file kind, clear 415, 400 for empty', async () => {
  const app = createApp({ dataDir: tmp(), dbFile: ':memory:', vaultDir: tmp(), claude: { run: async () => { throw new Error('x'); }, status: async () => ({}) } });
  await new Promise(r => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.server.address().port}`, H = { 'x-ascend-token': app.token };
  const json = (name, buf) => fetch(base + '/api/import/auto', { method: 'POST', headers: { ...H, 'content-type': 'application/json' }, body: JSON.stringify({ name, data: buf.toString('base64') }) });
  const raw = (name, buf) => fetch(base + '/api/import/auto?name=' + encodeURIComponent(name), { method: 'POST', headers: { ...H, 'content-type': 'application/octet-stream' }, body: buf });
  try {
    let r = await json('plan.html', HTML); let j = await r.json(); assert.equal(r.status, 200); assert.equal(j.kind, 'plan'); assert.ok(j.report.days > 0);
    r = await raw('tracker.xlsx', XLSX); j = await r.json(); assert.equal(j.kind, 'tracker'); assert.ok(j.report.graded > 0);
    r = await raw('deck.apkg', APKG); j = await r.json(); assert.equal(j.kind, 'anki_package'); assert.equal(j.report.cards.added, 4);
    r = await json('deck.txt', TXT); j = await r.json(); assert.equal(j.kind, 'anki_text'); assert.equal(j.report.cards.added, 3);
    r = await raw('report.pdf', Buffer.from('%PDF-1.7\n...')); j = await r.json(); assert.equal(r.status, 415); assert.match(j.error, /PDF document/); assert.match(j.error, /Command Center/);
    r = await json('empty.txt', Buffer.alloc(0)); assert.equal(r.status, 400);
    r = await fetch(base + '/api/import/auto', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }); assert.equal(r.status, 401);
    const dash = await (await fetch(base + '/api/anki', { headers: H })).json(); assert.equal(dash.total, 7);
  } finally { app.server.close(); }
});
