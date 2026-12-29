import { logWarn, errMsg } from "../../log.js";

export type RequestFormat = {
  protocol: "openai_chat" | "openai_responses" | "anthropic_messages" | "gemini_generate";
  path?: string;
  headers?: Record<string, string>;
  body?: Record<string, unknown>;
  response_path?: string;
  models_path?: string;
  model_id_path?: string;
  model_name_path?: string;
  speech?: { path: string; model: string; response_path: string };
  quota?: { response_path?: string; limit_path?: string; remaining_path?: string; reset_path?: string; unit?: string };
};

export type AIProviderConfig = {
  provider_id: string;
  name: string;
  provider_url: string;
  models_url: string;
  quota_url: string;
  transport: string;
  gateway_route: string;
  supports_reasoning: boolean;
  supports_web_search: boolean;
  request_format: RequestFormat;
  default_parameters: Record<string, unknown>;
  models: any[];
  is_builtin: boolean;
  cloudflare_managed: boolean;
  enabled: boolean;
  public_models: boolean;
};

const chatFormat: RequestFormat = {
  protocol: "openai_chat",
  path: "/chat/completions",
  headers: { "Content-Type": "application/json", Authorization: "Bearer {{token}}" },
  body: {
    model: "{{model}}",
    messages: [{ role: "system", content: "{{system}}" }, { role: "user", content: "{{prompt}}" }],
    max_tokens: "{{max_tokens}}",
  },
  response_path: "choices.0.message.content",
  models_path: "data",
  model_id_path: "id",
  model_name_path: "name",
};

const BUILTIN: Record<string, Omit<AIProviderConfig, "models" | "default_parameters">> = {
  gemini: {
    provider_id: "gemini", name: "Gemini", provider_url: "https://generativelanguage.googleapis.com",
    models_url: "https://generativelanguage.googleapis.com/v1beta/models?pageSize=100", quota_url: "",
    transport: "gemini_generate", supports_reasoning: true, supports_web_search: true,
    gateway_route: "google-ai-studio",
    request_format: {
      protocol: "gemini_generate", path: "/v1beta/models/{{model}}:generateContent",
      headers: { "Content-Type": "application/json", "x-goog-api-key": "{{token}}" },
      body: { systemInstruction: { parts: [{ text: "{{system}}" }] }, contents: [{ role: "user", parts: [{ text: "{{prompt}}" }] }], generationConfig: { maxOutputTokens: "{{max_tokens}}" } },
      response_path: "candidates.0.content.parts", models_path: "models", model_id_path: "name", model_name_path: "displayName",
    },
    is_builtin: true, cloudflare_managed: true, enabled: true, public_models: false,
  },
  groq: {
    provider_id: "groq", name: "Groq", provider_url: "https://api.groq.com/openai/v1",
    models_url: "https://api.groq.com/openai/v1/models", quota_url: "",
    transport: "openai_chat", supports_reasoning: true, supports_web_search: false,
    gateway_route: "groq",
    request_format: { ...chatFormat, speech: { path: "/audio/transcriptions", model: "whisper-large-v3", response_path: "text" } }, is_builtin: true, cloudflare_managed: true, enabled: true, public_models: false,
  },
  openrouter: {
    provider_id: "openrouter", name: "OpenRouter", provider_url: "https://openrouter.ai/api/v1",
    models_url: "https://openrouter.ai/api/v1/models/user", quota_url: "https://openrouter.ai/api/v1/key",
    transport: "openai_chat", supports_reasoning: true, supports_web_search: false,
    gateway_route: "openrouter",
    request_format: { ...chatFormat }, is_builtin: true, cloudflare_managed: true, enabled: true, public_models: false,
  },
  openai: {
    provider_id: "openai", name: "OpenAI · GPT", provider_url: "https://api.openai.com/v1",
    models_url: "https://api.openai.com/v1/models", quota_url: "",
    transport: "openai_responses", supports_reasoning: true, supports_web_search: false,
    gateway_route: "openai",
    request_format: {
      protocol: "openai_responses", path: "/responses",
      headers: { "Content-Type": "application/json", Authorization: "Bearer {{token}}" },
      body: { model: "{{model}}", instructions: "{{system}}", input: "{{prompt}}", max_output_tokens: "{{max_tokens}}", store: false },
      response_path: "output.0.content.0.text", models_path: "data", model_id_path: "id", model_name_path: "id",
    },
    is_builtin: true, cloudflare_managed: true, enabled: true, public_models: false,
  },
  anthropic: {
    provider_id: "anthropic", name: "Anthropic · Claude", provider_url: "https://api.anthropic.com/v1",
    models_url: "https://api.anthropic.com/v1/models?limit=100", quota_url: "",
    transport: "anthropic_messages", supports_reasoning: true, supports_web_search: false,
    gateway_route: "anthropic",
    request_format: {
      protocol: "anthropic_messages", path: "/messages",
      headers: { "Content-Type": "application/json", "x-api-key": "{{token}}", "anthropic-version": "2023-06-01" },
      body: { model: "{{model}}", max_tokens: "{{max_tokens}}", system: "{{system}}", messages: [{ role: "user", content: "{{prompt}}" }] },
      response_path: "content.0.text", models_path: "data", model_id_path: "id", model_name_path: "display_name",
    },
    is_builtin: true, cloudflare_managed: true, enabled: true, public_models: false,
  },
  hackclub: {
    provider_id: "hackclub", name: "Hack Club AI", provider_url: "https://ai.hackclub.com/proxy/v1",
    models_url: "https://ai.hackclub.com/proxy/v1/models", quota_url: "https://ai.hackclub.com/proxy/v1/stats",
    transport: "openai_chat", supports_reasoning: true, supports_web_search: true,
    gateway_route: "",
    request_format: { ...chatFormat }, is_builtin: true, cloudflare_managed: false, enabled: true, public_models: true,
  },
};

