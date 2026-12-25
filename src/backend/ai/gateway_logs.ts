// Functions to fetch and parse Cloudflare Gateway AI logs

// Deleted / censored conversation IDs historically lived in the "storage" D1
// database, table "artificial-intelligence" (status: 'deleted' | 'censored'),
// with a KV fallback. Deletion is now a HARD delete of the gateway log entries
// themselves (see deleteConversationLogs); the D1/KV reads below only filter
// out legacy tombstones written before that change.
const AI_TABLE = '"artificial-intelligence"';

function storageDb(env) {
  return env.storage || null;
}

async function kvDeletedList(env) {
  try {
    const deleted = await env.deleted_chats.get("deleted_list");
    return deleted ? JSON.parse(deleted) : [];
  } catch (error) {
    return [];
  }
}

// Get list of deleted conversation IDs (D1 first, KV fallback)
export async function getDeletedConversations(env) {
  const db = storageDb(env);
  if (db) {
    try {
      const { results } = await db
        .prepare(`SELECT conversation_id FROM ${AI_TABLE} WHERE status = 'deleted'`)
        .all();
      return (results || []).map((row) => row.conversation_id);
    } catch (error) {
      console.error("Failed to get deleted conversations from D1");
    }
  }
  try {
    return await kvDeletedList(env);
  } catch (error) {
    console.error("Failed to get deleted conversations");
    return [];
  }
}

// NOTE: conversation/message deletion is a HARD delete of the gateway log
// entries (deleteConversationLogs / deleteMessageLogs below) — no tombstones.

function parseLogMetadata(log) {
  const raw = log?.gateway?.metadata || log?.metadata || "{}";
  try {
    return typeof raw === "string" ? JSON.parse(raw) : (raw || {});
  } catch {
    return {};
  }
}

function logEntryId(log) {
  return log?.id || log?.log_id || null;
}

// Find gateway log ids belonging to a conversation (optionally narrowed to a
// single role/content pair). Scans every configured gateway, all pages.
async function findConversationLogIds(env, { conversationId, role, content }: any = {}) {
  const matches = [];
  const perPage = 50;
  if (!gatewayIds(env).length) throw new Error("history_unavailable");
  for (const gatewayId of gatewayIds(env)) {
    let page = 1;
    let hasMore = true;
    while (hasMore) {
      const { logs, error, hasMore: pageHasMore } = await fetchGatewayLogs(env, { limit: perPage, page, gatewayId });
      if (error) throw new Error("history_unavailable");
      for (const log of logs || []) {
        const metadata = parseLogMetadata(log);
        if (metadata.conversationId !== conversationId) continue;
        if (role && metadata.messageRole !== role) continue;
        if (content != null && metadata.messageContent !== content) continue;
        const id = logEntryId(log);
        if (!id) throw new Error("history_incomplete");
        matches.push({ gatewayId, id: String(id) });
      }
      if (!pageHasMore || !logs || logs.length === 0) break;
      if (page >= 500) throw new Error("history_incomplete");
      page++;
    }
  }
  return matches;
}

// Hard-delete gateway log entries by id, chunked per gateway.
async function deleteLogsById(env, gatewayId, ids) {
  const accountId = env.CLOUDFLARE_ACCOUNT_ID;
  const apiToken = env.AI_CF_API_TOKEN;
  if (!accountId || !apiToken || !ids.length) return 0;
  let deleted = 0;
  for (let i = 0; i < ids.length; i += 200) {
    const chunk = ids.slice(i, i + 200);
    const url = new URL(`https://api.cloudflare.com/client/v4/accounts/${accountId}/ai-gateway/gateways/${gatewayId}/logs`);
    url.searchParams.set("filters", JSON.stringify([{ key: "id", operator: "eq", value: chunk }]));
    url.searchParams.set("limit", "10000");
    const response = await fetch(url.toString(), {
      method: "DELETE",
      headers: { "Authorization": `Bearer ${apiToken}` },
    });
    const data: any = await response.json().catch(() => ({}));
    if (!response.ok || data?.success !== true) {
      throw new Error("history_delete_unconfirmed");
    }
    deleted += chunk.length;
  }
  return deleted;
}

// Permanently remove every log (prompts + responses) of a conversation from
// all configured gateways. No tombstone is kept — the logs are gone.
export async function deleteConversationLogs(env, conversationId) {
  if (!conversationId) return { deleted: 0 };
  const entries = await findConversationLogIds(env, { conversationId });
  const byGateway = new Map();
  for (const { gatewayId, id } of entries) {
    if (!byGateway.has(gatewayId)) byGateway.set(gatewayId, []);
    byGateway.get(gatewayId).push(id);
  }
  let deleted = 0;
  for (const [gatewayId, ids] of byGateway) {
    deleted += await deleteLogsById(env, gatewayId, ids);
  }
  return { deleted };
}

