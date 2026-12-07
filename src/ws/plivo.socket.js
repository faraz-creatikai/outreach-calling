import { URL } from 'url';
import prisma from '../config/prisma.js';
import {
  AssemblyAIStreamingSession,
  buildSttPrompt,
  estimateSttCostInr,
} from '../services/assemblyai-stream.service.js';
import { generateReplyStream } from '../services/llm.service.js';
import { synthesizeSpeech } from '../services/tts.service.js';

const plivoSessions = new Map();

// ============================================================================
// TUNABLES (override from .env if needed)
// ============================================================================
const num = (v, d) => (Number.isFinite(Number(v)) && v !== undefined && v !== '' ? Number(v) : d);

const MAX_SENTENCES = num(process.env.REPLY_MAX_SENTENCES, 2); // hard cap on AI turn length
const LLM_MAX_TOKENS = num(process.env.LLM_MAX_TOKENS, 110);
const HISTORY_MESSAGES = 14; // keep prompt small = faster LLM

const VOICE_RULES = `

[LIVE PHONE CALL RULES - HIGHEST PRIORITY]
- You are speaking on a phone call. Reply in 1 short sentence, maximum 2. Keep it under 25 words total.
- Ask only ONE question at a time, then stop and wait for the caller.
- No lists, no markdown, no emojis, no long explanations, no repeating what the caller said.
- Never repeat your introduction or greeting. Answer what was asked, directly.
- Speak in the caller's language (Hinglish / Hindi / English), simple everyday words.
- If the caller says something short (haan, ok, theek hai), just continue naturally with one short line.
- If the caller wants to end the call or is not interested, politely say goodbye in one line.`;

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

