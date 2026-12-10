// OpenAI-kompatibilis szöveges szolgáltatók (opcionális, saját kulccsal): feladatgenerálás és
// írásos értékelés tartaléka vagy elsődleges modellje. Hangot nem kezelnek (az a Geminin marad).
export const PROVIDERS = {
  groq: {
    name: 'Groq',
    base: 'https://api.groq.com/openai/v1',
    keyUrl: 'https://console.groq.com/keys',
    placeholder: 'gsk_…',
    note: 'Ingyenes (kb. 1000 kérés/nap), nagyon gyors. Pl. openai/gpt-oss-120b.',
    preferred: ['openai/gpt-oss-120b', 'moonshotai/kimi-k2-instruct-0905', 'moonshotai/kimi-k2-instruct', 'llama-3.3-70b-versatile', 'qwen/qwen3-32b', 'openai/gpt-oss-20b', 'llama-3.1-8b-instant'],
    notChat: /whisper|tts|guard|playai|orpheus|distil|compound|safeguard/i,
    json: 'object',
  },
  meta: {
    name: 'Meta AI',
    base: 'https://api.meta.ai/v1',
    keyUrl: 'https://dev.meta.ai/',
    placeholder: 'Meta Model API kulcs',
    note: 'Meta Muse modellek. Fizetős; a muse-ember-1.1 2026.12.15-ig ingyenes, utána nagyon olcsó. A „contributor” modelleken a Meta tanulhat az adataidból.',
    preferred: ['muse-ember-1.1', 'muse-spark-1.3', 'muse-spark-1.2', 'muse-ember-1.0', 'muse-spark-1.1', 'muse-wonder-1.0'],
    notChat: /image|transcribe|voice|sam-|embed/i,
    json: 'schema',
  },
};
export const PROVIDER_IDS = Object.keys(PROVIDERS);

export class ProviderError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

async function req(p, key, path, { method = 'GET', body, timeoutMs = 90000 } = {}) {
  const P = PROVIDERS[p];
  let res;
  try {
    res = await fetch(`${P.base}${path}`, {
      method,
      headers: { authorization: `Bearer ${key}`, ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    if (e.name === 'TimeoutError' || e.name === 'AbortError') throw new ProviderError(`A(z) ${P.name} nem válaszolt időben.`, 504);
    throw new ProviderError(`A(z) ${P.name} nem érhető el: ${e.cause?.code || e.message}`, 502);
  }
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new ProviderError(`${P.name}: ${json?.error?.message || json?.message || `HTTP ${res.status}`}`, res.status);
  return json;
}

/** Elérhető csevegő-modellek, rangsorolva (a „contributor” modellek a végén). */
export async function listModels(p, key) {
  const P = PROVIDERS[p];
  const j = await req(p, key, '/models', { timeoutMs: 20000 });
  const ids = (j.data || j.models || []).map((m) => m.id || m.name).filter((id) => id && !P.notChat.test(id));
  const rank = (id) => { const i = P.preferred.indexOf(id); return (i < 0 ? 50 : i) + (/contributor/.test(id) ? 100 : 0); };
  return [...new Set(ids)].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b)).map((id) => ({ id, name: id }));
}

/** JSON-választ kér; visszaadja a nyers szöveget (a hívó értelmezi). */
export async function generateJson(p, key, model, text, { system, temperature = 0.9 } = {}) {
  const P = PROVIDERS[p];
  const messages = [];
  if (system) messages.push({ role: 'system', content: system });
  messages.push({ role: 'user', content: `${text}\n\nRespond with a single valid JSON object only.` });
  const body = { model, messages, temperature, max_completion_tokens: 8192 };
  if (P.json === 'object') body.response_format = { type: 'json_object' };
  if (P.json === 'schema') body.response_format = { type: 'json_schema', json_schema: { name: 'result', schema: { type: 'object' } } };
  if (/gpt-oss/.test(model)) body.reasoning_effort = 'low';
  let j;
  try {
    j = await req(p, key, '/chat/completions', { method: 'POST', body });
  } catch (e) {
    if (e.status !== 400 || !body.response_format) throw e;
    delete body.response_format; // ha a JSON mód nem támogatott, utasítással kérjük
    j = await req(p, key, '/chat/completions', { method: 'POST', body });
  }
  const msg = j.choices?.[0]?.message?.content;
  const out = Array.isArray(msg) ? msg.map((c) => c.text || '').join('') : msg || '';
  if (!out) throw new ProviderError(`A(z) ${P.name} üres választ adott.`, 502);
  return out;
}

export async function ping(p, key, model) {
  await generateJson(p, key, model, 'Return {"ok":true}', { temperature: 0 });
}
