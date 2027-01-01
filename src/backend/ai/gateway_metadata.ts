import { logWarn, errMsg } from "../../log.js";

// ---------- Stockage dans les métadonnées de l'AI Gateway ----------
// La Gateway ne garde qu'un petit nombre d'entrées par requête et limite la
// taille de chacune. Tout ce qui décrit le message tient donc dans une seule
// entrée JSON (« message ») : cinq entrées au total, jamais plus.
const MAX_STORED_BYTES = 11_000;
const encoder = new TextEncoder();
const storedBytes = (text: string) => encoder.encode(JSON.stringify(text)).length;

// Texte tel qu'il est réellement conservé. Sert aussi à retrouver un message
// existant : comparer le texte complet échouerait sur les longs messages.
export function storedContent(value: unknown) {
  const text = typeof value === "string" ? value : value == null ? "" : JSON.stringify(value);
  if (storedBytes(text) <= MAX_STORED_BYTES) return text;
  let low = 0;
  let high = text.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (storedBytes(`${text.slice(0, middle)}…`) <= MAX_STORED_BYTES) low = middle;
    else high = middle - 1;
  }
  return `${text.slice(0, low).replace(/[\uD800-\uDBFF]$/, "")}…`;
}

export function packGatewayMetadata(metadata: any) {
  if (!metadata || typeof metadata !== "object" || typeof metadata.message === "string") return metadata;
  const packed: Record<string, string> = {};
  for (const key of ["conversationId", "conversationName", "userId", "timestamp"]) {
    if (metadata[key] != null) packed[key] = String(metadata[key]);
  }
  packed.message = JSON.stringify({
    role: metadata.messageRole || "user",
    ...(metadata.model ? { model: metadata.model } : {}),
    ...(metadata.conversationStart === true ? { start: true } : {}),
    content: storedContent(metadata.messageContent),
  });
  return packed;
}

// Accepte aussi les anciens journaux, où chaque champ avait sa propre entrée.
export function unpackGatewayMetadata(raw: any): any {
  let metadata: any = raw;
  if (typeof raw === "string") {
    try { metadata = JSON.parse(raw); } catch { return {}; }
  }
  if (!metadata || typeof metadata !== "object") return {};
  if (typeof metadata.message !== "string") return metadata;
  try {
    const { message, ...rest } = metadata;
    const parsed = JSON.parse(message);
    return {
      ...rest,
      messageRole: parsed.role,
      messageContent: parsed.content,
      ...(parsed.model ? { model: parsed.model } : {}),
      ...(parsed.start === true ? { conversationStart: true } : {}),
    };
  } catch {
    return metadata;
  }
}

// Modèles Workers AI essayés dans l'ordre pour titrer une conversation.
// Liste ordonnée par l'utilisateur dans settings → IA (« Titres de
// conversations », workspace_prefs « ai.title » = { models: [...] }).
async function loadTitleModels(env, userId) {
  try {
    if (!env.SETTINGS_DB?.prepare || !userId) return [];
    const row = await env.SETTINGS_DB.prepare(
      "SELECT value FROM workspace_prefs WHERE user_id = ? AND setting = ? AND active != '0'"
    ).bind(userId, "ai.title").first();
    if (!row?.value) return [];
    const parsed = JSON.parse(row.value);
    const list = Array.isArray(parsed?.models) ? parsed.models : [];
    return list
      .filter((m) => typeof m === "string" && m.startsWith("@cf/") && m.length <= 200)
      .slice(0, 8);
  } catch {
    return [];
  }
}

// Un titre est « valide » s'il est exploitable — tout le reste déclenche le
// modèle suivant de la liste de priorités.
function isValidTitle(title) {
  const invalidResponses = ["safe", "ok", "yes", "no", "title", "conversation", "summary"];
  return title.length >= 2 && !invalidResponses.includes(title.toLowerCase());
}

// Generate a long random ID for conversations
function generateConversationId() {
  const timestamp = Date.now().toString(36);
  const randomPart = Math.random().toString(36).substring(2, 15);
  const extraRandom = Math.random().toString(36).substring(2, 15);
  return `${timestamp}${randomPart}${extraRandom}`;
}