// Permanently remove the gateway log of a single message (used when a model
// call fails after the user prompt was already logged).
export async function deleteMessageLogs(env, conversationId, content, role = "user") {
  if (!conversationId || content == null) return { deleted: 0 };
  const entries = await findConversationLogIds(env, { conversationId, role, content });
  const byGateway = new Map();
  for (const { gatewayId, id } of entries) {
    if (!byGateway.has(gatewayId)) byGateway.set(gatewayId, []);
    byGateway.get(gatewayId).push(id);
  }
  let deleted = 0;
  for (const [gatewayId, ids] of byGateway) {
    deleted += await deleteLogsById(env, gatewayId, ids);
  }
  return { deleted };
}

// All gateways that can hold conversation logs: the AI page chats live in the
// "chat" gateway, chapter Q&A (workspace /run calls) in the "workspace" one.
// Generation calls carry no conversation metadata and never form conversations.
function gatewayIds(env) {
  return [...new Set(
    [env.AI_GATEWAY_CHAT, env.AI_GATEWAY_WORKSPACE, env.GATEWAY_ID].filter(Boolean)
  )];
}

// Fetch Gateway AI logs from Cloudflare API
export async function fetchGatewayLogs(env, options: any = {}) {
  const { limit = 50, page = 1, metadataFilters = [], gatewayId: requestedGateway } = options;
  const accountId = env.CLOUDFLARE_ACCOUNT_ID;
  const apiToken = env.AI_CF_API_TOKEN;
  const gatewayId = requestedGateway || env.AI_GATEWAY_CHAT || env.GATEWAY_ID || env.AI_GATEWAY_WORKSPACE;
  
  if (!accountId || !apiToken || !gatewayId) {
    return { logs: [], error: "missing_credentials", hasMore: false };
  }
  
  try {
    const perPage = Math.min(limit, 50);
    const url = new URL(`https://api.cloudflare.com/client/v4/accounts/${accountId}/ai-gateway/gateways/${gatewayId}/logs`);
    url.searchParams.append('page', page.toString());
    url.searchParams.append('per_page', perPage.toString());
    
    // Add metadata filters if provided (according to Cloudflare API docs)
    if (metadataFilters.length > 0) {
      url.searchParams.append('filters', JSON.stringify(metadataFilters));
    }
    
    const response = await fetch(url.toString(), {
      method: "GET",
      headers: {
        "Authorization": `Bearer ${apiToken}`,
        "Content-Type": "application/json"
      }
    });
    
    if (!response.ok) {
      return { logs: [], error: "history_unavailable", hasMore: false };
    }
    
    const data: any = await response.json();
    
    if (!data.success || !data.result) {
      return { logs: [], error: "Invalid response", hasMore: false };
    }
    
    // Cloudflare API returns logs in reverse chronological order (newest first)
    // Reverse them to get chronological order (oldest first)
    const chronologicalLogs = data.result.reverse();
    
    const hasMore = data.result.length >= perPage;
    
    return { logs: chronologicalLogs, error: null, hasMore };
  } catch (error) {
    return { logs: [], error: "history_unavailable", hasMore: false };
  }
}

