import { test } from 'node:test';
import assert from 'node:assert/strict';
import './resolve.mjs';

const { AIfunction } = await import('../src/backend/ai/index.ts');
const chat = (prompt, category = 'basic') =>
  AIfunction({}, 'chat', 'POST', {}, {model: 'example', category, prompt}, {});

test('rejects empty or invalid chat messages before calling a model', async t => {
  t.mock.method(console, 'log', () => {});
  for (const prompt of [undefined, ' \n ', [], {}]) {
    assert.deepEqual(await chat(prompt), {error: 'Message vide.'});
  }
});

test('refuses unknown chat categories without logging message contents', async t => {
  const log = t.mock.method(console, 'log', () => {});
  const prompt = 'Contenu de test confidentiel';
  for (const category of ['unsupported', 'toString']) {
    assert.deepEqual(await chat(prompt, category), {error: 'unknown category'});
  }
  assert.equal(log.mock.calls.some(call => call.arguments.join(' ').includes(prompt)), false);
});
