// Using Cloudflare AI Gateway logs API for token usage analytics
import { fetchGatewayLogs } from "./gateway_logs.js";

// Bucket a gateway log entry by provider. Workers AI models keep the @cf/
// prefix; everything else reaching the gateway is an external provider —
// Gemini calls carry "gemini" in the model id, the rest is Groq.
function providerOfModel(model) {
  const m = String(model || "").toLowerCase();
  if (m.startsWith("@cf/")) return "workers_ai";
  if (m.includes("gemini")) return "gemini";
  return "groq";
}

// Today's token usage per provider, aggregated from AI Gateway logs across
// every configured gateway (workspace + chat). External providers have no
// daily quota — the frontend renders each provider's share of the total.
async function fetchProviderTokens(env) {
  const accountId = env.CLOUDFLARE_ACCOUNT_ID;
  const apiToken = env.CLOUDFLARE_API_TOKEN;
  if (!accountId || !apiToken) return null;

  const now = new Date();
  const startOfDay = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const totals = { workers_ai: 0, gemini: 0, groq: 0 };
  const gateways = [...new Set(
    [env.AI_GATEWAY_WORKSPACE, env.AI_GATEWAY_CHAT, env.GATEWAY_ID].filter(Boolean)
  )];

  for (const gatewayId of gateways) {
    // Pages are newest-first; stop as soon as a page reaches pre-today logs.
    for (let page = 1; page <= 10; page++) {
      const { logs, hasMore } = await fetchGatewayLogs(env, { limit: 50, page, gatewayId });
      if (!logs?.length) break;
      let reachedOld = false;
      for (const log of logs) {
        const created = new Date(log.created_at);
        if (created < startOfDay) { reachedOld = true; break; }
        const tokens = (Number(log.tokens_in) || 0) + (Number(log.tokens_out) || 0);
        const provider = providerOfModel(log.model);
        if (provider in totals) totals[provider] += tokens;
      }
      if (reachedOld || !hasMore) break;
    }
  }

  return {
    workers_ai: { used: totals.workers_ai, unit: "tokens" },
    gemini: { used: totals.gemini, unit: "tokens" },
    groq: { used: totals.groq, unit: "tokens" },
  };
}

