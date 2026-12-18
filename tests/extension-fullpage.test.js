// Full-page detection: figures, tables, highlights, struck choices, labelled fields, long passages, frame merging, and the tutor context order.
// Fixture text is invented. DOM tests run reader.js in real Chromium and are skipped without Playwright.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const reader = fs.readFileSync(path.join(root, 'extension/reader.js'), 'utf8').replace(/^export /gm, '');
const panel = fs.readFileSync(path.join(root, 'extension/sidepanel.js'), 'utf8').replace(/\r\n/g, '\n');
const sw = fs.readFileSync(path.join(root, 'extension/sw.js'), 'utf8').replace(/\r\n/g, '\n');
let chromium = null, skip = false;
try { chromium = createRequire(import.meta.url)('playwright').chromium; if (!fs.existsSync(chromium.executablePath())) skip = 'Chromium not installed'; } catch { skip = 'Playwright not installed'; }

async function read(html) {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1000, height: 900 } });
    await page.setContent(html);
    return await page.evaluate(`(() => { ${reader}; return readPage(); })()`);
  } finally { await browser.close(); }
}
const para = n => Array.from({ length: n }, (_, i) => `Segment ${i} of the invented passage describes buffer capacity in a fictional flask.`).join(' ');
const LONG = [para(60), para(60), para(60)]; // ~14k chars across three paragraphs
const fixture = `<!doctype html><main>
<div class="meta"><span>Time Spent: 1:42</span><div>Difficulty: Hard</div><p><b>Content Category:</b> <span>5A</span></p>
<dl><dt>Skill</dt><dd>Skill 3</dd></dl></div>
<section class="passage"><p>${LONG[0]}</p><p>${LONG[1].replace('Segment 7 ', '<mark>Segment 7 </mark>')}</p><p>${LONG[2]}</p>
<p>Some <span style="background-color: rgb(255, 200, 0)">invented key phrase</span> and <span>a plain phrase</span>.</p>
<figure><img alt="Bar chart of invented rate versus flask size" width="120" height="80" src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7"><figcaption>Figure 1. Invented rate by flask size</figcaption></figure>
<table><tr><th>Flask</th><th>Rate</th></tr><tr><td>S</td><td>2.0</td></tr><tr><td>L</td><td>4.5</td></tr></table>
<svg width="200" height="60"><text x="5" y="20">Axis: moles</text></svg></section>
<p>Which statement about the invented flask is best supported?</p>
<ul><li>A. It doubles in size</li><li style="text-decoration: line-through">B. It shrinks quickly</li><li>C. It stays constant</li><li>D. It cannot be known</li></ul>
</main>`;

test('reader: figures, table rows, highlights, struck choice, labelled fields, long passage', { skip }, async () => {
  const s = await read(fixture);
  assert.deepEqual(Object.keys(s.choices), ['A', 'B', 'C', 'D']);
  assert.deepEqual(s.struck, ['B']);
  assert.ok(s.figures.some(f => /Bar chart of invented rate/.test(f)), 'img alt');
  assert.ok(s.figures.some(f => /Figure 1\. Invented rate by flask size/.test(f)), 'caption');
  assert.ok(s.figures.some(f => f.includes('Flask | Rate\nS | 2.0\nL | 4.5')), 'table rows');
  assert.ok(s.figures.some(f => /Axis: moles/.test(f)), 'svg text');
  assert.ok(s.figures.join('\n').length <= 3000);
  assert.ok(s.highlights.some(h => /Segment 7/.test(h)), '<mark>');
  assert.ok(s.highlights.includes('invented key phrase'), 'painted span');
  assert.ok(!s.highlights.includes('a plain phrase'));
  assert.equal(s.timeSpent, 102);
  assert.equal(s.difficulty, 'Hard');
  assert.equal(s.contentCategory, '5A');
  assert.equal(s.skill, 'Skill 3');
  assert.equal(s.confidence, undefined, 'never guessed');
  assert.equal(s.foundationalConcept, undefined);
  assert.ok(s.passage.length > 8000 && s.passage.length <= 12000, `passage ${s.passage.length}`);
  assert.match(s.passage, /Segment 0 of the invented passage/, 'keeps the start of the passage');
});

test('reader: metadata tables are not figures, and no signals means empty arrays', { skip }, async () => {
  const s = await read(`<main><table><tr><td>Difficulty:</td><td>Easy</td></tr><tr><td>Time Spent:</td><td>45 sec</td></tr></table>
    <p>Pick one.</p><ol><li>A. alpha</li><li>B. beta</li><li>C. gamma</li></ol></main>`);
  assert.deepEqual(s.figures, []); assert.deepEqual(s.highlights, []); assert.deepEqual(s.struck, []);
  assert.equal(s.difficulty, 'Easy'); assert.equal(s.timeSpent, 45);
});

