// Szintbecslés: Elo-szerű pontszám skill-enként, 0–600 skálán.
// 0–99 A1 · 100–199 A2 · 200–299 B1 · 300–399 B2 · 400–499 C1 · 500–600 C2
import { SKILLS } from './store.js';

export const BANDS = ['A1', 'A2', 'B1', 'B2', 'C1', 'C2'];
const SCALE = 70; // mekkora nehézség-különbség mellett esik ~27%-ra a siker esélye
const MAX_LOG = 3000;

export function cefr(r) {
  const i = Math.max(0, Math.min(5, Math.floor(r / 100)));
  return BANDS[i];
}

export const expected = (rating, difficulty) => 1 / (1 + Math.exp((difficulty - rating) / SCALE));

function kFactor(n) {
  if (n < 8) return 55; // eleinte gyorsan konvergál
  if (n < 30) return 32;
  if (n < 100) return 20;
  return 14;
}

export const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

export function overall(user) {
  return Math.round(SKILLS.reduce((a, s) => a + user.ratings[s].r, 0) / SKILLS.length);
}

export const today = () => new Date().toISOString().slice(0, 10);

export function normTopic(t) {
  return String(t || 'general').toLowerCase().replace(/\s+/g, ' ').trim().slice(0, 60) || 'general';
}

/** Egy megoldott feladat eredményének rögzítése. score: 0..1 */
export function recordResult(user, { skill, type, difficulty, score, topic, weight = 1 }) {
  if (!SKILLS.includes(skill)) skill = 'grammar';
  const d = clamp(Number(difficulty) || 150, 0, 600);
  const s = clamp(Number(score) || 0, 0, 1);
  const rt = user.ratings[skill];
  const before = rt.r;
  rt.r = clamp(rt.r + kFactor(rt.n) * weight * (s - expected(rt.r, d)), 0, 600);
  rt.n += 1;

  const tp = normTopic(topic);
  const tt = (user.topics[tp] ||= { wrong: 0, total: 0, last: 0 });
  tt.total += 1;
  if (s < 0.6) tt.wrong += 1;
  tt.last = Date.now();

  user.log.push({ t: Date.now(), skill, type, d: Math.round(d), s: Math.round(s * 100) / 100, topic: tp });
  if (user.log.length > MAX_LOG) user.log.splice(0, user.log.length - MAX_LOG);

  user.snapshots[today()] = {
    overall: overall(user),
    skills: Object.fromEntries(SKILLS.map((k) => [k, Math.round(user.ratings[k].r)])),
  };
  return { skill, before: Math.round(before), after: Math.round(rt.r) };
}

/** Gyenge pontok: a legtöbbet elrontott témák (időben csillapítva). */
export function weakTopics(user, limit = 8) {
  const now = Date.now();
  return Object.entries(user.topics)
    .map(([topic, v]) => {
      const ageDays = (now - v.last) / 864e5;
      const decay = Math.exp(-ageDays / 21);
      const rate = (v.wrong + 0.5) / (v.total + 1);
      return { topic, wrong: v.wrong, total: v.total, rate, weight: v.wrong * rate * decay };
    })
    .filter((x) => x.wrong > 0)
    .sort((a, b) => b.weight - a.weight)
    .slice(0, limit);
}

export function recentTopics(user, n = 40) {
  return [...new Set(user.log.slice(-n).map((l) => l.topic))];
}

export function streak(user, goal) {
  const perDay = {};
  for (const l of user.log) {
    const k = new Date(l.t).toISOString().slice(0, 10);
    perDay[k] = (perDay[k] || 0) + 1;
  }
  let count = 0;
  const d = new Date();
  // a mai nap még folyamatban lehet: ha ma nincs meg a cél, tegnaptól számolunk
  if ((perDay[d.toISOString().slice(0, 10)] || 0) < goal) d.setUTCDate(d.getUTCDate() - 1);
  for (;;) {
    const k = d.toISOString().slice(0, 10);
    if ((perDay[k] || 0) >= goal) { count++; d.setUTCDate(d.getUTCDate() - 1); } else break;
  }
  return { streak: count, perDay };
}

/** Feladat-terv a mai adaghoz: a gyengébb skillek több feladatot kapnak. */
export function planBatch(user, size = 8, { conversation = false } = {}) {
  if (conversation) size -= 1; // az utolsó helyre élő beszélgetés kerül
  const r = user.ratings;
  const avg = overall(user);
  // súly: minél gyengébb a skill az átlaghoz képest, annál több feladat
  const weights = SKILLS.map((s) => ({ s, w: 1 + Math.max(0, (avg - r[s].r) / 60) + (r[s].n < 5 ? 0.6 : 0) }));
  const base = ['grammar', 'vocabulary', 'listening', 'speaking', 'writing']; // mindegyikből legalább 1
  const slots = [...base];
  while (slots.length < size) {
    const tot = weights.reduce((a, x) => a + x.w, 0);
    let pick = Math.random() * tot;
    for (const x of weights) { pick -= x.w; if (pick <= 0) { slots.push(x.s); break; } }
  }
  const typeFor = {
    grammar: () => (Math.random() < 0.5 ? 'mcq' : 'gap'),
    vocabulary: () => (Math.random() < 0.6 ? 'mcq' : 'gap'),
    listening: () => 'listening',
    speaking: () => 'speaking',
    writing: () => 'translate',
  };
  // nehézség: a jelenlegi szint körül, enyhén felfelé húzva (tanulási zóna)
  const plan = shuffle(slots).map((skill) => ({
    skill,
    type: typeFor[skill](),
    difficulty: Math.round(clamp(r[skill].r + 15 + (Math.random() * 80 - 40), 10, 590)),
  }));
  // a nap zárófeladata: rövid élő beszélgetés (Gemini Live)
  if (conversation) plan.push({ skill: 'speaking', type: 'conversation', difficulty: Math.round(clamp(r.speaking.r + 20, 10, 590)) });
  return plan;
}

function shuffle(a) {
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}
