// Vékony Gemini API kliens (REST, beépített fetch). Szöveg, hang-bemenet és TTS.
const BASE = 'https://generativelanguage.googleapis.com/v1beta';

export const DEFAULT_TEXT_MODEL = process.env.GEMINI_TEXT_MODEL || 'gemini-2.5-flash';
export const DEFAULT_TTS_MODEL = process.env.GEMINI_TTS_MODEL || 'gemini-2.5-flash-preview-tts';
export const VOICES = ['Kore', 'Puck', 'Charon', 'Fenrir', 'Aoede', 'Leda', 'Orus', 'Zephyr', 'Callirrhoe', 'Iapetus', 'Algieba', 'Despina'];

export class GeminiError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

async function call(key, model, body, timeoutMs = 90000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(`${BASE}/models/${encodeURIComponent(model)}:generateContent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': key },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) {
      const msg = json?.error?.message || `HTTP ${res.status}`;
      throw new GeminiError(msg, res.status);
    }
    return json;
  } catch (e) {
    if (e.name === 'AbortError') throw new GeminiError('A Gemini nem válaszolt időben.', 504);
    throw e;
  } finally {
    clearTimeout(t);
  }
}

function extractText(json) {
  const parts = json?.candidates?.[0]?.content?.parts || [];
  return parts.map((p) => p.text || '').join('');
}

export function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    const m = text.match(/[[{][\s\S]*[\]}]/);
    if (m) return JSON.parse(m[0]);
    throw new GeminiError('A Gemini válasza nem értelmezhető JSON.', 502);
  }
}

/** JSON választ kér a szöveges modelltől. parts: Gemini "parts" tömb (szöveg és/vagy inlineData). */
export async function generateJson(key, model, parts, { temperature = 0.9, system } = {}) {
  const body = {
    contents: [{ role: 'user', parts }],
    generationConfig: { responseMimeType: 'application/json', temperature },
  };
  if (system) body.systemInstruction = { parts: [{ text: system }] };
  const json = await call(key, model, body);
  return parseJson(extractText(json));
}

/**
 * Szövegfelolvasás Gemini TTS modellel. Ha a szöveg "A: ... / B: ..." párbeszéd,
 * több hangot használ. Visszaad: WAV Buffer.
 */
export async function tts(key, model, text, { voice = 'Kore', speakers = [] } = {}) {
  const speechConfig = {};
  if (speakers.length >= 2) {
    const other = VOICES.find((v) => v !== voice) || 'Puck';
    speechConfig.multiSpeakerVoiceConfig = {
      speakerVoiceConfigs: speakers.slice(0, 2).map((s, i) => ({
        speaker: s,
        voiceConfig: { prebuiltVoiceConfig: { voiceName: i === 0 ? voice : other } },
      })),
    };
  } else {
    speechConfig.voiceConfig = { prebuiltVoiceConfig: { voiceName: voice } };
  }
  const prompt = speakers.length >= 2
    ? `TTS the following conversation in natural, clear English at a learner-friendly pace:\n${text}`
    : `Read aloud in natural, clear English at a learner-friendly pace:\n${text}`;
  const json = await call(key, model, {
    contents: [{ role: 'user', parts: [{ text: prompt }] }],
    generationConfig: { responseModalities: ['AUDIO'], speechConfig },
  });
  const part = (json?.candidates?.[0]?.content?.parts || []).find((p) => p.inlineData?.data);
  if (!part) throw new GeminiError('A TTS modell nem adott vissza hangot.', 502);
  const mime = part.inlineData.mimeType || '';
  const pcm = Buffer.from(part.inlineData.data, 'base64');
  if (mime.includes('wav')) return pcm;
  const rate = Number((mime.match(/rate=(\d+)/) || [])[1]) || 24000;
  return pcmToWav(pcm, rate);
}

export function pcmToWav(pcm, sampleRate = 24000, channels = 1, bits = 16) {
  const h = Buffer.alloc(44);
  const byteRate = (sampleRate * channels * bits) / 8;
  h.write('RIFF', 0);
  h.writeUInt32LE(36 + pcm.length, 4);
  h.write('WAVE', 8);
  h.write('fmt ', 12);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(channels, 22);
  h.writeUInt32LE(sampleRate, 24);
  h.writeUInt32LE(byteRate, 28);
  h.writeUInt16LE((channels * bits) / 8, 32);
  h.writeUInt16LE(bits, 34);
  h.write('data', 36);
  h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}

/** Minimális hívás a kulcs ellenőrzésére. */
export async function ping(key, model) {
  await call(key, model, { contents: [{ role: 'user', parts: [{ text: 'Say OK.' }] }], generationConfig: { maxOutputTokens: 5 } }, 20000);
}

/** A kulcshoz elérhető modellek listája (kulcs-ellenőrzésre is jó). */
export async function listModels(key) {
  const out = [];
  let pageToken = '';
  for (let i = 0; i < 5; i++) {
    const url = `${BASE}/models?pageSize=200${pageToken ? `&pageToken=${pageToken}` : ''}`;
    const res = await fetch(url, { headers: { 'x-goog-api-key': key } });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw new GeminiError(json?.error?.message || `HTTP ${res.status}`, res.status);
    for (const m of json.models || []) {
      if ((m.supportedGenerationMethods || []).includes('generateContent')) {
        out.push({ id: m.name.replace(/^models\//, ''), name: m.displayName || m.name });
      }
    }
    if (!json.nextPageToken) break;
    pageToken = encodeURIComponent(json.nextPageToken);
  }
  const tts = out.filter((m) => /tts/i.test(m.id));
  const text = out.filter((m) => /gemini/i.test(m.id) && !/tts|image|embedding|live|audio|robotics|computer-use/i.test(m.id));
  return { text, tts };
}

/** Ésszerű alapértelmezett modell kiválasztása a listából. */
export function pickModels(models) {
  const has = (list, id) => list.some((m) => m.id === id);
  const textModel = has(models.text, DEFAULT_TEXT_MODEL)
    ? DEFAULT_TEXT_MODEL
    : (models.text.find((m) => /flash/.test(m.id) && !/lite|preview|exp/.test(m.id)) || models.text.find((m) => /flash/.test(m.id)) || models.text[0])?.id;
  const ttsModel = has(models.tts, DEFAULT_TTS_MODEL)
    ? DEFAULT_TTS_MODEL
    : (models.tts.find((m) => /flash/.test(m.id)) || models.tts[0])?.id;
  return { textModel: textModel || DEFAULT_TEXT_MODEL, ttsModel: ttsModel || DEFAULT_TTS_MODEL };
}
