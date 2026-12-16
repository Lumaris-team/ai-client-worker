// Using Cloudflare AI Gateway logs API for token usage analytics
import { fetchGatewayLogs } from "./gateway_logs.js";

// Bucket a gateway log entry by provider. Le champ `provider` du log est
// officiel — on s'y fie d'abord ; le nom du modèle ne sert que de repli
// (Workers AI models keep the @cf/ prefix; gemini in the id → Gemini,
// the rest is Groq).
function providerOfLog(log) {
  const p = String(log?.provider || "").toLowerCase();
  if (p === "workers-ai" || p === "workers_ai" || p === "cf") return "workers_ai";
  if (p === "google-ai-studio" || p === "gemini" || p.includes("gemini")) return "gemini";
  if (p === "groq") return "groq";
  return providerOfModel(log?.model);
}

function providerOfModel(model) {
  const m = String(model || "").toLowerCase();
  if (m.startsWith("@cf/")) return "workers_ai";
  if (m.includes("gemini")) return "gemini";
  return "groq";
}

function logTokens(log) {
  // tokens_in / tokens_out sont les champs officiels des logs AI Gateway ;
  // les alias couvrent les variantes rencontrées selon le provider.
  const tin = Number(log?.tokens_in ?? log?.tokens?.prompt ?? log?.usage?.prompt_tokens ?? log?.prompt_tokens) || 0;
  const tout = Number(log?.tokens_out ?? log?.tokens?.completion ?? log?.usage?.completion_tokens ?? log?.completion_tokens) || 0;
  return tin + tout;
}

// Token API dédié à l'analytics si configuré — CLOUDFLARE_API_TOKEN reste
// le repli (il sert déjà aux logs conversations).
function analyticsToken(env) {
  return env.CF_ANALYTICS_TOKEN || env.CLOUDFLARE_API_TOKEN;
}

// Today's AI usage aggregated from AI Gateway logs — single pass over every
// configured gateway (workspace + chat), shared by the daily "neurones"
// ring and the per-provider token rings. Returns null when every gateway
// call fails so callers can distinguish "no usage" from "no data".
async function fetchTodayUsage(env) {
  const accountId = env.CLOUDFLARE_ACCOUNT_ID;
  const apiToken = analyticsToken(env);
  if (!accountId || !apiToken) return null;

  const now = new Date();
  const startOfDay = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const providers = { workers_ai: 0, gemini: 0, groq: 0 };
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
        { ...env, CLOUDFLARE_API_TOKEN: apiToken }, { limit: 50, page, gatewayId });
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
        const modelName = log?.model || "unknown";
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
    providers: {
      workers_ai: { used: providers.workers_ai, unit: "tokens" },
      gemini: { used: providers.gemini, unit: "tokens" },
      groq: { used: providers.groq, unit: "tokens" },
    },
    models,
  };
}

// Exported entry point: daily neurons + per-provider token breakdown
// (gemini / groq / workers_ai) for the settings stats rings — all sourced
// from AI Gateway logs, the only place every provider actually logs.
export async function fetchCloudflareLimits(env) {
  const usage = await fetchTodayUsage(env);

  // Pas de credentials / API en échec → zéros explicites (comportement
  // historique des mock fallbacks).
  const total = usage?.total ?? 0;
  const dailyLimit = 10000;
  const result: any = {
    daily: {
      used: total,
      limit: dailyLimit,
      percentage: dailyLimit > 0 ? Math.round((total / dailyLimit) * 100) : 0,
      unit: "neurons",
    },
    models: usage?.models ?? [],
  };
  if (usage?.providers) result.providers = usage.providers;
  return result;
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
