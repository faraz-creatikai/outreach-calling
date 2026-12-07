import { URL } from 'url';
import prisma from '../config/prisma.js';
import { transcribeAudioBuffer } from '../services/stt.service.js';
import { generateReply } from '../services/llm.service.js';
import { synthesizeSpeech } from '../services/tts.service.js';

const plivoSessions = new Map();

// Wrap raw 8kHz 16-bit mono PCM in a 44-byte WAV header for STT
const pcm8kToWav = (pcmBuffer) => {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcmBuffer.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);        // PCM chunk size
  header.writeUInt16LE(1, 20);         // Linear PCM
  header.writeUInt16LE(1, 22);         // Mono
  header.writeUInt32LE(8000, 24);      // 8kHz sample rate
  header.writeUInt32LE(16000, 28);     // Byte rate (8000 * 2)
  header.writeUInt16LE(2, 32);         // Block align
  header.writeUInt16LE(16, 34);        // Bits per sample
  header.write('data', 36);
  header.writeUInt32LE(pcmBuffer.length, 40);
  return Buffer.concat([header, pcmBuffer]);
};

// Downsample 24kHz 16-bit mono WAV from Bakbak TTS -> 8kHz 16-bit mono PCM for Plivo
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

// Simple RMS energy detector to detect speech vs silence on 8kHz PCM frames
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
        startedAt: Date.now(),
        voiceId: callLog.agent?.ttsVoiceId || null,
        llmModel: callLog.agent?.llmModel || 'sarvam-105b-conversations',
        sttLanguage: callLog.agent?.language === 'en' ? 'en' : 'hi',
        messages: [{ role: 'system', content: systemPrompt }],
        transcript: [],
        totalCostInr: 0,
        speechChunks: [],
        silentFrames: 0,
        hasSpoken: false,
        isProcessing: false,
      };
      plivoSessions.set(callId, session);

      ws.on('close', async () => {
        const s = plivoSessions.get(callId);
        if (!s) return;
        plivoSessions.delete(callId);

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

      const speakToCaller = async (text) => {
        session.messages.push({ role: 'assistant', content: text });
        session.transcript.push({ role: 'assistant', text, ts: new Date().toISOString() });

        const tts = await synthesizeSpeech({
          text,
          voiceId: session.voiceId,
          language: session.sttLanguage,
        });
        session.totalCostInr += tts.costInr;

        if (tts.audioBase64 && ws.readyState === ws.OPEN) {
          const pcm8k = downsample24kWavTo8kPcm(tts.audioBase64);
          ws.send(
            JSON.stringify({
              event: 'playAudio',
              media: {
                contentType: 'audio/x-l16',
                sampleRate: 8000,
                payload: pcm8k.toString('base64'),
              },
            })
          );
        }
      };

      const processCallerUtterance = async (pcmBuffer) => {
        if (session.isProcessing || pcmBuffer.length < 6400) return; // Ignore < 0.4s noise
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
          if (!userText) return;

          session.messages.push({ role: 'user', content: userText });
          session.transcript.push({ role: 'user', text: userText, ts: new Date().toISOString() });

          const llm = await generateReply({
            messages: session.messages,
            model: session.llmModel,
          });
          session.totalCostInr += llm.costInr;

          if (llm.text) {
            await speakToCaller(llm.text);
          }
        } catch (err) {
          console.error('[Plivo Turn Error]:', err);
        } finally {
          session.isProcessing = false;
        }
      };

      ws.on('message', async (raw) => {
        try {
          const msg = JSON.parse(raw.toString());

          if (msg.event === 'start') {
            await speakToCaller(greeting);
          }

          if (msg.event === 'media' && msg.media?.payload) {
            const pcmChunk = Buffer.from(msg.media.payload, 'base64');
            const rms = getFrameRms(pcmChunk);

            if (rms > 450) {
              // Caller is speaking
              session.hasSpoken = true;
              session.silentFrames = 0;
              session.speechChunks.push(pcmChunk);
            } else if (session.hasSpoken) {
              session.speechChunks.push(pcmChunk);
              session.silentFrames += 1;

              // ~45 silent 20ms frames = ~900ms pause -> end of caller turn
              if (session.silentFrames >= 45) {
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