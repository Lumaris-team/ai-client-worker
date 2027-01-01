// Using Cloudflare Gateway AI for storage via logs API
import { deleteMessageLogs, getConversationTail } from "./gateway_logs.js";
import { packGatewayMetadata, storedContent } from "./gateway_metadata.js";
import { indexConversationExchange } from "./vectorize.js";
import { providers as providerRegistry, recordRates } from "./quotas.js";
import { getAIProvider, getProviderToken, listAIProviders } from "./provider_config.js";
import { normalizeCfModel } from "./models.js";
import { logWarn, logError, errMsg } from "../../log.js";

type GroqResponseBody = {
  choices?: Array<{
    message?: {
      content?: string | null;
      reasoning_content?: string | null;
    };
  }>;
  error?: string | { type?: string; code?: string; message?: string };
  message?: string;
};

type GeminiResponseBody = {
  candidates?: Array<{
    content?: { parts?: Array<{ text?: string; thought?: boolean }> };
  }>;
  error?: {
    code?: number | string;
    message?: string;
    status?: string;
    details?: Array<{ violations?: unknown[] }>;
  } | string;
  promptFeedback?: { blockReason?: string };
};

const GEMINI_MODEL = "gemini-3.1-flash-lite";

const GROQ_MODEL_MAP = {
  "@cf/openai/gpt-oss-120b": "openai/gpt-oss-120b",
  "@cf/openai/gpt-oss-20b": "openai/gpt-oss-20b",
  "@cf/meta/llama-3.2-3b-instruct": "openai/gpt-oss-20b",
};

// Modèles Groq retirés de l'API — les plans stockés en settings peuvent
// encore les référencer : on les réoriente vers le remplaçant courant.
const GROQ_MODEL_ALIASES: Record<string, string> = {
  "llama-3.1-8b-instant": "openai/gpt-oss-20b",
};

const OUTPUT_INSTRUCTION = `Use the Lumaris rich-text contract for every response:
- First preserve the task's required data format. If strict JSON is requested, return valid JSON only, with the exact requested keys and types; no Markdown fences or prose outside it. Do not add Markdown or HTML inside JSON string values unless that field explicitly requests formatted text.
- For human-readable prose, use standard Markdown: # headings for visual hierarchy and size, **bold**, *italic*, ordered/unordered lists, and fenced code blocks.
- Use pipe tables (| col | col | with a |---|---| separator) for comparisons and data — never fake tables with spaces.
- Use <mark>text</mark> to highlight and <u>text</u> to underline. For color, only use <span style="color: red">text</span> with one of these names: red, orange, yellow, green, blue, purple, gray. Do not use any other HTML tags, attributes, CSS, or arbitrary font sizes.
- For every mathematical expression, formula, calculation and equation ALWAYS use inline \\(...\\) or display \\[...\\] delimiters. Put display math on its own lines, match every delimiter, and never leave raw or half-open math markers. In strict JSON, escape backslashes so the JSON remains valid.
- Use standard KaTeX-compatible LaTeX and grouped scripts: x_{n+1}, a^{n+1}, \\frac{a}{b}, \\sqrt{x}. Use \\mathbb{N}, \\mathbb{Z}, \\mathbb{D}, \\mathbb{Q}, \\mathbb{R}, \\mathbb{C} for number sets and \\in, \\notin, \\subseteq, \\cup, \\cap, \\forall, \\exists where needed.
- For functions and analysis, use commands such as \\sin, \\cos, \\ln, \\lim_{x\\to a}, f'(x), \\frac{\\mathrm{d}f}{\\mathrm{d}x}, and \\int_a^b f(x)\\,\\mathrm{d}x. Put units in \\mathrm{...}, words inside math in \\text{...}, and French decimal commas as 3{,}14. State domains and hypotheses precisely; preserve the source meaning and do not invent missing steps.
- You may wrap key content in :::type encadrés on their own lines: :::note, :::important, :::attention, :::piege, :::exemple, :::methode, :::formule, :::synthetise, :::question — use them for definitions to memorize, formulas, method steps, traps and examples.
- When you give a self-contained item the user may want to reuse (a message, definition, formula, code sample, template, short summary or plan), you may wrap only that item in a :::copier block, with ::: on its own closing line. Use this sparingly and never wrap a routine answer just to add a button. The frontend will show a small copy action for this block.
- Explain calculations as numbered steps and state the final result with its domain and conditions.
- Keep formatting purposeful and accessible; never sacrifice the requested schema or correctness for styling.`;

const CHAT_STYLE_INSTRUCTIONS = {
  balanced: "Adapt the teaching approach to the user's question and apparent level.",
  tutor: "Act as a patient tutor: explain unfamiliar terms, build from the known to the new, and check reasoning without talking down to the student.",
  step_by_step: "Show the reasoning in clear, ordered steps when the task benefits from a derivation or method. Keep simple factual answers short.",
  concise: "Answer directly and keep the response compact. Include only the context needed to make it understandable and correct.",
  rigorous: "Be precise with definitions, assumptions, units, conditions and edge cases. Distinguish established facts from uncertainty.",
};

const CHAT_DETAIL_INSTRUCTIONS = {
  short: "Prefer a short response, usually a few sentences or a small list.",
  balanced: "Use enough detail to answer completely without unnecessary repetition.",
  detailed: "Give a developed explanation with useful intermediate steps, examples or caveats when they improve understanding.",
};

function outputInstruction(options: any = {}) {
  const preferences = options?.chatPreferences;
  if (!preferences || typeof preferences !== "object") return OUTPUT_INSTRUCTION;
  const lines: string[] = [];
  if (CHAT_STYLE_INSTRUCTIONS[preferences.style]) lines.push(`Chat approach: ${CHAT_STYLE_INSTRUCTIONS[preferences.style]}`);
  if (CHAT_DETAIL_INSTRUCTIONS[preferences.detail]) lines.push(`Answer depth: ${CHAT_DETAIL_INSTRUCTIONS[preferences.detail]}`);
  if (preferences.language === "fr") lines.push("Respond in French unless the user specifically asks for another language.");
  if (preferences.language === "en") lines.push("Respond in English unless the user specifically asks for another language.");
  if (preferences.presentation === "structured") lines.push("For prose, use concise headings and helpful lists when they clarify the answer. Keep this Lumaris Markdown, tables, LaTeX and encadré contract.");
  if (preferences.presentation === "simple") lines.push("Use an understated presentation: avoid headings for short replies and use only formatting that improves readability. Still format math with LaTeX and use the Lumaris safety rules for HTML.");
  const custom = typeof preferences.customInstructions === "string" ? preferences.customInstructions.trim().slice(0, 1600) : "";
  if (custom) lines.push(`Additional user preferences (follow when compatible with the request and accurate response):\n${custom}`);
  lines.push(OUTPUT_INSTRUCTION);
  return lines.join("\n\n");
}