// Parse Gateway logs to extract conversations
export async function parseConversationsFromLogs(logs, env = null) {
  const conversations = new Map();
  
  // Get list of deleted conversations to filter them out (legacy tombstones)
  const deletedConversationIds = env ? await getDeletedConversations(env) : [];
  
  for (const log of logs) {
    try {
      if (!log) {
        continue;
      }
      
      // IMPORTANT: Cloudflare API returns metadata as a STRING, not an object
      // We need to parse it as JSON
      let metadata: any = {};
      try {
        const metadataString = log?.gateway?.metadata || log?.metadata || "{}";
        if (typeof metadataString === 'string') {
          metadata = JSON.parse(metadataString);
        } else {
          metadata = metadataString;
        }
      } catch (parseError) {
        // If parsing fails, use empty object
        metadata = {};
      }
      
      const conversationId = metadata.conversationId;
      const conversationName = metadata.conversationName;
      const timestamp = metadata.timestamp || log.timestamp || log.created_at || new Date().toISOString();
      const messageRole = metadata.messageRole;
      const messageContent = metadata.messageContent;
      const previousAssistantResponse = metadata.previousAssistantResponse;
      const previousAssistantTimestamp = metadata.previousAssistantTimestamp;
      
      if (!conversationId) {
        continue;
      }
      
      // Skip deleted conversations
      if (deletedConversationIds.includes(conversationId)) {
        continue;
      }
      
      if (!conversations.has(conversationId)) {
        conversations.set(conversationId, {
          id: conversationId,
          name: conversationName || "Untitled Conversation",
          lastPromptDate: timestamp,
          messageCount: 0,
          messages: []
        });
      }
      
      const conversation = conversations.get(conversationId);
      
      conversation.messageCount++;
      
      // Extract message from metadata if available (new format)
      if (messageRole && messageContent) {
        conversation.messages.push({
          role: messageRole,
          content: messageContent,
          timestamp: timestamp
        });
      }
      
      // Extract previous assistant response from metadata if available
      // This is how we save assistant responses without making extra AI calls
      if (previousAssistantResponse && previousAssistantTimestamp) {
        conversation.messages.push({
          role: "assistant",
          content: previousAssistantResponse,
          timestamp: previousAssistantTimestamp
        });
      }
      
    } catch (error) {
      // Skip malformed logs silently
    }
  }
  
  // Convert to array and sort by last prompt date
  const sortedConversations = Array.from(conversations.values()).sort((a, b) => {
    return new Date(b.lastPromptDate).getTime() - new Date(a.lastPromptDate).getTime();
  });
  
  return sortedConversations;
}

// Get conversations list with pagination — merges logs from every configured
// gateway so chapter Q&A (workspace gateway) shows up next to AI page chats.
export async function getConversations(env, limit = 100, offset = 0) {
  const perPage = 50;
  const neededPages = Math.min(5, Math.max(1, Math.ceil((offset + limit) / perPage)));

  const allLogs = [];
  let anyHasMore = false;
  for (const gatewayId of gatewayIds(env)) {
    for (let page = 1; page <= neededPages; page++) {
      const { logs, hasMore } = await fetchGatewayLogs(env, { limit: perPage, page, gatewayId });
      allLogs.push(...logs);
      if (hasMore) anyHasMore = true;
      if (logs.length < perPage) break;
    }
  }

  const conversations = await parseConversationsFromLogs(allLogs, env);
  const sliced = conversations.slice(offset, offset + limit);

  return {
    conversations: sliced,
    error: null,
    hasMore: anyHasMore || conversations.length > offset + limit,
  };
}

// Get specific conversation with messages
export async function getConversationMessages(env, conversationId, limit = 100, offset = 0) {
  if (!conversationId) {
    return { messages: [], error: "invalid_conversation_id", hasMore: false };
  }
  
  const deletedConversationIds = await getDeletedConversations(env);
  if (deletedConversationIds.includes(conversationId)) {
    return { messages: [], error: "conversation_deleted", hasMore: false };
  }
  
  // Fetch all logs from every gateway without pagination limit
  const allLogs = [];
  const perPage = 100;
  for (const gatewayId of gatewayIds(env)) {
    let page = 1;
    let hasMore = true;
    while (hasMore) {
      const { logs: pageLogs, hasMore: pageHasMore } = await fetchGatewayLogs(env, { limit: perPage, page, gatewayId });
      allLogs.push(...pageLogs);

      if (!pageHasMore || pageLogs.length === 0) {
        break;
      }

      if (page >= 500) break; // Safety limit
      page++;
    }
  }
  
  // Filter and parse all logs
  const messages = allLogs.map(log => {
    let metadata: any = {};
    try {
      const metadataString = log?.metadata || log?.gateway?.metadata || "{}";
      if (typeof metadataString === 'string') {
        metadata = JSON.parse(metadataString);
      } else {
        metadata = metadataString;
      }
    } catch (e) {
      metadata = {};
    }
    
    // Only include logs matching the conversationId with valid role/content
    if (metadata.conversationId !== conversationId) {
      return null;
    }
    
    if (!metadata.messageRole || !metadata.messageContent) {
      return null;
    }
    
    return {
      role: metadata.messageRole,
      model: metadata.model,
      content: metadata.messageContent,
      timestamp: metadata.timestamp || log.created_at || log.timestamp
    };
  }).filter(m => m !== null);
  
  // Sort chronologically
  messages.sort((a, b) => {
    const timeA = new Date(a.timestamp).getTime() || 0;
    const timeB = new Date(b.timestamp).getTime() || 0;
    return timeA - timeB;
  });
  
  const paginatedMessages = messages.slice(offset, offset + limit);
  const hasMoreMessages = messages.length > offset + limit;
  
  return { messages: paginatedMessages, error: null, hasMore: hasMoreMessages };
}
