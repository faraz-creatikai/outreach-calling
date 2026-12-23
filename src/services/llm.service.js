import ApiError from '../utils/ApiError.js';
import { rates } from '../config/pricing.js';

const SARVAM_BASE_URL = 'https://api.sarvam.ai/v2/chat/completions';
const GEMINI_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta/models';

// Remove any <think>...</think> reasoning a model may leak into spoken text
const stripThink = (t = '') =>
  t.replace(/<think>[\s\S]*?<\/think>/g, '').replace(/<think>[\s\S]*$/, '').trim();

// Cost + raw token counts for one Sarvam request. Cached input tokens are billed at a lower rate.
const sarvamUsage = (inputTokens, outputTokens, cachedTokens, usageEstimated) => {
  const cached = Math.min(cachedTokens || 0, inputTokens);
  return {
    inputTokens,
    outputTokens,
    cachedTokens: cached,
    usageEstimated,
    tokensUsed: inputTokens + outputTokens,
    costInr:
      ((inputTokens - cached) * rates.llmInputInrPerM() +
        cached * rates.llmCachedInrPerM() +
        outputTokens * rates.llmOutputInrPerM()) /
      1_000_000,
  };
};

export const generateSarvamReply = async ({
  apiKey = process.env.SARVAM_API_KEY,
  messages,
  model = 'sarvam-105b-conversations',
  temperature = 0.5,
  maxTokens = 90,
}) => {
  if (!apiKey) {
    throw new ApiError(500, 'Sarvam API key is not configured');
  }

  const response = await fetch(SARVAM_BASE_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model,
      messages,
      temperature,
      max_tokens: maxTokens,
    }),
  });

  if (!response.ok) {
    const errText = await response.text();
    console.error('[Sarvam LLM Error]:', response.status, errText);
    throw new ApiError(502, 'Failed to generate AI response');
  }

  const data = await response.json();
  const replyText = stripThink(data.choices?.[0]?.message?.content || '');
  const usage = data.usage || { prompt_tokens: 0, completion_tokens: 0 };

  return {
    text: replyText,
    ...sarvamUsage(
      usage.prompt_tokens || 0,
      usage.completion_tokens || 0,
      usage.prompt_tokens_details?.cached_tokens,
      !data.usage
    ),
  };
};


// ============================================================================
// STREAMING (voice calls): emits text deltas as the model generates them so TTS
// can start on the first sentence instead of waiting for the whole reply.
// Falls back to a normal request if the stream is unavailable.
// ============================================================================
// Ask Sarvam for exact token counts on streamed replies. Switched off until restart if Sarvam rejects the setting.
let askForUsage = true;

