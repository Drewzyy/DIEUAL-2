// The seven miss types, and a local rule-based reading of the student's own note into one of them. No AI, no network.
// Only fields the student writes are read (reasoning, why wrong, time and strategy notes). The AI-drafted "Reasoning gap", "AAMC logic" and
// "528 move" parts are skipped, and so are fields an import or the tutor fills (corrected understanding, path to correct, takeaway, mindset).
import { tx } from '../db.js';

export const ERROR_CATEGORIES = ['content_gap', 'logic_reasoning', 'passage_comprehension', 'question_comprehension', 'equation_math', 'timing', 'carelessness'];
export const ERROR_LABELS = { content_gap: 'Content gap', logic_reasoning: 'Logic / reasoning', passage_comprehension: 'Passage comprehension',
  question_comprehension: 'Question comprehension', equation_math: 'Equation / math', timing: 'Timing', carelessness: 'Carelessness' };
export const NEEDS_REASON = 'needs_reason';
// Types earlier versions offered. Stored rows keep their value; every screen reads them as one of the seven.
const LEGACY = { retrieval_failure: 'content_gap', conceptual_misunderstanding: 'content_gap', guessing: 'content_gap',
  experimental_reasoning: 'logic_reasoning', distractor_selection: 'logic_reasoning', overthinking: 'logic_reasoning',
  data_interpretation: 'passage_comprehension', misreading: 'question_comprehension', fatigue: 'carelessness',
  mathematics: 'equation_math', equation_selection: 'equation_math', unit_conversion: 'equation_math' };
export const canonCategory = c => ERROR_CATEGORIES.includes(c) ? c : LEGACY[c] || null;
export const canonList = list => [...new Set((list || []).map(canonCategory).filter(Boolean))];

// ---------- text clean-up ----------
// Words worth repairing when mistyped. Short words are left alone: one letter changes them into something else.
const VOCAB = ['careless', 'carelessness', 'content', 'knowledge', 'formula', 'equation', 'calculation', 'calculate', 'calculator', 'passage', 'paragraph',
  'question', 'comprehension', 'understand', 'understood', 'understanding', 'misread', 'misunderstood', 'forgot', 'forgotten', 'remember', 'timing', 'rushed',
  'guessed', 'accident', 'accidentally', 'reasoning', 'distractor', 'conversion', 'arithmetic', 'algebra', 'skimmed', 'concept', 'memorize',
  'learned', 'studied', 'recognize', 'mistake', 'messed', 'assumed', 'asking', 'picked', 'clicked', 'attention', 'overthought', 'conclusion'];
const REAL = new Set(['missed', 'massed', 'context', 'contest', 'contents', 'contend', 'passes', 'passed', 'message', 'massage', 'leaned', 'packed', 'kicked', 'picket', 'pushed',
  'crushed', 'brushed', 'masking', 'tasking', 'asking', 'timid', 'forget', 'forgets', 'concert', 'consent', 'guessing', 'messes', 'misled', 'calculated']);

function distance(a, b) { // edit distance where swapping two neighbours counts once
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) {
    d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
  }
  return d[a.length][b.length];
}
function repair(word) {
  if (word.length < 5 || VOCAB.includes(word) || REAL.has(word) || (word.endsWith('s') && VOCAB.includes(word.slice(0, -1)))) return word;
  let best = word, score = Infinity;
  for (const v of VOCAB) {
    const allowed = v.length >= 12 ? 4 : v.length >= 8 ? 2 : v.length >= 6 ? 1 : 0;
    if (!allowed || v[0] !== word[0] || Math.abs(v.length - word.length) > allowed) continue;
    const d = distance(word, v);
    if (d > allowed || d >= score || (d >= 2 && v.slice(0, 2) !== word.slice(0, 2))) continue;
    best = v; score = d;
  }
  return best;
}
/** Lower case, no apostrophes, typos repaired; clause breaks become "|" so a rule never spans two sentences.
 *  A decimal point becomes "p" ("2.5" -> "2p5") so it does not read as the end of a sentence. */
