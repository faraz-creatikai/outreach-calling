import ApiError from '../utils/ApiError.js';

const ACTIVE_STT_PROVIDER = (process.env.STT_PROVIDER || 'groq').toLowerCase();

// ============================================================================
// PROVIDER 1: GROQ WHISPER
// ============================================================================
const GROQ_STT_URL = 'https://api.groq.com/openai/v1/audio/transcriptions';

const groqSttAdapter = {
  async transcribe({ audioBuffer, filename = 'speech.wav', mimeType = 'audio/wav', language = 'hi' }) {
    if (!process.env.GROQ_API_KEY) {
      throw new ApiError(500, 'Groq API key is not configured');
    }

    const formData = new FormData();
    const blob = new Blob([audioBuffer], { type: mimeType });
    formData.append('file', blob, filename);
    formData.append('model', 'whisper-large-v3-turbo');
    formData.append('response_format', 'json');
    if (language) formData.append('language', language);

    const response = await fetch(GROQ_STT_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${process.env.GROQ_API_KEY}`,
      },
      body: formData,
    });

    if (!response.ok) {
      const errText = await response.text();
      console.error('[Groq STT Error]:', response.status, errText);
      throw new ApiError(502, 'Failed to transcribe speech');
    }

    const data = await response.json();
    return {
      text: data.text?.trim() || '',
    };
  },
};

// ============================================================================
// REGISTRY — Add new STT providers here (e.g., sarvam, deepgram, openai)
// ============================================================================
const STT_PROVIDERS = {
  groq: groqSttAdapter,
};

const getProvider = () => {
  const provider = STT_PROVIDERS[ACTIVE_STT_PROVIDER];
  if (!provider) {
    throw new ApiError(500, `Unsupported STT_PROVIDER: ${ACTIVE_STT_PROVIDER}`);
  }
  return provider;
};

// ============================================================================
// PUBLIC INTERFACE (Used by call.socket.js)
// ============================================================================
export const transcribeAudioBuffer = async (params) => {
  return getProvider().transcribe(params);
};