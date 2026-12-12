// Live model catalogs for the three workspace AI providers + a small
// metadata layer (cost / quality, one or two phrases each) used by the
// settings UI. Lists are fetched from the providers' own APIs on every
// call so the picker always reflects what is actually available.
//
//   GET /models?provider=gemini|groq|workers
//   → { ok, provider, models: [{ id, label, description, cost, quality }] }

const CLOUDFLARE_API = "https://api.cloudflare.com/client/v4";

// Cost/quality hints for the models we know. Unknown models get a generic
// description derived from their name — the live list stays authoritative.
const MODEL_INFO: Record<string, { cost?: string; quality?: string; description?: string }> = {
  // --- Gemini ---
  "gemini-2.5-pro": { cost: "cher", quality: "qualité maximale, raisonnement avancé", description: "Le plus capable des Gemini — réservé aux tâches complexes." },
  "gemini-2.5-flash": { cost: "modéré", quality: "très bonne qualité, rapide", description: "Équilibre qualité/vitesse — bon choix par défaut." },
  "gemini-2.5-flash-lite": { cost: "peu coûteux", quality: "bonne qualité, très rapide", description: "Version allégée — rapide et économique." },
  "gemini-3.1-flash-lite": { cost: "peu coûteux", quality: "bonne qualité, très rapide", description: "Génération flash-lite la plus récente." },
  "gemini-3-pro": { cost: "cher", quality: "qualité maximale", description: "Haut de gamme Gemini." },
  "gemini-3-flash": { cost: "modéré", quality: "très bonne qualité, rapide", description: "Nouveau flash Gemini 3." },
  // --- Groq ---
  "llama-3.3-70b-versatile": { cost: "peu coûteux", quality: "excellente, rapide", description: "Llama 70B — très bon en français, latence minimale." },
  "openai/gpt-oss-120b": { cost: "peu coûteux", quality: "très bonne", description: "GPT-OSS 120B open-weight via Groq." },
  "openai/gpt-oss-20b": { cost: "très peu coûteux", quality: "correcte", description: "Petit modèle OSS — rapide et économique." },
  "llama-3.1-8b-instant": { cost: "très peu coûteux", quality: "correcte", description: "8B instantané — le plus rapide des Groq." },
  "meta-llama/llama-4-scout-17b-16e-instruct": { cost: "peu coûteux", quality: "très bonne", description: "Llama 4 Scout — multimodal léger." },
  "qwen/qwen3-32b": { cost: "peu coûteux", quality: "très bonne", description: "Qwen3 32B — bon raisonnement." },
  "moonshotai/kimi-k2-instruct": { cost: "modéré", quality: "excellente", description: "Kimi K2 — très performant en code et texte long." },
  "whisper-large-v3": { cost: "peu coûteux", quality: "excellente (audio)", description: "Transcription audio — pas un modèle de chat." },
  // --- Workers AI ---
  "@cf/meta/llama-3.3-70b-instruct-fp8-fastest": { cost: "inclus", quality: "très bonne", description: "Llama 70B fp8 — rapide et sans coût par requête." },
  "@cf/meta/llama-3.2-3b-instruct": { cost: "inclus", quality: "correcte", description: "Petit modèle — quasi gratuit, utilisé pour les logs." },
  "@cf/meta/llama-3.1-8b-instruct": { cost: "inclus", quality: "correcte", description: "8B instruct — bon rapport coût/usage." },
  "@cf/openai/gpt-oss-120b": { cost: "inclus", quality: "très bonne", description: "GPT-OSS 120B hébergé chez Cloudflare." },
  "@cf/qwen/qwen2.5-coder-32b-instruct": { cost: "inclus", quality: "excellente (code)", description: "Spécialisé code — utile pour les exercices." },
  "@cf/qwen/qwq-32b": { cost: "inclus", quality: "très bonne (raisonnement)", description: "Modèle de raisonnement QwQ." },
  "@cf/mistralai/mistral-small-3.1-24b-instruct": { cost: "inclus", quality: "très bonne", description: "Mistral Small — compact et rapide." },
  "@cf/deepseek-ai/deepseek-r1-distill-qwen-32b": { cost: "inclus", quality: "très bonne (raisonnement)", description: "DeepSeek R1 distillé — chaîne de pensée." },
};

