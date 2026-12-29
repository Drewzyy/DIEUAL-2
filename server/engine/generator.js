// Original question generation with independent blind verification.
// A question is stored as 'verified' only if a separate model call, without the key,
// picks the same answer and reports no ambiguity or scientific error.
import { callJson, MODELS } from './tutor.js';
import { tx } from '../db.js';

const GEN_SYSTEM = `You write ORIGINAL MCAT-style practice questions. Never copy or lightly rewrite proprietary questions
(AAMC, UWorld, Blueprint, Kaplan, Jack Westin, etc). Invent the scenario. Exactly one defensible best answer.
Distractors must each reflect a specific, named misconception. Return only JSON.`;
const VERIFY_SYSTEM = `You are an independent MCAT content expert checking a practice question you did not write.
Solve it yourself from scratch. Then judge: is exactly one answer defensible? Any scientific error? Any ambiguity? Return only JSON.`;

export async function generateQuestion(db, { concept_id, mode = 'discrete', difficulty = 3, focus = '' }, deps = {}) {
  const c = db.prepare('SELECT c.*, t.name topic_name, t.section FROM concept c JOIN topic t ON t.id=c.topic_id WHERE c.id=?').get(concept_id);
  if (!c) throw Object.assign(new Error('unknown concept'), { status: 400 });
  if (!['discrete', 'passage', 'experimental', 'calculation', 'data'].includes(mode)) throw Object.assign(new Error('bad mode'), { status: 400 });
  const gen = await callJson({ ...deps, model: MODELS.standard, system: GEN_SYSTEM, prompt:
    `Concept: ${c.name} (AAMC ${c.topic_id}: ${c.topic_name}; section ${c.section}). Mode: ${mode}. Difficulty ${difficulty}/5.
${focus ? `Target this misconception/skill: ${focus}\n` : ''}Return {"passage": string|null, "stem": string, "choices": {"A":..,"B":..,"C":..,"D":..},
"answer": "A"|"B"|"C"|"D", "explanation": string, "distractor_notes": {"A":..,...}}` });
  validateShape(gen);
  const ver = await callJson({ ...deps, model: MODELS.deep, system: VERIFY_SYSTEM, prompt:
    `${gen.passage ? `Passage:\n${gen.passage}\n\n` : ''}Question: ${gen.stem}\n${Object.entries(gen.choices).map(([k, v]) => `${k}. ${v}`).join('\n')}
Return {"answer": "A"|"B"|"C"|"D", "single_best_answer": boolean, "scientific_errors": [string], "ambiguities": [string], "reasoning": string}` });
  const ok = ver.answer === gen.answer && ver.single_best_answer === true && !(ver.scientific_errors?.length) && !(ver.ambiguities?.length);
  const notes = JSON.stringify({ verifier_answer: ver.answer, errors: ver.scientific_errors || [], ambiguities: ver.ambiguities || [], reasoning: ver.reasoning });
  return tx(db, () => {
    const id = Number(db.prepare('INSERT INTO generated_question(concept_id,mode,difficulty,passage,stem,choices,status,verifier_notes) VALUES (?,?,?,?,?,?,?,?)')
      .run(concept_id, mode, difficulty, gen.passage || null, gen.stem, JSON.stringify(gen.choices), ok ? 'verified' : 'rejected', notes).lastInsertRowid);
    db.prepare('INSERT INTO generated_answer_key(question_id,answer,explanation,distractor_notes) VALUES (?,?,?,?)').run(id, gen.answer, gen.explanation, JSON.stringify(gen.distractor_notes || {}));
    return { id, status: ok ? 'verified' : 'rejected', verifier: JSON.parse(notes) };
  });
}

function validateShape(g) {
  const keys = ['A', 'B', 'C', 'D'];
  if (!g || typeof g.stem !== 'string' || !g.choices || !keys.every(k => typeof g.choices[k] === 'string') || !keys.includes(g.answer) || !g.explanation)
    throw new Error('generator returned malformed question');
}

/** Student-facing view never includes the key. */
export function listGenerated(db, { concept_id, status = 'verified' } = {}) {
  return db.prepare(`SELECT g.id, g.concept_id, c.name concept_name, g.mode, g.difficulty, g.passage, g.stem, g.choices, g.created_at,
    (SELECT count(*) FROM question_record q JOIN question_attempt a ON a.question_id=q.id WHERE q.source='generated' AND q.external_id=g.uid) attempts
    FROM generated_question g JOIN concept c ON c.id=g.concept_id WHERE g.status=? ${concept_id ? 'AND g.concept_id=?' : ''} ORDER BY g.id DESC`)
    .all(...[status, concept_id].filter(Boolean)).map(r => ({ ...r, choices: JSON.parse(r.choices) }));
}
export function revealKey(db, id) {
  return db.prepare('SELECT answer, explanation, distractor_notes FROM generated_answer_key WHERE question_id=?').get(id);
}

/** One atomic Anki card for a question the student just answered. AI when allowed and configured, else a plain card. */
export async function suggestCard({ stem, choices = {}, correct, explanation, concept }, { allowAI = false, ...deps } = {}) {
  const right = correct && choices[correct] ? choices[correct] : null;
  const firstSentence = s => (String(s || '').replace(/^correct answer[:\s]*\(?[A-E]\)?\.?\s*/i, '').match(/[^.!?]+[.!?]/) || [''])[0].trim();
  const plain = () => {
    if (!stem) return null;
    const front = stem.length > 260 ? stem.slice(0, 257).replace(/\s+\S*$/, '') + '…' : stem;
    const back = [right && `${correct}. ${right}`, firstSentence(explanation)].filter(Boolean).join(' · ').slice(0, 500);
    return back ? { front, back, source: 'page' } : null;
  };
  if (!allowAI || !deps.runClaude) return plain();
  try {
    const r = await callJson({ ...deps, model: MODELS.fast,
      system: 'You write ONE atomic Anki card (minimum information principle) that tests the single idea a student needed for this question. Never copy the question; test the underlying fact or relationship. Be scientifically exact. Return only JSON.',
      prompt: `${concept ? `Concept: ${concept}\n` : ''}Question: ${stem}\n${Object.entries(choices).map(([k, v]) => `${k}. ${v}`).join('\n')}\n${correct ? `Correct: ${correct}\n` : ''}${explanation ? `Explanation: ${String(explanation).slice(0, 1500)}\n` : ''}Return {"front": string (<=200 chars, a question), "back": string (<=150 chars)}` });
    if (r?.front && r?.back) return { front: String(r.front).slice(0, 400), back: String(r.back).slice(0, 600), source: 'ai' };
  } catch {}
  return plain();
}
