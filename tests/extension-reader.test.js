// Runs extension/reader.js against synthetic qbank-style fixtures in real Chromium (no extension, no network).
// Skipped when Playwright/Chromium is not installed. Fixture content is invented; nothing here is qbank text.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FIX = path.join(root, 'tests/fixtures/qbank');
const src = fs.readFileSync(path.join(root, 'extension/reader.js'), 'utf8').replace(/^export /gm, '');
let chromium = null, skip = false;
try { chromium = createRequire(import.meta.url)('playwright').chromium; if (!fs.existsSync(chromium.executablePath())) skip = 'Chromium not installed'; } catch { skip = 'Playwright not installed'; }

async function withPage(fn) {
  const browser = await chromium.launch({ headless: true });
  try { const page = await browser.newPage({ viewport: { width: 1000, height: 900 } }); await fn(page); } finally { await browser.close(); }
}
const run = (page, name, fn) => page.goto(pathToFileURL(path.join(FIX, name)).href).then(() => page.evaluate(`(() => { ${src}; return ${fn}(); })()`));

test('reader: UWorld-style layout (radio + split letter spans, class markers, Explanation heading, crumbs, meta table)', { skip }, () => withPage(async page => {
  const s = await run(page, 'uworld-like.html', 'readPage');
  assert.equal(s.kind, 'question');
  assert.deepEqual(Object.keys(s.choices), ['A', 'B', 'C', 'D']);
  assert.equal(s.choices.C, 'Carrier-mediated active transport');
  assert.equal(s.chosen, 'B'); assert.equal(s.correct, 'C');
  assert.equal(s.qid, '70214'); assert.equal(s.position, '3 of 20');
  assert.match(s.stem, /FIXTURE-STEM-ZETA/);
  assert.match(s.explanation, /FIXTURE-EXPL-OMEGA/);
  assert.ok(!/Time Spent/i.test(s.explanation), 'explanation stops before timing line');
  assert.equal(s.timeSpent, 72);
  assert.equal(s.subject, 'Biology'); assert.equal(s.system, 'Cell biology'); assert.equal(s.topic, 'Membrane transport');
  assert.deepEqual(s.breadcrumb, ['Home', 'Qbank', 'Biology', 'Cell Membrane Transport']);
  assert.equal(s.detection.choices, 'structure');
  assert.equal(s.hasExplanation, true);
}));

test('reader: AAMC-style layout (ARIA radiogroup, hidden "Correct answer" label, labelled section, content category)', { skip }, () => withPage(async page => {
  const s = await run(page, 'aamc-like.html', 'readPage');
  assert.equal(s.kind, 'question');
  assert.deepEqual(Object.keys(s.choices), ['A', 'B', 'C', 'D']);
  assert.equal(s.chosen, 'B'); assert.equal(s.correct, 'C');
  assert.equal(s.position, '14 of 59');
  assert.match(s.stem, /FIXTURE-STEM-KAPPA/);
  assert.match(s.explanation, /FIXTURE-EXPL-SIGMA/);
  assert.equal(s.topic, 'Transport of ions across membranes');
}));

test('reader: unlettered bullet list, data-correct + class markers, details/summary rationale, text breadcrumb', { skip }, () => withPage(async page => {
  const s = await run(page, 'generic-unlettered.html', 'readPage');
  assert.equal(s.kind, 'question');
  assert.deepEqual(Object.keys(s.choices), ['A', 'B', 'C', 'D']);
  assert.equal(s.choices.A, 'pH equals pKa');
  assert.equal(s.chosen, 'B'); assert.equal(s.correct, 'C');
  assert.match(s.stem, /FIXTURE-STEM-LAMBDA/);
  assert.match(s.explanation, /FIXTURE-EXPL-TAU/);
  assert.equal(s.topic, 'Acids and bases');
  assert.deepEqual(s.breadcrumb, ['Home', 'Chemistry', 'Acids and bases']);
  // "The correct answer is a statement..." is prose, never choice A
  assert.notEqual(s.correct, 'A');
}));

