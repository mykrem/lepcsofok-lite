// Vékony Gemini API kliens (REST, beépített fetch). Szöveg, hang-bemenet és TTS.
import { WebSocket } from 'ws';
import * as providers from './providers.js';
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
  return parts.filter((p) => !p.thought).map((p) => p.text || '').join(''); // gondolkodó modellek: a gondolatmenet kimarad
}

export function parseJson(text) {
  text = String(text || '').replace(/```(?:json)?/gi, '');
  try {
    return JSON.parse(text);
  } catch {
    // a leghosszabb, önmagában érvényes JSON-objektum / -tömb kikeresése (pl. elé írt magyarázat esetén)
    let best = null;
    for (let i = 0; i < text.length; i++) {
      if (text[i] !== '{' && text[i] !== '[') continue;
      let depth = 0, inStr = false, esc = false;
      for (let j = i; j < text.length; j++) {
        const c = text[j];
        if (inStr) { if (esc) esc = false; else if (c === '\\') esc = true; else if (c === '"') inStr = false; continue; }
        if (c === '"') inStr = true;
        else if (c === '{' || c === '[') depth++;
        else if (c === '}' || c === ']') {
          if (--depth === 0) {
            if (!best || j + 1 - i > best.len) {
              try { best = { val: JSON.parse(text.slice(i, j + 1)), len: j + 1 - i }; } catch {}
            }
            break;
          }
        }
      }
    }
    if (best) return best.val;
    throw new GeminiError('A modell válasza nem értelmezhető JSON.', 502);
  }
}

/** JSON választ kér a szöveges modelltől. parts: Gemini "parts" tömb (szöveg és/vagy inlineData). */
// Átmeneti / modell-specifikus hibák, amiknél érdemes a következő (tartalék) modellel próbálkozni
const retriable = (e) => e instanceof GeminiError && ([429, 500, 503, 504, 404].includes(e.status) || /no longer available|overloaded|high demand/i.test(e.message));

/**
 * JSON választ kér a szöveges modelltől. model lehet tömb is: sorban próbálja, ha túlterhelt / kvóta.
 * A lista elemei: Gemini/Gemma modell-azonosító, vagy "<szolgáltató>:<modell>" (pl. groq:…, meta:…;
 * ehhez key = { gemini, groq, meta }). A külső szolgáltatók hangot nem fogadnak: hangos kérésnél kimaradnak.
 */
export async function generateJson(key, model, parts, { temperature = 0.9, system } = {}) {
  const keys = typeof key === 'string' ? { gemini: key } : key || {};
  const body = {
    contents: [{ role: 'user', parts }],
    generationConfig: { responseMimeType: 'application/json', temperature },
  };
  if (system) body.systemInstruction = { parts: [{ text: system }] };
  const hasAudio = parts.some((p) => p.inlineData);
  const provOf = (m) => { const p = m.split(':')[0]; return m.includes(':') && providers.PROVIDERS[p] ? p : null; };
  const models = [...new Set([model].flat().filter(Boolean))]
    .filter((m) => !provOf(m) || (keys[provOf(m)] && !hasAudio));
  const fallbackish = (m) => !!(m && (provOf(m) || /^gemma/.test(m)));
  let last;
  for (const [i, m] of models.entries()) {
    try {
      const p = provOf(m);
      if (p) {
        const text = parts.map((x) => x.text || '').join('\n');
        return parseJson(await providers.generateJson(p, keys[p], m.slice(p.length + 1), text, { system, temperature }));
      }
      const json = await call(keys.gemini, m, body);
      return parseJson(extractText(json));
    } catch (e) {
      last = e;
      const isLast = i === models.length - 1;
      // külső szolgáltató / Gemma tartalékoknál bármilyen hiba után jöhet a következő modell
      if (isLast || (!retriable(e) && !fallbackish(m) && !fallbackish(models[i + 1]))) throw e;
      console.warn(`[text] ${m} nem elérhető (${e.status}), következő modell…`);
    }
  }
  throw last || new GeminiError('Nincs használható szöveges modell.', 503);
}

/**
 * Szöveges modell-lánc: Gemini modellek → külső szolgáltatók (Groq, Meta) → Gemma (lassú, végső tartalék).
 * Egy külső szolgáltató elsődlegesnek is választható (s.textProvider). has: { groq: true, meta: false }
 */
export function textChain(s, has = {}) {
  const all = [...new Set([s.textModel || DEFAULT_TEXT_MODEL, ...(s.textFallbacks || [])])];
  const gem = all.filter((m) => !/^gemma/.test(m));
  const gemma = all.filter((m) => /^gemma/.test(m));
  const ext = providers.PROVIDER_IDS.filter((p) => has[p] && s[`${p}Model`]).map((p) => `${p}:${s[`${p}Model`]}`);
  const first = ext.filter((m) => m.startsWith(`${s.textProvider}:`));
  const rest = ext.filter((m) => !first.includes(m));
  return first.length ? [...first, ...gem, ...rest, ...gemma] : [...gem, ...ext, ...gemma];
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
  const text = all.filter((m) => gen(m) && /^(gemini|gemma)-/i.test(m.id) && !isLive(m)
    && !/tts|image|embedding|audio|robotics|computer-use|translate|transcribe|aqa|learnlm/i.test(m.id));
  const tts = all.filter((m) => gen(m) && /tts/i.test(m.id));
  const live = all.filter((m) => isLive(m) && !/translate|image|tts/i.test(m.id));
  const strip = (l) => rank(l).map(({ id, name }) => ({ id, name }));
  return { text: strip(text), tts: strip(tts), live: strip(live) };
}

// Rangsor: magasabb verzió > pro > flash > lite; azonos szinten a stabil előzi az előzetest.
function modelScore(id) {
  if (/^gemma/i.test(id)) return -100 + (Number((id.match(/(\d+)b/i) || [])[1]) || 0) / 100; // Gemma a Geminik után, nagyobb előbb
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

// ---------- felolvasás Live modellel ----------
const LIVE_TTS_SYSTEM = `You are a speech synthesizer for English learners. Whatever text the user sends, you say it out loud exactly, verbatim, and nothing else.
Speak clearly at a slightly slower, learner-friendly pace. Never answer, greet or comment.`;

// az átirat és az eredeti szöveg szavainak egyezése (0..1)
const words = (t) => String(t).toLowerCase().replace(/<[^>]+>/g, ' ').replace(/[^a-z0-9' ]+/g, ' ').split(/\s+/).filter(Boolean);
function coverage(original, heard) {
  const h = new Set(words(heard));
  const o = words(original);
  return o.length ? o.filter((w) => h.has(w)).length / o.length : 0;
}

/** Egy szövegrész felolvastatása egy Live munkamenetben. Visszaad: { pcm, rate } */
function liveSpeakOnceRaw(key, model, text, voice, timeoutMs = 60000) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(liveUrl(key));
    const chunks = [];
    let rate = 24000;
    let transcript = '';
    let finished = false;
    const done = (err) => {
      if (finished) return;
      finished = true;
      clearTimeout(t);
      try { ws.close(); } catch {}
      if (err) return reject(err);
      if (!chunks.length) return reject(new GeminiError('A Live modell nem adott vissza hangot.', 502));
      resolve({ pcm: Buffer.concat(chunks), rate, transcript });
    };
    const t = setTimeout(() => (chunks.length ? done() : done(new GeminiError('Live felolvasás: időtúllépés', 504))), timeoutMs);
    ws.on('open', () => ws.send(JSON.stringify({
      setup: {
        model: `models/${model}`,
        generationConfig: { responseModalities: ['AUDIO'], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } } },
        systemInstruction: { parts: [{ text: LIVE_TTS_SYSTEM }] },
        outputAudioTranscription: {},
      },
    })));
    ws.on('message', (data) => {
      let m;
      try { m = JSON.parse(data.toString()); } catch { return; }
      if (m.setupComplete) {
        ws.send(JSON.stringify({ clientContent: { turns: [{ role: 'user', parts: [{ text: `Say exactly this, verbatim: "${text.replace(/"/g, "'")}"` }] }], turnComplete: true } }));
        return;
      }
      const sc = m.serverContent;
      if (!sc) return;
      if (sc.outputTranscription?.text) transcript += sc.outputTranscription.text;
      for (const p of sc.modelTurn?.parts || []) {
        if (p.inlineData?.data) {
          chunks.push(Buffer.from(p.inlineData.data, 'base64'));
          rate = Number(((p.inlineData.mimeType || '').match(/rate=(\d+)/) || [])[1]) || rate;
        }
      }
      if (sc.turnComplete) done();
    });
    ws.on('close', (code, reason) => {
      if (!finished) done(chunks.length ? null : new GeminiError(`Live: ${code} ${reason?.toString() || ''}`.trim(), code === 1011 ? 503 : 502));
    });
    ws.on('error', (e) => done(new GeminiError('Live: ' + e.message, 502)));
  });
}

