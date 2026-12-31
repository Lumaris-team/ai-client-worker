// Catalog limits describe a single request. Rate limits are observations from
// actual inference calls. Never probe a paid model to populate the picker.
import { getAIProvider, getProviderToken, listAIProviders } from "./provider_config.js";

export const providers = {
  workers: { label: "Workers AI", token: "AI_CF_API_TOKEN" },
  gemini: { label: "Gemini", token: "GEMINI_API_TOKEN" },
  groq: { label: "Groq", token: "GROQ_API_TOKEN" },
  openrouter: { label: "OpenRouter", token: "OPENROUTER_API_TOKEN" },
  openai: { label: "OpenAI · GPT", token: "OPENAI_API_TOKEN" },
  anthropic: { label: "Anthropic · Claude", token: "ANTHROPIC_API_TOKEN" },
  hackclub: { label: "Hack Club AI", token: "HACKCLUB_API_TOKEN" },
};

export function providerToken(env, provider: string) {
  if (!Object.hasOwn(providers, provider)) return "";
  return env[providers[provider].token] || env[providers[provider].token.replace(/_TOKEN$/, "_KEY")] || "";
}

function numeric(value) {
  if (typeof value !== 'number' && (typeof value !== 'string' || !value.trim())) return undefined;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}
const fmt = new Intl.NumberFormat("fr-FR", { maximumFractionDigits: 8 });

export function catalogLimits(m) {
  const prop = (key) => m.properties?.find?.(p => p.property_id === key || p.name === key)?.value;
  const context = numeric(m.context_length ?? m.context_window ?? m.top_provider?.context_length ?? prop("context_window"));
  const input = numeric(m.inputTokenLimit ?? m.max_input_tokens ?? m.per_request_limits?.prompt_tokens);
  const output = numeric(m.outputTokenLimit ?? m.max_output_tokens ?? m.per_request_limits?.completion_tokens ??
    m.top_provider?.max_completion_tokens ?? m.max_completion_tokens);
  const details = [];
  if (context != null) details.push("Contexte " + fmt.format(context));
  if (input != null) details.push("Entrée " + fmt.format(input));
  if (output != null) details.push("Sortie " + fmt.format(output));
  return { limits: {context, input, output}, limitSummary: details.length ? details.join(" · ") + " tokens" : "" };
}

function resetTime(value, now) {
  if (!value) return undefined;
  if (/^\d+(\.\d+)?$/.test(value)) {
    const n = Number(value);
    return n >= 1e12 ? n : n >= 1e9 ? n*1000 : now+n*1000;
  }
  if (/^(?:\d+(?:\.\d+)?(?:ms|s|m|h|d))+$/.test(value)) {
    const units = {ms:1,s:1000,m:60000,h:3600000,d:86400000};
    return [...value.matchAll(/([\d.]+)(ms|s|m|h|d)/g)].reduce((sum,m) => sum + Number(m[1])*units[m[2]], now);
  }
  return Date.parse(value) || undefined;
}

function valueAt(value: any, path: string) {
  return String(path || "").split(".").filter(Boolean).reduce((current, part) =>
    current?.[/^\d+$/.test(part) ? Number(part) : part], value);
}