test('reader: unanswered question has choices and stem but never invents an answer', { skip }, () => withPage(async page => {
  const s = await run(page, 'unanswered.html', 'readPage');
  assert.equal(s.kind, 'question');
  assert.equal(Object.keys(s.choices).length, 4);
  assert.equal(s.chosen, null); assert.equal(s.correct, null); assert.equal(s.explanation, null);
  assert.match(s.stem, /FIXTURE-STEM-MU/);
}));

test('reader: an ordinary bullet list is not mistaken for answer choices', { skip }, () => withPage(async page => {
  const s = await run(page, 'article.html', 'readPage');
  assert.notEqual(s.kind, 'question');
  assert.deepEqual(s.choices, {});
}));

test('skeletonPage: structure only, no page text, bounded', { skip }, () => withPage(async page => {
  for (const f of ['uworld-like.html', 'aamc-like.html', 'generic-unlettered.html']) {
    const k = await run(page, f, 'skeletonPage');
    const blob = k.lines.join('\n');
    assert.ok(k.nodes > 10 && k.lines.length === k.nodes);
    for (const leak of ['FIXTURE', 'Carrier', 'potassium', 'Biology', 'Question Id', 'Explanation', '70214', 'pKa']) assert.ok(!blob.includes(leak), `${f} skeleton leaked "${leak}"`);
  }
  const k = await run(page, 'uworld-like.html', 'skeletonPage');
  const blob = k.lines.join('\n');
  assert.match(blob, /input\[type=radio name\]/);
  assert.match(blob, /div\.choice\.incorrect/);
  assert.match(blob, /\{checked\}/);
}));

test('reader: answers marked only by check/x icons', { skip }, () => withPage(async page => {
  const s = await run(page, 'icon-marked.html', 'readPage');
  assert.equal(s.correct, 'D'); assert.equal(s.chosen, 'B');
}));

test('reader: answers marked only by green/red background colour', { skip }, () => withPage(async page => {
  const s = await run(page, 'color-marked.html', 'readPage');
  assert.equal(s.correct, 'C'); assert.equal(s.chosen, 'B');
}));

test('reader: a single highlighted row is read as the pick, with no invented correct answer', { skip }, () => withPage(async page => {
  const s = await run(page, 'highlight-only.html', 'readPage');
  assert.equal(s.chosen, 'C'); assert.equal(s.correct, null);
}));

test('reader: answer-choice buttons (letter/text divs, is-selected, correct + icon-check), hidden cards skipped', { skip }, () => withPage(async page => {
  const s = await run(page, 'officialprep-like.html', 'readPage');
  assert.deepEqual(Object.keys(s.choices), ['A', 'B', 'C', 'D']);
  assert.equal(s.choices.B, 'No, beta reason');
  assert.equal(s.chosen, 'B'); assert.equal(s.correct, 'A');
  assert.equal(s.detection.choices, 'buttons');
  assert.match(s.stem, /FIXTURE-STEM-SIGMA/);
}));

test('reader: answered right with only the green choice marked and a "Correct" banner', { skip }, () => withPage(async page => {
  const s = await run(page, 'right-answer.html', 'readPage');
  assert.equal(s.correct, 'B'); assert.equal(s.chosen, 'B'); assert.equal(s.verdict, 'right');
}));

test('reader: AAMC review graded right at the container beats stray "Your answer" text from an offscreen card', { skip }, () => withPage(async page => {
  const s = await run(page, 'aamc-review-right.html', 'readPage');
  assert.equal(s.correct, 'B'); assert.equal(s.chosen, 'B'); assert.equal(s.verdict, 'right');
}));

test('reader: AAMC review box with is-hidden class still counts as graded right', { skip }, () => withPage(async page => {
  const s = await run(page, 'aamc-review-hidden.html', 'readPage');
  assert.equal(s.correct, 'D'); assert.equal(s.chosen, 'D'); assert.equal(s.verdict, 'right');
}));
