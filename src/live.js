// Élő hangos beszélgetés a Gemini Live API-val. A böngésző a szerverhez csatlakozik
// WebSocketen; a szerver tartja a Gemini kapcsolatot (a kulcs így sosem kerül a böngészőbe).
// A beszélgetés szövege csak a munkamenet memóriájában él, a végén értékelés után eldobjuk.
import { WebSocketServer, WebSocket } from 'ws';
import * as gemini from './gemini.js';
import * as store from './store.js';
import { cefr, weakTopics, recordResult, overall, normTopic } from './level.js';

const MAX_SESSION_MS = 12 * 60e3;
const MAX_TASK_MS = 6 * 60e3; // napi feladatként futó beszélgetés

export const SCENARIOS = {
  free: 'A friendly free conversation about the learner\'s day, hobbies and plans.',
  theme: null, // a nap témája
  restaurant: 'Role-play: you are a waiter in a London restaurant; the learner is a customer ordering a meal.',
  interview: 'Role-play: you are an HR interviewer; the learner is applying for a job. Ask typical interview questions.',
  doctor: 'Role-play: you are a GP doctor; the learner is a patient describing symptoms.',
  airport: 'Role-play: you are a check-in agent at an airport; the learner is a passenger (luggage, seat, delays).',
  shop: 'Role-play: you are a shop assistant; the learner wants to return a faulty product.',
  opinion: 'Discussion: ask the learner\'s opinion on an interesting everyday topic and ask follow-up "why" questions.',
};

function systemInstruction(user, scenarioText, taskMode = false) {
  const sp = Math.round(user.ratings.speaking.r);
  const weak = weakTopics(user, 5).map((w) => w.topic);
  return `You are "Lépcső", a warm, patient English speaking tutor for a Hungarian native speaker.
Learner's estimated level: overall ${cefr(overall(user))}, speaking ${cefr(sp)} (${sp}/600 where 100 points = one CEFR band).
Scenario: ${scenarioText}
Rules:
- Speak only English, adapted to the learner's level (vocabulary, speed, sentence length). Speak clearly.
- Keep your turns short (1-3 sentences) and always end with a question or prompt so the learner talks more than you.
- When the learner makes an important mistake, briefly recast it correctly in your reply ("Oh, you went there yesterday? ...") — don't lecture.
- If the learner is stuck or asks in Hungarian, give a very short hint (you may use one Hungarian word), then continue in English.
${weak.length ? `- Naturally create chances to practise these weak points: ${weak.join(', ')}.` : ''}
- Start right away: greet the learner briefly and open the scenario.${taskMode ? `
- This is a short graded speaking task (about 2-3 minutes). When the learner has reached the goal, or after about 8 exchanges, wrap up politely in one sentence and say goodbye.` : ''}`;
}

async function gradeConversation(key, model, user, lines) {
  const transcript = lines.map((l) => `${l.who === 'user' ? 'LEARNER' : 'TUTOR'}: ${l.text}`).join('\n').slice(-12000);
  const prompt = `Assess the LEARNER's spoken English in this tutoring conversation transcript (speech-to-text, so ignore punctuation/casing).
Learner's current estimate: speaking ${cefr(user.ratings.speaking.r)} (${Math.round(user.ratings.speaking.r)}/600; 0-99 A1, 100-199 A2, 200-299 B1, 300-399 B2, 400-499 C1, 500-600 C2).
Transcript:
${transcript}

Return JSON: {"estimated_level": number 0..600 (the learner's demonstrated speaking level),
"score": 0..1 overall performance relative to the conversation difficulty,
"grammar": 0..1, "vocabulary": 0..1, "fluency": 0..1,
"feedback_hu": "3-5 sentences of encouraging, specific Hungarian feedback",
"highlights": [{"said": "what the learner said", "better": "a more correct/natural version", "note_hu": "short reason"}] (max 5, the most useful ones),
"mistakes": [{"topic": "short English grammar/vocab topic label", "note_hu": "..."}]}`;
  return gemini.generateJson(key, model, [{ text: prompt }], { temperature: 0.2 });
}

