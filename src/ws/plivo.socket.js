import { URL } from 'url';
import prisma from '../config/prisma.js';
import {
  AssemblyAIStreamingSession,
  buildSttPrompt,
  estimateSttCostInr,
} from '../services/assemblyai-stream.service.js';
import { hangupPlivoCall, transferPlivoCall } from '../services/plivo.service.js';
import { pendingTransfers } from '../services/transferState.js';
import { generateReplyStream } from '../services/llm.service.js';
import { synthesizeSpeech, toSpeakable } from '../services/tts.service.js';

const plivoSessions = new Map();

// ============================================================================
// TUNABLES (existing .env overrides preserved; no new .env variables required)
// ============================================================================
const num = (v, d) => (Number.isFinite(Number(v)) && v !== undefined && v !== '' ? Number(v) : d);

const MAX_SENTENCES = num(process.env.REPLY_MAX_SENTENCES, 5); // safety cap only; the agent script decides the real length
const OPENING_REPEAT_AFTER_MS = num(process.env.OPENING_REPEAT_AFTER_SEC, 5) * 1000; // silence after the opening line before it is said again (0 = off)
const OPENING_MAX_REPEATS = num(process.env.OPENING_MAX_REPEATS, 1);
const LOW_CONFIDENCE = num(process.env.STT_LOW_CONFIDENCE, 0.6); // below this the LLM is told the transcript may be wrong
const STOP_AFTER_QUESTION = process.env.STOP_AFTER_QUESTION === 'true'; // OFF by default: never cuts what the prompt wants said
const SENTENCE_MIN_CHARS = Math.max(6, num(process.env.SENTENCE_MIN_CHARS, 14)); // shorter pieces are merged with the next sentence
const MACHINE_WINDOW_MS = num(process.env.MACHINE_DETECT_WINDOW_SEC, 45) * 1000; // voicemail/IVR is only checked early in the call
const LLM_MAX_TOKENS = num(process.env.LLM_MAX_TOKENS, 320);
const HISTORY_MESSAGES = 24; // enough memory to follow the script and not repeat questions

// Appended to the tenant's prompt. These notes are MECHANICAL only (output must be speakable, how control tokens work).
// They never decide what the agent says, how long it talks, which language/script it uses or when it switches:
// all of that comes from the tenant's own system prompt and greeting.
const VOICE_RULES = `

[PHONE CALL DELIVERY NOTES]
The agent instructions above are the authority on what to say, the flow, the length of replies, the tone and the language. Follow them.
- Your words are converted to speech: output plain speech only (no markdown, lists, emojis, symbols, brackets or stage directions). Never output a lone "." or "...".
- The caller's text comes from automatic phone speech-to-text and can be wrong, cut off, or noise. If it does not make sense, ask the caller to repeat instead of assuming what they meant.
- The opening greeting has already been spoken (it is the first assistant message). Do not repeat anything you have already said earlier in the call.`;

// Language is fully decided by the tenant's prompt (which language, when to switch, how to mix languages).
// The agent "language" field is ONLY a fallback for prompts that say nothing about language.
const buildLanguageRules = (lang) => `

[LANGUAGE]
- The agent instructions above fully decide the language: which language to speak, when to switch, and how to mix languages (for example: follow the caller's language, speak only Hindi, or natural Hindi + English mixed like many Indians speak). Follow them exactly, whatever they say.
- ONLY if the instructions say nothing about language: default to ${lang === 'en' ? 'English' : 'Hinglish (Hindi + English mixed)'} and follow the language the caller speaks.`;

const ACCURACY_RULES = `

[AUTOMATED MESSAGES]
- If the "caller" is clearly a recorded or automated message (voicemail, "not reachable", "leave a message", beep, IVR menu) and not a person, do not talk to it: reply with only [END_CALL].`;

// Language of one spoken sentence, used to pick a same-named voice in that language ('hi' | 'en' | null = unsure)
const HINDI_ROMAN = new Set(['hai', 'hain', 'hoon', 'hun', 'ho', 'tha', 'thi', 'the', 'aap', 'aapka', 'aapki', 'aapko', 'aapke', 'main', 'mujhe', 'mera', 'meri', 'hum', 'hamari', 'hamara', 'kya', 'kyun', 'kyu', 'nahi', 'nahin', 'nhi', 'ji', 'haan', 'han', 'theek', 'thik', 'accha', 'achha', 'bhi', 'toh', 'ka', 'ki', 'ke', 'ko', 'se', 'mein', 'par', 'kaise', 'kab', 'abhi', 'kripya', 'dhanyavaad', 'dhanyavad', 'namaste', 'bol', 'rahi', 'raha', 'rahe', 'karna', 'kar', 'karke', 'kijiye', 'sakta', 'sakti', 'chahiye', 'liye', 'wala', 'wali', 'bataiye', 'batao', 'baat', 'kuch', 'koi', 'aur', 'lekin', 'agar', 'yeh', 'ye', 'woh', 'wo', 'sir', 'madam']);
const detectSentenceLanguage = (t) => {
  if (/[\u0900-\u097F]/.test(t)) return 'hi';
  const words = String(t).toLowerCase().match(/[a-z]+/g) || [];
  if (words.length >= 5 && !words.some((w) => HINDI_ROMAN.has(w))) return 'en';
  return null;
};

// Language the agent is ACTUALLY speaking right now (follows what the LLM wrote, i.e. the tenant's prompt), used to pick
// the language of the few built-in lines (farewell, handoff, error apology). 'hi' | 'en' | null = unsure.
const detectLiveLang = (t) => {
  if (/[\u0900-\u097F]/.test(t)) return 'hi';
  const words = String(t).toLowerCase().match(/[a-z]+/g) || [];
  if (words.some((w) => HINDI_ROMAN.has(w))) return 'hi';
  return words.length >= 4 ? 'en' : null;
};

