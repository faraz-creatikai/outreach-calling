import { URL } from 'url';
import prisma from '../config/prisma.js';
import { createStreamingStt } from '../services/stt-stream.service.js';
import { hangupPlivoCall, transferPlivoCall } from '../services/plivo.service.js';
import { pendingTransfers } from '../services/transferState.js';
import { generateReply, generateReplyStream } from '../services/llm.service.js';
import { keysFrom } from '../services/tenantKeys.service.js';
import { synthesizeSpeech, toSpeakable } from '../services/tts.service.js';
import { emptyUnits, addLlmUnits } from '../config/pricing.js';
import { buildLeadBlock, fillGreeting, cleanLeadContext } from '../services/leadContext.service.js';
import { classifyLine, createToneDetector, LINE_JUDGE_PROMPT } from '../services/lineState.service.js';

const plivoSessions = new Map();

// ============================================================================
// TUNABLES (override from .env if needed)
// ============================================================================
const num = (v, d) => (Number.isFinite(Number(v)) && v !== undefined && v !== '' ? Number(v) : d);

const MAX_SENTENCES = num(process.env.REPLY_MAX_SENTENCES, 5); // safety cap only; the agent script decides the real length
const OPENING_REPEAT_AFTER_MS = num(process.env.OPENING_REPEAT_AFTER_SEC, 5) * 1000; // silence after the opening line before it is said again (0 = off)
const OPENING_MAX_REPEATS = num(process.env.OPENING_MAX_REPEATS, 1);
const LOW_CONFIDENCE = num(process.env.STT_LOW_CONFIDENCE, 0.6); // below this the LLM is told the transcript may be wrong
const STOP_AFTER_QUESTION = process.env.STOP_AFTER_QUESTION === 'true'; // OFF by default: never cuts what the prompt wants said
const SENTENCE_MIN_CHARS = Math.max(6, num(process.env.SENTENCE_MIN_CHARS, 14)); // shorter pieces are merged with the next sentence
const HOLD_MAX_MS = num(process.env.HOLD_MAX_SEC, 45) * 1000; // hang up if nobody comes back from hold / ringing
const VOICEMAIL_WAIT_MS = num(process.env.VOICEMAIL_WAIT_SEC, 30) * 1000; // silent wait after the last recorded message
const WAIT_CAP_EXTRA_MS = 60000; // a looping recording cannot keep the call open longer than wait + this
const JUDGE_TIMEOUT_MS = 2500; // no verdict in time = treat as a person
const TONE_DETECT = process.env.RING_TONE_DETECT !== 'false';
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
`;

//extra voice rule : - The opening greeting has already been spoken (it is the first assistant message). Avoid repeating what you have already said, unless the caller asks you to or your instructions require it.

// Language is fully decided by the tenant's prompt (which language, when to switch, how to mix languages).
// The agent "language" field is ONLY a fallback for prompts that say nothing about language.
const buildLanguageRules = (lang) => `

