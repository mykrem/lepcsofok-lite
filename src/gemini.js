// Vékony Gemini API kliens (REST, beépített fetch). Szöveg, hang-bemenet és TTS.
const BASE = 'https://generativelanguage.googleapis.com/v1beta';

export const DEFAULT_TEXT_MODEL = process.env.GEMINI_TEXT_MODEL || 'gemini-2.5-flash';
export const DEFAULT_TTS_MODEL = process.env.GEMINI_TTS_MODEL || 'gemini-2.5-flash-preview-tts';
export const DEFAULT_LIVE_MODEL = process.env.GEMINI_LIVE_MODEL || '';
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
// Átmeneti / modell-specifikus hibák, amiknél érdemes a következő (tartalék) modellel próbálkozni
const retriable = (e) => e instanceof GeminiError && ([429, 500, 503, 504, 404].includes(e.status) || /no longer available|overloaded|high demand/i.test(e.message));

/** JSON választ kér a szöveges modelltől. model lehet tömb is: sorban próbálja, ha túlterhelt / kvóta. */
export async function generateJson(key, model, parts, { temperature = 0.9, system } = {}) {
  const body = {
    contents: [{ role: 'user', parts }],
    generationConfig: { responseMimeType: 'application/json', temperature },
  };
  if (system) body.systemInstruction = { parts: [{ text: system }] };
  const models = [...new Set([model].flat().filter(Boolean))];
  let last;
  for (const m of models) {
    try {
      const json = await call(key, m, body);
      return parseJson(extractText(json));
    } catch (e) {
      last = e;
      if (!retriable(e)) throw e;
      console.warn(`[gemini] ${m} nem elérhető (${e.status}), következő modell…`);
    }
  }
  throw last;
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
  const generationConfig = { responseModalities: ['AUDIO'], speechConfig };
  let json;
  if (speakers.length >= 2) {
    // Újabb TTS modellek: minden megszólalás külön rész, speechMetadata.speaker jelöléssel
    // A beszélő-jelölések soron belül is lehetnek ("A: ... B: ..."), ezért a jelölések mentén vágunk.
    const marker = new RegExp(`(?:^|\\s)(${speakers.map((s) => s.replace(/\W/g, '')).join('|')})\\s*:\\s*`, 'g');
    const pieces = text.split(marker); // [előtte, beszélő, szöveg, beszélő, szöveg, ...]
    const turns = [];
    for (let i = 1; i < pieces.length; i += 2) {
      const t = (pieces[i + 1] || '').trim();
      if (t) turns.push({ text: t, speechMetadata: { speaker: pieces[i] } });
    }
    if (!turns.length) turns.push({ text, speechMetadata: { speaker: speakers[0] } });
    text = turns.map((t) => `${t.speechMetadata.speaker}: ${t.text}`).join('\n');
    const attempts = [
      () => call(key, model, { contents: [{ role: 'user', parts: turns }], generationConfig }),
      // régebbi modellek: egy szövegrész "A: ... B: ..." formában
      () => call(key, model, { contents: [{ role: 'user', parts: [{ text: `TTS the following conversation between ${speakers.join(' and ')}:\n${text}` }] }], generationConfig }),
      // végső tartalék: egy hanggal, beszélő-jelölések nélkül
      () => call(key, model, {
        contents: [{ role: 'user', parts: [{ text: text.replace(/^\s*[A-Za-z]{1,12}\s*:\s*/gm, '') }] }],
        generationConfig: { responseModalities: ['AUDIO'], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } } },
      }),
    ];
    let last;
    for (const a of attempts) {
      try { json = await a(); break; } catch (e) { last = e; if (e.status === 429) throw e; }
    }
    if (!json) throw last;
  } else {
    // csak a szöveg: az újabb modellek az utasítást is felolvasnák
    json = await call(key, model, { contents: [{ role: 'user', parts: [{ text }] }], generationConfig });
  }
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

