// Loads the real unpacked extension into Chromium and drives its side panel against a live app instance.
// Anki is a protocol double (same request/response shape as AnkiConnect v6).
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import assert from 'node:assert/strict';
import { createApp } from '../server/app.js';
import { AnkiClient } from '../server/engine/anki.js';

const { chromium } = createRequire(import.meta.url)('playwright');
const notes = [];
const ankiFetch = async (url, opts) => {
  const { action, params } = JSON.parse(opts.body);
  if (action === 'addNote') notes.push(params.note);
  const res = { version: 6, createDeck: 1, canAddNotes: [true], addNote: 1000 + notes.length, findCards: [], cardsInfo: [], getReviewsOfCards: {} }[action];
  return { ok: true, json: async () => ({ result: res, error: null }) };
};
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ext-e2e-'));
const vaultDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ext-e2e-vault-'));
fs.cpSync(path.resolve('vault'), vaultDir, { recursive: true });
const aiRequests = [];
// Claude Code runner stub: records what would be sent to the CLI (the prompt goes on stdin in the real runner).
const claude = {
  run: async ({ system, prompt, model, onText }) => {
    aiRequests.push({ system, prompt, model });
    if (/atomic Anki card/.test(system)) return { text: JSON.stringify({ front: 'What stays constant when light enters glass?', back: 'Frequency' }), model };
    if (/EXPLAIN_GRADE/.test(prompt)) { const t = JSON.stringify({ pass: true, missing: [], hints: [], feedback: 'Core idea is there.' }); onText?.(t); return { text: t, model, usage: { input_tokens: 1, output_tokens: 3 }, firstTokenMs: 1 }; }
    if (/Write 5 atomic Anki cards/.test(prompt)) { const t = JSON.stringify({ cards: [{ front: 'Stub front: what rises with a competitive inhibitor?', back: 'Apparent Km' }, { cloze: 'Stub cloze: Vmax is {{c1::unchanged}}.', extra: 'More substrate wins.' }] }); onText?.(t); return { text: t, model, usage: { input_tokens: 1, output_tokens: 3 }, firstTokenMs: 1 }; }
    if (/ANALYSIS_JSON/.test(prompt)) { const t = JSON.stringify({ gap: 'Treated temperature sensitivity as irrelevant.', aamc_logic: 'Link rate saturation and energy use to a carrier.', move_528: 'Name the process, test each option against two clues.' }); onText?.(t); return { text: t, model, usage: { input_tokens: 1, output_tokens: 3 }, firstTokenMs: 1 }; }
    onText?.('Stub tutor answer.');
    return { text: 'Stub tutor answer.', model, usage: { input_tokens: 1, output_tokens: 3 }, firstTokenMs: 1 };
  },
  status: async () => ({ installed: true, version: 'stub', signed_in: true, error: null }),
};
const app = createApp({ dataDir, vaultDir, anki: new AnkiClient('http://x', ankiFetch), claude });
await new Promise(r => app.server.listen(4317, '127.0.0.1', r));