[LANGUAGE]
- The agent instructions above fully decide the language: which language to speak, when to switch, and how to mix languages (for example: follow the caller's language, speak only Hindi, or natural Hindi + English mixed like many Indians speak). Follow them exactly, whatever they say.
- ONLY if the instructions say nothing about language: default to ${lang === 'en' ? 'English' : 'Hinglish (Hindi + English mixed)'} and follow the language the caller speaks.


`;

/* 
- Short Indian phone cues ( add inside buildlangaugerules end ):
  * Agreement / listening ("ji", "ji haan", "haan", "achha", "theek hai", "sahi hai", "bilkul", "hmm", "ok", "boliye", "bataiye", "samjha"): the caller agrees or is listening—acknowledge smoothly and move to the next step of your script.
  * Hesitation / thinking ("achha...", "dekhte hain", "soch ke batata hoon", "puch ke bataunga", "shayad", "baad mein"): the caller is unsure or needs time—handle politely without pushing too hard.
  * Disagreement / refusal / stop ("nahi", "na", "nahi chahiye", "interest nahi", "rehne do", "mat karo", "galat", "busy hoon", "ruko", "baad mein call karna", "no", "not interested"): respect it immediately—either ask for a callback time or wrap up politely.

*/

const ACCURACY_RULES = `

[AUTOMATED MESSAGES]
- If the "caller" is clearly a recorded or automated message (voicemail, call screening that asks for a name and reason, "not reachable", "leave a message", beep, IVR menu) and not a person, do not talk to it: reply with only [WAIT] (a person may still pick up).
- If it is a hold or please-wait announcement, a caller tune or song lyrics (the person may still come back), reply with only [WAIT].`;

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
const CONTROL_RE = /\[\s*(END_CALL|TRANSFER_CALL|WAIT)\s*\]/gi;
const stripControl = (text) => {
  let action = null;
  const clean = text.replace(CONTROL_RE, (_, t) => {
    const token = t.toUpperCase();
    if (token === 'TRANSFER_CALL') action = 'TRANSFER';
    else if (!action) action = token === 'WAIT' ? 'WAIT' : 'END';
    return '';
  });
  return { text: clean, action };
};

const buildControlRules = ({ hasTransfer }) => `

[CALL CONTROL]
- Every turn you can see [CALL CLOCK] with the elapsed call time. If the script gives a time limit or says when to end the call, follow it using that clock.
- To END the call: say your polite closing line, then put the exact token [END_CALL] at the very end of that same reply. Use it only when the call is really finished (goal done, caller not interested or asks to stop, or the script's time is reached).
${hasTransfer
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
// Said only if the model gave nothing twice
const NO_REPLY = {
  hi: 'जी, माफ़ कीजिए, क्या आप एक बार फिर बता सकते हैं?',
  en: 'Sorry, could you say that once more?',
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ----- barge-in filter -----
// Short acknowledgements ("haan", "hmm", "ok", "ji"...) must NOT make the AI stop talking.
// The AI is only interrupted when the caller says at least BARGE_IN_MIN_WORDS real words with clear confidence.
const BACKCHANNEL = new Set([
  // Agreement / yes / acknowledgement (Romanized Hinglish)
  'ji', 'jee', 'g', 'haan', 'han', 'ha', 'haa', 'haanji', 'hanji', 'haji',
  'accha', 'acha', 'achha', 'acchha', 'achaa', 'achhaa',
  'theek', 'thik', 'theekh', 'thk', 'sahi', 'bilkul', 'zaroor', 'jarur', 'pakka', 'done',
  'samjha', 'samajh', 'samjhi', 'samjhe', 'gaya', 'gayi',
  'boliye', 'bolo', 'bataiye', 'batao', 'suniye', 'sun', 'continue', 'go', 'ahead',
  'hmm', 'hm', 'hmmm', 'mm', 'mhm', 'uh', 'um', 'ah', 'oh', 'ohh', 'oho', 'arey', 'arre',
  // Agreement / acknowledgement (English)
  'ok', 'okay', 'k', 'kk', 'yes', 'yeah', 'yep', 'yup', 'ya', 'yah', 'right', 'sure',
  'fine', 'good', 'great', 'nice', 'cool', 'alright', 'true', 'correct', 'understood', 'noted',
  // Agreement / acknowledgement (Devanagari)
  'जी', 'हाँ', 'हां', 'हा', 'हांजी', 'हाँजी', 'हम्म', 'हम', 'हूँ', 'हुँ',
  'अच्छा', 'अछा', 'ठीक', 'सही', 'बिल्कुल', 'ज़रूर', 'जरूर', 'पक्का',
  'समझा', 'समझ', 'समझी', 'समझे', 'बोलिए', 'बोलो', 'बताइए', 'बताओ', 'सुनिए',
  'ओके', 'ओह', 'यस',
  // Pleasantries / greetings while AI is speaking
  'namaste', 'namaskar', 'namashkar', 'hello', 'hi', 'hii', 'hey', 'hlo', 'sir', 'madam', 'maam',
  'नमस्ते', 'नमस्कार', 'हैलो', 'हेलो', 'हेल्लो', 'हाय', 'सर', 'मैडम',
]);
const BARGE_IN_MIN_WORDS = Math.max(1, Number(process.env.BARGE_IN_MIN_WORDS) || 2);
const BARGE_IN_MIN_CONF = 0.55; // blocks low-confidence noise, allows normal 8 kHz Hinglish speech
const BARGE_IN_SINGLE_WORD_CONF = 0.78; // allows a crisp 1-word final like "Ruko" / "Nahi" without tripping on noise

// Used only for STT without confidence scores (Sarvam): one of these words alone stops the AI
const STOP_WORDS = new Set(['ruko', 'rukiye', 'ruk', 'stop', 'wait', 'nahi', 'nahin', 'no', 'bas', 'रुको', 'रुकिए', 'रुकिये', 'रुक', 'नहीं', 'बस', 'स्टॉप', 'वेट', 'नो']);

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
const GAIN_TARGET_DB = -20; // loudness a normal caller reaches (+4 dB boost for soft callers)
const GAIN_MAX = 6; // about +15.5 dB
const createQuietGain = () => {
  let gain = 1;
  let floorDb = -60; // running estimate of the line's noise level
  return (pcm) => {
    if (!AUTO_GAIN) return pcm;
    const db = frameDbfs(pcm);

    // noise floor: drops to quiet frames immediately, creeps up slowly
    floorDb = db < floorDb ? db : floorDb + (db - floorDb) * 0.001;
    floorDb = Math.min(-45, Math.max(-70, floorDb));

    const isSpeech = db > -58 && db > floorDb + 6;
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
  `^([\\s\\S]{${SENTENCE_MIN_CHARS},}?(?:[!?।॥]|(?<!\\.)(?<!\\b(?:Rs|No|Mr|Mrs|Ms|Dr|Sq|Ft|St|Pvt|Ltd|Sec|approx|etc|vs))\\.(?!\\.))+["')\\]]?)\\s+`,
  'i'
);
const takeSentence = (text) => {
  const m = text.match(SENTENCE_RE);
  if (m) return { sentence: m[1].trim(), rest: text.slice(m[0].length) };

  // Only force-split very long run-on text (220+ chars without punctuation) so normal sentences stay uninterrupted
  if (text.length >= 220) {
    const cut = Math.max(text.lastIndexOf(', ', 220), text.lastIndexOf(' ', 220));
    if (cut > 60) {
      return {
        sentence: text.slice(0, cut).trim(), // omit trailing comma so TTS never receives a dangling ","
        rest: text.slice(cut + 1).replace(/^[\s,]+/, ''),
      };
    }
  }
  return null;
};

const ASKS_QUESTION = /[?？]["')\]]?$/;

export const notifyMachine = (callId) => plivoSessions.get(callId)?.onMachine?.();

export const initPlivoSocket = (wss) => {
  wss.on('connection', async (ws, req) => {
    let callId = null;

    try {
      const parsedUrl = new URL(req.url, `http://${req.headers.host}`);
      callId = parsedUrl.searchParams.get('callId');
      if (!callId) return ws.close();

      const callLog = await prisma.outreachCallLog.findUnique({
        where: { id: callId },
        include: { agent: true, tenant: { include: { providerKey: true } } },
      });
      if (!callLog) return ws.close();

      const basePrompt =
        callLog.agent?.systemPrompt ||
        'You are a helpful calling assistant speaking natural conversational Hinglish.';
      const transferNumber = callLog.agent?.transferNumber || null;
      const maxCallDurationSec = callLog.agent?.maxCallDurationSec || null;
      const transferAfterSec = transferNumber ? callLog.agent?.transferAfterSec || null : null;
      // {{domain}} in the agent prompt. Only this placeholder is replaced; the rest of the prompt is left exactly as written.
      const domain = cleanLeadContext(callLog.leadContext).find((i) => i.label.toLowerCase() === 'domain')?.value;
      const filledPrompt = basePrompt.replace(/\{\{\s*domain\s*\}\}/gi, () => domain || 'आपकी website');
      const systemPrompt =
        filledPrompt +
        buildLeadBlock(callLog.leadContext) +
        VOICE_RULES +
        buildLanguageRules(callLog.agent?.language) +
        ACCURACY_RULES +
        buildControlRules({ hasTransfer: !!transferNumber });
      // The tenant's greeting is spoken exactly as written. If the greeting field is empty, the opening line is
      // generated by the LLM from the tenant's own system prompt (see speakGeneratedOpening). The fixed text below
      // is only a last-resort safety net if that generation fails, so the call is never silent.
      const greeting = fillGreeting(callLog.agent?.greetingMessage, callLog.leadContext);
      const FALLBACK_OPENING = 'Namaste! Main AI assistant bol rahi hoon, kya aap se 2 minute baat ho sakti hai?';

      const keys = keysFrom(callLog.tenant?.providerKey);
      const session = {
        keys,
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
        units: emptyUnits(), // tokens / characters / seconds behind that cost
        sttNote: '', // per-turn hint when the last transcript looks unreliable
        lastCallerActivityAt: 0, // last time the caller was heard talking (speech start / partial / final)
        lastCallerNorm: '', // previous caller transcript (normalised), to spot an STT that is stuck on one word

        stt: null, // streaming STT session, AssemblyAI or Sarvam (one per call)
        finishing: false, // a hang-up / transfer is in progress: ignore new caller turns
        endReason: null,
        timers: [],
        closing: false, // true once the call is ending: finals are only appended to the transcript
        sttDown: false,

        // --- hold / ringing ---
        holding: false, // nobody is listening: the AI stays silent until a person speaks again
        holdTimer: null,
        waitStartedAt: 0, // first moment of the current wait
        screened: false, // a call-screening assistant has been answered once
        missedOpening: false, // voicemail answered first: the person has not heard what the AI said
        lastToneAt: 0,
        heard: [], // recent caller finals: a recording is often split into several pieces
        resumeNote: '',
        humanVerdicts: 0, // after two, replies are no longer double-checked

        // --- turn / playback state ---
        pendingSpeech: 0, // sentences queued for TTS/playback but not yet sent
        playingUntil: 0, // wall-clock time when audio already sent to Plivo finishes playing
        isProcessing: false,
        turn: 0,
        speechGeneration: 0, // Increments on barge-in to cancel stale LLM/TTS output
        replySeq: 0,
        lastAssistant: { replyId: -1, index: -1 },
        held: null, // short reply heard while the agent was busy, answered when it finishes
        heldTimer: null,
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

      // ----- hold / ringing / recordings -----
      const enterHold = (why, waitMs = HOLD_MAX_MS) => {
        session.heard = [];
        if (session.closing || session.finishing) return;
        if (!session.holding) {
          session.holding = true;
          console.log(`[Plivo][${callId}] waiting (${why}) -> AI silent`);
          triggerBargeIn(); // stop speaking and cancel any reply still being generated
        }
        // every new recorded message / ring restarts the wait, up to a hard cap
        if (!session.waitStartedAt) session.waitStartedAt = Date.now();
        const capLeft = session.waitStartedAt + waitMs + WAIT_CAP_EXTRA_MS - Date.now();
        clearTimeout(session.holdTimer);
        session.holdTimer = setTimeout(() => {
          if (session.holding) doEndCall(`No person on the line: ${why}`).catch(() => { });
        }, Math.max(0, Math.min(waitMs, capLeft)));
        session.timers.push(session.holdTimer);
      };

      const waitForPerson = (why) => {
        if (!session.messages.some((m) => m.role === 'user')) session.missedOpening = true;
        enterHold(why, VOICEMAIL_WAIT_MS);
      };
      // used by Plivo machine detection; ignored once a conversation is under way
      session.onMachine = () => { if (session.turn === 0) waitForPerson('Plivo detected voicemail'); };

      const exitHold = () => {
        session.holding = false;
        clearTimeout(session.holdTimer);
        session.resumeNote = '[LINE] The call was just waiting on voicemail, hold or ringing. If the latest words are still a recording, reply with only [WAIT]. If a real person is speaking, '
          + (session.missedOpening
            ? 'they did not hear anything you said earlier: greet them and give your opening again, even though it is in the history.'
            : 'check they are there and continue where you left off.');
        console.log(`[Plivo][${callId}] speech heard -> resuming`);
      };

      // Call screening: answer once with who is calling (this is what the person sees), then stay silent
      const onScreening = (text, isFinal) => {
        waitForPerson('call screening');
        if (!isFinal || session.screened) return;
        session.screened = true;
        session.missedOpening = true;
        console.log(`[Plivo][${callId}] call screening detected: "${text}"`);
        const intro = process.env.SCREENING_MESSAGE || greeting || FALLBACK_OPENING;
        speakText(intro).catch((e) => console.error('[Plivo Screening Error]:', e.message || e));
      };

      // Ask the model whether this was a person, a screening assistant or a recording
      const judgeLine = async (text) => {
        let timer;
        try {
          const res = await Promise.race([
            generateReply({
              apiKey: session.keys.sarvam,
              model: session.llmModel,
              temperature: 0,
              maxTokens: 10,
              messages: [{ role: 'system', content: LINE_JUDGE_PROMPT }, { role: 'user', content: text }],
            }),
            new Promise((r) => { timer = setTimeout(() => r(null), JUDGE_TIMEOUT_MS); }),
          ]);
          if (!res) return 'HUMAN';
          session.totalCostInr += res.costInr || 0;
          session.cost.llm += res.costInr || 0;
          addLlmUnits(session.units, res);
          return /SCREENER|MACHINE/.exec(String(res.text).toUpperCase())?.[0] || 'HUMAN';
        } catch (e) {
          console.error(`[Plivo][${callId}] line check failed:`, e.message || e);
          return 'HUMAN';
        } finally {
          clearTimeout(timer);
        }
      };

      // Returns true when the text came from a recording and must not be answered
      const handleRecording = (text, isFinal) => {
        const now = Date.now();
        session.heard = session.heard.filter((h) => now - h.at < 15000);
        const kind = classifyLine(text) || classifyLine([...session.heard.map((h) => h.text), text].join(' '));
        if (isFinal) session.heard.push({ text, at: now });
        if (!kind) return false;
        if (isFinal) session.transcript.push({ role: 'user', text, ts: new Date().toISOString() });
        if (kind === 'hold') {
          enterHold('hold announcement');
        } else if (kind === 'screening') {
          onScreening(text, isFinal);
        } else {
          if (isFinal) console.log(`[Plivo][${callId}] ${kind} recording detected: "${text}"`);
          waitForPerson(kind === 'voicemail' ? 'voicemail' : 'unavailable message');
        }
        return true;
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

      const addUserText = (text, saved = false) => {
        const last = session.messages[session.messages.length - 1];
        if (last?.role === 'user') last.content += ' ' + text; // caller continued after an interrupted reply
        else session.messages.push({ role: 'user', content: text });
        if (!saved) session.transcript.push({ role: 'user', text, ts: new Date().toISOString() });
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
        if (session.resumeNote) clock += `\n${session.resumeNote}`;

        // agent history
        if (session.messages.some((m) => m.role === 'assistant')) {
          clock += '\nYour earlier messages in this conversation have already been sent to the call.';
        }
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
          if (gen !== session.speechGeneration) return; // reply was already cancelled
          if (!sentence) {
            if (rawSentence && rawSentence.trim()) console.log(`[Plivo][${callId}] dropped non-speakable fragment: ${JSON.stringify(rawSentence)}`);
            return;
          }
          count += 1;
          session.pendingSpeech += 1;
          const synth = async () => {
            const out = await synthesizeSpeech({
              apiKey: session.keys.bakbak,
              text: sentence,
              voiceId: session.voiceId,
              language: session.liveLang,
              languageHint: detectSentenceLanguage(sentence),
            });
            if (!out?.audioBase64) throw new Error('empty audio');
            return out;
          };
          const ttsPromise = synth()
            .catch((err) => {
              console.error(`[Plivo TTS Error][${callId}] retrying:`, err.message || err);
              return gen === session.speechGeneration ? synth() : null;
            })
            .catch((err) => {
              console.error(`[Plivo TTS Error][${callId}] sentence NOT spoken ${JSON.stringify(sentence)}:`, err.message || err);
              return null;
            });

          chain = chain.then(async () => {
            const tts = await ttsPromise;
            if (!tts) return;
            session.totalCostInr += tts.costInr || 0;
            session.cost.tts += tts.costInr || 0;
            session.units.ttsChars += tts.charsUsed || 0;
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
            // a barge-in already reset the counter for cancelled sentences
            if (gen === session.speechGeneration) session.pendingSpeech = Math.max(0, session.pendingSpeech - 1);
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
          const opening = await generateReplyStream({
            apiKey: session.keys.sarvam,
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
          session.totalCostInr += opening.costInr || 0;
          session.cost.llm += opening.costInr || 0;
          addLlmUnits(session.units, opening);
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
            if (session.holding) {
              session.timers.push(setTimeout(armOpeningRepeat, 1500));
              return;
            }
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
        for (let attempt = 1; attempt <= 2; attempt += 1) {
          try {
            await hangupPlivoCall(await getCallUuid());
            return;
          } catch (e) {
            console.error(`[Plivo End Call Error][${callId}] attempt ${attempt}:`, e.message || e);
            if (attempt < 2) await sleep(1000);
          }
        }
        // the call is still up: keep listening instead of staying deaf
        session.finishing = false;
        session.endReason = null;
        console.error(`[Plivo][${callId}] hang up failed -> listening again`);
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
          setTimeout(() => { try { ws.close(); } catch (_) { } }, 300);
        } catch (e) {
          console.error('[Plivo Transfer Error]:', e.message || e);
          session.finishing = false; // transfer failed: stay on the call
          await speakText(HANDOFF_FAILED[session.liveLang] || HANDOFF_FAILED.hi).catch(() => { });
        }
      };

      // Timer-driven (these are the "priority" settings from the agent form)
      const runTimedAction = async (kind) => {
        if (session.closing || session.finishing) return;
        if (kind === 'transfer' && session.holding) return; // never transfer a ringing / held line to the team
        session.finishing = true; // stop reacting to the caller while we wrap up
        triggerBargeIn(); // cut whatever the AI is saying / generating
        const lang = session.liveLang;
        await speakText(kind === 'transfer' ? HANDOFF[lang] || HANDOFF.hi : FAREWELL[lang] || FAREWELL.hi).catch(() => { });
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
        session.held = null; // a newer turn replaces a held word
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
          const norm = userText.toLowerCase().replace(/[^\p{L}\p{M}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim();
          const repeated = !!norm && norm === session.lastCallerNorm;
          session.lastCallerNorm = norm;
          session.sttNote = repeated
            ? '[TRANSCRIPT WARNING] The caller said exactly the same words as in their previous message, so the speech recognition is probably failing on a word they keep saying. Do not ask the question the same way again: ask them to say it differently or spell it out.'
            : lowConf
              ? '[TRANSCRIPT WARNING] The last caller message was transcribed with LOW confidence and may be wrong or cut off. Do not guess what they meant: if it does not clearly answer your last question, say you did not catch it and ask that same question again.'
              : '';
          if (turnInfo.held) {
            session.sttNote += '\n[TIMING] The caller said this while you were still speaking, so they may only have been listening. Do not treat it as an answer to a question they had not heard yet.';
          }
          addUserText(userText, turnInfo.held);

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

          let llm = await generateReplyStream({
            apiKey: session.keys.sarvam,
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
          }).catch((e) => {
            console.error(`[Plivo][${callId}] LLM request failed:`, e.message || e);
            return { text: '', finishReason: 'error' };
          });
          session.totalCostInr += llm.costInr || 0;
          session.cost.llm += llm.costInr || 0;
          addLlmUnits(session.units, llm);

          // flush the tail (skip a sentence cut off mid-way by the token limit)
          const tailFound = stripControl(pending);
          if (tailFound.action) action = tailFound.action;
          const tail = tailFound.text.trim();
          if (tail && !stopQueueing && gen === session.speechGeneration) {
            const cutOff = llm.finishReason === 'length' && !/[.!?।]$/.test(tail) && speaker.count() > 0;
            if (!cutOff) queueSentence(tail);
          }

          if (speaker.count() === 0 && !action && gen === session.speechGeneration) {
            console.log(`[Plivo][${callId}] empty reply (finishReason=${llm.finishReason}), retrying once`);
            try {
              const retry = await generateReply({
                apiKey: session.keys.sarvam,
                messages: getContext(),
                model: session.llmModel,
                maxTokens: LLM_MAX_TOKENS,
              });
              session.totalCostInr += retry.costInr || 0;
              session.cost.llm += retry.costInr || 0;
              addLlmUnits(session.units, retry);
              llm = { ...retry, finishReason: 'retry' };
              const found = stripControl(retry.text);
              action = found.action;
              let rest = found.text.trim();
              let cut;
              while (rest && (cut = takeSentence(rest + ' '))) {
                queueSentence(cut.sentence);
                rest = cut.rest.trim();
              }
              if (gen === session.speechGeneration) queueSentence(rest);
            } catch (e) {
              console.error(`[Plivo][${callId}] LLM retry failed:`, e.message || e);
            }
            if (speaker.count() === 0 && !action && gen === session.speechGeneration) {
              queueSentence(NO_REPLY[session.liveLang] || NO_REPLY.hi);
            }
          }

          await speaker.done();
          if (speaker.count() === 0 && gen === session.speechGeneration) {
            console.log(`[Plivo][${callId}] no reply spoken (finishReason=${llm.finishReason}, action=${action}, text=${JSON.stringify(llm.text)})`);
          }
          if (speaker.count() > 0) session.resumeNote = '';

          if (action === 'WAIT') {
            if (gen === session.speechGeneration) enterHold('AI heard a recording', VOICEMAIL_WAIT_MS);
            return;
          }
          if (speaker.count() > 0 && gen === session.speechGeneration) {
            session.waitStartedAt = 0; // really talking again
            session.missedOpening = false;
          }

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

      // ----- streaming STT (provider chosen by STT_STREAM_PROVIDER) -----
      // Hinglish => no language steering (native Hindi/English code-switching; the docs warn that listing
      // several codes can make speech come out in the wrong language). English agents => ['en'].
      // The agent language is only the starting language, so STT must NOT be locked to it (otherwise a caller who
      // switches to Hindi is transcribed as English and the script's language switch never triggers).
      // Set STT_LOCK_LANGUAGE=true to restore the old lock for English agents.
      const lockEnglish = process.env.STT_LOCK_LANGUAGE === 'true' && callLog.agent?.language === 'en';
      const { stt, estimateCostInr, provider } = createStreamingStt({
        callId,
        agentLanguage: callLog.agent?.language,
        lockEnglish,
        tenantName: callLog.tenant?.name,
        recipientName: callLog.recipientName,
        greeting,
        apiKey: session.keys.sarvam,
      });
      console.log(`[Plivo][${callId}] STT provider: ${provider}`);
      const hasConfidence = stt.hasConfidence !== false;
      session.stt = stt;

      // Caller started talking (AssemblyAI: real words recognised; Sarvam: voice activity detected).
      // It does not stop the AI by itself: a lone "haan"/"hmm" should not kill the AI mid-sentence.
      // Barge-in now happens once the caller has said real words with sufficient confidence (see below).
      let bargeLatched = false; // one barge-in per caller utterance
      stt.on('speech_started', () => {
        session.lastCallerActivityAt = Date.now();
      });

      stt.on('partial', (turnInfo) => {
        session.lastCallerActivityAt = Date.now();
        if (session.closing || session.finishing) return;
        if (process.env.STT_DEBUG === 'true' && (isAiAudible() || session.isProcessing)) {
          console.log(`[Plivo][${callId}] partial while AI busy: "${turnInfo.text}"`);
        }
        if (turnInfo.text && handleRecording(turnInfo.text, false)) return;
        if (session.holding || bargeLatched) return;
        if (!(isAiAudible() || session.isProcessing)) return;

        const words = realWords(turnInfo.text);
        const conf = turnInfo.avgConfidence;
        // Stop immediately on 2+ real words with decent confidence,
        // or 3+ real words even if partial confidence is still settling/null
        const clearPartial = hasConfidence
          ? (words.length >= BARGE_IN_MIN_WORDS && conf != null && conf >= BARGE_IN_MIN_CONF) ||
          (words.length >= BARGE_IN_MIN_WORDS + 1 && (conf == null || conf >= 0.45))
          : words.length >= BARGE_IN_MIN_WORDS || words.some((w) => STOP_WORDS.has(w));

        if (clearPartial) {
          bargeLatched = true;
          triggerBargeIn();
        }
      });

      // Answer a held word once the agent has finished and the caller is quiet
      const flushHeld = () => {
        clearTimeout(session.heldTimer);
        if (!session.held || session.closing || session.finishing || session.holding) return;
        if (isAiAudible() || session.isProcessing || Date.now() - session.lastCallerActivityAt < 800) {
          session.heldTimer = setTimeout(flushHeld, 200);
          return;
        }
        const { text, turnInfo } = session.held;
        processCallerTurn(text, { ...turnInfo, held: true }).catch((e) => console.error('[Plivo Turn Error]:', e));
      };

      const onFinal = async (turnInfo, alreadyCut) => {
        const text = turnInfo.text;
        if (!text || !/[\p{L}\p{N}]/u.test(text)) return; // empty / punctuation-only final: ignore

        if (session.closing || session.finishing) {
          // call is over / wrapping up: keep the words in the transcript, but do not trigger an AI reply
          session.transcript.push({ role: 'user', text, ts: new Date().toISOString() });
          return;
        }

        // Voicemail / unreachable / hold recordings: checked for the whole call, never answered
        if (handleRecording(text, true)) return;

        // Early in the call (and while waiting) also judge by meaning. Very short replies ("hello", "haan") skip it.
        if ((session.humanVerdicts < 2 || session.holding) && text.trim().split(/\s+/).length >= 4) {
          const verdict = await judgeLine(text);
          if (session.closing || session.finishing) return;
          console.log(`[Plivo][${callId}] line check: ${verdict} "${text}"`);
          if (verdict !== 'HUMAN') {
            session.transcript.push({ role: 'user', text, ts: new Date().toISOString() });
            if (verdict === 'SCREENER') onScreening(text, true);
            else waitForPerson('recording');
            return;
          }
          session.humanVerdicts += 1;
        }

        if (session.holding) {
          // Resume only for clear speech with no tone around it (music and ring noise come through as junk text)
          const conf = turnInfo.avgConfidence;
          if (Date.now() - session.lastToneAt < 3000 || (conf != null && conf < LOW_CONFIDENCE)) {
            session.transcript.push({ role: 'user', text, ts: new Date().toISOString() });
            return;
          }
          exitHold();
        }

        const aiBusy = isAiAudible() || session.isProcessing;

        if (aiBusy || alreadyCut) {
          console.log(`[Plivo][${callId}] caller spoke while AI busy (alreadyCut=${alreadyCut}, audibleLeftMs=${Math.max(0, session.playingUntil - Date.now())}): "${text}"`);
        }

        // Only applies while AI is speaking/thinking (AI-silent listening path is untouched)
        if (aiBusy && !alreadyCut) {
          const words = realWords(text);
          const conf = turnInfo.avgConfidence;
          const isMultiWord = words.length >= BARGE_IN_MIN_WORDS && (conf == null || conf >= 0.5);
          const isClearSingleWord = hasConfidence
            ? words.length === 1 && words[0].length >= 3 && conf != null && conf >= BARGE_IN_SINGLE_WORD_CONF
            : words.length === 1 && (words[0].length >= 3 || STOP_WORDS.has(words[0]));

          const interrupts = isMultiWord || isClearSingleWord;
          // "haan" / "hello" in the last 3s of the agent's audio is the caller's answer, not background listening
          const answeringAtEnd = !session.isProcessing && session.pendingSpeech === 0 && session.playingUntil - Date.now() < 3000;

          if (!interrupts && !answeringAtEnd) {
            session.transcript.push({ role: 'user', text, ts: new Date().toISOString() });
            session.held = { text, turnInfo };
            console.log(`[Plivo][${callId}] held until the agent finishes: "${text}"`);
            flushHeld();
            return;
          }
          // an answer at the very end does not cut the sentence: the reply is queued after it
          if (interrupts) triggerBargeIn();
        }

        processCallerTurn(text, turnInfo).catch((e) => console.error('[Plivo Turn Error]:', e));
      };
      // one final at a time, in the order heard
      let finals = Promise.resolve();
      stt.on('final', (turnInfo) => {
        session.lastCallerActivityAt = Date.now();
        const alreadyCut = bargeLatched; // the partial-transcript barge-in already stopped the AI for this utterance
        bargeLatched = false; // utterance finished: allow the next interruption
        finals = finals.then(() => onFinal(turnInfo, alreadyCut)).catch((e) => console.error('[Plivo Turn Error]:', e));
      });

      stt.on('failed', async ({ reason }) => {
        // The AI can no longer hear the caller. Say so once instead of leaving dead air.
        console.error(`[Plivo][${callId}] STT unavailable (${reason})`);
        if (session.sttDown || session.closing) return;
        session.sttDown = true;
        triggerBargeIn();
        await speakText(STT_DOWN_APOLOGY[session.liveLang] || STT_DOWN_APOLOGY.hi).catch(() => { });
      });

      stt.start();

      // ----- WebSocket lifecycle -----
      ws.on('close', async () => {
        const s = plivoSessions.get(callId);
        if (!s) return;
        plivoSessions.delete(callId);
        s.closing = true;
        s.timers.forEach(clearTimeout);
        clearTimeout(s.heldTimer);

        // Terminate the STT session and WAIT for its final turn: if the caller hung up mid-sentence,
        // that last (formatted) transcript is delivered during Terminate. Also stops STT billing.
        const summary = await stt.terminate().catch(() => null);
        const sttSeconds = summary?.sessionSeconds ?? Math.round((Date.now() - s.startedAt) / 1000);
        s.cost.stt = estimateCostInr(sttSeconds);
        s.totalCostInr += s.cost.stt;
        s.units.sttSeconds = Number(sttSeconds.toFixed(2));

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
              costBreakdown: { llm: Number(s.cost.llm.toFixed(6)), tts: Number(s.cost.tts.toFixed(6)), stt: Number(s.cost.stt.toFixed(6)), units: s.units },
            },
          })
          .catch((e) => console.error(`[Plivo][${callId}] call log save failed:`, e.message));
      });

      let loggedFirstFrame = false;
      const quietGain = createQuietGain();
      const isRinging = createToneDetector();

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
            // Ringing has no words, so it is detected from the audio itself
            if (TONE_DETECT && isRinging(pcm)) {
              session.lastToneAt = Date.now();
              enterHold('ringing tone');
            }
            // 8 kHz s16le to the STT. Only quiet speech is lifted (see createQuietGain); loud/normal audio is untouched.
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