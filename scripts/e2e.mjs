// End-to-end: boots the real server on a temp data dir and drives the UI in Chromium.
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { createApp } from '../server/app.js';

const require = createRequire(import.meta.url);
let chromium;
try { ({ chromium } = require('playwright')); } catch { ({ chromium } = await import('/opt/node22/lib/node_modules/playwright/index.mjs').catch(() => import('playwright'))); }

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ascend-e2e-'));
const shots = path.resolve('screenshots'); fs.mkdirSync(shots, { recursive: true });
const vaultDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ascend-e2e-vault-'));
fs.cpSync(path.resolve('vault'), vaultDir, { recursive: true });
// Claude Code is stubbed as "not installed" so the run is deterministic and never spends the developer's plan.
const claude = { run: async () => { throw Object.assign(new Error('Claude Code is not installed'), { code: 'not_installed', status: 412 }); },
  status: async () => ({ installed: false, version: null, signed_in: false, error: 'Claude Code is not installed (the `claude` command was not found).' }) };
// Discord is stubbed: the webhook URL below is fake and any POST to it is recorded here instead of leaving the machine.
const discordPosts = [];
const fetchImpl = (url, opts) => /^https:\/\/discord\.com\/api\/webhooks\//.test(String(url))
  ? (discordPosts.push({ url: String(url), body: JSON.parse(opts.body) }), Promise.resolve({ ok: true, status: 204, headers: { get: () => null }, json: async () => ({}) })) : fetch(url, opts);