const WORKERS: AIProviderConfig = {
  provider_id: "workers", name: "Workers AI", provider_url: "", models_url: "", quota_url: "",
  transport: "cloudflare_workers", gateway_route: "", supports_reasoning: true, supports_web_search: false,
  request_format: { protocol: "openai_chat", path: "/run" }, default_parameters: {}, models: [],
  is_builtin: true, cloudflare_managed: true, enabled: true, public_models: false,
};

function parseJSON(value: unknown, fallback: any) {
  if (value && typeof value === "object") return value;
  try { return JSON.parse(String(value || "")); } catch { return fallback; }
}

function fromRow(row: any): AIProviderConfig {
  const defaults = parseJSON(row.default_parameters, {});
  const request = parseJSON(row.request_format, defaults.request_format || {});
  const models = parseJSON(row.models_json, []);
  return {
    provider_id: String(row.provider_id),
    name: String(row.name || defaults.name || row.provider_id),
    provider_url: String(row.provider_url || defaults.provider_url || ""),
    models_url: String(row.models_url || defaults.models_url || ""),
    quota_url: String(row.quota_url || defaults.quota_url || ""),
    transport: String(row.transport || defaults.transport || request.protocol || "openai_chat"),
    gateway_route: String(row.gateway_route || defaults.gateway_route || ""),
    supports_reasoning: Number(row.supports_reasoning ?? defaults.supports_reasoning) === 1 || row.supports_reasoning === true,
    supports_web_search: Number(row.supports_web_search ?? defaults.supports_web_search) === 1 || row.supports_web_search === true,
    request_format: request,
    default_parameters: defaults,
    models: Array.isArray(models) ? models : [],
    is_builtin: Number(row.is_builtin) === 1,
    cloudflare_managed: Number(row.cloudflare_managed) === 1,
    enabled: Number(row.enabled ?? 1) !== 0,
    public_models: Number(row.public_models) === 1 || defaults.public_models === true,
  };
}

export function defaultProvider(id: string): AIProviderConfig | null {
  const key = String(id || "").toLowerCase();
  if (key === "workers") return { ...WORKERS };
  const base = BUILTIN[key];
  if (!base) return null;
  const config = { ...base } as AIProviderConfig;
  config.models = [];
  config.default_parameters = {
    name: base.name, provider_url: base.provider_url, models_url: base.models_url, quota_url: base.quota_url,
    transport: base.transport, gateway_route: base.gateway_route, supports_reasoning: base.supports_reasoning, supports_web_search: base.supports_web_search,
    request_format: base.request_format, public_models: base.public_models,
  };
  return config;
}

export async function listAIProviders(env: any, includeDisabled = false): Promise<AIProviderConfig[]> {
  const db = env.SETTINGS_DB;
  const rows: any[] = [];
  if (db?.prepare) {
    try { rows.push(...((await db.prepare("SELECT * FROM ai_providers ORDER BY provider_id").all())?.results || [])); }
    catch (error) { logWarn("ai.provider_config.list_failed", { error: errMsg(error) }); }
  }
  const byId = new Map(rows.map((row) => [String(row.provider_id), fromRow(row)]));
  for (const id of Object.keys(BUILTIN)) if (!byId.has(id)) byId.set(id, defaultProvider(id)!);
  byId.set("workers", WORKERS);
  return [...byId.values()].filter((provider) => includeDisabled || provider.enabled);
}