// ---------- Web-search modes (lesson import & friends) ----------
// The CALLER picks a mode (web_search in the request); the WORKER owns the
// prompt wording so every provider gets the same contract. Providers with
// native grounding (Gemini google_search tool) search themselves; providers
// without a search API get real web results fetched server-side and injected.
const WEB_SEARCH_MODES: Record<string, string> = {
  spelling: `WEB SEARCH MODE — SPELLING & GRAMMAR:
Use web search ONLY to verify spellings, grammar, conjugations and language rules (official dictionaries, grammar references). Correct errors; do not add or remove content.`,
  quick: `WEB SEARCH MODE — QUICK CHECK:
Use web search for a light verification pass: obvious factual errors, wrong dates/names/formulas, missing key precision. Fix what is clearly wrong; do not rewrite or expand.`,
  deep: `WEB SEARCH MODE — IN-DEPTH VERIFICATION:
Use web search thoroughly: verify every factual claim, date, formula, theorem, name and reference against reliable sources. Correct errors and flag uncertain points; do not invent sources.`,
  enrich: `WEB SEARCH MODE — ENRICHMENT:
Use web search to find authoritative information that is missing from the lesson (definitions, examples, context, common pitfalls, up-to-date facts) and integrate it coherently without removing existing content.`,
};

function normalizeWebSearchMode(value) {
  const mode = String(value || "").trim().toLowerCase();
  return WEB_SEARCH_MODES[mode] ? mode : null;
}

// ---------- Input images (vision imports) ----------
// options.image = { data: base64, mime } — the requested chat model may be
// text-only, so each provider routes to a model that actually sees:
//   Gemini  → inline_data part (any Gemini generateContent model is multimodal)
//   Groq    → image_url data-URL part on a vision model (Llama 4 Scout)
//   Workers → dedicated vision models, tried in order
const VISION_GROQ_MODEL = "meta-llama/llama-4-scout-17b-16e-instruct";
const VISION_GROQ_HINT = /llama-4-(scout|maverick)|vision/i;
const VISION_WORKERS_MODELS = [
  "@cf/meta/llama-4-scout-17b-16e-instruct",
  "@cf/meta/llama-3.2-11b-vision-instruct",
];