function infoFor(id: string) {
  const key = Object.keys(MODEL_INFO).find((k) => id === k || id.endsWith(k) || id.includes(k.replace(/^@cf\//, "")));
  return key ? MODEL_INFO[key] : {};
}

function describe(id: string, info: any) {
  if (info?.description) return info.description;
  const name = id.split("/").pop() || id;
  return `Modèle ${name} — disponible via l'API du provider.`;
}

function gatewayBase(env) {
  const accountId = env.CLOUDFLARE_ACCOUNT_ID;
  const gatewayId = env.AI_GATEWAY_WORKSPACE || env.AI_GATEWAY_CHAT || env.GATEWAY_ID;
  return accountId && gatewayId
    ? `https://gateway.ai.cloudflare.com/v1/${accountId}/${gatewayId}`
    : null;
}

async function aigHeaders(env) {
  const h: Record<string, string> = {};
  if (env.AI_GATEWAY_AUTH_TOKEN) h["cf-aig-authorization"] = `Bearer ${env.AI_GATEWAY_AUTH_TOKEN}`;
  return h;
}

async function listGemini(env) {
  const base = gatewayBase(env);
  if (!base || !env.GEMINI_API_TOKEN) return { ok: false, error: "Gemini non configuré" };
  const res = await fetch(`${base}/google-ai-studio/v1beta/models?pageSize=100`, {
    headers: { "x-goog-api-key": env.GEMINI_API_TOKEN, ...(await aigHeaders(env)) },
  });
  const body: any = await res.json().catch(() => ({}));
  if (!res.ok) return { ok: false, error: body?.error?.message || `Gemini models failed (${res.status})` };
  const models = (body?.models || [])
    .filter((m: any) => (m.supportedGenerationMethods || []).includes("generateContent"))
    .map((m: any) => {
      const id = String(m.name || "").replace(/^models\//, "");
      const info = infoFor(id);
      return { id, label: m.displayName || id, description: describe(id, info), cost: info.cost || "", quality: info.quality || "" };
    })
    .filter((m: any) => m.id);
  return { ok: true, provider: "gemini", models };
}

async function listGroq(env) {
  if (!env.GROQ_API_TOKEN) return { ok: false, error: "Groq non configuré" };
  const res = await fetch("https://api.groq.com/openai/v1/models", {
    headers: { Authorization: `Bearer ${env.GROQ_API_TOKEN}` },
  });
  const body: any = await res.json().catch(() => ({}));
  if (!res.ok) return { ok: false, error: body?.error?.message || `Groq models failed (${res.status})` };
  const skip = /whisper|guard|safety|orpheus|canopy|prompt-guard/i;
  const models = (body?.data || [])
    .map((m: any) => m.id)
    .filter((id: string) => id && !skip.test(id))
    .map((id: string) => {
      const info = infoFor(id);
      return { id, label: id, description: describe(id, info), cost: info.cost || "", quality: info.quality || "" };
    });
  return { ok: true, provider: "groq", models };
}

// Workers AI model ids always start with a single "@cf/" — the catalog API
// sometimes returns names already prefixed, so collapse any repeats.
export function normalizeCfModel(id: unknown): string {
  return String(id || "").trim().replace(/^(@cf\/)+/, "@cf/");
}

// Text/chat models only — the catalog also lists embeddings, image, audio
// and reranker tasks that cannot answer a chat prompt.
const CF_CHAT_TASK = /text-generation|conversational|chat|summarization|question-answering|translation|text-to-text/i;
const CF_NAME_HINT = /llama|qwen|mistral|gemma|deepseek|gpt-oss|phi|command|hermes|yi|granite|smollm|lfm|arctic|exaone/i;
const CF_NON_CHAT = /embed|rerank|whisper|stable-diffusion|flux|sound|tts|asr|guard|moderation|bge|e5|bge-m3/i;

async function listWorkersAI(env) {
  if (!env.AI) return { ok: false, error: "Workers AI non configuré" };
  // Live catalog via the account API when a token is available.
  if (env.CLOUDFLARE_API_TOKEN && env.CLOUDFLARE_ACCOUNT_ID) {
    try {
      const res = await fetch(
        `${CLOUDFLARE_API}/accounts/${env.CLOUDFLARE_ACCOUNT_ID}/ai/models/search?per_page=100`,
        { headers: { Authorization: `Bearer ${env.CLOUDFLARE_API_TOKEN}` } }
      );
      const body: any = await res.json().catch(() => ({}));
      const items = body?.result?.items || body?.result || [];
      if (res.ok && Array.isArray(items) && items.length) {
        const seen = new Set<string>();
        const models = items
          .map((m: any) => {
            const raw = String(m?.name || "").replace(/^@cf\//, "");
            if (!raw || CF_NON_CHAT.test(raw)) return null;
            const taskName = typeof m?.task === "string" ? m.task : (m?.task?.name || "");
            // When the API exposes the task, trust it; otherwise fall back to
            // the model-name heuristic so only chat-capable models are listed.
            if (taskName ? !CF_CHAT_TASK.test(taskName) : !CF_NAME_HINT.test(raw)) return null;
            const id = normalizeCfModel(raw);
            if (seen.has(id)) return null;
            seen.add(id);
            const info = infoFor(id);
            const apiDesc = typeof m?.description === "string" ? m.description.slice(0, 140) : "";
            return {
              id,
              label: raw,
              description: info.description || apiDesc || describe(id, info),
              cost: "inclus",
              quality: info.quality || "",
            };
          })
          .filter(Boolean);
        if (models.length) return { ok: true, provider: "workers", models };
      }
    } catch { /* fall through to the curated list */ }
  }
  // Curated fallback — main text models hosted on Workers AI.
  const models = Object.keys(MODEL_INFO)
    .filter((k) => k.startsWith("@cf/"))
    .map((id) => {
      const info = MODEL_INFO[id];
      return { id, label: id, description: describe(id, info), cost: info.cost || "inclus", quality: info.quality || "" };
    });
  return { ok: true, provider: "workers", models };
}

const PROVIDER_BLURBS: Record<string, string> = {
  gemini: "Google Gemini via AI Gateway — modèles frontier, excellents en français et en rédaction.",
  groq: "Groq — inference ultra-rapide des meilleurs modèles ouverts (Llama, Qwen, Kimi…).",
  workers: "Workers AI — modèles hébergés par Cloudflare, inclus sans coût par requête.",
};

export async function listModels(env, provider) {
  const p = String(provider || "").toLowerCase();
  let res: any;
  if (p === "gemini") res = await listGemini(env);
  else if (p === "groq") res = await listGroq(env);
  else if (p === "workers" || p === "workers_ai" || p === "workers-ai") res = await listWorkersAI(env);
  else return { ok: false, error: "unknown provider" };
  return { ...res, blurb: PROVIDER_BLURBS[p === "workers_ai" || p === "workers-ai" ? "workers" : p] || "" };
}
