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
// TUNABLES (override from .env if needed)
// ============================================================================
const num = (v, d) => (Number.isFinite(Number(v)) && v !== undefined && v !== '' ? Number(v) : d);

// Agent language setting -> 'en' | 'hinglish'. Accepts whatever was saved ("en", "English", "en-IN", "hinglish", "Hindi", "hi"...).
const EN_VALUES = ['en', 'eng', 'english'];
const HINGLISH_VALUES = ['hinglish', 'hindi', 'hi', 'hin', 'hindi-english'];
const normalizeAgentLang = (v) => {
  const s = String(v || '').trim().toLowerCase();
  if (EN_VALUES.includes(s) || s.startsWith('en-') || s.startsWith('en_')) return 'en';
  if (HINGLISH_VALUES.includes(s) || s.startsWith('hi-') || s.startsWith('hi_')) return 'hinglish';
  return 'hinglish'; // unknown or empty value: Hinglish is the default mode
};

const MAX_SENTENCES = num(process.env.REPLY_MAX_SENTENCES, 5); // safety cap only; the agent script decides the real length
const OPENING_REPEAT_AFTER_MS = num(process.env.OPENING_REPEAT_AFTER_SEC, 5) * 1000; // silence after the opening line before it is said again (0 = off)
const OPENING_MAX_REPEATS = num(process.env.OPENING_MAX_REPEATS, 1);
const BACKCHANNEL_IGNORE_MS = num(process.env.BACKCHANNEL_IGNORE_MS, 1500); // a lone "haan"/"ok" is only ignored while this much AI speech is still left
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
- The caller's text comes from automatic phone speech-to-text, and real people do not speak in perfect sentences: expect short, partial, informal or slightly garbled replies. Interpret them using your last question:
  - A short reply right after your question, such as "okay", "haan", "ji", "yes", "sure", "theek hai", "hmm", means YES / go ahead. "no", "nahi", "not now", "abhi nahi" means NO. (If your question offered a choice, or asked for a detail such as a name, number, place, budget, date or time, such a reply is NOT the answer: ask for it again.)
  - "huh?", "what?", "sorry?", "pardon", "kya?", "hello?", "can you repeat" mean they did not catch you: repeat your last question once, shorter and in your own words. Do NOT restart your introduction and do NOT say your earlier lines again.
  - If the words are slightly wrong but one meaning clearly fits your question, go with that meaning.
  - If the words are unrelated to the call (background TV or noise, random phrases such as "next video"), ignore them and politely repeat your last question. But "thank you" or "bye" while the conversation is finishing is a normal goodbye: close politely.
  - Guess the caller's INTENT, never invent FACTS: do not make up names, numbers, budgets, places, dates or times. If a detail is unclear, ask for just that detail again.
  - Ask the caller to repeat only when no reasonable meaning fits.
- The opening greeting has already been spoken (it is the first assistant message). Do not repeat anything you have already said earlier in the call.
- Never say or suggest that there is a network, connection, line, signal or technical problem, and never blame the phone line. If you did not understand the caller, simply and politely ask them to repeat.`;

// The agent "language" setting decides the language the call STARTS in and stays in. The prompt can change it later,
// only when it explicitly says to (e.g. follow the caller's language).
const buildLanguageRules = (lang) => {
  const en = lang === 'en';
  const start = en ? 'ENGLISH' : 'HINGLISH (natural Hindi + English mixed, the way many Indians speak)';
  return `