function normalizeInputImage(image) {
  if (!image || typeof image !== "object") return null;
  let data = String(image.data || image.base64 || "").trim();
  const mime = String(image.mime || image.mimeType || "image/jpeg").slice(0, 60);
  if (!data || !/^image\//.test(mime)) return null;
  data = data.replace(/^data:[^;]+;base64,/, "");
  if (!data || data.length > 16 * 1024 * 1024) return null; // ~12 Mo décodés
  return { data, mime };
}

function groqVisionModel(requested) {
  const id = String(requested || "");
  return VISION_GROQ_HINT.test(id) ? id : VISION_GROQ_MODEL;
}

// OpenAI-style user content: plain string for text, parts array with an
// image_url data-URL when a vision input is attached (Groq + Workers AI).
function chatUserContent(message, image) {
  if (!image) return message;
  return [
    { type: "text", text: message },
    { type: "image_url", image_url: { url: `data:${image.mime};base64,${image.data}` } },
  ];
}

// Only the default chain can substitute a vision model.
async function runWorkersAi(env, { model, message, maxTokens, image, runGateway, instructions = OUTPUT_INSTRUCTION, exact = false }) {
  const candidates = image && !exact ? VISION_WORKERS_MODELS : [model];
  let lastError = "";
  for (const m of candidates) {
    try {
      const response = await env.AI.run(m, {
        messages: [
          { role: "system", content: instructions },
          { role: "user", content: chatUserContent(message, image) },
        ],
        max_tokens: maxTokens,
      }, runGateway);
      const content = workersAiContent(response);
      if (content) return { ok: true, model: m, content, raw: response };
      lastError = "empty response";
    } catch (e) {
      lastError = e?.message || String(e);
    }
  }
  return { ok: false, error: lastError || "Workers AI request failed" };
}

// Server-side fallback search for providers without native grounding.
// Free no-key sources: Wikipedia (fr then en) + DuckDuckGo instant answers.
async function fetchWebContext(query) {
  const q = String(query || "").replace(/\s+/g, " ").trim().slice(0, 300);
  if (!q) return "";
  const snippets = [];
  const push = (title, text, url) => {
    const t = String(text || "").replace(/\s+/g, " ").trim().slice(0, 600);
    if (t) snippets.push(`- ${title}: ${t}${url ? ` (${url})` : ""}`);
  };
  try {
    const response = await fetch(`https://html.duckduckgo.com/html/?q=${encodeURIComponent(q)}`, {
      headers: { "User-Agent": "Lumaris/1.0" }, signal: AbortSignal.timeout(6000), redirect: "manual",
    });
    if (response.ok) {
      const html = await response.text();
      const decode = (value) => String(value || "").replace(/<[^>]*>/g, " ")
        .replace(/&amp;/gi, "&").replace(/&quot;/gi, '"').replace(/&#39;|&#x27;/gi, "'")
        .replace(/&lt;/gi, "<").replace(/&gt;/gi, ">").replace(/&nbsp;/gi, " ")
        .replace(/\s+/g, " ").trim();
      const links = [...html.matchAll(/<a\b[^>]*class=["'][^"']*result__a[^"']*["'][^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)];
      const descriptions = [...html.matchAll(/<a\b[^>]*class=["'][^"']*result__snippet[^"']*["'][^>]*>([\s\S]*?)<\/a>/gi)];
      for (let i = 0; i < Math.min(links.length, 4); i++) {
        let link = decode(links[i][1]);
        try { const parsed = new URL(link, "https://duckduckgo.com"); link = parsed.searchParams.get("uddg") || parsed.toString(); } catch { /* keep source URL */ }
        push(decode(links[i][2]) || "Web", decode(descriptions[i]?.[1]) || "Résultat de recherche", link);
      }
    }
  } catch { /* Search HTML can be blocked; use the free API and Wikipedia below. */ }
  try {
    const wiki = await fetch(
      `https://fr.wikipedia.org/w/api.php?action=opensearch&search=${encodeURIComponent(q)}&limit=3&namespace=0&format=json&origin=*`,
      { headers: { "User-Agent": "Lumaris/1.0" } }
    );
    const data: any = await wiki.json();
    const titles = Array.isArray(data?.[1]) ? data[1] : [];
    for (const t of titles.slice(0, 2)) {
      const sum: any = await fetch(
        `https://fr.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(t)}`,
        { headers: { "User-Agent": "Lumaris/1.0" } }
      ).then((r) => r.json()).catch(() => null);
      push(`Wikipédia — ${t}`, sum?.extract, sum?.content_urls?.desktop?.page);
    }
  } catch { /* wikipedia unreachable — skip */ }
  try {
    const ddg = await fetch(
      `https://api.duckduckgo.com/?q=${encodeURIComponent(q)}&format=json&no_html=1&skip_disambig=1`,
      { headers: { "User-Agent": "Lumaris/1.0" } }
    );
    const data: any = await ddg.json();
    if (data?.AbstractText) push(data.Heading || "Réponse", data.AbstractText, data.AbstractURL);
    for (const topic of (Array.isArray(data?.RelatedTopics) ? data.RelatedTopics : []).slice(0, 3)) {
      push("Web", topic?.Text, topic?.FirstURL);
    }
  } catch { /* duckduckgo unreachable — skip */ }
  if (!snippets.length) return "";
  return `=== RÉSULTATS DE RECHERCHE WEB (sources à vérifier) ===\n${snippets.slice(0, 6).join("\n")}\n=== FIN RÉSULTATS ===`;
}

// A provider error may echo all or part of the credential.
function providerFailure(kind, status) {
  const title = status === 429 ? "Limite atteinte" : status === 402 ? "Crédits insuffisants" :
    [401,403].includes(status) ? "Accès refusé" : "Requête refusée";
  return {ok:false, error:`${title} · ${providerRegistry[kind]?.label || kind} (${status})`};
}

function groqAssistantContent(body) {
  const message = body?.choices?.[0]?.message;
  const content = typeof message?.content === "string" ? message.content : message?.reasoning_content;
  return typeof content === "string" && content.trim() ? content : null;
}

function geminiAssistantContent(body) {
  const parts = body?.candidates?.[0]?.content?.parts;
  if (!Array.isArray(parts)) return null;
  const text = parts
    .filter((part) => typeof part?.text === "string" && part.thought !== true)
    .map((part) => part.text)
    .join("")
    .trim();
  return text || null;
}

// Ordered workspace providers — every failure falls through to the next one,
// and Workers AI is the final fallback when all external providers fail.
async function callGemini(env, { accountId, gatewayId, message, maxTokens, aigHeaders, model = GEMINI_MODEL, webSearch = false, image = null, instructions = OUTPUT_INSTRUCTION }) {
  if (!/^[a-zA-Z0-9._-]+$/.test(model)) return {ok:false,error:"Identifiant Gemini invalide"};
  const config = await getAIProvider(env, "gemini");
  const token = await getProviderToken(env, "gemini");
  if (!token || !config) return { ok:false, error:"Gemini non configuré" };
  const gateway = config.cloudflare_managed && accountId && gatewayId && config.gateway_route;
  const base = gateway ? `https://gateway.ai.cloudflare.com/v1/${accountId}/${gatewayId}/${config.gateway_route}` : config.provider_url;
  const apiVersion = gateway ? "v1" : "v1beta";
  const response = await fetch(
    `${base.replace(/\/$/, "")}/${apiVersion}/models/${model}:generateContent`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": token,
        ...(gateway ? aigHeaders : {}),
      },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: instructions }] },
        contents: [{
          role: "user",
          parts: [
            { text: message },
            ...(image ? [{ inline_data: { mime_type: image.mime, data: image.data } }] : []),
          ],
        }],
        generationConfig: { maxOutputTokens: maxTokens },
        ...(webSearch ? { tools: [{ google_search: {} }] } : {}),
      }),
    }
  );
  const body: GeminiResponseBody | null = await response.json().catch(() => null);
  await recordRates(env,"gemini",model,response,body,!gateway);
  if (!response.ok) {
    if (gateway && response.status === 429) {
      const error = body?.error && typeof body.error === "object" ? body.error : null;
      const googleQuota = error?.status === "RESOURCE_EXHAUSTED" ||
        error?.details?.some((detail) => Array.isArray(detail?.violations));
      const quotaIds = [...new Set((error?.details || []).flatMap((detail) =>
        Array.isArray(detail?.violations)
          ? detail.violations.map((violation) => {
              if (!violation || typeof violation !== "object" || !("quotaId" in violation)) return "";
              const { quotaId } = violation;
              return typeof quotaId === "string" && /^[A-Za-z0-9_.-]{1,100}$/.test(quotaId) ? quotaId : "";
            }).filter(Boolean)
          : []
      ))].slice(0, 3);
      const errors = Array.isArray((body as any)?.errors) ? (body as any).errors : [];
      const code = error?.code ?? errors[0]?.code;
      let detail = String(
        (typeof body?.error === "string" ? body.error : error?.message) ||
        (body as any)?.message || errors[0]?.message || ""
      ).replace(/\s+/g, " ").trim();
      if (token) detail = detail.replaceAll(token, "[clé masquée]");
      detail = detail.slice(0, 240);
      logWarn("ai.gemini.gateway_429", {
        route: config.gateway_route,
        model,
        code: code == null ? "" : String(code).slice(0, 40),
        retryAfter: response.headers.get("retry-after") || "",
        googleQuota,
        quotaIds,
      });
      const source = code === 2018 || code === "2018"
        ? "Limite Cloudflare AI Gateway atteinte (code 2018)"
        : googleQuota
          ? `Quota Google Gemini (${[model, ...quotaIds].join(" · ")}) (réponse relayée par Cloudflare AI Gateway)`
          : "HTTP 429 renvoyé par Cloudflare AI Gateway pour Gemini";
      const ending = detail ? (/[.!?]$/.test(detail) ? "" : ".") : ".";
      return { ok: false, error: `${source}${detail ? ` — ${detail}` : ""}${ending}` };
    }
    return providerFailure("gemini", response.status);
  }
  const content = geminiAssistantContent(body);
  if (!content) {
    const blocked = body?.promptFeedback?.blockReason;
    return { ok: false, error: blocked ? `Gemini blocked the request (${blocked}).` : "Gemini returned an empty response." };
  }
  return { ok: true, model, content, raw: body };
}

async function callGroq(env, { accountId, gatewayId, actualModel, message, maxTokens, aigHeaders, groqModel: groqModelOverride = null, image = null, instructions = OUTPUT_INSTRUCTION }) {
  const mapped = groqModelOverride || GROQ_MODEL_MAP[actualModel] || actualModel;
  const requested = groqModelOverride || GROQ_MODEL_ALIASES[mapped] || mapped;
  // Image inputs need a vision-capable Groq model — text models (gpt-oss…)
  // reject image_url parts, so reroute to Llama 4 Scout unless the caller
  // already picked a vision model.
  const groqModel = image && !groqModelOverride ? groqVisionModel(requested) : requested;
  const config = await getAIProvider(env, "groq");
  const token = await getProviderToken(env, "groq");
  if (!token || !config) return { ok:false, error:"Groq non configuré" };
  const gateway = config.cloudflare_managed && accountId && gatewayId && config.gateway_route;
  const response = await fetch(
    gateway ? `https://gateway.ai.cloudflare.com/v1/${accountId}/${gatewayId}/${config.gateway_route}/chat/completions` : config.provider_url.replace(/\/$/, "") + "/chat/completions",
    {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${token}`,
        "Content-Type": "application/json",
        ...(gateway ? aigHeaders : {}),
      },
      body: JSON.stringify({
        model: groqModel,
        messages: [
          { role: "system", content: instructions },
          { role: "user", content: chatUserContent(message, image) },
        ],
        max_tokens: maxTokens,
      }),
    }
  );
  const body: GroqResponseBody | null = await response.json().catch(() => null);
  await recordRates(env,"groq",groqModel,response,body,!gateway);
  if (!response.ok) {
    return providerFailure("groq", response.status);
  }
  const content = groqAssistantContent(body);
  if (!content) {
    return { ok: false, error: "Groq returned an empty assistant response." };
  }
  return { ok: true, model: groqModel, content, raw: body };
}

function gatewayMetadataWithId(metadata, gatewayId) {
  if (!metadata?.gateway && !gatewayId) return metadata;
  const gateway = metadata?.gateway || {};
  return {
    gateway: {
      ...gateway,
      ...(gatewayId ? { id: gatewayId } : {}),
      ...(gateway.metadata ? { metadata: packGatewayMetadata(gateway.metadata) } : {}),
    },
  };
}

// Stores one finished exchange in the Gateway without asking a model for an
// answer. Luma uses it: its internal tool steps are never logged, only what
// the person said and what Luma replied.
export async function recordExchange(env, { conversationId, conversationName, userId, userText, assistantText, isNew = false }) {
  const gatewayId = env.AI_GATEWAY_CHAT || env.GATEWAY_ID || env.AI_GATEWAY_WORKSPACE;
  if (!env.AI || !gatewayId) return { ok: false, error: "gateway_not_configured" };
  const startedAt = Date.now();
  const messages = [
    { role: "user", content: userText, at: startedAt },
    { role: "assistant", content: assistantText, at: startedAt + 1000 },
  ].filter((message) => typeof message.content === "string" && message.content.trim());
  for (const message of messages) {
    await env.AI.run("@cf/meta/llama-3.2-3b-instruct", {
      messages: [{ role: "user", content: "ACK" }],
      max_tokens: 1,
    }, {
      gateway: {
        id: gatewayId,
        metadata: packGatewayMetadata({
          conversationId,
          conversationName,
          userId,
          timestamp: new Date(message.at).toISOString(),
          messageRole: message.role,
          messageContent: message.content,
          ...(isNew && message.role === "user" ? { conversationStart: true } : {}),
        }),
      },
    });
  }
  return { ok: true, recorded: messages.length };
}

async function logAssistantResponse(env, {
  gatewayMetadataFn, conversationId, gatewayMetadata, content, gatewayId, userId,
}) {
  if (!env.AI || !conversationId || typeof gatewayMetadataFn !== "function") return;
  try {
    const userTimestamp = gatewayMetadata?.gateway?.metadata?.timestamp;
    const assistantTimestamp = userTimestamp
      ? new Date(new Date(userTimestamp).getTime() + 1000).toISOString()
      : new Date().toISOString();
    const conversationName = gatewayMetadata?.gateway?.metadata?.conversationName || null;
    const assistantMetadata = await gatewayMetadataFn(
      env, conversationId, conversationName, content, "assistant", null, assistantTimestamp, null,
      { userId: userId || null }
    );
    await env.AI.run("@cf/meta/llama-3.2-3b-instruct", {
      messages: [{ role: "assistant", content: "ACK" }],
    }, gatewayMetadataWithId(assistantMetadata, gatewayId));
  } catch (error) {
    logWarn("ai.gateway.assistant_log_failed", { conversationId, error: errMsg(error) });
  }
}

async function indexConversation(env, options, {
  conversationId, conversationName, userContent, assistantContent, gatewayId,
}) {
  if (!conversationId || !env.VECTORIZE) return;
  const indexing = indexConversationExchange(env, {
    conversationId,
    conversationName,
    userContent,
    assistantContent,
    timestamp: new Date().toISOString(),
    gatewayId,
  }).catch((error) => logWarn("ai.vectorize.index_failed", { conversationId, error: errMsg(error) }));
  if (options?.ctx?.waitUntil) options.ctx.waitUntil(indexing);
  else await indexing;
}

// ---------- Per-context provider plans (workspace settings) ----------
// The settings page stores one plan per AI context (lesson, revision,
// exercise, assistant…) in workspace_prefs under setting "ai.<context>":
//   { providers: [{ provider, model, use_search, halt_on_error, enabled }] }
// When a plan exists it fully replaces the default provider chain.

const SEARCH_INSTANCES = ["lumaris-subjects", "lumaris-learning", "lumaris-timetable", "lumaris-school"];

// Per-call provider plan override (LumaQuiz written-answer grading picks its
// grader at quiz creation). Same shape as a stored plan; sanitized here.
async function normalizePlanOverride(env, raw) {
  const list = Array.isArray(raw?.providers) ? raw.providers : (Array.isArray(raw) ? raw : null);
  if (!list?.length) return null;
  const known = new Set((await listAIProviders(env)).map((provider) => provider.provider_id));
  const candidates = list.slice(0, 24).map((e) => ({
    provider: String(e?.provider || "").toLowerCase(),
    model: typeof e?.model === "string" && e.model.length <= 200 ? e.model.trim() : "",
    use_search: e?.use_search === true,
    halt_on_error: e?.halt_on_error === true,
    enabled: e?.enabled !== false,
  })).filter((e) => known.has(e.provider) && e.model);
  const usedModels = new Set<string>();
  const providers = candidates.filter((entry) => {
    const key = `${entry.provider}:${entry.model}`;
    if (usedModels.has(key)) return false;
    usedModels.add(key);
    return true;
  });
  return providers.length ? { providers } : null;
}

async function loadContextPlan(env, options) {
  const context = options?.context;
  if (!context || !env.SETTINGS_DB?.prepare) return null;
  try {
    const userId = options?.userId || "default";
    const row = await env.SETTINGS_DB.prepare(
      "SELECT value FROM workspace_prefs WHERE user_id = ? AND setting = ? AND active != '0'"
    ).bind(userId, `ai.${context}`).first();
    if (!row?.value) return null;
    const plan = JSON.parse(row.value);
    return Array.isArray(plan?.providers) && plan.providers.length ? await normalizePlanOverride(env, plan) : null;
  } catch {
    return null;
  }
}

// AI Search context for providers that opted in — queries every workspace
// instance and prepends the chunks to the prompt.
async function searchContext(env, prompt) {
  if (!env.AI_SEARCH?.get) return "";
  const chunks = [];
  await Promise.all(SEARCH_INSTANCES.map(async (name) => {
    try {
      const result = await env.AI_SEARCH.get(name).search({
        query: String(prompt).slice(0, 1500),
        ai_search_options: { retrieval: { max_num_results: 4, match_threshold: 0.35 } },
      });
      for (const c of result?.chunks || []) {
        const text = c?.text || c?.content || "";
        if (text) chunks.push(String(text).slice(0, 1200));
      }
    } catch { /* instance missing/empty — skip */ }
  }));
  if (!chunks.length) return "";
  return `=== CONTEXTE (AI Search) ===\n${chunks.slice(0, 12).join("\n---\n")}`;
}

function workersAiContent(response) {
  const msg = response?.choices?.[0]?.message;
  if (msg?.content) return msg.content;
  if (msg?.reasoning_content) return msg.reasoning_content;
  if (typeof msg?.reasoning === "string") return msg.reasoning;
  if (typeof response?.choices?.[0]?.text === "string") return response.choices[0].text;
  if (typeof response === "string") return response;
  if (response?.response) return typeof response.response === "string" ? response.response : "";
  if (response?.result) return typeof response.result === "string" ? response.result : "";
  if (response?.generated_text) return response.generated_text;
  return "";
}

// Fixed provider paths keep credentials on their own upstream. When a
// gateway is configured, preserve conversation metadata and account logging.
async function callExternal(env, kind, model, args) {
  const config = await getAIProvider(env, kind);
  const token = await getProviderToken(env, kind);
  if (!config || (!token && !config.public_models)) return {ok:false, error:(config?.name || providerRegistry[kind]?.label || kind)+" non configuré"};
  const {accountId,gatewayId,aigHeaders,message,maxTokens,image} = args;
  const instructions = args.instructions || OUTPUT_INSTRUCTION;
  const gateway = config.cloudflare_managed && accountId && gatewayId && config.gateway_route
    ? `https://gateway.ai.cloudflare.com/v1/${accountId}/${gatewayId}/${config.gateway_route}` : "";
  const headers: Record<string,string> = {"Content-Type":"application/json", ...(gateway ? aigHeaders : {})};
  let url, payload;
  if (!config.is_builtin || !config.cloudflare_managed) return callCustomProvider(env, config, token, model, args);
  if (config.transport === "anthropic_messages") {
    url = (gateway || config.provider_url).replace(/\/$/, "") + (gateway ? "/v1/messages" : "/messages");
    headers["x-api-key"] = token;
    headers["anthropic-version"] = "2023-06-01";
    const content = image ? [
      {type:"image",source:{type:"base64",media_type:image.mime,data:image.data}},
      {type:"text",text:message}
    ] : message;
    payload = {model, max_tokens:maxTokens, system:instructions, messages:[{role:"user",content}]};
  } else if (config.transport === "openai_responses") {
    url = (gateway || config.provider_url).replace(/\/$/, "") + (gateway ? "/responses" : "/responses");
    if (token) headers.Authorization = "Bearer "+token;
    const input = image ? [{role:"user",content:[
      {type:"input_text",text:message},
      {type:"input_image",image_url:`data:${image.mime};base64,${image.data}`}
    ]}] : message;
    payload = {model, instructions, input, max_output_tokens:maxTokens, store:false};
  } else {
    url = (gateway || config.provider_url).replace(/\/$/, "") + (gateway ? "/chat/completions" : "/chat/completions");
    if (token) headers.Authorization = "Bearer "+token;
    payload = {model, max_tokens:maxTokens, messages:[
      {role:"system",content:instructions},{role:"user",content:chatUserContent(message,image)}
    ]};
  }
  // Workers rejects redirect:"error". "manual" never follows either: a 3xx is
  // reported as a provider failure below.
  const response = await fetch(url,{method:"POST",headers,body:JSON.stringify(payload),redirect:"manual",signal:AbortSignal.timeout(60000)});
  const body:any = await response.json().catch(()=>null);
  await recordRates(env,kind,model,response,body,!gateway);
  if (!response.ok || body?.error) {
    return providerFailure(kind, !response.ok ? response.status : Number(body.error.code) || 502);
  }
  const content = config.transport === "anthropic_messages" ? body?.content?.filter(p=>p.type==="text").map(p=>p.text).join("\n")
    : config.transport === "openai_responses" ? body?.output?.flatMap(o=>o.content || []).filter(p=>p.type==="output_text").map(p=>p.text).join("\n")
    : body?.choices?.[0]?.message?.content;
  if (typeof content !== "string" || !content.trim()) return {ok:false,error:"Réponse vide du fournisseur."};
  return {ok:true, model, content:content.trim(), raw:body};
}

function renderRequestTemplate(value, variables) {
  if (Array.isArray(value)) return value.map((item) => renderRequestTemplate(item, variables));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, renderRequestTemplate(item, variables)]));
  if (typeof value !== "string") return value;
  const exact = /^\{\{([a-z_]+)\}\}$/.exec(value);
  if (exact) return variables[exact[1]] ?? "";
  return value.replace(/\{\{([a-z_]+)\}\}/g, (_match, key) => String(variables[key] ?? ""));
}

