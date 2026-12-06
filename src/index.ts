// ai-client-worker — all Lumaris AI calls live here.
//
// Routes (called through the AI_CLIENT service binding from
// main-client-worker; paths are relative, no /api prefix):
//   GET/POST /<category|chat|conversations|limits|...>  → AIfunction
//   POST /run {model, prompt, maxTokens, gateway,        → internal model call
//        conversationId?, conversationName?}
//     gateway: "chat" | "workspace" | explicit gateway id
//     conversation* fields turn the call into a stored conversation
//     (chapter Q&A); without them nothing is persisted.
//
// Two AI Gateways (created/ensured by update-client-account):
//   AI_GATEWAY_CHAT      — page IA Lumaris (/api/ai/chat, conversations)
//   AI_GATEWAY_WORKSPACE — workspace learning (/run callers)
//
// Conversations are kept in AI Gateway logs (existing system) AND indexed
// in Vectorize (env.VECTORIZE) for semantic search.

import { AIfunction } from "./backend/ai/index.js";
import { callModel } from "./backend/ai/core.js";
import { getGatewayMetadata } from "./backend/ai/gateway_metadata.js";

const JSON_HEADERS = { "Content-Type": "application/json" };

function resolveGatewayId(env, gateway) {
  if (!gateway || gateway === "workspace") return env.AI_GATEWAY_WORKSPACE || env.AI_GATEWAY_CHAT || env.GATEWAY_ID;
  if (gateway === "chat") return env.AI_GATEWAY_CHAT || env.AI_GATEWAY_WORKSPACE || env.GATEWAY_ID;
  return gateway; // explicit gateway id
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/^\/+/, "");
    const method = request.method;

    try {
      let body = null;
      if (method !== "GET" && method !== "HEAD") {
        const contentType = request.headers.get("content-type") || "";
        if (contentType.includes("multipart/form-data")) {
          body = await request.formData();
        } else {
          try {
            body = JSON.parse(await request.text());
          } catch {
            body = {};
          }
        }
      }

      // Internal model runner — workspace/learning calls land here.
      // With conversationId/conversationName the exchange is logged to the
      // gateway AND indexed in Vectorize (chapter Q&A → "chapter-<id>"
      // conversations); without them it is a stateless generation call.
      if (path === "run" && method === "POST") {
        const model = body?.model;
        if (!model) return Response.json({ ok: false, error: "model is required" }, { status: 400, headers: JSON_HEADERS });
        const requestedGateway = body?.gateway || "workspace";
        const gatewayId = resolveGatewayId(env, requestedGateway);
        const wantsConversation = !!(body?.conversationId || body?.conversationName);
        const result = await callModel(env, model, body?.prompt ?? body?.text ?? "", {
          maxTokens: body?.maxTokens,
          gatewayId,
          useGroq: requestedGateway === "workspace" || requestedGateway === env.AI_GATEWAY_WORKSPACE,
          ctx,
          conversationId: body?.conversationId || null,
          conversationName: body?.conversationName || null,
          titleGenerationModel: body?.titleGenerationModel || null,
        }, wantsConversation ? getGatewayMetadata : null);
        return Response.json(result, { headers: JSON_HEADERS });
      }

      // AI Search retrieval — workspace callers look up relevant D1-backed
      // documents (chapters, sessions, tasks, school data) before prompting
      // the model. Returns { ok, chunks } — never throws for missing
      // instances so callers can fall back to direct D1 descriptors.
      if (path === "search" && method === "POST") {
        const instance = String(body?.instance || "");
        if (!/^[a-z0-9][a-z0-9-]{0,62}$/i.test(instance)) {
          return Response.json({ ok: false, error: "invalid instance name" }, { headers: JSON_HEADERS });
        }
        if (!env.AI_SEARCH?.get) {
          return Response.json({ ok: false, error: "AI_SEARCH binding not configured" }, { headers: JSON_HEADERS });
        }
        try {
          const inst = env.AI_SEARCH.get(instance);
          const result = await inst.search({
            query: String(body?.query || "").slice(0, 2000),
            ai_search_options: {
              retrieval: {
                max_num_results: Math.min(50, Math.max(1, Number(body?.topK) || 8)),
                match_threshold: body?.threshold ?? 0.35,
                ...(body?.filters && typeof body.filters === "object" ? { filters: body.filters } : {}),
              },
            },
          });
          return Response.json({ ok: true, chunks: result?.chunks || [] }, { headers: JSON_HEADERS });
        } catch (e) {
          return Response.json({ ok: false, error: e?.message || "AI Search failed" }, { headers: JSON_HEADERS });
        }
      }

      // Everything else goes through the AI router (categories, chat,
      // conversations, limits, <category>/ask…). The query string matters
      // (conversations?limit=&offset=).
      const subpath = path + url.search;
      const result = await AIfunction(env, subpath, method, request.headers, body, request, ctx);
      return Response.json(result, { headers: JSON_HEADERS });
    } catch (e) {
      console.error("AI worker error:", e?.stack || e);
      return Response.json(
        { error: e?.message || "Internal error" },
        { status: 500, headers: JSON_HEADERS }
      );
    }
  },
};