export function readRates(provider, headers: Headers, body: any, now = Date.now()) {
  const rates = [];
  const claude = provider === "anthropic";
  for (const kind of ["requests","tokens","input-tokens","output-tokens","project-tokens","project-requests","requests-day","tokens-day",""]) {
    const get = field => {
      const header = claude ? "anthropic-ratelimit-"+kind+"-"+field : "x-ratelimit-"+field+(kind ? "-"+kind : "");
      return headers.get(header) ?? body?.error?.metadata?.headers?.[header] ??
        (!kind ? body?.error?.metadata?.headers?.["X-RateLimit-"+field[0].toUpperCase()+field.slice(1)] : null);
    };
    const limit = numeric(get("limit"));
    const remaining = numeric(get("remaining"));
    if (limit == null && remaining == null) continue;
    const label = {
      requests: provider === "groq" ? "Requêtes/jour" : "Requêtes",
      tokens: provider === "groq" ? "Tokens/min" : "Tokens",
      "input-tokens":"Tokens entrants", "output-tokens":"Tokens sortants",
      "project-tokens":"Tokens du projet", "project-requests":"Requêtes du projet",
      "requests-day":"Requêtes/jour", "tokens-day":"Tokens/jour", "":"Requêtes partagées"
    }[kind];
    rates.push({kind:kind || "shared", label, limit, remaining, resetAt:resetTime(get("reset"),now)});
  }
  // Gemini reports exhausted limits as google.rpc.QuotaFailure violations.
  if (provider === "gemini" && Array.isArray(body?.error?.details)) {
    for (const detail of body.error.details) {
      if (!Array.isArray(detail?.violations)) continue;
      for (const v of detail.violations) {
        const limit = numeric(v?.quotaValue);
        if (limit == null) continue;
        rates.push({ kind:"violation", label:String(v.quotaId || v.quotaMetric || "Quota atteint").slice(0,120), limit });
      }
    }
  }
  const retryDelay = provider === "gemini" && Array.isArray(body?.error?.details)
    ? body.error.details.find(d => d?.retryDelay)?.retryDelay : undefined;
  const retryAt = resetTime(headers.get("retry-after") || retryDelay,now);
  return {rates, observedAt:now, retryAt};
}

// Cache API entries are private to the worker and keyed by the exact credential,
// provider, account and native model ID. Never persist prompts, keys or raw headers.
async function cacheKey(env, provider, model) {
  const value = JSON.stringify([env.CLOUDFLARE_ACCOUNT_ID,provider,model,await getProviderToken(env,provider)]);
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(value)));
  return "https://lumaris-quota.internal/v1/"+Array.from(hash,b=>b.toString(16).padStart(2,"0")).join("");
}

export async function recordRates(env, provider, model, response, body, countDirectUsage = true) {
  if (countDirectUsage && response?.ok) {
    const usage = body?.usage || body?.usageMetadata || {};
    const input = numeric(usage.prompt_tokens ?? usage.input_tokens ?? usage.promptTokenCount) || 0;
    const output = numeric(usage.completion_tokens ?? usage.output_tokens ?? usage.candidatesTokenCount) || 0;
    try {
      await env.SETTINGS_DB?.prepare(`INSERT INTO ai_provider_usage_daily
        (provider_id,usage_date,model,requests,input_tokens,output_tokens,updated_at)
        VALUES (?,?,?,1,?,?,CURRENT_TIMESTAMP)
        ON CONFLICT(provider_id,usage_date,model) DO UPDATE SET
          requests=requests+1,input_tokens=input_tokens+excluded.input_tokens,
          output_tokens=output_tokens+excluded.output_tokens,updated_at=CURRENT_TIMESTAMP`)
        .bind(provider, new Date().toISOString().slice(0,10), String(model || "unknown").slice(0,200), input, output).run();
    } catch { /* Usage stats are best effort and must never fail inference. */ }
  }
  const data = readRates(provider,response.headers,body);
  if (!data.rates.length && !data.retryAt) return;
  try {
    await caches.default.put(await cacheKey(env,provider,model),Response.json(data,{
      headers:{"Cache-Control":"max-age=86400"}
    }));
  } catch { /* Missing cache must not invalidate an inference. */ }
}