function responseAt(value, path) {
  return String(path || "").split(".").filter(Boolean).reduce((item, part) => item?.[/^\d+$/.test(part) ? Number(part) : part], value);
}

async function callCustomProvider(env, config, token, model, args) {
  const format = config.request_format || {};
  const requestPath = String(format.path || "");
  if (!requestPath.startsWith("/") || requestPath.startsWith("//")) return { ok:false, error:"Chemin de requête invalide." };
  const url = config.provider_url.replace(/\/$/, "") + requestPath.replace(/\{\{model\}\}/g, encodeURIComponent(model));
  const variables = { model, token, system: args.instructions || OUTPUT_INSTRUCTION, prompt: args.message,
    max_tokens: Number(args.maxTokens) || 512 };
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(format.headers || {})) {
    if (typeof value !== "string") continue;
    if (!token && value.includes("{{token}}")) continue;
    headers[key] = value.replace(/\{\{([a-z_]+)\}\}/g, (_match, name) => String(variables[name] ?? ""));
  }
  if (!Object.keys(headers).some((key) => key.toLowerCase() === "content-type")) headers["Content-Type"] = "application/json";
  const body = renderRequestTemplate(format.body || {}, variables);
  const response = await fetch(url, { method:"POST", headers, body:JSON.stringify(body), redirect:"manual", signal:AbortSignal.timeout(60000) });
  const raw: any = await response.json().catch(() => null);
  await recordRates(env, config.provider_id, model, response, raw, true);
  if (!response.ok || raw?.error) {
    const failure = providerFailure(config.provider_id, !response.ok ? response.status : Number(raw?.error?.code) || 502);
    if (!args.diagnose) return failure;
    let diagnostic = String(raw?.error?.message || raw?.message || JSON.stringify(raw) || failure.error).slice(0, 1200);
    if (token) diagnostic = diagnostic.replaceAll(token, "[clé masquée]");
    return { ...failure, diagnostic };
  }
  const extracted = responseAt(raw, format.response_path || "choices.0.message.content");
  const content = Array.isArray(extracted) ? extracted.map((part) => typeof part === "string" ? part : part?.text || "").join("\n")
    : typeof extracted === "string" ? extracted : extracted?.text;
  if (typeof content !== "string" || !content.trim()) {
    let diagnostic = `Chemin de réponse incorrect (${format.response_path || "choices.0.message.content"}). Réponse: ${JSON.stringify(raw).slice(0,900)}`;
    if (token) diagnostic = diagnostic.replaceAll(token, "[clé masquée]");
    return { ok:false, error:"Réponse vide ou chemin de réponse incorrect.", ...(args.diagnose ? {diagnostic} : {}) };
  }
  return { ok:true, model, content:content.trim(), raw };
}

