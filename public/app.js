// Lépcsőfok Lite — kliens. A feladatok csak ebben a memóriában élnek, sehol nem tárolódnak.
const $ = (s, el = document) => el.querySelector(s);
const app = $('#app');
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const SKILL_HU = { grammar: 'Nyelvtan', vocabulary: 'Szókincs', listening: 'Hallás', speaking: 'Beszéd', writing: 'Írás / fordítás' };
const TYPE_HU = { mcq: 'Feleletválasztós', gap: 'Kiegészítés', translate: 'Fordítás', listening: 'Hallás utáni értés', speaking: 'Beszéd', conversation: 'Élő beszélgetés' };
const SKILLS = Object.keys(SKILL_HU);
const BANDS = ['A1', 'A2', 'B1', 'B2', 'C1', 'C2'];
// érintőképernyőn nem fókuszálunk automatikusan (felugró billentyűzet eltolná a nézetet)
const canAutoFocus = matchMedia('(hover: hover) and (pointer: fine)').matches;
const autoFocus = (el) => { if (el && canAutoFocus) el.focus(); };
const cefr = (r) => BANDS[Math.max(0, Math.min(5, Math.floor(r / 100)))];

let me = null;
let batch = null; // { theme, tasks, idx, results: [] }
const ttsCache = new Map();

// ---------- segédek ----------
async function api(path, { method = 'GET', body, raw } = {}) {
  const res = await fetch(path, {
    method,
    headers: body ? { 'content-type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
    credentials: 'same-origin',
  });
  if (raw && res.ok) return res;
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `Hiba (${res.status})`);
    err.status = res.status;
    err.code = data.code;
    throw err;
  }
  return data;
}
let toastTimer;
function toast(msg, ms = 4000) {
  const t = $('#toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), ms);
}
function setLevel(level) {
  if (!level) return;
  me.level = level;
  $('#lvlBadge').textContent = `${level.cefr} · ${level.overall}`;
}

// ---------- WebAuthn (passkey) ----------
const b64uToBuf = (s) => {
  const b = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4));
  return Uint8Array.from(b, (c) => c.charCodeAt(0)).buffer;
};
const bufToB64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

async function passkeyRegister(name) {
  const o = await api('/api/auth/register/options', { method: 'POST', body: { name } });
  const cred = await navigator.credentials.create({
    publicKey: {
      ...o,
      challenge: b64uToBuf(o.challenge),
      user: { ...o.user, id: b64uToBuf(o.user.id) },
      excludeCredentials: (o.excludeCredentials || []).map((c) => ({ ...c, id: b64uToBuf(c.id) })),
    },
  });
  const r = cred.response;
  await api('/api/auth/register/verify', {
    method: 'POST',
    body: {
      id: cred.id, rawId: bufToB64u(cred.rawId), type: cred.type,
      authenticatorAttachment: cred.authenticatorAttachment,
      clientExtensionResults: cred.getClientExtensionResults(),
      response: {
        clientDataJSON: bufToB64u(r.clientDataJSON),
        attestationObject: bufToB64u(r.attestationObject),
        transports: r.getTransports ? r.getTransports() : [],
      },
    },
  });
}

async function passkeyLogin() {
  const o = await api('/api/auth/login/options', { method: 'POST', body: {} });
  const cred = await navigator.credentials.get({
    publicKey: { ...o, challenge: b64uToBuf(o.challenge), allowCredentials: [] },
  });
  const r = cred.response;
  await api('/api/auth/login/verify', {
    method: 'POST',
    body: {
      id: cred.id, rawId: bufToB64u(cred.rawId), type: cred.type,
      authenticatorAttachment: cred.authenticatorAttachment,
      clientExtensionResults: cred.getClientExtensionResults(),
      response: {
        clientDataJSON: bufToB64u(r.clientDataJSON),
        authenticatorData: bufToB64u(r.authenticatorData),
        signature: bufToB64u(r.signature),
        userHandle: r.userHandle ? bufToB64u(r.userHandle) : undefined,
      },
    },
  });
}

function passkeyError(e) {
  if (e.name === 'NotAllowedError') return 'A passkey művelet megszakadt vagy időtúllépés történt.';
  if (e.name === 'InvalidStateError') return 'Ez az eszköz már regisztrálva van ehhez a fiókhoz.';
  if (e.name === 'SecurityError') return 'Biztonsági hiba: a passkey-hez HTTPS és domain név kell (vagy localhost). Lásd a README-t.';
  return e.message || String(e);
}

// ---------- bejelentkezés ----------
function viewLogin() {
  $('#top').hidden = true;
  const supported = !!window.PublicKeyCredential && window.isSecureContext;
  app.innerHTML = `
    <div class="hero">
      <div class="steps"><span style="height:20%"></span><span style="height:38%"></span><span style="height:56%"></span><span style="height:76%"></span><span style="height:100%"></span></div>
      <h1>Lépcsőfok <span class="muted">lite</span></h1>
      <p class="muted">Napi, mesterséges intelligenciával generált angol feladatok.<br>Követi a hibáidat, becsli a szintedet, és lépésről lépésre visz feljebb.</p>
    </div>
    ${supported ? '' : `<div class="card feedback bad">A passkey bejelentkezéshez biztonságos kapcsolat kell (HTTPS + domain név, vagy <b>localhost</b>). Most: <code>${esc(location.origin)}</code>. A README-ben leírom, hogyan állítsd be.</div>`}
    <div class="card">
      <h3>Belépés</h3>
      <p class="muted small">Nincs e-mail, nincs jelszó: az eszközöd passkey-jével (ujjlenyomat, arc, PIN) lépsz be.</p>
      <button class="btn primary" id="login" ${supported ? '' : 'disabled'}>🔑 Belépés passkey-jel</button>
    </div>
    <div class="card">
      <h3>Új fiók</h3>
      <label for="nick">Becenév (csak megjelenítéshez)</label>
      <div class="row"><input type="text" id="nick" class="grow" maxlength="40" placeholder="pl. Kornél" autocomplete="nickname">
      <button class="btn" id="reg" ${supported ? '' : 'disabled'}>Passkey létrehozása</button></div>
    </div>`;
  $('#login').onclick = async () => {
    try { await passkeyLogin(); boot(); } catch (e) { toast(passkeyError(e)); }
  };
  $('#reg').onclick = async () => {
    const name = $('#nick').value.trim();
    if (!name) return toast('Adj meg egy becenevet.');
    try { await passkeyRegister(name); boot(); } catch (e) { toast(passkeyError(e)); }
  };
}

// ---------- navigáció ----------
let currentView = null;
function go(view) {
  document.querySelectorAll('nav button').forEach((b) => b.classList.toggle('active', b.dataset.view === view));
  if (live && live.view !== view) stopLive(true);
  currentView = view;
  window.scrollTo(0, 0);
  ({ today: viewToday, live: viewLive, progress: viewProgress, settings: viewSettings })[view]();
}
document.querySelectorAll('nav button').forEach((b) => (b.onclick = () => go(b.dataset.view)));

async function boot() {
  try {
    me = await api('/api/me');
  } catch (e) {
    if (e.status === 401) return viewLogin();
    app.innerHTML = `<div class="center">Hiba: ${esc(e.message)}</div>`;
    return;
  }
  $('#top').hidden = false;
  setLevel(me.level);
  // PWA parancsikonok: /?view=live stb.
  const want = new URLSearchParams(location.search).get('view');
  if (want) history.replaceState(null, '', '/');
  go(!me.hasKey ? 'settings' : ['today', 'live', 'progress', 'settings'].includes(want) ? want : 'today');
}

