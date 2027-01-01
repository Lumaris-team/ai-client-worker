import { basic } from "./basic.js";
import { pictures } from "./pictures.js";
import { reasonning } from "./reasonning.js";
import { search_web } from "./search_web.js";
import { notes_remarks } from "./notes_remarks.js";
import { fetchCloudflareLimits } from "./limits.js";
import { getConversations, getConversationMessages, deleteConversationLogs, truncateConversation } from "./gateway_logs.js";
import { deleteConversationVectors } from "./vectorize.js";
import { chatCatalog, splitChatId } from "./models.js";
import { modelQuota } from "./quotas.js";

const CATEGORIES = {
  basic,
  pictures,
  reasonning,
  search_web,
  notes_remarks,
};

// Alias mapping for frontend category names
const CATEGORY_ALIASES = {
  "ai": "basic",
  "search-web": "search_web",
  "reasoning": "reasonning",
  "pictures": "pictures",
};

const CHAT_PREFERENCE_OPTIONS = {
  style: ["balanced", "tutor", "step_by_step", "concise", "rigorous"],
  detail: ["balanced", "short", "detailed"],
  language: ["auto", "fr", "en"],
  presentation: ["structured", "simple"],
};

function normalizeChatPreferences(value: any) {
  const raw: any = value && typeof value === "object" && !Array.isArray(value) ? value : {};
  const defaults = { style: "balanced", detail: "balanced", language: "auto", presentation: "structured" };
  const result: any = {};
  for (const [key, choices] of Object.entries(CHAT_PREFERENCE_OPTIONS)) {
    result[key] = choices.includes(raw[key]) ? raw[key] : defaults[key];
  }
  result.customInstructions = typeof raw.customInstructions === "string"
    ? raw.customInstructions.trim().slice(0, 1600)
    : "";
  return result;
}

