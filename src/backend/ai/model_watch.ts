// Daily check of the AI models chosen in settings → AI preferences.
// Consumed from the "lumaris-cron-ai" queue (crons-client-worker enqueues
// {job:"check-models"}) so the check never competes with client traffic.
//
// A saved plan entry {provider, model} whose model no longer appears in the
// provider's live catalog gets an in-app notification in the Compte
// notification centre (settings D1, account_notifications). Catalog failures
// are skipped, never notified, so a provider outage does not produce false
// alerts.

import { listModels } from "./models.js";
import { listAIProviders } from "./provider_config.js";

const KIND = "ai_model_unavailable";
const DEDUPE_DAYS = 7;

async function loadCatalog(env, provider: string): Promise<Set<string> | null> {
  try {
    const data: any = await listModels(env, provider);
    if (!data?.ok || !Array.isArray(data.models) || data.models.length === 0) return null;
    return new Set(data.models.map((m: any) => String(m?.id || "")).filter(Boolean));
  } catch {
    return null;
  }
}

async function loadProviders(env): Promise<Map<string, string> | null> {
  try {
    const providers = await listAIProviders(env, true);
    if (!Array.isArray(providers)) return null;
    return new Map(providers.filter((p: any) => p?.enabled !== false)
      .map((p: any): [string, string] => [String(p.provider_id || ""), String(p.name || p.provider_id || "")])
      .filter(([id]) => id));
  } catch { return null; }
}

export async function checkAiModels(env) {
  if (!env.SETTINGS_DB) return { skipped: "SETTINGS_DB binding missing" };

  const providers = await loadProviders(env);
  if (!providers) return { skipped: "AI provider directory unavailable" };

  const { results } = await env.SETTINGS_DB.prepare(
    "SELECT user_id, setting, value FROM workspace_prefs WHERE setting LIKE 'ai.%' AND value IS NOT NULL AND (active IS NULL OR active != '0')"
  ).all();
  if (!results || results.length === 0) return { checked: 0, notified: 0 };

  const catalogs = new Map<string, Set<string> | null>();
  for (const p of providers.keys()) catalogs.set(p, await loadCatalog(env, p));

  let notified = 0;
  let checked = 0;
  for (const row of results as any[]) {
    let plan: any;
    try { plan = JSON.parse(row.value); } catch { continue; }
    const context = String(row.setting).slice("ai.".length);
    for (const entry of Array.isArray(plan?.providers) ? plan.providers : []) {
      if (entry?.enabled === false || !entry?.model || !providers.has(String(entry.provider || ""))) continue;
      const catalog = catalogs.get(entry.provider);
      if (!catalog) continue; // provider catalog unavailable: no verdict
      checked++;
      if (catalog.has(entry.model)) continue;

      const providerName = providers.get(entry.provider) || entry.provider;
      const body = `Le modèle « ${entry.model} » (${providerName}) utilisé pour « ${context} » n'est plus disponible. Choisissez un autre modèle dans les préférences IA.`;
      const dup = await env.SETTINGS_DB.prepare(
        `SELECT 1 AS found FROM account_notifications
          WHERE user_id = ? AND kind = ? AND body = ? AND created_at > datetime('now', ?)
          LIMIT 1`
      ).bind(row.user_id, KIND, body, `-${DEDUPE_DAYS} days`).first();
      if (dup) continue;

      await env.SETTINGS_DB.prepare(
        `INSERT INTO account_notifications (id, user_id, kind, title, body, link, created_at)
         VALUES (?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)`
      ).bind(crypto.randomUUID(), row.user_id, KIND, "Modèle IA indisponible", body, "/pages/settings").run();
      notified++;
    }
  }
  return { checked, notified };
}
