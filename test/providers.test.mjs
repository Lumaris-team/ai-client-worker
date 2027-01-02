import { test } from 'node:test';
import assert from 'node:assert/strict';
import './resolve.mjs';

const { AIfunction } = await import('../src/backend/ai/index.ts');
const { listModels, chatCatalog } = await import('../src/backend/ai/models.ts');
const { modelQuota, readRates } = await import('../src/backend/ai/quotas.ts');
const { callModel } = await import('../src/backend/ai/core.ts');
const { unpackGatewayMetadata } = await import('../src/backend/ai/gateway_metadata.ts');

const keys = {
  ANTHROPIC_API_TOKEN:'ant-secret', OPENROUTER_API_TOKEN:'router-secret', OPENAI_API_TOKEN:'oa-secret',
  GEMINI_API_TOKEN:'gem-secret', GROQ_API_TOKEN:'groq-secret'
};
const chat = (model, env = keys) =>
  AIfunction(env,'chat','POST',{}, {model,prompt:'Réponds 🐝', conversationName:'Essai'}, {});
const json = (body,headers = {},status=200) => Response.json(body,{headers,status});
function cache(t) {
  const values = new Map();
  globalThis.caches = {default:{
    async put(key,value){values.set(key,value);},
    async match(key){return values.get(key)?.clone();}
  }};
  t.after(() => { delete globalThis.caches; });
  return values;
}

test('live catalogs paginate, filter non-chat entries and keep native IDs distinct', async t => {
  const env = {...keys, AI:{}, AI_CF_API_TOKEN:'cf-secret', CLOUDFLARE_ACCOUNT_ID:'account'};
  t.mock.method(globalThis,'fetch',async (path,init) => {
    const url = new URL(path);
    const headers = new Headers(init.headers);
    switch (url.hostname) {
      case 'api.anthropic.com':
        assert.equal(headers.get('x-api-key'),keys.ANTHROPIC_API_TOKEN);
        return url.searchParams.get('after_id') === 'claude-one'
          ? json({data:[{id:'claude-two',max_input_tokens:32000,max_output_tokens:500}]})
          : json({data:[{id:'claude-one'}],has_more:true,last_id:'claude-one'});
      case 'api.openai.com':
        assert.equal(headers.get('authorization'),'Bearer oa-secret');
        return json({data:[{id:'gpt-demo'},{id:'gpt-realtime'},{id:'text-embedding-test'}]});
      case 'api.cloudflare.com':
        return json({result:[{name:'@cf/@cf/org/test',task:{name:'Text Generation'}},{name:'@cf/org/flux',task:{name:'Text to Image'}}]});
      case 'api.groq.com':
        return json({data:[{id:'gpt-demo',context_window:1024,max_completion_tokens:42},{id:'inactive',active:false}]});
      case 'openrouter.ai':
        assert.equal(url.pathname,'/api/v1/models/user');
        return json({data:[{id:'org/x:free',context_length:5000,top_provider:{max_completion_tokens:600}},
          {id:'org/audio',architecture:{output_modalities:['audio']}}]});
      case 'generativelanguage.googleapis.com':
        return json({models:[{name:'models/gem-demo',supportedGenerationMethods:['generateContent'],inputTokenLimit:100,outputTokenLimit:14}]});
      case 'ai.hackclub.com':
        return json({data:[]});
      default: throw new Error('Unexpected request');
    }
  });
  const result = await chatCatalog(env,['basic','search_web','reasonning','pictures']);
  assert.deepEqual(result.errors,{});
  const byId = Object.fromEntries(result.categorizedModels.basic.map(m=>[m.id,m]));
  assert.deepEqual(Object.keys(byId).sort(),['@cf/org/test','anthropic:claude-one','anthropic:claude-two','gemini:gem-demo',
    'groq:gpt-demo','openai:gpt-demo','openrouter:org/x:free']);
  assert.equal(result.categorizedModels.pictures[0].id,'@cf/org/flux');
  assert.equal(byId['anthropic:claude-two'].limits.input,32000);
  assert.equal(byId['groq:gpt-demo'].limits.context,1024);
  assert.equal(byId['openrouter:org/x:free'].limits.output,600);
  assert.equal(byId['gemini:gem-demo'].limits.output,14);
  assert.equal(byId['openai:gpt-demo'].limitSummary,'');
  assert.equal(JSON.stringify(result).includes('secret'),false);
});

