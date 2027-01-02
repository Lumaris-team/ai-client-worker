// Vectorize index of conversation messages — semantic search over chats.
// Raw conversation text is stored in AI Gateway log metadata. Vectorize also
// stores numerical embeddings derived from message text (up to 4,000 chars),
// with conversation/account, role, gateway and timestamp metadata. Embeddings
// are not raw text, but they are sensitive derived data and must be deleted
// alongside the source logs when a conversation is deleted.

const EMBED_MODEL = "@cf/baai/bge-m3";
const EMBED_TEXT_LIMIT = 4000;

export function conversationSource(conversationId) {
  return String(conversationId || "").startsWith("chapter-") ? "chapter" : "chat";
}

async function embedTexts(env, texts) {
  const response = await env.AI.run(EMBED_MODEL, { text: texts });
  return response?.data || response?.embeddings || [];
}

function toVector(id, values, metadata) {
  return { id, values, metadata };
}

// Index one user→assistant exchange. Fire-and-forget safe: callers schedule
// it via ctx.waitUntil or await it; failures are logged, never thrown.
export async function indexConversationExchange(env, {
  conversationId,
  conversationName,
  userContent,
  assistantContent,
  timestamp,
  gatewayId,
}) {
  if (!env.VECTORIZE || !env.AI || !conversationId) return;

  const ts = timestamp || new Date().toISOString();
  const base = {
    conversationId: String(conversationId),
    conversationName: String(conversationName || ""),
    source: conversationSource(conversationId),
    gateway: String(gatewayId || ""),
    timestamp: ts,
  };

  const texts = [];
  const entries = [];
  const push = (role, content) => {
    const text = String(content || "").trim();
    // Skip empty turns and binary payloads (generated images are data URLs)
    if (!text || text.startsWith("data:")) return;
    texts.push(text.slice(0, EMBED_TEXT_LIMIT));
    entries.push({ role });
  };
  push("user", userContent);
  push("assistant", assistantContent);
  if (!texts.length) return;

  const vectors = await embedTexts(env, texts);
  const upserts = [];
  for (let i = 0; i < entries.length; i++) {
    const vector = vectors[i];
    if (!vector) continue;
    upserts.push(toVector(crypto.randomUUID(), vector, {
      ...base,
      role: entries[i].role,
    }));
  }
  if (upserts.length) await env.VECTORIZE.upsert(upserts);
}

// Semantic search over stored conversation messages.
export async function searchConversationVectors(env, { vector, topK = 10, filter }: any = {}) {
  if (!env.VECTORIZE) return { matches: [] };
  const values = Array.isArray(vector) ? vector : null;
  if (!values) return { matches: [] };
  const result = await env.VECTORIZE.query(values, {
    topK,
    returnMetadata: "all",
    ...(filter ? { filter } : {}),
  });
  return { matches: result?.matches || [] };
}

// Supprime les vecteurs d'une conversation à partir d'un instant donné
// (ISO) — utilisé par la troncature après édition d'un prompt.
export async function deleteConversationVectorsFrom(env, conversationId, sinceIso) {
  if (!env.VECTORIZE || !env.AI || !conversationId || !sinceIso) return { deleted: 0 };
  const filter = {
    conversationId: { $eq: String(conversationId) },
    timestamp: { $gte: String(sinceIso) },
  };
  const [vector] = await embedTexts(env, [String(conversationId)]);
  if (!Array.isArray(vector) || !vector.length) throw new Error("index_unavailable");
  const deleted = new Set<string>();
  for (let round = 0; round < 20; round++) {
    const { matches } = await env.VECTORIZE.query(vector, { topK: 50, returnMetadata: "all", filter });
    if (!Array.isArray(matches)) throw new Error("index_unavailable");
    const ids = [];
    for (const match of matches) {
      const ts = match.metadata?.timestamp;
      if (!match.id || match.metadata?.conversationId !== String(conversationId) ||
          (ts && String(ts) < String(sinceIso))) continue;
      if (!deleted.has(match.id)) ids.push(match.id);
    }
    if (ids.length) {
      await env.VECTORIZE.deleteByIds(ids);
      for (const id of ids) deleted.add(id);
    }
    if (matches.length < 50) return { deleted: deleted.size };
    if (!ids.length) break;
  }
  throw new Error("index_pending");
}

// Remove every vector belonging to a conversation. Vectorize only deletes by
// id, so we query with a metadata filter (any embedding works — the filter
// restricts the candidate set) then deleteByIds in batches.
export async function deleteConversationVectors(env, conversationId) {
  if (!env.VECTORIZE) return { deleted: 0 };
  if (!env.AI || !conversationId) throw new Error("index_unavailable");
  const filter = { conversationId: { $eq: String(conversationId) } };
  const [vector] = await embedTexts(env, [String(conversationId)]);
  if (!Array.isArray(vector) || !vector.length) throw new Error("index_unavailable");
  const deleted = new Set<string>();
  // Vectorize permits 50 matches with metadata. Changes can be asynchronous.
  // Leave the conversation visible for retry if a full page is still pending.
  for (let round = 0; round < 20; round++) {
    const {matches} = await env.VECTORIZE.query(vector, {topK:50, returnMetadata:"all", filter});
    if (!Array.isArray(matches)) throw new Error("index_unavailable");
    const ids = [];
    for (const match of matches) {
      if (!match.id || match.metadata?.conversationId !== String(conversationId)) {
        throw new Error("index_mismatch");
      }
      if (!deleted.has(match.id)) ids.push(match.id);
    }
    if (ids.length) {
      await env.VECTORIZE.deleteByIds(ids);
      for (const id of ids) deleted.add(id);
    }
    if (matches.length < 50) return {deleted:deleted.size};
    if (!ids.length) break;
  }
  throw new Error("index_pending");
}