// ---------- mai feladatok ----------
async function viewToday() {
  if (!me.hasKey) return go('settings');
  if (live && live.view === 'today') return; // futó beszélgetés-feladat: a nézet maradjon
  if (batch && batch.idx < batch.tasks.length) return renderTask();
  if (batch && batch.idx >= batch.tasks.length) return renderSummary();
  let prog = null;
  try { prog = await api('/api/progress'); } catch {}
  app.innerHTML = `
    <div class="card">
      <h2>Szia, ${esc(me.name)}! 👋</h2>
      ${prog ? `<p>Becsült szinted: <b>${prog.cefr}</b> (${prog.overall}/600). Ma ${prog.today}/${prog.goal} feladat kész${prog.streak ? `, ${prog.streak} napos sorozat 🔥` : ''}.</p>
      <div class="progressbar"><div style="width:${Math.min(100, (prog.today / prog.goal) * 100)}%"></div></div>` : ''}
      <p class="muted small">A feladatok minden alkalommal frissen készülnek a Gemini segítségével, a hibáid és a szinted alapján. Semmi nem tárolódik belőlük — csak az eredményed.</p>
      <button class="btn primary" id="gen">✨ Mai adag generálása</button>
    </div>`;
  $('#gen').onclick = generate;
}

async function generate() {
  app.innerHTML = `<div class="card center"><span class="spinner"></span> <span class="muted">A Gemini összeállítja a mai feladataidat…</span></div>`;
  try {
    const data = await api('/api/tasks', { method: 'POST', body: { size: 8 } });
    batch = { ...data, idx: 0, results: [] };
    ttsCache.clear();
    renderTask();
  } catch (e) {
    app.innerHTML = `<div class="card feedback bad">${esc(e.message)}</div><button class="btn" id="retry">Újra</button>`;
    $('#retry').onclick = generate;
  }
}

function header(t) {
  return `
    <div class="row small muted" style="justify-content:space-between">
      <span>Téma: <b>${esc(batch.theme)}</b></span><span>${batch.idx + 1} / ${batch.tasks.length}</span>
    </div>
    <ul class="done-list">${batch.tasks.map((_, i) => `<li class="${i < batch.results.length ? (batch.results[i] == null ? 'skip' : batch.results[i] >= 0.6 ? 'ok' : 'bad') : i === batch.idx ? 'cur' : ''}"></li>`).join('')}</ul>
    <div class="card" id="task">
      <div class="task-head">
        <span class="chip s-${t.skill}">${SKILL_HU[t.skill]} · ${TYPE_HU[t.type]}</span>
        <span class="small muted">${cefr(t.difficulty)}</span>
      </div>
      <p class="muted">${esc(t.instruction_hu || '')}</p>
      <div id="body"></div>
      <div id="fb"></div>
    </div>`;
}

function renderTask() {
  const t = batch.tasks[batch.idx];
  app.innerHTML = header(t);
  const body = $('#body');
  ({ mcq: renderMcq, gap: renderGap, translate: renderTranslate, listening: renderListening, speaking: renderSpeaking, conversation: renderConversation })[t.type](t, body);
}

function deltaText(change) {
  if (!change) return '';
  const d = change.after - change.before;
  return `<span class="delta">${SKILL_HU[change.skill]}: ${change.before} → ${change.after} (${d >= 0 ? '+' : ''}${d})</span>`;
}

