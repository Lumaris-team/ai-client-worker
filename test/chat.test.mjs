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

test('conversation deletion does not report success when the index or gateway fails',async t=>{
  const env = {AI_GATEWAY_CHAT:'chat',CLOUDFLARE_ACCOUNT_ID:'local',AI_CF_API_TOKEN:'local',
    AI:{run:async()=>({data:[[1]]})},VECTORIZE:{
      query:async()=>({matches:[{id:'one',metadata:{conversationId:'unrelated'}}]}),
      deleteByIds:async()=>{throw new Error('unexpected');}
    }};
  const remove = ()=>AIfunction(env,'conversations/sample','DELETE',{}, {}, {});
  const calls = t.mock.method(globalThis,'fetch',async()=>new Response(null,{status:503}));
  assert.equal((await remove()).success,false);
  assert.equal(calls.mock.calls.length,0);
  env.VECTORIZE.query=async()=>({matches:[]});
  assert.equal((await remove()).success,false);
  let confirmed = false;
  calls.mock.mockImplementation(async (url,options)=>{
    if (options.method==='DELETE') {
      const filters = JSON.parse(new URL(url).searchParams.get('filters'));
      assert.deepEqual(filters,[{key:'id',operator:'eq',value:['message']}]);
      return Response.json({success:confirmed});
    }
    return Response.json({success:true,result:[
      {id:'message',metadata:{conversationId:'sample'}},
      {id:'other',metadata:{conversationId:'other'}}
    ]});
  });
  assert.equal((await remove()).success,false);
  confirmed = true;
  assert.equal((await remove()).deletedLogs,1);
});
