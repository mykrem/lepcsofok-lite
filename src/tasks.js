// Feladatgenerálás és értékelés AI-jal. Semmi nem kerül tárolásra:
// a feladatok minden kérésnél frissen készülnek, és csak a böngésző memóriájában élnek.
import crypto from 'node:crypto';
import { generateJson } from './gemini.js';
import { cefr, planBatch, weakTopics, recentTopics, overall } from './level.js';

const THEMES = [
  'travel & airports', 'food & cooking', 'work & office life', 'health & fitness', 'technology & gadgets',
  'shopping & money', 'nature & environment', 'movies & music', 'sports', 'family & relationships',
  'city life & transport', 'science & curiosities', 'history', 'hobbies & free time', 'job interviews',
  'customer service & complaints', 'weather & seasons', 'social media', 'education & learning', 'home & renting',
  'emotions & personality', 'news & current topics', 'small talk', 'restaurants & cafés', 'doctor & pharmacy',
];

export function themeOfDay(userId) {
  const h = crypto.createHash('sha256').update(new Date().toISOString().slice(0, 10) + userId).digest();
  return THEMES[h[0] % THEMES.length];
}

const level = (d) => `${cefr(d)} (${d}/600)`;

const SYSTEM = `You are an expert English teacher creating exercises for a Hungarian native speaker.
Difficulty scale: 0-600 where 0-99=A1, 100-199=A2, 200-299=B1, 300-399=B2, 400-499=C1, 500-600=C2.
Match each task's difficulty precisely to its requested value. Instructions and explanations for the learner are in Hungarian; the English content is natural and correct. Never repeat the same sentence twice. Output only valid JSON.`;

const TYPE_SPECS = {
  mcq: `"mcq": {"type":"mcq","skill":..,"topic":"short English grammar/vocab topic label","instruction_hu":"...","passage":"optional short English text or empty string","question":"English sentence/question (use ___ for a gap if useful)","options":["4 options"],"answer_index":0-3,"explanation_hu":"why the answer is right"}`,
  gap: `"gap": {"type":"gap","skill":..,"topic":"...","instruction_hu":"...","sentence":"English sentence with exactly one ___ gap","hint":"base word or Hungarian hint in brackets, may be empty","answer":"the expected word(s)","alternatives":["other fully correct fillers"],"explanation_hu":"..."}`,
  translate: `"translate": {"type":"translate","skill":"writing","topic":"...","instruction_hu":"...","source_hu":"1-2 Hungarian sentences to translate into English","reference_en":"a good English translation"}`,
  listening: `"listening": {"type":"listening","skill":"listening","topic":"...","instruction_hu":"...","script":"English text to be read aloud by TTS (monologue, or dialogue: each line on its own line separated by \n, prefixed 'A:' or 'B:'), 2-8 sentences depending on level","speakers":[] or ["A","B"],"question":"English comprehension question","options":["4 options"],"answer_index":0-3,"explanation_hu":"..."}`,
  conversation: `"conversation": {"type":"conversation","skill":"speaking","topic":"short English label of the main language point to elicit","instruction_hu":"1-2 Hungarian sentences: the situation and who the learner is","goal_hu":"what the learner must achieve in the conversation, 1 Hungarian sentence","scenario_en":"instructions for an AI voice tutor doing a 2-3 minute role-play: who the tutor plays, the situation, what the learner must achieve, and 1-2 language points (preferably the learner's weak points) the tutor should create chances to use; end the role-play naturally when the goal is reached"}`,
  speaking: `"speaking": {"type":"speaking","skill":"speaking","topic":"...","instruction_hu":"what to say, in Hungarian","prompt_en":"the English question / situation / sentence to read or answer","mode":"read_aloud" or "answer","sample_answer":"a model answer in English"}`,
};

export async function generateBatch(user, key, model, size = 8, { conversation = false } = {}) {
  const plan = planBatch(user, size, { conversation });
  const weak = weakTopics(user, 6);
  const recent = recentTopics(user, 30);
  const theme = themeOfDay(user.id);
  const r = user.ratings;

  const prompt = `Create ${plan.length} English exercises for today (${new Date().toISOString().slice(0, 10)}).
Theme of the day: "${theme}" (use it for most tasks, but grammar points come first).
Learner's estimated levels: overall ${level(overall(user))}; ${Object.entries(r).map(([s, v]) => `${s} ${level(Math.round(v.r))}`).join(', ')}.
${weak.length ? `Weak points from recent mistakes (focus about half of the tasks on these, phrased differently than before): ${weak.map((w) => `${w.topic} (${w.wrong}/${w.total} wrong)`).join('; ')}.` : 'No mistake history yet: probe a varied range of typical topics for this level.'}
${recent.length ? `Recently practised topics (avoid repeating exactly): ${recent.join(', ')}.` : ''}

Produce exactly these tasks, in this order:
${plan.map((p, i) => `${i + 1}. type=${p.type}, skill=${p.skill}, difficulty=${p.difficulty} (${cefr(p.difficulty)})`).join('\n')}

Task object formats:
${[...new Set(plan.map((p) => p.type))].map((t) => TYPE_SPECS[t]).join('\n')}

Return: {"theme":"${theme}","tasks":[...]} with exactly ${plan.length} tasks.`;

  const out = await generateJson(key, model, [{ text: prompt }], { system: SYSTEM, temperature: 1 });
  const raw = Array.isArray(out?.tasks) ? out.tasks : [];
  const tasks = [];
  plan.forEach((p, i) => {
    const t = raw[i];
    if (!t || typeof t !== 'object') return;
    const task = { ...t, type: p.type, skill: p.skill, difficulty: p.difficulty, id: crypto.randomUUID() };
    if (valid(task)) tasks.push(task);
  });
  if (!tasks.length) throw new Error('Nem sikerült érvényes feladatokat generálni, próbáld újra.');
  return { theme: out.theme || theme, tasks };
}