export function attachLive(server, { readSession, getScenarioTheme }) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 2 * 1024 * 1024 });

  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url, 'http://x');
    if (url.pathname !== '/api/live') return socket.destroy();
    // CSWSH védelem: csak azonos hostról
    const origin = req.headers.origin;
    if (origin && new URL(origin).host !== req.headers.host) return socket.destroy();
    const user = readSession(req);
    if (!user) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      return socket.destroy();
    }
    wss.handleUpgrade(req, socket, head, (ws) => session(ws, user, url.searchParams));
  });

  function session(client, user, params) {
    const send = (obj) => client.readyState === WebSocket.OPEN && client.send(JSON.stringify(obj));
    const key = store.decrypt(user.geminiKey);
    if (!key) {
      send({ type: 'error', error: 'Előbb add meg a Gemini API kulcsodat.' });
      return client.close();
    }
    const model = user.settings.liveModel || gemini.DEFAULT_LIVE_MODEL;
    if (!model) {
      send({ type: 'error', error: 'Nincs kiválasztott Live modell. Futtasd a modell-tesztet a Beállításokban.' });
      return client.close();
    }
    const scenarioId = params.get('scenario') || 'free';
    let scenarioText = SCENARIOS[scenarioId];
    if (scenarioId === 'theme') scenarioText = `A relaxed conversation about today's theme: "${getScenarioTheme(user)}".`;
    if (scenarioId === 'custom') scenarioText = `Role-play / topic chosen by the learner: "${String(params.get('custom') || '').slice(0, 300)}"`;
    const taskMode = params.get('mode') === 'task';
    if (scenarioId === 'task') scenarioText = String(params.get('custom') || '').slice(0, 1500) || SCENARIOS.free;
    if (!scenarioText) scenarioText = SCENARIOS.free;

    const lines = []; // {who, text}
    const addText = (who, text) => {
      if (!text) return;
      const last = lines[lines.length - 1];
      if (last && last.who === who && !last.closed) last.text += text;
      else lines.push({ who, text });
    };
    const closeTurns = () => lines.forEach((l) => (l.closed = true));

    const started = Date.now();
    let finished = false;
    const upstream = new WebSocket(gemini.liveUrl(key));
    const maxMs = taskMode ? MAX_TASK_MS : MAX_SESSION_MS;
    const timer = setTimeout(() => finish('Elérted a maximális beszélgetési időt.'), maxMs);

    upstream.on('open', () => {
      upstream.send(JSON.stringify({
        setup: {
          model: `models/${model}`,
          generationConfig: {
            responseModalities: ['AUDIO'],
            speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: user.settings.voice || 'Kore' } } },
          },
          systemInstruction: { parts: [{ text: systemInstruction(user, scenarioText, taskMode) }] },
          inputAudioTranscription: {},
          outputAudioTranscription: {},
        },
      }));
    });

    upstream.on('message', (data) => {
      const text = data.toString();
      let msg;
      try { msg = JSON.parse(text); } catch { return; }
      if (msg.setupComplete) {
        send({ type: 'ready', model, maxMs });
        // a tutor kezdjen
        upstream.send(JSON.stringify({ realtimeInput: { text: 'Hi! Please start our conversation now.' } }));
        return;
      }
      const sc = msg.serverContent;
      if (sc) {
        if (sc.inputTranscription?.text) addText('user', sc.inputTranscription.text);
        if (sc.outputTranscription?.text) addText('tutor', sc.outputTranscription.text);
        if (sc.turnComplete || sc.interrupted) closeTurns();
      }
      if (msg.goAway) send({ type: 'goaway', timeLeft: msg.goAway.timeLeft });
      // a nyers üzenetet továbbítjuk a böngészőnek (hang + feliratok)
      if (client.readyState === WebSocket.OPEN) client.send(text);
    });

    upstream.on('close', (code, reason) => {
      if (!finished) {
        const r = reason?.toString() || '';
        if (Date.now() - started < 5000 || code !== 1000) send({ type: 'error', error: `A Gemini Live kapcsolat bezárult (${code}${r ? ': ' + r : ''}).` });
        finish();
      }
    });
    upstream.on('error', (e) => send({ type: 'error', error: 'Gemini Live hiba: ' + e.message }));

    client.on('message', (data) => {
      let msg;
      try { msg = JSON.parse(data.toString()); } catch { return; }
      if (msg.type === 'finish') return finish();
      // csak a hang/szöveg bemenetet engedjük tovább
      const ri = msg.realtimeInput;
      if (ri && upstream.readyState === WebSocket.OPEN) {
        const clean = {};
        if (ri.audio?.data) clean.audio = { data: String(ri.audio.data), mimeType: 'audio/pcm;rate=16000' };
        if (typeof ri.text === 'string') {
          clean.text = ri.text.slice(0, 1000);
          // a gépelt szöveget a Gemini nem írja át, ezért mi tesszük az átiratba
          closeTurns();
          addText('user', clean.text);
          closeTurns();
        }
        if (ri.audioStreamEnd) clean.audioStreamEnd = true;
        if (Object.keys(clean).length) upstream.send(JSON.stringify({ realtimeInput: clean }));
      }
    });
    client.on('close', () => finish(null, true));

    async function finish(note, clientGone = false) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      try { upstream.close(); } catch {}
      const learnerWords = lines.filter((l) => l.who === 'user').map((l) => l.text).join(' ').trim().split(/\s+/).filter(Boolean).length;
      if (clientGone) return; // a felhasználó kilépett: nincs értékelés
      if (learnerWords < 12) {
        send({ type: 'result', skipped: true, note: note || 'Túl rövid volt a beszélgetés az értékeléshez (legalább pár mondat kell).' });
        return client.close();
      }
      send({ type: 'grading' });
      try {
        const groqKey = user.groqKey ? store.decrypt(user.groqKey) : null;
        const g = await gradeConversation({ gemini: key, groq: groqKey }, gemini.textChain(user.settings, !!groqKey), user, lines);
        const sp = user.ratings.speaking.r;
        const est = Math.max(0, Math.min(600, Number(g.estimated_level) || sp));
        // a beszélgetés a saját szinten zajlott: nehézség = becsült szint; a súly a hosszal nő
        const weight = Math.min(2.5, 0.8 + learnerWords / 120);
        const num = (v) => Math.max(0, Math.min(1, Number(v) || 0));
        const topic = normTopic(g.mistakes?.[0]?.topic || 'conversation');
        const changes = [
          recordResult(user, { skill: 'speaking', type: 'live', difficulty: (sp + est) / 2 + 20, score: num(g.score), topic, weight }),
          recordResult(user, { skill: 'grammar', type: 'live', difficulty: est, score: num(g.grammar), topic, weight: 0.5 }),
          recordResult(user, { skill: 'vocabulary', type: 'live', difficulty: est, score: num(g.vocabulary), topic: 'conversation vocabulary', weight: 0.5 }),
        ];
        for (const m of (g.mistakes || []).slice(1, 5)) {
          const tp = normTopic(m.topic);
          const tt = (user.topics[tp] ||= { wrong: 0, total: 0, last: 0 });
          tt.wrong++; tt.total++; tt.last = Date.now();
        }
        store.save();
        send({
          type: 'result', note, changes,
          level: { overall: overall(user), cefr: cefr(overall(user)) },
          estimated: { value: Math.round(est), cefr: cefr(est) },
          score: num(g.score), grammar: num(g.grammar), vocabulary: num(g.vocabulary), fluency: num(g.fluency),
          feedback_hu: String(g.feedback_hu || ''),
          highlights: Array.isArray(g.highlights) ? g.highlights.slice(0, 5) : [],
          minutes: Math.round((Date.now() - started) / 6e3) / 10,
        });
      } catch (e) {
        send({ type: 'result', skipped: true, note: 'Az értékelés nem sikerült: ' + e.message });
      }
      client.close();
    }
  }
}
