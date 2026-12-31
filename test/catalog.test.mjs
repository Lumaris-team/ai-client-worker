import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import './resolve.mjs';

const { listModels } = await import('../src/backend/ai/models.ts');
const { callModel } = await import('../src/backend/ai/core.ts');

// Node accepts redirect:"error", the Workers runtime throws. Without this
// check a mocked fetch hides a failure that breaks every catalog online.
function workersFetch(answer) {
  return async (url, init = {}) => {
    if (init.redirect && !['follow', 'manual'].includes(init.redirect)) throw new TypeError('Invalid redirect value');
    return answer(String(url), init);
  };
}

function savedProvider(models) {
  const row = {
    provider_id:'openai', name:'OpenAI', provider_url:'https://api.openai.com/v1', models_url:'https://api.openai.com/v1/models',
    transport:'openai_responses', is_builtin:1, cloudflare_managed:1, enabled:1, models_json:JSON.stringify(models),
    request_format:JSON.stringify({protocol:'openai_responses',headers:{Authorization:'Bearer {{token}}'},models_path:'data'})
  };
  const writes = [];
  return { writes, prepare: sql => ({ bind: (...values) => ({
    first: async () => sql.includes('FROM ai_providers') ? row : null,
    all: async () => ({results:[row]}),
    run: async () => { writes.push(values); return {success:true}; }
  }) }) };
}

test('no source file uses a redirect mode refused by Workers', async () => {
  const root = new URL('../src/', import.meta.url);
  for (const file of await readdir(root, {recursive:true})) {
    if (!file.endsWith('.ts')) continue;
    assert.doesNotMatch(await readFile(new URL(file, root), 'utf8'), /redirect:\s*["']error["']\s*[,}\n]/, file);
  }
});

test('a catalog and a direct call work with the options Workers accepts', async t => {
  t.mock.method(globalThis, 'fetch', workersFetch(url => url.endsWith('/models')
    ? Response.json({data:[{id:'gpt-demo'}]})
    : Response.json({output:[{content:[{type:'output_text',text:'bonjour'}]}]})));
  const env = {OPENAI_API_TOKEN:'oa-secret'};
  assert.deepEqual((await listModels(env,'openai')).models.map(m => m.id), ['gpt-demo']);
  const result = await callModel(env, '@cf/default', 'test', {plan:{providers:[{provider:'openai',model:'gpt-demo'}]}});
  assert.equal(result.response, 'bonjour');
});

test('a redirect is refused and never followed with the key', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', workersFetch(() =>
    new Response(null, {status:302, headers:{Location:'https://other.example/'}})));
  const result = await listModels({OPENAI_API_TOKEN:'oa-secret'}, 'openai');
  assert.equal(result.ok, false);
  assert.match(result.error, /302/);
  assert.equal(fetch.mock.callCount(), 1);
});

test('the saved list stays usable when the provider is down, without images', async t => {
  t.mock.method(console, 'warn', () => {});
  t.mock.method(globalThis, 'fetch', workersFetch(() => new Response('', {status:503})));
  const db = savedProvider([{id:'gpt-saved',type:'text-generation'},{id:'image-saved',type:'text-to-image'}]);
  const result = await listModels({SETTINGS_DB:db, OPENAI_API_TOKEN:'oa-secret'}, 'openai');
  assert.equal(result.ok, true);
  assert.equal(result.error, undefined);
  assert.match(result.warning, /Liste enregistrée/);
  assert.deepEqual(result.models.map(m => m.id), ['gpt-saved']);
});

test('Workers AI is listed through the binding, without any API token', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', workersFetch(() => new Response('', {status:400})));
  const rows = Array.from({length:101}, (_, i) => ({name:'@cf/org/model-' + i, task:{name:'Text Generation'}}));
  const pages = [];
  const AI = {async models({page, per_page}) { pages.push(page); return rows.slice((page - 1) * per_page, page * per_page); }};
  const result = await listModels({AI}, 'workers');
  assert.equal(result.ok, true);
  assert.equal(result.models.length, 101);
  assert.deepEqual(pages, [1, 2, 3]);
  assert.equal(fetch.mock.callCount(), 0);
});

test('Workers AI falls back to the API with a cleaned token', async t => {
  t.mock.method(console, 'warn', () => {});
  t.mock.method(globalThis, 'fetch', workersFetch((url, init) => {
    assert.equal(init.headers.Authorization, 'Bearer cf-secret');
    return Response.json({result:[{name:'@cf/org/test', task:{name:'Text Generation'}}]});
  }));
  const AI = {async models() { throw new Error('down'); }};
  const result = await listModels({AI, AI_CF_API_TOKEN:' Bearer cf-secret\n', CLOUDFLARE_ACCOUNT_ID:'account'}, 'workers');
  assert.deepEqual(result.models.map(m => m.id), ['@cf/org/test']);
});

test('without binding list nor token, no request is sent and the reason is given', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', workersFetch(() => new Response('', {status:400})));
  const result = await listModels({AI:{}, CLOUDFLARE_ACCOUNT_ID:'account'}, 'workers');
  assert.equal(result.ok, false);
  assert.match(result.error, /jeton/);
  assert.equal(fetch.mock.callCount(), 0);
});

test('an empty answer never erases the saved list', async t => {
  t.mock.method(globalThis, 'fetch', workersFetch(() => Response.json({data:[]})));
  const db = savedProvider([{id:'gpt-saved'}]);
  await listModels({SETTINGS_DB:db, OPENAI_API_TOKEN:'oa-secret'}, 'openai');
  assert.equal(db.writes.length, 0);
});