// Fetch AI usage limits from Cloudflare AI Gateway logs API
async function fetchCloudflareLimitsInner(env) {
  const accountId = env.CLOUDFLARE_ACCOUNT_ID;
  const apiToken = env.CLOUDFLARE_API_TOKEN;
  const gatewayId = env.AI_GATEWAY_CHAT || env.GATEWAY_ID || env.AI_GATEWAY_WORKSPACE;
  
  if (!accountId || !apiToken) {
    console.log("Cloudflare credentials not configured, returning mock data");
    return {
      daily: {
        used: 0,
        limit: 10000,
        percentage: 0,
        unit: "neurons"
      },
      models: []
    };
  }
  
  if (!gatewayId) {
    console.log("Gateway ID not configured, returning mock data");
    return {
      daily: {
        used: 0,
        limit: 10000,
        percentage: 0,
        unit: "neurons"
      },
      models: []
    };
  }
  
  try {
    console.log("Fetching Workers AI usage via GraphQL");
    
    // Calculate time range for today
    const now = new Date();
    const startOfDay = new Date(now.getFullYear(), now.getMonth(), now.getDate()).toISOString();
    const endOfDay = now.toISOString();
    
    // Use correct GraphQL dataset for Workers AI: aiInferenceAdaptiveGroups
    const query = `{
      viewer {
        accounts(filter: { accountTag: "${accountId}" }) {
          aiInferenceAdaptiveGroups(
            filter: { datetime_geq: "${startOfDay}", datetime_leq: "${endOfDay}" }
            limit: 10000
            orderBy: [datetimeHour_DESC]
          ) {
            count
            sum {
              totalInputTokens
              totalOutputTokens
              totalRequestBytesIn
            }
            dimensions {
              modelId
              datetimeHour
            }
          }
        }
      }
    }`;
    
    const response = await fetch("https://api.cloudflare.com/client/v4/graphql", {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${apiToken}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ query })
    });
    
    if (!response.ok) {
      const errorText = await response.text();
      console.error("GraphQL API error:", response.status, errorText);
      // Fallback to AI Gateway logs
      return await fetchFromGatewayLogs(accountId, apiToken, gatewayId);
    }
    
    const data: any = await response.json();
    console.log("GraphQL response:", JSON.stringify(data));
    
    let totalTokens = 0;
    let modelUsage = [];
    
    if (data.data && data.data.viewer && data.data.viewer.accounts && data.data.viewer.accounts[0]) {
      const account = data.data.viewer.accounts[0];
      if (account.aiInferenceAdaptiveGroups && Array.isArray(account.aiInferenceAdaptiveGroups)) {
        const modelMap = new Map();
        
        for (const inference of account.aiInferenceAdaptiveGroups) {
          const modelName = inference.dimensions.modelId || "unknown";
          const inputTokens = inference.sum?.totalInputTokens || 0;
          const outputTokens = inference.sum?.totalOutputTokens || 0;
          const totalTokensForModel = inputTokens + outputTokens;
          
          totalTokens += totalTokensForModel;
          
          if (modelMap.has(modelName)) {
            modelMap.set(modelName, modelMap.get(modelName) + totalTokensForModel);
          } else {
            modelMap.set(modelName, totalTokensForModel);
          }
        }
        
        modelUsage = Array.from(modelMap.entries()).map(([name, consumption]) => ({
          id: name,
          name: name,
          brand: extractBrandFromModelId(name),
          consumption: parseFloat(consumption.toFixed(1)),
          percentage: 0
        }));
      }
    }
    
    // If GraphQL returned no data, fallback to Gateway logs
    if (totalTokens === 0) {
      console.log("GraphQL returned no usage data, falling back to Gateway logs");
      return await fetchFromGatewayLogs(accountId, apiToken, gatewayId);
    }
    
    // Calculate percentages
    if (totalTokens > 0) {
      modelUsage = modelUsage.map(m => ({
        ...m,
        percentage: Math.round((m.consumption / totalTokens) * 100)
      }));
    }
    
    console.log(`Daily usage: ${totalTokens}/10000 neurons`);
    console.log(`Model usage:`, JSON.stringify(modelUsage));
    
    return {
      daily: {
        used: totalTokens,
        limit: 10000,
        percentage: totalTokens > 0 ? Math.round((totalTokens / 10000) * 100) : 0,
        unit: "neurons"
      },
      models: modelUsage
    };
  } catch (error) {
    console.error("Failed to fetch from GraphQL:", error);
    // Fallback to AI Gateway logs
    return await fetchFromGatewayLogs(accountId, apiToken, gatewayId);
  }
}

