import { catalogLimits, providerToken, providers } from "./quotas.js";

export function normalizeCfModel(id: unknown): string {
  return String(id || "").trim().replace(/^(@cf\/)+/, "@cf/");
}

// Prefix only when crossing the unified chat API. Workspace plans already
// carry a provider field, and keep the original ID returned by the API.
export function chatId(provider, id) {
  return provider === "workers" ? id : provider + ":" + id;
}
export function splitChatId(id) {
  const match = /^(openai|openrouter|anthropic|groq|gemini):(.+)$/.exec(id);
  return match ? {provider:match[1], model:match[2]} : null;
}

function modelInfo(provider, m, includeImages) {
  let id = String(m?.id || "").trim();
  let label = m?.display_name || id;
  let type = "text-generation";
  if (m?.active === false || m?.deprecated === true) return null;
  switch (provider) {
    case "workers": {
      id = normalizeCfModel(m?.name);
      if (!id.startsWith("@")) id = "@cf/" + id;
      label = id.replace(/^@cf\//,"");
      const task = String(m?.task?.name || m?.task || m?.type || "").toLowerCase().replaceAll(" ","-");
      if (!label || /deprecated|no longer available/i.test(m.description || "") ||
          /embed|rerank|whisper|guard|moderation|lora|adapter|safety/i.test(id)) return null;
      if (/text-to-image|image-generation/.test(task) || (!task && /flux|stable-diffusion/i.test(id))) {
        if (!includeImages) return null;
        type = "text-to-image";
      } else if (task ? !/text-generation|conversational|chat|text-to-text|question-answering|summarization/.test(task)
        : !/llama|qwen|mistral|gemma|deepseek|gpt|phi|command|hermes|granite|lfm|arctic|exaone/i.test(id)) return null;
      break;
    }
    case "gemini":
      if (!m?.supportedGenerationMethods?.includes("generateContent")) return null;
      id = String(m.name || "").replace(/^models\//,"");
      if (/tts|image-generation|native-audio/.test(id)) return null;
      label = m.displayName || id;
      break;
    case "groq":
      if (/whisper|guard|safety|orpheus|canopy|tts/i.test(id)) return null;
      break;
    case "anthropic":
      if (m.type && m.type !== "model") return null;
      break;
    case "openai":
      // /v1/models also advertises transcription, embedding and realtime APIs.
      if (!/^(?:ft:)?(?:gpt-|chatgpt-|o\d)/.test(id) ||
        /audio|realtime|image|transcribe|tts|embedding|instruct|search-preview|deep-research|moderation/.test(id)) return null;
      break;
    case "openrouter":
      if (m.architecture?.output_modalities && !m.architecture.output_modalities.includes("text")) return null;
      if (m.architecture?.input_modalities && !m.architecture.input_modalities.includes("text")) return null;
      label = m.name || id;
      break;
  }
  if (!id || id.length > 200) return null;
  return {id, label:String(label), provider, type, description:String(m.description || "").slice(0,200),
    ...catalogLimits(m)};
}

async function catalog(env, provider, includeImages) {
  const key = providerToken(env,provider);
  if (!key || (provider === "workers" && (!env.AI || !env.CLOUDFLARE_ACCOUNT_ID))) {
    return {ok:false, provider, error:providers[provider].label+" non configuré", models:[]};
  }
  const urls = {
    workers:"https://api.cloudflare.com/client/v4/accounts/"+env.CLOUDFLARE_ACCOUNT_ID+"/ai/models/search?per_page=100",
    gemini:"https://generativelanguage.googleapis.com/v1beta/models?pageSize=100",
    groq:"https://api.groq.com/openai/v1/models",
    anthropic:"https://api.anthropic.com/v1/models?limit=100",
    openai:"https://api.openai.com/v1/models",
    openrouter:"https://openrouter.ai/api/v1/models/user",
  };
  const url = new URL(urls[provider]);
  const headers: Record<string,string> = provider === "anthropic" ? {"x-api-key":key,"anthropic-version":"2023-06-01"}
    : provider === "gemini" ? {"x-goog-api-key":key} : {Authorization:"Bearer "+key};
  const seen = new Map();
  const signal = AbortSignal.timeout(9000);
  for (let page=1; page<=20; page++) {
    const response = await fetch(url.toString(), {headers, signal});
    if (!response.ok) throw new Error(String(response.status));
    const data:any = await response.json();
    const rows = provider === "workers" ? data.result?.items ?? data.result :
      provider === "gemini" ? data.models : data.data;
    if (!Array.isArray(rows) || data.success === false) throw new Error("format");
    for (const row of rows) {
      const item = row && modelInfo(provider,row,includeImages);
      if (item) seen.set(item.id,item);
    }
    if (!rows.length) break;
    if (provider === "workers" && page < data.result_info?.total_pages) url.searchParams.set("page",String(page+1));
    else if (provider === "gemini" && data.nextPageToken) url.searchParams.set("pageToken",data.nextPageToken);
    else if (data.has_more && data.last_id) url.searchParams.set(provider === "anthropic" ? "after_id" : "after",data.last_id);
    else break;
  }
  return {ok:true,provider,models:[...seen.values()]};
}

export async function listModels(env, name, includeImages = false) {
  const provider = String(name || "").toLowerCase().replace(/^workers[-_]ai$/,"workers");
  if (!Object.hasOwn(providers,provider)) return {ok:false,provider,error:"Fournisseur inconnu",models:[]};
  try {
    return await catalog(env,provider,includeImages);
  } catch (error) {
    const status = /^\d{3}$/.test(error.message) ? " (HTTP "+error.message+")" : "";
    return {ok:false,provider,error:"Catalogue "+providers[provider].label+" indisponible"+status,models:[]};
  }
}

export async function chatCatalog(env, categories) {
  const categorizedModels = Object.fromEntries(categories.map(k=>[k,[]]));
  const availableModels = [];
  const catalogs = await Promise.all(Object.keys(providers).map(p=>listModels(env,p,true)));
  const errors = {};
  for (const catalog of catalogs) {
    const provider = catalog.provider;
    if (!catalog.ok) { errors[provider] = catalog.error; continue; }
    for (const model of catalog.models) {
      const id = chatId(provider,model.id);
      const item = {id, model:id, nativeId:model.id, provider, brand:providers[provider].label,
        name:model.label, type:model.type, limits:model.limits, limitSummary:model.limitSummary};
      const groups = model.type === "text-to-image" ? ["pictures"] : ["basic","reasonning","search_web"];
      for (const group of groups) categorizedModels[group].push(item);
      availableModels.push({...item,categories:groups});
    }
  }
  return {categories,availableModels,categorizedModels,errors};
}