function showFeedback(score, html, res) {
  batch.results.push(score);
  if (res?.level) setLevel(res.level);
  $('#fb').innerHTML = `
    <div class="feedback ${score >= 0.6 ? 'ok' : 'bad'}">
      <b>${score >= 0.95 ? '✅ Helyes!' : score >= 0.6 ? '👍 Majdnem tökéletes' : '❌ Nem egészen'}</b>
      ${score < 0.95 && score > 0 ? ` <span class="muted small">(${Math.round(score * 100)}%)</span>` : ''}
      <div>${html || ''}</div>
      <div class="small" style="margin-top:6px">${deltaText(res?.change)}</div>
    </div>
    <div class="row" style="margin-top:12px"><button class="btn primary" id="next">Következő →</button></div>`;
  $('#next').onclick = () => { batch.idx++; viewToday(); window.scrollTo(0, 0); };
  if (canAutoFocus) $('#next').focus();
  else $('#fb').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

async function submitObjective(t, score, html) {
  let res = null;
  try { res = await api('/api/answer', { method: 'POST', body: { task: meta(t), score } }); } catch (e) { toast(e.message); }
  showFeedback(score, html, res);
}
const meta = (t) => ({ skill: t.skill, type: t.type, difficulty: t.difficulty, topic: t.topic });

function optionButtons(t, body, after) {
  const box = document.createElement('div');
  box.className = 'options';
  t.options.forEach((o, i) => {
    const b = document.createElement('button');
    b.className = 'opt';
    b.textContent = o;
    b.onclick = () => {
      box.querySelectorAll('button').forEach((x, j) => {
        x.disabled = true;
        if (j === t.answer_index) x.classList.add('correct');
      });
      const ok = i === t.answer_index;
      if (!ok) b.classList.add('wrong');
      after(ok);
    };
    box.appendChild(b);
  });
  body.appendChild(box);
}

function renderMcq(t, body) {
  body.innerHTML = `${t.passage ? `<div class="passage">${esc(t.passage)}</div>` : ''}<p class="question">${esc(t.question)}</p>`;
  optionButtons(t, body, (ok) => submitObjective(t, ok ? 1 : 0, esc(t.explanation_hu)));
}

const normAns = (s) => String(s).toLowerCase().replace(/[’']/g, "'").replace(/[.!?,;:"]/g, '').replace(/\s+/g, ' ').trim();

function renderGap(t, body) {
  body.innerHTML = `
    <p class="question">${esc(t.sentence).replace('___', '<b>_____</b>')}</p>
    ${t.hint ? `<p class="muted small">Segítség: ${esc(t.hint)}</p>` : ''}
    <div class="row"><input type="text" id="ans" class="grow" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="A hiányzó szó / szavak">
    <button class="btn primary" id="check">Ellenőrzés</button></div>`;
  const input = $('#ans');
  autoFocus(input);
  input.onkeydown = (e) => e.key === 'Enter' && $('#check').click();
  $('#check').onclick = async () => {
    const a = input.value.trim();
    if (!a) return;
    input.disabled = true;
    $('#check').disabled = true;
    const goods = [t.answer, ...(t.alternatives || [])].map(normAns);
    const expl = `Megoldás: <b>${esc(t.answer)}</b>. ${esc(t.explanation_hu)}`;
    if (goods.includes(normAns(a))) return submitObjective(t, 1, expl);
    // nem szó szerinti egyezés: az AI eldönti, elfogadható-e
    $('#fb').innerHTML = '<p class="muted"><span class="spinner"></span> Ellenőrzés…</p>';
    try {
      const g = await api('/api/grade', { method: 'POST', body: { task: { ...meta(t), sentence: t.sentence, answer: t.answer }, answer: a } });
      showFeedback(g.score, `${expl}<br>${esc(g.feedback_hu)}`, g);
    } catch (e) {
      submitObjective(t, 0, expl);
    }
  };
}

function renderTranslate(t, body) {
  body.innerHTML = `
    <p class="question">🇭🇺 ${esc(t.source_hu)}</p>
    <textarea id="ans" placeholder="Írd ide az angol fordítást…"></textarea>
    <div class="row" style="margin-top:8px"><button class="btn primary" id="check">Beküldés értékelésre</button></div>`;
  autoFocus($('#ans'));
  $('#check').onclick = async () => {
    const a = $('#ans').value.trim();
    if (!a) return;
    $('#check').disabled = true;
    $('#ans').disabled = true;
    $('#fb').innerHTML = '<p class="muted"><span class="spinner"></span> A Gemini értékeli a fordításod…</p>';
    try {
      const g = await api('/api/grade', { method: 'POST', body: { task: { ...meta(t), source_hu: t.source_hu, reference_en: t.reference_en }, answer: a } });
      showFeedback(g.score, gradeHtml(g, t.reference_en), g);
    } catch (e) {
      $('#fb').innerHTML = `<div class="feedback bad">${esc(e.message)}</div>`;
      $('#check').disabled = false;
      $('#ans').disabled = false;
    }
  };
}

function gradeHtml(g, reference) {
  return `
    ${g.transcript ? `<p class="small"><b>Amit hallottam:</b> “${esc(g.transcript)}”</p>` : ''}
    <p>${esc(g.feedback_hu)}</p>
    ${g.corrected_en ? `<p><b>Javítva:</b> ${esc(g.corrected_en)}</p>` : ''}
    ${reference ? `<p class="small muted">Minta: ${esc(reference)}</p>` : ''}
    ${g.mistakes?.length ? `<ul class="small">${g.mistakes.map((m) => `<li><b>${esc(m.topic)}</b> — ${esc(m.note_hu)}</li>`).join('')}</ul>` : ''}`;
}

// --- hang: Gemini TTS (tartalék: böngésző beszédszintézis) ---
async function playTts(text, speakers, btn) {
  const key = JSON.stringify([text, speakers]);
  const holder = btn.parentElement.querySelector('.audio-holder');
  if (ttsCache.has(key)) {
    holder.innerHTML = `<audio controls autoplay src="${ttsCache.get(key)}"></audio>`;
    return;
  }
  btn.disabled = true;
  const old = btn.innerHTML;
  btn.innerHTML = '<span class="spinner"></span> Hang generálása…';
  try {
    const res = await api('/api/tts', { method: 'POST', body: { text, speakers }, raw: true });
    const url = URL.createObjectURL(await res.blob());
    ttsCache.set(key, url);
    holder.innerHTML = `<audio controls autoplay src="${url}"></audio>`;
  } catch (e) {
    holder.innerHTML = `<div class="feedback bad small">Gemini felolvasás hiba${e.status ? ` (${e.status})` : ''}: ${esc(e.message)}<br>
      Modell: <code>${esc(me.settings.ttsModel)}</code> — próbáld a „🧪 Modellek tesztelése” gombot. Addig a böngésző saját hangja olvas fel.</div>`;
    speakFallback(text);
  } finally {
    btn.disabled = false;
    btn.innerHTML = old;
  }
}
function speakFallback(text) {
  if (!('speechSynthesis' in window)) return;
  speechSynthesis.cancel();
  for (const line of text.split('\n')) {
    const u = new SpeechSynthesisUtterance(line.replace(/^[A-Z]:\s*/, ''));
    u.lang = 'en-GB';
    u.rate = 0.92;
    speechSynthesis.speak(u);
  }
}

function renderListening(t, body) {
  body.innerHTML = `
    <div><button class="btn" id="play">🔊 Meghallgatom</button><div class="audio-holder"></div></div>
    <p class="question">${esc(t.question)}</p>`;
  $('#play').onclick = (e) => playTts(t.script, t.speakers || [], e.currentTarget);
  optionButtons(t, body, (ok) =>
    submitObjective(t, ok ? 1 : 0, `${esc(t.explanation_hu)}<details style="margin-top:6px"><summary>Szöveg</summary><div class="passage">${esc(t.script)}</div></details>`));
}

// --- beszéd: felvétel -> 16 kHz mono WAV -> Gemini hangértés ---
async function toWav16k(blob) {
  const buf = await blob.arrayBuffer();
  const ctx = new (window.AudioContext || window.webkitAudioContext)();
  const audio = await ctx.decodeAudioData(buf);
  ctx.close();
  const rate = 16000;
  const off = new OfflineAudioContext(1, Math.ceil(audio.duration * rate), rate);
  const src = off.createBufferSource();
  src.buffer = audio;
  src.connect(off.destination);
  src.start();
  const out = (await off.startRendering()).getChannelData(0);
  const ab = new ArrayBuffer(44 + out.length * 2);
  const v = new DataView(ab);
  const w = (o, s) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  w(0, 'RIFF'); v.setUint32(4, 36 + out.length * 2, true); w(8, 'WAVE'); w(12, 'fmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, rate, true);
  v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true); w(36, 'data'); v.setUint32(40, out.length * 2, true);
  for (let i = 0; i < out.length; i++) v.setInt16(44 + i * 2, Math.max(-1, Math.min(1, out[i])) * 0x7fff, true);
  return new Blob([ab], { type: 'audio/wav' });
}
const blobToB64 = (blob) => new Promise((ok) => {
  const r = new FileReader();
  r.onload = () => ok(String(r.result).split(',')[1]);
  r.readAsDataURL(blob);
});

function renderSpeaking(t, body) {
  body.innerHTML = `
    <p class="question">${t.mode === 'read_aloud' ? '📖 ' : '💬 '}${esc(t.prompt_en)}</p>
    <div class="row">
      <button class="btn primary" id="rec">🎙️ Felvétel indítása</button>
      <span id="recState" class="small muted"></span>
    </div>
    <div class="audio-holder" id="mine"></div>
    <div class="row" id="sendRow" hidden><button class="btn primary" id="send">Beküldés értékelésre</button></div>`;
  let mr = null, chunks = [], wav = null, timer = null;
  $('#rec').onclick = async () => {
    if (mr && mr.state === 'recording') return mr.stop();
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      chunks = [];
      mr = new MediaRecorder(stream);
      mr.ondataavailable = (e) => e.data.size && chunks.push(e.data);
      mr.onstop = async () => {
        clearTimeout(timer);
        stream.getTracks().forEach((x) => x.stop());
        $('#rec').textContent = '🎙️ Új felvétel';
        $('#recState').textContent = 'Feldolgozás…';
        try {
          wav = await toWav16k(new Blob(chunks, { type: mr.mimeType }));
          $('#mine').innerHTML = `<audio controls src="${URL.createObjectURL(wav)}"></audio>`;
          $('#recState').textContent = '';
          $('#sendRow').hidden = false;
        } catch (e) {
          $('#recState').textContent = 'Nem sikerült feldolgozni a felvételt: ' + e.message;
        }
      };
      mr.start();
      $('#rec').innerHTML = '⏹️ Leállítás';
      $('#recState').innerHTML = '<span class="rec"><span class="dot"></span> Felvétel… (max. 60 mp)</span>';
      timer = setTimeout(() => mr.state === 'recording' && mr.stop(), 60000);
    } catch (e) {
      toast('Nem érem el a mikrofont: ' + e.message);
    }
  };
  $('#send').onclick = async () => {
    if (!wav) return;
    $('#send').disabled = true;
    $('#rec').disabled = true;
    $('#fb').innerHTML = '<p class="muted"><span class="spinner"></span> A Gemini meghallgatja és értékeli…</p>';
    try {
      const audio = await blobToB64(wav);
      const g = await api('/api/grade/speaking', { method: 'POST', body: { task: { ...meta(t), prompt_en: t.prompt_en, mode: t.mode, instruction_hu: t.instruction_hu }, audio } });
      showFeedback(g.score, `${gradeHtml(g, t.mode === 'read_aloud' ? '' : t.sample_answer)}
        <p class="small">Kiejtés: <b>${Math.round(g.pronunciation * 100)}%</b></p>
        <div><button class="btn" id="hearSample">🔊 Minta meghallgatása</button><div class="audio-holder"></div></div>`, g);
      $('#hearSample').onclick = (e) => playTts(t.mode === 'read_aloud' ? t.prompt_en : (g.corrected_en || t.sample_answer), [], e.currentTarget);
    } catch (e) {
      $('#fb').innerHTML = `<div class="feedback bad">${esc(e.message)}</div>`;
      $('#send').disabled = false;
      $('#rec').disabled = false;
    }
  };
}

// --- élő beszélgetés mint napi feladat ---
function renderConversation(t, body) {
  body.innerHTML = `
    <div class="passage"><b>🎯 Cél:</b> ${esc(t.goal_hu || '')}</div>
    <p class="small muted">Kb. 2–3 perces élő, hangos beszélgetés az AI-jal (Gemini Live). Ha nincs mikrofonod, gépelhetsz is. A végén a Gemini értékeli a beszédedet.</p>
    <div class="row">
      <button class="btn primary" id="convStart">🎙️ Beszélgetés indítása</button>
      <button class="btn" id="convSkip">Kihagyom</button>
    </div>`;
  $('#convSkip').onclick = () => { batch.results.push(null); batch.idx++; viewToday(); };
  $('#convStart').onclick = () => startConvTask(t, body);
}