// Generate conversation title using AI — essaie les modèles dans l'ordre :
// modèle explicite (titleGenerationModel) → priorités utilisateur
// (ai.title) → llama-3.2-3b par défaut. Chaque échec passe au suivant ;
// si tout échoue, titre heuristique.
async function generateConversationTitle(env, prompt, model = null, userId = null) {
  // Fallback to simple heuristic if AI not available or fails
  const fallbackTitle = () => {
    const words = prompt.split(/\s+/).slice(0, 3);
    if (words.length === 0) return "New Conversation";
    const joined = words.join(" ");
    const title = joined.charAt(0).toUpperCase() + joined.slice(1);
    // Ensure fallback never returns "safe"
    if (title.toLowerCase() === "safe") {
      return "New Conversation";
    }
    return title;
  };

  if (!env.AI) {
    return fallbackTitle();
  }

  const candidates = [];
  if (model) candidates.push(model);
  for (const m of await loadTitleModels(env, userId)) {
    if (!candidates.includes(m)) candidates.push(m);
  }
  const fallbackModel = "@cf/meta/llama-3.2-3b-instruct";
  if (!candidates.includes(fallbackModel)) candidates.push(fallbackModel);

  for (const titleModel of candidates) {
    try {
      const response = await env.AI.run(titleModel, {
        messages: [
          {
            role: "user",
            content: `You are a title generator. Create short, 2-3 word titles for conversations. Be creative and specific. Do not use bold, italics, markdown, or any formatting. Reply with ONLY the title, nothing else.\n\nGenerate a 2-3 word title for: "${prompt.substring(0, 80)}"`
          }
        ],
        max_tokens: 50
      });

      const title = response?.response || response?.output || "";
      const cleanedTitle = title.trim().replace(/^["']|["']$/g, '').replace(/[.,!?;:]$/g, '').substring(0, 50);
      if (isValidTitle(cleanedTitle)) return cleanedTitle;
    } catch (error) {
      logWarn("ai.title.model_failed", { model: titleModel, error: errMsg(error) });
    }
  }

  logWarn("ai.title.unavailable", { error: "all_models_failed" });
  return fallbackTitle();
}

// Main function to generate gateway metadata.
// extras.userId → priorités de titrage perso (workspace_prefs « ai.title »).
export async function getGatewayMetadata(env, conversationId, conversationName, prompt, role = "user", titleModel = null, userTimestamp = null, assistantResponse = null, extras = null) {
  try {
    const isNewConversation = !conversationId;
    const metadata = {
      conversationId: conversationId || null,
      conversationName: conversationName || null,
      // Keep conversations scoped to the authenticated Lumaris account.  The
      // Gateway log store is shared by the worker, so this value is used by
      // the account-facing conversation endpoints and is never displayed.
      ...(typeof extras?.userId === "string" && extras.userId.trim()
        ? { userId: extras.userId.slice(0, 180) }
        : {}),
      timestamp: userTimestamp || new Date().toISOString(),
      messageRole: role,
      messageContent: prompt,
      // true uniquement sur le premier prompt d'une conversation (aucun
      // conversationId fourni → nouvel ID généré ci-dessous). Permet au
      // backend de savoir si le message le plus haut chargé est le premier.
      ...(isNewConversation ? { conversationStart: true } : {})
    };

    // Only generate new conversation ID when none is provided
    if (isNewConversation) {
      metadata.conversationId = generateConversationId();

      // Generate conversation name if not provided
      if (conversationName) {
        metadata.conversationName = conversationName;
      } else if (prompt) {
        metadata.conversationName = await generateConversationTitle(env, prompt, titleModel, extras?.userId || null);
      } else {
        metadata.conversationName = "New Conversation";
      }
    }
    
    // Return gateway options in correct format for env.AI.run
    // Conversation traffic always goes through the "chat" AI gateway
    const gatewayId = env.AI_GATEWAY_CHAT || env.GATEWAY_ID || "default";
    return {
      gateway: {
        id: gatewayId,
        metadata: metadata
      }
    };
  } catch (error) {
    // Return a safe fallback - use provided conversationId if available
    const gatewayId = env.AI_GATEWAY_CHAT || env.GATEWAY_ID || "default";
    return {
      gateway: {
        id: gatewayId,
        metadata: {
          conversationId: conversationId || generateConversationId(),
          conversationName: conversationName || "New Conversation",
          ...(typeof extras?.userId === "string" && extras.userId.trim()
            ? { userId: extras.userId.slice(0, 180) }
            : {}),
          timestamp: new Date().toISOString(),
          messageRole: role,
          messageContent: prompt,
          ...(conversationId ? {} : { conversationStart: true })
        }
      }
    };
  }
}
