// Using Cloudflare AI Gateway logs API for token usage analytics
import { fetchGatewayLogs } from "./gateway_logs.js";
import { listProviderUsage, todayDirectProviderUsage } from "./quotas.js";

// Bucket a gateway log entry by provider. Le champ `provider` du log est
// officiel — on s'y fie d'abord ; le nom du modèle ne sert que de repli
// (Workers AI models keep the @cf/ prefix; gemini in the id → Gemini,
// unknown entries stay unattributed).
function providerOfLog(log) {
  const p = String(log?.provider || "").toLowerCase();
  if (p === "workers-ai" || p === "workers_ai" || p === "cf") return "workers_ai";
  if (p === "google-ai-studio" || p === "gemini" || p.includes("gemini")) return "gemini";
  if (["groq", "openai", "anthropic", "openrouter", "hackclub"].includes(p)) return p;
  return providerOfModel(log?.model);
}

function providerOfModel(model) {
  const m = String(model || "").toLowerCase();
  if (m.startsWith("@cf/")) return "workers_ai";
  if (m.startsWith("claude-")) return "anthropic";
  if (/^(gpt-|o[0-9])/.test(m)) return "openai";
  if (m.includes("gemini")) return "gemini";
  return "unknown";
}

function logTokens(log) {
  // tokens_in / tokens_out sont les champs officiels des logs AI Gateway ;
  // les alias couvrent les variantes rencontrées selon le provider.
  const tin = Number(log?.tokens_in ?? log?.tokens?.prompt ?? log?.usage?.prompt_tokens ?? log?.prompt_tokens) || 0;
  const tout = Number(log?.tokens_out ?? log?.tokens?.completion ?? log?.usage?.completion_tokens ?? log?.completion_tokens) || 0;
  return tin + tout;
}

// Token API dédié à l'analytics si configuré — AI_CF_API_TOKEN reste
// le repli (il sert déjà aux logs conversations).
function analyticsToken(env) {
  return env.CF_ANALYTICS_TOKEN || env.AI_CF_API_TOKEN;
}

// Today's AI usage aggregated from AI Gateway logs — single pass over every
// configured gateway (workspace + chat), shared by the daily usage
// ring and the per-provider token rings. Returns null when every gateway
// call fails so callers can distinguish "no usage" from "no data".
async function fetchTodayUsage(env) {
  const accountId = env.CLOUDFLARE_ACCOUNT_ID;
  const apiToken = analyticsToken(env);
  if (!accountId || !apiToken) return null;

  const now = new Date();
  const startOfDay = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const providerDirectory = await listProviderUsage(env);
  const providers = Object.fromEntries(["workers_ai", ...providerDirectory.map((item) => item.provider)].map((id) => [id, 0]));
  const modelMap = new Map();
  let total = 0;
  let sawError = false;
  let sawLog = false;
  const gateways = [...new Set(
    [env.AI_GATEWAY_WORKSPACE, env.AI_GATEWAY_CHAT, env.GATEWAY_ID].filter(Boolean)
  )];

  for (const gatewayId of gateways) {
    // fetchGatewayLogs returns logs OLDEST→NEWEST (chronologique) : on
    // saute les pages entièrement anciennes et on additionne tout ce qui
    // est ≥ aujourd'hui — jamais de break prématuré sur une page ancienne.
    for (let page = 1; page <= 20; page++) {
      const { logs, hasMore, error } = await fetchGatewayLogs(
        { ...env, AI_CF_API_TOKEN: apiToken }, { limit: 50, page, gatewayId });
      if (error) { sawError = true; break; }
      if (!logs?.length) break;
      for (const log of logs) {
        const created = new Date(log.created_at);
        if (created < startOfDay) continue;
        sawLog = true;
        const tokens = logTokens(log);
        total += tokens;
        const provider = providerOfLog(log);
        if (provider in providers) providers[provider] += tokens;
        const modelName = provider + " · " + (log?.model || "unknown");
        modelMap.set(modelName, (modelMap.get(modelName) || 0) + tokens);
      }
      const newest = new Date(logs[logs.length - 1].created_at);
      if (newest < startOfDay || !hasMore) break;
    }
  }

  if (!sawLog && sawError) return null;
  if (!sawLog && gateways.length === 0) return null;

  const models = Array.from(modelMap.entries())
    .map(([name, consumption]) => ({
      id: name,
      name,
      brand: extractBrandFromModelId(name),
      consumption: parseFloat(consumption.toFixed(1)),
      percentage: total > 0 ? Math.round((consumption / total) * 100) : 0,
    }))
    .sort((a, b) => b.consumption - a.consumption);

  return {
    total,
    providers: Object.fromEntries(Object.entries(providers).map(([key,used])=>[key,{used,unit:"tokens"}])),
    models,
    resetsAt: new Date(startOfDay.getTime() + 86400000).toISOString(),
  };
}

// Gateway usage is measured in tokens. It does not disclose a cross-provider cap.
export async function fetchCloudflareLimits(env) {
  const usage = await fetchTodayUsage(env);
  const directUsage = await todayDirectProviderUsage(env);
  const providerCounts: Record<string, number> = Object.fromEntries(
    Object.entries(usage?.providers || {}).map(([provider, value]: any) => [provider, Number(value?.used) || 0])
  );
  for (const item of directUsage) providerCounts[item.provider] = (providerCounts[item.provider] || 0) + item.totalTokens;
  const total = (Number(usage?.total) || 0) + directUsage.reduce((sum, item) => sum + item.totalTokens, 0);
  const totalWithDirect = total || (usage ? 0 : null);
  const models = [...(usage?.models || []).map((item) => ({ ...item,
    percentage: total ? Math.round((Number(item.consumption) || 0) / total * 100) : 0,
  })), ...directUsage.map((item) => ({
    id: `${item.provider} · ${item.model}`, name: `${item.provider} · ${item.model}`,
    brand: item.provider, consumption: item.totalTokens,
    percentage: total ? Math.round((item.totalTokens / total) * 100) : 0,
  }))];
  return {
    daily:{used:totalWithDirect, unit:"tokens", resetsAt:usage?.resetsAt || new Date(Date.UTC(new Date().getUTCFullYear(),new Date().getUTCMonth(),new Date().getUTCDate()+1)).toISOString()},
    providers:Object.fromEntries(Object.entries(providerCounts).map(([provider,used])=>[provider,{used,unit:"tokens"}])),
    models,
    providerConfiguration: await listProviderUsage(env),
    directUsage,
  };
}

// Helper function to extract brand from model ID
function extractBrandFromModelId(modelId) {
  if (!modelId) return "Unknown";
  const withoutPrefix = modelId.replace(/^@cf\//, "");
  const parts = withoutPrefix.split("/");

  if (parts.length >= 1) {
    return parts[0].charAt(0).toUpperCase() + parts[0].slice(1);
  }

  return "Unknown";
}