// Pull one complete sentence out of streaming text (terminator must be followed by whitespace,
// so "Rs.5" or "3.5" are never split). Returns null until a full sentence is available.
const takeSentence = (text) => {
  const m = text.match(/^([\s\S]{6,}?[.!?।]+["')\]]?)\s+/);
  if (m) return { sentence: m[1].trim(), rest: text.slice(m[0].length) };

  // very long run-on text: split at a comma/space so TTS can start early
  if (text.length >= 90) {
    const cut = Math.max(text.lastIndexOf(', ', 90), text.lastIndexOf(' ', 90));
    if (cut > 30) return { sentence: text.slice(0, cut + 1).trim(), rest: text.slice(cut + 1) };
  }
  return null;
};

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
      const systemPrompt = basePrompt + VOICE_RULES;
      const greeting =
        callLog.agent?.greetingMessage ||
        'Namaste! Main AI assistant bol rahi hoon, kya aap se 2 minute baat ho sakti hai?';

      const session = {
        callId,
        streamId: null,
        startedAt: Date.now(),
        voiceId: callLog.agent?.ttsVoiceId || null,
        llmModel: callLog.agent?.llmModel || 'sarvam-105b-conversations',
        // language used for TTS + the apology line ('en' | 'hi'). STT steering is decided separately below.
        sttLanguage: callLog.agent?.language === 'en' ? 'en' : 'hi',
        messages: [{ role: 'system', content: systemPrompt }],
        transcript: [],
        totalCostInr: 0,

        stt: null, // AssemblyAI streaming session (one per call)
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
        return [sys, ...rest.slice(-HISTORY_MESSAGES)];
      };

      // ----- speaking: TTS runs in parallel per sentence, playback stays in order -----
      const createSpeaker = (gen) => {
        const replyId = ++session.replySeq;
        let chain = Promise.resolve();
        let count = 0;

        const queue = (sentence) => {
          if (!sentence) return;
          count += 1;
          session.pendingSpeech += 1;
          const ttsPromise = synthesizeSpeech({
            text: sentence,
            voiceId: session.voiceId,
            language: session.sttLanguage,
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
        let n = 0;
        while (rest && n < 3) {
          const cut = takeSentence(rest + ' ');
          if (!cut) break;
          speaker.queue(cut.sentence);
          rest = cut.rest.trim();
          n += 1;
        }
        if (rest && n < 3) speaker.queue(rest);
        await speaker.done();
      };

      // ----- one caller turn: final transcript -> LLM (streaming) -> TTS (per sentence) -----
      const processCallerTurn = async (userText, turnInfo) => {
        const turn = ++session.turn;
        const gen = session.speechGeneration;
        session.isProcessing = true;
        const t0 = Date.now(); // the final transcript has just arrived

        try {
          const conf = turnInfo.avgConfidence == null ? 'n/a' : turnInfo.avgConfidence.toFixed(2);
          console.log(`[Plivo STT][${callId}] final #${turnInfo.order} (conf ${conf}):`, userText);
          addUserText(userText);

          const speaker = createSpeaker(gen);
          let pending = '';
          let stopQueueing = false;
          let firstSentenceAt = 0;

          const queueSentence = (s) => {
            if (stopQueueing || !s) return;
            if (!firstSentenceAt) {
              firstSentenceAt = Date.now();
              console.log(`[Plivo][${callId}] first sentence ready ${firstSentenceAt - t0}ms after final transcript`);
            }
            speaker.queue(s);
            if (speaker.count() >= MAX_SENTENCES) stopQueueing = true; // keep replies short
          };

          const llm = await generateReplyStream({
            messages: getContext(),
            model: session.llmModel,
            maxTokens: LLM_MAX_TOKENS,
            shouldAbort: () => gen !== session.speechGeneration || stopQueueing,
            onDelta: (delta) => {
              if (stopQueueing || gen !== session.speechGeneration) return;
              pending += delta;
              let cut;
              while (!stopQueueing && (cut = takeSentence(pending))) {
                pending = cut.rest;
                queueSentence(cut.sentence);
              }
            },
          });
          session.totalCostInr += llm.costInr || 0;

          // flush the tail (skip a sentence cut off mid-way by the token limit)
          const tail = pending.trim();
          if (tail && !stopQueueing && gen === session.speechGeneration) {
            const cutOff = llm.finishReason === 'length' && !/[.!?।]$/.test(tail) && speaker.count() > 0;
            if (!cutOff) queueSentence(tail);
          }

          await speaker.done();
        } catch (err) {
          console.error('[Plivo Turn Error]:', err);
        } finally {
          if (session.turn === turn) session.isProcessing = false;
        }
      };

      // ----- AssemblyAI streaming STT -----
      // Hinglish => no language steering (native Hindi/English code-switching; the docs warn that listing
      // several codes can make speech come out in the wrong language). English agents => ['en'].
      const stt = new AssemblyAIStreamingSession({
        callId,
        languageCodes: callLog.agent?.language === 'en' ? ['en'] : null,
        prompt: buildSttPrompt({
          language: callLog.agent?.language === 'en' ? 'en' : 'hinglish',
          tenantName: callLog.tenant?.name,
          recipientName: callLog.recipientName,
        }),
        agentContext: greeting, // the caller's first words are a reply to the greeting
      });
      session.stt = stt;

      // Caller started talking. AssemblyAI only emits this once the model has produced real words
      // (noise alone does not trigger it), which the docs call a reliable barge-in signal.
      stt.on('speech_started', () => {
        if (session.closing) return;
        if (isAiAudible() || session.isProcessing) triggerBargeIn();
      });

      stt.on('final', (turnInfo) => {
        const text = turnInfo.text;
        if (!text || !/[\p{L}\p{N}]/u.test(text)) return; // empty / punctuation-only final: ignore

        if (session.closing) {
          // call is over: keep the words in the transcript, but do not trigger an AI reply
          session.transcript.push({ role: 'user', text, ts: new Date().toISOString() });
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
        await speakText(STT_DOWN_APOLOGY[session.sttLanguage] || STT_DOWN_APOLOGY.hi).catch(() => {});
      });

      stt.start();

      // ----- WebSocket lifecycle -----
      ws.on('close', async () => {
        const s = plivoSessions.get(callId);
        if (!s) return;
        plivoSessions.delete(callId);
        s.closing = true;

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
              estimatedCostInr: Number(s.totalCostInr.toFixed(6)),
            },
          })
          .catch(() => {});
      });

      let loggedFirstFrame = false;

      ws.on('message', async (raw) => {
        try {
          const msg = JSON.parse(raw.toString());

          if (msg.event === 'start') {
            session.streamId = msg.start?.streamId || msg.streamId || null;
            await speakText(greeting);
          }

          if (msg.event === 'media' && msg.media?.payload) {
            const pcm = Buffer.from(msg.media.payload, 'base64');
            if (!loggedFirstFrame) {
              loggedFirstFrame = true;
              console.log(`[Plivo][${callId}] first media frame: ${pcm.length} bytes (${bytesToMs(pcm.length)}ms)`);
            }
            // Raw 8 kHz s16le straight to AssemblyAI - no gain, no filter, no resampling.
            stt.sendAudio(pcm);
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