export async function AIfunction(env, subpath, method, headers, body, request, ctx = null) {
  // Remove query parameters from subpath for routing
  const pathOnly = subpath?.split("?")[0] || "";
  const parts = pathOnly.split("/").filter(Boolean);
  if (parts.length === 0) return { error: "no action" };


  if (parts.length === 1 && parts[0] === "categories" && method === "GET") {
    return chatCatalog(env, Object.keys(CATEGORIES));
  }

  if (pathOnly === "quota" && method === "GET") {
    const params = new URL(request.url).searchParams;
    return modelQuota(env, params.get("provider"), params.get("model"));
  }

  if (parts.length === 1 && parts[0] === "chat" && method === "POST") {
    // Chat endpoint for unified AI interface
    const category = body?.category || "basic";
    const model = body?.model || env.DEFAULT_AI_MODEL;
    if (typeof model !== "string" || !model) return { error: "No model specified and no default model configured" };
    const prompt = body?.prompt || "";
    const conversationId = body?.conversationId || null;
    const conversationName = body?.conversationName || null;
    // Map frontend category names to backend category names
    const mappedCategory = CATEGORY_ALIASES[category] || category;
    const choice = splitChatId(model);
    const selectedPlan = choice
      ? { providers: [{ ...choice, halt_on_error: true }] }
      : mappedCategory !== "pictures" && model.startsWith("@cf/")
        ? { providers: [{ provider: "workers", model, halt_on_error: true }] }
        : null;
    const titleGenerationModel = !choice && typeof body.titleGenerationModel === "string" &&
      body.titleGenerationModel.startsWith("@cf/") ? body.titleGenerationModel : null;
    
    if (typeof prompt !== "string" || !prompt.trim()) return { error: "Message vide." };
    if (titleGenerationModel) {
    }
    
    const fn = Object.hasOwn(CATEGORIES, mappedCategory) ? CATEGORIES[mappedCategory] : null;
    if (!fn) return { error: "unknown category" };
    
    
    if (model.length > 220 || (choice && (choice.model.length > 200 || mappedCategory === "pictures"))) return {error:"Modèle incompatible."};
    // Call category function — ctx flows through options for Vectorize waitUntil
    const resp = await fn(env, model, {
      prompt,
      text: prompt,
      category: mappedCategory,
      conversationId,
      conversationName,
      titleGenerationModel,
      userId: body?.userId || null,
      options: {
        ctx, gatewayId: env.AI_GATEWAY_CHAT || env.GATEWAY_ID || env.AI_GATEWAY_WORKSPACE,
        maxTokens: choice ? 4096 : 2048,
        chatPreferences: normalizeChatPreferences(body?.preferences),
        ...(selectedPlan ? { plan: selectedPlan } : {}),
        ...(mappedCategory === "search_web" ? {webSearch:"quick"} : {})
      }
    });
    
    // Ensure conversationId and conversationName are in the response
    const responseConversationId = resp?.conversationId || conversationId;
    const responseConversationName = resp?.conversationName || conversationName;
    

    
    // Add conversation info to response if not already present
    if (!resp.conversationId && responseConversationId) {
      resp.conversationId = responseConversationId;
    }
    if (!resp.conversationName && responseConversationName) {
      resp.conversationName = responseConversationName;
    }
    
    return resp;
  }

  if (parts[0] === "conversations" && parts[1] && method === "GET") {
    // Get specific conversation messages with pagination (must come before list)
    const conversationId = parts[1];
    const limit = parseInt(new URL(request.url || "").searchParams.get("limit") || "100");
    const offset = parseInt(new URL(request.url || "").searchParams.get("offset") || "0");
    const userId = new URL(request.url || "").searchParams.get("user_id") || null;
    const { messages, error, hasMore } = await getConversationMessages(env, conversationId, limit, offset, userId);
    return { conversationId, messages, hasMore, error };
  }

  if (parts[0] === "conversations" && method === "GET") {
    const limit = parseInt(new URL(request.url || "").searchParams.get("limit") || "100");
    const offset = parseInt(new URL(request.url || "").searchParams.get("offset") || "0");
    const userId = new URL(request.url || "").searchParams.get("user_id") || null;
    const { conversations, error, hasMore, historyError } = await getConversations(env, limit, offset, userId);
    return {
      conversations,
      hasMore,
      error,
      historyError
    };
  }

  if (parts[0] === "conversations" && parts[1] && parts[2] === "truncate" && method === "POST") {
    // Édition d'un prompt / arrêt d'une réponse : supprime le message ciblé
    // et tout ce qui suit dans les logs gateway + l'index Vectorize.
    const conversationId = parts[1];
    try {
      const result = await truncateConversation(env, conversationId, {
        role: typeof body?.role === "string" ? body.role : null,
        content: typeof body?.content === "string" ? body.content : null,
        timestamp: typeof body?.timestamp === "string" ? body.timestamp : null,
      });
      if (result?.error) return { success: false, error: result.error };
      return { success: true, ...result };
    } catch {
      return { success: false, error: "truncation_unconfirmed" };
    }
  }

  if (parts[0] === "conversations" && parts[1] && method === "DELETE") {
    // Hard-delete: remove the actual gateway log entries (prompts + responses)
    // from every configured gateway, plus the Vectorize index. No tombstone.
    const conversationId = parts[1];
    try {
      const vectors = await deleteConversationVectors(env, conversationId);
      const { deleted } = await deleteConversationLogs(env, conversationId);
      return { success: true, deletedLogs: deleted, deletedVectors: vectors.deleted };
    } catch {
      return {success:false, error:"deletion_unconfirmed"};
    }
  }

  if (parts[0] === "limits" && method === "GET") {
    return fetchCloudflareLimits(env);
  }

  const category = parts[0];
  const action = parts[1] || "ask";
  // Map frontend category names to backend category names
  const mappedCategory = CATEGORY_ALIASES[category] || category;
  const fn = Object.hasOwn(CATEGORIES, mappedCategory) ? CATEGORIES[mappedCategory] : null;
  if (!fn) return { error: "unknown category" };

  if (action === "ask" && method === "POST") {
    const model = body?.model || env.DEFAULT_AI_MODEL;
    if (typeof model !== "string" || !model) return { error: "No model specified and no default model configured" };
    const choice = splitChatId(model);
    if (choice && (choice.model.length > 200 || mappedCategory === "pictures")) return {error:"Modèle incompatible."};
    return fn(env, model, { ...body, options: {
      ...body?.options, ctx,
      ...(choice ? {plan:{providers:[{...choice, halt_on_error:true}]},
        gatewayId: env.AI_GATEWAY_CHAT || env.GATEWAY_ID || env.AI_GATEWAY_WORKSPACE} : {}),
      ...(mappedCategory === "search_web" ? {webSearch:"quick"} : {})
    }});
  }

  return { error: "unsupported ai action" };
}

// ... (rest of the code remains the same)
