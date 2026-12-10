import express from 'express';
import crypto from 'node:crypto';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  generateRegistrationOptions, verifyRegistrationResponse,
  generateAuthenticationOptions, verifyAuthenticationResponse,
} from '@simplewebauthn/server';
import * as store from './store.js';
import { SKILLS } from './store.js';
import * as gemini from './gemini.js';
import * as providers from './providers.js';
import { recordResult, weakTopics, streak, cefr, overall, normTopic, BANDS } from './level.js';
import { generateBatch, gradeTranslation, gradeGapFree, gradeSpeaking, themeOfDay } from './tasks.js';
import { WebSocket } from 'ws';
import { attachLive, SCENARIOS } from './live.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 3000;
const ALLOW_SIGNUP = process.env.ALLOW_SIGNUP !== 'false';
const SESSION_DAYS = 30;

const app = express();
app.set('trust proxy', true);
app.disable('x-powered-by');
app.use(express.json({ limit: '12mb' }));
app.use((req, res, next) => {
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('Referrer-Policy', 'no-referrer');
  res.set('X-Frame-Options', 'DENY');
  next();
});
// Verziózott statikus fájlok: az index.html az app.js?v=<hash> címre hivatkozik, így frissítés után
// sem a böngésző, sem a Cloudflare nem adhat régi JavaScriptet. Az index.html maga sosem gyorsítótárazható.
const PUBLIC = path.join(__dirname, '..', 'public');
const VERSION = crypto.createHash('sha256')
  .update(['index.html', 'app.js', 'style.css'].map((f) => fs.readFileSync(path.join(PUBLIC, f))).join('\n'))
  .digest('hex').slice(0, 8);
const INDEX_HTML = fs.readFileSync(path.join(PUBLIC, 'index.html'), 'utf8')
  .replace('src="/app.js"', `src="/app.js?v=${VERSION}"`)
  .replace('href="/style.css"', `href="/style.css?v=${VERSION}"`);
function sendIndex(req, res) {
  res.set('Cache-Control', 'no-store').type('html').send(INDEX_HTML);
}
app.get(['/', '/index.html'], sendIndex);
app.use(express.static(PUBLIC, {
  index: false,
  setHeaders: (res) => res.set('Cache-Control', res.req.query.v === VERSION ? 'public, max-age=31536000, immutable' : 'no-cache'),
}));
app.get('/api/version', (req, res) => res.json({ version: VERSION }));

// ---------- segédek ----------
function cookies(req) {
  const out = {};
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}
function setCookie(req, res, name, value, maxAgeSec) {
  const secure = req.secure ? '; Secure' : '';
  res.append('Set-Cookie', `${name}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}${secure}`);
}
const sign = (data) => crypto.createHmac('sha256', store.SECRET).update(data).digest('base64url');

function makeSession(userId) {
  const payload = `${userId}.${Date.now() + SESSION_DAYS * 864e5}`;
  return `${payload}.${sign(payload)}`;
}
function readSession(req) {
  const v = cookies(req).sid;
  if (!v) return null;
  const i = v.lastIndexOf('.');
  const payload = v.slice(0, i);
  const sig = v.slice(i + 1);
  const expected = sign(payload);
  if (sig.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
  const [uid, exp] = payload.split('.');
  if (Number(exp) < Date.now()) return null;
  return store.getUser(uid);
}

function rp(req) {
  if (process.env.ORIGIN) {
    const origin = process.env.ORIGIN.replace(/\/$/, '');
    return { rpID: process.env.RP_ID || new URL(origin).hostname, origin };
  }
  // Proxy mögött (Caddy, Tailscale, Cloudflare Tunnel) a protokoll nem mindig ismert;
  // a böngésző http-t csak localhoston enged passkey-hez, így mindkettő elfogadása biztonságos.
  const host = req.get('host') || 'localhost';
  return { rpID: host.replace(/:\d+$/, ''), origin: [`https://${host}`, `http://${host}`] };
}

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

function auth(req, res, next) {
  const user = readSession(req);
  if (!user) return res.status(401).json({ error: 'Nem vagy bejelentkezve.' });
  req.user = user;
  next();
}
function needKey(req, res, next) {
  const key = store.decrypt(req.user.geminiKey);
  if (!key) return res.status(400).json({ error: 'Előbb add meg a Gemini API kulcsodat a Beállításokban.', code: 'NO_KEY' });
  req.key = key;
  // szöveges kérések: Gemini + opcionális külső szolgáltatók (Groq, Meta); modell-lánc tartalékokkal
  const pk = store.providerKeys(req.user);
  req.textKey = { gemini: key, ...pk };
  req.textModel = gemini.textChain(req.user.settings, pk);
  req.ttsModel = req.user.settings.ttsModel || gemini.DEFAULT_TTS_MODEL;
  next();
}

// WebAuthn kihívások (rövid életű, memóriában)
const challenges = new Map();
function putChallenge(req, res, data) {
  const id = crypto.randomBytes(16).toString('base64url');
  challenges.set(id, { ...data, exp: Date.now() + 5 * 60e3 });
  setCookie(req, res, 'wa', id, 300);
}
function takeChallenge(req) {
  const id = cookies(req).wa;
  const c = id && challenges.get(id);
  if (id) challenges.delete(id);
  return c && c.exp > Date.now() ? c : null;
}
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of challenges) if (v.exp < now) challenges.delete(k);
}, 60e3).unref();

