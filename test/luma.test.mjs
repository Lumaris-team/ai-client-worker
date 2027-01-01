import { test } from 'node:test';
import assert from 'node:assert/strict';
import './resolve.mjs';

const { packGatewayMetadata, unpackGatewayMetadata, storedContent } = await import('../src/backend/ai/gateway_metadata.ts');
const { getConversations, getConversationMessages } = await import('../src/backend/ai/gateway_logs.ts');
const { recordExchange } = await import('../src/backend/ai/core.ts');
const { synthesizeLumaSpeech, playableAudio } = await import('../src/backend/ai/speech.ts');

const message = {
  conversationId: 'luma-123456789012', conversationName: 'Mes notes', userId: 'yoan',
  timestamp: '2026-12-31T10:00:00.000Z', messageRole: 'user', messageContent: 'Quelles sont mes notes ?',
  conversationStart: true, model: 'modele',
};

test('a message fits in five gateway entries and keeps its content', () => {
  const packed = packGatewayMetadata(message);
  assert.equal(Object.keys(packed).length, 5);
  assert.deepEqual(unpackGatewayMetadata(JSON.stringify(packed)), message);
  assert.deepEqual(packGatewayMetadata(packed), packed);
  assert.deepEqual(unpackGatewayMetadata(message), message);
  assert.deepEqual(unpackGatewayMetadata('pas du json'), {});
});

test('a long message is cut under the entry limit, always the same way', () => {
  const long = 'é"\n😀'.repeat(9000);
  const packed = packGatewayMetadata({ ...message, messageContent: long });
  assert.ok(new TextEncoder().encode(packed.message).length < 12288);
  const content = unpackGatewayMetadata(packed).messageContent;
  assert.equal(content, storedContent(long));
  assert.equal(storedContent(content), content);
});

test('a recorded exchange can be listed and reopened', async t => {
  const logs = [];
  const env = {
    AI_GATEWAY_CHAT: 'chat', CLOUDFLARE_ACCOUNT_ID: 'local', AI_CF_API_TOKEN: 'local',
    AI: { run: async (_model, _input, options) => { logs.unshift({ id: String(logs.length), metadata: JSON.stringify(options.gateway.metadata) }); return {}; } },
  };
  const saved = await recordExchange(env, {
    conversationId: message.conversationId, conversationName: 'Mes notes', userId: 'yoan',
    userText: 'Quelles sont mes notes ?', assistantText: 'Tu as 15 en maths.', isNew: true,
  });
  assert.equal(saved.recorded, 2);
  const api = t.mock.method(globalThis, 'fetch', async () => Response.json({ success: true, result: [...logs] }));
  const list = await getConversations(env, 100, 0, 'yoan');
  assert.equal(list.conversations[0].name, 'Mes notes');
  assert.equal(list.historyError, null);
  assert.equal((await getConversations(env, 100, 0, 'quelqu-un-d-autre')).conversations.length, 0);
  const opened = await getConversationMessages(env, message.conversationId, 100, 0, 'yoan');
  assert.deepEqual(opened.messages.map(item => item.content), ['Quelles sont mes notes ?', 'Tu as 15 en maths.']);
  api.mock.mockImplementation(async () => new Response(null, { status: 403 }));
  assert.equal((await getConversations(env, 100, 0, 'yoan')).historyError, 'history_unavailable');
});

test('raw audio becomes a readable WAV file', () => {
  const pcm = Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]);
  const result = playableAudio({ candidates: [{ content: { parts: [{ inlineData: { mimeType: 'audio/L16;rate=24000', data: pcm.toString('base64') } }] } }] });
  const wav = Buffer.from(result.audio, 'base64');
  assert.equal(result.mime, 'audio/wav');
  assert.equal(wav.toString('ascii', 0, 4), 'RIFF');
  assert.equal(wav.readUInt32LE(4), wav.length - 8);
  assert.equal(wav.readUInt32LE(24), 24000);
  assert.equal(wav.toString('ascii', 46, 50), 'data');
  assert.equal(wav.readUInt32LE(50), pcm.length);
  assert.deepEqual(wav.subarray(54), pcm);
});

test('the voice falls back to the simple request, then to the next model', async t => {
  const calls = [];
  t.mock.method(console, 'warn', () => {});
  t.mock.method(console, 'log', () => {});
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) });
    if (calls.length === 1) return Response.json({ error: {} }, { status: 400 });
    if (calls.length === 2) return Response.json({ error: {} }, { status: 429 });
    return Response.json({ candidates: [{ content: { parts: [{ inlineData: { mimeType: 'audio/wav', data: 'UklGRg==' } }] } }] });
  });
  const result = await synthesizeLumaSpeech({ GEMINI_API_TOKEN: 'secret' }, { text: 'Bonjour.' });
  assert.equal(result.ok, true);
  assert.equal(calls.length, 3);
  assert.ok(calls[1].body.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName);
  assert.match(calls[2].url, /lite/);
  assert.equal((await synthesizeLumaSpeech({}, { text: 'Bonjour.' })).error, 'speech_not_configured');
  assert.equal((await synthesizeLumaSpeech({ GEMINI_API_TOKEN: 'secret' }, { text: '' })).error, 'invalid_speech');
});
