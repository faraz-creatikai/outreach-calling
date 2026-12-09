import ApiError from '../utils/ApiError.js';

const ACTIVE_TTS_PROVIDER = (process.env.TTS_PROVIDER || 'bakbak').toLowerCase();

// ============================================================================
// PROVIDER 1: BAKBAK (hub.getraya.app)
// ============================================================================
const BAKBAK_BASE_URL = process.env.BAKBAK_BASE_URL || 'https://hub.getraya.app/v1';
let bakbakVoicesCache = null;
let bakbakCacheTime = 0;
const CACHE_TTL_MS = 10 * 60 * 1000;

const bakbakAdapter = {
  async fetchVoices() {
    if (!process.env.BAKBAK_API_KEY) {
      throw new ApiError(500, 'Bakbak API key is not configured');
    }

    if (bakbakVoicesCache && Date.now() - bakbakCacheTime < CACHE_TTL_MS) {
      return bakbakVoicesCache;
    }

    const response = await fetch(`${BAKBAK_BASE_URL}/voices`, {
      headers: { 'X-API-Key': process.env.BAKBAK_API_KEY },
    });

    if (!response.ok) {
      const errText = await response.text();
      console.error('[Bakbak Voices Error]:', response.status, errText);
      throw new ApiError(502, 'Failed to fetch Bakbak voices');
    }

    const data = await response.json();
    const list = (data.voices || []).map((v) => ({
      ...v, // keep any extra fields Bakbak sends (e.g. sample/preview URL) for free previews in the UI
      id: v.id,
      name: v.name,
      language: v.language,
      model: v.model,
    }));

    bakbakVoicesCache = list;
    bakbakCacheTime = Date.now();
    return list;
  },

  pickDefaultVoice(voices) {
    return (
      voices.find((v) => v.id === 'd14c3aa6-4f90-4c11-be8f-2633a8c183b4') ||
      voices.find((v) => v.model === 'm1' && v.language === 'hi') ||
      voices[0]
    );
  },

  async synthesize({ text, voiceId, language, languageHint, model, speed = Number(process.env.BAKBAK_SPEED) || 1.05 }) {
    if (!process.env.BAKBAK_API_KEY) {
      throw new ApiError(500, 'Bakbak API key is not configured');
    }

    const voices = await this.fetchVoices();
    const selectedVoice =
      (voiceId && voices.find((v) => v.id === voiceId)) || this.pickDefaultVoice(voices);

    if (!selectedVoice) {
      throw new ApiError(502, 'No voices available on Bakbak account');
    }

    // A Bakbak voice only speaks its own language. When the agent switches language mid-call (languageHint),
    // use the same-named voice in that language if the account has one (e.g. Simran hi <-> Simran en).
    let voice = selectedVoice;
    if (languageHint && process.env.TTS_FOLLOW_LANGUAGE !== 'false') {
      const want = (l) => {
        const x = String(l || '').toLowerCase();
        return languageHint === 'en' ? x.startsWith('en') : x === languageHint;
      };
      if (!want(selectedVoice.language)) {
        const base = (n) => String(n || '').toLowerCase().replace(/\s*m1$/, '').trim();
        const sibling = voices.find((v) => base(v.name) === base(selectedVoice.name) && want(v.language));
        if (sibling) voice = sibling;
      }
    }

    const resolvedModel = voice === selectedVoice && model ? model : voice.model;
    const resolvedLanguage = voice.language || language || 'hi';

    const payload = {
      text,
      voice_id: voice.id,
      model: resolvedModel,
      language: resolvedLanguage,
      output_format: {
        container: 'wav',
        encoding: 'pcm_s16le',
        sample_rate: 24000,
      },
      speed,
    };

    const response = await fetch(`${BAKBAK_BASE_URL}/text-to-speech`, {
      method: 'POST',
      headers: {
        'X-API-Key': process.env.BAKBAK_API_KEY,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    });

    if (!response.ok) {
      const errText = await response.text();
      console.error('[Bakbak TTS Error]:', response.status, errText, 'Payload:', JSON.stringify(payload));
      throw new ApiError(502, 'Failed to synthesize voice audio via Bakbak');
    }

    const contentType = (response.headers.get('content-type') || 'audio/wav').split(';')[0].trim();
    let audioBase64;
    let mimeType = 'audio/wav';

    if (contentType.includes('application/json')) {
      const data = await response.json();
      audioBase64 =
        data.audio_base64 ||
        data.audioBase64 ||
        data.audio ||
        data.data?.audio_base64 ||
        data.data?.audio ||
        (typeof data.data === 'string' ? data.data : null);

      if (!audioBase64 && (data.audio_url || data.url)) {
        const audioRes = await fetch(data.audio_url || data.url);
        const buf = await audioRes.arrayBuffer();
        audioBase64 = Buffer.from(buf).toString('base64');
      }

      if (!audioBase64) {
        console.error('[Bakbak Unexpected JSON]:', JSON.stringify(data));
        throw new ApiError(502, 'Bakbak response did not contain audio data');
      }
    } else {
      const arrayBuffer = await response.arrayBuffer();
      audioBase64 = Buffer.from(arrayBuffer).toString('base64');
      mimeType = contentType;
    }

    const charsUsed = text.length;
    const costInr = (charsUsed / 1000) * (resolvedModel === 'm1' ? 0.39 : 0.25);

    return { audioBase64, mimeType, charsUsed, costInr };
  },
};

// ============================================================================
// REGISTRY — Add new providers here (e.g., sarvam, elevenlabs, cartesia)
// ============================================================================
const TTS_PROVIDERS = {
  bakbak: bakbakAdapter,
};

const getProvider = () => {
  const provider = TTS_PROVIDERS[ACTIVE_TTS_PROVIDER];
  if (!provider) {
    throw new ApiError(500, `Unsupported TTS_PROVIDER: ${ACTIVE_TTS_PROVIDER}`);
  }
  return provider;
};

// ============================================================================
// PUBLIC INTERFACE (Used by agent.controller.js, call.socket.js, etc.)
// ============================================================================
export const listVoices = async () => {
  return getProvider().fetchVoices();
};

export const resolveValidVoiceId = async (requestedId) => {
  const provider = getProvider();
  const voices = await provider.fetchVoices();
  if (requestedId && voices.some((v) => v.id === requestedId)) {
    return requestedId;
  }
  const fallback = provider.pickDefaultVoice(voices);
  if (!fallback) {
    throw new ApiError(502, 'No valid voices available from active TTS provider');
  }
  return fallback.id;
};

export const synthesizeSpeech = async (params) => {
  return getProvider().synthesize(params);
};