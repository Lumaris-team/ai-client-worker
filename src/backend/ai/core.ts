// Using Cloudflare Gateway AI for storage via logs API
import { deleteMessageLogs } from "./gateway_logs.js";
import { indexConversationExchange } from "./vectorize.js";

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
  
  // Use Cloudflare Workers AI binding
  if (env.AI) {
    // Declare conversationId outside try block so it's available in catch
    let conversationId = options?.conversationId || null;
    let gatewayMetadata = null;
    
    try {
      // Get gateway metadata for user message
      if (gatewayMetadataFn && typeof gatewayMetadataFn === 'function') {
        const conversationName = options?.conversationName || null;
        const titleModel = options?.titleGenerationModel || null;
        const userTimestamp = new Date().toISOString();
        gatewayMetadata = await gatewayMetadataFn(env, conversationId, conversationName, message, "user", titleModel, userTimestamp);
        conversationId = gatewayMetadata?.gateway?.metadata?.conversationId || conversationId;
      }

      // Check if this is an image generation model (text-to-image)
      // Image models require 'prompt' parameter instead of 'messages' format
      const modelId = (actualModel || "").toLowerCase();
      const isImageModel = modelId.includes("stable-diffusion") || 
                          modelId.includes("flux") || 
                          modelId.includes("text-to-image") ||
                          modelId.includes("image") ||
                          options.isImageModel === true;
      
      // Explicit gateway override (internal /run calls, e.g. workspace features).
      // When conversation metadata exists, keep it and only swap the gateway id —
      // chapter Q&A stays conversational but logs to the workspace gateway.
      const runGateway = options?.gatewayId
        ? gatewayMetadata
          ? { gateway: { ...gatewayMetadata.gateway, id: options.gatewayId } }
          : { gateway: { id: options.gatewayId } }
        : gatewayMetadata;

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
      if (conversationId && gatewayMetadataFn && typeof gatewayMetadataFn === 'function') {
        try {
          const userTimestamp = gatewayMetadata?.gateway?.metadata?.timestamp;
          const assistantTimestamp = userTimestamp ? new Date(new Date(userTimestamp).getTime() + 1000).toISOString() : new Date().toISOString();
          const conversationName = gatewayMetadata?.gateway?.metadata?.conversationName || null;
          const assistantMetadata = await gatewayMetadataFn(env, conversationId, conversationName, content, "assistant", null, assistantTimestamp);
          await env.AI.run("@cf/meta/llama-3.2-3b-instruct", {
            messages: [{ role: "assistant", content: "ACK" }]
          }, assistantMetadata);
        } catch (error) {
          // Silent fail
        }
      }
      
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
      if (conversationId && env.VECTORIZE) {
        const indexing = indexConversationExchange(env, {
          conversationId,
          conversationName: result.conversationName,
          userContent: message,
          assistantContent: content,
          timestamp: new Date().toISOString(),
          gatewayId: runGateway?.gateway?.id,
        }).catch((e) => console.error("Vectorize indexing failed:", e?.message || e));
        if (options?.ctx?.waitUntil) options.ctx.waitUntil(indexing);
        else await indexing;
      }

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
