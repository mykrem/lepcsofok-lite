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
