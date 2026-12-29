// Drop-anywhere import: look at what a file actually IS (its bytes, not its name) and hand it to the right importer.
//   Command Center .html (contains `const DATA =` with days)  -> plan import
//   .xlsx with a "Question Review" sheet                       -> Q Tracker import
//   Anki .apkg / .colpkg / bare collection                     -> Anki file importer (read-only)
//   Anki plain-text export / tab-separated front+back          -> flashcards, no review history
//   anything else                                              -> 415 saying what was detected
import { importCommandCenter } from './plan.js';
import { parseCommandCenter } from './planImport.js';
import { importTracker, trackerCsv } from './trackerImport.js';
import { readWorkbook, unzip } from './xlsx.js';
import { importAnkiPackage, ankiPackageEntries, isSqlite, ImportError } from './ankiFile.js';
import { parseAnkiText, importAnkiText } from './ankiText.js';

export const MAX_IMPORT_BYTES = 512 * 1024 * 1024;
const MAX_TEXT = 30 * 1024 * 1024;
export const ACCEPTED = 'MCAT Ascend imports: a Command Center .html file, a Q Tracker .xlsx (with a "Question Review" sheet) or CSV (Date, Source and Correct columns), an Anki .apkg or .colpkg package, an Anki plain-text export (.txt / .csv with front and back columns), or a .jpg / .png photo or screenshot.';

const MAGIC = [
  [[0x25, 0x50, 0x44, 0x46], 'a PDF document'], [[0x89, 0x50, 0x4e, 0x47], 'a PNG image'], [[0xff, 0xd8, 0xff], 'a JPEG image'], [[0x47, 0x49, 0x46, 0x38], 'a GIF image'],
  [[0x1f, 0x8b], 'a gzip archive'], [[0x37, 0x7a, 0xbc, 0xaf], 'a 7-Zip archive'], [[0x52, 0x61, 0x72, 0x21], 'a RAR archive'], [[0x4d, 0x5a], 'a Windows program'],
  [[0xd0, 0xcf, 0x11, 0xe0], 'an old-format Microsoft Office file (.xls/.doc); save it as .xlsx first'], [[0x7f, 0x45, 0x4c, 0x46], 'an executable'],
];
const startsWith = (b, sig) => sig.every((v, i) => b[i] === v);
const reject = (name, what) => new ImportError(415, `Can't import "${name}": it looks like ${what}. ${ACCEPTED}`);

/** What is this file? Cheap, side-effect free. Returns { kind, detail?, text? } where kind is 'plan'|'tracker'|'anki_package'|'anki_text'|'unknown'. */
export function sniff(name, buf) {
  if (!buf?.length) return { kind: 'unknown', detail: 'an empty file' };
  if (isSqlite(buf)) return { kind: 'anki_package', detail: 'a bare Anki collection database' };
  if (buf.length > 4 && buf[0] === 0x28 && buf[1] === 0xb5 && buf[2] === 0x2f && buf[3] === 0xfd) return { kind: 'anki_package', detail: 'a compressed Anki collection (collection.anki21b)' };
  if (startsWith(buf, [0x50, 0x4b, 0x03, 0x04]) || startsWith(buf, [0x50, 0x4b, 0x05, 0x06])) {
    let z; try { z = unzip(buf, { maxFile: MAX_IMPORT_BYTES, maxEntry: 256 * 1024 * 1024 }); } catch (e) { return { kind: 'unknown', detail: `a zip archive that could not be read (${e.message})` }; }
    const names = z.names();
    if (ankiPackageEntries(names)) return { kind: 'anki_package', detail: 'an Anki package' };
    if (names.includes('xl/workbook.xml')) {
      let sheets; try { sheets = readWorkbook(buf).sheetNames; } catch (e) { return { kind: 'unknown', detail: `an Excel workbook that could not be read (${e.message})` }; }
      return sheets.includes('Question Review') ? { kind: 'tracker', detail: 'a Q Tracker workbook' }
        : { kind: 'unknown', detail: `an Excel workbook with sheets ${sheets.map(s => `"${s}"`).join(', ') || '(none)'} but no "Question Review" sheet` };
    }
    if (names.some(n => n.startsWith('word/'))) return { kind: 'unknown', detail: 'a Word document' };
    if (names.some(n => n.startsWith('ppt/'))) return { kind: 'unknown', detail: 'a PowerPoint file' };
    return { kind: 'unknown', detail: `a zip archive (${names.slice(0, 4).join(', ')}${names.length > 4 ? ', …' : ''})` };
  }
  for (const [sig, what] of MAGIC) if (startsWith(buf, sig)) return { kind: 'unknown', detail: what };
  if (buf.length > MAX_TEXT) return { kind: 'unknown', detail: `a file larger than ${MAX_TEXT / 1048576} MB that is not a recognized package` };
  const head = buf.subarray(0, 8192);
  if (head.includes(0)) return { kind: 'unknown', detail: 'a binary file' };
  const text = buf.toString('utf8').replace(/^﻿/, '');
  if (/const\s+DATA\s*=/.test(text)) {
    let plan; try { plan = parseCommandCenter(text); } catch (e) { return { kind: 'unknown', detail: `an HTML file with a \`const DATA =\` block, but no readable plan in it (${e.message})` }; }
    return { kind: 'plan', detail: `a Command Center plan (${plan.days.length} days)`, text };
  }
  if (/^\s*(<!doctype html|<html)/i.test(text)) return { kind: 'unknown', detail: 'an HTML page that is not a Command Center file (it has no `const DATA =` plan)' };
  if (/^\s*[{[]/.test(text)) return { kind: 'unknown', detail: 'a JSON file' };
  // before the card reader: a tracker saved as CSV has columns too
  if (trackerCsv(text)) return { kind: 'tracker', detail: 'a Q Tracker CSV' };
  const t = parseAnkiText(text, { name });
  if (t) return { kind: 'anki_text', detail: `an Anki text export (${t.rows.length} row${t.rows.length === 1 ? '' : 's'}, ${t.delim === '\t' ? 'tab' : t.delim}-separated)`, text };
  return { kind: 'unknown', detail: `a text file (${text.split(/\r?\n/).filter(Boolean).length} lines) that is not a Command Center plan and has no tab-separated front/back columns` };
}

/** Sniff and import one file. Throws ImportError (status 415 for unrecognized, 422/400 for recognized but unusable). */
export function importAuto(db, { name = 'file', buf }, { vaultDir, tmpRoot } = {}) {
  if (!Buffer.isBuffer(buf)) throw new ImportError(400, 'no file data');
  if (buf.length > MAX_IMPORT_BYTES) throw new ImportError(413, `"${name}" is larger than ${MAX_IMPORT_BYTES / 1048576} MB`);
  const s = sniff(name, buf);
  switch (s.kind) {
    case 'plan': return { kind: 'plan', detected: s.detail, file: name, report: importCommandCenter(db, s.text, { vaultDir }) };
    case 'tracker': return { kind: 'tracker', detected: s.detail, file: name, report: importTracker(db, buf, { vaultDir }) };
    case 'anki_package': return { kind: 'anki_package', detected: s.detail, file: name, report: importAnkiPackage(db, buf, { tmpRoot }) };
    case 'anki_text': return { kind: 'anki_text', detected: s.detail, file: name, report: importAnkiText(db, s.text, { name }) };
    default: throw reject(name, s.detail);
  }
}
export { ImportError };
