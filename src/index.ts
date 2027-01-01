// ai-client-worker — all Lumaris AI calls live here.
//
// Routes (called through the AI_CLIENT service binding from
// main-client-worker; paths are relative, no /api prefix):
//   GET/POST /<category|chat|conversations|limits|...>  → AIfunction
//   POST /speech {text}                                  → Luma's voice (WAV)
//   POST /conversation-record {conversationId, …}        → stores one exchange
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
import { translateWithGemini } from "./backend/ai/translate.js";
import { callModel, recordExchange } from "./backend/ai/core.js";
import { synthesizeLumaSpeech } from "./backend/ai/speech.js";
import { getGatewayMetadata } from "./backend/ai/gateway_metadata.js";
import { enrichHomework, updateHomeworkTask } from "./backend/ai/enrich_homework.js";
import { listModels } from "./backend/ai/models.js";
import { AIProviderAdmin } from "./backend/ai/provider_admin.js";
import { getAIProvider, getProviderToken } from "./backend/ai/provider_config.js";
import { recordRates } from "./backend/ai/quotas.js";
import { checkAiModels } from "./backend/ai/model_watch.js";
import { job, logInfo, logError, errMsg } from "./log.js";

const JSON_HEADERS = { "Content-Type": "application/json", "Cache-Control":"no-store" };

function resolveGatewayId(env, gateway) {
  if (!gateway || gateway === "workspace") return env.AI_GATEWAY_WORKSPACE || env.AI_GATEWAY_CHAT || env.GATEWAY_ID;
  if (gateway === "chat") return env.AI_GATEWAY_CHAT || env.AI_GATEWAY_WORKSPACE || env.GATEWAY_ID;
  return gateway; // explicit gateway id
}