const app = createApp({ dataDir, vaultDir, claude, fetchImpl });
await new Promise(r => app.server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${app.server.address().port}`;
const browser = await chromium.launch();
const errors = [];
let passed = 0;
const NAV_RENAMED = { 'Question Lab': 'Past problems', 'Missed Questions': 'Past problems', 'Question Review': 'Past problems', 'Strategies': 'Strategy', "Today's Session": 'Today' };
async function nav(pg, label) {
  label = NAV_RENAMED[label] || label;
  const link = pg.locator('nav a', { hasText: label }).first();
  if (!(await link.isVisible())) await pg.locator('nav details.nav-more > summary').click();
  await link.click();
}
const step = async (name, fn) => { await fn(); passed++; console.log('ok -', name); };
try {
  const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
  page.on('pageerror', e => errors.push(e.message));
  // 400 (bad link in the Video Library), 409 (review already finished), 415 (unsupported file) and 502 (Anki not running) are deliberate in the import/diagnostic steps; Chromium logs every non-2xx fetch.
  page.on('console', m => { if (m.type() === 'error' && !/status of (400|409|415|502)\b/.test(m.text())) errors.push(m.text()); });

  await step('API rejects missing token and foreign Host', async () => {
    assert.equal((await fetch(base + '/api/profile')).status, 401);
    const http = await import('node:http');
    const st = await new Promise(r => http.get({ host: '127.0.0.1', port: app.server.address().port, path: '/api/profile', headers: { host: 'evil.com' } }, res => r(res.statusCode)));
    assert.equal(st, 421);
  });

  const papi = async (method, p, body) => (await fetch(base + '/api' + p, { method, headers: { 'x-ascend-token': app.token, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })).json();
  await papi('PUT', '/notifications/settings', { enabled: false }); // in-app banners are tested in their own step below, not at a time of day that depends on the clock

  await step('first launch shows tour; skip persists', async () => {
    await page.goto(base);
    await page.waitForSelector('.tour-pop');
    await page.screenshot({ path: `${shots}/01-tour.png` });
    await page.click('text=Skip tour');
    await page.reload(); await page.waitForTimeout(700);
    assert.equal(await page.locator('.tour-pop').count(), 0);
  });

  await step("today's session shows ordered steps", async () => {
    await page.waitForSelector('[data-testid=session-step]'); // no hash opens Today
    assert.equal(await page.evaluate(() => location.hash), '#session');
    await nav(page, 'Dashboard');
    await page.waitForSelector('[data-testid=no-plan]:has-text("No plan imported")'); // nothing imported yet: no progress percentage
    assert.doesNotMatch(await page.locator('main').innerText(), /of plan complete|null tasks/);
    await page.click('[data-testid=start-session]');
    await page.waitForSelector('[data-testid=session-step]');
    const sess = await papi('GET', '/session/today');
    if (sess.steps[0].source !== 'start' || sess.steps.at(-1).source !== 'reflect') throw new Error('session order wrong');
    await page.click('[data-testid=session-done]');
    await page.waitForSelector('text=Step 2 of');
    await page.screenshot({ path: `${shots}/01b-session.png` });
    // jump out through a step link and come back to the same step
    let k = 1; while (!(await page.$('[data-testid=session-links] a')) && k < sess.steps.length - 1) { await page.click('button:text-is("Skip →")'); k++; }
    const link = await page.$('[data-testid=session-links] a');
    if (!link) throw new Error('no session step offers a link to another tab');
    const label = await page.locator('main h2').first().innerText();
    await link.click(); await page.waitForFunction(() => location.hash !== '#session');
    await page.goto(base + '/#session'); await page.waitForSelector('[data-testid=session-step]');
    if (await page.locator('main h2').first().innerText() !== label) throw new Error('returning to session lost the current step');
  });

  await step('session ring timer, focus mode, move-on reorder, check-off confetti', async () => {
    await page.goto(base + '/#session'); await page.waitForSelector('[data-testid=session-step] .ring');
    await page.fill('[data-testid=session-minutes]', '1'); await page.dispatchEvent('[data-testid=session-minutes]', 'change');
    await page.click('[data-testid=session-start]');
    if (!(await page.evaluate(() => document.body.classList.contains('focus-mode')))) throw new Error('focus mode did not start');
    await page.screenshot({ path: `${shots}/01c-session-focus.png` });
    await page.evaluate(() => { SESS.endsAt = Date.now() + 500; });
    await page.waitForSelector('[data-testid=session-choices]:not([hidden])', { timeout: 5000 });
    if (await page.evaluate(() => document.body.classList.contains('focus-mode'))) throw new Error('focus mode did not clear at time up');
    const title = (await page.locator('[data-testid=session-step] h2').innerText()).replace('✓ ', '');
    await page.click('[data-testid=session-later]');
    const last = await page.locator('[data-testid=session-list] .sess-row :is(.linkish, .nchk-txt)').last().innerText();
    if (last !== title) throw new Error(`move on did not send "${title}" to the bottom (got "${last}")`);
    await page.reload(); await page.waitForSelector('[data-testid=session-list]');
    if (await page.locator('[data-testid=session-list] .sess-row :is(.linkish, .nchk-txt)').last().innerText() !== title) throw new Error('order not kept after reload');
    // Pin the element: the :not(.done) locator would re-resolve to the next row once this one is checked.
    const box = await page.locator('[data-testid=session-list] .sess-row:not(.done) input[type=checkbox]').first().elementHandle();
    await box.click(); await page.waitForSelector('.confetti');
    await page.screenshot({ path: `${shots}/01d-session-list.png` });
  });

  await step('settings: profile, rest days, resource', async () => {
    await nav(page, 'Settings'); await page.evaluate(() => { for (const k of ['resources','import','connect','data']) localStorage.setItem('set-' + k, '1'); document.querySelectorAll('details.set-group').forEach(d => d.open = true); });
    await page.fill('#s-name', 'Andrew'); await page.fill('#s-exam_date', '2027-04-24');
    await page.fill('#s-target_score', '520'); await page.fill('#s-daily_hours', '5');
    await page.click('text=Save profile');
    await page.waitForSelector('#countdown .big');
    await page.fill('#r-prov', 'UWorld'); await page.fill('#r-name', 'Qbank'); await page.fill('#r-exp', '2027-03-01');
    await page.fill('#r-total', '2900'); await page.fill('#r-done', '400');
    await page.click('text=Add resource');
    await page.waitForSelector('td:has-text("UWorld · Qbank")');
  });

  await step('log a confident miss and a correct attempt', async () => {
    await nav(page, 'Question Review');
    if (!(await page.locator('details.review-queue').evaluate(d => d.open))) await page.click('details.review-queue > summary');
    await page.click('summary:has-text("Log a question manually")');
    await page.selectOption('#l-concept', 'enzyme-inhibition');
    await page.selectOption('#l-correct', '0'); await page.selectOption('#l-conf', '4');
    await page.fill('#l-mine', 'C'); await page.fill('#l-key', 'A'); await page.fill('#l-why', 'Thought Vmax drops for competitive');
    await page.click('.chip:has-text("Content gap")');
    await page.click('text=Log attempt');
    await page.waitForSelector('text=Added to your review queue');
    await page.waitForTimeout(300);
    await page.click('summary:has-text("Log a question manually")');
    await page.selectOption('#l-concept', 'operant-conditioning');
    await page.selectOption('#l-correct', '1'); await page.click('text=Log attempt');
    await page.waitForTimeout(300);
  });

  await step('timed review of a missed question: timer against the default target, "No" is stored and opens the topic page', async () => {
    await nav(page, 'Missed Questions');
    await page.click('details.review-queue >> text=Enzyme inhibition'); // open the card, then type without saving
    await page.fill('[data-k=why_wrong]', 'Unsaved note typed during the review');
    await page.fill('[data-k=strategy_note]', 'Unsaved tune-up note'); // the correct attempt's 528 tune-up card
    await page.click('[data-testid=review-start]');
    await page.waitForSelector('[data-testid=review-target]:has-text("default 3 min")');
    await page.waitForFunction(() => document.querySelector('[data-testid=review-elapsed]').textContent !== '0:00'); // the timer is live
    await page.click('[data-testid=review-finish]');
    await page.waitForSelector('text=Do I understand this now?');
    await page.click('[data-testid=review-no]');
    await page.waitForSelector('[data-testid=topic-lockin]');
    assert.equal(await page.evaluate(() => location.hash), '#topic/1A');
    await nav(page, 'Missed Questions');
    await page.waitForSelector('[data-testid=review-start]');
    assert.equal(await page.inputValue('[data-k=why_wrong]'), 'Unsaved note typed during the review', 'finishing a review must not wipe unsaved notes');
    assert.equal(await page.inputValue('[data-k=strategy_note]'), 'Unsaved tune-up note', 'nor the notes typed in a tune-up card');
    assert.equal(await page.evaluate(() => location.hash), '#missed');
    const open = await page.evaluate(async () => { const t = document.querySelector('meta[name=ascend-token]').content; return (await fetch('/api/review/open-topics', { headers: { 'x-ascend-token': t } })).json(); });
    assert.equal(open.length, 1); assert.equal(open[0].understood, 'no'); assert.equal(open[0].count, 1);
  });

  await step('a review answered "Yes" leaves the fix queue on screen at once', async () => {
    await page.goto(base + '/#missed');
    const head = page.locator('details.review-queue > summary');
    await page.waitForSelector('details.review-queue > summary:has-text("1 due")');
    await page.click('details.review-queue >> text=Enzyme inhibition >> nth=0');
    await page.locator('[data-testid=review-start]').first().click();
    await page.click('[data-testid=review-finish]'); await page.click('[data-testid=review-yes]');
    await page.waitForSelector('details.review-queue > summary:has-text("0 due")');
    assert.equal(await page.locator('nav .badge').count(), 0);
    // put it back in the queue for the diagnosis step below
    const id = await page.evaluate(async () => { const t = document.querySelector('meta[name=ascend-token]').content; return (await (await fetch('/api/missed', { headers: { 'x-ascend-token': t } })).json()).find(m => !m.correct).attempt_id; });
    const r = await papi('POST', '/review/start', { attempt_id: id });
    await papi('POST', `/review/${r.id}/finish`, { understood: 'no' });
  });

  await step('topic page: lock-in criteria, practice list, own video link; dashboard links the open topic', async () => {
    await page.goto(base + '/#topic/1A'); await page.waitForSelector('[data-testid=topic-lockin]');
    assert.match(await page.locator('[data-testid=topic-lockin]').innerText(), /0\/1/);
    assert.match(await page.locator('[data-testid=topic-videos]').innerText(), /No video linked yet/);
    assert.match(await page.locator('[data-testid=topic-practice]').innerText(), /Enzyme inhibition[\s\S]*Reviewed: no/);
    assert.match(await page.locator('[data-testid=topic-anki]').innerText(), /Not built for this topic yet/);
    await page.fill('[data-testid=topic-link-title]', 'My enzyme video'); await page.fill('[data-testid=topic-link-url]', 'https://example.com/enzymes');
    await page.click('[data-testid=topic-link-save]');
    await page.waitForSelector('[data-testid=topic-videos] a:has-text("My enzyme video")');
    assert.equal(await page.evaluate(() => location.hash), '#topic/1A', 'redraw keeps the topic');
    await page.screenshot({ path: `${shots}/02b-topic.png`, fullPage: true });
    // finishing a review redraws the topic page: a half-typed link change stays
    await page.fill('[data-testid=topic-link-title]', 'Half typed');
    await page.click('[data-testid=review-start]'); await page.click('[data-testid=review-finish]'); await page.click('[data-testid=review-no]');
    await page.waitForSelector('[data-testid=review-start]');
    await page.waitForFunction(() => !document.querySelector('[data-testid=review-finish]'));
    assert.equal(await page.inputValue('[data-testid=topic-link-title]'), 'Half typed', 'finishing a review must not wipe the link form');
    // a review finished somewhere else in the meantime: the box goes back to "Review" instead of failing forever
    const started = page.waitForResponse(r => r.url().endsWith('/api/review/start'));
    await page.click('[data-testid=review-start]');
    await papi('POST', `/review/${(await (await started).json()).id}/finish`, { understood: 'no' });
    await page.click('[data-testid=review-finish]'); await page.click('[data-testid=review-no]');
    await page.waitForSelector('[data-testid=review-start]');
    await page.goto(base + '/#dashboard'); await page.click('[data-testid=open-topic] a');
    await page.waitForSelector('[data-testid=topic-lockin]');
    await page.goto(base + '/#missed'); await page.waitForSelector('[data-testid=review-start]', { state: 'attached' });
  });

  await step('diagnose the miss in Missed Questions', async () => {
    await nav(page, 'Missed Questions');
    await page.click('details.review-queue >> text=Enzyme inhibition');
    await page.fill('[data-k=why_wrong]', 'Mixed up competitive and noncompetitive');
    await page.fill('[data-k=corrected_understanding]', 'Competitive: Km up, Vmax unchanged');
    await page.screenshot({ path: `${shots}/04-missed.png` });
    await page.click('text=Save diagnosis');
    await page.waitForSelector('text=Awaiting proof');
  });

  await step('mission has data-driven tasks with reasons and can be checked off', async () => {
    await nav(page, "Today's Session");
    await page.click('text=Regenerate');
    await page.waitForSelector('text=Mission rebuilt');
    await page.waitForSelector('.sess-row .why');
    const txt = await page.locator('main').innerText();
    assert.match(txt, /Why:/);
    // no UWorld question task until the plan's UWorld phase starts
    const uwStart = (await papi('GET', '/plan/settings')).phases.filter(p => p.allow?.includes('uworld')).map(p => p.from).sort()[0];
    const now = new Date(), ymdNow = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    (uwStart && ymdNow < uwStart ? assert.doesNotMatch : assert.match)(txt, /UWorld: \d+ questions/);
    await page.locator('.sess-row:not(.done) input[type=checkbox]').last().check();
    await page.waitForSelector('.sess-row.done');
    await page.screenshot({ path: `${shots}/03-mission.png` });
  });

  await step('daily tasks: rename, change the amount, record what was done, delete for good', async () => {
    // an added row keeps the list on screen once the daily task is gone
    await papi('POST', '/plan/item', { date: (await papi('GET', '/session/today')).date, label: 'Keep me' });
    await nav(page, "Today's Session");
    const until = async (fn, want) => { for (let i = 0; i < 50 && JSON.stringify(await fn()) !== JSON.stringify(want); i++) await page.waitForTimeout(100); assert.deepEqual(await fn(), want); };
    const tasks = async () => (await papi('GET', '/mission')).tasks;
    const t = (await tasks())[0], row = () => page.locator(`.sess-row[data-key="task:${t.id}"]`);
    const task = async () => (await tasks()).find(x => x.id === t.id);
    // a task ticked by mistake can be unticked, which makes its name editable again
    if (t.done) { await row().locator('input[type=checkbox]').uncheck(); await until(async () => (await task()).done, 0); }
    await row().locator('[data-testid=sess-edit]').fill('My own CARS passages'); await row().locator('[data-testid=sess-edit]').press('Enter');
    await until(async () => (await task()).title, 'My own CARS passages');
    await row().locator('[data-testid=amt-question_count]').fill('4'); await row().locator('[data-testid=amt-question_count]').press('Tab');
    await until(async () => (await task()).question_count, 4);
    await row().locator('[data-testid=amt-actual]').fill('3'); await row().locator('[data-testid=amt-actual]').press('Tab');
    await until(async () => (await task()).actual, 3);
    await page.reload(); await row().waitFor();
    assert.equal(await row().locator('[data-testid=amt-actual]').inputValue(), '3');
    await page.screenshot({ path: `${shots}/03b-daily-task.png`, fullPage: true });
    await row().locator('.handle').click(); await page.click('.row-menu button:text-is("Delete")');
    await until(() => row().count(), 0);
    await page.click('#main button:text-is("Regenerate")'); await page.waitForSelector('text=Mission rebuilt');
    await page.reload(); await page.waitForSelector('[data-testid=session-list]');
    assert.equal(await row().count(), 0);
    assert.ok(!(await tasks()).some(x => x.title === t.title || x.title === 'My own CARS passages'), 'the deleted task came back');
    await papi('PUT', `/mission/task/${t.id}`, { removed: false }); // later steps expect a mission with a task in it
  });

  await step('import plan file: checklist, coach mood, schedule', async () => {
    await nav(page, 'Settings'); await page.evaluate(() => { for (const k of ['resources','import','connect','data']) localStorage.setItem('set-' + k, '1'); document.querySelectorAll('details.set-group').forEach(d => d.open = true); });
    await page.setInputFiles('input[type=file][accept^=".html"]', path.resolve('tests/fixtures/command-center.html'));
    await page.click('button:has-text("Import"):not(:has-text("plan"))');
    await page.waitForSelector('text=Import report');
    const rep = await page.locator('main').innerText();
    assert.match(rep, /4 days, 7 plan items/); assert.match(rep, /2 coach images/);
    assert.doesNotMatch(rep, /Filled in/); // exam date + target were already set by the user
    assert.match(await page.locator('#countdown').innerText(), /Apr 24/);
    await nav(page, "Today's Session");
    await page.waitForSelector('.coach-dock .coach-name:has-text("Turtle")');
    await page.waitForSelector('.coach-img');
    await page.screenshot({ path: `${shots}/08-checklist.png`, fullPage: true });
    { // toggling a checklist box must not jump the page to the top
      const box = page.locator('main input[type=checkbox]').last();
      await box.scrollIntoViewIfNeeded(); await page.evaluate(() => window.scrollBy(0, 40));
      const before = await page.evaluate(() => window.scrollY);
      if (before > 50) { await box.click(); await page.waitForTimeout(600); const after = await page.evaluate(() => window.scrollY);
        assert.ok(Math.abs(after - before) < 30, `scroll jumped ${before} -> ${after}`); await box.click(); await page.waitForTimeout(400); }
    }
    await nav(page, 'Calendar');
    await page.waitForSelector('main h1:has-text("Calendar")');
    assert.ok(await page.locator('.cal-cell').count() >= 28);
    await page.locator('.cal-cell.today').click();
    await page.waitForSelector('[data-testid=cal-day]');
    await page.screenshot({ path: 'screenshots/calendar.png', fullPage: true });
  });

  await step('import question tracker xlsx from Settings', async () => {
    await nav(page, 'Settings'); await page.evaluate(() => { for (const k of ['resources','import','connect','data']) localStorage.setItem('set-' + k, '1'); document.querySelectorAll('details.set-group').forEach(d => d.open = true); });
    await page.setInputFiles('input[type=file][accept^=".xlsx"]', path.resolve('tests/fixtures/q-tracker.xlsx'));
    await page.locator('.card:has-text("Import your question tracker") button:has-text("Import")').click();
    await page.waitForSelector('text=6 graded questions read');
    const t = await page.locator('main').innerText();
    assert.match(t, /Skipped 1 row/); assert.match(t, /Not matched/);
    await page.screenshot({ path: `${shots}/10-tracker-import.png`, fullPage: true });
  });

  await step('Your arsenal: derived progress, unverified links, strong warning inside 30 days; Strategies notes save', async () => {
    const soon = new Date(Date.now() + 10 * 86400000), M = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    const html = fs.readFileSync('tests/fixtures/command-center.html', 'utf8').replace('Jan 2, 2027', `${M[soon.getMonth()]} ${soon.getDate()}, ${soon.getFullYear()}`);
    const f = path.join(dataDir, 'cc-soon.html'); fs.writeFileSync(f, html);
    await nav(page, 'Settings'); await page.evaluate(() => { for (const k of ['resources','import','connect','data']) localStorage.setItem('set-' + k, '1'); document.querySelectorAll('details.set-group').forEach(d => d.open = true); });
    await page.setInputFiles('input[type=file][accept^=".html"]', f);
    await page.click('button:has-text("Import"):not(:has-text("plan"))');
    await page.waitForSelector('text=Your arsenal:');
    await nav(page, 'Dashboard');
    await page.waitForSelector('#arsenal');
    const t = await page.locator('#arsenal').innerText();
    assert.match(t, /AAMC Official Prep/i); assert.match(t, /10 days left/); assert.match(t, /Access ends .*, in 10 days/);
    assert.equal(await page.locator('#arsenal .arsenal-banner[role=alert]').count(), 1);       // only AAMC is inside 30 days
    assert.match(t, /Pankow P\/S/); assert.match(t, /No plan items match this resource/);       // nothing invented
    assert.match(t, /Link unverified: Reddit post link without a real post id/);
    assert.equal(await page.locator('#arsenal a[href*="pankow_ps_deck"]').count(), 0);          // unverified links are not clickable
    assert.equal(await page.locator('#arsenal a[href="https://www.uworld.com/"]').count(), 1);
    assert.match(t, /0\/1 planned tasks/);
    await page.screenshot({ path: `${shots}/11-arsenal.png`, fullPage: true });
    await nav(page, 'Strategies');
    await page.waitForSelector('text=Passage 1–5');
    assert.match(await page.locator('main').innerText(), /Map, don't summarize/);
    await page.locator('textarea[aria-label="B/B notes"]').fill('controls first');
    await page.locator('.card:has(textarea[aria-label="B/B notes"]) button:has-text("Save")').click();
    await page.waitForSelector('text=Notes saved');
    assert.equal(app.db.prepare("SELECT body FROM strat_note WHERE key='bb'").get().body, 'controls first');
    await page.screenshot({ path: `${shots}/12-strategies.png`, fullPage: true });
    // Obsidian notes are written (debounced) into the linked vault and are searchable
    for (let i = 0; i < 40 && !fs.existsSync(path.join(vaultDir, 'Question Strategies/Timing and Advice.md')); i++) await new Promise(r => setTimeout(r, 250));
    assert.ok(fs.existsSync(path.join(vaultDir, 'Resources/My Arsenal.md')));
    for (let i = 0; i < 20 && !/controls first/.test(fs.readFileSync(path.join(vaultDir, 'Question Strategies/Timing and Advice.md'), 'utf8')); i++) await new Promise(r => setTimeout(r, 250));
    assert.match(fs.readFileSync(path.join(vaultDir, 'Question Strategies/Timing and Advice.md'), 'utf8'), /controls first/);
  });

  await step('exam logging validates section sums', async () => {
    await nav(page, 'Full-Length Exams');
    await page.fill('#e-date', '2026-11-15'); await page.fill('#e-cp', '127'); await page.fill('#e-cars', '126'); await page.fill('#e-bb', '128'); await page.fill('#e-ps', '129');
    await page.click('text=Log exam'); await page.waitForSelector('td:has-text("510")');
  });

  await step('dashboard reflects real records', async () => {
    await nav(page, 'Dashboard');
    await page.waitForSelector('text=Latest full-length');
    const t = await page.locator('main').innerText();
    assert.match(t, /510/); assert.match(t, /50% correct/);
    await page.screenshot({ path: `${shots}/02-dashboard-light.png`, fullPage: true });
  });

  await step('one tap tags a due miss that has no concept', async () => {
    const r = await papi('POST', '/attempts', { source: 'uworld', external_id: 'e2e-untagged', topic_id: '5A', correct: false, confidence: 3 });
    await page.goto(base + '/#dashboard'); await page.goto(base + '/#missed');
    const row = page.locator(`[data-testid=tag-row][data-miss="${r.missed_id}"]`);
    const pick = row.locator('[data-testid=tag-pick]').first();
    const id = await pick.getAttribute('data-id');
    await pick.click();
    await page.waitForSelector('text=Tagged');
    await row.waitFor({ state: 'detached' });
    const m = (await papi('GET', '/missed')).find(x => x.id === r.missed_id);
    assert.equal(m.concept_id, id);
  });

  await step('a miss is typed from its note; one with no reason says so and takes one click', async () => {
    const typed = await papi('POST', '/attempts', { source: 'other', external_id: 'e2e-note', correct: false, confidence: 2, reasoning: 'i ran outta time and rushed' });
    assert.deepEqual(typed.categories, ['timing']);
    const bare = await papi('POST', '/attempts', { source: 'other', external_id: 'e2e-bare', correct: false, confidence: 2 });
    assert.equal(bare.needs_reason, true);
    await page.goto(base + '/#dashboard'); await page.goto(base + '/#missed');
    await page.waitForSelector('details.review-queue > summary');
    if (!(await page.locator('details.review-queue').evaluate(d => d.open))) await page.click('details.review-queue > summary');
    const picker = page.locator(`details.review-queue [data-testid=reason-picker][data-miss="${bare.missed_id}"]`);
    await picker.waitFor();
    assert.match(await picker.innerText(), /needs your reason/i);
    assert.equal(await picker.locator('button').count(), 7);
    assert.equal(await page.locator(`[data-testid=reason-picker][data-miss="${typed.missed_id}"]`).count(), 0);
    await picker.locator('button[data-cat=equation_math]').click();
    await page.waitForSelector('text=Saved as Equation / math');
    await page.waitForFunction(id => !document.querySelector(`[data-testid=reason-picker][data-miss="${id}"]`), bare.missed_id);
    const m = (await papi('GET', '/missed')).find(x => x.id === bare.missed_id);
    assert.deepEqual([m.categories, m.category_source], [['equation_math'], 'user']);
    assert.match(await page.locator('main').innerText(), /Cross-exam patterns[\s\S]*Timing/i);
    await page.screenshot({ path: `${shots}/04b-miss-types.png`, fullPage: true });
  });

  await step('dark mode applies and persists', async () => {
    await nav(page, 'Settings'); await page.evaluate(() => { for (const k of ['resources','import','connect','data']) localStorage.setItem('set-' + k, '1'); document.querySelectorAll('details.set-group').forEach(d => d.open = true); }); await page.click('.chip:has-text("dark")');
    await page.waitForTimeout(300); await page.reload(); await page.waitForSelector('text=Latest full-length').catch(() => {});
    assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), 'dark');
    await nav(page, 'Dashboard'); await page.waitForSelector('text=Latest full-length');
    await page.screenshot({ path: `${shots}/02-dashboard-dark.png`, fullPage: true });
  });

  await step('info icon opens explanation', async () => {
    await page.locator('.info').first().click();
    await page.waitForSelector('.modal'); await page.click('.modal >> text=Close');
  });

  await step('vault search returns indexed note and opens it', async () => {
    await nav(page, 'Obsidian');
    await page.fill('input[aria-label="Search vault"]', 'competitive inhibitor Km');
    await page.waitForSelector('main a:has-text("Enzyme Inhibition")');
    await page.click('main a:has-text("Enzyme Inhibition")'); await page.waitForSelector('.modal .note-body');
    await page.keyboard.press('Escape');
  });

  await step('sync writes this device file into the vault', async () => {
    await page.click('button:has-text("Sync now")');
    await page.waitForSelector('text=Synced.');
    const files = fs.readdirSync(path.join(vaultDir, 'MCAT Ascend Sync'));
    assert.equal(files.filter(f => f.endsWith('.md')).length, 1);
    const txt = fs.readFileSync(path.join(vaultDir, 'MCAT Ascend Sync', files.find(f => f.endsWith('.md'))), 'utf8');
    assert.match(txt, /"external_id"|"attempts":\[\{/);
    await page.screenshot({ path: `${shots}/07-sync.png`, fullPage: true });
  });

  await step('tutor without Claude Code streams honest offline answer with citations', async () => {
    await page.keyboard.press('Control+/');
    await page.fill('#tq', 'why does a competitive inhibitor raise Km');
    await page.keyboard.press('Enter');
    await page.waitForSelector('.msg:has-text("Claude Code is not installed")');
    await page.waitForSelector('.meta button:has-text("Enzyme Inhibition")');
    await page.screenshot({ path: `${shots}/05-tutor.png` });
  });

  // ---- drop-anywhere import ----
  const fixture = n => fs.readFileSync(path.resolve('tests/fixtures', n)).toString('base64');
  const dropFiles = async (files, type = 'drop') => {
    const dt = await page.evaluateHandle(({ files }) => { const d = new DataTransfer(); for (const [name, b64] of files) d.items.add(new File([Uint8Array.from(atob(b64), c => c.charCodeAt(0))], name)); return d; }, { files });
    await page.dispatchEvent('body', type, { dataTransfer: dt });
    return dt;
  };
  await step('dragging a file over the window shows the overlay (and nothing for plain text drags); leaving hides it', async () => {
    await page.goto(`${base}/#anki`); await page.waitForSelector('main h1:has-text("Anki")');
    assert.equal(await page.locator('#dropzone').isVisible(), false);
    const dt = await dropFiles([['export.txt', fixture('anki-export.txt')]], 'dragenter');
    await page.dispatchEvent('body', 'dragover', { dataTransfer: dt });
    await page.waitForSelector('#dropzone:not([hidden])');
    assert.match(await page.locator('#dropzone').innerText(), /Drop to import[\s\S]*Command Center[\s\S]*Q Tracker[\s\S]*Anki \.apkg[\s\S]*text export/);
    await page.waitForTimeout(350); await page.screenshot({ path: `${shots}/08-drop-overlay.png` });
    await page.dispatchEvent('body', 'dragleave', { dataTransfer: dt });
    await page.waitForSelector('#dropzone', { state: 'hidden' });
    const text = await page.evaluateHandle(() => { const d = new DataTransfer(); d.setData('text/plain', 'just text'); return d; });
    await page.dispatchEvent('body', 'dragenter', { dataTransfer: text });
    assert.equal(await page.locator('#dropzone').isVisible(), false, 'text drags are ignored');
  });
  await step('dropping four files at once imports each by content; the Anki screen refreshes behind the result card', async () => {
    assert.equal(await page.locator('main :text("Total cards")').locator('xpath=following-sibling::*').first().innerText(), '0');
    await dropFiles([['my-plan.html', fixture('command-center.html')], ['tracker.xlsx', fixture('q-tracker.xlsx')], ['deck.apkg', fixture('anki-old.apkg')], ['cards.txt', fixture('anki-export.txt')]]);
    await page.waitForSelector('.modal h2:has-text("Import complete")', { timeout: 20000 });
    assert.equal(await page.locator('#dropzone').isVisible(), false);
    const kinds = await page.locator('.import-result').evaluateAll(n => n.map(e => e.dataset.kind));
    assert.deepEqual(kinds.sort(), ['anki_package', 'anki_text', 'plan', 'tracker']);
    const txt = await page.locator('.modal').innerText();
    assert.match(txt, /4 cards from 3 notes/); assert.match(txt, /5 reviews added/); assert.match(txt, /3 new cards/); assert.match(txt, /graded questions read/); assert.match(txt, /plan items/);
    await page.screenshot({ path: `${shots}/09-import-result.png` });
    await page.keyboard.press('Escape'); await page.click('.modal button:has-text("Close")').catch(() => {});
    await page.waitForFunction(() => document.querySelector('main')?.innerText.includes('Total cards'));
    await page.waitForFunction(() => /Total cards\s*\n?\s*7/.test(document.querySelector('main').innerText));
  });
  await step('dropping something unsupported is refused with what it looks like; re-dropping imports nothing twice', async () => {
    await dropFiles([['notes.pdf', Buffer.from('%PDF-1.7 fake').toString('base64')]]);
    await page.waitForSelector('.modal h2:has-text("Nothing was imported")');
    assert.match(await page.locator('.modal [role=alert]').innerText(), /PDF document[\s\S]*Command Center/);
    await page.click('.modal button:has-text("Close")');
    await dropFiles([['deck.apkg', fixture('anki-old.apkg')]]);
    await page.waitForSelector('.modal h2:has-text("Import complete")');
    assert.match(await page.locator('.modal').innerText(), /0 reviews added, 5 already stored/);
    await page.click('.modal button:has-text("Close")');
    await page.goto(`${base}/#settings`); await page.waitForSelector('#import-data');
    assert.match(await page.locator('#import-data').innerText(), /Drag files[\s\S]*Anki \.apkg/);
    await page.screenshot({ path: `${shots}/10-settings-import.png`, fullPage: true });
  });
  await step('settings: Google Calendar card is off by default, names the requirement, and Run now is disabled', async () => {
    await page.goto(`${base}/#settings`); await page.waitForSelector('#g-enabled');
    assert.equal(await page.locator('#g-enabled').isChecked(), false);
    const card = await page.locator('.card:has(#g-enabled)').innerText();
    assert.match(card, /claude\.ai → Settings → Connectors/); assert.match(card, /MCAT Ascend/); assert.match(card, /Never run/);
    assert.equal(await page.locator('button:has-text("Run now")').isDisabled(), true);
    await page.screenshot({ path: `${shots}/11-settings-gcal.png`, fullPage: true });
  });
  await step('Anki screen explains why a sync failed (Anki not running) and keeps a Full resync button', async () => {
    await page.goto(`${base}/#anki`); await page.waitForSelector('button:has-text("Full resync")');
    await page.click('main button:has-text("Sync now")');
    await page.waitForSelector('.modal h2:has-text("Anki is not running")', { timeout: 15000 });
    assert.match(await page.locator('.modal').innerText(), /AnkiConnect[\s\S]*2055492159/);
    await page.click('.modal button:has-text("Close")');
    await page.waitForSelector('[role=alert]:has-text("Anki is not running")');
    await page.screenshot({ path: `${shots}/11-anki-diagnostic.png`, fullPage: true });
  });

  await step('practice exams: empty state explains how to generate verified questions and shows no fake ones', async () => {
    await page.goto(`${base}/#practice`); await page.waitForSelector('#px-empty');
    const t = await page.locator('#px-empty').innerText();
    assert.match(t, /No verified questions yet/); assert.match(t, /Claude/);
    assert.equal(await page.locator('#px-start').count(), 0);
    await page.screenshot({ path: `${shots}/12-practice-empty.png` });
  });

  await step('practice exams: timed set with passage, strike-through, flag, confidence, highlight, navigator; finish scores and sends the miss to Missed Questions', async () => {
    // fixture rows stand in for what the generator stores after blind verification (the stubbed Claude cannot generate)
    const mk = (concept, passage, stem, answer) => {
      const id = Number(app.db.prepare('INSERT INTO generated_question(concept_id,mode,difficulty,passage,stem,choices,status) VALUES (?,?,?,?,?,?,?)')
        .run(concept, passage ? 'passage' : 'discrete', 3, passage, stem, JSON.stringify({ A: 'alpha', B: 'beta', C: 'gamma', D: 'delta' }), 'verified').lastInsertRowid);
      app.db.prepare('INSERT INTO generated_answer_key(question_id,answer,explanation,distractor_notes) VALUES (?,?,?,?)').run(id, answer, 'Key reasoning for ' + stem, JSON.stringify({ B: 'tempting lure' }));
    };
    mk('enzyme-inhibition', 'An enzyme is studied in the presence of an inhibitor. Rates were measured at several substrate levels.', 'E2E stem one', 'A');
    mk('enzyme-inhibition', null, 'E2E stem two', 'B');
    mk('operant-conditioning', null, 'E2E stem three', 'C');
    await page.goto(`${base}/#questions`); await page.goto(`${base}/#practice`);
    await page.waitForSelector('#px-start');
    // chips are keyboard buttons: Enter and Space toggle them and aria-pressed follows
    const chip = page.locator('.chips [role=button]').first();
    assert.equal(await chip.getAttribute('aria-pressed'), 'false');
    await chip.focus(); await page.keyboard.press('Enter');
    assert.equal(await chip.getAttribute('aria-pressed'), 'true');
    await page.keyboard.press(' ');
    assert.equal(await chip.getAttribute('aria-pressed'), 'false');
    await page.fill('#px-count', '3');
    assert.match(await page.locator('#px-info').innerText(), /3 verified questions match[\s\S]*Time limit about 4:50/);
    await page.click('#px-start');
    await page.waitForSelector('#ex-timer');
    assert.match(await page.locator('#ex-timer').innerText(), /^4:[45]\d$/);
    // visit each question; answer by stem so the order (shuffled) does not matter
    const stem = async () => (await page.locator('.ex-stem').innerText()).trim();
    const answerFor = { 'E2E stem one': 'A', 'E2E stem two': 'C', 'E2E stem three': 'C' }; // two is a deliberate miss (key B)
    let sawPassage = false, highlighted = false, struckOnce = false;
    for (let n = 0; n < 3; n++) {
      const s = await stem();
      if (await page.locator('#ex-passage').count()) {
        sawPassage = true;
        if (!highlighted) {
          await page.evaluate(() => { const el = document.querySelector('#ex-passage'), t = el.firstChild, r = document.createRange(); r.setStart(t, 3); r.setEnd(t, 13);
            const sel = getSelection(); sel.removeAllRanges(); sel.addRange(r); el.dispatchEvent(new MouseEvent('mouseup', { bubbles: true })); });
          await page.waitForSelector('#ex-passage mark'); highlighted = true;
        }
      }
      if (!struckOnce) { await page.click('.ex-choice[data-k=D] .ex-strike'); await page.waitForSelector('.ex-choice.struck[data-k=D]'); struckOnce = true; }
      await page.click(`.ex-choice[data-k=${answerFor[s]}] .ex-pick`);
      await page.click('.ex-conf:has-text("4 certain")');
      if (s === 'E2E stem two') await page.click('.ex-flag');
      await page.waitForTimeout(150);
      if (n < 2) await page.click('button:has-text("Next →")');
    }
    assert.ok(sawPassage && highlighted);
    assert.equal(await page.locator('.ex-n.ans').count(), 3); assert.equal(await page.locator('.ex-n.flag').count(), 1);
    await page.screenshot({ path: `${shots}/13-practice-exam.png`, fullPage: true });
    // the key is not in anything the browser holds while the set is in progress
    const live = await page.evaluate(async () => { const t = document.querySelector('meta[name=ascend-token]').content; const sets = await (await fetch('/api/exam-sets', { headers: { 'x-ascend-token': t } })).json();
      return JSON.stringify(await (await fetch('/api/exam-sets/' + sets[0].id, { headers: { 'x-ascend-token': t } })).json()); });
    assert.ok(!/Key reasoning|tempting lure|"answer"|correct_answer/.test(live), 'answer key leaked before finish');
    assert.match(live, /"highlights":\[\[3,13\]\]/);
    // a reload keeps the time spent (not only the 15 s autosaves) and reopens the question last on screen
    await page.click('.ex-n >> nth=1'); const onScreen = await stem();
    await page.waitForTimeout(2200);
    const left = () => page.locator('#ex-timer').innerText().then(t => t.split(':').reduce((a, x) => a * 60 + +x, 0));
    const before = await left();
    await page.reload(); await page.click('#main table button:text-is("Resume")'); await page.waitForSelector('#ex-timer');
    assert.equal(await stem(), onScreen);
    assert.ok(await left() <= before, `time came back: ${before}s left before, ${await left()}s after`);
    await page.click('.ex-n >> nth=2'); // the last question, where the finish button is
    await page.click('button:has-text("Review and finish")');
    await page.waitForSelector('#ex-confirm'); await page.click('#ex-confirm');
    await page.waitForSelector('#rv-score');
    assert.equal((await page.locator('#rv-score').innerText()).trim(), '2/3');
    assert.match(await page.locator('main').innerText(), /1 question sent to Missed Questions/);
    await page.screenshot({ path: `${shots}/14-practice-review.png`, fullPage: true });
    const missed = await page.evaluate(async () => { const t = document.querySelector('meta[name=ascend-token]').content; return (await fetch('/api/missed?status=open', { headers: { 'x-ascend-token': t } })).json(); });
    assert.ok(missed.some(m => m.source === 'generated' && m.my_answer === 'C' && m.correct_answer === 'B'));
  });

  await step('question lab: confidence must be rated before an answer is revealed; a wrong answer offers the Socratic "Why was I wrong?"', async () => {
    await page.goto(`${base}/#practice`); await page.goto(`${base}/#questions`);
    await page.click('summary:has-text("Original practice questions")');
    await page.waitForSelector('.choice');
    const card = page.locator('.card .card:has(.choice)').first();
    await card.locator('.choice[data-k=D]').click();
    await page.waitForSelector('.toast.show:has-text("Rate your confidence first")');
    assert.equal(await card.locator('.choice.correct, .choice.wrong').count(), 0, 'nothing revealed without a confidence rating');
    await card.locator('select[aria-label="Confidence before answering"]').selectOption('2');
    await card.locator('.choice[data-k=D]').click();
    await card.locator('.choice.correct').waitFor();
    assert.match(await card.innerText(), /Key reasoning/);
    // the stub's key is A, B or C for these fixtures, so D is always wrong: the tutor button appears and the drawer opens on it
    await card.locator('button:has-text("Why was I wrong?")').click();
    await page.waitForSelector('#drawer .msg.user:has-text("Why was I wrong")');
    await page.keyboard.press('Escape');
  });

  await step('reports: dashboard link opens the weekly report from stored records; week/month toggle; empty sections say what is missing', async () => {
    await page.goto(`${base}/#dashboard`); await page.waitForSelector('#dash-report-link');
    await page.click('#dash-report-link');
    await page.waitForSelector('main h1:has-text("Report")');
    const txt = await page.locator('main').innerText();
    // the real attempts logged earlier in this run (2 manual + 2 generated answered) are counted; nothing else is invented
    const api = async p => page.evaluate(async p => { const t = document.querySelector('meta[name=ascend-token]').content; return (await fetch('/api/report?period=' + p, { headers: { 'x-ascend-token': t } })).json(); }, 'week');
    const rep = await api();
    assert.ok(rep.questions.n >= 4, 'attempts from earlier steps appear');
    assert.match(txt, new RegExp(`${rep.questions.n} question`));
    assert.match(txt, /Not enough data yet/); // fewer than 10 attempts in this run
    assert.match(txt, /No Anki reviews synced yet|Only \d+ review/);
    assert.match(txt, /No full-length in this period|Full-length scores/);
    // the timed review finished earlier in this run is on the Review time card with the stored figures
    const rt = rep.review_time;
    assert.ok(rt.n >= 1 && rt.understood.no >= 1, 'finished review is counted');
    const reviewCard = await page.locator('#rep-review').innerText();
    for (const re of [`Reviews\\s+${rt.n}\\b`, `Median\\s+${rt.median_seconds} s`, `Understood: yes\\s+${rt.understood.yes}\\b`, `Partly\\s+${rt.understood.partly}\\b`, `No\\s+${rt.understood.no}\\b`]) assert.match(reviewCard, new RegExp(re));
    await page.click('.chip[data-p=month]'); await page.waitForSelector('main p.sub:has-text("Monthly report")');
    await page.screenshot({ path: `${shots}/15-report.png`, fullPage: true });
    assert.equal(await page.locator('main:has-text("Something went wrong")').count(), 0);
  });

  await step('video library: curated rows say how they were verified; add your own video and audio; nothing is called reachable until checked; retrieval question needs Claude', async () => {
    await page.goto(`${base}/#videos`); await page.waitForSelector('.media-row');
    let txt = await page.locator('main').innerText();
    assert.doesNotMatch(txt, /Not built/);
    assert.match(txt, /fetched and confirmed on 2026-12-03/); assert.match(txt, /Wikipedia/);
    assert.equal(await page.locator('.media-row [data-tag=yours]').count(), 0);
    await page.selectOption('#m-kind', 'video'); await page.fill('#m-title', 'My enzyme lecture'); await page.fill('#m-url', 'https://www.youtube.com/watch?v=abc123');
    await page.selectOption('#m-concept', 'enzyme-inhibition'); await page.fill('#m-start', '12:30');
    await page.click('#media-form button.primary'); await page.waitForSelector('.media-row:has-text("My enzyme lecture")');
    const row = page.locator('.media-row:has-text("My enzyme lecture")');
    const rt = await row.innerText();
    assert.match(rt, /added by you/i); assert.match(rt, /starts at 12:30 \(typed by you\)/); assert.match(rt, /link not checked/); assert.doesNotMatch(rt, /reachable|confirmed/);
    assert.equal(await row.locator('a').first().getAttribute('href'), 'https://www.youtube.com/watch?v=abc123&t=750s');
    // bad link is rejected with a message, nothing is added
    await page.fill('#m-title', 'Bad'); await page.fill('#m-url', 'ftp://example.com/x'); await page.click('#media-form button.primary');
    await page.waitForTimeout(400); assert.equal(await page.locator('.media-row:has-text("Bad")').count(), 0);
    // audio + retrieval question: Claude is stubbed as not installed, so no question is invented
    await page.selectOption('#m-kind', 'audio'); await page.fill('#m-title', 'Neuro podcast'); await page.fill('#m-url', 'https://example.com/pod'); await page.selectOption('#m-concept', 'synaptic-transmission'); await page.fill('#m-start', '');
    await page.click('#media-form button.primary'); await page.waitForSelector('.media-row:has-text("Neuro podcast")');
    await page.click('.media-row:has-text("Neuro podcast") button:has-text("Write a retrieval question")'); await page.waitForTimeout(600);
    assert.equal(await page.locator('[data-q]').count(), 0);
    await page.click('.chip:has-text("Video"):not(:has-text("Library"))'); await page.waitForTimeout(300);
    assert.equal(await page.locator('.media-row:has-text("My enzyme lecture")').count(), 1); assert.equal(await page.locator('.media-row:has-text("Neuro podcast")').count(), 0);
    await page.screenshot({ path: `${shots}/16-videos.png`, fullPage: true });
  });

  await step('dashboard recommends a library entry for a weak concept and says why', async () => {
    for (let i = 0; i < 4; i++) await papi('POST', '/attempts', { source: 'manual', concept_id: 'enzyme-inhibition', correct: false, confidence: 2 });
    await page.goto(`${base}/#dashboard`); await page.waitForSelector('text=Suggested from your weak concepts');
    const card = await page.locator('.card:has-text("Suggested from your weak concepts")').innerText();
    assert.match(card, /My enzyme lecture/); assert.match(card, /\d+\/\d+ correct on Enzyme inhibition/); assert.match(card, /You added this one/);
  });

  await step('labs: amino acid pI and charge, enzyme inhibitors, circuit; all labelled as simplified models', async () => {
    await page.goto(`${base}/#labs`); await page.waitForSelector('#lab-aa');
    assert.match(await page.locator('main').innerText(), /Simplified teaching model/);
    await page.selectOption('#lab-aa', 'Lys');
    assert.equal(await page.locator('[data-lab=aa-pi]').innerText(), '9.73');
    await page.fill('#lab-ph', '7'); await page.dispatchEvent('#lab-ph', 'input');
    assert.match(await page.locator('[data-lab=aa-charge]').innerText(), /^\+0?\.?[\d.]+|^\+1\.\d+/); // Lys at pH 7 is about +1
    assert.ok(parseFloat(await page.locator('[data-lab=aa-charge]').innerText()) > 0.95);
    assert.ok(await page.locator('main svg path, main svg polyline').count() > 0);
    await page.screenshot({ path: `${shots}/17-lab-aa.png`, fullPage: true });
    await page.click('[data-lab-tab=kin]'); await page.waitForSelector('[data-lab=kin-km]');
    assert.equal(await page.locator('[data-lab=kin-km]').innerText(), '30'); assert.equal(await page.locator('[data-lab=kin-vmax]').innerText(), '100');
    await page.selectOption('#lab-type', 'noncompetitive');
    assert.equal(await page.locator('[data-lab=kin-km]').innerText(), '10'); assert.equal(await page.locator('[data-lab=kin-vmax]').innerText(), '33.333');
    assert.match(await page.locator('[data-lab=kin-summary]').innerText(), /Vmax\(app\) falls, Km unchanged/);
    await page.screenshot({ path: `${shots}/18-lab-kinetics.png`, fullPage: true });
    await page.click('[data-lab-tab=ckt]'); await page.waitForSelector('[data-lab=ckt-req]');
    assert.equal(await page.locator('[data-lab=ckt-req]').innerText(), '600 Ω'); assert.equal(await page.locator('[data-lab=ckt-i]').innerText(), '0.02 A');
    await page.selectOption('#lab-mode', 'parallel');
    assert.equal(await page.locator('[data-lab=ckt-req]').innerText(), '54.545 Ω');
    await page.fill('#lab-r1', '0'); await page.dispatchEvent('#lab-r1', 'change');
    assert.match(await page.locator('main').innerText(), /R1 must be a positive number/);
    await page.screenshot({ path: `${shots}/19-lab-circuit.png`, fullPage: true });
  });

  await step('notification settings: saved per type, quiet hours and cap persist; an in-app banner appears for something real and can be snoozed', async () => {
    await page.goto(`${base}/#settings`); await page.waitForSelector('#notif-card');
    await page.uncheck('[data-notif-type=study] input[aria-label$=" on"]');
    await page.fill('[data-notif-type=morning] input[aria-label$="time"]', '06:45');
    await page.fill('#n-max', '3'); await page.fill('#nq-start', '23:00'); await page.fill('#n-snooze', '45');
    await page.check('#notif-master');
    await page.click('#notif-save'); await page.waitForSelector('#notif-card'); await page.waitForTimeout(500);
    let st = await papi('GET', '/notifications/settings');
    assert.equal(st.enabled, true); assert.equal(st.types.study.on, false); assert.equal(st.types.morning.time, '06:45'); assert.equal(st.max_per_day, 3); assert.equal(st.quiet.start, '23:00'); assert.equal(st.snooze_minutes, 45);
    assert.equal(await page.locator('#nq-start').inputValue(), '23:00');
    await page.screenshot({ path: `${shots}/20-notifications.png`, fullPage: true });
    // real trigger: a resource that ends tomorrow with items left; expiry fires on its 1-day threshold at its time, which we set to 2 minutes ago
    const d = new Date(), tomorrow = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1), ago = new Date(d.getTime() - 120000);
    const ymd = x => `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}-${String(x.getDate()).padStart(2, '0')}`;
    await papi('POST', '/resources', { provider: 'Soonco', name: 'Bank', kind: 'qbank', expires_on: ymd(tomorrow), total_items: 50, completed_items: 10 });
    await papi('PUT', '/notifications/settings', { quiet: { on: false }, max_per_day: 6, types: { expiry: { on: true, time: `${String(ago.getHours()).padStart(2, '0')}:${String(ago.getMinutes()).padStart(2, '0')}` } } });
    if (ago.getDate() === d.getDate()) {
      await page.goto(`${base}/#dashboard`); await page.reload(); await page.waitForSelector('.notice[data-notif=expiry]:has-text("Soonco")');
      const nt = await page.locator('.notice[data-notif=expiry]:has-text("Soonco")').innerText();
      assert.match(nt, /Soonco Bank ends .* \(1 day\); 40 items remaining/); assert.doesNotMatch(nt, /streak|behind|lazy/i);
      await page.screenshot({ path: `${shots}/21-notice.png` });
      await page.click('.notice[data-notif=expiry]:has-text("Soonco") button:has-text("Snooze")'); await page.waitForTimeout(400);
      assert.equal(await page.locator('.notice[data-notif=expiry]:has-text("Soonco")').count(), 0);
      const hist = await papi('GET', '/notifications/history'); assert.ok(hist.recent.some(r => r.type === 'expiry' && r.status === 'snoozed'));
    }
    await papi('PUT', '/notifications/settings', { enabled: false });
  });

  await step('discord: bad URL refused, valid URL saved masked, test message and due notifications posted through a stub (no mentions, no secret on the page), removal clears it', async () => {
    const TOKEN = 'e2eTOKEN_abcdefghijklmnopqrstuvwxyz0123456789';
    const URL = `https://discord.com/api/webhooks/123456789012345678/${TOKEN}`;
    await papi('PUT', '/notifications/settings', { quiet: { on: false }, max_per_day: 6 });
    await page.goto(`${base}/#settings`); await page.waitForSelector('#discord-card');
    assert.match(await page.locator('#discord-card').innerText(), /slash commands.*not built/is);
    await page.fill('#dc-url', 'https://example.com/not-a-webhook'); await page.click('#dc-save-url');
    await page.waitForTimeout(500);
    assert.equal((await papi('GET', '/discord')).configured, false);
    await page.fill('#dc-url', URL); await page.click('#dc-save-url');
    await page.waitForSelector('#dc-state:has-text("Saved: https://discord.com/api/webhooks/1234")');
    assert.ok(!(await page.content()).includes(TOKEN), 'secret must not be in the page'); assert.ok(!JSON.stringify(await papi('GET', '/discord')).includes(TOKEN));
    await page.check('#dc-enabled'); await page.click('#dc-save'); await page.waitForSelector('#dc-status:has-text("On")');
    await page.click('#dc-test'); await page.waitForSelector('#dc-log tr[data-status=sent]');
    assert.equal(discordPosts.at(-1).body.embeds[0].title, 'Test message'); assert.deepEqual(discordPosts.at(-1).body.allowed_mentions, { parse: [] });
    // the scheduler path: a morning tick posts the real mission once
    const n0 = discordPosts.length, t = new Date(); t.setHours(8, 5, 0, 0);
    const r = await app.discordTick(t); assert.ok(r.sent.length >= 1, JSON.stringify(r));
    assert.equal(discordPosts.length, n0 + r.sent.length); assert.ok(discordPosts.slice(n0).every(x => x.body.allowed_mentions.parse.length === 0 && x.body.embeds[0].color === 0x4fb3c9));
    assert.equal((await app.discordTick(new Date(t.getTime() + 60000))).sent.length, 0);
    await page.reload(); await page.waitForSelector('#dc-log');
    assert.ok(await page.locator('#dc-log tr[data-status=sent]').count() >= 2);
    assert.ok(!/\b(null|undefined|NaN)\b/.test(await page.locator('main, #main').first().innerText()), 'no raw null/undefined/NaN on Settings');
    await page.screenshot({ path: `${shots}/22-discord.png`, fullPage: true });
    page.once('dialog', d => d.accept()); await page.click('#dc-remove');
    await page.waitForSelector('#dc-state:has-text("No webhook saved")');
    assert.equal((await app.discordTick(new Date(t.getTime() + 120000))).skipped, 'off');
    assert.ok(!fs.existsSync(path.join(dataDir, 'discord.secret.json')));
    await papi('PUT', '/notifications/settings', { enabled: false });
  });

  await step('Today list: hold-drag reorder, handle menu delete with undo, swipe and wheel delete, timer survives edits and page changes', async () => {
    const date = (await papi('GET', '/session/today')).date;
    for (const label of ['Gesture alpha', 'Gesture bravo', 'Gesture charlie']) await papi('POST', '/plan/item', { date, label, cat: 'read' });
    await page.goto(base + '/#session'); await page.reload(); await page.waitForSelector('[data-testid=session-list]');
    const rows = () => page.locator('[data-testid=session-list] .sess-row');
    const row = name => rows().filter({ hasText: name });
    const titles = async () => (await rows().locator('.nchk-txt, .linkish').allInnerTexts()).filter(t => t.startsWith('Gesture'));
    const planLabels = async () => (await papi('GET', '/plan/today')).today.map(i => i.label).filter(l => l.startsWith('Gesture'));
    const until = async (fn, want) => { for (let i = 0; i < 50 && JSON.stringify(await fn()) !== JSON.stringify(want); i++) await page.waitForTimeout(100); assert.deepEqual(await fn(), want); };
    await until(titles, ['Gesture alpha', 'Gesture bravo', 'Gesture charlie']);
    const drag = async () => {
      await row('Gesture charlie').scrollIntoViewIfNeeded();
      const from = await row('Gesture charlie').locator('.handle').boundingBox(), to = await row('Gesture alpha').boundingBox();
      await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2); await page.mouse.down(); await page.waitForTimeout(400);
      await page.mouse.move(from.x, to.y + 5, { steps: 8 }); await page.mouse.up();
    };
    await drag();
    await until(titles, ['Gesture charlie', 'Gesture alpha', 'Gesture bravo']);
    await until(planLabels, ['Gesture charlie', 'Gesture alpha', 'Gesture bravo']);
    assert.equal(await page.locator('.row-menu').count(), 0, 'a drag must not open the menu');
    // timer: keeps running while the list is edited and while on another page
    await row('Gesture alpha').locator('.nchk-txt').waitFor();
    await rows().first().locator('.linkish, input').first().scrollIntoViewIfNeeded();
    await page.click('[data-testid=session-start]');
    const timed = await page.evaluate(() => ({ key: SESS.tkey, endsAt: SESS.endsAt }));
    await page.fill('[data-testid=sess-add]', 'Gesture delta'); await page.press('[data-testid=sess-add]', 'Enter');
    await row('Gesture delta').waitFor();
    assert.deepEqual(await page.evaluate(() => ({ key: SESS.tkey, endsAt: SESS.endsAt })), timed, 'adding an item changed the timer');
    await page.waitForSelector('[data-testid=session-start]:text-is("Pause")');
    await page.screenshot({ path: `${shots}/01e-today-timing.png`, fullPage: true });
    await page.click('nav a:has-text("Calendar")'); // a real click: the focus overlay must not block it
    await page.waitForSelector('[data-testid=mini-timer]:visible');
    const before = await page.locator('.mini-time').innerText(); await page.waitForTimeout(1300);
    assert.notEqual(await page.locator('.mini-time').innerText(), before);
    await page.click('#mini-open'); await page.waitForSelector('[data-testid=session-start]:text-is("Pause")');
    assert.equal(await page.locator('[data-testid=mini-timer]').isVisible(), false);
    // handle click opens the menu; delete and undo keep position and category
    await row('Gesture alpha').locator('.handle').click();
    await page.screenshot({ path: `${shots}/01h-today-menu.png` });
    await page.click('.row-menu button:text-is("Delete")');
    await until(titles, ['Gesture charlie', 'Gesture bravo', 'Gesture delta']);
    await page.click('[data-testid=undo-toast] button');
    await until(titles, ['Gesture charlie', 'Gesture alpha', 'Gesture bravo', 'Gesture delta']);
    assert.equal((await papi('GET', '/plan/today')).today.find(i => i.label === 'Gesture alpha').cat, 'read');
    await row('Gesture alpha').locator('.handle').click();
    await page.click('.row-menu button:text-is("Edit")');
    assert.equal(await page.evaluate(() => document.activeElement.textContent), 'Gesture alpha');
    await page.keyboard.press('Escape');
    // swipe left deletes
    await row('Gesture bravo').scrollIntoViewIfNeeded();
    const b = await row('Gesture bravo').locator('.nchk-txt').boundingBox();
    await page.mouse.move(b.x + b.width - 5, b.y + b.height / 2); await page.mouse.down(); await page.mouse.move(b.x + b.width - 140, b.y + b.height / 2, { steps: 8 }); await page.mouse.up();
    await until(titles, ['Gesture charlie', 'Gesture alpha', 'Gesture delta']);
    // trackpad: horizontal wheel deletes one row, and leftover momentum deletes no more
    await row('Gesture delta').scrollIntoViewIfNeeded(); await row('Gesture delta').hover();
    for (let i = 0; i < 8; i++) await page.mouse.wheel(40, 0);
    await until(titles, ['Gesture charlie', 'Gesture alpha']);
    await page.waitForTimeout(500); assert.deepEqual(await titles(), ['Gesture charlie', 'Gesture alpha']);
    // a daily task is deleted in the database too, and undo restores it
    const mission = rows().filter({ has: page.locator('.why:has-text("Why:")') }).first();
    const work = () => rows().filter({ hasNotText: 'Break' }).count(); // breaks are recomputed around what is left
    const key = await mission.getAttribute('data-key'), count = await work();
    const stored = async () => (await papi('GET', '/mission')).tasks.some(t => `task:${t.id}` === key);
    await mission.locator('.handle').click();
    await page.click('.row-menu button:text-is("Delete")');
    await until(work, count - 1);
    assert.equal(await stored(), false);
    await page.click('[data-testid=undo-toast] button');
    await until(work, count);
    assert.equal(await stored(), true);
    await page.click('#main [data-testid=session-start]'); // pause
    await page.screenshot({ path: `${shots}/01f-today.png`, fullPage: true });
    await page.evaluate(() => document.querySelector('#mini-stop').click());
  });

  await step('score privacy: the eye hides entered and shown scores and survives reload', async () => {
    await page.goto(base + '/#exams'); await page.waitForSelector('#e-total');
    await page.fill('#e-cp', '127');
    await page.locator('button.eye').first().click();
    assert.equal(await page.getAttribute('#e-total', 'type'), 'password');
    assert.equal(await page.inputValue('#e-cp'), '127', 'toggling must not wipe the form');
    assert.ok((await page.locator('main table').innerText()).includes('•••'));
    await page.reload(); await page.waitForSelector('#e-total');
    assert.equal(await page.getAttribute('#e-total', 'type'), 'password');
    await page.goto(base + '/#dashboard'); await page.waitForSelector('text=Latest full-length');
    assert.match(await page.locator('.card:has(h2:has-text("Latest full-length")) .stat').innerText(), /•••/);
    await page.locator('button.eye[aria-label="Show scores"]').first().click();
    assert.match(await page.locator('.card:has(h2:has-text("Latest full-length")) .stat').innerText(), /\d{3}/);
  });

  await step('tutor: batch plan card lists each change, reports skips, follow-up style is sent once', async () => {
    const today = (await papi('GET', '/plan/today')).today, item = today.find(i => !i.done_at);
    const sent = [];
    await page.route('**/api/tutor', route => { sent.push(route.request().postDataJSON().context);
      const action = { id: '0123456789abcdef', tool: 'edit_plan', kind: 'write', label: 'Change many plan items', args: { ops: [{ op: 'add', date: '2026-12-26', label: 'Extra passage' }, { op: 'remove', id: item.id }] } };
      route.fulfill({ contentType: 'text/event-stream', body: `event: text\ndata: "Here you go."\n\nevent: action\ndata: ${JSON.stringify(action)}\n\nevent: done\ndata: {"model":"stub"}\n\n` }); });
    await page.route('**/api/tutor/action/*/confirm', route => route.fulfill({ json: { tool: 'edit_plan', result: { applied: 1, skipped: 1, skipped_why: ['bad or past date'] } } }));
    await page.goto(base + '/#tutor'); await page.waitForSelector('#tutorFab'); await page.click('#tutorFab');
    await page.fill('#tq', 'change my plan'); await page.press('#tq', 'Enter');
    await page.waitForSelector(`.plan-ops li:text-is('Remove "${item.label}"')`);
    assert.match(await page.locator('.plan-ops li').first().innerText(), /^Add "Extra passage" on \w{3},? Dec 26$/);
    await page.click('.follow-ups button:text-is("Simpler")'); await page.waitForFunction(() => document.querySelectorAll('.follow-ups').length === 2);
    await page.fill('#tq', 'thanks'); await page.press('#tq', 'Enter'); await page.waitForFunction(() => document.querySelectorAll('.follow-ups').length === 3);
    assert.deepEqual(sent.map(c => [c.surface, c.style]), [['app', undefined], ['app', 'simpler'], ['app', undefined]]);
    await page.locator('.action-card button:text-is("Apply")').first().click();
    await page.waitForSelector('.action-card:has-text("Applied 1 change, skipped 1: bad or past date")');
    await page.screenshot({ path: `${shots}/01g-tutor-plan.png` });
    await page.unroute('**/api/tutor'); await page.unroute('**/api/tutor/action/*/confirm');
  });

  await step('tutor: delete card shows what will go, and a deleted item leaves the Calendar', async () => {
    const date = (await papi('GET', '/plan/today')).day.date;
    const item = await papi('POST', '/plan/item', { date, label: 'Delete me from calendar' });
    await page.goto(base + '/#calendar'); await page.keyboard.press('Escape'); await page.click(`.cal-cell[data-date="${date}"]`);
    await page.waitForSelector('[data-testid=cal-day] :text("Delete me from calendar")');
    await page.route('**/api/tutor', route => route.fulfill({ contentType: 'text/event-stream', body: `event: action\ndata: ${JSON.stringify({ id: '0123456789abcdef', tool: 'delete_items', kind: 'write', label: 'Delete from your schedule', args: { ids: [item.id] }, preview: { summary: 'Removed 1 plan item and 0 daily tasks.', lines: ['Remove: Delete me from calendar'] } })}\n\nevent: done\ndata: {"model":"stub"}\n\n` }));
    await page.route('**/api/tutor/action/*/confirm', async route => { await papi('DELETE', `/plan/item/${item.id}`); await route.fulfill({ json: { tool: 'delete_items', result: { message: 'Removed 1 plan item and 0 daily tasks.' } } }); });
    await page.click('#tutorFab'); await page.fill('#tq', 'delete that item'); await page.press('#tq', 'Enter');
    await page.waitForSelector('.action-card .preview li:text-is("Remove: Delete me from calendar")');
    await page.locator('.action-card button:text-is("Apply")').last().click();
    await page.waitForSelector('.action-card:has-text("Removed 1 plan item and 0 daily tasks.")');
    await page.waitForFunction(() => !document.querySelector('[data-testid=cal-day]').textContent.includes('Delete me from calendar'));
    await page.unroute('**/api/tutor'); await page.unroute('**/api/tutor/action/*/confirm');
  });

  const until = async (fn, want) => { for (let i = 0; i < 50 && JSON.stringify(await fn()) !== JSON.stringify(want); i++) await page.waitForTimeout(100); assert.deepEqual(await fn(), want); };
  const todayDate = () => papi('GET', '/session/today').then(s => s.date);
  const later = (d, n) => new Date(Date.parse(d + 'T12:00:00Z') + n * 864e5).toISOString().slice(0, 10);
  const named = async label => (await papi('GET', '/plan/schedule')).flatMap(d => d.items).filter(i => i.label === label && i.status !== 'dropped');

  await step('Today add item: a double Enter adds one item', async () => {
    await page.goto(base + '/#session'); await page.reload(); await page.waitForSelector('[data-testid=sess-add]');
    await page.fill('[data-testid=sess-add]', 'Only once');
    // both keys land before the first request answers
    await page.evaluate(() => { const i = document.querySelector('[data-testid=sess-add]'); for (let n = 0; n < 2; n++) i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); });
    await page.locator('[data-testid=session-list] .sess-row:has-text("Only once")').first().waitFor();
    await page.waitForTimeout(500);
    assert.equal((await named('Only once')).length, 1);
  });

  await step('Move to day: from Today’s row menu and from the Calendar', async () => {
    const date = await todayDate(), next = later(date, 1), after = later(date, 2);
    await page.locator('[data-testid=session-list] .sess-row:has-text("Only once") .handle').click();
    await page.fill('.row-menu input[type=date]', next); await page.click('.row-menu [data-testid=move-go]');
    await until(async () => (await named('Only once')).map(i => i.date), [next]);
    await page.waitForFunction(() => !document.querySelector('[data-testid=session-list]').textContent.includes('Only once'));
    await page.goto(base + '/#calendar'); await page.keyboard.press('Escape');
    if (next.slice(0, 7) !== date.slice(0, 7)) await page.click('.cal-nav button:text-is("›")');
    await page.click(`.cal-cell[data-date="${next}"]`);
    const row = page.locator('[data-testid=cal-day] .task:has-text("Only once")');
    await row.locator('input[type=date]').fill(after); await row.locator('[data-testid=move-go]').click();
    await until(async () => (await named('Only once')).map(i => i.date), [after]);
    assert.equal((await named('Only once'))[0].done_at, null, 'moving must not tick the item');
  });

  await step('exams: date defaults to today, a double submit logs once, edit and delete', async () => {
    const date = await todayDate();
    const list = async () => (await papi('GET', '/exams')).exams;
    const before = (await list()).length;
    await page.goto(base + '/#exams'); await page.waitForSelector('#e-date');
    assert.equal(await page.inputValue('#e-date'), date);
    await page.fill('#e-prov', 'Kaplan'); await page.fill('#e-total', '505');
    await page.evaluate(() => { const f = document.querySelector('#exam-form'); f.requestSubmit(); f.requestSubmit(); });
    await page.waitForSelector('[data-testid=exam-table] td:has-text("Kaplan")');
    await page.waitForTimeout(300);
    assert.equal((await list()).length, before + 1);
    await page.click(`[aria-label="Edit exam ${date} Kaplan"]`);
    await page.waitForSelector('#exam-form button:text-is("Save changes")');
    await page.fill('#e-name', 'Kaplan FL 2'); await page.fill('#e-total', '507');
    await page.click('#exam-form button:text-is("Save changes")');
    await page.waitForSelector('[data-testid=exam-table] td:text-is("Kaplan FL 2")');
    assert.equal((await list()).find(e => e.provider === 'Kaplan').total, 507);
    page.once('dialog', d => d.accept());
    await page.click(`[aria-label="Delete exam ${date} Kaplan"]`);
    await page.waitForFunction(() => !document.querySelector('[data-testid=exam-table]')?.textContent.includes('Kaplan'));
    assert.equal((await list()).length, before);
  });

  await step('past problems: edit and delete a logged attempt', async () => {
    const r = await papi('POST', '/attempts', { source: 'other', external_id: 'e2e-delete-me', correct: false, confidence: 2, reasoning: 'remove this one' });
    const stored = () => app.db.prepare('SELECT correct FROM question_attempt WHERE id=?').get(r.attempt_id);
    await page.goto(base + '/#missed'); await page.reload(); await page.waitForSelector('main h1');
    const card = () => page.locator('details.card:has-text("remove this one")').first();
    await card().locator('summary').click();
    await card().locator('[data-testid=attempt-edit]').click();
    await card().locator('select[aria-label=Result]').selectOption('1');
    await card().locator('button:text-is("Save attempt")').click();
    await until(async () => stored().correct, 1);
    await page.waitForSelector('#toast.show:has-text("Attempt updated")');
    await card().locator('summary').click();
    page.once('dialog', d => d.accept());
    await card().locator('[data-testid=attempt-delete]').click();
    await until(async () => stored() ?? null, null);
    await page.waitForFunction(() => !document.querySelector('main').textContent.includes('remove this one'));
    assert.equal(app.db.prepare('SELECT count(*) n FROM missed_review WHERE attempt_id=?').get(r.attempt_id).n, 0);
  });

  await step('reflection autosaves, survives a reload and lists past days', async () => {
    const date = await todayDate();
    await papi('PUT', '/reflection', { date: later(date, -1), body: 'Yesterday I rushed CARS' });
    const open = async () => {
      await page.goto(base + '/#session'); await page.reload(); await page.waitForSelector('[data-testid=session-list]');
      await page.locator('[data-testid=session-list] .sess-row .linkish:text-is("Reflection")').click();
      await page.waitForSelector('[data-testid=reflect-text]');
    };
    await open();
    await page.fill('[data-testid=reflect-text]', 'Slow down on the first passage');
    await page.waitForSelector('[data-testid=reflect-status]:text-is("Saved")');
    await open();
    assert.equal(await page.inputValue('[data-testid=reflect-text]'), 'Slow down on the first passage');
    await page.click('[data-testid=reflect-history] summary');
    assert.match(await page.locator('[data-testid=reflect-history]').innerText(), /Yesterday I rushed CARS/);
    await page.screenshot({ path: `${shots}/01i-reflection.png`, fullPage: true });
  });

  await step('mobile layout has no horizontal scroll', async () => {
    const m = await browser.newPage({ viewport: { width: 390, height: 844 } });
    await m.goto(base + '/#dashboard'); await m.waitForSelector('text=Latest full-length');
    const over = await m.evaluate(() => document.documentElement.scrollWidth - innerWidth);
    await m.screenshot({ path: `${shots}/06-mobile.png`, fullPage: true });
    assert.ok(over <= 1, `overflow ${over}px`);
  });

  for (const r of ['curriculum', 'anki', 'analytics', 'reports', 'practice', 'videos', 'labs', 'help', 'tutor', 'strategies', 'drill', 'plan']) await step(`route ${r} renders`, async () => {
    await page.goto(`${base}/#${r}`); await page.waitForSelector('main h1');
    assert.equal(await page.locator('main:has-text("Something went wrong")').count(), 0);
  });

  await step('plan re-optimizer with nothing to move prints no null', async () => {
    await page.goto(base + '/#plan'); await page.waitForSelector('button:text-is("Preview")');
    for (const b of ['Apply', 'Apply', 'Preview']) { await page.click(`button:text-is("${b}")`); await page.waitForSelector('text=moved ('); }
    const txt = await page.evaluate(() => document.querySelector('main')?.innerText || document.body.innerText);
    if (/null/.test(txt)) throw new Error('plan page shows "null": ' + txt.match(/.{0,40}null.{0,40}/)[0]);
  });

  await step('update button next to the title spins and reports', async () => {
    await page.goto(base + '/#session'); await page.waitForSelector('[data-testid=update-btn]');
    await page.click('[data-testid=update-btn]');
    await page.waitForFunction(() => /installed app only|Up to date|Update failed/.test(document.querySelector('#toast')?.textContent || ''));
    await page.waitForFunction(() => !document.querySelector('[data-testid=update-btn]').classList.contains('spin'));
  });

  await step('a running focus timer survives a reload and is recorded once', async () => {
    await papi('POST', '/plan/item', { date: (await papi('GET', '/session/today')).date, label: 'Reload me' }); // something left to time
    await page.goto(base + '/#session'); await page.reload(); await page.waitForSelector('[data-testid=session-step] .ring');
    const count = () => app.db.prepare('SELECT count(*) n FROM study_session').get().n, had = count();
    await page.click('[data-testid=session-start]');
    const timed = await page.evaluate(() => ({ key: SESS.tkey, endsAt: SESS.endsAt, started: SESS.started }));
    await page.reload(); await page.waitForSelector('[data-testid=session-start]:text-is("Pause")');
    assert.deepEqual(await page.evaluate(() => ({ key: SESS.tkey, endsAt: SESS.endsAt, started: SESS.started })), timed);
    await page.click('[data-testid=session-done]');
    await page.waitForFunction(() => !SESS.tkey);
    await page.reload(); await page.waitForSelector('[data-testid=session-step]');
    assert.equal(await page.evaluate(() => SESS.tkey), null);
    assert.equal(count(), had + 1);
  });

  await step('a second tab follows a pause and does not restart or overwrite it', async () => {
    await papi('POST', '/plan/item', { date: (await papi('GET', '/session/today')).date, label: 'Two tabs' });
    const ctx = await browser.newContext(), page = await ctx.newPage(); // two tabs of one browser share localStorage
    page.on('pageerror', e => errors.push(e.message));
    await page.goto(base + '/#session'); await page.waitForSelector('[data-testid=session-step] .ring');
    await page.click('[data-testid=session-start]');
    await page.waitForFunction(() => localStorage.getItem('sess-timer'));
    const other = await ctx.newPage();
    await other.goto(base + '/#session'); await other.waitForSelector('[data-testid=session-start]:text-is("Pause")');
    await page.waitForFunction(() => Math.ceil((SESS.endsAt - Date.now()) / 1000) < SESS.total); // a pause in the first second reads as Start
    await page.click('[data-testid=session-start]'); // pause in the first tab
    await other.waitForSelector('[data-testid=session-start]:text-is("Resume")');
    const stored = await page.evaluate(() => localStorage.getItem('sess-timer'));
    // a tab that missed the event and reaches zero leaves the paused timer alone
    await other.evaluate(() => { SESS.endsAt = Date.now() - 1; SESS.pausedLeft = null; });
    await other.waitForSelector('[data-testid=session-start]:text-is("Resume")'); // the tick reads the stored pause back
    assert.equal(await page.evaluate(() => localStorage.getItem('sess-timer')), stored);
    assert.equal(await other.evaluate(() => SESS.over), false);
    await ctx.close();
  });

  await step('dashboard with a past exam date and no tasks says the date has passed', async () => {
    // its own empty data folder; the API refuses a past date, so it is written straight into the database
    const pastDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ascend-e2e-past-'));
    const past = createApp({ dataDir: pastDir, vaultDir, claude, fetchImpl });
    const ctx = await browser.newContext();
    try {
      past.db.prepare("UPDATE user_profile SET exam_date='2020-01-15', daily_hours=0 WHERE id=1").run();
      await new Promise(r => past.server.listen(0, '127.0.0.1', r));
      const pg = await ctx.newPage();
      pg.on('pageerror', e => errors.push(e.message));
      await pg.goto(`http://127.0.0.1:${past.server.address().port}/#dashboard`);
      await pg.locator('main').getByText('Exam date has passed. Update it in Settings.').waitFor({ state: 'visible' });
      assert.equal(past.db.prepare('SELECT count(*) n FROM mission_task').get().n, 0);
    } finally { await ctx.close(); past.server.close(); past.db.close(); fs.rmSync(pastDir, { recursive: true, force: true }); }
  });

  assert.deepEqual(errors, [], 'browser console errors');
  console.log(`\n${passed} e2e steps passed; screenshots in ${shots}`);
} finally { await browser.close(); app.server.close(); }