export function normalizeNote(text) {
  return String(text || '').toLowerCase().replace(/['’`]/g, '').replace(/(\d)\.(?=\d)/g, '$1p').replace(/\b(?:idk|dunno)\b/g, 'dont know').replace(/[.!?;\n,]+/g, ' | ').replace(/[^a-z0-9|]+/g, ' ')
    .split(' ').filter(Boolean).map(repair).join(' ')
    .replace(/\b(did|does|do|could|was|have|would|should) not\b/g, '$1nt').replace(/\b(did|does|could|was) n?t\b/g, '$1nt')
    .replace(/\b(dint|didint|ddint|didnot)\b/g, 'didnt').replace(/\bcan not\b|\bcannot\b/g, 'cant').replace(/\bkno\b/g, 'know');
}

// ---------- rules ----------
const G = '(?: [a-z0-9]+){0,3}'; // up to three words in between, same clause
const DIDNT = '(?:didnt|dont|couldnt|cant|did|never)?';
const NOT_GET = '(?:didnt|couldnt|dont|cant|never)(?: really| fully| actually| quite)? (?:understand|understood|get|follow|comprehend|know)';
const READ_BADLY = '(?:misread|missread|misunderstood|misinterpreted|skimmed|missed|overlooked|read wrong|didnt (?:read|see|notice|catch|understand|get|follow))';
const FORGOT = '(?:never (?:learned|learnt|memorized)|forgot|forget|forgotten|didnt (?:know|remember|recall)|couldnt (?:remember|recall)|blanked on|wrong|incorrect)';
const PASSAGE = '(?:passage|paragraph|figure|graph|table|study|experiment|data|author|text|excerpt|article)';
const ASK = '(?:question|stem|prompt|wording|q)';
const NUM = '[0-9]+(?:p[0-9]+)?';
const VISUAL = '(?:figure|fig|table|graph|diagram)';
const CHART = '(?:graph|graphs|figure|figures|fig|table|tables|axis|axes|diagram|chart|plot)';
const COULDNT = '(?:couldnt|cant|could never|unable to|failed to|struggled to|had trouble|had a hard time|didnt know how to|dont know how to)(?: really| even| quite| properly)?(?: to)?';
const r = (source, weight) => [new RegExp(`\\b(?:${source})`), weight];
const RULES = {
  timing: [
    r('(?:ran|run|running|runs) (?:out of|short on|low on) time', 4), r('time (?:ran|was running) out', 4), r('(?:out of|not enough|no more|low on|short on) time', 4),
    r('(?:took|taking|take)(?: me)? (?:way )?(?:too long|forever)', 4), r('(?:spent|spend|spending|wasted) (?:way )?(?:too (?:long|much time)|so long)', 4),
    r('too slow', 3), r('time pressure', 4), r('timed out', 3), r('(?:only|had) (?:had )?[0-9]+ (?:seconds|secs|sec) left', 4),
    r('(?:didnt|did never) (?:have|get)(?: enough)? time', 4), r('(?:too|so) long on', 4),
    r('(?:[3-9]|[1-9][0-9]+)(?:p[0-9]+)? ?(?:min|mins|minute|minutes) on', 4), // under 3 minutes on one question is normal pace
    r('timing', 3), r('(?:rushed|rushing|rush)', 2), // "rushed" could be carelessness; it counts as timing (pace is what was said)
  ],
  carelessness: [
    r('careles+(?:ness|ly)?', 5), r('(?:silly|stupid|dumb) (?:mistake|error|miss)', 4), r('(?:by )?accident(?:al|ally)?', 4), r('mis ?click(?:ed)?', 4),
    r('meant to (?:pick|click|choose|select|put|answer|mark)', 4), r(`(?:wasnt|not|didnt) (?:pay|paying)${G} attention`, 4), r('zoned out', 3), r('autopilot', 3),
    r('(?:knew|had) (?:it|this|the answer|the right answer) (?:but|and still)', 3), r('didnt (?:double )?check', 2), r('fat finger', 4),
    r(`(?:misread|missread)${G} (?:answer|choice|option|letter|number|value|unit|units|sign)`, 4), r('(?:read|went) too (?:fast|quick|quickly)', 3),
    r('(?:misread|missread)', 2), r('silly', 4), r('bubbled(?: in)?', 4), r('clicked(?: on)?(?: the)? wrong', 4),
  ],
  content_gap: [
    // a belief the student states ("I thought X") is usually a fact they had wrong; anything more specific outranks it
    r('(?<=^|\\| |i )thought(?! it was asking| it wanted| about| so\\b| i\\b| of\\b)', 2),
    r('dont know(?! ?(?:\\||$)| (?:honestly|why|tbh|lol|man|bro|what happened))', 3), r('(?:didnt|dont|did not) recogni[sz]e', 3),
    r('no clue', 3), r('forgot what', 3),
    r('content (?:gap|issue|problem|error|mistake)', 5), r('knowledge gap|gap in(?: my)? (?:knowledge|content)|lack(?:ed|ing)?(?: of)? (?:the )?(?:knowledge|content)', 5),
    r('(?:didnt|did) (?:even )?(?:know|remember|recall)', 3), r('dont (?:even )?(?:remember|recall)', 3), r('(?:forgot|forgotten|blanked|couldnt remember|couldnt recall)', 3),
    r('(?:never|havent|have never|hadnt) (?:really |even |fully |actually )?(?:learned|learnt|studied|heard|seen|covered|memorized|reviewed)', 4),
    r(`${NOT_GET}${G} (?:concept|content|topic|mechanism|material|science|term|definition|theory)`, 4),
    r('(?:not familiar|unfamiliar|no idea what [a-z0-9]+(?: [a-z0-9]+)? (?:is|was|means|does|did))', 3),
    r(`(?:mixed up|confused)(?! by)(?!(?: [a-z0-9]+){0,3} between [a-e] )(?: [a-z0-9]+){1,5} (?:with|and)`, 3), r('(?:need|have|needed) to (?:review|study|memorize|relearn|learn|brush up)', 2),
    r('(?:weak on|shaky on|rusty on|dont have .* down)', 3), r('content', 2),
  ],
  equation_math: [
    r(`${FORGOT}(?: [a-z0-9]+){0,2} (?:formula|equation)`, 5), r(`(?:formula|equation)(?: [a-z0-9]+){0,2} (?:wrong|incorrect)`, 5),
    r(`(?:messed|screwed|botched|fumbled|flubbed|bombed)(?: up)?${G} (?:math|calculations?|calc|algebra|arithmetic|units?|conversion|exponents?|logs?|decimals?|numbers)`, 5),
    r('(?:math|calculation|calc|arithmetic|algebra|computation|conversion|unit|units|sig fig|rounding|decimal) (?:error|mistake|wrong|issue|problem)', 5),
    r('(?:wrong|forgot to convert|didnt convert|forgot the) (?:units?|conversion)', 4), r('forgot to (?:convert|square|divide|multiply|take the (?:log|root))', 4),
    r('(?:didnt know|dont know|couldnt figure out|couldnt remember|forgot) how to (?:calculate|solve|set (?:it |this )?up|do the math|compute|derive)', 5),
    r('(?:couldnt|cant|didnt) (?:calculate|solve|compute|set up)', 3), r('(?:plugged|plug)(?: it)? in(?: [a-z0-9]+){0,2} wrong|plugged in the wrong', 5),
    r('order of magnitude|dimensional analysis|miscalculat[a-z]*|off by a factor|off by factor', 4),
    r(`(?:calculated|computed|got) (?:a |like |about )?${NUM}(?: [a-z0-9]+){0,4} (?:but|instead)`, 5),
    r('used (?:the )?(?:pv nrt|(?:[a-z0-9]+ ){0,3}(?:equation|formula|law))(?: [a-z0-9]+){0,2} but', 5),
    r('plugged(?: (?:it|the|my))?(?: (?:numbers|values))? in(?: [a-z0-9]+){0,2} wrong', 5), r('which (?:equation|formula)', 4),
    r('(?:did|got|had) the (?:math|calculations?) wrong', 5), r('units?', 2), r('(?:equation|formula|math|maths|calculation|calculations)', 2),
  ],
  passage_comprehension: [
    r('passage (?:comprehension|reading)', 5),
    r(`${COULDNT} (?:read|reading|interpret|interpreting|understand|understanding|follow|following|parse|parsing|decipher|deciphering|make sense of|making sense of)${G} ${CHART}`, 5),
    r(`(?:struggled|trouble|hard time) with (?:the |that |this )?${CHART}`, 5),
    r(`(?:misread|missread|misinterpreted|misunderstood|didnt (?:read|understand|get)) (?:the |that |this )?(?:[xy] )?(?:axis|axes|chart|plot|diagram)`, 4), r(`${READ_BADLY}${G} ${PASSAGE}`, 4), r(`${NOT_GET}${G} what the ${PASSAGE}`, 5),
    r(`${PASSAGE}(?: [a-z0-9]+){0,2} (?:was|is) (?:so |really |very )?(?:confusing|hard|dense|difficult|tough|long)`, 3),
    r(`${PASSAGE} (?:said|says|stated|states|mentioned|mentions|showed|shows)`, 3), r(`${NOT_GET}${G} ${PASSAGE}`, 4), r(`(?:looked at|read|used) the wrong ${PASSAGE}`, 4),
    r('(?:it was|answer was|was right) (?:there )?in the (?:passage|paragraph|figure|graph|table)', 4),
    r(`(?:didnt|never) (?:look(?:ed)? at|check(?:ed)?)(?: the)? ${VISUAL}`, 4), r('compared(?: the)? wrong', 5),
    r(`thought (?:the )?(?:${VISUAL}|passage|paragraph|author|study|data)`, 4), r('(?:passage|author) (?:seemed|seems) to', 3), r('experiment', 2),
    r('main idea|authors? (?:argument|point|tone|opinion|view|claim)', 3), r('in the passage', 2),
  ],
  question_comprehension: [
    r('(?:question|q) (?:comprehension|comprehensive)', 5),
    r(`${NOT_GET} what (?:it|the ${ASK}|they|this|that)(?: [a-z0-9]+){0,2} (?:ask|asked|asking|wanted|meant|mean|wants)`, 5),
    r(`${NOT_GET} what (?:was|is) (?:being )?asked`, 5), r(`${READ_BADLY}(?: [a-z0-9]+){0,2} ${ASK}`, 4), r(`${NOT_GET}(?: [a-z0-9]+){0,2} ${ASK}`, 4),
    r('answered (?:a|the) (?:different|wrong) question', 5),
    r('thought (?:it|the (?:question|stem|q)) (?:was asking|was looking for|wanted|asked)', 5), r('double negative', 5),
    r('wording (?:threw|tripped|confused|got|fooled)', 4), r('(?:stem|question) wording', 3), r('not except', 4), r('which (?:one )?is not', 3), r(`${READ_BADLY} what (?:it|the ${ASK}|they)(?: [a-z0-9]+){0,2} (?:ask|asked|asking|wanted)`, 5), r(`${ASK} (?:was|is) (?:so |really |very )?(?:confusing|worded|unclear|weird)`, 3),
    r('confused (?:by|about)(?: [a-z0-9]+){0,2} (?:wording|question|stem)', 4), r('what (?:it|the question) (?:was|is) (?:really |actually )?asking', 4),
    r(`(?:missed|didnt see|didnt notice|overlooked|skipped over|ignored)(?: the)?(?: word)? (?:not|except|least)`, 5),
    r(`(?:didnt see|didnt notice|didnt read|forgot to read|missed|overlooked)${G} (?:except|least)`, 5),
  ],
  logic_reasoning: [
    r('(?:fell|fall|falling) for', 4), r('trap(?:ped)? (?:answer|choice|option)|distractor', 3),
    r(`(?:logic|logical|reasoning)(?: [a-z0-9]+){0,2} (?:error|mistake|gap|issue|problem|wrong|off|flawed)`, 5), r('(?:bad|wrong|flawed|faulty) (?:logic|reasoning)', 5),
    r('over ?(?:thought|think|thinking|analyzed|analysed|complicated)', 4), r('assum(?:e|ed|ing|ption)', 3), r('jumped to(?: a| the)? conclusions?', 4),
    r('(?:wrong|bad) (?:inference|conclusion|assumption)|inferred|extrapolat[a-z]*', 4), r('second guess(?:ed|ing)?|changed my answer', 3),
    r('(?:sounded|seemed|looked) (?:right|good|logical|correct|true|reasonable)', 3), r('(?:narrowed|down|stuck) (?:it )?(?:down )?(?:to|between) (?:two|2)', 2),
    r('eliminated(?: [a-z0-9]+){0,2} (?:wrong|wrongly|right|correct)', 4), r('(?:my )?gut (?:feeling|instinct)|(?:my|with) gut', 3), r('guessed', 2),
    r('(?:was|stuck|torn|down to|debating|guessed|confused) (?:it )?between (?:[a-z0-9]+) (?:and|or)', 3), r('(?:cause and effect|correlation|causation|backwards)', 3), r('(?:couldnt|didnt|cant) (?:connect|apply|reason|link)', 3),
    r('(?:confused|stuck|torn|went back and forth)(?: [a-z0-9]+){0,3} between [a-e] and [a-e]', 4), r('too extreme|out of scope', 3), r('logic|reasoning', 2),
  ],
};
const THRESHOLD = 2;
const NEGATOR = /(?:^| )(?:not|no|wasnt|isnt|never|werent|without|nothing to do with|i knew|i know|understood|i understand)(?: a| the| due to| because of| really| just)?(?: a)? $/;

/** `notes` is a string or [{text, boost?, firstPerson?}]. Returns one of the seven types, or null when the words don't say. */
export function classifyNote(notes) {
  const list = typeof notes === 'string' ? [{ text: notes }] : notes;
  const found = {};
  let offset = 0;
  for (const { text, boost = 0, firstPerson = false } of list) {
    let clean = normalizeNote(text);
    // an explanation of every choice talks about the question; only the clauses about the student say why they missed it
    if (firstPerson) clean = clean.split('|').filter(c => /\b(?:i|my|me|im|ive)\b/.test(c)).join('|');
    for (const [cat, rules] of Object.entries(RULES)) for (const [re, weight] of rules) {
      const m = re.exec(clean);
      if (!m || NEGATOR.test(clean.slice(0, m.index))) continue;
      const f = found[cat] ??= { best: 0, hits: 0, at: Infinity };
      f.best = Math.max(f.best, weight + boost); f.hits++; f.at = Math.min(f.at, offset + m.index);
    }
    offset += clean.length + 1;
  }
  const ranked = Object.entries(found).map(([cat, f]) => ({ cat, score: f.best + Math.min(f.hits - 1, 3) * 0.1, at: f.at }))
    .filter(x => x.score >= THRESHOLD).sort((a, b) => b.score - a.score || a.at - b.at);
  return ranked[0]?.cat || null;
}

// The reasoning column holds labelled parts. These labels are the AI's drafts, not the student's words.
const PART = /^(My reasoning|Reasoning gap|AAMC logic|528 move|Explained[^:]*|Next time):\s*/i;
export function studentNotes(row) {
  const parts = { mine: [], ai: [], explained: [], next: [] };
  let cur = 'mine';
  for (const line of String(row.reasoning || '').split('\n')) {
    const m = PART.exec(line);
    if (m) cur = /^my/i.test(m[1]) ? 'mine' : /^explained/i.test(m[1]) ? 'explained' : /^next/i.test(m[1]) ? 'next' : 'ai';
    parts[cur].push(m ? line.slice(m[0].length) : line);
  }
  return [
    { text: row.why_wrong, boost: 1 }, { text: parts.mine.join('\n'), boost: 0.4 },
    { text: parts.next.join('\n') }, { text: parts.explained.join('\n'), firstPerson: true },
    { text: row.time_note }, { text: row.strategy_note },
  ].filter(n => n.text && String(n.text).trim());
}

/** A type written as a label (tracker spreadsheet "MISS CATEGORY"). */
export function categoryFromLabel(label) {
  const t = String(label || '').toLowerCase().replace(/[^a-z]+/g, ' ').trim();
  if (!t) return null;
  const id = canonCategory(t.replace(/ /g, '_'));
  if (id) return id;
  const exact = { content: 'content_gap', logic: 'logic_reasoning', reasoning: 'logic_reasoning', equation: 'equation_math', math: 'equation_math', time: 'timing',
    careless: 'carelessness', 'silly error': 'carelessness', 'careless silly error': 'carelessness', misread: 'question_comprehension', guess: 'content_gap',
    'passage comp': 'passage_comprehension', passage: 'passage_comprehension', comprehension: 'passage_comprehension',
    'q comp': 'question_comprehension', 'question comp': 'question_comprehension', silly: 'carelessness' }[t];
  return exact || classifyNote(t);
}

// ---------- stored misses ----------
/** With nothing readable in the note, this long on one question is itself the reason. */
export const SLOW_SECONDS = 150;

/** Sets one miss's type from the student's words (or, failing that, from the recorded time). A type the student picked (category_source other than 'auto' with a row) is never touched.
 *  Keeps updated_at, so this derived value never wins a sync merge over an edit made on another device. Returns true when it changed. */
export function autoClassify(db, missedId) {
  const m = db.prepare(`SELECT m.id, m.category_source, m.why_wrong, m.time_note, m.strategy_note, m.updated_at, a.reasoning, a.seconds, a.correct
    FROM missed_review m JOIN question_attempt a ON a.id=m.attempt_id WHERE m.id=?`).get(missedId);
  if (!m || m.correct || m.category_source === 'user') return false;
  const have = db.prepare('SELECT category FROM error_classification WHERE missed_id=?').all(m.id).map(x => x.category);
  if (have.length && m.category_source !== 'auto') return false; // saved before sources were recorded: the student's pick
  const cat = classifyNote(studentNotes(m)) || (m.seconds >= SLOW_SECONDS ? 'timing' : null);
  if (cat ? have.length === 1 && have[0] === cat : !have.length) return false;
  db.prepare('DELETE FROM error_classification WHERE missed_id=?').run(m.id);
  if (cat) db.prepare('INSERT INTO error_classification VALUES (?,?)').run(m.id, cat);
  const put = db.prepare('UPDATE missed_review SET category_source=?, updated_at=? WHERE id=?');
  put.run(cat ? 'auto' : null, m.updated_at, m.id);
  put.run(cat ? 'auto' : null, m.updated_at, m.id); // the first write may have re-stamped it; this one restores the old time
  return true;
}
/** Backfill and keep-current for every miss with words or a time on it. Safe to run any number of times. */
export function reclassifyMisses(db) {
  const ids = db.prepare(`SELECT m.id FROM missed_review m JOIN question_attempt a ON a.id=m.attempt_id
    WHERE a.correct=0 AND coalesce(m.category_source,'')!='user'`).all();
  return tx(db, () => ids.reduce((n, { id }) => n + (autoClassify(db, id) ? 1 : 0), 0));
}
