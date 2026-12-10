import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'lepcso-'));
const store = await import('../src/store.js');
const level = await import('../src/level.js');

test('cefr sávok', () => {
  assert.equal(level.cefr(0), 'A1');
  assert.equal(level.cefr(250), 'B1');
  assert.equal(level.cefr(600), 'C2');
});

test('helyes válasz nehéz feladatra emeli, hibás könnyűre csökkenti a szintet', () => {
  const u = store.createUser('teszt');
  const up = level.recordResult(u, { skill: 'grammar', type: 'mcq', difficulty: 300, score: 1, topic: 'Present Perfect' });
  assert.ok(up.after > up.before);
  const down = level.recordResult(u, { skill: 'grammar', type: 'mcq', difficulty: 50, score: 0, topic: 'articles' });
  assert.ok(down.after < down.before);
  assert.equal(level.weakTopics(u)[0].topic, 'articles');
  assert.ok(u.snapshots[level.today()].overall > 0);
});

test('a szint konvergál a valós tudáshoz', () => {
  const u = store.createUser('konv');
  const truth = 380;
  for (let i = 0; i < 300; i++) {
    const d = Math.round(u.ratings.vocabulary.r + (Math.random() * 120 - 60));
    const s = Math.random() < level.expected(truth, d) ? 1 : 0;
    level.recordResult(u, { skill: 'vocabulary', type: 'mcq', difficulty: d, score: s, topic: 'x' });
  }
  assert.ok(Math.abs(u.ratings.vocabulary.r - truth) < 60, `kapott: ${u.ratings.vocabulary.r}`);
});

test('feladatterv minden készséget lefed', () => {
  const u = store.createUser('terv');
  const plan = level.planBatch(u, 8);
  assert.equal(plan.length, 8);
  for (const s of store.SKILLS) assert.ok(plan.some((p) => p.skill === s));
});

test('kulcs titkosítás oda-vissza', () => {
  const enc = store.encrypt('AIzaSyTEST');
  assert.notEqual(enc, 'AIzaSyTEST');
  assert.equal(store.decrypt(enc), 'AIzaSyTEST');
});

test('modell-rangsor: magasabb verzió és pro előre, stabil a preview előtt', async () => {
  const { rank } = await import('../src/gemini.js');
  const ids = ['gemini-2.5-flash', 'gemini-2.5-pro', 'gemini-3-flash-preview', 'gemini-2.5-flash-lite', 'gemini-3-pro-preview', 'gemini-3-pro'];
  assert.deepEqual(rank(ids.map((id) => ({ id }))).map((m) => m.id),
    ['gemini-3-pro', 'gemini-3-pro-preview', 'gemini-3-flash-preview', 'gemini-2.5-pro', 'gemini-2.5-flash', 'gemini-2.5-flash-lite']);
  const live = ['gemini-2.5-flash-native-audio-preview-12-2025', 'gemini-4-live', 'gemini-3.8-live'];
  assert.equal(rank(live.map((id) => ({ id })))[0].id, 'gemini-4-live');
});

test('feladatterv beszélgetéssel: 8 elem, az utolsó élő beszélgetés', () => {
  const u = store.createUser('beszel');
  const plan = level.planBatch(u, 8, { conversation: true });
  assert.equal(plan.length, 8);
  assert.equal(plan.at(-1).type, 'conversation');
  assert.equal(plan.filter((p) => p.type === 'conversation').length, 1);
});

test('JSON kinyerése gondolatmenetes / körítéses válaszból', async () => {
  const g = await import('../src/gemini.js');
  assert.deepEqual(g.parseJson('Thinking: format {"question":""}\n```json\n{"tasks":[{"q":"a {b}"}]}\n```'), { tasks: [{ q: 'a {b}' }] });
});

test('szöveges modell-lánc: Gemini → Groq/Meta → Gemma, illetve választott szolgáltató elöl', async () => {
  const g = await import('../src/gemini.js');
  const s = { textModel: 'gemini-3.8-flash', textFallbacks: ['gemini-3.5-flash', 'gemma-4-31b-it'], groqModel: 'openai/gpt-oss-120b', metaModel: 'muse-ember-1.1' };
  assert.deepEqual(g.textChain(s, { groq: 'k', meta: 'k' }), ['gemini-3.8-flash', 'gemini-3.5-flash', 'groq:openai/gpt-oss-120b', 'meta:muse-ember-1.1', 'gemma-4-31b-it']);
  assert.deepEqual(g.textChain({ ...s, textProvider: 'meta' }, { groq: 'k', meta: 'k' }), ['meta:muse-ember-1.1', 'gemini-3.8-flash', 'gemini-3.5-flash', 'groq:openai/gpt-oss-120b', 'gemma-4-31b-it']);
  assert.deepEqual(g.textChain({ ...s, textProvider: 'groq' }, {}), ['gemini-3.8-flash', 'gemini-3.5-flash', 'gemma-4-31b-it']);
  assert.ok(g.rank([{ id: 'gemma-4-31b-it' }, { id: 'gemini-2.5-flash' }])[0].id.startsWith('gemini'));
});
