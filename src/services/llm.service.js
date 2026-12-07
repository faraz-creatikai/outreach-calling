import ApiError from '../utils/ApiError.js';

const SARVAM_BASE_URL = 'https://api.sarvam.ai/v2/chat/completions';
const GEMINI_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta/models';

export const generateSarvamReply = async ({
  messages,
  model = 'sarvam-105b-conversations',
  temperature = 0.6,
  maxTokens = 120,
}) => {
  if (!process.env.SARVAM_API_KEY) {
    throw new ApiError(500, 'Sarvam API key is not configured');
  }

  const response = await fetch(SARVAM_BASE_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${process.env.SARVAM_API_KEY}`,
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
  const replyText = data.choices?.[0]?.message?.content?.trim() || '';
  const usage = data.usage || { prompt_tokens: 0, completion_tokens: 0 };

  const costInr =
    (usage.prompt_tokens / 1_000_000) * 10 +
    (usage.completion_tokens / 1_000_000) * 25;

  return {
    text: replyText,
    tokensUsed: (usage.prompt_tokens || 0) + (usage.completion_tokens || 0),
    costInr,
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