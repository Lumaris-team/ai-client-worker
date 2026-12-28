import {test} from 'node:test';
import assert from 'node:assert/strict';
import './resolve.mjs';
const {translateWithGemini}=await import('../src/backend/ai/translate.ts');
const {default:worker}=await import('../src/index.ts');
const json=(value,status=200,headers={})=>Response.json(value,{status,headers});

test('Gemini translation uses the configured exact model through the workspace gateway and stores no conversation',async t=>{
  let requestUrl='',requestBody=null,requestHeaders=null;
  t.mock.method(globalThis,'fetch',async(url,init)=>{
    requestUrl=url;requestBody=JSON.parse(init.body);requestHeaders=new Headers(init.headers);
    return json({candidates:[{content:{parts:[{text:'La fonction est continue.'}]}}]});
  });
  const text='The function is continuous.';
  const env={GEMINI_API_TOKEN:'gem-secret',CLOUDFLARE_ACCOUNT_ID:'account-1',AI_GATEWAY_WORKSPACE:'workspace'};
  const result=await translateWithGemini(env,{text,source:'en',target:'fr',model:'gemini-test',preserveTechnical:true});
  assert.equal(result.ok,true);assert.equal(result.translation,'La fonction est continue.');
  assert.match(requestUrl,/\/workspace\/google-ai-studio\/v1beta\/models\/gemini-test:generateContent$/);
  assert.equal(requestHeaders.get('x-goog-api-key'),'gem-secret');
  const prompt=requestBody.contents[0].parts[0].text;
  assert.match(prompt,/The function is continuous\./);
  assert.match(prompt,/uniquement le texte traduit|Retourne uniquement le texte traduit/);
  assert.equal(requestBody.generationConfig.maxOutputTokens,16384);
  assert.equal(Object.hasOwn(requestBody,'conversationId'),false);
  assert.equal(Object.hasOwn(requestBody,'conversationName'),false);
});

test('translation validation blocks empty text, excessive content, bad languages and model identifiers before provider calls',async t=>{
  let calls=0;t.mock.method(globalThis,'fetch',async()=>{calls++;return json({});});
  const env={GEMINI_API_TOKEN:'secret',CLOUDFLARE_ACCOUNT_ID:'account',AI_GATEWAY_WORKSPACE:'workspace'};
  for(const body of [
    {text:' ',source:'en',target:'fr',model:'gemini'},
    {text:'x'.repeat(30001),source:'en',target:'fr',model:'gemini'},
    {text:'hello',source:'auto',target:'fr',model:'gemini'},
    {text:'hello',source:'en',target:'en',model:'gemini'},
    {text:'hello',source:'en',target:'fr',model:'../invalid'},
  ]) assert.equal((await translateWithGemini(env,body)).ok,false);
  assert.equal(calls,0);
});

test('worker translate route returns only a stateless translation response',async t=>{
  t.mock.method(globalThis,'fetch',async()=>json({candidates:[{content:{parts:[{text:'Bonjour.'}]}}]}));
  const request=new Request('https://ai.internal/translate',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({text:'Hello.',source:'en',target:'fr',model:'gemini-test'})});
  const response=await worker.fetch(request,{GEMINI_API_TOKEN:'secret',CLOUDFLARE_ACCOUNT_ID:'account',AI_GATEWAY_WORKSPACE:'workspace'},{});
  assert.equal(response.status,200);
  const payload=await response.json();assert.equal(payload.ok,true);assert.equal(payload.translation,'Bonjour.');
  assert.equal(payload.model,'gemini-test');
});
