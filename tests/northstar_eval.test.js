// Fixed evaluation for north-star gap 17: a flagged answer on a qbank results page must reach the fix queue, even when right.
// Invented pages, ids and labels only. Each row is run the whole way: the page reader in Chromium, the side panel's own row
// mapping, the bulk import and dueMisses(). Score = rows that end up on the correct side of the queue, out of all rows.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { openDb } from '../server/db.js';
import { seedCurriculum } from '../server/engine/curriculum.js';
import { bulkAttempts } from '../server/engine/bulkAttempts.js';
import { dueMisses } from '../server/engine/services.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const src = fs.readFileSync(path.join(root, 'extension/tablereader.js'), 'utf8').replace(/^export /gm, '');
const panel = fs.readFileSync(path.join(root, 'extension/sidepanel.js'), 'utf8');
const toSent = new Function(`return ${/rows: imp\.rows\.filter\(.*?\)\.map\((x => \(\{.*?\}\))\) \} \}\);/.exec(panel)[1]}`)();
let chromium = null, skip = false;
try { chromium = createRequire(import.meta.url)('playwright').chromium; if (!fs.existsSync(chromium.executablePath())) skip = 'Chromium not installed'; } catch { skip = 'Playwright not installed'; }

// row: [correct, wanted in queue, html for the number cell's extra, html for the last cell, <tr> attributes]
const page = (lastHead, rows) => ({
  want: rows.map(r => r[1]),
  html: `<table><tr><th>Question</th><th>Subject</th><th>Result</th>${lastHead ? `<th>${lastHead}</th>` : ''}</tr>${rows.map(
    ([ok, , extra = '', last = '', attrs = ''], i) => `<tr ${attrs}><td>${100 + i}${extra}</td><td>Biology</td><td>${ok ? 'Correct' : 'Incorrect'}</td>${lastHead ? `<td>${last}</td>` : ''}</tr>`).join('')}</table>`,
});
const R = true, W = false, IN = true, OUT = false;
const icon = (cls, label = '') => `<i class="${cls}"${label ? ` aria-label="${label}"` : ''} style="display:inline-block;width:8px;height:8px"></i>`;

const SCENARIOS = [
  // flagged answers in different markup styles
  ['2026-12-30', 'Flag column, Yes/No', page('Flag', [[R, IN, '', 'Yes'], [R, OUT, '', 'No'], [W, IN, '', 'No']])],
  ['2027-01-03', 'Flagged column, glyph', page('Flagged', [[R, IN, '', '⚑'], [R, OUT], [W, IN, '', '⚑']])],
  ['2027-01-07', 'Flag column, icon only on flagged rows', page('Flag', [[R, IN, '', icon('fa fa-flag')], [R, OUT], [R, OUT]])],
  ['2027-01-12', 'labelled icon beside the number', page('', [[R, IN, icon('mk', 'Flagged')], [R, OUT], [W, IN]])],
  ['2027-01-16', 'flagged row class', page('', [[R, IN, '', '', 'class="row flagged"'], [R, OUT, '', '', 'class="row"']])],
  ['2027-01-21', 'Marked column, checkboxes', page('Marked', [[R, IN, '', '<input type="checkbox" checked>'], [R, OUT, '', '<input type="checkbox">']])],
  ['2027-01-25', 'pressed flag button', page('Flag', [[R, IN, '', '<button aria-label="Flag" aria-pressed="true">f</button>'], [R, OUT, '', '<button aria-label="Flag" aria-pressed="false">f</button>']])],
  // things that look like a flag and are not one: these must stay out of the queue
  ['2027-01-29', 'an unset flag button on every row', page('Flag', [[R, OUT, '', '<button aria-label="Flag question">' + icon('fa-regular fa-flag') + '</button>'], [R, OUT, '', '<button aria-label="Flag question">' + icon('fa-regular fa-flag') + '</button>']])],
  ['2027-02-02', 'bookmarked, unflagged, not flagged, graded marks', page('', [[R, OUT, icon('bookmarked', 'Bookmarked')], [R, OUT, icon('unflagged', 'Not flagged')], [R, OUT, icon('marked-correct', 'Marked correct')], [R, OUT, '', '', 'class="not-flagged"']])],
  ['2027-02-07', 'no flag anywhere', page('', [[R, OUT], [R, OUT], [W, IN]])],
  ['2027-02-11', 'Flag column, explicit no values', page('Flag', [[R, OUT, '', 'No'], [R, OUT, '', '-'], [R, OUT, '', '0'], [W, IN, '', '']])],
];
const total = SCENARIOS.reduce((n, [, , p]) => n + p.want.length, 0);

test('gap 17: flagged answers on an imported results page reach the fix queue, and nothing else extra does', { skip }, async () => {
  const browser = await chromium.launch({ headless: true });
  let score = 0; const misses = [];
  try {
    const tab = await browser.newPage();
    for (const [date, name, { html, want }] of SCENARIOS) {
      await tab.route('http://qbank.invalid/**', r => r.fulfill({ contentType: 'text/html; charset=utf-8', body: html }));
      await tab.goto('http://qbank.invalid/results/1');
      const found = await tab.evaluate(`(() => { ${src}; return readResultsPage(); })()`);
      await tab.unroute('http://qbank.invalid/**');
      const db = openDb(':memory:'); seedCurriculum(db);
      bulkAttempts(db, { source: 'uworld', test_id: `invented ${name}`, taken_on: date, rows: found.rows.map(toSent) });
      const queued = new Set(dueMisses(db).items.map(m => m.external_id.split('/')[1]));
      for (const [i, inQueue] of want.entries()) {
        if (queued.has(String(100 + i)) === inQueue) score++; else misses.push(`${date} ${name}: row ${100 + i}`);
      }
    }
  } finally { await browser.close(); }
  console.log(`# NORTHSTAR gap 17 score: ${score}/${total}`);
  assert.equal(score, total, misses.join('\n'));
});