// A qbank-like site: the question lives in an iframe (as many qbanks render it) and changes without a reload.
const Q1 = `<div class="hdr">Question Id: 48213</div><p>Item 7 of 40</p>
<p>A researcher adds compound X to an enzyme assay. At saturating substrate the maximum rate is unchanged, but the substrate concentration needed for half-maximal rate rises. Which best describes compound X?</p>
<ul><li class="answer-choice"><input type="radio" name="a"> A. An uncompetitive inhibitor</li>
<li class="answer-choice selected"><input type="radio" name="a" checked> B. A noncompetitive inhibitor</li>
<li class="answer-choice correct-answer"><input type="radio" name="a"> C. A competitive inhibitor</li>
<li class="answer-choice"><input type="radio" name="a"> D. An irreversible inhibitor</li></ul>
<button class="flag-btn is-flagged" aria-label="Flag question">⚑</button>
<h3>Explanation</h3><p>Correct answer: C. Raising apparent Km with unchanged Vmax indicates competitive inhibition.</p><p>Time Spent: 1 min 32 sec</p>`;
// A UWorld-like test results table (synthetic). Has a question-text column that must never be read, an omitted row, and icon-only results.
const RESULTS = `<!doctype html><title>Test Results - Block 3</title><body><main><h1>Results</h1>
<table class="results"><thead><tr><th>Question ID</th><th>Subject</th><th>Topic</th><th>Question Text</th><th>Result</th><th>Time</th><th>% Others Correct</th><th>Flag</th></tr></thead><tbody>
<tr><td>1001</td><td>Biology</td><td>Digestive System</td><td>SECRET-STEM-A a long proprietary question about enzymes that must never be sent anywhere at all</td><td><span class="ic ok" aria-label="Correct">&#10003;</span></td><td>1:05</td><td>71%</td><td><i class="fa fa-flag" style="display:inline-block;width:8px;height:8px"></i></td></tr>
<tr><td>1002</td><td>Physics</td><td>Fluid Dynamics</td><td>SECRET-STEM-B another long proprietary question text that must never be sent anywhere</td><td><span class="ic bad" aria-label="Incorrect">&#10007;</span></td><td>1:35</td><td>40%</td><td></td></tr>
<tr><td>1003</td><td>Psychology</td><td>Memory</td><td>SECRET-STEM-C</td><td>Correct</td><td>45 sec</td><td>66%</td><td></td></tr>
<tr><td>1004</td><td>Chemistry</td><td>Acid Base Chemistry</td><td>SECRET-STEM-D</td><td>Incorrect</td><td>2:10</td><td>35%</td><td></td></tr>
<tr><td>1005</td><td>Biochemistry</td><td>Enzyme Kinetics</td><td>SECRET-STEM-E</td><td>Omitted</td><td></td><td>50%</td><td></td></tr>
<tr><td>1006</td><td>Biochemistry</td><td>Enzyme Kinetics</td><td>SECRET-STEM-F</td><td>Correct</td><td>0:58</td><td>80%</td><td></td></tr>
</tbody></table></main></body>`;
const site = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html' });
  if (req.url === '/frame') return res.end(`<!doctype html><title>q</title><body><main id="q">${Q1}</main></body>`);
  const fx = /^\/f\/([\w-]+\.html)$/.exec(req.url); // synthetic qbank-style layouts
  if (fx) return res.end(fs.readFileSync(path.resolve('tests/fixtures/qbank', fx[1])));
  if (req.url.startsWith('/results')) return res.end(RESULTS);
  res.end('<!doctype html><title>Practice Block</title><p id="t">Competitive inhibitors raise apparent Km; Vmax is unchanged.</p><iframe id="f" src="/frame" width="800" height="600"></iframe>');
});
await new Promise(r => site.listen(0, '127.0.0.1', r));

const userDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ext-profile-'));
const ext = path.resolve('extension');
const ctx = await chromium.launchPersistentContext(userDir, { channel: 'chromium', headless: true, args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`] });
let passed = 0;
// Log attempt is gated on "explain it back": it must refuse first, then log once the explanation is approved.
const explainAndLog = async panel => {
  const count = () => app.db.prepare('SELECT count(*) n FROM question_attempt').get().n;
  const before = count();
  await panel.click('#logq');
  await panel.waitForFunction(() => document.getElementById('toast').textContent.includes('Explain it back'));
  assert.equal(count(), before, 'logged without an approved explanation');
  await panel.fill('#explain', 'My pick fails because it predicts a different change; the key matches what the data show.');
  await panel.click('#checkexp');
  await panel.waitForSelector('#expfb:has-text("Approved.")');
  await panel.click('#logq');
  await panel.waitForFunction(() => document.getElementById('toast').textContent.includes('Missed'));
  assert.equal(count(), before + 1);
  // a logged miss drafts cards to pick from; nothing goes to Anki until "Send to Anki"
  const sent = notes.length;
  await panel.waitForFunction(() => document.querySelectorAll('#cardpicks .cardpick').length === 2);
  assert.equal(notes.length, sent);
  await panel.click('.tabs button[data-tab=log]');
};
const step = async (n, fn) => { await fn(); passed++; console.log('ok -', n); };
try {
  let [sw] = ctx.serviceWorkers(); if (!sw) sw = await ctx.waitForEvent('serviceworker');
  const id = new URL(sw.url()).host;
  const sitePage = await ctx.newPage();
  await sitePage.goto(`http://127.0.0.1:${site.address().port}/`);
  await sitePage.waitForSelector('iframe');
  await sitePage.frameLocator('#f').locator('li').first().waitFor();
  await sitePage.evaluate(() => { const r = document.createRange(); r.selectNodeContents(document.getElementById('t')); getSelection().removeAllRanges(); getSelection().addRange(r); });
  const panel = await ctx.newPage();
  await panel.goto(`chrome-extension://${id}/sidepanel.html`);

  await step('wrong key is rejected', async () => {
    await panel.fill('#key', 'nope'); await panel.click('#save');
    await panel.waitForSelector('#status.bad'); await panel.waitForSelector('#setupwhy:has-text("didn")');
  });
  await step('correct key connects', async () => {
    await panel.fill('#key', app.token); await panel.click('#save');
    await panel.waitForSelector('#status.ok');
  });
  await step('reads the question inside the iframe and adapts (choices, your answer, correct answer, ID, concept)', async () => {
    await panel.evaluate(async () => { const [t] = await chrome.tabs.query({ url: 'http://127.0.0.1/*' }); await chrome.tabs.update(t.id, { active: true }); });
    await panel.click('#reread');
    await panel.waitForFunction(() => document.getElementById('kind').textContent.startsWith('Question'));
    await panel.waitForSelector('.fact.concept:has-text("Enzyme inhibition")');
    const facts = await panel.locator('#detected').innerText();
    for (const f of ['4 choices', 'ID 48213', 'You: B', 'Correct: C']) assert.ok(facts.includes(f), `missing "${f}" in: ${facts}`);
    assert.match(await panel.locator('#detailbody .expl').textContent(), /Raising apparent Km with unchanged Vmax/); // explanation was read
    assert.match(facts, /maximum rate is unchanged/);
    assert.equal(await panel.locator('#whywrong').isVisible(), true);
  });
  await step('Log tab is pre-filled from the page and logs correctly', async () => {
    await panel.click('.tabs button[data-tab=log]');
    assert.equal(await panel.locator('#mine button.on').innerText(), 'B');
    assert.equal(await panel.locator('#keyans button.on').innerText(), 'C');
    assert.equal(await panel.locator('#result button.on').getAttribute('data-v'), '0');
    assert.equal(await panel.inputValue('#qid'), '48213');
    assert.equal(await panel.inputValue('#concept'), 'Enzyme inhibition (1A)');
    assert.equal(await panel.inputValue('#secs'), '92');                                   // page's "Time Spent"
    assert.equal(await panel.locator('#conf button.on').getAttribute('data-v'), '2');      // flagged on the page → Unsure
    assert.equal(await panel.locator('#secs.auto, #qid.auto, #concept.auto').count(), 3);  // marked as filled from page
    assert.equal(await panel.inputValue('#reason'), '');                                     // never invented
    await panel.click('#conf button[data-v="3"]');
    await explainAndLog(panel);
    const a = app.db.prepare('SELECT a.my_answer, a.correct_answer, a.confidence, a.correct, q.external_id, q.concept_id, q.source FROM question_attempt a JOIN question_record q ON q.id=a.question_id').get();
    assert.deepEqual({ ...a }, { my_answer: 'B', correct_answer: 'C', confidence: 3, correct: 0, external_id: '48213', concept_id: 'enzyme-inhibition', source: 'other' });
    assert.equal(app.db.prepare('SELECT seconds FROM question_attempt').get().seconds, 92);
    assert.equal(app.db.prepare('SELECT count(*) n FROM question_record WHERE stem_note IS NOT NULL').get().n, 0); // question text never stored
  });
  await step('"Why was I wrong?" sends the whole question to the tutor as context', async () => {
    await panel.click('#whywrong');
    await panel.waitForFunction(() => document.getElementById('answer').textContent.includes('Stub tutor answer'));
    const sent = JSON.stringify(aiRequests.at(-1));
    for (const s of ['maximum rate is unchanged', 'C. A competitive inhibitor', 'Student chose: B', 'I picked B but the answer is C']) assert.ok(sent.includes(s), `tutor context missing: ${s}`);
  });
  await step('turning off "Include this page" keeps page text out of the AI request', async () => {
    await panel.uncheck('#sendpage');
    await panel.fill('#ask', 'what is Km');
    const before = aiRequests.length;
    await panel.click('#asktutor');
    for (let i = 0; i < 50 && aiRequests.length === before; i++) await new Promise(r => setTimeout(r, 100));
    assert.equal(aiRequests.length, before + 1, 'tutor request was not sent');
    const sent = JSON.stringify(aiRequests.at(-1));
    assert.ok(sent.includes('what is Km'));
    assert.ok(!sent.includes('maximum rate is unchanged'), 'page text leaked with the toggle off');
    await panel.check('#sendpage');
  });
  await step('highlighted text fills the card; card reaches Anki via the app', async () => {
    await panel.click('.tabs button[data-tab=card]');
    await panel.waitForFunction(() => document.getElementById('front').value.includes('Competitive'));
    await panel.fill('#back', 'Km up, Vmax same');
    await panel.fill('#tags', 'enzymes');
    await panel.click('#addcard');
    await panel.waitForSelector('#toast.show');
    assert.equal(notes.length, 1);
    assert.equal(notes[0].fields.Back, 'Km up, Vmax same');
  });
  await step('next question (no reload): fields reset, then fill themselves as you answer, including an Anki card and tags', async () => {
    await sitePage.evaluate(() => getSelection().removeAllRanges());
    await sitePage.frameLocator('#f').locator('main').evaluate(m => { m.innerHTML = `<div>Question Id: 50001</div><p>Light passes from air into glass. Which quantity stays the same as it crosses the boundary?</p>
      <ol><li>A. Wavelength</li><li>B. Speed</li><li class="option">C. Frequency</li><li>D. Direction</li></ol>`; });
    await panel.waitForFunction(() => document.getElementById('detected').textContent.includes('ID 50001'), null, { timeout: 14000 });
    await panel.click('.tabs button[data-tab=log]');
    assert.equal(await panel.inputValue('#qid'), '50001');
    assert.equal(await panel.locator('#mine button.on').count(), 0);  // no stale answer from the previous question
    assert.equal(await panel.inputValue('#secs'), '');                 // not answered yet
    await new Promise(r => setTimeout(r, 3200));                       // "think" for ~3 s, then answer on the page
    await sitePage.frameLocator('#f').locator('main').evaluate(m => {
      m.querySelectorAll('li')[1].innerHTML = '<input type="radio" checked> B. Speed';
      m.querySelectorAll('li')[2].className = 'option correct-answer';
      m.insertAdjacentHTML('beforeend', '<h3>Explanation</h3><p>Correct answer: C. Frequency is set by the source and does not change at a boundary.</p>');
    });
    await panel.waitForFunction(() => document.getElementById('secs').value !== '', null, { timeout: 14000 });
    const secs = +(await panel.inputValue('#secs'));
    assert.ok(secs >= 3 && secs <= 12, `measured ${secs}s`);           // timed by the panel (page shows no timer)
    assert.equal(await panel.locator('#mine button.on').innerText(), 'B');
    assert.equal(await panel.locator('#keyans button.on').innerText(), 'C');
    await panel.click('.tabs button[data-tab=card]');
    await panel.waitForFunction(() => document.getElementById('back').value === 'Frequency', null, { timeout: 14000 });
    assert.equal(await panel.inputValue('#front'), 'What stays constant when light enters glass?');
    assert.match(await panel.inputValue('#tags'), /missed/);
    assert.match(await panel.locator('#cardhint').innerText(), /AI/);
    const sent = JSON.stringify(aiRequests.at(-1));
    assert.ok(sent.includes('Frequency is set by the source'), 'card request should include the explanation');
    await panel.setViewportSize({ width: 380, height: 760 }); await panel.waitForTimeout(400);
    await panel.screenshot({ path: 'screenshots/09-ext-autocard.png' });
  });
  await step('idle page: periodic ticks only run the cheap probe (no full re-read) and pause while the panel is hidden', async () => {
    await panel.evaluate(() => { window.__calls = []; const orig = chrome.scripting.executeScript.bind(chrome.scripting);
      chrome.scripting.executeScript = o => { window.__calls.push(o.func.name); return orig(o); }; });
    await panel.waitForTimeout(9500); // > 2 ticks at the 4 s cadence
    const calls = await panel.evaluate(() => window.__calls);
    assert.ok(calls.filter(n => n === 'probePage').length >= 2, 'probe runs on each tick: ' + calls);
    assert.equal(calls.filter(n => n === 'readPage').length, 0, 'unchanged page must not be fully re-read: ' + calls);
    await panel.evaluate(() => { window.__calls = []; Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' }); });
    await panel.waitForTimeout(8500);
    assert.deepEqual(await panel.evaluate(() => window.__calls), [], 'hidden panel does no work');
    await panel.evaluate(() => { delete document.visibilityState; });
  });

  // The Import tab is deliberately hidden in the companion (0.15.27). The code behind it is still shipped, so unhide it to keep it tested.
  await step('Import is hidden from the companion', async () => {
    assert.equal(await panel.locator('#importpage').isHidden(), true);
    assert.equal(await panel.locator('.tabs button[data-tab=import]').isHidden(), true);
    await panel.evaluate(() => { for (const e of document.querySelectorAll('#importpage, .tabs button[data-tab=import]')) e.hidden = false; });
  });
  await step('Import this page: preview, import a results table once, never question text, same page again adds nothing', async () => {
    await sitePage.goto(`http://127.0.0.1:${site.address().port}/results?page=1`);
    await panel.evaluate(async () => { const [t] = await chrome.tabs.query({ url: 'http://127.0.0.1/*' }); await chrome.tabs.update(t.id, { active: true }); });
    await panel.click('#importpage');
    await panel.waitForSelector('#imppreview:not([hidden])');
    const facts = await panel.locator('#impfacts').innerText();
    for (const f of ['Question', 'Subject', 'Topic', 'Result', 'Time', '% others correct', '3 correct', '2 incorrect', '1 flagged', '1 without id or result']) assert.ok(facts.includes(f), `preview missing "${f}": ${facts}`);
    assert.match(await panel.locator('#impstatus').innerText(), /6 rows/);
    assert.match(await panel.locator('#impgo').innerText(), /Import 5 questions/);
    const shownTable = await panel.locator('#imptable').innerText();
    assert.ok(!shownTable.includes('SECRET-STEM'), 'question text must not be read');
    assert.match(await panel.inputValue('#imptest'), /results.*Test Results - Block 3/);
    assert.ok(!(await panel.inputValue('#imptest')).includes('page='), 'paging params are not part of the test id');
    await panel.selectOption('#impsource', 'uworld');
    await panel.click('#impgo');
    await panel.waitForSelector('#impresult:not([hidden])');
    assert.match(await panel.locator('#impresult').innerText(), /5 new attempts imported, 0 already/);
    assert.match(await panel.locator('#impresult').innerText(), /1 flagged right answer also sent to Missed Questions/);
    assert.equal(app.db.prepare("SELECT m.flagged FROM missed_review m JOIN question_attempt a ON a.id=m.attempt_id JOIN question_record q ON q.id=a.question_id WHERE q.external_id LIKE '%/1001'").get()?.flagged, 1);
    const n = () => app.db.prepare("SELECT count(*) n FROM question_attempt a JOIN question_record q ON q.id=a.question_id WHERE q.source='uworld'").get().n;
    assert.equal(n(), 5);
    assert.equal(app.db.prepare("SELECT seconds FROM question_attempt a JOIN question_record q ON q.id=a.question_id WHERE q.external_id LIKE '%/1001'").get().seconds, 65);
    assert.equal(app.db.prepare("SELECT correct FROM question_attempt a JOIN question_record q ON q.id=a.question_id WHERE q.external_id LIKE '%/1002'").get().correct, 0);
    assert.equal(app.db.prepare("SELECT pct_others, topic_label, concept_id FROM question_record WHERE external_id LIKE '%/1002'").get().pct_others, 40);
    assert.equal(app.db.prepare("SELECT concept_id FROM question_record WHERE external_id LIKE '%/1002'").get().concept_id, 'fluid-dynamics-and-continuity');
    assert.equal(app.db.prepare("SELECT count(*) n FROM question_record WHERE stem_note IS NOT NULL").get().n, 0);
    assert.ok(!JSON.stringify(app.db.prepare('SELECT * FROM question_record').all()).includes('SECRET-STEM'));
    // same page again
    await panel.click('#importpage'); await panel.waitForSelector('#imppreview:not([hidden])');
    await panel.selectOption('#impsource', 'uworld'); await panel.click('#impgo');
    await panel.waitForFunction(() => /0 new attempts imported, 5 already/.test(document.getElementById('impresult').textContent));
    assert.equal(n(), 5);
    await panel.setViewportSize({ width: 380, height: 760 });
    await panel.screenshot({ path: 'screenshots/09-ext-import.png' });
  });
  await step('Import this page on a page with no results table says so and imports nothing', async () => {
    await sitePage.goto(`http://127.0.0.1:${site.address().port}/`);
    await panel.evaluate(async () => { const [t] = await chrome.tabs.query({ url: 'http://127.0.0.1/*' }); await chrome.tabs.update(t.id, { active: true }); });
    await panel.click('#importpage');
    await panel.waitForFunction(() => /No table of questions found/.test(document.getElementById('impstatus').textContent));
    assert.equal(await panel.locator('#imppreview').isHidden(), true);
    await panel.reload(); // back to the shipped UI
    await panel.waitForSelector('#status.ok');
  });


  const showSite = async url => {
    await sitePage.goto(`http://127.0.0.1:${site.address().port}${url}`);
    await panel.evaluate(async () => { const [t] = await chrome.tabs.query({ url: 'http://127.0.0.1/*' }); await chrome.tabs.update(t.id, { active: true }); });
    await panel.click('#reread');
  };
  // Page labels are not listed as chips; check they were read by looking at what "Teach me this" sends to the tutor.
  const tutorContext = async () => {
    const before = aiRequests.length;
    await panel.click('#actions button[data-ask=teach]');
    for (let i = 0; i < 50 && aiRequests.length === before; i++) await new Promise(r => setTimeout(r, 100));
    assert.equal(aiRequests.length, before + 1, 'tutor request was not sent');
    await panel.waitForSelector('#asktutor:not([disabled])');
    return JSON.stringify(aiRequests.at(-1));
  };
  await step('UWorld-style layout: split letters, class markers, subject/system/topic, explanation shown only in the panel', async () => {
    await showSite('/f/uworld-like.html');
    await panel.waitForSelector('.fact:has-text("ID 70214")');
    const facts = await panel.locator('#detected').innerText();
    for (const f of ['4 choices', 'You: B', 'Correct: C']) assert.ok(facts.includes(f), `missing "${f}" in: ${facts}`);
    assert.ok((await tutorContext()).includes('topic Biology / Cell biology / Membrane transport'), 'subject / system / topic not read');
    assert.equal(await panel.locator('#detail').isVisible(), true);
    await panel.click('#detail summary');
    const shown = await panel.locator('#detailbody').innerText();
    assert.match(shown, /Carrier-mediated active transport/); assert.match(shown, /FIXTURE-EXPL-OMEGA/); assert.match(shown, /Cell Membrane Transport/);
    await panel.click('.tabs button[data-tab=log]');
    assert.equal(await panel.inputValue('#qid'), '70214');
    assert.equal(await panel.inputValue('#secs'), '72');
    assert.equal(await panel.locator('#mine button.on').innerText(), 'B');
    assert.equal(await panel.locator('#keyans button.on').innerText(), 'C');
    assert.equal(await panel.inputValue('#gap'), ''); // AI fields are never invented
  });
  await step('Analyze: AI drafts reasoning gap / AAMC logic / 528 move from the page; only notes are stored on log, never page text', async () => {
    await panel.fill('#reason', 'I assumed any slowing meant enzyme damage.');
    await panel.click('#analyzelog');
    await panel.waitForFunction(() => document.getElementById('aamc').value !== '', null, { timeout: 15000 });
    assert.match(await panel.inputValue('#gap'), /temperature sensitivity/);
    assert.match(await panel.inputValue('#move528'), /two clues/);
    const sent = JSON.stringify(aiRequests.at(-1));
    for (const x of ['FIXTURE-STEM-ZETA', 'Carrier-mediated active transport', 'Student chose: B', 'FIXTURE-EXPL-OMEGA', 'I assumed any slowing']) assert.ok(sent.includes(x), `analysis context missing: ${x}`);
    await panel.fill('#aamc', 'Link rate saturation and energy use to a carrier (edited).');
    assert.equal(await panel.locator('#conf button.on').count(), 0); // confidence is never assumed for a new question
    await panel.click('#conf button[data-v="3"]');
    await explainAndLog(panel);
    const a = app.db.prepare("SELECT a.reasoning, a.my_answer, a.correct_answer, a.seconds FROM question_attempt a JOIN question_record q ON q.id=a.question_id WHERE q.external_id='70214'").get();
    assert.equal(a.my_answer, 'B'); assert.equal(a.correct_answer, 'C'); assert.equal(a.seconds, 72);
    // the miss is typed from the student's own "I assumed", not from the AI's drafted gap
    const types = app.db.prepare("SELECT e.category, m.category_source s FROM error_classification e JOIN missed_review m ON m.id=e.missed_id JOIN question_attempt a ON a.id=m.attempt_id JOIN question_record q ON q.id=a.question_id WHERE q.external_id='70214'").all().map(r => ({ ...r }));
    assert.deepEqual(types, [{ category: 'logic_reasoning', s: 'auto' }]);
    for (const x of ['My reasoning: I assumed any slowing', 'Reasoning gap: Treated temperature', 'AAMC logic: Link rate saturation and energy use to a carrier (edited).', '528 move: Name the process']) assert.ok(a.reasoning.includes(x), `reasoning missing "${x}": ${a.reasoning}`);
    const stored = JSON.stringify([app.db.prepare('SELECT * FROM question_record').all(), app.db.prepare('SELECT * FROM question_attempt').all()]);
    for (const x of ['FIXTURE-STEM', 'FIXTURE-EXPL', 'Carrier-mediated']) assert.ok(!stored.includes(x), `question text stored: ${x}`);
    // Analyze sends context.no_store; the tutor must not record it.
    const tm = JSON.stringify(app.db.prepare('SELECT context, content FROM tutor_message').all());
    assert(!tm.includes('FIXTURE-STEM-ZETA'), 'analysis page text must not be stored in tutor_message');
  });
  await step('Debug detection: copies structure only (tags/classes/roles), no page text', async () => {
    await showSite('/f/uworld-like.html');
    await panel.click('#debugdet');
    await panel.waitForSelector('#debugout:not([hidden])');
    const d = await panel.inputValue('#debugout');
    assert.match(d, /^# MCAT Ascend detection debug/);
    assert.match(d, /div\.choice\.incorrect/); assert.match(d, /input\[type=radio name\] \{checked\}/); assert.match(d, /choices=ABCD chosen=B correct=C/);
    for (const x of ['FIXTURE', 'Carrier', 'Osmosis', 'Biology', '70214', 'Membrane']) assert.ok(!d.includes(x), `debug output leaked "${x}"`);
  });
  await step('AAMC-style and unlettered layouts are detected too', async () => {
    await showSite('/f/aamc-like.html');
    await panel.waitForSelector('.fact:has-text("Correct: C")');
    let facts = await panel.locator('#detected').innerText();
    for (const f of ['4 choices', 'You: B', 'Correct: C']) assert.ok(facts.includes(f), `aamc: missing "${f}" in: ${facts}`);
    assert.match(await tutorContext(), /topic [^;"]*Transport of ions across membranes/);
    await showSite('/f/generic-unlettered.html');
    await panel.waitForSelector('.fact:has-text("Correct: C")');
    facts = await panel.locator('#detected').innerText();
    for (const f of ['4 choices', 'You: B', 'Correct: C']) assert.ok(facts.includes(f), `generic: missing "${f}" in: ${facts}`);
    assert.match(await tutorContext(), /topic [^;"]*Acids and bases/);
  });

  await step('foreign web origins are refused by the app', async () => {
    const st = await sitePage.evaluate(async () => (await fetch('http://127.0.0.1:4317/api/ext/info', { method: 'POST', headers: { 'x-ascend-token': 'x' } }).catch(() => ({ status: 'blocked' }))).status);
    assert.ok(st === 403 || st === 'blocked', `got ${st}`);
  });
  // real side-panel width, both themes, each tab
  await panel.setViewportSize({ width: 380, height: 760 });
  for (const scheme of ['dark', 'light']) {
    await panel.emulateMedia({ colorScheme: scheme });
    for (const tab of ['card', 'log', 'tutor']) {
      await panel.click(`.tabs button[data-tab=${tab}]`);
      await panel.waitForTimeout(300); // let the tab fade-in finish
      await panel.screenshot({ path: `screenshots/09-ext-${scheme}-${tab}.png` });
    }
    const over = await panel.evaluate(() => document.documentElement.scrollWidth - innerWidth);
    assert.ok(over <= 0, `horizontal overflow ${over}px`);
  }
  await step('when the app is newer and a reload did not help, the panel shows where to load the extension from', async () => {
    const fake = route => route.fulfill({ status: 200, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' },
      body: JSON.stringify({ app: 'MCAT Ascend', version: '99.0.0', extension_dir: 'D:\\MCAT\\MCAT Ascend Data\\extension' }) });
    await ctx.route('**/api/ext/info', fake);
    await panel.evaluate(() => chrome.storage.local.set({ lastReloadFor: '99.0.0' })); // already reloaded once for this version
    await panel.reload();
    await panel.waitForSelector('#extupdate:not([hidden])');
    assert.match(await panel.locator('#extupdatepath').innerText(), /MCAT Ascend Data/);
    await ctx.unroute('**/api/ext/info', fake);
  });
  console.log(`\n${passed} extension steps passed`);
} finally { await ctx.close(); app.server.close(); site.close(); }
