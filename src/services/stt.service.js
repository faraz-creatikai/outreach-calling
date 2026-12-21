import ApiError from '../utils/ApiError.js';

const ACTIVE_STT_PROVIDER = (process.env.STT_PROVIDER || 'groq').toLowerCase();

// ============================================================================
// TELEPHONY AUDIO PRE-PROCESSING
// Phone audio (8kHz, often quiet, with line noise) is the #1 reason Whisper
// mis-hears callers. We clean it up before sending it to any STT provider:
//   1. high-pass filter  -> removes line rumble / DC offset
//   2. auto gain (AGC)   -> boosts quiet callers to a healthy level
//   3. upsample 8k->16k  -> Whisper's native rate (better accuracy)
// ============================================================================
const TARGET_RMS = 3200; // ~ -20 dBFS, a comfortable speech level
const MAX_GAIN = 14; // never boost more than ~23 dB (avoids pumping pure noise)

const buildWav = (pcm, sampleRate) => {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
};

export const preprocessPcm8kToWav16k = (pcm8k) => {
  const n = Math.floor(pcm8k.length / 2);
  if (n < 2) return buildWav(Buffer.alloc(0), 16000);

  // 1) High-pass (~100Hz, one-pole) into float buffer
  const hp = new Float32Array(n);
  const a = 0.925;
  let prevX = 0;
  let prevY = 0;
  let sumSq = 0;
  for (let i = 0; i < n; i++) {
    const x = pcm8k.readInt16LE(i * 2);
    const y = a * (prevY + x - prevX);
    prevX = x;
    prevY = y;
    hp[i] = y;
    sumSq += y * y;
  }

  // 2) Auto gain based on the utterance RMS
  const rms = Math.sqrt(sumSq / n) || 1;
  const gain = Math.min(MAX_GAIN, Math.max(1, TARGET_RMS / rms));

  // 3) Upsample x2 (linear interpolation) + soft clip
  const out = Buffer.alloc(n * 2 * 2);
  const clamp = (v) => Math.max(-32767, Math.min(32767, v));
  for (let i = 0; i < n; i++) {
    const cur = hp[i] * gain;
    const next = (i + 1 < n ? hp[i + 1] : hp[i]) * gain;
    out.writeInt16LE(Math.round(clamp(cur)), i * 4);
    out.writeInt16LE(Math.round(clamp((cur + next) / 2)), i * 4 + 2);
  }
  return buildWav(out, 16000);
};

// Whisper is known to "invent" these phrases on silence / line noise
const HALLUCINATION_PATTERNS = [
  /thanks? for watching/i,
  /please subscribe/i,
  /subscribe to (my|the) channel/i,
  /amara\.org/i,
  /subtitles? by/i,
  /^\s*(you|bye|\.+)\s*[.!]?\s*$/i,
  /देखने के लिए धन्यवाद/,
  /सब्सक्राइब/,
];

// ============================================================================
// PROVIDER 1: GROQ WHISPER
// ============================================================================
const GROQ_STT_URL = 'https://api.groq.com/openai/v1/audio/transcriptions';
// large-v3 is clearly better than "turbo" on Hindi/Hinglish; set GROQ_STT_MODEL=whisper-large-v3-turbo to go faster
const GROQ_STT_MODEL = process.env.GROQ_STT_MODEL || 'whisper-large-v3';
// Short domain hint nudges Whisper toward Indian-English/Hinglish call vocabulary
const GROQ_STT_PROMPT =
  process.env.GROQ_STT_PROMPT ||
  'Phone call in Hindi and English. हाँ, नहीं, ठीक है, मुझे interest है, बाद में call करना, price, site visit, WhatsApp.';

