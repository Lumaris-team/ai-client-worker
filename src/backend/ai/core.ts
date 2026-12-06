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

type GeminiResponseBody = {
  candidates?: Array<{
    content?: { parts?: Array<{ text?: string; thought?: boolean }> };
  }>;
  error?: { message?: string; status?: string } | string;
  promptFeedback?: { blockReason?: string };
};

const GEMINI_MODEL = "gemini-3.1-flash-lite";

const GROQ_MODEL_MAP = {
  "@cf/openai/gpt-oss-120b": "openai/gpt-oss-120b",
  "@cf/openai/gpt-oss-20b": "openai/gpt-oss-20b",
  "@cf/meta/llama-3.2-3b-instruct": "openai/gpt-oss-20b",
};

const OUTPUT_INSTRUCTION = `Use the Lumaris rich-text contract for every response:
- First preserve the task's required data format. If strict JSON is requested, return valid JSON only, with the exact requested keys and types; no Markdown fences or prose outside it. Do not add Markdown or HTML inside JSON string values unless that field explicitly requests formatted text.
- For human-readable prose, use standard Markdown: # headings for visual hierarchy and size, **bold**, *italic*, ordered/unordered lists, and fenced code blocks.
- Use pipe tables (| col | col | with a |---|---| separator) for comparisons and data — never fake tables with spaces.
- Use <mark>text</mark> to highlight and <u>text</u> to underline. For color, only use <span style="color: red">text</span> with one of these names: red, orange, yellow, green, blue, purple, gray. Do not use any other HTML tags, attributes, CSS, or arbitrary font sizes.
- For formulas and calculations ALWAYS use LaTeX: inline \\(...\\) and display \\[...\\] on its own line. Never write math as plain text.
- You may wrap key content in :::type encadrés on their own lines: :::note, :::important, :::attention, :::piege, :::exemple, :::methode, :::formule, :::synthetise, :::question — use them for definitions to memorize, formulas, method steps, traps and examples.
- Prefer Unicode symbols for simple formulas (x², √, ≤); explain calculations as numbered steps and bold the final result.
- Keep formatting purposeful and accessible; never sacrifice the requested schema or correctness for styling.`;

function responseError(body, status, fallback) {
  const error = body?.error;
  const message = typeof error === "string" ? error : error?.message || body?.message;
  return message || fallback || `Provider request failed (${status})`;
}

function groqAssistantContent(body) {
  const message = body?.choices?.[0]?.message;
  const content = typeof message?.content === "string" ? message.content : message?.reasoning_content;
  return typeof content === "string" && content.trim() ? content : null;
}

function geminiAssistantContent(body) {
  const parts = body?.candidates?.[0]?.content?.parts;
  if (!Array.isArray(parts)) return null;
  const text = parts
    .filter((part) => typeof part?.text === "string" && part.thought !== true)
    .map((part) => part.text)
    .join("")
    .trim();
  return text || null;
}

// Ordered workspace providers — every failure falls through to the next one,
// and Workers AI is the final fallback when all external providers fail.
async function callGemini(env, { accountId, gatewayId, message, maxTokens, aigHeaders }) {
  const response = await fetch(
    `https://gateway.ai.cloudflare.com/v1/${accountId}/${gatewayId}/google-ai-studio/v1beta/models/${GEMINI_MODEL}:generateContent`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": env.GEMINI_API_TOKEN,
        ...aigHeaders,
      },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: OUTPUT_INSTRUCTION }] },
        contents: [{ role: "user", parts: [{ text: message }] }],
        generationConfig: { maxOutputTokens: maxTokens },
      }),
    }
  );
  const body: GeminiResponseBody | null = await response.json().catch(() => null);
  if (!response.ok) {
    const detail = typeof body?.error === "string" ? body.error : body?.error?.message;
    return { ok: false, error: detail || `Gemini request failed (${response.status})` };
  }
  const content = geminiAssistantContent(body);
  if (!content) {
    const blocked = body?.promptFeedback?.blockReason;
    return { ok: false, error: blocked ? `Gemini blocked the request (${blocked}).` : "Gemini returned an empty response." };
  }
  return { ok: true, model: GEMINI_MODEL, content, raw: body };
}

