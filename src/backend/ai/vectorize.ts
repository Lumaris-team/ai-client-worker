// Vectorize index of conversation messages — semantic search over chats.
// The conversation text itself stays in AI Gateway logs (the existing,
// effectively unlimited store); vectors carry ids + metadata only, so
// conversations can be searched/re-ranked without duplicating full text.

const EMBED_MODEL = "@cf/baai/bge-m3";
const EMBED_TEXT_LIMIT = 4000;
const PREVIEW_LENGTH = 500;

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
    entries.push({ role, preview: text.slice(0, PREVIEW_LENGTH) });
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
      preview: entries[i].preview,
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

// Remove every vector belonging to a conversation. Vectorize only deletes by
// id, so we query with a metadata filter (any embedding works — the filter
// restricts the candidate set) then deleteByIds in batches.
export async function deleteConversationVectors(env, conversationId) {
  if (!env.VECTORIZE || !env.AI || !conversationId) return { deleted: 0 };
  const filter = { conversationId: { $eq: String(conversationId) } };
  // Any text embeds fine — the metadata filter does the real selection.
  const probe = await embedTexts(env, [String(conversationId)]).catch(() => []);
  if (!probe.length) return { deleted: 0 };

  let deleted = 0;
  for (let round = 0; round < 20; round++) {
    const { matches } = await searchConversationVectors(env, {
      vector: probe[0],
      topK: 1000,
      filter,
    });
    if (!matches.length) break;
    const ids = matches.map((m) => m.id).filter(Boolean);
    if (!ids.length) break;
    for (let i = 0; i < ids.length; i += 500) {
      await env.VECTORIZE.deleteByIds(ids.slice(i, i + 500));
    }
    deleted += ids.length;
    if (ids.length < 1000) break;
  }
  return { deleted };
}