// egyszerű regisztrációs limit IP-nként
const signups = new Map();
function signupAllowed(ip) {
  const now = Date.now();
  const list = (signups.get(ip) || []).filter((t) => now - t < 3600e3);
  signups.set(ip, list);
  if (list.length >= 5) return false;
  list.push(now);
  return true;
}

// ---------- passkey hitelesítés ----------
app.post('/api/auth/register/options', wrap(async (req, res) => {
  const current = readSession(req); // ha be van lépve: új passkey hozzáadása a fiókhoz
  const { rpID } = rp(req);
  let name = String(req.body?.name || '').trim().slice(0, 40);
  if (!current) {
    if (!ALLOW_SIGNUP) return res.status(403).json({ error: 'Új fiók létrehozása le van tiltva ezen a szerveren.' });
    if (!name) return res.status(400).json({ error: 'Adj meg egy becenevet.' });
  } else {
    name = current.name;
  }
  const userID = current ? Buffer.from(current.id, 'base64url') : crypto.randomBytes(16);
  const options = await generateRegistrationOptions({
    rpName: 'Lépcsőfok Lite',
    rpID,
    userName: name,
    userDisplayName: name,
    userID: new Uint8Array(userID),
    attestationType: 'none',
    authenticatorSelection: { residentKey: 'required', userVerification: 'preferred' },
    excludeCredentials: current ? current.passkeys.map((p) => ({ id: p.id, transports: p.transports })) : [],
  });
  putChallenge(req, res, { challenge: options.challenge, name, userId: current?.id || null, newId: Buffer.from(userID).toString('base64url') });
  res.json(options);
}));

app.post('/api/auth/register/verify', wrap(async (req, res) => {
  const c = takeChallenge(req);
  if (!c) return res.status(400).json({ error: 'A kihívás lejárt, próbáld újra.' });
  const { rpID, origin } = rp(req);
  let v;
  try {
    v = await verifyRegistrationResponse({
      response: req.body, expectedChallenge: c.challenge, expectedOrigin: origin, expectedRPID: rpID,
      requireUserVerification: false,
    });
  } catch (e) {
    return res.status(400).json({ error: 'A passkey ellenőrzése sikertelen: ' + e.message });
  }
  if (!v.verified || !v.registrationInfo) return res.status(400).json({ error: 'A passkey ellenőrzése sikertelen.' });
  const { credential } = v.registrationInfo;
  let user;
  if (c.userId) {
    user = store.getUser(c.userId);
    if (!user) return res.status(400).json({ error: 'Ismeretlen fiók.' });
  } else {
    if (!signupAllowed(req.ip)) return res.status(429).json({ error: 'Túl sok regisztráció, próbáld később.' });
    // a fiókazonosító = a passkey userHandle-je
    user = store.createUser(c.name, c.newId);
  }
  store.addPasskey(user, {
    id: credential.id,
    publicKey: Buffer.from(credential.publicKey).toString('base64url'),
    counter: credential.counter,
    transports: credential.transports || [],
    createdAt: Date.now(),
    device: String(req.get('user-agent') || '').slice(0, 120),
  });
  setCookie(req, res, 'sid', makeSession(user.id), SESSION_DAYS * 86400);
  res.json({ ok: true });
}));