function startConvTask(t, body) {
  startLive('task', t.scenario_en, {
    container: body,
    title: '🎧 ' + (t.goal_hu || 'Beszélgetés'),
    task: true,
    onResult: (r, chatHtml) => {
      if (r.skipped) {
        body.innerHTML = `<div class="feedback bad">${esc(r.note || 'A beszélgetés nem értékelhető.')}</div>
          <div class="row" style="margin-top:10px"><button class="btn primary" id="convAgain">Újra</button><button class="btn" id="convSkip2">Kihagyom</button></div>`;
        $('#convAgain').onclick = () => startConvTask(t, body);
        $('#convSkip2').onclick = () => { batch.results.push(null); batch.idx++; viewToday(); };
        return;
      }
      body.innerHTML = '';
      showFeedback(r.score, liveResultHtml(r, chatHtml), { level: r.level, change: r.changes?.[0] });
    },
    onEnd: () => startConvTask(t, body),
  });
}

function renderSummary() {
  const n = batch.results.filter((s) => s != null).length;
  const good = batch.results.filter((s) => s != null && s >= 0.6).length;
  app.innerHTML = `
    <div class="card center">
      <h2>🎉 Kész a mai adag!</h2>
      <p>${good} / ${n} feladat sikerült.</p>
      <p>Becsült szinted most: <b>${me.level.cefr}</b> (${me.level.overall}/600)</p>
      <div class="row" style="justify-content:center">
        <button class="btn primary" id="more">Még egy adag</button>
        <button class="btn" id="prog">Haladás megtekintése</button>
      </div>
    </div>`;
  $('#more').onclick = () => { batch = null; generate(); };
  $('#prog').onclick = () => go('progress');
}

// ---------- haladás (SVG grafikonok) ----------
async function viewProgress() {
  app.innerHTML = '<div class="center"><span class="spinner"></span></div>';
  let p;
  try { p = await api('/api/progress'); } catch (e) { app.innerHTML = `<div class="card feedback bad">${esc(e.message)}</div>`; return; }
  app.innerHTML = `
    <div class="stats">
      <div class="stat"><b>${p.cefr}</b><span>becsült szint (${p.overall}/600)</span></div>
      <div class="stat"><b>${p.streak} 🔥</b><span>napos sorozat</span></div>
      <div class="stat"><b>${p.today}/${p.goal}</b><span>mai feladat</span></div>
      <div class="stat"><b>${p.accuracy == null ? '–' : Math.round(p.accuracy * 100) + '%'}</b><span>pontosság (${p.total} feladat)</span></div>
    </div>
    <div class="card"><h3>Szint alakulása</h3>${lineChart(p.snapshots)}</div>
    <div class="card"><h3>Készségek</h3>
      ${SKILLS.map((s) => `
        <div class="skillrow">
          <span class="small">${SKILL_HU[s]}</span>
          <div class="skillbar"><div style="width:${(p.skills[s].r / 600) * 100}%;background:var(--s-${s})"></div><div class="ticks">${BANDS.map(() => '<span></span>').join('')}</div></div>
          <span class="small"><b>${p.skills[s].cefr}</b> ${p.skills[s].r}</span>
        </div>`).join('')}
      <div class="skillrow small muted"><span></span><div class="row" style="flex-wrap:nowrap;gap:0">${BANDS.map((b) => `<span style="flex:1;text-align:center">${b}</span>`).join('')}</div><span></span></div>
      <p class="small muted">Megoldott feladatok: ${SKILLS.map((s) => `${SKILL_HU[s]} ${p.skills[s].n}`).join(' · ')}. Kevés feladat után a becslés még bizonytalan.</p>
    </div>
    <div class="card"><h3>Elmúlt 4 hét</h3>${barChart(p.days, p.goal)}</div>
    <div class="card"><h3>Gyenge pontok</h3>
      ${p.weak.length ? `<ul class="weak">${p.weak.map((w) => `
        <li><div class="row" style="justify-content:space-between"><span>${esc(w.topic)}</span><span class="small muted">${w.wrong}/${w.total} hibás</span></div>
        <div class="bar" style="width:${Math.max(6, w.rate * 100)}%"></div></li>`).join('')}</ul>
        <p class="small muted">A következő feladatok ezekre fókuszálnak.</p>` : '<p class="muted">Még nincs elég adat. Oldj meg néhány feladatot!</p>'}
    </div>`;
}