const fn = name => new Function(new RegExp(`function ${name}[\\s\\S]*?\\n}\\n`).exec(panel)[0] + `return ${name};`)();

test('mergeFrames: passage from another frame, unions, labelled fields from any frame', () => {
  const mergeFrames = fn('mergeFrames');
  const long = 'Invented passage sentence. '.repeat(40);
  const main = { kind: 'question', frame: false, length: 500, stem: 'Which?', passage: null, choices: { A: 'a', B: 'b', C: 'c' }, selection: '', figures: ['Image: one'], highlights: ['h1'], struck: ['B'], url: 'u', title: 't', host: 'h' };
  const sub = { kind: 'page', frame: true, length: 900, text: long, choices: {}, selection: '', figures: ['Image: one', 'Table:\nx | y'], highlights: ['h2'], struck: ['D'], difficulty: 'Hard', timeSpent: 30 };
  const m = mergeFrames([{ result: main }, { result: sub }, { result: null }]);
  assert.equal(m.passage, long.slice(0, 12000)); assert.equal(m.kind, 'passage-question');
  assert.deepEqual(m.figures, ['Image: one', 'Table:\nx | y']); assert.deepEqual(m.highlights, ['h1', 'h2']); assert.deepEqual(m.struck, ['B', 'D']);
  assert.equal(m.difficulty, 'Hard'); assert.equal(m.timeSpent, 30);
  const m2 = mergeFrames([{ result: main }, { result: { ...sub, passage: 'explicit passage' } }]);
  assert.equal(m2.passage, 'explicit passage');
});

test('pageContext: passage, figures, highlights, struck, fields survive; the long explanation is what gets cut', () => {
  const body = /function pageContext[\s\S]*?\n}\n/.exec(panel)[0];
  const ctxFor = (snap, max) => new Function('page', 'pick', body + 'return pageContext;')({ snap }, { mine: 'C', keyans: 'A' })(max);
  const snap = { stem: 'Which?', choices: { A: 'aa', B: 'bb', C: 'cc' }, passage: 'P'.repeat(9000), figures: ['Image: fig'], highlights: ['hl text'], struck: ['B', 'D'],
    difficulty: 'Hard', timeSpent: 102, explanation: 'E'.repeat(2500), title: 't', text: '' };
  const out = ctxFor(snap, 12000);
  assert.ok(out.length <= 12000);
  const order = ['Question: Which?', 'Student chose: C', 'Correct answer: A', 'Passage:', 'Figures:', 'Student highlighted: "hl text"', 'Student crossed out: B, D', 'time spent 102 s', 'difficulty Hard', 'Explanation on page:'].map(k => out.indexOf(k));
  assert.ok(order.every(i => i >= 0), JSON.stringify(order)); assert.deepEqual([...order].sort((a, b) => a - b), order);
  assert.ok(out.includes('P'.repeat(9000)), 'whole passage kept');
  assert.ok(out.length - out.indexOf('Explanation on page:') > 100);
  // tight budget: passage and the small blocks stay, explanation is cut first
  const tight = ctxFor({ ...snap, passage: 'P'.repeat(500) }, 700);
  assert.ok(tight.includes('P'.repeat(300)) && tight.includes('Student crossed out: B, D'));
  assert.ok(!tight.includes('E'.repeat(300)), 'explanation cut');
  assert.ok(tight.length <= 700);
});

test('panel caps are 12000 and detected fields feed the autofill without overriding the student', () => {
  assert.ok(!/3900/.test(panel));
  assert.match(panel, /s\.confidence && !userTouched\.conf/);
  assert.match(panel, /Also detected:/);
});

// ---- answer choices and figure images across frames ----
const PIXEL = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
const CHOICES_FRAME = `<main><p>Which statement about the invented flask is best supported by Figure 1?</p>
<ul><li>A. The rate doubles when the flask volume doubles, because the invented catalyst is not saturated</li><li>B. The rate is unchanged by flask size, which means the catalyst is fully saturated at every volume tested</li>
<li>C. The rate falls as the flask grows, since the invented reagent is diluted below its binding constant</li><li>D. Nothing can be concluded without a second invented trial at a different temperature</li></ul></main>`;
const PASSAGE_FRAME = `<main><p>${para(20)}</p><figure><img alt="Bar chart of invented rate versus flask size" width="300" height="200" src="${PIXEL}"><figcaption>Figure 1. Invented rate by flask size</figcaption></figure>
<img alt="Company logo" width="300" height="120" src="${PIXEL}#logo"><img alt="tick" width="24" height="24" src="${PIXEL}#tick"></main>`;

