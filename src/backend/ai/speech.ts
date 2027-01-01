// Luma's single voice, shared by the website and the native apps.
//
// The text is sent straight to Google with the account's own Gemini key and is
// never routed through the AI Gateway: spoken text must not appear in the
// conversation logs. Nothing is stored here, neither text nor audio.
import { getProviderToken } from "./provider_config.js";
import { recordRates } from "./quotas.js";
import { logWarn, errMsg } from "../../log.js";

const SPEECH_MODELS = ["gemini-3.8-flash-tts", "gemini-3.8-flash-lite-tts"];
export const LUMA_VOICE = "Sulafat";
const LUMA_STYLE = "Voix de femme française, chaleureuse et naturelle, comme une amie qui répond à l’oral. Débit vivant, respirations légères, aucune diction robotique.";
const MAX_TEXT = 2000;
const MAX_AUDIO_BASE64 = 16_000_000;
const TIMEOUT_MS = 25_000;

function speechBody(text: string, compatible: boolean) {
  return compatible
    // Plain request shape, accepted by every Gemini speech model.
    ? {
      contents: [{ role: "user", parts: [{ text }] }],
      generationConfig: {
        responseModalities: ["AUDIO"],
        speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: LUMA_VOICE } } },
      },
    }
    : {
      contents: [{ role: "user", parts: [{ text, speechMetadata: { style: LUMA_STYLE } }] }],
      generationConfig: {
        responseModalities: ["AUDIO"],
        speechConfig: { voiceConfig: { voice: LUMA_VOICE } },
      },
    };
}

function base64Size(value: string) {
  const padding = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
  return Math.floor(value.length * 3 / 4) - padding;
}

// WAV header for 16-bit mono PCM. A 2-byte JUNK chunk brings it to 54 bytes, a
// multiple of 3: its base64 form can then be prepended to the audio without
// decoding several megabytes inside the worker.
export function wavHeader(dataBytes: number, sampleRate: number) {
  const header = new DataView(new ArrayBuffer(54));
  const ascii = (offset: number, value: string) => {
    for (let i = 0; i < value.length; i++) header.setUint8(offset + i, value.charCodeAt(i));
  };
  ascii(0, "RIFF");
  header.setUint32(4, 46 + dataBytes, true);
  ascii(8, "WAVEfmt ");
  header.setUint32(16, 16, true);
  header.setUint16(20, 1, true);
  header.setUint16(22, 1, true);
  header.setUint32(24, sampleRate, true);
  header.setUint32(28, sampleRate * 2, true);
  header.setUint16(32, 2, true);
  header.setUint16(34, 16, true);
  ascii(36, "JUNK");
  header.setUint32(40, 2, true);
  ascii(46, "data");
  header.setUint32(50, dataBytes, true);
  return btoa(String.fromCharCode(...new Uint8Array(header.buffer)));
}

// Returns { audio, mime } ready for an <audio> element or a native player.
export function playableAudio(body: any) {
  const parts = (body?.candidates?.[0]?.content?.parts || [])
    .map((part: any) => part?.inlineData || part?.inline_data)
    .filter((data: any) => typeof data?.data === "string" && data.data);
  if (!parts.length) return null;
  const mime = String(parts[0].mimeType || parts[0].mime_type || "audio/wav").toLowerCase();
  const raw = !mime || /l16|pcm/.test(mime);
  if (!raw) {
    const first = parts[0].data;
    return first.length <= MAX_AUDIO_BASE64 ? { audio: first, mime: mime.split(";")[0].trim() } : null;
  }
  // Chunks can be joined only when no padding sits in the middle.
  const joinable = parts.slice(0, -1).every((data: any) => !data.data.endsWith("="));
  const audio = joinable
    ? parts.map((data: any) => data.data).join("")
    : btoa(parts.map((data: any) => atob(data.data)).join(""));
  if (audio.length > MAX_AUDIO_BASE64) return null;
  const rate = Number(/rate=(\d{4,6})/.exec(mime)?.[1]) || 24000;
  return { audio: wavHeader(base64Size(audio), rate) + audio, mime: "audio/wav" };
}

export async function synthesizeLumaSpeech(env: any, body: any) {
  const text = typeof body?.text === "string" ? body.text.trim() : "";
  if (!text || text.length > MAX_TEXT) return { ok: false, error: "invalid_speech" };
  const token = await getProviderToken(env, "gemini");
  if (!token) return { ok: false, error: "speech_not_configured" };
  for (const model of SPEECH_MODELS) {
    for (const compatible of [false, true]) {
      let status = 0;
      try {
        const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-goog-api-key": token },
          body: JSON.stringify(speechBody(text, compatible)),
          redirect: "manual",
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        status = response.status;
        const data: any = await response.json().catch(() => null);
        await recordRates(env, "gemini", model, response, data, true);
        if (response.ok) {
          const audio = playableAudio(data);
          if (audio) return { ok: true, ...audio, voice: LUMA_VOICE, model };
        }
      } catch (error) {
        logWarn("ai.speech.failed", { model, error: errMsg(error) });
        break;
      }
      logWarn("ai.speech.rejected", { model, status, compatible });
      // Only a refused request shape is worth a second attempt on this model.
      if (status !== 400) break;
    }
  }
  return { ok: false, error: "speech_unavailable" };
}
