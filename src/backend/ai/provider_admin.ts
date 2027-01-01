import { callModel, testCustomProvider } from "./core.js";
import { discoverProviderModels } from "./models.js";
import {
  getAIProvider, getProviderToken, listAIProviders, normalizeCustomProvider,
  persistProvider, providerHasToken, removeCustomProvider, resetProvider, saveProviderToken, validateProviderURL,
} from "./provider_config.js";

const safeError = (error: any) => String(error?.message || "Opération IA impossible.").slice(0, 500);
const safeId = (name: string) => name.toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "")
  .replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 48) || "provider";

function safeProvider(provider: any, hasToken: boolean) {
  return {
    ...provider,
    models: Array.isArray(provider.models) ? provider.models : [],
    has_token: hasToken,
  };
}

async function reviewerCall(env: any, reviewer: any, prompt: string, search = false, searchQuery = "") {
  const provider = String(reviewer?.provider || "").toLowerCase();
  const model = String(reviewer?.model || "").trim();
  if (!provider || !model || model.length > 200) throw new Error("Choisissez un modèle IA déjà disponible pour l’assistance.");
  const result: any = await callModel(env, `${provider}:${model}`, prompt, {
    maxTokens: 1400,
    gatewayId: env.AI_GATEWAY_WORKSPACE || env.AI_GATEWAY_CHAT || env.GATEWAY_ID,
    plan: { providers: [{ provider, model, enabled: true, halt_on_error: true, use_search: search }] },
    webSearch: search ? "quick" : null,
    webSearchQuery: searchQuery || prompt.slice(0, 300),
  });
  if (!result?.ok) throw new Error(String(result?.error || "Le modèle choisi n’a pas répondu.").slice(0, 300));
  return String(result.response || result.assistantResponse || "").slice(0, 10000);
}

function parseAssistantJSON(raw: string) {
  const cleaned = raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("Le modèle d’assistance n’a pas renvoyé un objet JSON exploitable.");
  return JSON.parse(cleaned.slice(start, end + 1));
}