export async function modelQuota(env, provider, model) {
  const config = await getAIProvider(env, provider);
  const token = await getProviderToken(env,provider);
  if (!config || !model || model.length > 256) return {error:"Modèle ou fournisseur invalide."};
  let saved: any;
  try {
    const cached = await caches.default.match(await cacheKey(env,provider,model));
    if (cached) saved = await cached.json();
  } catch { /* No observation in this region yet. */ }
  const now = Date.now();
  const rates = (saved?.rates || []).filter(r => r.resetAt ? r.resetAt > now : now - saved.observedAt < 60000);
  const lines = rates.map(r => {
    const count = r.remaining == null ? "plafond " + fmt.format(r.limit) :
      fmt.format(r.remaining) + (r.limit == null ? "" : " / " + fmt.format(r.limit)) + " restants";
    return r.label + " · " + count + (r.resetAt ? " · réinitialisation dans "+Math.ceil((r.resetAt-now)/1000)+" s" : "");
  });
  const retryAt = saved?.retryAt > now ? saved.retryAt : undefined;
  if (retryAt) lines.push("Réessayer dans "+Math.ceil((retryAt-now)/1000)+" s");
  if (!rates.length) lines.unshift("Quota du modèle non communiqué");
  else lines.push("Dernière réponse du fournisseur · limites potentiellement partagées");
  let budget;
  if (config.quota_url && (token || config.public_models)) {
    try {
      const url = new URL(config.quota_url);
      const headers: Record<string,string> = {};
      for (const [name, raw] of Object.entries(config.request_format?.headers || {})) {
        if (typeof raw !== "string") continue;
        if (!token && raw.includes("{{token}}")) continue;
        headers[name] = raw.replaceAll("{{token}}", token).replaceAll("{{model}}", model);
      }
      const res = await fetch(url.toString(),{
        headers,signal:AbortSignal.timeout(4500),redirect:"manual"
      });
      const body:any = res.ok ? await res.json() : null;
      const format = config.request_format?.quota;
      const data:any = format?.response_path ? valueAt(body, format.response_path) : provider === "openrouter" ? body?.data : body;
      const limit = numeric(format?.limit_path ? valueAt(data, format.limit_path) : data?.limit ?? data?.limit_total);
      const remaining = numeric(format?.remaining_path ? valueAt(data, format.remaining_path) : data?.limit_remaining);
      if (limit != null || remaining != null) {
        const resetValue = format?.reset_path ? valueAt(data, format.reset_path) : data?.limit_reset;
        const reset = ["daily","weekly","monthly"].includes(resetValue) ? resetValue : undefined;
        const unit = String(format?.unit || "USD").slice(0,12);
        budget = {scope:"key",unit,limit,remaining,...(reset ? {reset} : {})};
        const period = {daily:"jour", weekly:"semaine", monthly:"mois"}[reset];
        const amount = remaining != null
          ? fmt.format(remaining)+(limit != null ? " / "+fmt.format(limit) : "")+` ${unit} restants`
          : "plafond "+fmt.format(limit)+` ${unit}`;
        lines.push("Clé partagée · "+amount+(period ? " · par "+period : ""));
      } else if (provider === "hackclub" && numeric(data?.totalTokens) != null) {
        lines.push("Usage cumulé de la clé · " + fmt.format(data.totalTokens) + " tokens");
      }
    } catch { /* Key budget is optional. */ }
  }
  return {provider,model,rates,observedAt:saved?.observedAt,retryAt,budget,quotaSummary:lines.join("\n")};
}

export async function listProviderUsage(env) {
  return Promise.all((await listAIProviders(env)).map(async (provider) => ({
    provider: provider.provider_id,
    name: provider.name,
    cloudflareGateway: provider.cloudflare_managed,
    gatewayRoute: provider.gateway_route,
    gatewayConfigured: !!(provider.cloudflare_managed && env.CLOUDFLARE_ACCOUNT_ID &&
      (env.AI_GATEWAY_WORKSPACE || env.AI_GATEWAY_CHAT || env.GATEWAY_ID) && provider.gateway_route),
    quotaUrl: provider.quota_url,
    modelCount: provider.models.length,
    tokenConfigured: !!(await getProviderToken(env, provider.provider_id)),
  })));
}

export async function todayDirectProviderUsage(env) {
  try {
    const rows = await env.SETTINGS_DB.prepare(`SELECT provider_id, model, SUM(requests) AS requests,
      SUM(input_tokens) AS input_tokens, SUM(output_tokens) AS output_tokens
      FROM ai_provider_usage_daily WHERE usage_date = ? GROUP BY provider_id,model`)
      .bind(new Date().toISOString().slice(0,10)).all();
    return (rows?.results || []).map((row) => ({
      provider: String(row.provider_id), requests: Number(row.requests) || 0,
      model: String(row.model || "unknown"),
      inputTokens: Number(row.input_tokens) || 0, outputTokens: Number(row.output_tokens) || 0,
      totalTokens: (Number(row.input_tokens) || 0) + (Number(row.output_tokens) || 0), resetAt: new Date(`${new Date().toISOString().slice(0,10)}T00:00:00.000Z`).getTime() + 86400000,
    }));
  } catch { return []; }
}