function lineChart(snaps) {
  if (snaps.length < 1) return '<p class="muted">Az első megoldott feladat után itt látod a fejlődésed.</p>';
  const W = 700, H = 260, L = 40, R = 12, T = 12, B = 28;
  const vals = snaps.flatMap((s) => [s.overall, ...Object.values(s.skills)]);
  const lo = Math.max(0, Math.floor((Math.min(...vals) - 30) / 100) * 100);
  const hi = Math.min(600, Math.ceil((Math.max(...vals) + 30) / 100) * 100);
  const x = (i) => L + (snaps.length === 1 ? (W - L - R) / 2 : (i / (snaps.length - 1)) * (W - L - R));
  const y = (v) => T + (1 - (v - lo) / (hi - lo)) * (H - T - B);
  let g = '';
  for (let b = lo; b < hi; b += 100) {
    g += `<rect x="${L}" y="${y(b + 100)}" width="${W - L - R}" height="${y(b) - y(b + 100)}" fill="var(--line)" opacity="${(b / 100) % 2 ? 0.35 : 0.12}"/>`;
    g += `<text x="${L - 8}" y="${(y(b) + y(b + 100)) / 2 + 4}" text-anchor="end">${cefr(b)}</text>`;
  }
  const path = (get) => snaps.map((s, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(get(s)).toFixed(1)}`).join('');
  for (const s of SKILLS) g += `<path d="${path((v) => v.skills[s])}" fill="none" stroke="var(--s-${s})" stroke-width="1.6" opacity=".75"/>`;
  g += `<path d="${path((v) => v.overall)}" fill="none" stroke="var(--text)" stroke-width="3" stroke-linejoin="round"/>`;
  snaps.forEach((s, i) => (g += `<circle cx="${x(i)}" cy="${y(s.overall)}" r="${snaps.length > 40 ? 0 : 3.5}" fill="var(--text)"><title>${s.date}: ${s.overall} (${cefr(s.overall)})</title></circle>`));
  const ticks = [0, Math.floor((snaps.length - 1) / 2), snaps.length - 1].filter((v, i, a) => a.indexOf(v) === i);
  for (const i of ticks) g += `<text x="${x(i)}" y="${H - 8}" text-anchor="middle">${snaps[i].date.slice(5).replace('-', '.')}</text>`;
  return `<svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="Szint alakulása">${g}</svg>
    <div class="legend"><span><i style="background:var(--text)"></i>Összesített</span>${SKILLS.map((s) => `<span><i style="background:var(--s-${s})"></i>${SKILL_HU[s]}</span>`).join('')}</div>`;
}

function barChart(days, goal) {
  const W = 700, H = 170, L = 28, B = 24, T = 10;
  const max = Math.max(goal, ...days.map((d) => d.count), 1);
  const bw = (W - L) / days.length;
  const y = (v) => T + (1 - v / max) * (H - T - B);
  let g = `<line x1="${L}" x2="${W}" y1="${y(goal)}" y2="${y(goal)}" stroke="var(--brand)" stroke-dasharray="4 4"/>
    <text x="${L - 4}" y="${y(goal) + 4}" text-anchor="end">${goal}</text>`;
  days.forEach((d, i) => {
    const h = H - B - y(d.count);
    const color = d.accuracy == null ? 'var(--line)' : d.accuracy >= 0.75 ? 'var(--ok)' : d.accuracy >= 0.5 ? 'var(--warn)' : 'var(--bad)';
    g += `<rect x="${L + i * bw + 2}" y="${y(d.count)}" width="${bw - 4}" height="${Math.max(0, h)}" rx="3" fill="${color}"><title>${d.date}: ${d.count} feladat${d.accuracy == null ? '' : `, ${Math.round(d.accuracy * 100)}% pontosság`}</title></rect>`;
    if (i % 7 === 6 || i === days.length - 1) g += `<text x="${L + i * bw + bw / 2}" y="${H - 6}" text-anchor="middle">${d.date.slice(5).replace('-', '.')}</text>`;
  });
  return `<svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="Napi feladatok">${g}</svg>
    <div class="legend"><span><i style="background:var(--ok)"></i>≥75% pontosság</span><span><i style="background:var(--warn)"></i>50–75%</span><span><i style="background:var(--bad)"></i>&lt;50%</span><span><i style="background:var(--brand)"></i>napi cél</span></div>`;
}

// ---------- beállítások ----------
async function viewSettings() {
  const s = me.settings;
  app.innerHTML = `
    <div class="card">
      <h3>Gemini API kulcs</h3>
      ${me.hasKey ? '<p>✅ Kulcs elmentve (titkosítva a szerveren).</p>' : '<p>A feladatok generálásához saját Gemini API kulcs kell. Ingyen kérhetsz egyet: <a href="https://aistudio.google.com/apikey" target="_blank" rel="noopener">aistudio.google.com/apikey</a></p>'}
      <div class="row"><input type="password" id="key" class="grow" placeholder="${me.hasKey ? 'Új kulcs megadása…' : 'AQ.… vagy AIza…'}" autocomplete="off">
      <button class="btn primary" id="saveKey">Mentés</button>
      ${me.hasKey ? '<button class="btn danger" id="delKey">Törlés</button>' : ''}</div>
    </div>
    ${me.hasKey ? `
    ${Object.entries(me.providers || {}).map(([p, P]) => `
    <div class="card">
      <h3>${esc(P.name)} kulcs <span class="small muted">(opcionális)</span></h3>
      <p class="small muted">${esc(P.note)} Szöveges feladatokhoz és értékeléshez. Kulcs: <a href="${esc(P.keyUrl)}" target="_blank" rel="noopener">${esc(P.keyUrl.replace(/^https:\/\//, ''))}</a></p>
      ${P.hasKey ? `<p>✅ Kulcs elmentve · modell: <code>${esc(P.model || '?')}</code></p>` : ''}
      <div class="row"><input type="password" id="pk-${p}" class="grow" placeholder="${P.hasKey ? 'Új kulcs…' : esc(P.placeholder)}" autocomplete="off">
      <button class="btn primary" data-savep="${p}">Mentés</button>
      ${P.hasKey ? `<button class="btn danger" data-delp="${p}">Törlés</button>` : ''}</div>
    </div>`).join('')}
    <div class="card">
      <h3>Modellek és hang</h3>
      <div class="row" style="justify-content:space-between">
        <span class="small muted">${s.modelTestAt ? 'Utolsó modell-teszt: ' + new Date(s.modelTestAt).toLocaleString('hu-HU') : 'Még nem futott modell-teszt.'}</span>
        <button class="btn" id="testModels">🧪 Modellek tesztelése</button>
      </div>
      <div id="testReport"></div>
      <label for="textModel">Gemini szöveges modell (feladatgenerálás, értékelés, beszédértés)</label>
      <select id="textModel"><option>${esc(s.textModel)}</option></select>
      <p class="small muted" style="margin:4px 0 0">Tartalékok: ${esc((s.textFallbacks || []).join(' → ') || '—')}</p>
      ${extProviders().map(([p, P]) => `
      <label for="model-${p}">${esc(P.name)} modell</label>
      <select id="model-${p}"><option>${esc(P.model || '')}</option></select>`).join('')}
      ${extProviders().length ? `
      <label for="textProvider">Elsődleges szöveges modell</label>
      <select id="textProvider">
        <option value="gemini" ${(s.textProvider || 'gemini') === 'gemini' ? 'selected' : ''}>Gemini (tartalék: ${esc(extProviders().map(([, P]) => P.name).join(', '))}, majd Gemma)</option>
        ${extProviders().map(([p, P]) => `<option value="${p}" ${s.textProvider === p ? 'selected' : ''}>${esc(P.name)} (tartalék: Gemini, majd a többi)</option>`).join('')}
      </select>
      <p class="small muted" style="margin:4px 0 0">A beszédértékelés (hangfelvétel) mindig Geminivel megy.</p>` : ''}
      <label for="ttsModel">Hangmodell (felolvasás)</label>
      <select id="ttsModel"><option>${esc(s.ttsModel)}</option></select>
      <label for="liveModel">Live modell (élő beszélgetés)</label>
      <select id="liveModel"><option>${esc(s.liveModel || '')}</option></select>
      <label for="ttsProvider">Felolvasás</label>
      <select id="ttsProvider">
        <option value="live" ${(s.ttsProvider || 'live') === 'live' ? 'selected' : ''}>Live modellel (ajánlott, bőkezűbb keret) – tartalék: TTS</option>
        <option value="tts" ${s.ttsProvider === 'tts' ? 'selected' : ''}>TTS modellel (gyorsabb, kéthangú párbeszéd) – tartalék: Live</option>
      </select>
      <label for="voice">Hang</label>
      <div class="row"><select id="voice" class="grow">${me.voices.map((v) => `<option ${v === s.voice ? 'selected' : ''}>${v}</option>`).join('')}</select>
      <button class="btn" id="testVoice">🔊 Próba</button><div class="audio-holder" style="width:100%"></div></div>
      <label for="goal">Napi cél (feladat)</label>
      <input type="number" id="goal" min="3" max="50" value="${s.dailyGoal}">
      <div class="row" style="margin-top:12px"><button class="btn primary" id="saveSettings">Mentés</button></div>
    </div>` : ''}
    ${installCard()}
    <div class="card">
      <h3>Fiók: ${esc(me.name)}</h3>
      <p class="small muted">${me.passkeys.length} passkey: ${me.passkeys.map((p) => esc(shortUa(p.device))).join(', ')}</p>
      <div class="row">
        <button class="btn" id="addPk">➕ Passkey hozzáadása (másik eszköz)</button>
        <button class="btn" id="logout">Kijelentkezés</button>
      </div>
      <div class="row" style="margin-top:12px">
        <button class="btn danger" id="reset">Haladás nullázása</button>
        <button class="btn danger" id="delAcc">Fiók törlése</button>
      </div>
    </div>
    <p class="small muted center" style="padding:6px 0">Lépcsőfok Lite · verzió <code>${esc(me.version || '?')}</code></p>`;
  $('#saveKey').onclick = async () => {
    const key = $('#key').value.trim();
    if (!key) return;
    $('#saveKey').disabled = true;
    try {
      $('#saveKey').innerHTML = '<span class="spinner"></span> Kulcs és modellek tesztelése…';
      const r = await api('/api/key', { method: 'PUT', body: { key } });
      me = await api('/api/me');
      viewSettings();
      if (r.test) showTestReport(r.test);
      toast('Kulcs elmentve, a legjobb elérhető modellek kiválasztva.');
    } catch (e) { toast(e.message, 7000); $('#saveKey').disabled = false; }
  };
  app.querySelectorAll('[data-savep]').forEach((b) => (b.onclick = async () => {
    const p = b.dataset.savep;
    const key = $(`#pk-${p}`).value.trim();
    if (!key) return;
    b.disabled = true;
    b.innerHTML = '<span class="spinner"></span> Tesztelés…';
    try {
      const r = await api(`/api/provider-key/${p}`, { method: 'PUT', body: { key } });
      me = await api('/api/me');
      viewSettings();
      toast(`${me.providers[p].name} kulcs elmentve, modell: ${r.model}`);
    } catch (e) { toast(e.message, 9000); b.disabled = false; b.textContent = 'Mentés'; }
  }));
  app.querySelectorAll('[data-delp]').forEach((b) => (b.onclick = async () => {
    const p = b.dataset.delp;
    if (!confirm(`Biztosan törlöd a(z) ${me.providers[p].name} kulcsot?`)) return;
    await api(`/api/provider-key/${p}`, { method: 'DELETE' });
    me = await api('/api/me');
    viewSettings();
  }));
  if ($('#delKey')) $('#delKey').onclick = async () => {
    if (!confirm('Biztosan törlöd a kulcsot?')) return;
    await api('/api/key', { method: 'DELETE' });
    me = await api('/api/me');
    viewSettings();
  };
  if (me.hasKey) {
    api('/api/models').then((m) => {
      const fill = (sel, list, cur) => {
        sel.innerHTML = list.map((x) => `<option value="${esc(x.id)}" ${x.id === cur ? 'selected' : ''}>${esc(x.id)}</option>`).join('');
        if (!list.some((x) => x.id === cur)) sel.insertAdjacentHTML('afterbegin', `<option selected>${esc(cur)}</option>`);
      };
      fill($('#textModel'), m.text, s.textModel);
      fill($('#ttsModel'), m.tts, s.ttsModel);
      fill($('#liveModel'), m.live, s.liveModel || '');
      for (const [p, P] of extProviders()) if ($(`#model-${p}`) && m[p]?.length) fill($(`#model-${p}`), m[p], P.model || '');
    }).catch(() => {});
    $('#testModels').onclick = async () => {
      const b = $('#testModels');
      b.disabled = true;
      b.innerHTML = '<span class="spinner"></span> Tesztelés…';
      try {
        const r = await api('/api/models/test', { method: 'POST', body: {} });
        me = await api('/api/me');
        viewSettings();
        showTestReport(r);
      } catch (e) { toast(e.message, 7000); b.disabled = false; b.textContent = '🧪 Modellek tesztelése'; }
    };
    const collect = () => ({ textModel: $('#textModel').value, textProvider: $('#textProvider')?.value,
      ...Object.fromEntries(extProviders().map(([p]) => [`${p}Model`, $(`#model-${p}`)?.value])), ttsModel: $('#ttsModel').value, liveModel: $('#liveModel').value, ttsProvider: $('#ttsProvider').value, voice: $('#voice').value, dailyGoal: $('#goal').value });
    $('#saveSettings').onclick = async () => {
      try {
        const r = await api('/api/settings', { method: 'PUT', body: collect() });
        me.settings = r.settings;
        toast('Beállítások elmentve.');
      } catch (e) { toast(e.message); }
    };
    $('#testVoice').onclick = async (e) => {
      const btn = e.currentTarget; // await után az e.currentTarget már null
      await api('/api/settings', { method: 'PUT', body: collect() }).then((r) => (me.settings = r.settings)).catch(() => {});
      ttsCache.clear();
      playTts("Hello! Let's practise some English together today.", [], btn);
    };
  }
  if ($('#installBtn')) $('#installBtn').onclick = async () => {
    if (!installPrompt) return;
    installPrompt.prompt();
    const { outcome } = await installPrompt.userChoice;
    installPrompt = null;
    if (outcome === 'accepted') toast('Telepítve! Megtalálod a kezdőképernyőn.');
    viewSettings();
  };
  $('#addPk').onclick = async () => {
    try { await passkeyRegister(); me = await api('/api/me'); toast('Új passkey hozzáadva.'); viewSettings(); } catch (e) { toast(passkeyError(e)); }
  };
  $('#logout').onclick = async () => { await api('/api/auth/logout', { method: 'POST' }); me = null; batch = null; viewLogin(); };
  $('#reset').onclick = async () => {
    if (!confirm('A szintbecslés és az összes eredmény törlődik. Folytatod?')) return;
    await api('/api/reset-progress', { method: 'POST' });
    me = await api('/api/me');
    setLevel(me.level);
    toast('Haladás nullázva.');
  };
  $('#delAcc').onclick = async () => {
    if (!confirm('A fiók és minden adata véglegesen törlődik. Biztos?')) return;
    await api('/api/account', { method: 'DELETE' });
    me = null; batch = null; viewLogin();
  };
}
const KIND_HU = { text: 'Szöveg', gemma: 'Gemma (tartalék)', groq: 'Groq', meta: 'Meta AI', tts: 'Felolvasás', live: 'Live' };
// a felhasználó által kulccsal beállított külső szöveges szolgáltatók: [[id, {name, model, …}], …]
const extProviders = () => Object.entries(me?.providers || {}).filter(([, P]) => P.hasKey);
function showTestReport(t) {
  const box = $('#testReport');
  if (!box) return;
  if (t.error) { box.innerHTML = `<div class="feedback bad small">A modell-teszt nem futott le: ${esc(t.error)}</div>`; return; }
  const row = (r) => `<tr><td>${KIND_HU[r.kind]}</td><td><code>${esc(r.id)}</code></td><td>${r.ok ? `✅ ${r.ms} ms` : `❌ <span class="muted">${esc(r.error)}</span>`}</td></tr>`;
  const missing = ['text', 'tts', 'live'].filter((k) => !t.pick[k]);
  box.innerHTML = `
    <div class="feedback ${missing.length ? 'bad' : 'ok'} small">
      <b>Kiválasztva (a legmagasabb működő):</b>
      ${['text', 'tts', 'live'].map((k) => `${KIND_HU[k]}: <code>${esc(t.pick[k] || '—')}</code>`).join(' · ')}
      ${missing.length ? `<br>Nem találtam működő modellt: ${missing.map((k) => KIND_HU[k]).join(', ')}.` : ''}
      <details style="margin-top:6px"><summary>Teszt részletei (${t.report.length} próba; elérhető: ${t.counts.text} szöveg, ${t.counts.tts} TTS, ${t.counts.live} Live)</summary>
        <table class="report">${t.report.map(row).join('')}</table></details>
    </div>`;
}

function shortUa(ua = '') {
  const os = /Android/.test(ua) ? 'Android' : /iPhone|iPad/.test(ua) ? 'iOS' : /Mac OS/.test(ua) ? 'macOS' : /Windows/.test(ua) ? 'Windows' : /Linux/.test(ua) ? 'Linux' : 'eszköz';
  const br = /Edg\//.test(ua) ? 'Edge' : /Firefox/.test(ua) ? 'Firefox' : /Chrome/.test(ua) ? 'Chrome' : /Safari/.test(ua) ? 'Safari' : '';
  return `${os}${br ? ' / ' + br : ''}`;
}

// ---------- élő beszélgetés (Gemini Live) ----------
const SCEN_HU = {
  theme: '🎯 A nap témája', free: '💬 Szabad beszélgetés', restaurant: '🍽️ Étteremben', interview: '💼 Állásinterjú',
  doctor: '🩺 Orvosnál', airport: '✈️ Reptéren', shop: '🛍️ Termék visszavitele', opinion: '🤔 Véleménycsere', custom: '✏️ Saját téma',
};
let live = null; // { ws, ctxIn, ctxOut, stream, node, nextTime, sources, muted, started, timer }

const WORKLET = `
class Down extends AudioWorkletProcessor {
  constructor() { super(); this.ratio = sampleRate / 16000; this.pos = 0; this.out = new Int16Array(1600); this.n = 0; }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (ch) {
      while (this.pos < ch.length) {
        const v = Math.max(-1, Math.min(1, ch[Math.floor(this.pos)]));
        this.out[this.n++] = v * 0x7fff;
        if (this.n === this.out.length) { this.port.postMessage(this.out.buffer.slice(0)); this.n = 0; }
        this.pos += this.ratio;
      }
      this.pos -= ch.length;
    }
    return true;
  }
}
registerProcessor('down16k', Down);`;

const abToB64 = (ab) => {
  const u = new Uint8Array(ab);
  let s = '';
  for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000));
  return btoa(s);
};