async function assist(env: any, body: any) {
  const mode = body?.mode === "repair" ? "repair" : "complete";
  const draft = body?.draft && typeof body.draft === "object" ? body.draft : {};
  // An API key is intentionally never included in the prompt or result.
  const config = {
    name: String(draft.name || "").slice(0, 80), provider_url: String(draft.provider_url || "").slice(0, 500),
    models_url: String(draft.models_url || "").slice(0, 500), quota_url: String(draft.quota_url || "").slice(0, 500),
    supports_reasoning: draft.supports_reasoning === true, supports_web_search: draft.supports_web_search === true,
    request_format: draft.request_format || null, public_models: draft.public_models === true, enabled: draft.enabled !== false,
  };
  const issue = String(body?.diagnostic || "").slice(0, 1600);
  const prompt = [
    "Tu configures un fournisseur d’API de modèles pour Lumaris. Tu dois proposer une configuration utilisable, minimale et fondée sur une API officielle.",
    mode === "repair"
      ? "Le test exact Say exactly ok a échoué. Diagnostique le problème et propose une configuration complète corrigée."
      : "Complète tous les paramètres du fournisseur, pas seulement le corps de la requête. Recherche la documentation officielle et renseigne notamment l’URL de base, l’URL exacte du catalogue des modèles, l’URL de quotas si elle existe, toutes les capacités et le format complet des requêtes.",
    "Réponds uniquement en JSON avec les clés name, provider_url, models_url, quota_url, supports_reasoning, supports_web_search, public_models, enabled, request_format, explanation. Distingue provider_url (base API) de models_url (endpoint complet de liste des modèles). request_format doit être un objet complet avec protocol (openai_chat, openai_responses, anthropic_messages ou gemini_generate), path, headers, body, response_path, models_path, model_id_path et model_name_path. Le corps peut utiliser {{model}}, {{token}}, {{system}}, {{prompt}}, {{max_tokens}}.",
    "Renseigne chaque clé, même si sa valeur est vide pour quota_url ou false pour une capacité absente. Pour enabled, recopie la valeur actuelle. Si tu ne peux pas établir l’URL des modèles ou les détails du format, n’invente rien : la configuration sera refusée plutôt que partiellement appliquée.",
    "Ne propose jamais de secret, ne prétends pas avoir testé l’API et garde les URL en HTTPS. Les formats les plus courants sont compatibles OpenAI Chat.",
    "Configuration actuelle (sans secret):", JSON.stringify(config),
    issue ? "Résultat/erreur du test (sans secret):\n" + issue : "",
  ].filter(Boolean).join("\n\n");
  const search = mode === "complete" || body?.search === true;
  const searchQuery = `${config.name || "AI provider"} official API documentation model list endpoint quota ${config.provider_url}`.slice(0, 280);
  let raw: string;
  let searchFallback = false;
  try {
    raw = await reviewerCall(env, body?.reviewer, prompt, search, searchQuery);
  } catch (error) {
    const isGemini = String(body?.reviewer?.provider || "").toLowerCase() === "gemini";
    const quotaFailure = /\b429\b|quota|resource_exhausted|rate.?limit/i.test(String(error?.message || ""));
    if (!search || !isGemini || !quotaFailure) throw error;
    raw = await reviewerCall(env, body?.reviewer, prompt, false, searchQuery);
    searchFallback = true;
  }
  const suggested = parseAssistantJSON(raw);
  const requiredKeys = ["name", "provider_url", "models_url", "quota_url", "supports_reasoning", "supports_web_search", "public_models", "request_format"];
  if (requiredKeys.some((key) => !Object.hasOwn(suggested, key))) {
    throw new Error("La configuration proposée est incomplète. Relancez l’assistance pour obtenir tous les paramètres.");
  }
  if (typeof suggested.name !== "string" || !suggested.name.trim() ||
      typeof suggested.provider_url !== "string" || !suggested.provider_url.trim() ||
      typeof suggested.models_url !== "string" || !suggested.models_url.trim() ||
      typeof suggested.quota_url !== "string" ||
      !["supports_reasoning", "supports_web_search", "public_models"].every((key) => typeof suggested[key] === "boolean")) {
    throw new Error("La configuration proposée doit inclure un nom, des URL valides et les capacités du fournisseur.");
  }
  const formatKeys = ["protocol", "path", "headers", "body", "response_path", "models_path", "model_id_path", "model_name_path"];
  if (!suggested.request_format || typeof suggested.request_format !== "object" || Array.isArray(suggested.request_format) ||
      formatKeys.some((key) => !Object.hasOwn(suggested.request_format, key)) ||
      formatKeys.filter((key) => !["headers", "body"].includes(key)).some((key) =>
        typeof suggested.request_format[key] !== "string" || !suggested.request_format[key].trim()) ||
      !suggested.request_format.headers || typeof suggested.request_format.headers !== "object" || Array.isArray(suggested.request_format.headers) ||
      !suggested.request_format.body || typeof suggested.request_format.body !== "object" || Array.isArray(suggested.request_format.body)) {
    throw new Error("Le format de requête proposé est incomplet. Relancez l’assistance pour obtenir tous ses champs.");
  }
  const merged = { ...config, ...suggested };
  merged.enabled = config.enabled;
  for (const key of ["provider_url", "models_url", "quota_url"]) if (merged[key]) merged[key] = validateProviderURL(merged[key], key !== "provider_url");
  const normalized = merged.provider_url ? normalizeCustomProvider(merged, "draft") : merged;
  const explanation = String(suggested.explanation || "Configuration proposée par le modèle sélectionné.").slice(0, 850);
  return {
    suggestion: {
      name: String(normalized.name || "").slice(0, 80), provider_url: String(normalized.provider_url || ""), models_url: String(normalized.models_url || ""),
      quota_url: String(normalized.quota_url || ""), supports_reasoning: normalized.supports_reasoning === true,
      supports_web_search: normalized.supports_web_search === true, request_format: normalized.request_format || null,
      public_models: normalized.public_models === true, enabled: config.enabled,
    },
    explanation: `${explanation}${searchFallback ? " La recherche web a échoué sur un quota; vérifiez les URL avant d’appliquer cette proposition." : ""}`.slice(0, 1000),
  };
}

async function discover(env: any, provider: any, token: string) {
  if (!provider.models_url) throw new Error("L’URL des modèles manque. Faites compléter les paramètres par le modèle d’assistance.");
  const result: any = await discoverProviderModels(env, provider, token);
  if (!result?.ok || !result.models?.length) throw new Error(String(result?.error || "Aucun modèle utilisable trouvé à cette URL.").slice(0, 300));
  return result.models;
}

async function testDraft(env: any, body: any, existing: any = null) {
  const id = existing?.provider_id || String(body?.providerId || safeId(String(body?.draft?.name || "provider")));
  const provider = normalizeCustomProvider(body?.draft || {}, id);
  if (existing?.is_builtin) provider.is_builtin = true;
  if (existing?.cloudflare_managed) throw new Error("Les paramètres de cet endpoint sont gérés par Cloudflare.");
  let token = String(body?.token || "").trim();
  if (!token && existing) token = await getProviderToken(env, id);
  if (!token && !provider.public_models && JSON.stringify(provider.request_format.headers || {}).includes("{{token}}")) {
    throw new Error("La clé API est requise pour tester ce fournisseur.");
  }
  const models = await discover(env, provider, token);
  const requested = String(body?.model || "").trim();
  const selected = models.find((item: any) => item.id === requested) || (!requested ? models[0] : null);
  if (!selected) throw new Error("Le modèle de test n’est pas présent dans le catalogue actuel.");
  const result = await testCustomProvider(env, provider, token, selected.id);
  return { provider, token, models, model: selected.id, test: result };
}