test('choices in one frame, passage + <img> figure in another: merged context keeps the full choice text, passage and the figure image', { skip }, async () => {
  const mergeFrames = fn('mergeFrames');
  const a = await read(CHOICES_FRAME), b = await read(PASSAGE_FRAME);
  a.frame = false; b.frame = true; b.url = 'u2';
  for (const order of [[a, b], [b, a]]) {
    const m = mergeFrames(order.map(result => ({ result })));
    assert.deepEqual(Object.keys(m.choices), ['A', 'B', 'C', 'D']);
    assert.equal(m.choices.D, 'Nothing can be concluded without a second invented trial at a different temperature');
    assert.match(m.passage, /Segment 0 of the invented passage/); assert.equal(m.kind, 'passage-question');
    assert.equal(m.images.length, 1, 'one real figure: the logo and the 24px tick are skipped');
    assert.match(m.images[0].src, /^data:image\/gif/); assert.ok(m.images[0].w >= 80 && m.images[0].h >= 80);
    const body = /function pageContext[\s\S]*?\n}\n/.exec(panel)[0];
    const out = new Function('page', 'pick', body + 'return pageContext;')({ snap: m }, {})(12000);
    for (const c of Object.values(m.choices)) assert.ok(out.includes(c), `choice text missing from context: ${c}`);
    for (const l of ['A. The rate doubles', 'B. The rate is unchanged', 'C. The rate falls', 'D. Nothing can be concluded']) assert.ok(out.includes(l), l);
    assert.match(out, /Figure 1\. Invented rate by flask size/);
  }
  // a frame with all the choices is used when the best-ranked frame only saw some of them
  const m2 = mergeFrames([{ result: { kind: 'passage-question', frame: false, length: 9000, text: 'x'.repeat(2000), stem: 'Stem here?', choices: { A: 'only a' }, figures: [], highlights: [], struck: [] } },
    { result: { kind: 'question', frame: true, length: 100, stem: null, choices: { A: 'aa', B: 'bb', C: 'cc', D: 'dd' }, figures: [], highlights: [], struck: [] } }]);
  assert.deepEqual(Object.keys(m2.choices), ['A', 'B', 'C', 'D']);
});

test('reader images: at most 3, sizeable figures only; icons, logos, nav chrome and duplicates are left out', { skip }, async () => {
  const imgs = n => Array.from({ length: n }, (_, i) => `<img alt="Plot ${i}" width="200" height="150" src="${PIXEL}#p${i}">`).join('');
  const s = await read(`<nav><img alt="Plot nav" width="200" height="150" src="${PIXEL}#nav"></nav><main><img alt="x" width="79" height="200" src="${PIXEL}#thin">
    <img class="site-icon" width="200" height="200" src="${PIXEL}#i"><svg width="200" height="150"><rect width="200" height="150"/></svg>${imgs(5)}</main>`);
  assert.equal(s.images.length, 3);
  assert.deepEqual(s.images.map(i => i.kind), ['svg', 'img', 'img']);
  assert.equal(s.images[0].src, null, 'inline svg has no address: it is captured from the screen');
  assert.ok(s.images.every(i => i.w >= 80 && i.h >= 80 && i.vw > 0 && i.vh > 0));
  assert.ok(!s.images.some(i => /#(nav|thin|i)$/.test(i.src || '')));
  assert.deepEqual((await read('<main><p>No pictures here.</p></main>')).images, []);
});

test('service worker helpers: long edge capped at 1568 px, screenshot crop scales with the device and needs the figure on screen', () => {
  const fitSize = new Function(/function fitSize[\s\S]*?\n}\n/.exec(sw)[0] + 'return fitSize;')();
  const cropBox = new Function(/function cropBox[\s\S]*?\n}\n/.exec(sw)[0] + 'return cropBox;')();
  assert.deepEqual(fitSize(3136, 1568, 1568), { w: 1568, h: 784 }); assert.deepEqual(fitSize(800, 600, 1568), { w: 800, h: 600 });
  assert.deepEqual(fitSize(1000, 4000, 1568), { w: 392, h: 1568 });
  assert.deepEqual(cropBox({ x: 100, y: 50, w: 300, h: 200 }, 1000, 800, 2000), { sx: 200, sy: 100, sw: 600, sh: 400 }); // dpr 2
  assert.deepEqual(cropBox({ x: 900, y: 50, w: 300, h: 200 }, 1000, 800, 1000), null, 'mostly off screen');
  assert.deepEqual(cropBox({ x: -50, y: 0, w: 300, h: 100 }, 1000, 800, 1000), { sx: 0, sy: 0, sw: 250, sh: 100 }, 'partly off the left edge is clipped');
  assert.match(sw, /--input-format|createImageBitmap/); assert.match(sw, /FIG_MAX_EDGE = 1568/); assert.match(sw, /captureVisibleTab/);
});