// Fallback function to fetch from AI Gateway logs
async function fetchFromGatewayLogs(accountId, apiToken, gatewayId) {
  console.log("Fallback: Fetching AI Gateway logs for token usage");
  
  try {
    let allLogs = [];
    let page = 1;
    const perPage = 50;
    
    while (true) {
      console.log(`Fetching page ${page} of AI Gateway logs...`);
      const response = await fetch(
        `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai-gateway/gateways/${gatewayId}/logs?page=${page}&per_page=${perPage}`,
        {
          method: "GET",
          headers: {
            "Authorization": `Bearer ${apiToken}`,
            "Content-Type": "application/json"
          }
        }
      );
      
      if (!response.ok) {
        const errorText = await response.text();
        console.error("AI Gateway logs API error:", response.status, errorText);
        break;
      }
      
      const data: any = await response.json();
      console.log(`Page ${page} response:`, JSON.stringify(data).substring(0, 500));
      
      if (!data.success || !data.result || data.result.length === 0) {
        console.log(`Page ${page}: no more logs or invalid response`);
        break;
      }
      
      allLogs = allLogs.concat(data.result);
      console.log(`Page ${page}: fetched ${data.result.length} logs, total so far: ${allLogs.length}`);
      
      // Check if there are more pages
      if (data.result.length < perPage) {
        break;
      }
      
      page++;
      
      // Safety limit to avoid infinite loops
      if (page > 100) {
        console.log("Reached safety limit of 100 pages");
        break;
      }
    }
    
    console.log(`Fetched ${allLogs.length} log entries total`);
    
    if (allLogs.length === 0) {
      console.log("No logs found, returning zero usage");
      return {
        daily: {
          used: 0,
          limit: 10000,
          percentage: 0,
          unit: "neurons"
        },
        models: []
      };
    }
    
    // Log first log entry structure for debugging
    console.log("First log entry structure:", JSON.stringify(allLogs[0]).substring(0, 500));
    
    const now = new Date();
    const startOfDay = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    console.log(`Filtering logs from ${startOfDay.toISOString()} to ${now.toISOString()}`);
    
    const modelMap = new Map();
    let totalTokens = 0;
    let filteredCount = 0;
    
    for (const log of allLogs) {
      const logDate = new Date(log.created_at);
      
      if (logDate >= startOfDay) {
        filteredCount++;
        const modelName = log.model || "unknown";
        const tokensIn = log.tokens_in || 0;
        const tokensOut = log.tokens_out || 0;
        const totalTokensForRequest = tokensIn + tokensOut;
        
        console.log(`Log: model=${modelName}, tokens_in=${tokensIn}, tokens_out=${tokensOut}, total=${totalTokensForRequest}`);
        
        totalTokens += totalTokensForRequest;
        
        if (modelMap.has(modelName)) {
          modelMap.set(modelName, modelMap.get(modelName) + totalTokensForRequest);
        } else {
          modelMap.set(modelName, totalTokensForRequest);
        }
      }
    }
    
    console.log(`Filtered ${filteredCount} logs from today out of ${allLogs.length} total`);
    console.log(`Total tokens: ${totalTokens}`);
    
    let modelUsage = Array.from(modelMap.entries()).map(([name, consumption]) => ({
      id: name,
      name: name,
      brand: extractBrandFromModelId(name),
      consumption: parseFloat(consumption.toFixed(1)),
      percentage: 0
    }));
    
    // Calculate percentages
    if (totalTokens > 0) {
      modelUsage = modelUsage.map(m => ({
        ...m,
        percentage: Math.round((m.consumption / totalTokens) * 100)
      }));
    }
    
    // Default limit (you can adjust this based on your Cloudflare plan)
    const dailyLimit = 10000;
    const percentage = dailyLimit > 0 ? Math.round((totalTokens / dailyLimit) * 100) : 0;
    
    console.log(`Daily token usage: ${totalTokens}/${dailyLimit} tokens (${percentage}%)`);
    console.log(`Model usage:`, JSON.stringify(modelUsage));
    
    return {
      daily: {
        used: totalTokens,
        limit: dailyLimit,
        percentage: percentage,
        unit: "neurons"
      },
      models: modelUsage
    };
  } catch (error) {
    console.error("Failed to fetch AI usage from logs API:", error);
    return {
      daily: {
        used: 0,
        limit: 10000,
        percentage: 0,
        unit: "neurons"
      },
      models: []
    };
  }
}

// Exported entry point: daily neurons (GraphQL/gateway fallback) + per-provider
// token breakdown (gemini / groq / workers_ai) for the settings stats rings.
export async function fetchCloudflareLimits(env) {
  const [limits, providers] = await Promise.all([
    fetchCloudflareLimitsInner(env),
    fetchProviderTokens(env).catch((error) => {
      console.error("Provider token breakdown failed:", error?.message || error);
      return null;
    }),
  ]);
  return providers ? { ...limits, providers } : limits;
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