// Control tokens the AI may put at the END of a reply (spoken text never contains them)
const CONTROL_RE = /\[\s*(END_CALL|TRANSFER_CALL)\s*\]/gi;
const stripControl = (text) => {
  let action = null;
  const clean = text.replace(CONTROL_RE, (_, t) => {
    if (!action || t.toUpperCase() === 'TRANSFER_CALL') action = t.toUpperCase() === 'TRANSFER_CALL' ? 'TRANSFER' : 'END';
    return '';
  });
  return { text: clean, action };
};

const buildControlRules = ({ hasTransfer }) => `

[CALL CONTROL]
- Every turn you can see [CALL CLOCK] with the elapsed call time. If the script gives a time limit or says when to end the call, follow it using that clock.
- To END the call: say your polite closing line, then put the exact token [END_CALL] at the very end of that same reply. Use it only when the call is really finished (goal done, caller not interested or asks to stop, or the script's time is reached).
${
  hasTransfer
    ? '- To TRANSFER the call to a human: say one short line telling the caller you are connecting them, then put the exact token [TRANSFER_CALL] at the very end of that reply. Use it when the script says to transfer, or the caller asks for a human / team member.'
    : '- Call transfer is NOT available on this call. Never use [TRANSFER_CALL]; if the caller asks for a human, say politely that the team will call them back.'
}
- Never say, explain or mention these tokens. Never use them in the middle of normal conversation.`;

const FAREWELL = {
  hi: 'Aapka bahut dhanyavaad, aapne apna samay diya. Hum aapse jaldi hi dobara baat karenge. Namaste!',
  en: 'Thank you so much for your time. We will be in touch soon. Goodbye!',
};
const HANDOFF = {
  hi: 'Main aapko abhi hamari team ke ek member se connect kar rahi hoon, kripya line par bane rahiye.',
  en: "I'm connecting you to one of our team members now, please stay on the line.",
};
const HANDOFF_FAILED = {
  hi: 'Maaf kijiye, abhi transfer nahi ho paya. Hamari team aapko jaldi call karegi.',
  en: "Sorry, I couldn't transfer you right now. Our team will call you back shortly.",
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const bytesToMs = (bytes) => bytes / 16; // 8kHz * 16-bit mono = 16 bytes per ms

// ============================================================================
// BARGE-IN (STT -> TTS INTERRUPTION) CONSTRAINTS — tweak here directly
// ============================================================================
const BARGE_IN_ENABLED = true; // set false to prevent the caller from ever interrupting mid-sentence
const BARGE_IN_ON_PARTIAL = false; // wait for a confirmed final turn so early mumbles never cut TTS
const BARGE_IN_MIN_WORDS = Math.max(1, num(process.env.BARGE_IN_MIN_WORDS, 2));
const BARGE_IN_MIN_CHARS = 6; // total non-backchannel characters required (blocks tiny fragments)
const BARGE_IN_MIN_CONF = 0.75; // minimum avg STT confidence to stop TTS mid-speech
const BARGE_IN_MIN_DB = -36; // post-highpass, pre-gain voice volume required to interrupt (blocks soft mumbles)
const FOREGROUND_SPEECH_WINDOW_MS = 1800; // audio must have crossed speech threshold within this window
const SILENT_NOISE_DROP_CONF = 0.35; // when AI is silent, drop 1-word low-confidence noise hallucinations

// Short acknowledgements ("haan", "hmm", "ok", "ji"...) must NOT make the AI stop talking.
const BACKCHANNEL = new Set([
  'haan', 'han', 'ha', 'haa', 'hmm', 'hm', 'hmmm', 'mm', 'mhm', 'ok', 'okay', 'accha', 'acha', 'achha',
  'theek', 'thik', 'ji', 'jee', 'yes', 'yeah', 'yep', 'right', 'sure', 'hello', 'oh', 'uh', 'um', 'ah',
  'हाँ', 'हां', 'हम्म', 'जी', 'ठीक', 'अच्छा', 'ओके', 'हैलो', 'हेलो', 'हूँ', 'हम', 'ओह', 'अच्छा',
  // greetings: a caller saying "namaste" while the AI is talking is a pleasantry, not a new turn
  'namaste', 'namaskar', 'namashkar', 'hi', 'hii', 'hey', 'hlo', 'नमस्ते', 'नमस्कार', 'हाय', 'हेल्लो',
]);

// ============================================================================
// PRE-STT AUDIO CONDITIONING (HIGH-PASS + GENTLE QUIET-CALLER BOOST)
// Applied ONLY to audio sent to STT (never to what the caller hears or Plivo records).
//   1. ~100 Hz high-pass filter -> cuts 50 Hz hum, fan, and road rumble without chopping speech
//   2. Adaptive noise-floor tracker -> calibrates quickly to quiet or noisy lines
//   3. Gentle quiet-caller boost -> lifts soft voices toward -23 dBFS (max 3x / +9.5 dB);
//      normal speech & background stay at 1x (AssemblyAI voice_focus handles noise isolation alone)
// Kill switch for gain boost: STT_AUTO_GAIN=false in .env
// ============================================================================
const AUTO_GAIN = process.env.STT_AUTO_GAIN !== 'false';
const HIGHPASS_ALPHA = 0.925; // ~103 Hz one-pole high-pass at 8 kHz
const GAIN_TARGET_DB = -23; // gentle speech target so mumbles aren't turned into shouts
const GAIN_MAX = 3; // cap at +9.5 dB instead of +18 dB
const GAIN_MIN = 1; // leave normal speech untouched
const SPEECH_MIN_DB = -45; // ignore faint mumbles/breaths below -45 dBFS
const SPEECH_MARGIN_DB = 12; // must sit clearly above tracked ambient noise floor
const NOISE_ATTENUATION = 1; // 1 = software noise gate OFF (avoids fighting AssemblyAI voice_focus)
const GATE_HOLD_MS = 200; // smooth gain release after speech stops

const createAudioProcessor = () => {
  let gain = 1;
  let floorDb = -58;
  let warmupFrames = 0;
  let holdMs = 0;
  let prevX = 0;
  let prevY = 0;

  return (pcm) => {
    const n = pcm.length >> 1;
    if (!n) return { pcm, rawDb: -100, hpDb: -100, floorDb, isSpeech: false };

    // 1) High-pass filter + RMS calculation in one pass
    const hp = new Float32Array(n);
    let rawSumSq = 0;
    let hpSumSq = 0;
    for (let i = 0; i < n; i++) {
      const x = pcm.readInt16LE(i << 1);
      rawSumSq += x * x;
      const y = HIGHPASS_ALPHA * (prevY + x - prevX);
      prevX = x;
      prevY = y;
      hp[i] = y;
      hpSumSq += y * y;
    }

    const rawRms = Math.sqrt(rawSumSq / n);
    const rawDb = rawRms > 0 ? 20 * Math.log10(rawRms / 32768) : -100;
    const hpRms = Math.sqrt(hpSumSq / n);
    const db = hpRms > 0 ? 20 * Math.log10(hpRms / 32768) : -100;

    // 2) Adaptive background noise floor (skips pure digital silence so floor doesn't drop to -70)
    if (db > -75) {
      if (warmupFrames < 10) {
        // Fast initial calibration (~200 ms) so noisy lines don't falsely boost noise at call start
        floorDb = warmupFrames === 0 ? db : floorDb + (db - floorDb) * 0.25;
        warmupFrames += 1;
      } else if (db < floorDb) {
        floorDb += (db - floorDb) * 0.15;
      } else if (db < floorDb + SPEECH_MARGIN_DB) {
        floorDb += (db - floorDb) * 0.04; // ambient noise level: adapt within ~1-2s
      } else {
        floorDb += (db - floorDb) * 0.004; // loud audio: creep very slowly so speech doesn't raise floor
      }
      floorDb = Math.min(-36, Math.max(-70, floorDb));
    }

    // 3) Foreground speech detection + gentle gain smoothing
    const isSpeech = db > SPEECH_MIN_DB && db > floorDb + SPEECH_MARGIN_DB;
    const frameMs = bytesToMs(pcm.length);

    if (isSpeech) {
      holdMs = GATE_HOLD_MS;
      const want = AUTO_GAIN
        ? Math.min(GAIN_MAX, Math.max(GAIN_MIN, 10 ** ((GAIN_TARGET_DB - db) / 20)))
        : 1;
      gain += (want - gain) * (want < gain ? 0.55 : 0.3);
    } else if (holdMs > 0) {
      holdMs = Math.max(0, holdMs - frameMs);
      gain = Math.max(GAIN_MIN, gain * 0.92);
    } else {
      gain += (NOISE_ATTENUATION - gain) * 0.25;
    }

    // 4) Write conditioned 16-bit PCM with hard-clip protection
    const out = Buffer.allocUnsafe(pcm.length);
    for (let i = 0; i < n; i++) {
      const v = Math.round(hp[i] * gain);
      out.writeInt16LE(v > 32767 ? 32767 : v < -32768 ? -32768 : v, i << 1);
    }

    return { pcm: out, rawDb, hpDb: db, floorDb, isSpeech };
  };
};

const realWords = (text) =>
  (String(text || '').toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) || []).filter((w) => !BACKCHANNEL.has(w));