app.post('/api/auth/login/options', wrap(async (req, res) => {
  const { rpID } = rp(req);
  const options = await generateAuthenticationOptions({ rpID, allowCredentials: [], userVerification: 'preferred' });
  putChallenge(req, res, { challenge: options.challenge });
  res.json(options);
}));

app.post('/api/auth/login/verify', wrap(async (req, res) => {
  const c = takeChallenge(req);
  if (!c) return res.status(400).json({ error: 'A kihívás lejárt, próbáld újra.' });
  const found = store.findByCredential(req.body?.id);
  if (!found) return res.status(400).json({ error: 'Ismeretlen passkey. Lehet, hogy ezen a szerveren még nincs fiókod.' });
  const { rpID, origin } = rp(req);
  let v;
  try {
    v = await verifyAuthenticationResponse({
      response: req.body, expectedChallenge: c.challenge, expectedOrigin: origin, expectedRPID: rpID,
      credential: { id: found.pk.id, publicKey: new Uint8Array(Buffer.from(found.pk.publicKey, 'base64url')), counter: found.pk.counter, transports: found.pk.transports },
      requireUserVerification: false,
    });
  } catch (e) {
    return res.status(400).json({ error: 'A bejelentkezés sikertelen: ' + e.message });
  }
  if (!v.verified) return res.status(400).json({ error: 'A bejelentkezés sikertelen.' });
  found.pk.counter = v.authenticationInfo.newCounter;
  found.pk.lastUsed = Date.now();
  store.save();
  setCookie(req, res, 'sid', makeSession(found.user.id), SESSION_DAYS * 86400);
  res.json({ ok: true });
}));

app.post('/api/auth/logout', (req, res) => {
  setCookie(req, res, 'sid', '', 0);
  res.json({ ok: true });
});

// ---------- fiók és beállítások ----------
app.get('/api/me', auth, (req, res) => {
  const u = req.user;
  res.json({
    name: u.name,
    hasKey: !!u.geminiKey,
    hasGroqKey: !!u.groqKey,
    providers: Object.fromEntries(providers.PROVIDER_IDS.map((p) => {
      const P = providers.PROVIDERS[p];
      return [p, { name: P.name, keyUrl: P.keyUrl, placeholder: P.placeholder, note: P.note, hasKey: !!u[`${p}Key`], model: u.settings[`${p}Model`] || null }];
    })),
    settings: {
      ...u.settings,
      textModel: u.settings.textModel || gemini.DEFAULT_TEXT_MODEL,
      ttsModel: u.settings.ttsModel || gemini.DEFAULT_TTS_MODEL,
      liveModel: u.settings.liveModel || gemini.DEFAULT_LIVE_MODEL,
    },
    voices: gemini.VOICES,
    scenarios: Object.keys(SCENARIOS),
    version: VERSION,
    passkeys: u.passkeys.map((p) => ({ createdAt: p.createdAt, lastUsed: p.lastUsed, device: p.device })),
    level: { overall: overall(u), cefr: cefr(overall(u)) },
  });
});