/** Felolvasás ellenőrzéssel: ha a Live átirata nem fedi le a szöveget, még egyszer próbálja. */
async function liveSpeakOnce(key, model, text, voice) {
  let best = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const r = await liveSpeakOnceRaw(key, model, text, voice);
      r.coverage = coverage(text, r.transcript);
      if (!best || r.coverage > best.coverage) best = r;
      if (r.coverage >= 0.85) return r;
    } catch (e) {
      if (attempt === 1 && !best) throw e;
    }
  }
  if (best && best.coverage >= 0.6) return best;
  throw new GeminiError(`A Live felolvasás pontatlan volt (${Math.round((best?.coverage || 0) * 100)}% egyezés).`, 502);
}

/**
 * Felolvasás Live modellel (pl. gemini-4-live). Párbeszédnél soronként, váltakozó hangokkal.
 * Visszaad: WAV Buffer.
 */
export async function liveTts(key, model, text, { voice = 'Kore', speakers = [] } = {}) {
  if (speakers.length < 2) {
    const { pcm, rate } = await liveSpeakOnce(key, model, text, voice);
    return pcmToWav(pcm, rate);
  }
  const marker = new RegExp(`(?:^|\\s)(${speakers.map((s) => s.replace(/\W/g, '')).join('|')})\\s*:\\s*`, 'g');
  const pieces = text.split(marker);
  const turns = [];
  for (let i = 1; i < pieces.length; i += 2) {
    const t = (pieces[i + 1] || '').trim();
    if (t) turns.push({ speaker: pieces[i], text: t });
  }
  if (!turns.length) return liveTts(key, model, text, { voice });
  const other = VOICES.find((v) => v !== voice) || 'Puck';
  const voiceOf = (s) => (s === speakers[0] ? voice : other);
  // legfeljebb 2 párhuzamos munkamenet, a sorrend megmarad
  const results = new Array(turns.length);
  let next = 0;
  await Promise.all([0, 1].map(async () => {
    while (next < turns.length) {
      const i = next++;
      results[i] = await liveSpeakOnce(key, model, turns[i].text, voiceOf(turns[i].speaker));
    }
  }));
  const rate = results[0].rate;
  const gap = Buffer.alloc(Math.round(rate * 0.35) * 2); // 350 ms csend a megszólalások között
  return pcmToWav(Buffer.concat(results.flatMap((r, i) => (i ? [gap, r.pcm] : [r.pcm]))), rate);
}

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
export async function testModels(key, WebSocketImpl, { maxPerKind = 20, wantText = 3, providerKeys = {} } = {}) {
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
  const gemini = models.text.filter((m) => !/^gemma/.test(m.id));
  const gemmas = models.text.filter((m) => /^gemma/.test(m.id)).slice(0, 2);
  const ext = {};
  for (const p of providers.PROVIDER_IDS) {
    if (!providerKeys[p]) continue;
    try { ext[p] = await providers.listModels(p, providerKeys[p]); } catch (e) { report.push({ kind: p, id: '(lista)', ok: false, error: String(e.message).slice(0, 160) }); }
  }
  await Promise.all([
    ...Object.entries(ext).map(([p, list]) => tryKind(p, list.slice(0, 4), (id) => providers.ping(p, providerKeys[p], id))),
    tryKind('text', gemini, (id) => ping(key, id), wantText),
    tryKind('gemma', gemmas, (id) => ping(key, id), 1),
    tryKind('tts', models.tts, (id) => tts(key, id, 'Hi.')),
    tryKind('live', models.live, (id) => pingLive(key, id, WebSocketImpl)),
  ]);
  // a Gemma modellek mindig tartalékként a lánc végére kerülnek (külön, bőkezűbb kerettel)
  pick.textFallbacks = [...(pick.textFallbacks || []), ...gemmas.map((m) => m.id)];
  if (!pick.text && gemmas.length) pick.text = pick.gemma || gemmas[0].id;
  pick.textFallbacks = pick.textFallbacks.filter((m) => m !== pick.text);
  const order = { text: 0, gemma: 1, groq: 2, meta: 3, tts: 4, live: 5 };
  report.sort((a, b) => order[a.kind] - order[b.kind]);
  return { models, pick, report };
}
