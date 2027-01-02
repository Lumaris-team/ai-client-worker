# AI conversation data locations

## D1

Current chat prompts and assistant replies are not written to D1. The `storage` D1 binding still contains the legacy `artificial-intelligence` table, whose old rows can hold conversation IDs and `deleted` status only; it is read to hide conversations deleted by the older implementation. Other D1 tables store file metadata, settings, provider configuration, usage and workspace preferences, not chat message text.

## Cloudflare AI Gateway

The AI worker writes the user prompt and assistant reply into AI Gateway log metadata so the app can list and reopen conversations. Each message's content is capped by the worker at 11,000 JSON-encoded bytes (longer text is truncated). Conversation ID, title, account subject, role and timestamp are also included. The precise Gateway retention period is controlled outside this repository and was not verified here.

## Vectorize

The worker also sends up to 4,000 characters from each non-empty message to Workers AI to create a numerical embedding, then stores that embedding in Vectorize with conversation ID, title, account subject, role, gateway and timestamp metadata. The embedding is not raw text, but it is derived from the text and should be treated as sensitive data.

The current delete path hard-deletes matching AI Gateway logs and deletes that conversation's Vectorize embeddings. Legacy D1 tombstones may remain. No production service was deployed or queried as part of this source audit.