app.put('/api/key', auth, wrap(async (req, res) => {
  // Régi (AIza…) és új (AQ.…) formátumú kulcs is elfogadott; a másolásból eredő
  // szóközöket, idézőjeleket és "key=" előtagot eltávolítjuk.
  const key = String(req.body?.key || '')
    .replace(/\s+/g, '')
    .replace(/^["'`]+|["'`]+$/g, '')
    .replace(/^(GEMINI_API_KEY=|GOOGLE_API_KEY=|key=|Bearer)/i, '');
  if (!/^[\x21-\x7e]{20,512}$/.test(key) || /["'`<>\\]/.test(key)) {
    return res.status(400).json({ error: 'Ez nem tűnik Gemini API kulcsnak (AIza… vagy AQ.… kezdetű kell).' });
  }
  try {
    await gemini.listModels(key);
  } catch (e) {
    if (!(e instanceof gemini.GeminiError)) {
      return res.status(502).json({ error: `A szerver nem éri el a Google API-t (internet / DNS a Pi-n?): ${e.cause?.code || e.message}` });
    }
    // Ha a modell-lista nem engedélyezett a kulcsnak, egy rövid generálással ellenőrzünk.
    try {
      await gemini.ping(key, gemini.DEFAULT_TEXT_MODEL);
    } catch (e2) {
      return res.status(400).json({ error: `A Google elutasította a kulcsot (${e.status || e2.status}): ${e2.message || e.message}` });
    }
  }
  req.user.geminiKey = store.encrypt(key);
  store.save();
  // elérhetőségi teszt: a legmagasabb működő modellek kiválasztása
  let test = null;
  try { test = await runModelTest(req.user, key); } catch (e) { test = { error: e.message }; }
  res.json({ ok: true, test });
}));

async function runModelTest(user, key) {
  const t = await gemini.testModels(key, WebSocket, { providerKeys: store.providerKeys(user) });
  const s = user.settings;
  if (t.pick.text) { s.textModel = t.pick.text; s.textFallbacks = t.pick.textFallbacks || []; }
  for (const p of providers.PROVIDER_IDS) if (t.pick[p]) s[`${p}Model`] = t.pick[p];
  if (t.pick.tts) s.ttsModel = t.pick.tts;
  if (t.pick.live) s.liveModel = t.pick.live;
  s.modelTestAt = Date.now();
  store.save();
  return { pick: t.pick, report: t.report, counts: { text: t.models.text.length, tts: t.models.tts.length, live: t.models.live.length } };
}

app.post('/api/models/test', auth, needKey, wrap(async (req, res) => {
  res.json(await runModelTest(req.user, req.key));
}));

// ---------- külső szöveges szolgáltatók (Groq, Meta AI): opcionális saját kulcs ----------
app.put('/api/provider-key/:p', auth, wrap(async (req, res) => {
  const p = req.params.p;
  const P = providers.PROVIDERS[p];
  if (!P) return res.status(404).json({ error: 'Ismeretlen szolgáltató.' });
  const key = String(req.body?.key || '').replace(/\s+/g, '').replace(/^["'`]+|["'`]+$/g, '').replace(/^([A-Z_]+=|Bearer)/i, '');
  if (!/^[\x21-\x7e]{16,512}$/.test(key) || /["'`<>\\]/.test(key)) {
    return res.status(400).json({ error: `Ez nem tűnik ${P.name} API kulcsnak.` });
  }
  let models;
  try {
    models = await providers.listModels(p, key);
  } catch (e) {
    return res.status(e.status === 401 || e.status === 403 ? 400 : 502).json({ error: `A(z) ${P.name} elutasította a kulcsot vagy nem elérhető: ${e.message}` });
  }
  // az első működő (legjobb) modell kiválasztása
  const report = [];
  let pick = null;
  for (const m of models.slice(0, 4)) {
    const t0 = Date.now();
    try { await providers.ping(p, key, m.id); report.push({ kind: p, id: m.id, ok: true, ms: Date.now() - t0 }); pick = m.id; break; } catch (e) { report.push({ kind: p, id: m.id, ok: false, error: String(e.message).slice(0, 160) }); }
  }
  if (!pick) return res.status(400).json({ error: `Egyik ${P.name} modell sem válaszolt: ${report.map((r) => r.id + ': ' + r.error).join('; ') || 'nincs elérhető modell'}` });
  req.user[`${p}Key`] = store.encrypt(key);
  req.user.settings[`${p}Model`] = pick;
  store.save();
  res.json({ ok: true, model: pick, report });
}));

app.delete('/api/provider-key/:p', auth, (req, res) => {
  const p = req.params.p;
  if (!providers.PROVIDERS[p]) return res.status(404).json({ error: 'Ismeretlen szolgáltató.' });
  req.user[`${p}Key`] = null;
  if (req.user.settings.textProvider === p) req.user.settings.textProvider = 'gemini';
  store.save();
  res.json({ ok: true });
});

app.delete('/api/key', auth, (req, res) => {
  req.user.geminiKey = null;
  store.save();
  res.json({ ok: true });
});

app.get('/api/models', auth, needKey, wrap(async (req, res) => {
  const m = await gemini.listModels(req.key);
  for (const p of providers.PROVIDER_IDS) {
    m[p] = [];
    if (req.textKey[p]) { try { m[p] = await providers.listModels(p, req.textKey[p]); } catch {} }
  }
  res.json(m);
}));

app.put('/api/settings', auth, (req, res) => {
  const s = req.user.settings;
  const b = req.body || {};
  const modelId = (v) => (typeof v === 'string' && /^[\w.\-]{3,80}$/.test(v) ? v : null);
  if (modelId(b.textModel) && b.textModel !== s.textModel) { s.textModel = b.textModel; s.textFallbacks = (s.textFallbacks || []).filter((m) => m !== b.textModel); }
  if (modelId(b.ttsModel)) s.ttsModel = b.ttsModel;
  if (modelId(b.liveModel)) s.liveModel = b.liveModel;
  if (gemini.VOICES.includes(b.voice)) s.voice = b.voice;
  if (['live', 'tts'].includes(b.ttsProvider)) s.ttsProvider = b.ttsProvider;
  if (['gemini', ...providers.PROVIDER_IDS].includes(b.textProvider)) s.textProvider = b.textProvider;
  for (const p of providers.PROVIDER_IDS) {
    const v = b[`${p}Model`];
    if (typeof v === 'string' && /^[\w.\-/]{3,100}$/.test(v)) s[`${p}Model`] = v;
  }
  if (Number.isFinite(+b.dailyGoal)) s.dailyGoal = Math.max(3, Math.min(50, Math.round(+b.dailyGoal)));
  store.save();
  res.json({ ok: true, settings: s });
});

app.delete('/api/account', auth, (req, res) => {
  store.deleteUser(req.user);
  setCookie(req, res, 'sid', '', 0);
  res.json({ ok: true });
});

app.post('/api/reset-progress', auth, (req, res) => {
  const u = req.user;
  u.ratings = Object.fromEntries(SKILLS.map((s) => [s, { r: 150, n: 0 }]));
  u.log = [];
  u.topics = {};
  u.snapshots = {};
  store.save();
  res.json({ ok: true });
});

// ---------- feladatok (nem tárolódnak) ----------
app.post('/api/tasks', auth, needKey, wrap(async (req, res) => {
  const size = Math.max(4, Math.min(12, Number(req.body?.size) || 8));
  const conversation = !!req.user.settings.liveModel && req.body?.conversation !== false;
  res.json(await generateBatch(req.user, req.textKey, req.textModel, size, { conversation }));
}));

app.post('/api/tts', auth, needKey, wrap(async (req, res) => {
  const text = String(req.body?.text || '').slice(0, 2500);
  if (!text) return res.status(400).json({ error: 'Üres szöveg.' });
  const speakers = Array.isArray(req.body?.speakers) ? req.body.speakers.map(String).filter((s) => /^[A-Za-z]{1,12}$/.test(s)) : [];
  const s = req.user.settings;
  const opts = { voice: s.voice, speakers };
  // Felolvasás forrása: alapból a Live modell (bőkezűbb keret), tartalékként a TTS modell — és fordítva.
  const viaLive = () => gemini.liveTts(req.key, s.liveModel, text, opts);
  const viaTts = () => gemini.tts(req.key, req.ttsModel, text, opts);
  const order = s.liveModel && (s.ttsProvider || 'live') === 'live' ? [viaLive, viaTts] : s.liveModel ? [viaTts, viaLive] : [viaTts];
  let wav, last;
  for (const fn of order) {
    try { wav = await fn(); break; } catch (e) { last = e; console.warn('[tts]', e.status, e.message); }
  }
  if (!wav) throw last;
  res.set('Content-Type', 'audio/wav').set('Cache-Control', 'no-store').send(wav);
}));

function taskMeta(t) {
  return {
    skill: SKILLS.includes(t?.skill) ? t.skill : 'grammar',
    type: String(t?.type || 'mcq').slice(0, 20),
    difficulty: Number(t?.difficulty) || 150,
    topic: normTopic(t?.topic),
  };
}

function bumpMistakeTopics(user, mistakes, skip) {
  for (const m of mistakes || []) {
    const tp = normTopic(m.topic);
    if (!m.topic || tp === skip) continue;
    const tt = (user.topics[tp] ||= { wrong: 0, total: 0, last: 0 });
    tt.wrong += 1;
    tt.total += 1;
    tt.last = Date.now();
  }
}

function resultPayload(user, change) {
  return { change, level: { overall: overall(user), cefr: cefr(overall(user)) } };
}

// objektív feladatok (feleletválasztós, hallás utáni, pontos egyezésű kiegészítés)
app.post('/api/answer', auth, (req, res) => {
  const meta = taskMeta(req.body?.task);
  const score = Math.max(0, Math.min(1, Number(req.body?.score) || 0));
  const change = recordResult(req.user, { ...meta, score });
  store.save();
  res.json(resultPayload(req.user, change));
});

// nyitott feladatok AI-értékeléssel
app.post('/api/grade', auth, needKey, wrap(async (req, res) => {
  const task = req.body?.task || {};
  const answer = String(req.body?.answer || '').trim();
  if (!answer) return res.status(400).json({ error: 'Üres válasz.' });
  const meta = taskMeta(task);
  const g = task.type === 'gap'
    ? await gradeGapFree(req.textKey, req.textModel, task, answer)
    : await gradeTranslation(req.textKey, req.textModel, task, answer);
  const topic = g.score < 0.6 && g.mistakes[0]?.topic ? normTopic(g.mistakes[0].topic) : meta.topic;
  const change = recordResult(req.user, { ...meta, topic, score: g.score });
  bumpMistakeTopics(req.user, g.mistakes, topic);
  store.save();
  res.json({ ...g, ...resultPayload(req.user, change) });
}));

app.post('/api/grade/speaking', auth, needKey, wrap(async (req, res) => {
  const task = req.body?.task || {};
  const audio = String(req.body?.audio || '');
  if (audio.length < 1000) return res.status(400).json({ error: 'Túl rövid felvétel.' });
  const meta = taskMeta(task);
  const g = await gradeSpeaking(req.textKey, req.textModel, task, audio);
  const change = recordResult(req.user, { ...meta, score: g.score });
  bumpMistakeTopics(req.user, g.mistakes, meta.topic);
  store.save();
  res.json({ ...g, ...resultPayload(req.user, change) });
}));

// ---------- haladás ----------
app.get('/api/progress', auth, (req, res) => {
  const u = req.user;
  const goal = u.settings.dailyGoal || 10;
  const { streak: st, perDay } = streak(u, goal);
  const days = [];
  const d = new Date();
  d.setUTCDate(d.getUTCDate() - 27);
  for (let i = 0; i < 28; i++) {
    const k = d.toISOString().slice(0, 10);
    const entries = u.log.filter((l) => new Date(l.t).toISOString().slice(0, 10) === k);
    days.push({ date: k, count: perDay[k] || 0, accuracy: entries.length ? entries.reduce((a, l) => a + l.s, 0) / entries.length : null });
    d.setUTCDate(d.getUTCDate() + 1);
  }
  const todayKey = new Date().toISOString().slice(0, 10);
  res.json({
    bands: BANDS,
    overall: overall(u),
    cefr: cefr(overall(u)),
    skills: Object.fromEntries(SKILLS.map((s) => [s, { r: Math.round(u.ratings[s].r), n: u.ratings[s].n, cefr: cefr(u.ratings[s].r) }])),
    snapshots: Object.entries(u.snapshots).sort(([a], [b]) => a.localeCompare(b)).map(([date, v]) => ({ date, ...v })),
    days,
    today: perDay[todayKey] || 0,
    goal,
    streak: st,
    total: u.log.length,
    accuracy: u.log.length ? u.log.reduce((a, l) => a + l.s, 0) / u.log.length : null,
    weak: weakTopics(u, 10),
  });
});

app.get('/healthz', (req, res) => res.json({ ok: true }));

// SPA fallback
app.get(/^\/(?!api\/).*/, sendIndex);

app.use((err, req, res, _next) => {
  const status = err instanceof gemini.GeminiError ? (err.status === 429 ? 429 : 502) : 500;
  if (status === 500) console.error(err);
  let msg = err.message || 'Ismeretlen hiba';
  if (err.status === 429) msg = 'A Gemini kvóta (rate limit) elfogyott. Várj egy kicsit, vagy válassz másik modellt a Beállításokban. ' + msg;
  res.status(status).json({ error: msg });
});

const server = app.listen(PORT, () => console.log(`Lépcsőfok Lite fut: http://0.0.0.0:${PORT}`));
attachLive(server, { readSession, getScenarioTheme: (u) => themeOfDay(u.id) });
