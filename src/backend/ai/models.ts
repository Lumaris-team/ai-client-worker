import { catalogLimits, providers } from "./quotas.js";
import { getAIProvider, getProviderToken, listAIProviders } from "./provider_config.js";
import { logWarn, errMsg } from "../../log.js";

export function normalizeCfModel(id: unknown): string {
  return String(id || "").trim().replace(/^(@cf\/)+/, "@cf/");
}

export function chatId(provider, id) {
  return provider === "workers" ? id : provider + ":" + id;
}
export function splitChatId(id) {
  const match = /^([a-z0-9][a-z0-9_-]{0,59}):(.+)$/i.exec(String(id || ""));
  return match ? { provider: match[1].toLowerCase(), model: match[2] } : null;
}

function valueAt(object, path) {
  return String(path || "").split(".").filter(Boolean).reduce((value, part) => value?.[/^\d+$/.test(part) ? Number(part) : part], object);
}

function catalogResponseShape(data) {
  if (data === null) return "null";
  if (Array.isArray(data)) return "un tableau JSON";
  if (typeof data !== "object") return `une valeur ${typeof data}`;
  const keys = Object.keys(data).slice(0, 8);
  return keys.length ? `un objet avec les propriétés ${keys.join(", ")}` : "un objet vide";
}

function invalidCatalogError(config, data) {
  const path = config.provider_id === "workers"
    ? "result.items ou result"
    : `le champ models_path « ${config.request_format?.models_path || "data"} »`;
  return new Error(
    `${config.name || config.provider_id} : la réponse du catalogue ne contient pas une liste de modèles à ${path} (${catalogResponseShape(data)} reçu). Vérifiez l’URL des modèles et le champ models_path.`
  );
}

function modelInfo(provider, m, includeImages) {
  let id = String(m?.id || "").trim();
  let label = m?.display_name || m?.name || id;
  let type = "text-generation";
  if (m?.active === false || m?.deprecated === true || m?.lifecycle === "retired") return null;
  switch (provider) {
    case "workers": {
      id = normalizeCfModel(m?.name);
      if (!id.startsWith("@")) id = "@cf/" + id;
      label = id.replace(/^@cf\//, "");
      const task = String(m?.task?.name || m?.task || m?.type || "").toLowerCase().replaceAll(" ", "-");
      if (!label || /deprecated|no longer available/i.test(m.description || "") ||
          /embed|rerank|whisper|guard|moderation|lora|adapter|safety/i.test(id)) return null;
      if (/text-to-image|image-generation/.test(task) || (!task && /flux|stable-diffusion/i.test(id))) {
        if (!includeImages) return null;
        type = "text-to-image";
      } else if (task ? !/text-generation|conversational|chat|text-to-text|question-answering|summarization/.test(task)
        : !/llama|qwen|mistral|gemma|deepseek|gpt|phi|command|hermes|granite|lfm|arctic|exaone/i.test(id)) return null;
      break;
    }
    case "gemini":
      if (!m?.supportedGenerationMethods?.includes("generateContent")) return null;
      id = String(m.name || "").replace(/^models\//, "");
      if (/tts|image-generation|native-audio/.test(id)) return null;
      label = m.displayName || id;
      break;
    case "groq":
      if (/whisper|guard|safety|orpheus|canopy|tts/i.test(id)) return null;
      break;
    case "anthropic":
      if (m.type && m.type !== "model") return null;
      break;
    case "openai":
      if (!/^(?:ft:)?(?:gpt-|chatgpt-|o\d)/.test(id) ||
        /audio|realtime|image|transcribe|tts|embedding|instruct|search-preview|deep-research|moderation/.test(id)) return null;
      break;
    case "openrouter":
    case "hackclub":
      if (m.architecture?.output_modalities && !m.architecture.output_modalities.includes("text")) return null;
      if (m.architecture?.input_modalities && !m.architecture.input_modalities.includes("text")) return null;
      break;
  }
  if (!id || id.length > 200) return null;
  return { id, label: String(label || id), provider, type, description: String(m.description || "").slice(0, 200), ...catalogLimits(m) };
}

function catalogHeaders(config, token) {
  const headers: Record<string, string> = {};
  const template = config.request_format?.headers || {};
  for (const [key, value] of Object.entries(template)) {
    if (typeof value === "string") {
      if (!token && value.includes("{{token}}")) continue;
      headers[key] = value.replaceAll("{{token}}", token);
    }
  }
  if (!Object.keys(headers).length && token) headers.Authorization = "Bearer " + token;
  return headers;
}

// Workers AI list read through the AI binding: it needs neither an API token
// nor the account id, so a missing or badly pasted token cannot break it.
async function workersBindingModels(env, includeImages) {
  const seen = new Map();
  const names = new Set();
  for (let page = 1; page <= 20; page++) {
    let timer;
    let rows: any;
    try {
      rows = await Promise.race([
        env.AI.models({ per_page: 100, page }),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(Object.assign(new Error("timeout"), { name: "TimeoutError" })), 9000);
        }),
      ]);
      if (!Array.isArray(rows)) throw new Error("La liaison Workers AI n’a pas renvoyé une liste de modèles.");
    } catch (error) {
      if (page === 1) throw error;
      logWarn("ai.catalog.binding_page_failed", { page, error: errMsg(error) });
      break; // keep the pages already read
    } finally {
      clearTimeout(timer);
    }
    const before = names.size;
    for (const row of rows) {
      names.add(row?.name);
      const item = row && modelInfo("workers", row, includeImages);
      if (item) seen.set(item.id, item);
    }
    // The binding returns no page count and may use a smaller page size: stop
    // only when a page is empty or repeats models already read.
    if (names.size === before) break;
  }
  return [...seen.values()];
}