export const generateSarvamReplyStream = async ({
  apiKey = process.env.SARVAM_API_KEY,
  messages,
  model = 'sarvam-105b-conversations',
  temperature = 0.5,
  maxTokens = 90,
  onDelta = () => {},
  shouldAbort = () => false,
}) => {
  if (!apiKey) {
    throw new ApiError(500, 'Sarvam API key is not configured');
  }

  const controller = new AbortController();
  const request = (withUsage) =>
    fetch(SARVAM_BASE_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        messages,
        temperature,
        max_tokens: maxTokens,
        stream: true,
        ...(withUsage && { stream_options: { include_usage: true } }),
      }),
      signal: controller.signal,
    });

  let response;
  try {
    const withUsage = askForUsage;
    response = await request(withUsage);
    // Rejected request: retry at once exactly as before (still streaming, counts estimated)
    if (withUsage && (response.status === 400 || response.status === 422)) {
      console.error('[Sarvam Usage Fallback]:', response.status, await response.text().catch(() => ''));
      response = await request(false);
      if (response.ok) askForUsage = false;
    }
  } catch (err) {
    console.error('[Sarvam Stream Connect Error]:', err.message);
  }

  if (!response?.ok || !response.body) {
    if (response) console.error('[Sarvam Stream Error]:', response.status, await response.text().catch(() => ''));
    // Fallback: normal request, deliver as a single delta
    const full = await generateSarvamReply({ messages, model, temperature, maxTokens, apiKey });
    if (full.text) onDelta(full.text);
    return { ...full, finishReason: 'stop' };
  }

  const decoder = new TextDecoder();
  let buffer = '';
  let raw = '';
  let emitted = 0;
  let finishReason = null;
  let usage = null;

  const emitVisible = () => {
    const visible = stripThink(raw);
    // never emit a half-open <think> block
    if (visible.length > emitted) {
      onDelta(visible.slice(emitted));
      emitted = visible.length;
    }
  };

  try {
    for await (const chunk of response.body) {
      if (shouldAbort()) {
        controller.abort();
        break;
      }
      buffer += decoder.decode(chunk, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop();

      for (const line of lines) {
        const l = line.trim();
        if (!l.startsWith('data:')) continue;
        const payload = l.slice(5).trim();
        if (!payload || payload === '[DONE]') continue;
        try {
          const json = JSON.parse(payload);
          const choice = json.choices?.[0];
          const delta = choice?.delta?.content;
          if (delta) {
            raw += delta;
            emitVisible();
          }
          if (choice?.finish_reason) finishReason = choice.finish_reason;
          if (json.usage) usage = json.usage;
        } catch {
          /* ignore partial JSON */
        }
      }
    }
  } catch (err) {
    if (err.name !== 'AbortError') console.error('[Sarvam Stream Read Error]:', err.message);
  }

  const text = stripThink(raw);
  const promptTokens = usage?.prompt_tokens ?? Math.round(JSON.stringify(messages).length / 3);
  const completionTokens = usage?.completion_tokens ?? Math.round(text.length / 3);
  return {
    text,
    finishReason,
    ...sarvamUsage(promptTokens, completionTokens, usage?.prompt_tokens_details?.cached_tokens, !usage),
  };
};

export const generateGeminiReply = async ({
  messages,
  model = 'gemini-2.5-flash-lite',
  temperature = 0.6,
  maxTokens = 120,
}) => {
  if (!process.env.GEMINI_API_KEY) {
    throw new ApiError(500, 'Gemini API key is not configured');
  }

  // Extract system prompt and map OpenAI-style roles ('assistant' -> 'model')
  const systemMsg = messages.find((m) => m.role === 'system');
  const contents = messages
    .filter((m) => m.role !== 'system')
    .map((m) => ({
      role: m.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: m.content }],
    }));

  const body = {
    contents,
    generationConfig: {
      temperature,
      maxOutputTokens: maxTokens,
    },
  };

  if (systemMsg?.content) {
    body.systemInstruction = {
      parts: [{ text: systemMsg.content }],
    };
  }

  const response = await fetch(
    `${GEMINI_BASE_URL}/${model}:generateContent?key=${process.env.GEMINI_API_KEY}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }
  );

  if (!response.ok) {
    const errText = await response.text();
    console.error('[Gemini LLM Error]:', response.status, errText);
    throw new ApiError(502, 'Failed to generate AI response');
  }

  const data = await response.json();
  const replyText =
    data.candidates?.[0]?.content?.parts?.[0]?.text?.trim() || '';
  const usage = data.usageMetadata || {
    promptTokenCount: 0,
    candidatesTokenCount: 0,
  };

  // Approximate INR cost (Gemini Flash-Lite ~$0.10/1M in, ~$0.40/1M out @ ~₹85/$)
  const costInr =
    (usage.promptTokenCount / 1_000_000) * 8.5 +
    (usage.candidatesTokenCount / 1_000_000) * 34;

  return {
    text: replyText,
    tokensUsed:
      (usage.promptTokenCount || 0) + (usage.candidatesTokenCount || 0),
    costInr,
  };
};

// Active alias so call.socket.js only imports `generateReply`
export const generateReply = generateSarvamReply;
export const generateReplyStream = generateSarvamReplyStream;