/** A kulcshoz elérhető modellek listája kategóriánként, rangsorolva (legjobb elöl). */
export async function listModels(key) {
  const all = [];
  let pageToken = '';
  for (let i = 0; i < 5; i++) {
    const url = `${BASE}/models?pageSize=200${pageToken ? `&pageToken=${pageToken}` : ''}`;
    const res = await fetch(url, { headers: { 'x-goog-api-key': key } });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw new GeminiError(json?.error?.message || `HTTP ${res.status}`, res.status);
    for (const m of json.models || []) {
      all.push({ id: m.name.replace(/^models\//, ''), name: m.displayName || m.name, methods: m.supportedGenerationMethods || [] });
    }
    if (!json.nextPageToken) break;
    pageToken = encodeURIComponent(json.nextPageToken);
  }
  const gen = (m) => m.methods.includes('generateContent');
  const isLive = (m) => m.methods.includes('bidiGenerateContent') || /live|native-audio/i.test(m.id);
  const text = all.filter((m) => gen(m) && /^gemini-/i.test(m.id) && !isLive(m)
    && !/tts|image|embedding|audio|robotics|computer-use|translate|transcribe|aqa|learnlm/i.test(m.id));
  const tts = all.filter((m) => gen(m) && /tts/i.test(m.id));
  const live = all.filter((m) => isLive(m) && !/translate|image|tts/i.test(m.id));
  const strip = (l) => rank(l).map(({ id, name }) => ({ id, name }));
  return { text: strip(text), tts: strip(tts), live: strip(live) };
}

// Rangsor: magasabb verzió > pro > flash > lite; azonos szinten a stabil előzi az előzetest.
function modelScore(id) {
  const v = Number((id.match(/gemini-(\d+(?:\.\d+)?)/i) || [])[1]) || 0;
  const tier = /pro/.test(id) ? 3 : /lite/.test(id) ? 1 : 2;
  const stable = /preview|exp|experimental/.test(id) ? 0 : 1;
  const latestAlias = /latest/.test(id) ? -0.5 : 0; // aliasok helyett konkrét változat
  return v * 100 + tier * 10 + stable * 2 + latestAlias;
}
export function rank(list) {
  return [...list].sort((a, b) => modelScore(b.id) - modelScore(a.id) || b.id.localeCompare(a.id));
}

/** Minimális hívás a kulcs ellenőrzésére. */
export async function ping(key, model) {
  await call(key, model, { contents: [{ role: 'user', parts: [{ text: 'Reply with OK.' }] }], generationConfig: { maxOutputTokens: 32 } }, 30000);
}

export const liveUrl = (key) =>
  `wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key=${encodeURIComponent(key)}`;

/** Live modell próbája: setup elküldése, setupComplete-re várás. */
export function pingLive(key, model, WebSocketImpl, timeoutMs = 12000) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocketImpl(liveUrl(key));
    const done = (err) => { clearTimeout(t); try { ws.close(); } catch {} err ? reject(err) : resolve(); };
    const t = setTimeout(() => done(new GeminiError('Időtúllépés (nincs setupComplete)', 504)), timeoutMs);
    ws.on('open', () => ws.send(JSON.stringify({ setup: { model: `models/${model}`, generationConfig: { responseModalities: ['AUDIO'] } } })));
    ws.on('message', (data) => {
      try { if (JSON.parse(data.toString()).setupComplete) done(); } catch {}
    });
    ws.on('close', (code, reason) => done(new GeminiError(`${code} ${reason?.toString() || ''}`.trim(), code)));
    ws.on('error', (e) => done(new GeminiError(e.message, 502)));
  });
}

/**
 * Elérhetőségi teszt: kategóriánként a rangsor elejéről indulva kipróbálja a modelleket,
 * és az első (= legmagasabb) ténylegesen működőt választja. Visszaad: választás + napló.
 */
export async function testModels(key, WebSocketImpl, { maxPerKind = 20, wantText = 3 } = {}) {
  const models = await listModels(key);
  const report = [];
  const pick = {};
  const tryKind = async (kind, list, fn, want = 1) => {
    const ok = [];
    for (const m of list.slice(0, maxPerKind)) {
      const t0 = Date.now();
      try {
        await fn(m.id);
        report.push({ kind, id: m.id, ok: true, ms: Date.now() - t0 });
        ok.push(m.id);
        pick[kind] = ok[0];
        if (kind === 'text') pick.textFallbacks = ok.slice(1);
        if (ok.length >= want) return;
      } catch (e) {
        report.push({ kind, id: m.id, ok: false, error: String(e.message || e).slice(0, 160) });
      }
    }
  };
  await Promise.all([
    tryKind('text', models.text, (id) => ping(key, id), wantText),
    tryKind('tts', models.tts, (id) => tts(key, id, 'Hi.')),
    tryKind('live', models.live, (id) => pingLive(key, id, WebSocketImpl)),
  ]);
  const order = { text: 0, tts: 1, live: 2 };
  report.sort((a, b) => order[a.kind] - order[b.kind]);
  return { models, pick, report };
}
