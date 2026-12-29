// AI tutor: retrieval from the vault index + learner context, model routing, streaming.
import { searchVault, readNote } from './vault.js';
import { conceptMastery, errorPatterns, getProfile, today } from './services.js';
import { tx } from '../db.js';
import { resourceLine } from './arsenal.js';
import { TOOLS, TOOL_PROMPT, catalogText, parseAction, vet, runRead, propose, clip } from './tutor-tools.js';
import { MODELS, runClaude as defaultRunClaude, normalizeImages } from './claude.js';
import { resolveConcept, pickMethod, recordMethodUse, METHOD_PROMPT } from './methods.js';
import { isApp, styleOf, isPlanIntent, appSystem, planRules, planContext, standingFacts, looksLikeRefusal, REFUSAL_NUDGE } from './tutor-app.js';

export { MODELS };

/** Cheap heuristic routing. Escalates on multi-step reasoning, passages, calculations, or explicit request. */
export function routeModel(question, context = {}) {
  const q = question.toLowerCase();
  if (context.depth === 'deep') return 'deep';
  let score = 0;
  if (q.length > 400) score += 2;
  if (/passage|experiment|figure|graph|table|data|derive|calculate|compute|why (isn'?t|not)|compare|mechanism|prove/.test(q)) score += 1;
  if (/\d+(\.\d+)?\s*(m|s|kg|mol|j|v|ohm|ω|hz|nm|atm|k)\b/.test(q)) score += 1;
  if (context.question || context.passage) score += 1;
  return score >= 3 ? 'deep' : score >= 1 ? 'standard' : 'fast';
}

const SYSTEM = `You are the MCAT Ascend tutor. Scientific accuracy comes first: if unsure, say so plainly.
Teach in layers only as deep as needed: (1) ELI5, (2) what is actually happening, (3) MCAT-level mechanism/equations/exceptions,
(4) how it shows up in passages, (5) how to recognize and solve it, (6) common traps, (7) a memorable, accurate mnemonic or retrieval prompt.
When the student asks about a specific question, name what it is testing and why each distractor is tempting.
Use Socratic mode when asked: ask one question at a time and wait.
Cite vault notes you rely on as [[Note Title]]. Never claim AAMC or a provider wrote anything you generated.
Do not reproduce copyrighted question-bank text. Be direct, no filler.`;

// ---- Teaching behavior (vault/Research "Learning Science" rules 1, 4, 5, 10) ----
// "teach me" / "why was I wrong" requests run a Socratic ladder instead of an explanation dump: the student attempts first, at most
// 2 hints, and the last turn always gives the answer + the reason + exactly one retrieval question. The stage is computed here from the
// conversation (never trusted from the client) and handed to the model as a short, constant protocol.
export const TEACH_RE = /\b(teach me|why (was|am|were) i wrong|why did i (get|miss|choose|pick|answer)|where did i go wrong|help me understand why i)\b/i;
const GIVE_UP_RE = /\b(just tell me|show me the answer|tell me the answer|i give up|give me the answer|reveal the answer|skip the hints?)\b/i;
// The app explains "teach me X" straight away; only why-was-I-wrong requests keep the ladder there.
const WHY_RE = /\b(why (was|am|were) i wrong|why i (was wrong|got (it|this) wrong|missed)|why did i (get|miss|choose|pick|answer)|where did i go wrong|help me understand why i)\b/i;
export const MAX_HINTS = 2;
export function teachingPlan(question, history = [], ctx = {}) {
  const q = String(question || '');
  const app = isApp(ctx), opens = app ? WHY_RE : TEACH_RE;
  if (app && (styleOf(ctx) || isPlanIntent(q, history))) return null;
  const starts = opens.test(q);
  if (app && !starts && TEACH_RE.test(q)) return null;
  let ladder = [];
  if (!starts) {
    const h = history.filter(m => m && typeof m.content === 'string');
    let at = -1; h.forEach((m, i) => { if (m.role !== 'assistant' && opens.test(m.content)) at = i; });
    if (at < 0) return null; // not a teaching conversation
    ladder = h.slice(at);
    // In the app a later "teach me" or plan request ends the ladder.
    if (app && ladder.slice(1).some(m => m.role !== 'assistant' && ((TEACH_RE.test(m.content) && !opens.test(m.content)) || isPlanIntent(m.content)))) return null;
  }
  const tutorTurns = ladder.filter(m => m.role === 'assistant').length;
  const giveUp = GIVE_UP_RE.test(q);
  // the ladder ends once the final turn has been given (after the last hint, or after "just tell me"); later messages are ordinary conversation
  if (!starts && !giveUp && (tutorTurns > MAX_HINTS + 1 || ladder.some(m => m.role !== 'assistant' && GIVE_UP_RE.test(m.content)))) return null;
  const stage = giveUp || tutorTurns > MAX_HINTS ? 'final' : tutorTurns === 0 ? 'ask' : tutorTurns === 1 ? 'hint1' : 'hint2';
  const needConfidence = stage === 'ask' && ['practice', 'exam'].includes(ctx.mode) && ctx.confidence == null;
  return { stage, tutorTurns, hintsGiven: Math.min(tutorTurns, MAX_HINTS), needConfidence };
}
const STAGE_TEXT = {
  ask: 'STAGE ask: Do NOT explain and do NOT reveal or hint at the answer. Ask the student to attempt it first, in their own words (one question, 3 sentences at most). If their message already contains their reasoning, do not ask for it again: name what they should re-check, without the answer, and ask them to try again.',
  hint1: 'STAGE hint 1 of 2: Judge their attempt. If it is fully correct, give the FINAL turn instead. Otherwise give ONE small nudge toward the principle (not the answer) and ask them to try again. 3 sentences at most.',
  hint2: 'STAGE hint 2 of 2 (the last hint): Judge their attempt. If it is fully correct, give the FINAL turn instead. Otherwise give ONE more specific hint, still not the answer, and ask for one last try. 3 sentences at most.',
  final: 'STAGE final (no more hints, whatever they said): (1) state the answer, (2) give the reason in 2-4 sentences, including why the tempting wrong choice fails and what the student got right, (3) end with exactly ONE retrieval question for the student to answer later, without its answer. Ask nothing else.',
};
export function teachingPrompt(plan) {
  return `TEACHING PROTOCOL (Socratic). ${STAGE_TEXT[plan.stage]}${plan.needConfidence ? ' Also ask how confident they are, 1 (guess) to 4 (certain), before anything is revealed.' : ''} Follow only this stage this turn.`;
}

export function buildContext(db, vaultDir, question, ctx = {}, { maxNotes = 4, noteChars = 3500, planIntent = false } = {}) {
  const hits = searchVault(db, [question, ctx.concept_name, ctx.topic].filter(Boolean).join(' '), maxNotes);
  const notes = hits.map(h => {
    let body = ''; try { body = readNote(vaultDir, h.path).replace(/^---[\s\S]*?---/, '').slice(0, noteChars); } catch {}
    return { ...h, body };
  });
  const p = getProfile(db);
  const weak = conceptMastery(db).filter(m => m.n >= 2).sort((a, b) => a.accuracy_smoothed - b.accuracy_smoothed).slice(0, 5)
    .map(m => `${m.name}: ${m.k}/${m.n}`);
  const pats = errorPatterns(db).byCategory.slice(0, 4).map(x => `${x.category} (${x.n})`);
  const examNote = !p.exam_date ? '' : p.exam_date < today() ? ' (already passed)' : p.exam_date === today() ? ' (today)' : '';
  const learner = [`Exam date: ${p.exam_date || 'unset'}${examNote}; target ${p.target_score || 'unset'}`,
    weak.length ? `Weakest concepts by record: ${weak.join('; ')}` : 'Not enough attempt data for weaknesses yet',
    pats.length ? `Frequent error types: ${pats.join(', ')}` : '',
    (r => r ? `Your resources (recommend practice from these first): ${r}` : '')(resourceLine(db)),
    isApp(ctx) ? standingFacts(db, { withPlan: !planIntent }) : ''].filter(Boolean).join('\n');
  const screen = ctx.screen ? `Student is on screen: ${ctx.screen}${ctx.detail ? ` (${ctx.detail})` : ''}` : '';
  const contextText = [
    `<learner>\n${learner}\n</learner>`, planIntent && planContext(db), screen && `<screen>${screen}</screen>`,
    ctx.question && `<student_question_context>${String(ctx.question).slice(0, 12000)}</student_question_context>`,
    notes.length ? `<vault_notes>\n${notes.map(n => `## [[${n.title}]] (${n.verification})\n${n.body}`).join('\n\n')}\n</vault_notes>` : '<vault_notes>none matched</vault_notes>',
  ].filter(Boolean).join('\n\n');
  return { contextText, citations: notes.map(n => ({ path: n.path, title: n.title, verification: n.verification })) };
}

const OFFLINE_CODES = new Set(['not_installed', 'not_signed_in']);
const offlineReason = e => e.code === 'not_installed'
  ? 'Claude Code is not installed, so I can\'t generate an explanation.'
  : 'Claude Code is not signed in, so I can\'t generate an explanation.';

/** Streams text chunks via onText. Returns {text, model, usage, firstTokenMs}. Runs through the local Claude Code CLI (no API key). */
// Never persist question stems or passages (copyrighted qbank text); keep only metadata.
// Figure images are never stored either: they live only in memory for the one model call.
const storedCtx = ({ question, passage, figures, highlights, explanation, choices, images, ...rest }) => rest;

export const MAX_TOOL_STEPS = 4;
const PLAN_READS = new Set(['plan_range', 'plan_today', 'today_session', 'anki_chapters']);
export async function askTutor({ db, vaultDir, question, ctx = {}, history = [], onText, onAction, runClaude = defaultRunClaude, signal, toolEnv = null, images = [] }) {
  images = normalizeImages(images);
  const plan = teachingPlan(question, history, ctx);
  // Teaching turns stay small: at most one short note, and never the 'deep' tier unless the student asked for depth.
  // App plan requests (move/add/delete items...) need the dated schedule with ids and the stronger model.
  const app = isApp(ctx), style = app ? styleOf(ctx) : null, planIntent = app && !style && isPlanIntent(question, history);
  const routed = routeModel(question, ctx), tier = planIntent ? 'deep' : plan && routed === 'deep' && ctx.depth !== 'deep' ? 'standard' : routed, model = MODELS[tier];
  const limits = plan && plan.stage !== 'final' ? { maxNotes: 1, noteChars: 1500 } : app ? { maxNotes: 2, noteChars: 1500 } : plan ? { maxNotes: 2, noteChars: 2000 } : {};
  const { contextText, citations } = buildContext(db, vaultDir, question, ctx, { ...limits, planIntent });
  // Learning-method experiment: the final teaching turn on a known concept uses one method, chosen in rotation and recorded after a real answer.
  const methodConcept = plan?.stage === 'final' ? resolveConcept(db, ctx) : null, method = methodConcept ? pickMethod(db, methodConcept) : null;
  const teaching = plan ? `${teachingPrompt(plan)}${method ? `\nMETHOD for the explanation in this turn: ${METHOD_PROMPT[method]}` : ''}` : null;
  const baseSystem = app ? appSystem({ planIntent, teaching, style: style || (ctx.depth === 'deep' ? 'deeper' : null) }) : teaching ? `${SYSTEM}\n\n${teaching}` : SYSTEM;
  const toolSystem = toolEnv ? `${baseSystem}\n\n${TOOL_PROMPT}${catalogText()}${plan ? '\nThis is a teaching turn: read tools only.' : ''}` : baseSystem;
  const system = planIntent ? `${toolSystem}\n\n${planRules()}` : toolSystem; // after the tool list, so it wins over "read plan_range first"
  const conversation = ctx.conversation || 'default';
  const past = history.slice(-10).map(m => `<${m.role === 'assistant' ? 'tutor' : 'student'}>${String(m.content).slice(0, 6000)}</${m.role === 'assistant' ? 'tutor' : 'student'}>`).join('\n');
  const promptFor = (n, note = '') => `${contextText}\n\n${n ? `<attachments>${n} figure image${n > 1 ? 's are' : ' is'} attached to this message. They are the figures from the student's page: look at them and use them.</attachments>\n\n` : ''}${note}${past ? `<conversation_so_far>\n${past}\n</conversation_so_far>\n\n` : ''}<question>${question}</question>`;
  let prompt = promptFor(images.length);
  let r, figures = { attached: images.length, sent: images.length > 0, error: null };
  try {
    try { r = await runClaude({ model, system, prompt, onText, signal, ...(images.length ? { images } : {}) }); }
    catch (e) {
      // The image call failed for a reason that is not "Claude is unavailable": retry once with text only, and say so (never silent).
      if (!images.length || OFFLINE_CODES.has(e.code) || ['aborted', 'timeout'].includes(e.code)) throw e;
      figures = { attached: images.length, sent: false, error: e.message };
      prompt = promptFor(0, '<attachments>A figure image from the page could not be attached; do not claim to see it. Work from the text and say what you cannot verify.</attachments>\n\n');
      images = [];
      r = await runClaude({ model, system, prompt, onText, signal });
    }
  } catch (e) {
    if (!OFFLINE_CODES.has(e.code)) throw e;
    const text = citations.length
      ? `${offlineReason(e)} Relevant notes from your vault:\n\n${citations.map(c => `- [[${c.title}]] (${c.verification})`).join('\n')}\n\nSet up Claude in Settings → AI (Claude login) to enable the tutor.`
      : `${offlineReason(e)} No vault notes matched either. Set up Claude in Settings → AI (Claude login).`;
    onText?.(text);
    return { text, model: null, tier, citations, offline: true, figures: { attached: figures.attached, sent: false, error: null } };
  }
  let { text, usage = {}, firstTokenMs = null } = r; const usedModel = r.model || model;
  const actions = [];
  if (toolEnv) {
    // Tool loop: reads feed back to the model, writes become proposals the student confirms. Page text never gets stored.
    let turnText = text, transcript = prompt, out = [], retried = false, nudged = false;
    const followUp = async (note) => {
      transcript += note;
      onText?.('\n\n');
      const r2 = await runClaude({ model: planIntent ? MODELS.deep : MODELS.fast, system, prompt: transcript, onText, signal, ...(images.length ? { images } : {}) });
      turnText = r2.text;
      usage = { input_tokens: (usage.input_tokens || 0) + (r2.usage?.input_tokens || 0), output_tokens: (usage.output_tokens || 0) + (r2.usage?.output_tokens || 0) };
    };
    for (let step = 0; ; step++) {
      const { text: clean, call, error } = parseAction(turnText);
      out.push(clean);
      // A broken or invalid request goes back to the model once, so a fixable slip does not read as a refusal.
      const failed = async (name, why, shown) => {
        if (retried || step >= MAX_TOOL_STEPS - 1) { out.push(shown); onText?.(`\n\n${shown}`); return false; }
        retried = true;
        await followUp(`\n\n<tutor>${clean}</tutor>\n<tool_result tool="${name}">error: ${why}. Nothing changed. Send a corrected action block.</tool_result>`);
        return true;
      };
      if (!call) {
        if (error) { if (await failed('action', error, `(Tool request skipped: ${error}.)`)) continue; break; }
        // A schedule request answered with a refusal: ask once more, and drop the refusal from the reply.
        if (planIntent && !nudged && step < MAX_TOOL_STEPS - 1 && looksLikeRefusal(clean)) {
          nudged = true; out.pop();
          await followUp(`\n\n<tutor>${clean}</tutor>\n<tutor_note>${REFUSAL_NUDGE}</tutor_note>`);
          continue;
        }
        break;
      }
      let v, preview = null;
      try {
        v = vet(call, { teaching: !!plan, db: toolEnv.db });
        if (v.kind === 'write' && TOOLS[v.tool].preview) preview = TOOLS[v.tool].preview(toolEnv, v.args);
      } catch (e) { if (await failed(call.tool, e.message, `(Can't do that: ${e.message}.)`)) continue; break; }
      if (v.kind !== 'read') {
        const t = TOOLS[v.tool];
        const a = { id: v.kind === 'client' ? null : propose(v.tool, v.args), tool: v.tool, args: v.args, kind: v.kind, label: t.title || t.desc.split('. args')[0], ...(preview ? { preview } : {}) };
        actions.push(a); onAction?.(a); break;
      }
      if (step >= MAX_TOOL_STEPS - 1) { out.push('(Stopped after several lookups.)'); break; }
      // The app must see every plan item id: a cut-off list makes edits miss.
      const max = app && PLAN_READS.has(v.tool) ? 40000 : TOOLS[v.tool].clip;
      let res; try { res = clip(await runRead(toolEnv, v.tool, v.args), max); } catch (e) { res = `error: ${e.message}`; }
      await followUp(`\n\n<tutor>${clean}</tutor>\n<tool_result tool="${v.tool}">${res}</tool_result>\nContinue your answer to the student.`);
    }
    text = out.filter(Boolean).join('\n\n');
  }
  // no_store: the extension's page analysis must not persist question text.
  if (!ctx.no_store) tx(db, () => {
    const ins = db.prepare('INSERT INTO tutor_message(conversation,role,content,model,context,citations,input_tokens,output_tokens,latency_first_ms) VALUES (?,?,?,?,?,?,?,?,?)');
    ins.run(conversation, 'user', String(question ?? '').length > 500 ? String(question).slice(0, 500) + ' [long paste not stored]' : question, null, JSON.stringify(storedCtx(plan ? { ...ctx, teaching_stage: plan.stage } : ctx)), null, null, null, null);
    ins.run(conversation, 'assistant', text, usedModel, null, JSON.stringify(citations), usage.input_tokens ?? null, usage.output_tokens ?? null, firstTokenMs);
    if (method && text.trim()) recordMethodUse(db, methodConcept, method, conversation);
  });
  return { text, model: usedModel, tier, citations, usage, firstTokenMs, figures, teaching: plan ? { stage: plan.stage, hints_given: plan.hintsGiven } : null, method: method && text.trim() ? method : null, actions };
}

/** Non-streaming JSON call used by the question generator/verifier and card suggestion. */
export async function callJson({ model, system, prompt, runClaude = defaultRunClaude, signal }) {
  const { text: t } = await runClaude({ model, system, prompt, signal });
  const m = /\{[\s\S]*\}/.exec(t);
  if (!m) throw new Error('model did not return JSON');
  return JSON.parse(m[0]);
}