async function catalog(env, provider, includeImages, configOverride = null, tokenOverride = undefined, save = true) {
  const config = configOverride || await getAIProvider(env, provider);
  if (!config || !config.enabled) return { ok: false, provider, error: "Fournisseur indisponible", models: [] };
  // Drops what is often pasted along with a token: spaces and "Bearer ".
  const cfToken = String(env.AI_CF_API_TOKEN || "").trim().replace(/^Bearer\s+/i, "");
  if (provider === "workers") {
    if (!env.AI) return { ok: false, provider, error: "Workers AI non configuré : liaison AI absente", models: [] };
    if (typeof env.AI.models === "function") {
      try {
        const models = await workersBindingModels(env, includeImages);
        if (models.length) return { ok: true, provider, models };
        logWarn("ai.catalog.binding_empty", { provider });
      } catch (error) {
        logWarn("ai.catalog.binding_failed", { provider, error: errMsg(error) });
        if (!cfToken || !env.CLOUDFLARE_ACCOUNT_ID) throw error;
      }
    }
    // Without a token Cloudflare only answers HTTP 400: do not send that request.
    if (!cfToken || !env.CLOUDFLARE_ACCOUNT_ID) {
      return { ok: false, provider, error: "Catalogue Workers AI indisponible : jeton ou identifiant de compte Cloudflare absent", models: [] };
    }
  }
  const token = tokenOverride === undefined ? await getProviderToken(env, provider) : tokenOverride;
  if (!token && !config.public_models && provider !== "workers") {
    return { ok: false, provider, error: config.name + " : clé API non configurée", models: [] };
  }
  // Last list saved in D1: shown when the provider cannot be reached. It is a
  // success with a warning, never an error, or callers would discard it.
  const saved = config.models.filter((m) => m?.id && (includeImages || m.type !== "text-to-image"));
  const urlValue = provider === "workers"
    ? "https://api.cloudflare.com/client/v4/accounts/" + env.CLOUDFLARE_ACCOUNT_ID + "/ai/models/search?per_page=100"
    : config.models_url;
  if (!urlValue) {
    if (saved.length) return { ok: true, provider, models: saved, stale: true, warning: "Liste enregistrée affichée : adresse du catalogue absente." };
    return { ok: false, provider, error: "URL de catalogue absente", models: [] };
  }
  const url = new URL(urlValue);
  const headers = provider === "workers" ? { Authorization: "Bearer " + cfToken } : catalogHeaders(config, token);
  const seen = new Map();
  try {
    for (let page = 1; page <= 20; page++) {
      // "manual", not "error": the Workers runtime throws on "error" before
      // sending anything. A redirect is still refused by the status check, so
      // the API key never reaches another host.
      const response = await fetch(url.toString(), { headers, signal: AbortSignal.timeout(9000), redirect: "manual" });
      if (!response.ok) throw new Error(String(response.status));
      let data: any;
      try {
        data = await response.json();
      } catch {
        throw new Error(`L’URL des modèles a renvoyé un contenu qui n’est pas du JSON (HTTP ${response.status}).`);
      }
      const rows = provider === "workers" ? data?.result?.items ?? data?.result : valueAt(data, config.request_format?.models_path || "data");
      if (data?.success === false) {
        const code = data.errors?.find?.((item: any) => item?.code != null)?.code;
        throw new Error(`${config.name || provider} a refusé la liste des modèles${code == null ? "" : ` (code ${String(code).slice(0, 40)})`}. Vérifiez la clé API et l’URL du catalogue.`);
      }
      if (!Array.isArray(rows)) throw invalidCatalogError(config, data);
      for (const raw of rows) {
        const row = !config.is_builtin ? {
          id: valueAt(raw, config.request_format?.model_id_path || "id"),
          name: valueAt(raw, config.request_format?.model_name_path || "name"),
          description: raw?.description,
          context_length: raw?.context_length,
        } : raw;
        const item = row && modelInfo(provider, row, includeImages);
        if (item) seen.set(item.id, item);
      }
      if (!rows.length) break;
      if (provider === "workers" && page < data.result_info?.total_pages) url.searchParams.set("page", String(page + 1));
      else if (provider === "gemini" && data.nextPageToken) url.searchParams.set("pageToken", data.nextPageToken);
      else if (data.has_more && data.last_id) url.searchParams.set(provider === "anthropic" ? "after_id" : "after", data.last_id);
      else break;
      if (seen.size >= 3000) break;
    }
  } catch (error) {
    logWarn("ai.catalog.failed", { provider, error: errMsg(error) });
    if (saved.length) return { ok: true, provider, models: saved, stale: true, warning: "Liste enregistrée affichée : le fournisseur n’a pas répondu." };
    throw error;
  }
  const models = [...seen.values()].slice(0, 3000);
  if (save && models.length) {
    try {
      await env.SETTINGS_DB?.prepare("UPDATE ai_providers SET models_json = ?, updated_at = CURRENT_TIMESTAMP WHERE provider_id = ?")
        .bind(JSON.stringify(models), provider).run();
    } catch { /* Catalogue reads stay available if this D1 lacks the new table during rollout. */ }
  }
  return { ok: true, provider, models };
}