async function callGroq(env, { accountId, gatewayId, actualModel, message, maxTokens, aigHeaders }) {
  const groqModel = GROQ_MODEL_MAP[actualModel] || actualModel;
  const response = await fetch(
    `https://gateway.ai.cloudflare.com/v1/${accountId}/${gatewayId}/groq/chat/completions`,
    {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${env.GROQ_API_TOKEN}`,
        "Content-Type": "application/json",
        ...aigHeaders,
      },
      body: JSON.stringify({
        model: groqModel,
        messages: [
          { role: "system", content: OUTPUT_INSTRUCTION },
          { role: "user", content: message },
        ],
        max_tokens: maxTokens,
      }),
    }
  );
  const body: GroqResponseBody | null = await response.json().catch(() => null);
  if (!response.ok) {
    return { ok: false, error: responseError(body, response.status, `Groq request failed (${response.status})`) };
  }
  const content = groqAssistantContent(body);
  if (!content) {
    return { ok: false, error: "Groq returned an empty assistant response." };
  }
  return { ok: true, model: groqModel, content, raw: body };
}

function gatewayMetadataWithId(metadata, gatewayId) {
  if (!gatewayId) return metadata;
  return {
    gateway: {
      ...(metadata?.gateway || {}),
      id: gatewayId,
    },
  };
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
    // Provider chain: Gemini 3.1 Flash-Lite → Groq → Workers AI.
    // ANY provider failure falls through to the next one.
    const accountId = env.CLOUDFLARE_ACCOUNT_ID;
    const gatewayId = options?.gatewayId || env.AI_GATEWAY_WORKSPACE;
    const aigHeaders: Record<string, string> = {};
    if (env.AI_GATEWAY_AUTH_TOKEN) {
      aigHeaders["cf-aig-authorization"] = `Bearer ${env.AI_GATEWAY_AUTH_TOKEN}`;
    }
    const messageMetadata = runGateway?.gateway?.metadata;
    if (messageMetadata) aigHeaders["cf-aig-metadata"] = JSON.stringify(messageMetadata);

    const maxTokens = options.maxTokens || 512;
    const providers = [];
    if (env.GEMINI_API_TOKEN) {
      providers.push({
        name: "Gemini",
        call: () => callGemini(env, { accountId, gatewayId, message, maxTokens, aigHeaders }),
      });
    } else {
      console.warn("GEMINI_API_TOKEN is not configured; skipping Gemini for this workspace request.");
    }
    if (env.GROQ_API_TOKEN) {
      providers.push({
        name: "Groq",
        call: () => callGroq(env, { accountId, gatewayId, actualModel, message, maxTokens, aigHeaders }),
      });
    } else {
      console.warn("GROQ_API_TOKEN is not configured; skipping Groq for this workspace request.");
    }

    if (providers.length && (!accountId || !gatewayId)) {
      return { ok: false, error: "Workspace AI provider routing requires the AI Gateway configuration." };
    }

    for (const provider of providers) {
      let attempt;
      try {
        attempt = await provider.call();
      } catch (error) {
        attempt = { ok: false, error: error?.message || String(error) };
      }
      if (attempt.ok) {
        const result = {
          ok: true,
          provider: provider.name,
          model: attempt.model,
          response: attempt.content,
          raw: attempt.raw,
          gatewayMetadata: runGateway,
          conversationId,
          conversationName: runGateway?.gateway?.metadata?.conversationName || null,
          assistantResponse: attempt.content,
        };
        await logAssistantResponse(env, {
          gatewayMetadataFn, conversationId, gatewayMetadata: runGateway, content: attempt.content, gatewayId,
        });
        await indexConversation(env, options, {
          conversationId,
          conversationName: result.conversationName,
          userContent: message,
          assistantContent: attempt.content,
          gatewayId,
        });
        return result;
      }
      console.warn(`${provider.name} failed: ${attempt.error} — trying next provider.`);
      if (conversationId && gatewayMetadataFn) {
        try {
          await deleteMessageLogs(env, conversationId, message, "user");
        } catch (error) {
          console.error(`Failed to remove the rejected ${provider.name} Gateway log:`, error?.message || error);
        }
      }
    }
    console.warn("All external AI providers failed; falling back to Workers AI.");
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
        provider: "Workers AI",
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
