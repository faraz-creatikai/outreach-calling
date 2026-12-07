import { URL } from 'url';
import prisma from '../config/prisma.js';
import { transcribeAudioBuffer, preprocessPcm8kToWav16k } from '../services/stt.service.js';
import { generateReplyStream } from '../services/llm.service.js';
import { synthesizeSpeech } from '../services/tts.service.js';

const plivoSessions = new Map();

// ============================================================================
// TUNABLES (override from .env if needed)
// ============================================================================
const num = (v, d) => (Number.isFinite(Number(v)) && v !== undefined && v !== '' ? Number(v) : d);

const ENDPOINT_MS = num(process.env.VAD_ENDPOINT_MS, 550); // silence that ends the caller's turn
const PREROLL_MS = 300; // audio kept from BEFORE speech is detected (soft word starts)
const START_VOICED_MS = num(process.env.VAD_START_MS, 60); // voiced audio needed to start a turn
const BARGE_VOICED_MS = num(process.env.VAD_BARGE_MS, 100); // voiced audio needed to interrupt the AI
const MIN_SPEECH_MS = 160; // ignore blips shorter than this
const MAX_UTTERANCE_MS = 15000;
const KEEP_TAIL_MS = 250; // silence left on the end of the clip sent to STT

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

const REPROMPT = {
  hi: 'Sorry, aapki awaaz thodi clear nahi aayi. Kya aap ek baar phir bol sakte hain?',
  en: "Sorry, I couldn't hear that clearly. Could you please say it once more?",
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

const getFrameRms = (pcmChunk) => {
  const samples = Math.floor(pcmChunk.length / 2);
  if (!samples) return 0;
  let sumSq = 0;
  for (let i = 0; i < samples; i++) {
    const s = pcmChunk.readInt16LE(i * 2);
    sumSq += s * s;
  }
  return Math.sqrt(sumSq / samples);
};

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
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
        sttLanguage: callLog.agent?.language === 'en' ? 'en' : 'hi',
        messages: [{ role: 'system', content: systemPrompt }],
        transcript: [],
        totalCostInr: 0,

        // --- adaptive VAD state ---
        noiseFloor: 50,
        preroll: [],
        prerollMs: 0,
        speaking: false,
        voicedRunMs: 0,
        voicedMs: 0,
        silenceMs: 0,
        speechChunks: [],
        speechMs: 0,

        // --- turn / playback state ---
        pendingSpeech: 0, // sentences queued for TTS/playback but not yet sent
        playingUntil: 0, // wall-clock time when audio already sent to Plivo finishes playing
        isProcessing: false,
        turn: 0,
        speechGeneration: 0, // Increments on barge-in to cancel stale LLM/TTS output
        emptyStreak: 0,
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

      // ----- one caller turn: STT -> LLM (streaming) -> TTS (per sentence) -----
      const processCallerUtterance = async (pcmBuffer, voicedMs) => {
        if (voicedMs < MIN_SPEECH_MS || pcmBuffer.length < 2400) return;

        const turn = ++session.turn;
        const gen = session.speechGeneration;
        session.isProcessing = true;
        const t0 = Date.now();

        try {
          const stt = await transcribeAudioBuffer({
            audioBuffer: preprocessPcm8kToWav16k(pcmBuffer),
            filename: 'caller.wav',
            mimeType: 'audio/wav',
            language: session.sttLanguage,
          });

          const userText = stt.text?.trim();
          const tStt = Date.now() - t0;
          console.log(`[Plivo STT][${callId}] (${tStt}ms, ${Math.round(voicedMs)}ms voiced):`, userText || '(empty)');
          if (gen !== session.speechGeneration) return;

          if (!userText) {
            session.emptyStreak += 1;
            // Caller clearly spoke for a while but nothing was understood -> ask once, politely
            if (voicedMs >= 700 && session.emptyStreak === 1) {
              await speakText(REPROMPT[session.sttLanguage] || REPROMPT.hi);
            }
            return;
          }
          session.emptyStreak = 0;
          addUserText(userText);

          const speaker = createSpeaker(gen);
          let pending = '';
          let stopQueueing = false;
          let firstSentenceAt = 0;

          const queueSentence = (s) => {
            if (stopQueueing || !s) return;
            if (!firstSentenceAt) {
              firstSentenceAt = Date.now();
              console.log(`[Plivo][${callId}] first sentence ready ${firstSentenceAt - t0}ms after caller stopped`);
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

      // ----- WebSocket lifecycle -----
      ws.on('close', async () => {
        const s = plivoSessions.get(callId);
        if (!s) return;
        plivoSessions.delete(callId);

        // Caller hung up mid-sentence: still transcribe it so the transcript is complete (no AI reply)
        if (s.speaking && s.voicedMs >= MIN_SPEECH_MS) {
          try {
            const stt = await transcribeAudioBuffer({
              audioBuffer: preprocessPcm8kToWav16k(Buffer.concat(s.speechChunks)),
              filename: 'caller.wav',
              mimeType: 'audio/wav',
              language: s.sttLanguage,
            });
            if (stt.text?.trim()) {
              s.transcript.push({ role: 'user', text: stt.text.trim(), ts: new Date().toISOString() });
            }
          } catch {
            /* ignore */
          }
        }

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

      const finishUtterance = () => {
        const chunks = session.speechChunks;
        const silenceMs = session.silenceMs;
        const voicedMs = session.voicedMs;

        // trim trailing silence down to a short natural tail
        let buf = Buffer.concat(chunks);
        const trimMs = silenceMs - KEEP_TAIL_MS;
        if (trimMs > 0) buf = buf.subarray(0, Math.max(0, buf.length - Math.floor(trimMs * 16)));

        session.speaking = false;
        session.speechChunks = [];
        session.speechMs = 0;
        session.silenceMs = 0;
        session.voicedMs = 0;
        session.voicedRunMs = 0;

        processCallerUtterance(buf, voicedMs).catch((e) => console.error('[Plivo Utterance Error]:', e));
      };

      const handleMediaFrame = (pcmChunk) => {
        const ms = bytesToMs(pcmChunk.length);
        if (!ms) return;
        const rms = getFrameRms(pcmChunk);
        const audible = isAiAudible();

        // Adaptive thresholds: follow the line's noise floor so QUIET callers are still detected,
        // and use hysteresis (lower "keep" threshold) so soft word endings are not chopped.
        const startThr = clamp(session.noiseFloor * 2.6, 70, 500) * (audible ? 1.4 : 1);
        const keepThr = clamp(session.noiseFloor * 1.7, 50, 350);
        const voiced = rms > (session.speaking ? keepThr : startThr);

        if (!session.speaking) {
          // learn the noise floor from non-voice frames
          if (!voiced) session.noiseFloor = clamp(session.noiseFloor * 0.97 + rms * 0.03, 15, 300);

          session.preroll.push(pcmChunk);
          session.prerollMs += ms;
          while (session.prerollMs > PREROLL_MS && session.preroll.length > 1) {
            session.prerollMs -= bytesToMs(session.preroll.shift().length);
          }

          session.voicedRunMs = voiced ? session.voicedRunMs + ms : Math.max(0, session.voicedRunMs - ms);

          const needed = audible || session.isProcessing ? BARGE_VOICED_MS : START_VOICED_MS;
          if (session.voicedRunMs >= needed) {
            session.speaking = true;
            session.speechChunks = [...session.preroll];
            session.speechMs = session.prerollMs;
            session.voicedMs = session.voicedRunMs;
            session.silenceMs = 0;
            session.preroll = [];
            session.prerollMs = 0;

            // Caller started talking while AI was talking/thinking -> stop AI immediately
            if (audible || session.isProcessing) triggerBargeIn();
          }
          return;
        }

        // currently capturing the caller's turn
        session.speechChunks.push(pcmChunk);
        session.speechMs += ms;
        if (voiced) {
          session.voicedMs += ms;
          session.silenceMs = 0;
        } else {
          session.silenceMs += ms;
        }

        if (session.silenceMs >= ENDPOINT_MS || session.speechMs >= MAX_UTTERANCE_MS) {
          finishUtterance();
        }
      };

      ws.on('message', async (raw) => {
        try {
          const msg = JSON.parse(raw.toString());

          if (msg.event === 'start') {
            session.streamId = msg.start?.streamId || msg.streamId || null;
            await speakText(greeting);
          }

          if (msg.event === 'media' && msg.media?.payload) {
            handleMediaFrame(Buffer.from(msg.media.payload, 'base64'));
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
