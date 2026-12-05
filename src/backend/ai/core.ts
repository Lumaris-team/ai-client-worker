// Using Cloudflare Gateway AI for storage via logs API
import { deleteMessageLogs } from "./gateway_logs.js";
import { indexConversationExchange } from "./vectorize.js";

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

const GROQ_MODEL_MAP = {
  "@cf/openai/gpt-oss-120b": "openai/gpt-oss-120b",
  "@cf/openai/gpt-oss-20b": "openai/gpt-oss-20b",
  "@cf/meta/llama-3.2-3b-instruct": "openai/gpt-oss-20b",
};

const GROQ_OUTPUT_INSTRUCTION = `Use the Lumaris rich-text contract for every response:
- First preserve the task's required data format. If strict JSON is requested, return valid JSON only, with the exact requested keys and types; no Markdown fences or prose outside it. Do not add Markdown or HTML inside JSON string values unless that field explicitly requests formatted text.
- For human-readable prose, use standard Markdown: # headings for visual hierarchy and size, **bold**, *italic*, ordered/unordered lists, and fenced code blocks.
- Use <mark>text</mark> to highlight and <u>text</u> to underline. For color, only use <span style="color: red">text</span> with one of these names: red, orange, yellow, green, blue, purple, gray. Do not use any other HTML tags, attributes, CSS, or arbitrary font sizes.
- Prefer Unicode symbols for simple formulas (x², √, ≤); use LaTeX with inline \\( ... \\) or display \\[ ... \\] delimiters for complex formulas. Explain calculations as numbered steps and bold the final result.
- Keep formatting purposeful and accessible; never sacrifice the requested schema or correctness for styling.`;

function gatewayMetadataWithId(metadata, gatewayId) {
  if (!gatewayId) return metadata;
  return {
    gateway: {
      ...(metadata?.gateway || {}),
      id: gatewayId,
    },
  };
}

function groqQuotaExhausted(response, body) {
  if (response.status === 429) return true;
  if (response.status !== 402) return false;
  const error = body?.error;
  const details = typeof error === "string"
    ? error
    : `${error?.type || ""} ${error?.code || ""} ${error?.message || ""} ${body?.message || ""}`;
  return /quota|credit|rate.?limit|billing/i.test(details);
}

function responseError(body, status) {
  const error = body?.error;
  const message = typeof error === "string" ? error : error?.message || body?.message;
  return message || `Groq request failed (${status})`;
}

function groqAssistantContent(body) {
  const message = body?.choices?.[0]?.message;
  const content = typeof message?.content === "string" ? message.content : message?.reasoning_content;
  return typeof content === "string" && content.trim() ? content : null;
}

async function logAssistantResponse(env, {
  gatewayMetadataFn, conversationId, gatewayMetadata, content, gatewayId,
}) {
  if (!env.AI || !conversationId || typeof gatewayMetadataFn !== "function") return;
  try {
    const userTimestamp = gatewayMetadata?.gateway?.metadata?.timestamp;
    const assistantTimestamp = userTimestamp
      ? new Date(new Date(userTimestamp).getTime() + 1000).toISOString()
      : new Date().toISOString();
    const conversationName = gatewayMetadata?.gateway?.metadata?.conversationName || null;
    const assistantMetadata = await gatewayMetadataFn(
      env, conversationId, conversationName, content, "assistant", null, assistantTimestamp
    );
    await env.AI.run("@cf/meta/llama-3.2-3b-instruct", {
      messages: [{ role: "assistant", content: "ACK" }],
    }, gatewayMetadataWithId(assistantMetadata, gatewayId));
  } catch (error) {
    console.error("Failed to log assistant response to AI Gateway:", error?.message || error);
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
  }).catch((error) => console.error("Vectorize indexing failed:", error?.message || error));
  if (options?.ctx?.waitUntil) options.ctx.waitUntil(indexing);
  else await indexing;
}