function viewLive() {
  if (!me.hasKey) return go('settings');
  if (live) return; // már fut, a nézet maradjon
  const s = me.settings;
  app.innerHTML = `
    <div class="card">
      <h2>🎧 Élő beszélgetés</h2>
      <p class="muted">Valós idejű hangos beszélgetés egy AI tanárral (Gemini Live). A szintedhez igazodik, és a gyenge pontjaidat is gyakoroltatja.
      A végén értékelést kapsz, ami beszámít a szintbecslésbe. A beszélgetés szövegét nem tároljuk.</p>
      ${s.liveModel ? `<p class="small muted">Modell: <code>${esc(s.liveModel)}</code> · Hang: ${esc(s.voice)}</p>` : '<div class="feedback bad">Nincs Live modell kiválasztva. Futtasd a modell-tesztet a Beállításokban.</div>'}
      <label>Helyzet</label>
      <div class="scen">${me.scenarios.concat('custom').map((k, i) => `<button class="opt ${i === 0 ? 'sel' : ''}" data-k="${k}">${SCEN_HU[k] || k}</button>`).join('')}</div>
      <input type="text" id="custom" placeholder="pl. Bérelek egy autót Skóciában" hidden maxlength="200" style="margin-top:8px">
      <p class="small muted">Tipp: használj fülhallgatót, így a tanár hangja nem kerül vissza a mikrofonba.</p>
      <button class="btn primary" id="startLive" ${s.liveModel ? '' : 'disabled'}>🎙️ Beszélgetés indítása</button>
    </div>`;
  let scen = me.scenarios[0];
  app.querySelectorAll('.scen .opt').forEach((b) => (b.onclick = () => {
    app.querySelectorAll('.scen .opt').forEach((x) => x.classList.remove('sel'));
    b.classList.add('sel');
    scen = b.dataset.k;
    $('#custom').hidden = scen !== 'custom';
    if (scen === 'custom') autoFocus($('#custom'));
  }));
  $('#startLive').onclick = () => startLive(scen, $('#custom').value.trim());
}