const groqSttAdapter = {
  async transcribe({ audioBuffer, filename = 'speech.wav', mimeType = 'audio/wav', language = 'hi' }) {
    if (!process.env.GROQ_API_KEY) {
      throw new ApiError(500, 'Groq API key is not configured');
    }

    const formData = new FormData();
    const blob = new Blob([audioBuffer], { type: mimeType });
    formData.append('file', blob, filename);
    formData.append('model', GROQ_STT_MODEL);
    formData.append('response_format', 'verbose_json'); // gives per-segment confidence
    formData.append('temperature', '0');
    if (language) formData.append('language', language);
    if (GROQ_STT_PROMPT) formData.append('prompt', GROQ_STT_PROMPT);

    const response = await fetch(GROQ_STT_URL, {
      method: 'POST',
      headers: { Authorization: `Bearer ${process.env.GROQ_API_KEY}` },
      body: formData,
    });

    if (!response.ok) {
      const errText = await response.text();
      console.error('[Groq STT Error]:', response.status, errText);
      throw new ApiError(502, 'Failed to transcribe speech');
    }

    const data = await response.json();
    let text = data.text?.trim() || '';

    // Drop segments Whisper itself flags as non-speech / low confidence
    if (Array.isArray(data.segments) && data.segments.length) {
      const good = data.segments.filter(
        (s) => !(s.no_speech_prob > 0.6 && s.avg_logprob < -0.7) && !(s.avg_logprob < -1.4)
      );
      text = good.map((s) => s.text).join(' ').trim();
    }

    if (!text) return { text: '' };
    if (GROQ_STT_PROMPT && text.includes(GROQ_STT_PROMPT.slice(0, 30))) return { text: '' }; // prompt leak
    if (HALLUCINATION_PATTERNS.some((re) => re.test(text))) return { text: '' };

    return { text };
  },
};

// ============================================================================
// PROVIDER 2: SARVAM SAARAS V4 (built for Indian languages + telephony/Hinglish)
// Enable with STT_PROVIDER=sarvam in .env
// ============================================================================
const SARVAM_STT_URL = 'https://api.sarvam.ai/speech-to-text';
const SARVAM_STT_MODEL = process.env.SARVAM_STT_MODEL || 'saaras:v4';

const sarvamSttAdapter = {
  async transcribe({ audioBuffer, filename = 'speech.wav', mimeType = 'audio/wav', language = 'hi' }) {
    if (!process.env.SARVAM_API_KEY) {
      throw new ApiError(500, 'Sarvam API key is not configured');
    }

    const formData = new FormData();
    formData.append('file', new Blob([audioBuffer], { type: mimeType }), filename);
    formData.append('model', SARVAM_STT_MODEL);
    if (SARVAM_STT_MODEL.startsWith('saaras')) formData.append('mode', process.env.SARVAM_STT_MODE || 'codemix');
    formData.append('language_code', language === 'en' ? 'en-IN' : 'hi-IN');

    const response = await fetch(SARVAM_STT_URL, {
      method: 'POST',
      headers: { 'api-subscription-key': process.env.SARVAM_API_KEY },
      body: formData,
    });

    if (!response.ok) {
      const errText = await response.text();
      console.error('[Sarvam STT Error]:', response.status, errText);
      throw new ApiError(502, 'Failed to transcribe speech');
    }

    const data = await response.json();
    return { text: data.transcript?.trim() || '' };
  },
};

// ============================================================================
// REGISTRY — Add new STT providers here (e.g., deepgram, openai)
// ============================================================================
const STT_PROVIDERS = {
  groq: groqSttAdapter,
  sarvam: sarvamSttAdapter,
};

const getProvider = () => {
  const provider = STT_PROVIDERS[ACTIVE_STT_PROVIDER];
  if (!provider) {
    throw new ApiError(500, `Unsupported STT_PROVIDER: ${ACTIVE_STT_PROVIDER}`);
  }
  return provider;
};

// ============================================================================
// PUBLIC INTERFACE (Used by call.socket.js, plivo.socket.js)
// ============================================================================
export const transcribeAudioBuffer = async (params) => {
  return getProvider().transcribe(params);
};