// Simple model caller using Cloudflare Workers AI
export async function callModel(env, model, prompt, options: any = {}, gatewayMetadataFn = null) {
  const message = typeof prompt === "string" ? prompt : JSON.stringify(prompt);
  
  // Convert model name to Cloudflare format if needed
  // If model doesn't start with @cf/, try to convert from display name to ID
  let actualModel = model;
  if (!model.startsWith("@cf/")) {
    // Model name conversion would require metadata - using as-is for now
    actualModel = model;
  }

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
      env, conversationId, conversationName, message, "user", titleModel, new Date().toISOString()
    );
    conversationId = gatewayMetadata?.gateway?.metadata?.conversationId || conversationId;
  }
  const runGateway = gatewayMetadataWithId(gatewayMetadata, options?.gatewayId);

  if (options?.useGroq && !isImageModel) {
    if (!env.GROQ_API_TOKEN) {
      console.warn("GROQ_API_TOKEN is not configured; using Workers AI for this workspace request.");
    } else {
      const accountId = env.CLOUDFLARE_ACCOUNT_ID;
      const gatewayId = options?.gatewayId || env.AI_GATEWAY_WORKSPACE;
      if (!accountId || !gatewayId) {
        return { ok: false, error: "Groq routing requires the workspace AI Gateway configuration." };
      }

      const groqModel = GROQ_MODEL_MAP[actualModel] || actualModel;
      const headers: Record<string, string> = {
        "Authorization": `Bearer ${env.GROQ_API_TOKEN}`,
        "Content-Type": "application/json",
      };
      if (env.AI_GATEWAY_AUTH_TOKEN) {
        headers["cf-aig-authorization"] = `Bearer ${env.AI_GATEWAY_AUTH_TOKEN}`;
      }
      const messageMetadata = runGateway?.gateway?.metadata;
      if (messageMetadata) headers["cf-aig-metadata"] = JSON.stringify(messageMetadata);
      const groqResponse = await fetch(
        `https://gateway.ai.cloudflare.com/v1/${accountId}/${gatewayId}/groq/chat/completions`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({
            model: groqModel,
            messages: [
              { role: "system", content: GROQ_OUTPUT_INSTRUCTION },
              { role: "user", content: message },
            ],
            max_tokens: options.maxTokens || 512,
          }),
        }
      );
      const parsedGroqBody: unknown = await groqResponse.json().catch(() => null);
      const groqBody: GroqResponseBody = parsedGroqBody && typeof parsedGroqBody === "object"
        ? parsedGroqBody as GroqResponseBody
        : {};

      if (groqResponse.ok) {
        const content = groqAssistantContent(groqBody);
        if (!content) {
          const error = "Groq returned an empty assistant response.";
          console.error(error);
          if (conversationId && gatewayMetadataFn) {
            try {
              await deleteMessageLogs(env, conversationId, message, "user");
            } catch (deleteError) {
              console.error("Failed to remove the empty Groq Gateway log:", deleteError?.message || deleteError);
            }
          }
          return { ok: false, error };
        }
        const result = {
          ok: true,
          model: groqModel,
          response: content,
          raw: groqBody,
          gatewayMetadata: runGateway,
          conversationId,
          conversationName: runGateway?.gateway?.metadata?.conversationName || null,
          assistantResponse: content,
        };
        await logAssistantResponse(env, {
          gatewayMetadataFn, conversationId, gatewayMetadata: runGateway, content, gatewayId,
        });
        await indexConversation(env, options, {
          conversationId,
          conversationName: result.conversationName,
          userContent: message,
          assistantContent: content,
          gatewayId,
        });
        return result;
      }

      if (groqQuotaExhausted(groqResponse, groqBody)) {
        console.warn(`Groq quota/rate limit reached (${groqResponse.status}); falling back to Workers AI.`);
        if (conversationId && gatewayMetadataFn) {
          try {
            await deleteMessageLogs(env, conversationId, message, "user");
          } catch (error) {
            console.error("Failed to remove the rejected Groq Gateway log:", error?.message || error);
          }
        }
      } else {
        const upstreamError = responseError(groqBody, groqResponse.status);
        const error = groqResponse.status === 401
          ? `Authentication rejected by Groq or AI Gateway. Check GROQ_API_TOKEN and, for an authenticated gateway, AI_GATEWAY_AUTH_TOKEN. Details: ${upstreamError}`
          : upstreamError;
        console.error(`Groq request failed (${groqResponse.status}):`, error);
        if (conversationId && gatewayMetadataFn) {
          try {
            await deleteMessageLogs(env, conversationId, message, "user");
          } catch (deleteError) {
            console.error("Failed to remove the failed Groq Gateway log:", deleteError?.message || deleteError);
          }
        }
        return { ok: false, error };
      }
    }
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
          prompt: message,
        }, runGateway);
      } else {
        // Text generation format
        aiModel = env.AI.run(actualModel, {
          messages: [{ role: "user", content: message }],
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
            console.error("Error converting image to base64:", error);
            content = JSON.stringify({ error: "Failed to convert image" });
          }
        } else if (response?.image || response?.data?.[0]?.url) {
          // Fallback to URL if available
          content = response?.image || response?.data?.[0]?.url;
        } else {
          content = JSON.stringify(response);
        }
      } else {
        // OpenAI-style format (REST API)
        if (response?.choices?.[0]?.message?.content) {
          content = response.choices[0].message.content;
          // If content is empty but reasoning_content exists, use reasoning_content
          if (!content && response.choices[0].message.reasoning_content) {
            content = response.choices[0].message.reasoning_content;
          }
        } else if (response?.choices?.[0]?.message?.reasoning_content) {
          // Fallback to reasoning_content if content is empty
          content = response.choices[0].message.reasoning_content;
        } else if (typeof response === 'string') {
          content = response;
        } else if (response?.response) {
          content = response.response;
        } else if (response?.result) {
          content = response.result;
        } else if (response?.generated_text) {
          content = response.generated_text;
        } else {
          // Last resort: return empty string instead of JSON
          content = "";
        }
      }
      
      // Save assistant response to Gateway logs using a lightweight model call
      await logAssistantResponse(env, {
        gatewayMetadataFn, conversationId, gatewayMetadata: runGateway, content, gatewayId: options?.gatewayId,
      });
      
      // Build result object
      const result = {
        ok: true,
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
      console.error("Cloudflare AI error:", error);
      
      // Remove the user prompt log when the model call fails — the gateway
      // already recorded it, so delete the actual entry instead of tombstoning.
      if (conversationId && gatewayMetadataFn && typeof gatewayMetadataFn === 'function') {
        try {
          await deleteMessageLogs(env, conversationId, message, "user");
        } catch (deleteError) {
          console.error("Failed to delete failed-message log:", deleteError);
        }
      }
      
      const errorResult = { ok: false, error: error.message || "Failed to call AI model" };
      return errorResult;
    }
  }

  // Fallback: mocked response
  const fallbackResult = { ok: true, model: actualModel, response: `Mock response for model=${actualModel} prompt=${message}` };
  return fallbackResult;
}