export async function getAIProvider(env: any, id: string): Promise<AIProviderConfig | null> {
  const key = String(id || "").toLowerCase();
  if (key === "workers") return { ...WORKERS };
  if (!/^[a-z0-9][a-z0-9_-]{0,59}$/.test(key)) return null;
  if (env.SETTINGS_DB?.prepare) {
    try {
      const row = await env.SETTINGS_DB.prepare("SELECT * FROM ai_providers WHERE provider_id = ?").bind(key).first();
      if (row) return fromRow(row);
    } catch (error) { logWarn("ai.provider_config.get_failed", { provider: key, error: errMsg(error) }); }
  }
  return defaultProvider(key);
}

export function validateProviderURL(raw: unknown, optional = false): string {
  const value = String(raw ?? "").trim();
  if (!value && optional) return "";
  let url: URL;
  try { url = new URL(value); } catch { throw new Error("Adresse URL invalide."); }
  const host = url.hostname.toLowerCase();
  if (url.protocol !== "https:" || url.username || url.password || host === "localhost" || host.endsWith(".local") ||
      host === "metadata.google.internal" || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) || host.startsWith("[")) {
    throw new Error("Utilisez une URL HTTPS publique, sans identifiant dans l’adresse.");
  }
  return url.toString().replace(/\/$/, "");
}

export function normalizeCustomProvider(input: any, id = ""): AIProviderConfig {
  const name = String(input?.name || "").trim().slice(0, 80);
  if (name.length < 2) throw new Error("Donnez un nom de fournisseur (2 caractères minimum).");
  const provider_url = validateProviderURL(input?.provider_url);
  const models_url = validateProviderURL(input?.models_url, true);
  const quota_url = validateProviderURL(input?.quota_url, true);
  const request = parseJSON(input?.request_format, null) as RequestFormat | null;
  if (!request || !["openai_chat", "openai_responses", "anthropic_messages", "gemini_generate"].includes(request.protocol)) {
    throw new Error("Le format doit être un JSON reconnu (OpenAI Chat/Responses, Anthropic Messages ou Gemini).");
  }
  const headers = request.headers ?? {};
  const body = request.body ?? {};
  if (!headers || typeof headers !== "object" || Array.isArray(headers) || !body || typeof body !== "object" || Array.isArray(body)) {
    throw new Error("Le format de requête doit contenir des objets headers et body.");
  }
  if (JSON.stringify(request).length > 16000) throw new Error("Le format de requête dépasse 16 Ko.");
  for (const [header, value] of Object.entries(headers)) {
    if (!/^[a-z0-9-]{1,80}$/i.test(header) || ["host", "content-length", "cookie", "cf-connecting-ip"].includes(header.toLowerCase()) || typeof value !== "string") {
      throw new Error("Un nom ou une valeur d’en-tête est invalide.");
    }
  }
  return {
    provider_id: id, name, provider_url, models_url, quota_url,
    transport: request.protocol, gateway_route: "", supports_reasoning: input?.supports_reasoning === true,
    supports_web_search: input?.supports_web_search === true, request_format: request,
    default_parameters: {}, models: [], is_builtin: false, cloudflare_managed: false,
    enabled: input?.enabled !== false, public_models: input?.public_models === true,
  };
}

export async function persistProvider(env: any, provider: AIProviderConfig, defaults?: any) {
  if (!env.SETTINGS_DB?.prepare) throw new Error("D1 des fournisseurs IA indisponible.");
  const initialDefaults = defaults || {
    name: provider.name, provider_url: provider.provider_url, models_url: provider.models_url, quota_url: provider.quota_url,
    transport: provider.transport, gateway_route: provider.gateway_route, supports_reasoning: provider.supports_reasoning, supports_web_search: provider.supports_web_search,
    request_format: provider.request_format, public_models: provider.public_models,
  };
  await env.SETTINGS_DB.prepare(`INSERT INTO ai_providers
    (provider_id,name,provider_url,models_url,quota_url,transport,gateway_route,supports_reasoning,supports_web_search,request_format,default_parameters,models_json,is_builtin,cloudflare_managed,enabled,public_models,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,CURRENT_TIMESTAMP)
    ON CONFLICT(provider_id) DO UPDATE SET
      name=excluded.name,provider_url=excluded.provider_url,models_url=excluded.models_url,quota_url=excluded.quota_url,
      transport=excluded.transport,gateway_route=excluded.gateway_route,supports_reasoning=excluded.supports_reasoning,supports_web_search=excluded.supports_web_search,
      request_format=excluded.request_format,default_parameters=excluded.default_parameters,
      is_builtin=excluded.is_builtin,cloudflare_managed=excluded.cloudflare_managed,enabled=excluded.enabled,
      public_models=excluded.public_models,updated_at=CURRENT_TIMESTAMP`)
    .bind(provider.provider_id, provider.name, provider.provider_url, provider.models_url, provider.quota_url,
      provider.transport, provider.gateway_route, provider.supports_reasoning ? 1 : 0, provider.supports_web_search ? 1 : 0,
      JSON.stringify(provider.request_format), JSON.stringify(initialDefaults), JSON.stringify(provider.models || []),
      provider.is_builtin ? 1 : 0, provider.cloudflare_managed ? 1 : 0, provider.enabled ? 1 : 0, provider.public_models ? 1 : 0).run();
}