function valid(t) {
  const opts = (o) => Array.isArray(o) && o.length >= 2 && Number.isInteger(t.answer_index) && t.answer_index >= 0 && t.answer_index < o.length;
  switch (t.type) {
    case 'mcq': return !!t.question && opts(t.options);
    case 'gap': return typeof t.sentence === 'string' && t.sentence.includes('___') && !!t.answer;
    case 'translate': return !!t.source_hu;
    case 'listening': return !!t.script && !!t.question && opts(t.options);
    case 'speaking': return !!t.prompt_en;
    case 'conversation': return typeof t.scenario_en === 'string' && t.scenario_en.length > 20;
    default: return false;
  }
}

const GRADE_FORMAT = `Return JSON: {"score": number 0..1 (1 = fully correct and natural, 0.7 = understandable with minor errors, 0.4 = major errors, 0 = wrong/empty),
"feedback_hu": "short, encouraging Hungarian feedback explaining the main errors",
"corrected_en": "the learner's answer corrected (or a model answer)",
"mistakes": [{"topic": "short English grammar/vocab topic label, e.g. 'present perfect vs past simple'", "note_hu": "short Hungarian note"}]}`;

export async function gradeTranslation(key, model, task, answer) {
  const prompt = `Grade a Hungarian learner's English translation. Task level: ${level(task.difficulty)}.
Hungarian source: "${task.source_hu}"
Reference translation: "${task.reference_en || ''}"
Learner's translation: "${String(answer).slice(0, 1500)}"
Accept any correct, natural translation — not only the reference. Be strict about grammar, lenient about style.
${GRADE_FORMAT}`;
  return normGrade(await generateJson(key, model, [{ text: prompt }], { temperature: 0.2 }));
}

export async function gradeGapFree(key, model, task, answer) {
  // Ha a beírt válasz nem egyezik a várt megoldással, az AI dönti el, elfogadható-e.
  const prompt = `A learner filled a gap. Sentence: "${task.sentence}". Expected: "${task.answer}". Learner wrote: "${String(answer).slice(0, 200)}".
Is the learner's answer also grammatically and semantically correct in this sentence? ${GRADE_FORMAT}`;
  return normGrade(await generateJson(key, model, [{ text: prompt }], { temperature: 0.1 }));
}

export async function gradeSpeaking(key, model, task, wavBase64) {
  const prompt = `You are assessing a Hungarian learner's spoken English (audio attached). Task level: ${level(task.difficulty)}.
Task (${task.mode === 'read_aloud' ? 'read this text aloud' : 'answer this prompt'}): "${task.prompt_en}"
Instruction given to learner (Hungarian): "${task.instruction_hu || ''}"
Assess: task completion, grammar, vocabulary, and pronunciation/intelligibility. If the audio is silent or not English, score 0.
Return JSON: {"transcript": "what the learner said", "score": number 0..1, "pronunciation": number 0..1,
"feedback_hu": "short Hungarian feedback incl. specific pronunciation tips (which words/sounds)",
"corrected_en": "a corrected / improved version of what they said",
"mistakes": [{"topic": "short English label (grammar topic or 'pronunciation: th sound' etc.)", "note_hu": "..."}]}`;
  const parts = [{ inlineData: { mimeType: 'audio/wav', data: wavBase64 } }, { text: prompt }];
  const g = await generateJson(key, model, parts, { temperature: 0.2 });
  return { ...normGrade(g), transcript: String(g.transcript || ''), pronunciation: num01(g.pronunciation) };
}

const num01 = (v) => Math.max(0, Math.min(1, Number(v) || 0));
function normGrade(g) {
  return {
    score: num01(g?.score),
    feedback_hu: String(g?.feedback_hu || ''),
    corrected_en: String(g?.corrected_en || ''),
    mistakes: Array.isArray(g?.mistakes) ? g.mistakes.slice(0, 5).map((m) => ({ topic: String(m.topic || ''), note_hu: String(m.note_hu || '') })) : [],
  };
}