export async function discoverProviderModels(env, config, token = "") {
  return catalog(env, config.provider_id, true, { ...config, enabled: true }, token, false);
}

export async function listModels(env, name, includeImages = false) {
  const provider = String(name || "").toLowerCase().replace(/^workers[-_]ai$/, "workers");
  if (!/^[a-z0-9][a-z0-9_-]{0,59}$/.test(provider)) return { ok: false, provider, error: "Fournisseur inconnu", models: [] };
  try {
    const result = await catalog(env, provider, includeImages);
    const config = await getAIProvider(env, provider);
    return { ...result, providerInfo: config ? {
      id: config.provider_id, name: config.name, reasoning: config.supports_reasoning,
      web_search: config.supports_web_search, cloudflare_managed: config.cloudflare_managed,
      token_configured: await getProviderToken(env, provider).then(Boolean),
    } : undefined };
  } catch (error) {
    const config = await getAIProvider(env, provider);
    const label = config?.name || providers[provider]?.label || provider;
    const code = /^\d{1,3}$/.test(error?.message) ? error.message : "";
    const reason = provider === "workers" && code === "400" ? " : jeton ou identifiant de compte Cloudflare mal formé"
      : ["401", "403"].includes(code) ? " : clé refusée par le fournisseur"
      : code === "429" ? " : trop de demandes, réessayez dans un moment"
      : error?.name === "TimeoutError" ? " : le fournisseur met trop de temps à répondre" : " indisponible";
    return { ok: false, provider, error: "Catalogue " + label + reason + (code ? " (HTTP " + code + ")" : ""), models: [] };
  }
}

export async function chatCatalog(env, categories) {
  const categorizedModels = Object.fromEntries(categories.map((key) => [key, []]));
  const availableModels = [];
  const providersList = await listAIProviders(env);
  const catalogs = await Promise.all(providersList.map((p) => listModels(env, p.provider_id, true)));
  const errors = {};
  for (const itemCatalog of catalogs) {
    const provider = itemCatalog.provider;
    if (!itemCatalog.ok) { errors[provider] = itemCatalog.error; continue; }
    for (const model of itemCatalog.models) {
      const id = chatId(provider, model.id);
      const config = providersList.find((p) => p.provider_id === provider);
      const item = { id, model: id, nativeId: model.id, provider, brand: config?.name || providers[provider]?.label || provider,
        name: model.label, type: model.type, limits: model.limits, limitSummary: model.limitSummary,
        reasoning: !!config?.supports_reasoning, web_search: !!config?.supports_web_search };
      const groups = model.type === "text-to-image" ? ["pictures"] : ["basic", "reasonning", "search_web"];
      for (const group of groups) categorizedModels[group].push(item);
      availableModels.push({ ...item, categories: groups });
    }
  }
  return { categories, availableModels, categorizedModels, errors };
}