async function handle(request, env, ctx) {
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
          context: body?.context || null,
          userId: body?.userId || null,
          plan: body?.plan || null,
          webSearch: body?.webSearch || null,
          webSearchQuery: body?.webSearchQuery || null,
          chatPreferences: body?.chatPreferences || null,
          image: body?.image || null,
          conversationId: body?.conversationId || null,
          conversationName: body?.conversationName || null,
          titleGenerationModel: body?.titleGenerationModel || null,
        }, wantsConversation ? getGatewayMetadata : null);
        return Response.json(result, { headers: JSON_HEADERS });
      }

      // Luma's voice. Spoken text and audio are neither stored nor logged.
      if (path === "speech" && method === "POST") {
        const result: any = await synthesizeLumaSpeech(env, body);
        const status = result.ok ? 200 : result.error === "invalid_speech" ? 400 : 503;
        return Response.json(result, { status, headers: JSON_HEADERS });
      }

      // One finished Luma exchange, kept in the "chat" gateway.
      if (path === "conversation-record" && method === "POST") {
        const conversationId = String(body?.conversationId || "");
        const userId = String(body?.userId || "").slice(0, 180);
        if (!/^[\w-]{8,160}$/.test(conversationId) || !userId) {
          return Response.json({ ok: false, error: "invalid_conversation" }, { status: 400, headers: JSON_HEADERS });
        }
        const result = await recordExchange(env, {
          conversationId, userId,
          conversationName: String(body?.conversationName || "Luma").slice(0, 100),
          userText: String(body?.userText || ""),
          assistantText: String(body?.assistantText || ""),
          isNew: body?.isNew === true,
        });
        return Response.json(result, { status: result.ok ? 200 : 503, headers: JSON_HEADERS });
      }

      if (path === "translate" && method === "POST") {
        return Response.json(await translateWithGemini(env, body), { headers: JSON_HEADERS });
      }

      if (path === "providers" || path.startsWith("providers/")) {
        return Response.json(await AIProviderAdmin(env, path.slice("providers".length), method, body), { headers: JSON_HEADERS });
      }

      // Speech-to-text — workspace voice import on browsers without the Web
      // Speech API (Firefox, Safari, Opera…). Accepts {audio: base64, mime}
      // and forwards to Groq Whisper (whisper-large-v3, ~10× realtime).
      if (path === "transcribe" && method === "POST") {
        const groqConfig = await getAIProvider(env, "groq");
        const groqToken = await getProviderToken(env, "groq");
        if (!groqConfig || !groqToken) return Response.json({ ok: false, error: "Groq n’est pas configuré." }, { status: 500, headers: JSON_HEADERS });
        const b64 = String(body?.audio || "");
        const mime = String(body?.mime || "audio/webm").slice(0, 60);
        // Dictation language — ISO-639-1 ("fr", "en"…). Invalid/missing → French.
        // Latin ("la") is not a Whisper language → omit it (auto-detect).
        const rawLang = String(body?.lang || "").trim().toLowerCase();
        const whisperLang = /^[a-z]{2}$/.test(rawLang) ? rawLang : "fr";
        if (!b64) return Response.json({ ok: false, error: "audio is required" }, { status: 400, headers: JSON_HEADERS });
        if (b64.length > 40 * 1024 * 1024) {
          return Response.json({ ok: false, error: "audio too large (max ~30 Mo)" }, { status: 413, headers: JSON_HEADERS });
        }
        try {
          const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
          const ext = mime.includes("mp4") || mime.includes("aac") || mime.includes("m4a") ? "m4a"
            : mime.includes("ogg") ? "ogg"
            : mime.includes("mpeg") || mime.includes("mp3") ? "mp3"
            : mime.includes("wav") ? "wav" : "webm";
          const fd = new FormData();
          fd.append("file", new Blob([bytes], { type: mime }), `audio.${ext}`);
          const speech = groqConfig.request_format?.speech;
          fd.append("model", speech?.model || "whisper-large-v3");
          if (whisperLang !== "la") fd.append("language", whisperLang);
          fd.append("response_format", "json");
          const gatewayId = env.AI_GATEWAY_WORKSPACE || env.AI_GATEWAY_CHAT || env.GATEWAY_ID;
          const useGateway = groqConfig.cloudflare_managed && env.CLOUDFLARE_ACCOUNT_ID && gatewayId && groqConfig.gateway_route;
        const base = useGateway
            ? `https://gateway.ai.cloudflare.com/v1/${env.CLOUDFLARE_ACCOUNT_ID}/${gatewayId}/${groqConfig.gateway_route}`
            : groqConfig.provider_url.replace(/\/$/, "");
          const headers: Record<string, string> = groqToken ? { Authorization: `Bearer ${groqToken}` } : {};
          if (useGateway && env.AI_GATEWAY_AUTH_TOKEN) headers["cf-aig-authorization"] = `Bearer ${env.AI_GATEWAY_AUTH_TOKEN}`;
          const res = await fetch(base + (speech?.path || "/audio/transcriptions"), {
            method: "POST",
            headers,
            body: fd,
            redirect: "manual",
            signal: AbortSignal.timeout(60000),
          });
          const data: any = await res.json().catch(() => ({}));
          await recordRates(env, "groq", "whisper-large-v3", res, data, !useGateway);
          if (!res.ok) {
            logError("ai.transcribe.rejected", { status: res.status, error: String(data?.error?.message || "").slice(0, 300) });
            return Response.json({ ok: false, error: "transcription_unavailable" }, { status: 502, headers: JSON_HEADERS });
          }
          const responseText = String(data?.[speech?.response_path || "text"] || "").trim();
          return Response.json({ ok: true, text: responseText }, { headers: JSON_HEADERS });
        } catch (e: any) {
          logError("ai.transcribe.failed", { error: errMsg(e) });
          return Response.json({ ok: false, error: "transcription_unavailable" }, { status: 500, headers: JSON_HEADERS });
        }
      }

      // Live model catalogs for the settings AI-preferences picker.
      if (path === "models" && method === "GET") {
        const provider = url.searchParams.get("provider") || "";
        const result = await listModels(env, provider);
        return Response.json(result, { status: result?.ok ? 200 : 400, headers: JSON_HEADERS });
      }

      // Homework enrichment — ed-client-worker's EDsync posts each NEW ED
      // devoir here; we retrieve workspace context via AI Search and return
      // a filled task-fields draft (created later with validated=false).
      if (path === "enrich-homework" && method === "POST") {
        const result = await enrichHomework(env, body, ctx);
        return Response.json(result, { headers: JSON_HEADERS });
      }

      // Homework update — ed-client-worker's EDsync posts here when an
      // existing devoir is modified or deleted; returns updated task fields
      // + a French explanation of the change.
      if (path === "update-homework-task" && method === "POST") {
        const result = await updateHomeworkTask(env, body, ctx);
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
          logError("ai.search.failed", { instance, error: errMsg(e) });
          return Response.json({ ok: false, error: "search_unavailable" }, { headers: JSON_HEADERS });
        }
      }

      // Everything else goes through the AI router (categories, chat,
      // conversations, limits, <category>/ask…). The query string matters
      // (conversations?limit=&offset=).
      const subpath = path + url.search;
      const result = await AIfunction(env, subpath, method, request.headers, body, request, ctx);
      return Response.json(result, { headers: JSON_HEADERS });
    } catch (e) {
      logError("ai.request.error", { path, method, error: errMsg(e) });
      return Response.json(
        { error: "service_unavailable" },
        { status: 500, headers: JSON_HEADERS }
      );
    }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.origin !== "https://ai.internal") return new Response(null, {status:404});
    const t0 = Date.now();
    const path = url.pathname.replace(/^\/+/, "") + url.search;
    try {
      const res = await handle(request, env, ctx);
      logInfo("http.request", { method: request.method, path, status: res.status, ms: Date.now() - t0 });
      return res;
    } catch (e) {
      logError("http.request.failed", { method: request.method, path, error: errMsg(e), ms: Date.now() - t0 });
      return Response.json(
        { error: "service_unavailable" },
        { status: 500, headers: JSON_HEADERS }
      );
    }
  },

  // Queue consumer — crons-client-worker enqueues {job:"check-models"} for
  // the daily AI-model availability check. Runs off the request path so
  // client traffic always takes precedence.
  async queue(batch, env) {
    for (const message of batch.messages) {
      const body: any = message.body;
      if (body?.job !== "check-models") {
        message.ack();
        continue;
      }
      try {
        const result = await job("queue-check-models", () => checkAiModels(env));
        logInfo("ai.queue.done", result);
        message.ack();
      } catch (e) {
        logError("ai.queue.failed", { job: body?.job, error: errMsg(e) });
        message.retry();
      }
    }
  },
};