test('missing keys and broken catalogs do not cause guessed models or expose provider errors', async t => {
  const fetch = t.mock.method(globalThis,'fetch',async () => json({error:{message:keys.OPENAI_API_TOKEN}}, {},401));
  for (const p of ['openai','constructor','__proto__']) assert.deepEqual((await listModels({},p)).models,[]);
  assert.equal(fetch.mock.callCount(),0);
  const result = await listModels(keys,'openai');
  assert.match(result.error,/401/);
  assert.ok(!result.error.includes('secret'));
});

test('Responses, Messages and OpenRouter chat completions use the selected model, credentials and response format',async t=>{
  cache(t);
  const calls = [];
  t.mock.method(globalThis,'fetch',async (url,init)=>{
    const payload = JSON.parse(init.body);
    const headers = new Headers(init.headers);
    calls.push([url,payload.model,headers.get('authorization') || headers.get('x-api-key')]);
    if(url.endsWith('/responses')) {
      assert.equal(payload.store,false);
      return json({output:[{type:'reasoning'},{content:[{type:'output_text',text:'bonjour'}]}]},
        {'x-ratelimit-remaining-requests':'0','x-ratelimit-limit-requests':'30','x-ratelimit-reset-requests':'1m3s'});
    }
    if(url.endsWith('/messages')) {
      assert.equal(headers.get('anthropic-version'),'2023-06-01');
      return json({content:[{type:'thinking'},{type:'text',text:'bonjour'}]});
    }
    return json({choices:[{message:{content:'bonjour'}}]});
  });
  for (const model of ['openai:gpt-demo','anthropic:claude-demo','openrouter:org/gpt-demo:free']) {
    const result = await chat(model);
    assert.equal(result.response,'bonjour',JSON.stringify(result));
    assert.equal(unpackGatewayMetadata(result.gatewayMetadata.gateway.metadata).model,model);
  }
  assert.deepEqual(calls,[
    ['https://api.openai.com/v1/responses','gpt-demo','Bearer oa-secret'],
    ['https://api.anthropic.com/v1/messages','claude-demo','ant-secret'],
    ['https://openrouter.ai/api/v1/chat/completions','org/gpt-demo:free','Bearer router-secret']
  ]);
  const query = 'quota?provider=openai&model=gpt-demo';
  const quota = await AIfunction(keys,query,'GET',{},null,new Request('https://ai.internal/'+query));
  assert.match(quota.quotaSummary,/0 \/ 30 restants/);
  assert.equal(quota.rates[0].resetAt-quota.observedAt,63000);
  for (const [env,p,m] of [[keys,'groq','gpt-demo'],[keys,'openai','other'],[{OPENAI_API_TOKEN:'new'},'openai','gpt-demo']]) {
    assert.equal((await modelQuota(env,p,m)).rates.length,0);
  }
  assert.equal(calls.length,3);
});

test('secret errors and 429s never trigger a fallback on explicit selection',async t=>{
  cache(t);
  const request = t.mock.method(globalThis,'fetch',async () => json({error:{message:'oa-secret',code:'rate_limit_exceeded'}},
    {'retry-after':'35','x-ratelimit-remaining-tokens':'0'},429));
  const result = await chat('openai:gpt-test');
  assert.equal(result.ok,false);
  assert.ok(!JSON.stringify(result).includes(keys.OPENAI_API_TOKEN));
  assert.match(result.error,/429/);
  const q = await modelQuota(keys,'openai','gpt-test');
  assert.equal(q.retryAt-q.observedAt,35000);
  assert.equal(q.rates[0].remaining,0);
  assert.equal(request.mock.callCount(),1);
});