// Voicemail / IVR / operator recordings are transcribed as "caller speech" and used to get a full sales conversation.
// Detect them in the first seconds of the call and hang up instead of talking to a machine.
const MACHINE_RE = new RegExp(
  [
    'voice ?mail', 'leave (?:a|your) message', 'after the (?:tone|beep)', 'at the tone', 'record your message',
    '(?:person|number|subscriber|customer) you(?: are|\'re|\'ve)?.{0,30}(?:reach|calling|dial)',
    'not (?:reachable|answering)', '(?:switched|turned) off', 'out of (?:coverage|service)',
    'cannot be completed',
    'पहुँच से बाहर', 'पहुंच से बाहर', 'स्विच(?:्ड)? ऑफ', 'वॉइस ?मेल', 'संदेश छोड', 'बीप', 'डायल किया',
  ].join('|'),
  'i'
);
const looksLikeMachine = (text) => String(text).split(/\s+/).length <= 30 && MACHINE_RE.test(text);

const STT_DOWN_APOLOGY = {
  hi: 'Sorry, abhi hamare system mein thodi technical problem aa gayi hai. Hum aapko thodi der baad call karte hain. Dhanyavaad!',
  en: "Sorry, we're having a technical problem on our side. We'll call you back shortly. Thank you!",
};

// ============================================================================
// AUDIO HELPERS
// ============================================================================
// 24kHz WAV (Bakbak) -> 8kHz PCM. Averaging 3 samples acts as a cheap low-pass
// filter, so it sounds cleaner than just dropping samples (no aliasing/"tinny" voice).
const downsample24kWavTo8kPcm = (wavBase64) => {
  const wavBuf = Buffer.from(wavBase64, 'base64');
  const pcm24k = wavBuf.length > 44 ? wavBuf.subarray(44) : wavBuf;
  const totalSamples8k = Math.floor(pcm24k.length / 2 / 3);
  const pcm8k = Buffer.alloc(totalSamples8k * 2);

  for (let i = 0; i < totalSamples8k; i++) {
    const base = i * 3 * 2;
    const avg =
      (pcm24k.readInt16LE(base) + pcm24k.readInt16LE(base + 2) + pcm24k.readInt16LE(base + 4)) / 3;
    pcm8k.writeInt16LE(Math.round(avg), i * 2);
  }
  return pcm8k;
};

// 8kHz 16-bit PCM -> ~160ms slices so Plivo can clear its queue cleanly on barge-in
const CHUNK_BYTES_160MS = 320 * 2 * 4;

