import { URL } from 'url';
import prisma from '../config/prisma.js';
import { transcribeAudioBuffer } from '../services/stt.service.js';
import { generateReply } from '../services/llm.service.js';
import { synthesizeSpeech } from '../services/tts.service.js';

const plivoSessions = new Map();

const pcm8kToWav = (pcmBuffer) => {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcmBuffer.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(8000, 24);
  header.writeUInt32LE(16000, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcmBuffer.length, 40);
  return Buffer.concat([header, pcmBuffer]);
};

const downsample24kWavTo8kPcm = (wavBase64) => {
  const wavBuf = Buffer.from(wavBase64, 'base64');
  const pcm24k = wavBuf.length > 44 ? wavBuf.subarray(44) : wavBuf;
  const totalSamples24k = Math.floor(pcm24k.length / 2);
  const totalSamples8k = Math.floor(totalSamples24k / 3);
  const pcm8k = Buffer.alloc(totalSamples8k * 2);

  for (let i = 0; i < totalSamples8k; i++) {
    const sample = pcm24k.readInt16LE(i * 3 * 2);
    pcm8k.writeInt16LE(sample, i * 2);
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

// Chunk 8kHz 16-bit PCM into ~160ms slices (2560 bytes) so Plivo can clear queue cleanly on barge-in
const CHUNK_BYTES_160MS = 320 * 2 * 4; // 2560 bytes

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

      const systemPrompt =
        callLog.agent?.systemPrompt ||
        'You are a helpful calling assistant speaking natural conversational Hinglish. Keep replies to 1-2 short sentences.';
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
        speechChunks: [],
        silentFrames: 0,
        voicedFrames: 0,
        hasSpoken: false,
        isSpeaking: false,
        isProcessing: false,
        speechGeneration: 0, // Increments on barge-in to cancel stale LLM/TTS output
      };
      plivoSessions.set(callId, session);

      const triggerBargeIn = () => {
        session.speechGeneration += 1;
        session.isSpeaking = false;
        if (session.streamId && ws.readyState === ws.OPEN) {
          ws.send(
            JSON.stringify({
              event: 'clearAudio',
              streamId: session.streamId,
            })
          );
        }
      };

      const speakToCaller = async (text) => {
        const gen = session.speechGeneration;
        if (!text || gen !== session.speechGeneration) return;

        const tts = await synthesizeSpeech({
          text,
          voiceId: session.voiceId,
          language: session.sttLanguage,
        });
        session.totalCostInr += tts.costInr || 0;

        // Abort sending if user interrupted while TTS was generating
        if (gen !== session.speechGeneration || ws.readyState !== ws.OPEN) return;

        session.messages.push({ role: 'assistant', content: text });
        session.transcript.push({ role: 'assistant', text, ts: new Date().toISOString() });

        if (tts.audioBase64) {
          const pcm8k = downsample24kWavTo8kPcm(tts.audioBase64);
          session.isSpeaking = true;

          for (let offset = 0; offset < pcm8k.length; offset += CHUNK_BYTES_160MS) {
            if (gen !== session.speechGeneration || ws.readyState !== ws.OPEN) {
              session.isSpeaking = false;
              return;
            }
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
          session.isSpeaking = false;
        }
      };

      const processCallerUtterance = async (pcmBuffer) => {
        // Require at least ~0.35s of audio (~5600 bytes at 8kHz 16-bit mono)
        if (pcmBuffer.length < 5600 || session.voicedFrames < 6) {
          session.voicedFrames = 0;
          return;
        }

        const gen = session.speechGeneration;
        session.voicedFrames = 0;
        session.isProcessing = true;

        try {
          const wavBuffer = pcm8kToWav(pcmBuffer);
          const stt = await transcribeAudioBuffer({
            audioBuffer: wavBuffer,
            filename: 'caller.wav',
            mimeType: 'audio/wav',
            language: session.sttLanguage,
          });

          const userText = stt.text?.trim();
          console.log(`[Plivo STT][${callId}]:`, userText || '(empty)');
          if (!userText || gen !== session.speechGeneration) return;

          session.messages.push({ role: 'user', content: userText });
          session.transcript.push({ role: 'user', text: userText, ts: new Date().toISOString() });

          const llm = await generateReply({
            messages: session.messages,
            model: session.llmModel,
          });
          session.totalCostInr += llm.costInr || 0;

          if (llm.text && gen === session.speechGeneration) {
            await speakToCaller(llm.text);
          }
        } catch (err) {
          console.error('[Plivo Turn Error]:', err);
        } finally {
          session.isProcessing = false;
        }
      };

      ws.on('close', async () => {
        const s = plivoSessions.get(callId);
        if (!s) return;
        plivoSessions.delete(callId);

        // Flush any remaining speech buffer when caller hangs up
        if (s.speechChunks.length > 0 && s.voicedFrames >= 6) {
          const leftover = Buffer.concat(s.speechChunks);
          s.speechChunks = [];
          await processCallerUtterance(leftover);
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

      ws.on('message', async (raw) => {
        try {
          const msg = JSON.parse(raw.toString());

          if (msg.event === 'start') {
            session.streamId = msg.start?.streamId || msg.streamId || null;
            await speakToCaller(greeting);
          }

          if (msg.event === 'media' && msg.media?.payload) {
            const pcmChunk = Buffer.from(msg.media.payload, 'base64');
            const rms = getFrameRms(pcmChunk);

            // Lower threshold (180) catches quieter mobile/PSTN speech clearly
            const isVoiceFrame = rms > 180;

            if (isVoiceFrame) {
              if (!session.hasSpoken) {
                session.hasSpoken = true;
                // Caller started talking -> immediately interrupt AI playback
                if (session.isSpeaking || session.isProcessing) {
                  triggerBargeIn();
                }
              }
              session.voicedFrames += 1;
              session.silentFrames = 0;
              session.speechChunks.push(pcmChunk);
            } else if (session.hasSpoken) {
              session.speechChunks.push(pcmChunk);
              session.silentFrames += 1;

              // ~35 frames (~700ms pause) ends the caller's turn
              if (session.silentFrames >= 35) {
                const fullUtterance = Buffer.concat(session.speechChunks);
                session.speechChunks = [];
                session.silentFrames = 0;
                session.hasSpoken = false;
                await processCallerUtterance(fullUtterance);
              }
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