async function maybeRepair(env: any, body: any, diagnostic: string, providerId = "") {
  if (!body?.reviewer?.provider || !body?.reviewer?.model) return null;
  try {
    let safeDiagnostic = String(diagnostic || "").slice(0, 1600);
    const token = String(body?.token || (providerId || body?.providerId ? await getProviderToken(env, String(providerId || body.providerId)) : ""));
    if (token) safeDiagnostic = safeDiagnostic.replaceAll(token, "[clé masquée]");
    return await assist(env, { ...body, mode: "repair", search: true, diagnostic: safeDiagnostic });
  }
  catch (error) { return { error: safeError(error) }; }
}

export async function AIProviderAdmin(env: any, subpath: string, method: string, body: any) {
  const parts = String(subpath || "").split("?")[0].split("/").filter(Boolean);
  const action = parts[0] || "list";
  let id = parts[1] || "";
  try {
    if (action === "list" && method === "GET") {
      const providers = await listAIProviders(env, true);
      return { providers: await Promise.all(providers.map(async (provider) => safeProvider(provider, await providerHasToken(env, provider.provider_id)))) };
    }
    if (action === "assist" && method === "POST") return { ...(await assist(env, body)) };

    if (action === "test" && method === "POST") {
      let existing = null;
      if (id) {
        existing = await getAIProvider(env, id);
        if (!existing) return { error: "Fournisseur introuvable." };
      }
      try {
        const checked = await testDraft(env, body, existing);
        if (!checked.test.ok) {
          const diagnostic = `${checked.test.error}\nRéponse: ${checked.test.response}`;
          return { ok: false, error: checked.test.error, response: checked.test.response, models: checked.models, model: checked.model,
            repair: await maybeRepair(env, body, diagnostic, id) };
        }
        return { ok: true, models: checked.models, model: checked.model, response: "ok" };
      } catch (error) {
        const diagnostic = safeError(error);
        return { ok: false, error: diagnostic, models: [], repair: await maybeRepair(env, body, diagnostic, id) };
      }
    }

    if (action === "save" && method === "POST") {
      const existing = id ? await getAIProvider(env, id) : null;
      if (id && !existing) return { error: "Fournisseur introuvable." };
      if (existing?.cloudflare_managed) return { error: "Ces paramètres sont gérés par Cloudflare AI Gateway." };
      if (existing?.is_builtin && existing.provider_id !== "hackclub") return { error: "Ce fournisseur intégré ne peut pas être modifié ici." };
      if (!id) {
        const base = safeId(String(body?.draft?.name || "provider"));
        let candidate = base, suffix = 2;
        while (await getAIProvider(env, candidate)) candidate = `${base}-${suffix++}`;
        body = { ...body, providerId: candidate };
        id = candidate;
      }
      if (body?.draft?.enabled === false) {
        const provider = normalizeCustomProvider(body.draft, id);
        provider.enabled = false;
        provider.is_builtin = !!existing?.is_builtin;
        provider.models = existing?.models || [];
        await persistProvider(env, provider, existing?.default_parameters || undefined);
        if (String(body?.token || "").trim()) await saveProviderToken(env, id, String(body.token).trim());
        return { ok: true, active: false, provider: safeProvider(provider, await providerHasToken(env, id)) };
      }
      const checked = await testDraft(env, body, existing);
      if (!checked.test.ok) return { error: checked.test.error, response: checked.test.response, repair: await maybeRepair(env, body, `${checked.test.error}\n${checked.test.response}`, id) };
      checked.provider.enabled = body?.draft?.enabled !== false;
      checked.provider.models = checked.models;
      checked.provider.is_builtin = !!existing?.is_builtin;
      checked.provider.cloudflare_managed = false;
      const defaults = existing?.default_parameters || undefined;
      await persistProvider(env, checked.provider, defaults);
      if (String(body?.token || "").trim()) await saveProviderToken(env, id, String(body.token).trim());
      return { ok: true, provider: safeProvider(checked.provider, !!checked.token), test: "ok" };
    }

    if (action === "reset" && method === "POST") {
      const provider = await resetProvider(env, id);
      return { ok: true, provider: safeProvider(provider, await providerHasToken(env, id)) };
    }
    if (action === "delete" && method === "POST") {
      await removeCustomProvider(env, id);
      return { ok: true };
    }
    return { error: "Action de fournisseur IA inconnue." };
  } catch (error) { return { error: safeError(error) }; }
}