[LANGUAGE]
- This agent's language setting is ${start}.
- START in ${start}: your first reply, and every reply after it, must be in ${start}, whatever language the examples or wording inside the agent instructions are written in.
- Change language ONLY if the agent instructions above explicitly tell you to (for example "follow the caller's language" or "switch to Hindi if the caller speaks Hindi"), and only after the caller has clearly spoken a full sentence in that other language. A greeting, "hello", "haan", "ok" or a single word does not count as switching.
- If the agent instructions do not explicitly allow changing language, stay in ${start} for the whole call.${en ? '\n- English means English only: plain English words in English letters. No Hindi words, no Devanagari.' : ''}`;
};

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

// ----- barge-in filter -----
// Short acknowledgements ("haan", "hmm", "ok", "ji"...) must NOT make the AI stop talking.
// The AI is only interrupted when the caller says at least BARGE_IN_MIN_WORDS real words.
const BACKCHANNEL = new Set([
  'haan', 'han', 'ha', 'haa', 'hmm', 'hm', 'hmmm', 'mm', 'mhm', 'ok', 'okay', 'accha', 'acha', 'achha',
  'theek', 'thik', 'ji', 'jee', 'yes', 'yeah', 'yep', 'right', 'sure', 'hello', 'oh', 'uh', 'um', 'ah',
  'हाँ', 'हां', 'हम्म', 'जी', 'ठीक', 'अच्छा', 'ओके', 'हैलो', 'हेलो', 'हूँ', 'हम', 'ओह', 'अच्छा',
  // greetings: a caller saying "namaste" while the AI is talking is a pleasantry, not a new turn
  'namaste', 'namaskar', 'namashkar', 'hi', 'hii', 'hey', 'hlo', 'नमस्ते', 'नमस्कार', 'हाय', 'हेल्लो',
]);
const BARGE_IN_MIN_WORDS = Math.max(1, Number(process.env.BARGE_IN_MIN_WORDS) || 2);
// Loudness of one 16-bit PCM frame in dBFS (0 = full scale, about -90 = digital silence). Diagnostics only: the audio
// itself is never modified.
const frameDbfs = (pcm) => {
  const n = pcm.length >> 1;
  if (!n) return -100;
  let sum = 0;
  for (let i = 0; i < n; i++) {
    const v = pcm.readInt16LE(i << 1);
    sum += v * v;
  }
  const rms = Math.sqrt(sum / n);
  return rms > 0 ? 20 * Math.log10(rms / 32768) : -100;
};

// ----------------------------------------------------------------------------
// QUIET-CALLER BOOST (applied only to the audio sent to the speech-to-text, never to what the caller hears/records)
// Phone callers who speak softly reach the STT at a very low level and get mis-transcribed. This lifts quiet speech
// toward a normal level and leaves everything else alone:
//   - never lowers volume (gain >= 1), never boosts above MAX_GAIN, hard-clips protected
//   - line noise is not boosted: only frames clearly above the tracked noise floor count as speech
//   - gain changes smoothly, so there is no pumping
// Kill switch: STT_AUTO_GAIN=false
// ----------------------------------------------------------------------------
const AUTO_GAIN = process.env.STT_AUTO_GAIN !== 'false';
const GAIN_TARGET_DB = -24; // loudness a normal caller reaches
const GAIN_MAX = 5; // about +14 dB
const createQuietGain = () => {
  let gain = 1;
  let floorDb = -60; // running estimate of the line's noise level
  return (pcm) => {
    if (!AUTO_GAIN) return pcm;
    const db = frameDbfs(pcm);

    // noise floor: drops to quiet frames immediately, creeps up slowly
    floorDb = db < floorDb ? db : floorDb + (db - floorDb) * 0.001;
    floorDb = Math.min(-45, Math.max(-70, floorDb));

    const isSpeech = db > -52 && db > floorDb + 12;
    if (isSpeech) {
      const want = Math.min(GAIN_MAX, Math.max(1, 10 ** ((GAIN_TARGET_DB - db) / 20)));
      gain += (want - gain) * (want < gain ? 0.6 : 0.3); // come down fast, go up smoothly
    } else {
      gain = Math.max(1, gain * 0.8); // back to unity quickly, so noise is never carried along
    }
    if (gain < 1.05) return pcm;

    const out = Buffer.allocUnsafe(pcm.length);
    const n = pcm.length >> 1;
    for (let i = 0; i < n; i++) {
      const v = Math.round(pcm.readInt16LE(i << 1) * gain);
      out.writeInt16LE(v > 32767 ? 32767 : v < -32768 ? -32768 : v, i << 1);
    }
    return out;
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

const bytesToMs = (bytes) => bytes / 16; // 8kHz * 16-bit mono = 16 bytes per ms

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
      const agentLang = normalizeAgentLang(callLog.agent?.language);
      console.log(`[Plivo][${callId}] agent language setting: "${callLog.agent?.language}" -> ${agentLang}`);
      const systemPrompt =
        basePrompt +
        VOICE_RULES +
        buildLanguageRules(agentLang) +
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
        sttLanguage: agentLang === 'en' ? 'en' : 'hi',
        liveLang: agentLang === 'en' ? 'en' : 'hi', // updated from what the agent actually speaks
        messages: [{ role: 'system', content: systemPrompt }],
        transcript: [],
        totalCostInr: 0,
        sttNote: '', // per-turn hint when the last transcript looks unreliable
        lastCallerActivityAt: 0, // last time the caller was heard talking (speech start / partial / final)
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
          session.endReason = `Transferred to ${transferNumber} (${reason})`;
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
            ? `level peak ${level.peak.toFixed(0)} dBFS, avg ${(level.sum / level.n).toFixed(0)} dBFS`
            : 'level no audible audio';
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
          // The caller said exactly the same real words as last turn (e.g. a place name heard as "See scheme" three
          // times): asking the same question the same way again will not help. Short answers like "haan" / "yes" / "ok"
          // are NOT checked: people legitimately repeat those.
          const norm = userText.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim();
          const repeated = !!norm && norm === session.lastCallerNorm && realWords(userText).length > 0;
          session.lastCallerNorm = norm;
          session.sttNote = repeated
            ? '[NOTE] The caller said exactly the same words as in their previous message. Do not ask the question the same way again: ask them to say it differently or spell it out. Do not mention any network, line or technical problem.'
            : lowConf
              ? '[NOTE] The last caller message may be unclear or cut off. Use your last question to work out the most likely meaning and continue if one meaning fits; if none fits, politely ask them to repeat. Do not invent details, and do not mention any network, line or technical problem.'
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
      const lockEnglish = process.env.STT_LOCK_LANGUAGE === 'true' && agentLang === 'en';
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

      // Caller started talking. AssemblyAI only emits this once the model has produced real words
      // (noise alone does not trigger it), which the docs call a reliable barge-in signal.
      // It no longer stops the AI by itself: a lone "haan"/"hmm" should not kill the AI mid-sentence.
      // Barge-in now happens on the partial transcript, once the caller has said real words (see below).
      let bargeLatched = false; // one barge-in per caller utterance
      stt.on('speech_started', () => {
        session.lastCallerActivityAt = Date.now();
      });

      stt.on('partial', (turnInfo) => {
        session.lastCallerActivityAt = Date.now();
        if (session.closing || session.finishing || bargeLatched) return;
        if (!(isAiAudible() || session.isProcessing)) return;
        if (realWords(turnInfo.text).length >= BARGE_IN_MIN_WORDS) {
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

        // A backchannel / pleasantry ("hmm", "haan", "ok", "namaste") is ignored ONLY while the AI is clearly in the middle
        // of speaking (more than ~1.5 s of its audio still to play). Anything said near the end of the AI's sentence, or
        // after it, is the caller's ANSWER ("haan", "yes", "theek hai") and must reach the AI. Previously such answers were
        // dropped (they only appeared in the saved transcript), so the AI heard nothing, repeated itself, and when the caller
        // said "hello?" it blamed the line.
        const aiTalking = session.playingUntil - Date.now() > BACKCHANNEL_IGNORE_MS || session.pendingSpeech > 0;
        if (realWords(text).length === 0 && aiTalking) {
          session.transcript.push({ role: 'user', text, ts: new Date().toISOString() });
          console.log(`[Plivo][${callId}] backchannel ignored: "${text}"`);
          return;
        }

        // Real caller speech while the AI is talking or generating: stop the old reply FIRST. Previously a one-word
        // final (e.g. "Namaste") did not cut the old reply but still started a NEW one, so replies stacked up and
        // the AI kept talking over the caller and re-asking different versions of the same question.
        if (aiBusy && !alreadyCut) triggerBargeIn();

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
        s.totalCostInr += estimateSttCostInr(sttSeconds);

        const durationSec = Math.max(1, Math.round((Date.now() - s.startedAt) / 1000));
        await prisma.outreachCallLog
          .update({
            where: { id: callId },
            data: {
              status: 'COMPLETED',
              durationSec,
              transcript: s.transcript,
              ...(s.endReason && { notes: s.endReason }),
              estimatedCostInr: Number(s.totalCostInr.toFixed(6)),
            },
          })
          .catch(() => {});
      });

      let loggedFirstFrame = false;
      const quietGain = createQuietGain();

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
            // 8 kHz s16le to AssemblyAI. Only quiet speech is lifted (see createQuietGain); loud/normal audio is untouched.
            stt.sendAudio(quietGain(pcm));
            // level meter (read-only): frames quieter than -55 dBFS are line silence and are not counted
            const db = frameDbfs(pcm);
            if (db > -55) {
              if (db > level.peak) level.peak = db;
              level.sum += db;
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