async function startLive(scenario, custom, opts = {}) {
  if (scenario === 'custom' && !custom) return toast('Írd be a saját témát.');
  const box = opts.container || app;
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 } });
  } catch (e) {
    stream = null;
    toast('Nincs mikrofon-hozzáférés (' + e.message + '), gépeléssel folytatjuk — a tanár hangosan válaszol.', 7000);
  }

  box.innerHTML = `
    <div class="${opts.container ? '' : 'card'} live-box">
      <div class="row" style="justify-content:space-between;flex-wrap:nowrap">
        <h3 style="margin:0">${esc(opts.title || '🎧 ' + (SCEN_HU[scenario] || scenario))}</h3>
        <span class="small muted" id="liveClock">0:00</span>
      </div>
      <p id="liveState" class="small muted"><span class="spinner"></span> Kapcsolódás a Gemini Live-hoz…</p>
      <div class="meter"><div id="lvlMeter"></div></div>
      <div id="chat" class="chat"></div>
      <div class="live-controls">
        <input type="text" id="liveText" placeholder="…vagy írj ide (Enter)" autocomplete="off" enterkeyhint="send">
        <div class="row">
          <button class="btn" id="mute">🔇 Némítás</button>
          <button class="btn primary grow" id="finish">✅ Befejezés és értékelés</button>
        </div>
      </div>
    </div>`;

  const ctxIn = new AudioContext();
  const ctxOut = new AudioContext();
  let node = null;
  if (stream) {
    await ctxIn.audioWorklet.addModule(URL.createObjectURL(new Blob([WORKLET], { type: 'application/javascript' })));
    node = new AudioWorkletNode(ctxIn, 'down16k');
    ctxIn.createMediaStreamSource(stream).connect(node);
  }
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  const ws = new WebSocket(`${proto}://${location.host}/api/live?scenario=${encodeURIComponent(scenario)}&custom=${encodeURIComponent(custom || '')}${opts.task ? '&mode=task' : ''}`);
  live = { ws, ctxIn, ctxOut, stream, node, nextTime: 0, sources: [], muted: false, ready: false, started: Date.now(), cur: { user: null, tutor: null }, opts, view: currentView };

  live.timer = setInterval(() => {
    const sec = Math.floor((Date.now() - live.started) / 1000);
    const el = $('#liveClock');
    if (el) el.textContent = `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`;
  }, 1000);

  if (node) node.port.onmessage = (e) => {
    if (!live?.ready || live.muted || ws.readyState !== 1) return;
    const pcm = new Int16Array(e.data);
    let peak = 0;
    for (let i = 0; i < pcm.length; i += 16) peak = Math.max(peak, Math.abs(pcm[i]));
    const m = $('#lvlMeter');
    if (m) m.style.width = Math.min(100, (peak / 32767) * 160) + '%';
    ws.send(JSON.stringify({ realtimeInput: { audio: { data: abToB64(e.data), mimeType: 'audio/pcm;rate=16000' } } }));
  };

  ws.onmessage = async (ev) => {
    const raw = typeof ev.data === 'string' ? ev.data : await ev.data.text();
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    handleLiveMsg(msg);
  };
  ws.onclose = () => { if (live && !live.result) { stopLive(); } };
  ws.onerror = () => toast('Megszakadt a kapcsolat a szerverrel.');

  $('#mute').onclick = () => {
    live.muted = !live.muted;
    $('#mute').textContent = live.muted ? '🎙️ Mikrofon be' : '🔇 Némítás';
    if (live.muted) ws.send(JSON.stringify({ realtimeInput: { audioStreamEnd: true } }));
  };
  $('#liveText').onkeydown = (e) => {
    if (e.key !== 'Enter' || !e.target.value.trim() || !live?.ready) return;
    const t = e.target.value.trim();
    e.target.value = '';
    bubble('user', t, true);
    ws.send(JSON.stringify({ realtimeInput: { text: t } }));
  };
  $('#finish').onclick = () => {
    if (ws.readyState !== 1) return;
    $('#finish').disabled = true;
    live.ready = false;
    flushAudio();
    ws.send(JSON.stringify({ type: 'finish' }));
    $('#liveState').innerHTML = '<span class="spinner"></span> Lezárás…';
  };
}

function bubble(who, text, standalone = false) {
  const chat = $('#chat');
  if (!chat || !text) return;
  let el = standalone ? null : live.cur[who];
  if (!el) {
    el = document.createElement('div');
    el.className = `msg ${who}`;
    chat.appendChild(el);
    if (!standalone) live.cur[who] = el;
  }
  el.textContent += text;
  chat.scrollTop = chat.scrollHeight;
}

function playPcm(b64, rate = 24000) {
  const bin = atob(b64);
  const n = bin.length >> 1;
  const buf = live.ctxOut.createBuffer(1, n, rate);
  const ch = buf.getChannelData(0);
  for (let i = 0; i < n; i++) {
    let v = bin.charCodeAt(i * 2) | (bin.charCodeAt(i * 2 + 1) << 8);
    if (v >= 0x8000) v -= 0x10000;
    ch[i] = v / 0x8000;
  }
  const s = live.ctxOut.createBufferSource();
  s.buffer = buf;
  s.connect(live.ctxOut.destination);
  const t = Math.max(live.ctxOut.currentTime + 0.03, live.nextTime);
  s.start(t);
  live.nextTime = t + buf.duration;
  live.sources.push(s);
  s.onended = () => (live.sources = live.sources.filter((x) => x !== s));
}
function flushAudio() {
  if (!live) return;
  live.sources.forEach((s) => { try { s.stop(); } catch {} });
  live.sources = [];
  live.nextTime = 0;
}

function handleLiveMsg(msg) {
  if (!live) return;
  if (msg.type === 'ready') {
    live.ready = true;
    live.ctxOut.resume();
    $('#liveState').innerHTML = `<span class="rec"><span class="dot"></span> Élő — beszélj nyugodtan angolul</span> <span class="muted">(${esc(msg.model)})</span>`;
    return;
  }
  if (msg.type === 'error') { toast(msg.error, 9000); $('#liveState').textContent = msg.error; return; }
  if (msg.type === 'goaway') { toast('A Gemini hamarosan lezárja a munkamenetet.'); return; }
  if (msg.type === 'grading') { $('#liveState').innerHTML = '<span class="spinner"></span> A Gemini értékeli a beszélgetést…'; return; }
  if (msg.type === 'result') {
    live.result = msg;
    const chatHtml = $('#chat')?.innerHTML || '';
    const { onResult } = live.opts;
    stopLive();
    if (onResult) onResult(msg, chatHtml);
    else showLiveResult(msg, chatHtml);
    return;
  }
  const sc = msg.serverContent;
  if (!sc) return;
  if (sc.interrupted) { flushAudio(); live.cur.tutor = null; }
  for (const p of sc.modelTurn?.parts || []) {
    if (p.inlineData?.data && /audio/.test(p.inlineData.mimeType || 'audio')) {
      const rate = Number(((p.inlineData.mimeType || '').match(/rate=(\d+)/) || [])[1]) || 24000;
      playPcm(p.inlineData.data, rate);
    }
  }
  if (sc.inputTranscription?.text) { live.cur.tutor = null; bubble('user', sc.inputTranscription.text); }
  if (sc.outputTranscription?.text) { live.cur.user = null; bubble('tutor', sc.outputTranscription.text); }
  if (sc.turnComplete) { live.cur.user = null; live.cur.tutor = null; }
}