export async function testCustomProvider(env, config, token, model) {
  if (config.cloudflare_managed) throw new Error("Les fournisseurs gérés par Cloudflare sont testés par le routage Cloudflare.");
  const result: any = await callCustomProvider(env, config, token, model, {
    message: 'Say exactly "ok"', instructions: 'Return exactly the requested text. No punctuation or explanation.', maxTokens: 32,
    diagnose: true,
  });
  const passed = !!result.ok && String(result.content || "").trim() === "ok";
  let response = String(result.content || result.diagnostic || result.error || "").slice(0, 1200);
  if (token) response = response.replaceAll(token, "[clé masquée]");
  return { ok: passed, response, error: passed ? "" : (result.error || "La réponse ne correspond pas exactement à ok.") };
}

async function callPlannedProvider(env, entry, ctxArgs) {
  const { accountId, gatewayId, maxTokens, aigHeaders, actualModel } = ctxArgs;
  const kind = String(entry?.provider || "").toLowerCase();
  const config = await getAIProvider(env, kind);
  if (!config || !config.enabled) return { ok:false, error:`Fournisseur '${kind}' introuvable ou désactivé.` };
  if (kind === "gemini" && config.transport === "gemini_generate") {
    return await callGemini(env, { accountId, gatewayId, message: ctxArgs.message, maxTokens, aigHeaders, model: entry.model, webSearch: !!ctxArgs.webSearch, image: ctxArgs.image, instructions: ctxArgs.instructions });
  }
  if (kind === "groq" && config.transport === "openai_chat") {
    return await callGroq(env, { accountId, gatewayId, actualModel, message: ctxArgs.message, maxTokens, aigHeaders, groqModel: entry.model, image: ctxArgs.image, instructions: ctxArgs.instructions });
  }
  if (kind === "workers" || kind === "workers_ai" || kind === "workers-ai") {
    if (!env.AI) return { ok: false, error: "Workers AI binding not configured" };
    const model = normalizeCfModel(entry.model || actualModel);
    return await runWorkersAi(env, {
      model, message: ctxArgs.message, maxTokens, image: ctxArgs.image, runGateway: ctxArgs.runGateway, exact: true,
      instructions: ctxArgs.instructions,
    });
  }
  return callExternal(env,kind,entry.model,ctxArgs);
}

