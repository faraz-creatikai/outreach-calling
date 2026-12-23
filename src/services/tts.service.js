import ApiError from '../utils/ApiError.js';
import { rates } from '../config/pricing.js';

// ============================================================================
// SPEAKABLE-TEXT GUARD
// Everything that reaches the voice engine goes through this. LLMs leak things a human would never say aloud:
// lone ".", "...", markdown, emoji, [TOKENS], "20,000." (digit + full stop is read as "dot"/decimal point).
// Returns '' when nothing speakable is left, so the caller can skip the TTS call entirely.
// ============================================================================
export const toSpeakable = (input = '') => {
  let t = String(input ?? '');
  t = t
    .replace(/<think>[\s\S]*?<\/think>/gi, ' ')
    .replace(/<think>[\s\S]*$/i, ' ')
    .replace(/\[[^\]\n]{0,40}\]/g, ' ') // leftover [END_CALL]-style tokens / stage directions
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/[*_`#~>|]+/g, ' ') // markdown
    .replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}\u{200D}]/gu, ' ') // emoji
    .replace(/[\u200B\u200C\u2060\uFEFF]/g, '')
    .replace(/\u2026|\.{2,}/g, ' ') // "..." / "…" -> space instead of injecting stray commas
    .replace(/\s+[-\u2013\u2014]+\s+|[\u2013\u2014]/g, ' ') // dashes -> clean pause
    .replace(/(?<=\d),(?=\d)/g, '') // 20,000 / 2,00,000 -> 20000 / 200000
    .replace(/\bRs\.\s*/gi, 'Rupees ')
    .replace(/\b(Mr|Mrs|Ms|Dr|Pvt|Ltd|Sq|Ft|Sec|No|St|approx|etc|vs)\./gi, '$1');

  const hasDevanagari = /[\u0900-\u097F]/.test(t);
  if (hasDevanagari) {
    // Hindi TTS can pronounce ASCII "." as "dot"; replace sentence-ending "." with Devanagari danda
    t = t.replace(/\.(?=\s|$)/g, '।');
  } else {
    // a number followed by a full stop ("... 20000.") gets read as "20000 dot"
    t = t.replace(/(\d)\.(?=\s|$)/g, '$1');
  }

  t = t
    .replace(/\s+([,.;:!?।])/g, '$1') // "है ." -> "है."
    .replace(/([!?।,;:.])\1+/g, '$1') // "!!" "??" ",," ".."
    .replace(/[,;:]+\s*([.!?।])/g, '$1') // ",." -> "."
    .replace(/([.!?।])\s*[,;:]+/g, '$1') // ".," / "।," -> "." / "।"
    .replace(/(?:^|\s)[.,;:!?।\-]+(?=\s|$)/g, ' ') // punctuation-only fragments
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[\s.,;:!?।\-]+/, '')
    .replace(/[\s,;:\-]+$/, ''); // strip dangling trailing commas/colons/dashes

  return /[\p{L}\p{N}]/u.test(t) ? t : '';
};
// 24 kHz mono 16-bit WAV of silence (used only if there is truly nothing to say, so callers never get null audio)
const silentWavBase64 = (ms = 120) => {
  const samples = Math.round((24000 * ms) / 1000);
  const data = Buffer.alloc(samples * 2);
  const h = Buffer.alloc(44);
  h.write('RIFF', 0);
  h.writeUInt32LE(36 + data.length, 4);
  h.write('WAVEfmt ', 8);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(1, 22);
  h.writeUInt32LE(24000, 24);
  h.writeUInt32LE(48000, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write('data', 36);
  h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]).toString('base64');
};

const ACTIVE_TTS_PROVIDER = (process.env.TTS_PROVIDER || 'bakbak').toLowerCase();

// ============================================================================
// PROVIDER 1: BAKBAK (hub.getraya.app)
// ============================================================================
const BAKBAK_BASE_URL = process.env.BAKBAK_BASE_URL || 'https://hub.getraya.app/v1';
const voicesCache = new Map(); // one voice list per API key
const CACHE_TTL_MS = 10 * 60 * 1000;

const bakbakAdapter = {
  async fetchVoices(apiKey = process.env.BAKBAK_API_KEY) {
    if (!apiKey) {
      throw new ApiError(500, 'Bakbak API key is not configured');
    }

    const cached = voicesCache.get(apiKey);
    if (cached && Date.now() - cached.at < CACHE_TTL_MS) {
      return cached.list;
    }

    const response = await fetch(`${BAKBAK_BASE_URL}/voices`, {
      headers: { 'X-API-Key': apiKey },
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

    voicesCache.set(apiKey, { list, at: Date.now() });
    return list;
  },

  pickDefaultVoice(voices) {
    return (
      voices.find((v) => v.id === 'd14c3aa6-4f90-4c11-be8f-2633a8c183b4') ||
      voices.find((v) => v.model === 'm1' && v.language === 'hi') ||
      voices[0]
    );
  },

  async synthesize({ text, voiceId, language, languageHint, model, apiKey = process.env.BAKBAK_API_KEY, speed = Number(process.env.BAKBAK_SPEED) || 1.05 }) {
    if (!apiKey) {
      throw new ApiError(500, 'Bakbak API key is not configured');
    }

    const voices = await this.fetchVoices(apiKey);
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
        'X-API-Key': apiKey,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
      // a hung request must not hold one of the limited slots for minutes
      signal: AbortSignal.timeout(15000),
    });

    if (!response.ok) {
      const errText = await response.text();
      console.error('[Bakbak TTS Error]:', response.status, errText, 'Payload:', JSON.stringify(payload));
      const error = new ApiError(502, 'Failed to synthesize voice audio via Bakbak');
      error.upstreamStatus = response.status;
      throw error;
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
        const audioRes = await fetch(data.audio_url || data.url, { signal: AbortSignal.timeout(15000) });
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
    const costInr = (charsUsed / 1000) * rates.ttsInrPer1k(resolvedModel);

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
export const listVoices = async (apiKey) => {
  return getProvider().fetchVoices(apiKey);
};

export const resolveValidVoiceId = async (requestedId, apiKey) => {
  const provider = getProvider();
  const voices = await provider.fetchVoices(apiKey);
  if (requestedId && voices.some((v) => v.id === requestedId)) {
    return requestedId;
  }
  const fallback = provider.pickDefaultVoice(voices);
  if (!fallback) {
    throw new ApiError(502, 'No valid voices available from active TTS provider');
  }
  return fallback.id;
};

// The voice provider limits how many requests can run at once (Bakbak: 10 for the whole account).
// Extra sentences wait for a free slot, and a 429 is retried instead of dropping the sentence.
const MAX_CONCURRENT = Math.max(1, Number(process.env.TTS_MAX_CONCURRENT) || 8);
const MAX_RETRIES = 4;
let active = 0;
const waiting = [];

const acquire = () => {
  if (active < MAX_CONCURRENT) {
    active += 1;
    return Promise.resolve();
  }
  return new Promise((resolve) => waiting.push(resolve));
};
const release = () => {
  const next = waiting.shift();
  if (next) next(); // hand the slot straight to the next request
  else active -= 1;
};

const synthesizeWithLimit = async (params) => {
  for (let attempt = 0; ; attempt += 1) {
    await acquire();
    try {
      return await getProvider().synthesize(params);
    } catch (err) {
      if (err.upstreamStatus !== 429 || attempt >= MAX_RETRIES) throw err;
    } finally {
      release();
    }
    await new Promise((resolve) => setTimeout(resolve, 400 * (attempt + 1)));
  }
};

export const synthesizeSpeech = async (params) => {
  const text = toSpeakable(params.text);
  if (process.env.TTS_DEBUG === 'true') console.log('[TTS] in:', JSON.stringify(params.text), '-> out:', JSON.stringify(text));
  if (!text) {
    console.warn('[TTS] nothing speakable, skipped:', JSON.stringify(params.text));
    return { audioBase64: silentWavBase64(), mimeType: 'audio/wav', charsUsed: 0, costInr: 0 };
  }
  return synthesizeWithLimit({ ...params, text });
};