test('OpenRouter key budget stays separate from per-model rates',async t=>{
  t.mock.method(globalThis,'fetch',async url=>{
    assert.equal(url,'https://openrouter.ai/api/v1/key');
    return json({data:{limit:3.5,limit_remaining:0,label:'private'}});
  });
  const result = await modelQuota(keys,'openrouter','org/name');
  assert.deepEqual(result.budget,{scope:'key',unit:'USD',limit:3.5,remaining:0});
  assert.equal(result.rates.length,0);
  assert.ok(!JSON.stringify(result).includes('private'));
});

test('provider-specific rate limits retain units, ISO resets and Gemini violations',()=>{
  const now = 1712000000000;
  const rates = (p,h,body) => readRates(p,new Headers(h),body,now).rates;
  const claude = rates('anthropic',{'anthropic-ratelimit-input-tokens-limit':'2000',
    'anthropic-ratelimit-input-tokens-reset':new Date(now+10000).toISOString()});
  assert.equal(claude[0].resetAt,now+10000);
  assert.equal(claude[0].kind,'input-tokens');
  const groq = rates('groq',{'x-ratelimit-limit-requests':'40','x-ratelimit-limit-tokens':'1000'});
  assert.deepEqual(groq.map(r=>r.label),['Requêtes/jour','Tokens/min']);
  const gemini = rates('gemini',{}, {error:{details:[{violations:[{quotaId:'RPM',quotaValue:'0'}]}]}});
  assert.equal(gemini[0].limit,0);
});

test('explicit workspace grader uses the configured gateway and exact model',async t=>{
  let path,body;
  t.mock.method(globalThis,'fetch',async (url,init)=>{
    path=url;
    body=JSON.parse(init.body);
    return json({content:[{type:'text',text:'correct'}]});
  });
  const result = await callModel({...keys,CLOUDFLARE_ACCOUNT_ID:'acct',AI_GATEWAY_WORKSPACE:'ws'},'@cf/default','évalue',{
    plan:{providers:[{provider:'anthropic',model:'claude-example',halt_on_error:true}]}
  });
  assert.equal(result.response,'correct');
  assert.equal(path,'https://gateway.ai.cloudflare.com/v1/acct/ws/anthropic/v1/messages');
  assert.equal(body.model,'claude-example');
});

test('existing Gemini, Groq and Workers AI selections retain exact models and expire counters', async t=>{
  cache(t);
  const now = Date.now();
  t.mock.method(Date,'now',()=>now);
  const paths = [];
  t.mock.method(globalThis,'fetch',async (url,init)=>{
    paths.push(url);
    if(url.includes('generateContent')) {
      assert.equal(new Headers(init.headers).get('x-goog-api-key'),keys.GEMINI_API_TOKEN);
      return json({candidates:[{content:{parts:[{text:'Gemini'}]}}]});
    }
    assert.equal(JSON.parse(init.body).model,'org/groq-test');
    return json({choices:[{message:{content:'Groq'}}]},
      {'x-ratelimit-remaining-tokens':'12','x-ratelimit-reset-tokens':'2s'});
  });
  assert.equal((await chat('gemini:gemini-test')).response,'Gemini');
  assert.equal((await chat('groq:org/groq-test')).response,'Groq');
  const workers = await callModel({AI:{run:async id=>({response:id})}},'@cf/default','prompt',
    {plan:{providers:[{provider:'workers',model:'@cf/test/model'}]}});
  assert.equal(workers.response,'@cf/test/model');
  assert.equal((await modelQuota(keys,'groq','org/groq-test')).rates[0].remaining,12);
  Date.now.mock.mockImplementation(()=>now+3000);
  assert.deepEqual((await modelQuota(keys,'groq','org/groq-test')).rates,[]);
  assert.equal(paths.length,2);
  assert.match(paths[0],/gemini-test:generateContent$/);
});