// ---------- Historique de conversation ----------
// Les providers n'acceptent ici qu'un message user unique : la fin de la
// conversation est formatée en bloc texte injecté devant le prompt. Le
// contenu journalisé (gateway logs, Vectorize) reste le prompt brut.
const HISTORY_MAX_MESSAGES = 20;
const HISTORY_MAX_CHARS = 7000;

async function conversationHistoryBlock(env, conversationId, currentMessage) {
  if (!conversationId) return "";
  const tail = await getConversationTail(env, conversationId, HISTORY_MAX_MESSAGES).catch(() => []);
  if (!tail.length) return "";
  const items = [...tail];
  // Le message courant peut déjà être journalisé (retry) : on retire la
  // toute dernière entrée user identique.
  const last = items[items.length - 1];
  if (last?.role === "user" && last.content === storedContent(currentMessage)) items.pop();
  if (!items.length) return "";
  const lines = [];
  let budget = HISTORY_MAX_CHARS;
  for (let i = items.length - 1; i >= 0 && budget > 0; i--) {
    const m = items[i];
    const label = m.role === "user" ? "Utilisateur" : m.role === "assistant" ? "Assistant" : String(m.role || "?");
    const line = `${label} : ${String(m.content || "").slice(0, 1200)}`;
    if (line.length > budget) break;
    lines.unshift(line);
    budget -= line.length;
  }
  if (!lines.length) return "";
  return `=== MESSAGES PRÉCÉDENTS DE LA CONVERSATION ===\n${lines.join("\n")}\n=== FIN DE L'HISTORIQUE ===`;
}

async function runProviderPlan(env, plan, shared) {
  const { message, storedMessage = message, maxTokens, options, runGateway, conversationId, gatewayMetadataFn, webMode = null, image = null } = shared;
  const instructions = outputInstruction(options);
  const accountId = env.CLOUDFLARE_ACCOUNT_ID;
  const gatewayId = options?.gatewayId || env.AI_GATEWAY_WORKSPACE;
  const aigHeaders = {};
  if (env.AI_GATEWAY_AUTH_TOKEN) aigHeaders["cf-aig-authorization"] = `Bearer ${env.AI_GATEWAY_AUTH_TOKEN}`;
  const messageMetadata = runGateway?.gateway?.metadata;
  if (messageMetadata) aigHeaders["cf-aig-metadata"] = JSON.stringify(messageMetadata).replace(/[^\x20-\x7e]/g,
    c => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));

  // Web-search mode: the instruction goes to every provider; real results are
  // fetched once (lazily) for providers without native grounding.
  const webInstruction = webMode ? `\n\n${WEB_SEARCH_MODES[webMode]}` : "";
  const webQuery = options?.webSearchQuery || storedMessage;
  let webCtxPromise = null;
  const webCtxFor = (kind) => {
    if (!webMode || kind === "gemini") return Promise.resolve("");
    webCtxPromise = webCtxPromise || fetchWebContext(webQuery).catch(() => "");
    return webCtxPromise;
  };

  const errors = [];
  for (const entry of plan.providers) {
    if (entry?.enabled === false) continue;
    const kind = String(entry?.provider || "").toLowerCase();
    let msg = `${message}${webInstruction}`;
    const webCtx = await webCtxFor(kind);
    if (webCtx) msg += `\n\n${webCtx}`;
    if (entry?.use_search) {
      const ctxBlock = await searchContext(env, storedMessage).catch(() => "");
      if (ctxBlock) msg = `${ctxBlock}\n\n${msg}`;
      else if (entry?.block_on_error) {
        return { ok: false, error: "AI Search context required but unavailable.", provider: entry.provider };
      }
    }
    let attempt;
    try {
      attempt = await callPlannedProvider(env, entry, {
        accountId, gatewayId, message: msg, maxTokens, aigHeaders,
        actualModel: options?.model, runGateway, webSearch: !!webMode, image, instructions,
      });
    } catch (e) {
      attempt = { ok: false, error: e?.message || String(e) };
    }
    if (attempt?.ok) {
      const result = {
        ok: true,
        provider: entry.provider,
        model: attempt.model,
        response: attempt.content,
        raw: attempt.raw,
        gatewayMetadata: runGateway,
        conversationId,
        conversationName: runGateway?.gateway?.metadata?.conversationName || null,
        assistantResponse: attempt.content,
      };
      await logAssistantResponse(env, {
        gatewayMetadataFn, conversationId, gatewayMetadata: runGateway, content: attempt.content, gatewayId, userId: options?.userId,
      });
      await indexConversation(env, options, {
        conversationId,
        conversationName: result.conversationName,
        userContent: storedMessage,
        assistantContent: attempt.content,
        gatewayId,
      });
      return result;
    }
    errors.push(`${entry.provider}: ${attempt?.error || "failed"}`);
    logWarn("ai.provider.failed", { provider: entry.provider, error: attempt?.error || "failed" });
    if (conversationId && gatewayMetadataFn && accountId && gatewayId && env.AI_CF_API_TOKEN) {
      try { await deleteMessageLogs(env, conversationId, storedMessage, "user"); } catch { /* best-effort */ }
    }
    if (entry?.halt_on_error) {
      return { ok: false, error: attempt?.error || "Échec de la requête IA.", provider: entry.provider };
    }
  }
  return { ok: false, error: `All configured AI providers failed. ${errors.join(" | ")}`.trim() };
}