// Pull one complete sentence out of streaming text. A terminator only counts when it is followed by whitespace,
// is not part of "..." and does not belong to an abbreviation ("Rs. 5", "3.5"). Pieces shorter than
// SENTENCE_MIN_CHARS ("ठीक है.", "namaste!") are merged with the next sentence: one natural TTS clip instead
// of a choppy clip per fragment.
const SENTENCE_RE = new RegExp(
  `^([\\s\\S]{${SENTENCE_MIN_CHARS},}?(?:[!?।॥]|(?<!\\.)(?<!\\b(?:Rs|No|Mr|Mrs|Ms|Dr|Sq|St|approx|etc|vs))\\.(?!\\.))+["')\\]]?)\\s+`
);
const takeSentence = (text) => {
  const m = text.match(SENTENCE_RE);
  if (m) return { sentence: m[1].trim(), rest: text.slice(m[0].length) };

  // very long run-on text: split at a comma/space so TTS can start early
  if (text.length >= 90) {
    const cut = Math.max(text.lastIndexOf(', ', 90), text.lastIndexOf(' ', 90));
    if (cut > 30) return { sentence: text.slice(0, cut + 1).trim(), rest: text.slice(cut + 1) };
  }
  return null;
};
const ASKS_QUESTION = /[?？]["')\]]?$/;

export const initPlivoSocket = (wss) => {
  wss.on('connection', async (ws, req) => {
    let callId = null;

    try {
      const parsedUrl = new URL(req.url, `http://${req.headers.host}`);
      callId = parsedUrl.searchParams.get('callId');
      if (!callId) return ws.close();

      const callLog = await prisma.outreachCallLog.findUnique({
        where: { id: callId },
        include: { agent: true, tenant: true },
      });
      if (!callLog) return ws.close();

      const basePrompt =
        callLog.agent?.systemPrompt ||
        'You are a helpful calling assistant speaking natural conversational Hinglish.';
      const transferNumber = callLog.agent?.transferNumber || null;
      const maxCallDurationSec = callLog.agent?.maxCallDurationSec || null;
      const transferAfterSec = transferNumber ? callLog.agent?.transferAfterSec || null : null;
      const systemPrompt =
        basePrompt +
        VOICE_RULES +
        buildLanguageRules(callLog.agent?.language) +
        ACCURACY_RULES +
        buildControlRules({ hasTransfer: !!transferNumber });
      // The tenant's greeting is spoken exactly as written. If the greeting field is empty, the opening line is
      // generated by the LLM from the tenant's own system prompt (see speakGeneratedOpening). The fixed text below
      // is only a last-resort safety net if that generation fails, so the call is never silent.
      const greeting = String(callLog.agent?.greetingMessage || '').trim();
      const FALLBACK_OPENING = 'Namaste! Main AI assistant bol rahi hoon, kya aap se 2 minute baat ho sakti hai?';

      const session = {
        callId,
        streamId: null,
        startedAt: Date.now(),
        voiceId: callLog.agent?.ttsVoiceId || null,
        llmModel: callLog.agent?.llmModel || 'sarvam-105b-conversations',
        // language used for TTS + the apology line ('en' | 'hi'). STT steering is decided separately below.
        sttLanguage: callLog.agent?.language === 'en' ? 'en' : 'hi',
        liveLang: callLog.agent?.language === 'en' ? 'en' : 'hi', // updated from what the agent actually speaks
        messages: [{ role: 'system', content: systemPrompt }],
        transcript: [],
        totalCostInr: 0,
        cost: { llm: 0, tts: 0, stt: 0 }, // INR per tool; saved as costBreakdown when the call ends
        sttNote: '', // per-turn hint when the last transcript looks unreliable
        lastCallerActivityAt: 0, // last time the caller was heard talking (speech start / partial / final)
        lastSpeechAudioAt: 0, // last time caller audio crossed adaptive speech SNR
        lastLoudSpeechAt: 0, // last time pre-gain voice audio reached intentional barge-in volume
        recentHpDb: -100, // decaying recent voice peak (diagnostics)
        lastFloorDb: -58, // latest tracked noise floor (diagnostics)
        lastCallerNorm: '', // previous caller transcript (normalised), to spot an STT that is stuck on one word

        stt: null, // AssemblyAI streaming session (one per call)
        finishing: false, // a hang-up / transfer is in progress: ignore new caller turns
        endReason: null,
        timers: [],
        closing: false, // true once the call is ending: finals are only appended to the transcript
        sttDown: false,

        // --- turn / playback state ---
        pendingSpeech: 0, // sentences queued for TTS/playback but not yet sent
        playingUntil: 0, // wall-clock time when audio already sent to Plivo finishes playing
        isProcessing: false,
        turn: 0,
        speechGeneration: 0, // Increments on barge-in to cancel stale LLM/TTS output
        replySeq: 0,
        lastAssistant: { replyId: -1, index: -1 },
      };
      plivoSessions.set(callId, session);

      const isAiAudible = () => Date.now() < session.playingUntil || session.pendingSpeech > 0;
      const isOpen = () => ws.readyState === ws.OPEN;
      const hasForegroundSpeech = () =>
        Date.now() - session.lastSpeechAudioAt <= FOREGROUND_SPEECH_WINDOW_MS;
      const hasLoudSpeech = () =>
        Date.now() - session.lastLoudSpeechAt <= FOREGROUND_SPEECH_WINDOW_MS;

      const isClearBargeIn = (turnInfo, isFinal = true) => {
        if (!BARGE_IN_ENABLED) return false;
        const words = realWords(turnInfo.text);
        if (words.length < BARGE_IN_MIN_WORDS) return false;
        if (words.join('').length < BARGE_IN_MIN_CHARS) return false;
        if (!hasLoudSpeech()) return false;

        const conf = turnInfo.avgConfidence;
        if (conf == null) return isFinal; // never trust un-scored partials; allow scored/formatted finals if volume+words pass
        return conf >= BARGE_IN_MIN_CONF;
      };

      const triggerBargeIn = () => {
        session.speechGeneration += 1;
        session.playingUntil = 0;
        session.pendingSpeech = 0;
        if (session.streamId && isOpen()) {
          ws.send(JSON.stringify({ event: 'clearAudio', streamId: session.streamId }));
        }
        console.log(`[Plivo][${callId}] barge-in -> AI stopped`);
      };

      // ----- history helpers -----
      const addAssistantText = (replyId, text) => {
        const last = session.messages.length - 1;
        if (session.lastAssistant.replyId === replyId && session.lastAssistant.index === last) {
          session.messages[last].content += ' ' + text;
        } else {
          session.messages.push({ role: 'assistant', content: text });
          session.lastAssistant = { replyId, index: session.messages.length - 1 };
        }
        session.transcript.push({ role: 'assistant', text, ts: new Date().toISOString() });

        // Tell the STT what the agent just said, so the caller's NEXT answer is transcribed in context
        // ("yes", "7pm", spelled-out emails/IDs, similar-sounding words). Each update replaces the previous.
        session.stt?.updateAgentContext(session.messages[session.lastAssistant.index].content);
      };

      const addUserText = (text) => {
        const last = session.messages[session.messages.length - 1];
        if (last?.role === 'user') last.content += ' ' + text; // caller continued after an interrupted reply
        else session.messages.push({ role: 'user', content: text });
        session.transcript.push({ role: 'user', text, ts: new Date().toISOString() });
      };

      const getContext = () => {
        const [sys, ...rest] = session.messages;
        const el = Math.round((Date.now() - session.startedAt) / 1000);
        let clock = `\n\n[CALL CLOCK] Elapsed call time: ${Math.floor(el / 60)} min ${el % 60} sec.`;
        if (maxCallDurationSec) {
          const left = Math.max(0, maxCallDurationSec - el);
          clock += ` The call is automatically cut in ${left} seconds - wrap up politely before that.`;
        }
        if (session.sttNote) clock += `\n${session.sttNote}`;
        return [{ role: 'system', content: sys.content + clock }, ...rest.slice(-HISTORY_MESSAGES)];
      };

      // ----- speaking: TTS runs in parallel per sentence, playback stays in order -----
      const createSpeaker = (gen) => {
        const replyId = ++session.replySeq;
        let chain = Promise.resolve();
        let count = 0;

        const queue = (rawSentence) => {
          // never send punctuation-only / markdown / "..." fragments to the voice engine (that is the spoken "dot")
          const sentence = toSpeakable(rawSentence);
          if (!sentence) {
            if (rawSentence && rawSentence.trim()) console.log(`[Plivo][${callId}] dropped non-speakable fragment: ${JSON.stringify(rawSentence)}`);
            return;
          }
          count += 1;
          session.pendingSpeech += 1;
          const ttsPromise = synthesizeSpeech({
            text: sentence,
            voiceId: session.voiceId,
            language: session.liveLang,
            languageHint: detectSentenceLanguage(sentence),
          }).catch((err) => {
            console.error('[Plivo TTS Error]:', err.message || err);
            return null;
          });

          chain = chain.then(async () => {
            const tts = await ttsPromise;
            if (!tts) return;
            session.totalCostInr += tts.costInr || 0;
            session.cost.tts += tts.costInr || 0;
            if (gen !== session.speechGeneration || !isOpen() || !tts.audioBase64) return;

            const pcm8k = downsample24kWavTo8kPcm(tts.audioBase64);
            for (let offset = 0; offset < pcm8k.length; offset += CHUNK_BYTES_160MS) {
              const slice = pcm8k.subarray(offset, offset + CHUNK_BYTES_160MS);
              ws.send(
                JSON.stringify({
                  event: 'playAudio',
                  media: {
                    contentType: 'audio/x-l16',
                    sampleRate: 8000,
                    payload: slice.toString('base64'),
                  },
                })
              );
            }
            // Track when this audio will actually finish playing on the caller's phone.
            // (We send faster than real time, so a simple "isSpeaking" flag is wrong.)
            const durMs = bytesToMs(pcm8k.length);
            session.playingUntil = Math.max(Date.now(), session.playingUntil) + durMs;
            addAssistantText(replyId, sentence);
            const spoken = detectLiveLang(sentence);
            if (spoken) session.liveLang = spoken;
          }).finally(() => {
            session.pendingSpeech = Math.max(0, session.pendingSpeech - 1);
          });
        };

        return { queue, done: () => chain, count: () => count };
      };

      const speakText = async (text) => {
        const gen = session.speechGeneration;
        const speaker = createSpeaker(gen);
        let rest = text.trim();
        // (old code stopped after 3 sentences and silently dropped the remainder of a longer greeting)
        while (rest) {
          const cut = takeSentence(rest + ' ');
          if (!cut) break;
          speaker.queue(cut.sentence);
          rest = cut.rest.trim();
        }
        if (rest) speaker.queue(rest);
        await speaker.done();
      };

      // Greeting field empty: let the LLM open the call following the tenant's system prompt.
      // The synthetic trigger message is NOT stored in history (the conversation starts with the assistant's opening
      // line, exactly like a configured greeting).
      const speakGeneratedOpening = async () => {
        const gen = session.speechGeneration;
        const speaker = createSpeaker(gen);
        session.isProcessing = true; // a caller's early "hello" is treated as a pleasantry, not a new turn
        let pending = '';
        try {
          const [sys] = getContext();
          await generateReplyStream({
            messages: [
              sys,
              {
                role: 'user',
                content:
                  '[CALL STARTED] The person has just answered the phone and has not said anything yet. Give your opening line now, exactly as your instructions say the call should begin.',
              },
            ],
            model: session.llmModel,
            maxTokens: LLM_MAX_TOKENS,
            shouldAbort: () => gen !== session.speechGeneration,
            onDelta: (delta) => {
              if (gen !== session.speechGeneration) return;
              pending = stripControl(pending + delta).text;
              let cut;
              while ((cut = takeSentence(pending))) {
                pending = cut.rest;
                speaker.queue(cut.sentence);
              }
            },
          });
          const tail = stripControl(pending).text.trim();
          if (tail && gen === session.speechGeneration) speaker.queue(tail);
        } catch (err) {
          console.error(`[Plivo][${callId}] opening line generation failed:`, err.message || err);
        } finally {
          session.isProcessing = false;
        }
        if (speaker.count() === 0 && gen === session.speechGeneration) {
          console.log(`[Plivo][${callId}] no generated opening, using fallback line`);
          await speakText(FALLBACK_OPENING);
          return;
        }
        await speaker.done();
      };

      // Caller silent after the opening line: say the opening again instead of leaving dead air.
      // Uses the tenant's own opening (the configured greeting, or the line the LLM generated from their prompt).
      // Only before the conversation has started (no caller turn processed yet); a caller who is already talking is never talked over.
      let openingRepeats = 0;
      const armOpeningRepeat = () => {
        if (OPENING_REPEAT_AFTER_MS <= 0 || openingRepeats >= OPENING_MAX_REPEATS) return;
        const wait = Math.max(0, session.playingUntil - Date.now()) + OPENING_REPEAT_AFTER_MS;
        const timer = setTimeout(async () => {
          try {
            if (session.closing || session.finishing || session.turn > 0 || session.isProcessing) return;
            // AI still talking, or the caller is talking right now: check again shortly
            if (isAiAudible() || Date.now() - session.lastCallerActivityAt < 2500) {
              const retry = setTimeout(armOpeningRepeat, 1500);
              session.timers.push(retry);
              return;
            }
            const text = greeting || session.messages.find((m) => m.role === 'assistant')?.content || '';
            if (!text) return;
            openingRepeats += 1;
            console.log(`[Plivo][${callId}] caller silent after opening, repeating it (${openingRepeats}/${OPENING_MAX_REPEATS})`);
            // keep the history clean: the repeat joins the opening's assistant message instead of making a second one
            session.lastAssistant = { ...session.lastAssistant, replyId: session.replySeq + 1 };
            await speakText(text);
            armOpeningRepeat();
          } catch (e) {
            console.error('[Plivo Opening Repeat Error]:', e.message || e);
          }
        }, wait);
        session.timers.push(timer);
      };

      // ----- call control: hang up / transfer -----
      const getCallUuid = async () => {
        if (callLog.externalCallId) return callLog.externalCallId;
        const fresh = await prisma.outreachCallLog
          .findUnique({ where: { id: callId }, select: { externalCallId: true } })
          .catch(() => null);
        return fresh?.externalCallId || null;
      };

      // let the audio already sent to the phone finish playing before we act
      const waitForPlayback = () => sleep(Math.max(0, session.playingUntil - Date.now()) + 700);

      const doEndCall = async (reason) => {
        if (session.closing) return;
        session.finishing = true;
        session.endReason = reason;
        console.log(`[Plivo][${callId}] ending call (${reason})`);
        try {
          await hangupPlivoCall(await getCallUuid());
        } catch (e) {
          console.error('[Plivo End Call Error]:', e.message || e);
        }
      };

      const doTransfer = async (reason) => {
        if (session.closing || !transferNumber) return;
        session.finishing = true;
        console.log(`[Plivo][${callId}] transferring call to ${transferNumber} (${reason})`);
        try {
          // Plivo only continues the XML (our <Redirect> -> <Dial>) after the stream disconnects,
          // so flag the transfer, then close our side of the stream.
          pendingTransfers.add(callId);
          session.endReason = `Transferred to ${transferNumber} (${reason})`;
          setTimeout(() => { try { ws.close(); } catch (_) {} }, 300);
        } catch (e) {
          console.error('[Plivo Transfer Error]:', e.message || e);
          session.finishing = false; // transfer failed: stay on the call
          await speakText(HANDOFF_FAILED[session.liveLang] || HANDOFF_FAILED.hi).catch(() => {});
        }
      };

      // Timer-driven (these are the "priority" settings from the agent form)
      const runTimedAction = async (kind) => {
        if (session.closing || session.finishing) return;
        session.finishing = true; // stop reacting to the caller while we wrap up
        triggerBargeIn(); // cut whatever the AI is saying / generating
        const lang = session.liveLang;
        await speakText(kind === 'transfer' ? HANDOFF[lang] || HANDOFF.hi : FAREWELL[lang] || FAREWELL.hi).catch(() => {});
        await waitForPlayback();
        if (session.closing) return;
        if (kind === 'transfer') {
          session.finishing = false; // let doTransfer manage the flag (and recover on failure)
          await doTransfer(`auto after ${transferAfterSec}s`);
        } else {
          await doEndCall(`Auto-cut: max call duration ${maxCallDurationSec}s reached`);
        }
      };

      // Caller-audio level since the previous final transcript (diagnostics for "quiet / unclear caller" reports)
      const level = { peak: -100, sum: 0, n: 0 };
      const takeLevel = () => {
        const out =
          level.n > 0
            ? `level peak ${level.peak.toFixed(0)} dBFS, avg ${(level.sum / level.n).toFixed(0)} dBFS, floor ${session.lastFloorDb.toFixed(0)} dBFS`
            : `level no audible audio, floor ${session.lastFloorDb.toFixed(0)} dBFS`;
        level.peak = -100;
        level.sum = 0;
        level.n = 0;
        return out;
      };

      // ----- one caller turn: final transcript -> LLM (streaming) -> TTS (per sentence) -----
      const processCallerTurn = async (userText, turnInfo) => {
        const turn = ++session.turn;
        const gen = session.speechGeneration;
        session.isProcessing = true;
        const t0 = Date.now(); // the final transcript has just arrived

        try {
          const conf = turnInfo.avgConfidence == null ? 'n/a' : turnInfo.avgConfidence.toFixed(2);
          // Diagnostics: avg + weakest word confidence, language the STT detected, words in the turn.
          // Weak words in an otherwise confident turn = unclear audio; low everywhere = quiet/noisy line or wrong language.
          const wordConfs = (turnInfo.words || []).map((w) => w.confidence).filter((c) => typeof c === 'number');
          const minConf = wordConfs.length ? Math.min(...wordConfs).toFixed(2) : 'n/a';
          console.log(
            `[Plivo STT][${callId}] final #${turnInfo.order} (conf ${conf}, weakest word ${minConf}, lang ${turnInfo.languageCode || 'n/a'}, ${wordConfs.length} words, ${takeLevel()}):`,
            userText
          );
          const lowConf = turnInfo.avgConfidence != null && turnInfo.avgConfidence < LOW_CONFIDENCE;
          // The caller said exactly the same thing as last turn: the STT is stuck on a word it cannot recognise
          // (e.g. a place name heard as "See scheme" three times). Asking the same question again will not help.
          const norm = userText.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim();
          const repeated = !!norm && norm === session.lastCallerNorm;
          session.lastCallerNorm = norm;
          session.sttNote = repeated
            ? '[TRANSCRIPT WARNING] The caller said exactly the same words as in their previous message, so the speech recognition is probably failing on a word they keep saying. Do not ask the question the same way again: ask them to say it differently or spell it out.'
            : lowConf
              ? '[TRANSCRIPT WARNING] The last caller message was transcribed with LOW confidence and may be wrong or cut off. Do not guess what they meant: if it does not clearly answer your last question, say you did not catch it and ask that same question again.'
              : '';
          addUserText(userText);

          const speaker = createSpeaker(gen);
          let pending = '';
          let stopQueueing = false;
          let firstSentenceAt = 0;
          let action = null; // 'END' | 'TRANSFER' requested by the script/AI

          const queueSentence = (s) => {
            if (stopQueueing || !s) return;
            if (!firstSentenceAt) {
              firstSentenceAt = Date.now();
              console.log(`[Plivo][${callId}] first sentence ready ${firstSentenceAt - t0}ms after final transcript`);
            }
            speaker.queue(s);
            // optional (STOP_AFTER_QUESTION=true): nothing after the first question is spoken
            if (speaker.count() >= MAX_SENTENCES || (STOP_AFTER_QUESTION && ASKS_QUESTION.test(s.trim()))) stopQueueing = true;
          };

          const llm = await generateReplyStream({
            messages: getContext(),
            model: session.llmModel,
            maxTokens: LLM_MAX_TOKENS,
            shouldAbort: () => gen !== session.speechGeneration || stopQueueing,
            onDelta: (delta) => {
              if (stopQueueing || gen !== session.speechGeneration) return;
              pending += delta;
              const found = stripControl(pending); // remove [END_CALL] / [TRANSFER_CALL] before anything is spoken
              pending = found.text;
              if (found.action) action = found.action;
              let cut;
              while (!stopQueueing && (cut = takeSentence(pending))) {
                pending = cut.rest;
                queueSentence(cut.sentence);
              }
            },
          });
          session.totalCostInr += llm.costInr || 0;
          session.cost.llm += llm.costInr || 0;

          // flush the tail (skip a sentence cut off mid-way by the token limit)
          const tailFound = stripControl(pending);
          if (tailFound.action) action = tailFound.action;
          const tail = tailFound.text.trim();
          if (tail && !stopQueueing && gen === session.speechGeneration) {
            const cutOff = llm.finishReason === 'length' && !/[.!?।]$/.test(tail) && speaker.count() > 0;
            if (!cutOff) queueSentence(tail);
          }

          await speaker.done();

          // Script/AI asked to end or transfer: act only after the closing line has finished playing,
          // and only if the caller did not interrupt in the meantime.
          if (action && !session.finishing && gen === session.speechGeneration) {
            if (action === 'TRANSFER' && !transferNumber) {
              console.log(`[Plivo][${callId}] AI asked to transfer but no transfer number is set - ignored`);
            } else {
              await waitForPlayback();
              if (gen === session.speechGeneration) {
                if (action === 'TRANSFER') await doTransfer('script');
                else await doEndCall('Ended by script');
              }
            }
          }
        } catch (err) {
          console.error('[Plivo Turn Error]:', err);
        } finally {
          if (session.turn === turn) session.isProcessing = false;
        }
      };

      // ----- AssemblyAI streaming STT -----
      // Hinglish => no language steering (native Hindi/English code-switching; the docs warn that listing
      // several codes can make speech come out in the wrong language). English agents => ['en'].
      // The agent language is only the starting language, so STT must NOT be locked to it (otherwise a caller who
      // switches to Hindi is transcribed as English and the script's language switch never triggers).
      // Set STT_LOCK_LANGUAGE=true to restore the old lock for English agents.
      const lockEnglish = process.env.STT_LOCK_LANGUAGE === 'true' && callLog.agent?.language === 'en';
      const stt = new AssemblyAIStreamingSession({
        callId,
        languageCodes: lockEnglish ? ['en'] : null,
        prompt: buildSttPrompt({
          language: lockEnglish ? 'en' : 'hinglish',
          tenantName: callLog.tenant?.name,
          recipientName: callLog.recipientName,
        }),
        agentContext: greeting, // the caller's first words are a reply to the greeting
      });
      session.stt = stt;

      let bargeLatched = false; // one barge-in per caller utterance
      stt.on('speech_started', () => {
        session.lastCallerActivityAt = Date.now();
      });

      stt.on('partial', (turnInfo) => {
        session.lastCallerActivityAt = Date.now();
        if (!BARGE_IN_ON_PARTIAL || session.closing || session.finishing || bargeLatched) return;
        if (!(isAiAudible() || session.isProcessing)) return;
        if (isClearBargeIn(turnInfo, false)) {
          bargeLatched = true;
          triggerBargeIn();
        }
      });

      stt.on('final', (turnInfo) => {
        session.lastCallerActivityAt = Date.now();
        const alreadyCut = bargeLatched; // the partial-transcript barge-in already stopped the AI for this utterance
        bargeLatched = false; // utterance finished: allow the next interruption
        const text = turnInfo.text;
        if (!text || !/[\p{L}\p{N}]/u.test(text)) return; // empty / punctuation-only final: ignore

        if (session.closing || session.finishing) {
          // call is over / wrapping up: keep the words in the transcript, but do not trigger an AI reply
          session.transcript.push({ role: 'user', text, ts: new Date().toISOString() });
          return;
        }

        // Voicemail / IVR / "not reachable" recording: do not hold a conversation with a machine
        if (Date.now() - session.startedAt < MACHINE_WINDOW_MS && looksLikeMachine(text)) {
          console.log(`[Plivo][${callId}] voicemail / automated message detected: "${text}"`);
          session.transcript.push({ role: 'user', text, ts: new Date().toISOString() });
          triggerBargeIn();
          doEndCall('Voicemail / automated message detected').catch(() => {});
          return;
        }

        const aiBusy = isAiAudible() || session.isProcessing;

        // While AI is speaking or thinking: ignore backchannels, background noise, and soft mumbles.
        if (aiBusy && !alreadyCut) {
          if (realWords(text).length === 0) {
            session.transcript.push({ role: 'user', text, ts: new Date().toISOString() });
            console.log(`[Plivo][${callId}] backchannel ignored: "${text}"`);
            return;
          }
          if (!isClearBargeIn(turnInfo, true)) {
            const confStr = turnInfo.avgConfidence == null ? 'n/a' : turnInfo.avgConfidence.toFixed(2);
            console.log(
              `[Plivo][${callId}] ignored noisy/mumble barge-in (conf=${confStr}, loud=${hasLoudSpeech()}, voice=${session.recentHpDb.toFixed(0)} dBFS, floor=${session.lastFloorDb.toFixed(0)} dBFS): "${text}"`
            );
            return;
          }
          triggerBargeIn();
        }

        // While AI is silent: drop ultra-low-confidence 1-word noise artifacts that had no foreground speech.
        if (
          !aiBusy &&
          !hasForegroundSpeech() &&
          realWords(text).length <= 1 &&
          turnInfo.avgConfidence != null &&
          turnInfo.avgConfidence < SILENT_NOISE_DROP_CONF
        ) {
          console.log(
            `[Plivo][${callId}] dropped silent-line noise (conf=${turnInfo.avgConfidence.toFixed(2)}): "${text}"`
          );
          return;
        }

        processCallerTurn(text, turnInfo).catch((e) => console.error('[Plivo Turn Error]:', e));
      });

      stt.on('failed', async ({ reason }) => {
        // The AI can no longer hear the caller. Say so once instead of leaving dead air.
        console.error(`[Plivo][${callId}] STT unavailable (${reason})`);
        if (session.sttDown || session.closing) return;
        session.sttDown = true;
        triggerBargeIn();
        await speakText(STT_DOWN_APOLOGY[session.liveLang] || STT_DOWN_APOLOGY.hi).catch(() => {});
      });

      stt.start();

      // ----- WebSocket lifecycle -----
      ws.on('close', async () => {
        const s = plivoSessions.get(callId);
        if (!s) return;
        plivoSessions.delete(callId);
        s.closing = true;
        s.timers.forEach(clearTimeout);

        // Terminate the STT session and WAIT for its final turn: if the caller hung up mid-sentence,
        // that last (formatted) transcript is delivered during Terminate. Also stops STT billing.
        const summary = await stt.terminate().catch(() => null);
        const sttSeconds = summary?.sessionSeconds ?? Math.round((Date.now() - s.startedAt) / 1000);
        s.cost.stt = estimateSttCostInr(sttSeconds);
        s.totalCostInr += s.cost.stt;

        const durationSec = Math.max(1, Math.round((Date.now() - s.startedAt) / 1000));
        await prisma.outreachCallLog
          .update({
            where: { id: callId },
            data: {
              status: 'COMPLETED',
              durationSec,
              transcript: s.transcript,
              ...(s.endReason && { notes: s.endReason }),
              // increment, not set: the Plivo telephony cost may already have been added by the hangup callback
              estimatedCostInr: { increment: Number(s.totalCostInr.toFixed(6)) },
              costBreakdown: { llm: Number(s.cost.llm.toFixed(6)), tts: Number(s.cost.tts.toFixed(6)), stt: Number(s.cost.stt.toFixed(6)) },
            },
          })
          .catch(() => {});
      });

      let loggedFirstFrame = false;
      const processAudio = createAudioProcessor();

      ws.on('message', async (raw) => {
        try {
          const msg = JSON.parse(raw.toString());

          if (msg.event === 'start') {
            session.streamId = msg.start?.streamId || msg.streamId || null;
            // Optional timers from the agent settings (clock starts when the call connects)
            if (maxCallDurationSec) {
              session.timers.push(setTimeout(() => runTimedAction('end').catch((e) => console.error('[Plivo Timed Action Error]:', e)), maxCallDurationSec * 1000));
            }
            if (transferAfterSec) {
              session.timers.push(setTimeout(() => runTimedAction('transfer').catch((e) => console.error('[Plivo Timed Action Error]:', e)), transferAfterSec * 1000));
            }
            if (greeting) await speakText(greeting);
            else await speakGeneratedOpening();
            armOpeningRepeat();
          }

          if (msg.event === 'media' && msg.media?.payload) {
            const pcm = Buffer.from(msg.media.payload, 'base64');
            if (!loggedFirstFrame) {
              loggedFirstFrame = true;
              console.log(`[Plivo][${callId}] first media frame: ${pcm.length} bytes (${bytesToMs(pcm.length)}ms)`);
            }

            // 8 kHz s16le -> high-pass + gentle quiet-caller boost -> AssemblyAI
            const { pcm: conditioned, rawDb, hpDb, floorDb, isSpeech } = processAudio(pcm);
            const frameMs = bytesToMs(pcm.length);
            session.lastFloorDb = floorDb;
            session.recentHpDb =
              hpDb > session.recentHpDb
                ? hpDb
                : Math.max(-100, session.recentHpDb - frameMs * 0.015);
            if (isSpeech) session.lastSpeechAudioAt = Date.now();
            if (isSpeech && hpDb >= BARGE_IN_MIN_DB) session.lastLoudSpeechAt = Date.now();
            stt.sendAudio(conditioned);

            // level meter (read-only on raw input): frames quieter than -55 dBFS are line silence
            if (rawDb > -55) {
              if (rawDb > level.peak) level.peak = rawDb;
              level.sum += rawDb;
              level.n += 1;
            }
          }

          if (msg.event === 'stop') {
            ws.close();
          }
        } catch (err) {
          console.error('[Plivo WS Message Error]:', err);
        }
      });
    } catch (err) {
      console.error('[Plivo WS Connection Error]:', err);
      ws.close();
    }
  });
};