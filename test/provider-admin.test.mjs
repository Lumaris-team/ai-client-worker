import { test } from 'node:test';
import assert from 'node:assert/strict';
import './resolve.mjs';

const { AIProviderAdmin } = await import('../src/backend/ai/provider_admin.ts');

function database() {
  const providers = new Map(), secrets = new Map();
  return {
    providers, secrets,
    prepare(sql) {
      return {
        bind(...values) {
          return {
            async first() {
              if (sql.includes('FROM ai_providers WHERE provider_id')) return providers.get(values[0]) || null;
              if (sql.includes('FROM ai_provider_secrets WHERE provider_id')) {
                const encrypted_token = secrets.get(values[0]);
                return encrypted_token ? { encrypted_token } : null;
              }
              return null;
            },
            async all() { return { results: [...providers.values()] }; },
            async run() {
              if (sql.includes('INSERT INTO ai_providers')) {
                const [provider_id,name,provider_url,models_url,quota_url,transport,gateway_route,
                  supports_reasoning,supports_web_search,request_format,default_parameters,models_json,
                  is_builtin,cloudflare_managed,enabled,public_models] = values;
                providers.set(provider_id, { provider_id,name,provider_url,models_url,quota_url,transport,gateway_route,
                  supports_reasoning,supports_web_search,request_format,default_parameters,models_json,
                  is_builtin,cloudflare_managed,enabled,public_models });
              }
              if (sql.includes('INSERT INTO ai_provider_secrets')) secrets.set(values[0], values[1]);
              return { success: true };
            },
          };
        },
      };
    },
  };
}

const draft = {
  name: 'Test Provider',
  provider_url: 'https://provider.example/v1',
  models_url: 'https://provider.example/v1/models',
  quota_url: '',
  supports_reasoning: true,
  supports_web_search: false,
  public_models: false,
  enabled: true,
  request_format: {
    protocol: 'openai_chat',
    path: '/chat/completions',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer {{token}}' },
    body: { model: '{{model}}', messages: [{ role: 'user', content: '{{prompt}}' }], max_tokens: '{{max_tokens}}' },
    response_path: 'choices.0.message.content',
    models_path: 'data',
    model_id_path: 'id',
    model_name_path: 'name',
  },
};

test('a provider is saved and its key encrypted only after discovery and an exact ok response', async (t) => {
  const db = database();
  const env = { SETTINGS_DB: db, AI_PROVIDER_ENCRYPTION_KEY: 'test-encryption-key'.repeat(3) };
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const requestUrl = String(url);
    calls.push([requestUrl, init]);
    if (requestUrl.endsWith('/models')) return Response.json({ data: [{ id: 'model-a', name: 'Model A' }, { id: 'model-b', name: 'Model B' }] });
    const body = JSON.parse(init.body);
    assert.equal(body.messages[0].content, 'Say exactly "ok"');
    return Response.json({ choices: [{ message: { content: 'ok' } }] });
  });

  const result = await AIProviderAdmin(env, '/save', 'POST', { draft, token: 'provider-secret-123', reviewer: null });
  assert.equal(result.ok, true);
  assert.equal(db.providers.size, 1);
  assert.equal(db.secrets.size, 1);
  assert.equal(JSON.stringify(result).includes('provider-secret-123'), false);
  assert.equal(db.secrets.values().next().value.includes('provider-secret-123'), false);
  assert.equal(calls.length, 2);
});

test('a failed exact-response test leaves a new provider inactive and returns a repair diagnostic', async (t) => {
  const db = database();
  const env = { SETTINGS_DB: db, AI_PROVIDER_ENCRYPTION_KEY: 'test-encryption-key'.repeat(3) };
  t.mock.method(globalThis, 'fetch', async (url) => {
    if (String(url).endsWith('/models')) return Response.json({ data: [{ id: 'model-a' }] });
    return Response.json({ choices: [{ message: { content: 'ok, here you go' } }] });
  });

  const result = await AIProviderAdmin(env, '/test', 'POST', { draft, token: 'provider-secret-123' });
  assert.equal(result.ok, false);
  assert.match(result.response, /ok, here you go/);
  assert.equal(db.providers.size, 0);
  assert.equal(db.secrets.size, 0);
});