export async function resetProvider(env: any, id: string) {
  const db = env.SETTINGS_DB;
  const row = await db?.prepare("SELECT * FROM ai_providers WHERE provider_id = ?").bind(id).first();
  if (!row) throw new Error("Fournisseur introuvable.");
  if (Number(row.cloudflare_managed) === 1) return fromRow(row);
  const defaults = parseJSON(row.default_parameters, {});
  const provider = normalizeCustomProvider({ ...defaults, request_format: defaults.request_format }, id);
  provider.is_builtin = Number(row.is_builtin) === 1;
  provider.cloudflare_managed = Number(row.cloudflare_managed) === 1;
  await persistProvider(env, provider, defaults);
  return provider;
}

async function encryptionKey(env: any) {
  const secret = String(env.AI_PROVIDER_ENCRYPTION_KEY || "");
  if (secret.length < 32) throw new Error("Clé de chiffrement des fournisseurs absente; synchronisez ai-client-worker via update-client-account.");
  const raw = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret));
  return crypto.subtle.importKey("raw", raw, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

function encode(bytes: Uint8Array) { return btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, ""); }
function decode(text: string) {
  const raw = text.replaceAll("-", "+").replaceAll("_", "/");
  return Uint8Array.from(atob(raw + "=".repeat((4 - raw.length % 4) % 4)), (c) => c.charCodeAt(0));
}

export async function saveProviderToken(env: any, providerId: string, token: string) {
  const value = String(token || "").trim();
  if (value.length < 8 || value.length > 4096) throw new Error("Clé API invalide.");
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await encryptionKey(env);
  const cipher = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(value));
  await env.SETTINGS_DB.prepare(`INSERT INTO ai_provider_secrets (provider_id, encrypted_token, updated_at)
    VALUES (?,?,CURRENT_TIMESTAMP) ON CONFLICT(provider_id) DO UPDATE SET
    encrypted_token=excluded.encrypted_token,updated_at=CURRENT_TIMESTAMP`).bind(providerId, `v1.${encode(iv)}.${encode(new Uint8Array(cipher))}`).run();
}

export async function getProviderToken(env: any, providerId: string): Promise<string> {
  try {
    const row = await env.SETTINGS_DB?.prepare("SELECT encrypted_token FROM ai_provider_secrets WHERE provider_id = ?").bind(providerId).first();
    if (row?.encrypted_token) {
      const [version, ivText, cipherText] = String(row.encrypted_token).split(".");
      if (version !== "v1" || !ivText || !cipherText) return "";
      const clear = await crypto.subtle.decrypt({ name: "AES-GCM", iv: decode(ivText) }, await encryptionKey(env), decode(cipherText));
      return new TextDecoder().decode(clear);
    }
  } catch (error) { logWarn("ai.provider_secret.read_failed", { provider: providerId, error: errMsg(error) }); }
  const envNames: Record<string, string> = {
    gemini: "GEMINI_API_TOKEN", groq: "GROQ_API_TOKEN", openrouter: "OPENROUTER_API_TOKEN",
    openai: "OPENAI_API_TOKEN", anthropic: "ANTHROPIC_API_TOKEN", hackclub: "HACKCLUB_API_TOKEN",
  };
  return String(env[envNames[providerId] || ""] || "");
}

export async function providerHasToken(env: any, providerId: string) {
  if (providerId === "workers") return !!env.AI;
  return !!(await getProviderToken(env, providerId));
}

export async function removeProviderToken(env: any, id: string) {
  await env.SETTINGS_DB?.prepare("DELETE FROM ai_provider_secrets WHERE provider_id = ?").bind(id).run();
}

export async function removeCustomProvider(env: any, id: string) {
  const db = env.SETTINGS_DB;
  const row = await db?.prepare("SELECT is_builtin,cloudflare_managed FROM ai_providers WHERE provider_id = ?").bind(id).first();
  if (!row) throw new Error("Fournisseur introuvable.");
  if (Number(row.is_builtin) === 1 || Number(row.cloudflare_managed) === 1) throw new Error("Les fournisseurs Lumaris protégés ne peuvent pas être supprimés.");
  await db.prepare("DELETE FROM ai_providers WHERE provider_id = ?").bind(id).run();
  await removeProviderToken(env, id);
}