// Simple model caller using Cloudflare Workers AI
export async function callModel(env, model, prompt, options: any = {}, gatewayMetadataFn = null) {
  const message = typeof prompt === "string" ? prompt : JSON.stringify(prompt);
  const instructions = outputInstruction(options);
  
  // Convert model name to Cloudflare format if needed
  // If model doesn't start with @cf/, try to convert from display name to ID
  let actualModel = model;
  if (!model.startsWith("@cf/")) {
    // Model name conversion would require metadata - using as-is for now
    actualModel = model;
  }
  // Repair ids persisted with a duplicated "@cf/" prefix ("@cf/@cf/…").
  actualModel = normalizeCfModel(actualModel);

  const modelId = (actualModel || "").toLowerCase();
  const isImageModel = modelId.includes("stable-diffusion") ||
    modelId.includes("flux") ||
    modelId.includes("text-to-image") ||
    modelId.includes("image") ||
    options.isImageModel === true;
  let conversationId = options?.conversationId || null;
  let gatewayMetadata = null;
  if (gatewayMetadataFn && typeof gatewayMetadataFn === "function") {
    const conversationName = options?.conversationName || null;
    const titleModel = options?.titleGenerationModel || null;
    gatewayMetadata = await gatewayMetadataFn(
      env, conversationId, conversationName, message, "user", titleModel, new Date().toISOString(), null,
      { userId: options?.userId || null }
    );
    conversationId = gatewayMetadata?.gateway?.metadata?.conversationId || conversationId;
  }
  if (gatewayMetadata?.gateway?.metadata) gatewayMetadata.gateway.metadata.model = actualModel;
  const runGateway = gatewayMetadataWithId(gatewayMetadata, options?.gatewayId);

  // Historique : le modèle reçoit la fin de la conversation injectée devant
  // le prompt ; `message` reste le contenu brut journalisé/affiché.
  const historyBlock = await conversationHistoryBlock(env, conversationId, message).catch(() => "");
  const modelMessage = historyBlock ? `${historyBlock}\n\n${message}` : message;

  // Caller-requested web-search mode (web_search): spelling | quick | deep |
  // enrich. The worker appends the mode instruction to the prompt and picks
  // the provider-native search (Gemini grounding) or injects fetched results.
  const webMode = normalizeWebSearchMode(options?.webSearch);
  const webQuery = options?.webSearchQuery || message;
  const inputImage = normalizeInputImage(options?.image);
  const webInstruction = webMode ? `\n\n${WEB_SEARCH_MODES[webMode]}` : "";
  let webCtxPromise = null;
  const webMsgFor = async (kind) => {
    let msg = `${modelMessage}${webInstruction}`;
    if (webMode && kind !== "gemini") {
      webCtxPromise = webCtxPromise || fetchWebContext(webQuery).catch(() => "");
      const ctx = await webCtxPromise;
      if (ctx) msg += `\n\n${ctx}`;
    }
    return msg;
  };

  // User-configured provider plan for this AI context (settings → workspace).
  // When present it replaces the default Gemini → Groq → Workers AI chain.
  // A caller-supplied plan override (e.g. LumaQuiz grader choice) wins over it.
  const overridePlan = await normalizePlanOverride(env, options?.plan);
  if (options?.plan && !overridePlan) return { ok:false, error:"Plan de modèles invalide." };
  // Image-generation models must run through their native image endpoint;
  // a text-provider plan cannot render them and would silently replace the
  // model selected in the image category.
  const contextPlan = overridePlan || (!isImageModel ? await loadContextPlan(env, options) : null);
  if (contextPlan) {
    return await runProviderPlan(env, contextPlan, {
      message: modelMessage, storedMessage: message, maxTokens: options.maxTokens || 512, options, runGateway,
      conversationId, gatewayMetadataFn, webMode, image: inputImage,
    });
  }

  if (options?.useGroq && !isImageModel) {
    // Provider chain: Gemini 3.1 Flash-Lite → Groq → Workers AI.
    // ANY provider failure falls through to the next one.
    const accountId = env.CLOUDFLARE_ACCOUNT_ID;
    const gatewayId = options?.gatewayId || env.AI_GATEWAY_WORKSPACE;
    const aigHeaders: Record<string, string> = {};
    if (env.AI_GATEWAY_AUTH_TOKEN) {
      aigHeaders["cf-aig-authorization"] = `Bearer ${env.AI_GATEWAY_AUTH_TOKEN}`;
    }
    const messageMetadata = runGateway?.gateway?.metadata;
    if (messageMetadata) aigHeaders["cf-aig-metadata"] = JSON.stringify(messageMetadata).replace(/[^\x20-\x7e]/g,
    c => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));

    const maxTokens = options.maxTokens || 512;
    const providers = [];
    if (await getProviderToken(env,"gemini")) {
      providers.push({
        name: "Gemini",
        call: async () => callGemini(env, {
          accountId, gatewayId, message: await webMsgFor("gemini"), maxTokens, aigHeaders, webSearch: !!webMode, image: inputImage, instructions,
        }),
      });
    } else {
      logWarn("ai.provider.skipped", { provider: "gemini", reason: "token_missing" });
    }
    if (await getProviderToken(env,"groq")) {
      providers.push({
        name: "Groq",
        call: async () => callGroq(env, {
          accountId, gatewayId, actualModel, message: await webMsgFor("groq"), maxTokens, aigHeaders, image: inputImage, instructions,
        }),
      });
    } else {
      logWarn("ai.provider.skipped", { provider: "groq", reason: "token_missing" });
    }

    if (providers.length && (!accountId || !gatewayId)) {
      return { ok: false, error: "Workspace AI provider routing requires the AI Gateway configuration." };
    }

    for (const provider of providers) {
      let attempt;
      try {
        attempt = await provider.call();
      } catch (error) {
        attempt = { ok: false, error: error?.message || String(error) };
      }
      if (attempt.ok) {
        const result = {
          ok: true,
          provider: provider.name,
          model: attempt.model,
          response: attempt.content,
          raw: attempt.raw,
          gatewayMetadata: runGateway,
          conversationId,
          conversationName: runGateway?.gateway?.metadata?.conversationName || null,
          assistantResponse: attempt.content,
        };
        await logAssistantResponse(env, {
          gatewayMetadataFn, conversationId, gatewayMetadata: runGateway, content: attempt.content, gatewayId, userId: options?.userId,
        });
        await indexConversation(env, options, {
          conversationId,
          conversationName: result.conversationName,
          userContent: message,
          assistantContent: attempt.content,
          gatewayId,
        });
        return result;
      }
      logWarn("ai.provider.failed", { provider: provider.name, error: attempt?.error || "failed" });
      if (conversationId && gatewayMetadataFn) {
        try {
          await deleteMessageLogs(env, conversationId, message, "user");
        } catch (error) {
          logWarn("ai.gateway.delete_failed", { conversationId, error: errMsg(error) });
        }
      }
    }
    logWarn("ai.providers.exhausted", { tried: providers.length, model: actualModel });
  }
  
  // Use Cloudflare Workers AI binding
  if (env.AI) {
    try {
      // Check if this is an image generation model (text-to-image)
      // Image models require 'prompt' parameter instead of 'messages' format
      let aiModel;
      if (isImageModel) {
        // Image generation format
        aiModel = env.AI.run(actualModel, {
          prompt: modelMessage,
        }, runGateway);
      } else if (inputImage) {
        // Vision input — route to a Workers AI vision model, not the
        // requested (possibly text-only) chat model.
        const attempt = await runWorkersAi(env, {
          model: actualModel,
          message: await webMsgFor("workers_ai"),
          maxTokens: options.maxTokens || 512,
          image: inputImage,
          runGateway,
          instructions,
        });
        if (attempt.ok) {
          const content = attempt.content;
          const response = { choices: [{ message: { content } }] };
          aiModel = response;
        } else {
          throw new Error(attempt.error || "Workers AI vision request failed");
        }
      } else {
        // Text generation format
        aiModel = env.AI.run(actualModel, {
          messages: [
            { role: "system", content: instructions },
            { role: "user", content: await webMsgFor("workers_ai") },
          ],
          max_tokens: options.maxTokens || 512,
        }, runGateway);
      }
      
      const response = await aiModel;
      
      // Extract content from response
      let content;
      if (isImageModel) {
        // Image models return a ReadableStream - convert to base64 using Cloudflare's approach
        if (response instanceof ReadableStream) {
          try {
            const bytes = await new Response(response).bytes();
            // Convert bytes to base64 in chunks to avoid stack overflow
            let binary = '';
            const len = bytes.length;
            for (let i = 0; i < len; i++) {
              binary += String.fromCharCode(bytes[i]);
            }
            const base64 = btoa(binary);
            content = `data:image/png;base64,${base64}`;
          } catch (error) {
            logError("ai.image.encode_failed", { model: actualModel, error: errMsg(error) });
            content = JSON.stringify({ error: "Failed to convert image" });
          }
        } else if (response?.image || response?.data?.[0]?.url) {
          // Fallback to URL if available
          content = response?.image || response?.data?.[0]?.url;
        } else {
          content = JSON.stringify(response);
        }
      } else {
        // OpenAI-style format (REST API) — shared extractor also covers the
        // legacy Workers AI shapes (response/result/generated_text) and the
        // reasoning fields emitted by gpt-oss models when content is empty.
        content = workersAiContent(response);
        if (!content && typeof response?.choices?.[0]?.message?.reasoning === "string") {
          content = response.choices[0].message.reasoning;
        }
        if (!content && typeof response?.choices?.[0]?.text === "string") {
          content = response.choices[0].text;
        }
        if (content && typeof content !== "string") content = JSON.stringify(content);
      }
      
      // Save assistant response to Gateway logs using a lightweight model call
      await logAssistantResponse(env, {
        gatewayMetadataFn, conversationId, gatewayMetadata: runGateway, content, gatewayId: options?.gatewayId, userId: options?.userId,
      });
      
      // Build result object
      const result = {
        ok: true,
        provider: "Workers AI",
        model: actualModel,
        response: content,
        raw: response,
        gatewayMetadata: gatewayMetadata,
        conversationId: conversationId,
        conversationName: gatewayMetadata?.gateway?.metadata?.conversationName || null,
        // Include assistant response so it can be saved with next user message
        assistantResponse: content
      };
      
      // Ensure conversationId is always set from gatewayMetadata if available
      if (gatewayMetadata?.gateway?.metadata?.conversationId) {
        result.conversationId = gatewayMetadata.gateway.metadata.conversationId;
      }

      // Index the exchange in Vectorize for semantic search (chat + chapter Q&A).
      // Generation calls carry no conversationId and are skipped automatically.
      await indexConversation(env, options, {
        conversationId,
        conversationName: result.conversationName,
        userContent: message,
        assistantContent: content,
        gatewayId: runGateway?.gateway?.id,
      });

      return result;
    } catch (error) {
      logError("ai.workers_ai.failed", { model: actualModel, error: errMsg(error) });
      
      // Remove the user prompt log when the model call fails — the gateway
      // already recorded it, so delete the actual entry instead of tombstoning.
      if (conversationId && gatewayMetadataFn && typeof gatewayMetadataFn === 'function') {
        try {
          await deleteMessageLogs(env, conversationId, message, "user");
        } catch (deleteError) {
          logWarn("ai.gateway.delete_failed", { conversationId, error: errMsg(deleteError) });
        }
      }
      
      const errorResult = { ok: false, error: error.message || "Failed to call AI model" };
      return errorResult;
    }
  }

  return { ok:false, error:"Workers AI non configuré." };
}