function stopLive(silent = false) {
  if (!live) return;
  const l = live;
  live = null;
  clearInterval(l.timer);
  try { l.node?.disconnect(); } catch {}
  l.stream?.getTracks().forEach((t) => t.stop());
  l.ctxIn.close().catch(() => {});
  setTimeout(() => l.ctxOut.close().catch(() => {}), silent ? 0 : 500);
  if (l.ws.readyState <= 1) l.ws.close();
  if (!silent && !l.result) {
    const st = $('#liveState');
    if (st) st.textContent = 'A beszélgetés véget ért.';
    const f = $('#finish');
    if (f) { f.disabled = false; f.textContent = l.opts.task ? 'Újrakezdés' : 'Új beszélgetés'; f.onclick = () => (l.opts.onEnd ? l.opts.onEnd() : viewLive()); }
  }
}

function liveResultHtml(r, chatHtml) {
  const pct = (v) => Math.round(v * 100) + '%';
  return `${r.note ? `<p class="small muted">${esc(r.note)}</p>` : ''}
        <div class="stats">
          <div class="stat"><b>${r.estimated.cefr}</b><span>mutatott beszédszint (${r.estimated.value})</span></div>
          <div class="stat"><b>${pct(r.score)}</b><span>összteljesítmény</span></div>
          <div class="stat"><b>${pct(r.grammar)}</b><span>nyelvtan</span></div>
          <div class="stat"><b>${pct(r.vocabulary)}</b><span>szókincs</span></div>
          <div class="stat"><b>${pct(r.fluency)}</b><span>folyékonyság</span></div>
        </div>
        <p style="margin-top:14px">${esc(r.feedback_hu)}</p>
        ${r.highlights.length ? `<h3>Így lett volna jobb</h3><ul>${r.highlights.map((h) => `<li><s class="muted">${esc(h.said)}</s> → <b>${esc(h.better)}</b><br><span class="small muted">${esc(h.note_hu)}</span></li>`).join('')}</ul>` : ''}
        <p class="small">${(r.changes || []).slice(1).map(deltaText).join('<br>')}</p>
        ${chatHtml ? `<details><summary>Átirat (nem mentjük el)</summary><div class="chat">${chatHtml}</div></details>` : ''}`;
}

function showLiveResult(r, chatHtml) {
  if (r.level) setLevel(r.level);
  app.innerHTML = r.skipped
    ? `<div class="card"><h3>Beszélgetés vége</h3><p>${esc(r.note || '')}</p><button class="btn primary" id="again">Új beszélgetés</button></div>`
    : `<div class="card"><h2>🎉 Beszélgetés értékelése</h2>${liveResultHtml(r, chatHtml)}
        <p class="small">${deltaText(r.changes?.[0])}</p>
        <button class="btn primary" id="again">Új beszélgetés</button></div>`;
  $('#again').onclick = () => viewLive();
}

// ---------- PWA ----------
let installPrompt = null;
const isStandalone = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
const isIOS = () => /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  installPrompt = e;
  if (currentView === 'settings') viewSettings();
});
window.addEventListener('appinstalled', () => { installPrompt = null; });
if ('serviceWorker' in navigator && window.isSecureContext) {
  navigator.serviceWorker.register('/sw.js').catch(() => {});
}

function installCard() {
  if (isStandalone()) return '';
  let body;
  if (installPrompt) {
    body = `<p class="small muted">Telepítsd alkalmazásként: saját ikon a kezdőképernyőn, teljes képernyő, böngészősáv nélkül.</p>
      <button class="btn primary" id="installBtn">📲 Telepítés</button>`;
  } else if (isIOS()) {
    body = `<p class="small">iPhone / iPad: Safariban koppints a <b>Megosztás</b> gombra (□↑), majd <b>„Főképernyőhöz adás”</b>.</p>`;
  } else {
    body = `<p class="small muted">Androidon (Chrome): ⋮ menü → <b>„Alkalmazás telepítése”</b> / „Hozzáadás a kezdőképernyőhöz”.
      Számítógépen a címsor jobb oldalán lévő telepítés ikonnal. (A telepítéshez HTTPS kell.)</p>`;
  }
  return `<div class="card"><div class="install-hint"><img src="/icons/icon-192.png" alt=""><div><h3 style="margin:0">Lépcsőfok alkalmazás</h3>${body}</div></div></div>`;
}

// ---------- frissítés-figyelő: ha a szerveren új verzió fut, banner kér frissítést ----------
const LOADED_VERSION = new URL(import.meta.url).searchParams.get('v');
let updateShown = false;
async function checkForUpdate() {
  if (updateShown || !LOADED_VERSION || !navigator.onLine) return;
  try {
    const r = await fetch('/api/version', { cache: 'no-store' });
    const { version } = await r.json();
    if (version && version !== LOADED_VERSION) showUpdateBanner(version);
  } catch {}
}
function showUpdateBanner(version) {
  updateShown = true;
  const b = document.createElement('div');
  b.className = 'update-banner';
  b.setAttribute('role', 'status');
  b.innerHTML = `<span>🔄 Új verzió érhető el <code>${esc(version)}</code></span>
    <button class="btn primary" id="doUpdate">Frissítés</button><button class="btn" id="laterUpdate" aria-label="Később">✕</button>`;
  document.body.appendChild(b);
  $('#doUpdate').onclick = async () => {
    if (live) { if (!confirm('Folyamatban lévő beszélgetés megszakad. Frissítesz?')) return; }
    else if (batch && batch.idx < batch.tasks.length && batch.idx > 0 && !confirm('A megkezdett feladatsor elvész (az eredményeid megmaradnak). Frissítesz?')) return;
    try { const reg = await navigator.serviceWorker?.getRegistration(); await reg?.update(); } catch {}
    location.reload();
  };
  $('#laterUpdate').onclick = () => { b.remove(); setTimeout(() => { updateShown = false; }, 30 * 60e3); };
}
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') checkForUpdate(); });
window.addEventListener('online', checkForUpdate);
setInterval(checkForUpdate, 5 * 60e3);
setTimeout(checkForUpdate, 5000);

// mobil: gépelés közben az alsó menü elrejtése (csak a fókusz számít, a képernyőméret nem)
const isTypingField = (el) => el && el.matches && el.matches('input:not([type=button]):not([type=checkbox]):not([type=radio]), textarea');
document.addEventListener('focusin', (e) => { if (!canAutoFocus && isTypingField(e.target)) document.body.classList.add('typing'); });
document.addEventListener('focusout', () => {
  setTimeout(() => { if (!isTypingField(document.activeElement)) document.body.classList.remove('typing'); }, 0);
});
// a billentyűzet bezárásakor (pl. Vissza gomb) a mező fókuszban maradhat: a menü ekkor is jöjjön vissza.
// A rejtés csak visibility, az elrendezést nem változtatja, így nem alakulhat ki oda-vissza kapcsolgatás.
if (window.visualViewport && !canAutoFocus) {
  visualViewport.addEventListener('resize', () => {
    const kbOpen = visualViewport.height < window.innerHeight * 0.85;
    document.body.classList.toggle('typing', kbOpen && isTypingField(document.activeElement));
  });
}

boot();
