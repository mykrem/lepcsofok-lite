// Groq (OpenAI-kompatibilis API): ingyenes, gyors szöveges modell — tartalék vagy elsődleges
// a feladatgeneráláshoz és az írásos értékeléshez. Hangot nem kezel (az a Geminin marad).
const BASE = 'https://api.groq.com/openai/v1';

export class GroqError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

// előnyben részesített modellek (elöl a legjobb); ami nincs a listán, a végére kerül
const PREFERRED = ['openai/gpt-oss-120b', 'moonshotai/kimi-k2-instruct-0905', 'moonshotai/kimi-k2-instruct', 'llama-3.3-70b-versatile', 'qwen/qwen3-32b', 'openai/gpt-oss-20b', 'llama-3.1-8b-instant'];
const NOT_CHAT = /whisper|tts|guard|playai|orpheus|distil|compound|prompt-guard|safeguard/i;

async function req(key, path, { method = 'GET', body, timeoutMs = 90000 } = {}) {
  let res;
  try {
    res = await fetch(`${BASE}${path}`, {
      method,
      headers: { authorization: `Bearer ${key}`, ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    if (e.name === 'TimeoutError' || e.name === 'AbortError') throw new GroqError('A Groq nem válaszolt időben.', 504);
    throw new GroqError(`A Groq nem érhető el: ${e.cause?.code || e.message}`, 502);
  }
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new GroqError(json?.error?.message || `HTTP ${res.status}`, res.status);
  return json;
}

/** Elérhető csevegő-modellek, rangsorolva. */
export async function listModels(key) {
  const j = await req(key, '/models', { timeoutMs: 20000 });
  const ids = (j.data || []).filter((m) => m.active !== false && !NOT_CHAT.test(m.id)).map((m) => m.id);
  const rank = (id) => { const i = PREFERRED.indexOf(id); return i < 0 ? 99 : i; };
  return ids.sort((a, b) => rank(a) - rank(b) || a.localeCompare(b)).map((id) => ({ id, name: id }));
}

/** JSON-választ kér. A Groq JSON módja megköveteli, hogy az üzenetben szerepeljen a "JSON" szó. */
export async function generateJson(key, model, text, { system, temperature = 0.9 } = {}) {
  const messages = [];
  if (system) messages.push({ role: 'system', content: system });
  messages.push({ role: 'user', content: `${text}\n\nRespond with a single valid JSON object only.` });
  const body = { model, messages, temperature, response_format: { type: 'json_object' }, max_completion_tokens: 8192 };
  if (/gpt-oss/.test(model)) body.reasoning_effort = 'low';
  const j = await req(key, '/chat/completions', { method: 'POST', body });
  const out = j.choices?.[0]?.message?.content || '';
  if (!out) throw new GroqError('A Groq üres választ adott.', 502);
  return out;
}

export async function ping(key, model) {
  await generateJson(key, model, 'Return {"ok":true}', { temperature: 0 });
}
