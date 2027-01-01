import { test } from 'node:test';
import assert from 'node:assert/strict';
import './resolve.mjs';

const { callModel } = await import('../src/backend/ai/core.ts');
const { defaultProvider } = await import('../src/backend/ai/provider_config.ts');

const plan = {
  providers: [{ provider: 'gemini', model: 'gemini-2.5-flash', enabled: true, halt_on_error: true }],
};
const resultBody = { candidates: [{ content: { parts: [{ text: 'Bonjour.' }] } }] };
const json = (body) => Response.json(body);

test('default Gemini configuration uses the Google AI Studio v1 endpoint through AI Gateway', async (t) => {
  let requestUrl = '';
  let requestHeaders;
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    requestUrl = String(url);
    requestHeaders = new Headers(init.headers);
    return json(resultBody);
  });

  const result = await callModel({
    GEMINI_API_TOKEN: 'google-api-key',
    AI_GATEWAY_AUTH_TOKEN: 'gateway-auth-token',
    CLOUDFLARE_ACCOUNT_ID: 'account-1',
    AI_GATEWAY_WORKSPACE: 'workspace',
  }, 'gemini:gemini-2.5-flash', 'Bonjour', { plan, gatewayId: 'workspace' });

  assert.equal(result.ok, true);
  assert.equal(requestUrl, 'https://gateway.ai.cloudflare.com/v1/account-1/workspace/google-ai-studio/v1/models/gemini-2.5-flash:generateContent');
  assert.equal(requestHeaders.get('x-goog-api-key'), 'google-api-key');
  assert.equal(requestHeaders.get('cf-aig-authorization'), 'Bearer gateway-auth-token');
  assert.equal(defaultProvider('gemini').request_format.path, '/v1/models/{{model}}:generateContent');
});

test('direct Gemini requests retain the Google API v1beta endpoint without a gateway', async (t) => {
  let requestUrl = '';
  t.mock.method(globalThis, 'fetch', async (url) => {
    requestUrl = String(url);
    return json(resultBody);
  });

  const result = await callModel({
    GEMINI_API_TOKEN: 'google-api-key',
  }, 'gemini:gemini-2.5-flash', 'Bonjour', { plan });

  assert.equal(result.ok, true);
  assert.equal(requestUrl, 'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent');
});

test('a Gateway 429 is identified separately from a Gemini quota response', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({
    errors: [{ code: 2018, message: 'Gateway limit reached: google-api-key' }],
  }, { status: 429 }));

  const result = await callModel({
    GEMINI_API_TOKEN: 'google-api-key',
    CLOUDFLARE_ACCOUNT_ID: 'account-1',
    AI_GATEWAY_WORKSPACE: 'workspace',
  }, 'gemini:gemini-2.5-flash', 'Bonjour', { plan, gatewayId: 'workspace' });

  assert.equal(result.ok, false);
  assert.match(result.error, /Limite Cloudflare AI Gateway atteinte \(code 2018\)/);
  assert.ok(!result.error.includes('google-api-key'));
});

test('a Google quota response forwarded by the Gateway is attributed to Google', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({
    error: {
      code: 429,
      status: 'RESOURCE_EXHAUSTED',
      message: 'You exceeded your current quota, please check your plan and billing details.',
      details: [{ violations: [{ quotaId: 'GenerateRequestsPerMinutePerProject' }] }],
    },
  }, { status: 429 }));

  const result = await callModel({
    GEMINI_API_TOKEN: 'google-api-key',
    CLOUDFLARE_ACCOUNT_ID: 'account-1',
    AI_GATEWAY_WORKSPACE: 'workspace',
  }, 'gemini:gemini-2.5-flash', 'Bonjour', { plan, gatewayId: 'workspace' });

  assert.equal(result.ok, false);
  assert.match(result.error, /^Quota Google Gemini \(gemini-2\.5-flash · GenerateRequestsPerMinutePerProject\) \(réponse relayée par Cloudflare AI Gateway\)/);
  assert.match(result.error, /You exceeded your current quota/);
  assert.match(result.error, /billing details\.$/);
});
