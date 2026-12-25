import { URL } from 'url';
import fs from 'fs';
import path from 'path';
import prisma from '../config/prisma.js';
import { transcribeAudioBuffer } from '../services/stt.service.js';
import { generateReply } from '../services/llm.service.js';
import { keysFrom } from '../services/tenantKeys.service.js';
import { synthesizeSpeech } from '../services/tts.service.js';
import { emptyUnits, addLlmUnits } from '../config/pricing.js';
import { buildLeadBlock, fillGreeting } from '../services/leadContext.service.js';

const activeSessions = new Map();
const RECORDINGS_DIR = path.join(process.cwd(), 'uploads', 'recordings');

if (!fs.existsSync(RECORDINGS_DIR)) {
  fs.mkdirSync(RECORDINGS_DIR, { recursive: true });
}

const saveCombinedWav = (callId, wavBuffers) => {
  if (!wavBuffers.length) return null;

  const pcmChunks = wavBuffers.map((buf) => (buf.length > 44 ? buf.subarray(44) : buf));
  const totalPcmBytes = pcmChunks.reduce((sum, c) => sum + c.length, 0);
  if (totalPcmBytes === 0) return null;

  const header = Buffer.from(wavBuffers[0].subarray(0, 44));
  header.writeUInt32LE(36 + totalPcmBytes, 4);
  header.writeUInt32LE(totalPcmBytes, 40);

  const finalWav = Buffer.concat([header, ...pcmChunks]);
  const filename = `${callId}.wav`;
  fs.writeFileSync(path.join(RECORDINGS_DIR, filename), finalWav);

  return `/uploads/recordings/${filename}`;
};

export const initCallSocket = (wss) => {
  wss.on('connection', async (ws, req) => {
    let callId = null;

    try {
      const parsedUrl = new URL(req.url, `http://${req.headers.host}`);
      callId = parsedUrl.searchParams.get('callId');

      if (!callId) {
        ws.send(JSON.stringify({ event: 'error', message: 'Missing callId query param' }));
        return ws.close();
      }

      const callLog = await prisma.outreachCallLog.findUnique({
        where: { id: callId },
        include: { agent: true, tenant: { include: { providerKey: true } } },
      });

      if (!callLog) {
        ws.send(JSON.stringify({ event: 'error', message: 'Call session not found' }));
        return ws.close();
      }

      const protocol = req.headers['x-forwarded-proto'] === 'https' ? 'https' : 'http';
      const baseOrigin = `${protocol}://${req.headers.host}`;

      const systemPrompt =
        (callLog.agent?.systemPrompt ||
          'You are a helpful, polite calling assistant speaking natural conversational Hinglish. Keep replies short (1-2 sentences) suitable for a phone call.') +
        buildLeadBlock(callLog.leadContext);
      const voiceId = callLog.agent?.ttsVoiceId || null;
      const greeting =
        fillGreeting(callLog.agent?.greetingMessage, callLog.leadContext) ||
        'Namaste! Main AI assistant bol rahi hoon, kaise madad kar sakti hoon aapki?';

      const keys = keysFrom(callLog.tenant?.providerKey);
      const session = {
        keys,
        callId,
        startedAt: Date.now(),
        baseOrigin,
        voiceId,
        llmModel: callLog.agent?.llmModel || 'sarvam-105b-conversations',
        sttLanguage: callLog.agent?.language === 'en' ? 'en' : 'hi',
        messages: [{ role: 'system', content: systemPrompt }],
        transcript: [],
        audioChunks: [],
        totalCostInr: 0,
        cost: { llm: 0, tts: 0, stt: 0 }, // browser-test STT (REST) is not metered
        units: emptyUnits(),
        isProcessing: false,
        hadError: false,
      };
      activeSessions.set(callId, session);

      // Register close handler FIRST so status NEVER remains stuck in IN_PROGRESS
      ws.on('close', async () => {
        const s = activeSessions.get(callId);
        if (!s) return;
        activeSessions.delete(callId);

        const durationSec = Math.max(1, Math.round((Date.now() - s.startedAt) / 1000));
        let recordingUrl = null;
        let summary = null;

        try {
          const relPath = saveCombinedWav(callId, s.audioChunks);
          if (relPath) recordingUrl = `${s.baseOrigin}${relPath}`;
        } catch (recErr) {
          console.error('[Recording Save Error]:', recErr.message);
        }

        // Generate a quick 1-sentence summary if conversation took place
        if (s.transcript.length > 1) {
          try {
            const sumRes = await generateReply({
              apiKey: s.keys.sarvam,
              messages: [
                {
                  role: 'system',
                  content: 'Summarize this phone call transcript in 1 concise English sentence.',
                },
                {
                  role: 'user',
                  content: s.transcript.map((t) => `${t.role}: ${t.text}`).join('\n'),
                },
              ],
              model: s.llmModel,
              maxTokens: 60,
            });
            summary = sumRes.text || null;
            s.totalCostInr += sumRes.costInr || 0;
            s.cost.llm += sumRes.costInr || 0;
            addLlmUnits(s.units, sumRes);
          } catch {
            // Non-blocking
          }
        }

        const finalStatus =
          s.hadError && s.transcript.length === 0 ? 'FAILED' : 'COMPLETED';

        try {
          await prisma.outreachCallLog.update({
            where: { id: callId },
            data: {
              status: finalStatus,
              durationSec,
              transcript: s.transcript,
              summary,
              recordingUrl,
              estimatedCostInr: Number(s.totalCostInr.toFixed(6)),
              costBreakdown: { ...s.cost, units: s.units },
            },
          });
        } catch (dbErr) {
          console.error('[Call Log Finalize Error]:', dbErr.message);
        }
      });

      await prisma.outreachCallLog.update({
        where: { id: callId },
        data: { status: 'IN_PROGRESS' },
      });

      const speakAssistant = async (text) => {
        session.messages.push({ role: 'assistant', content: text });
        session.transcript.push({ role: 'assistant', text, ts: new Date().toISOString() });

        ws.send(JSON.stringify({ event: 'assistant_text', text }));

        const tts = await synthesizeSpeech({
          apiKey: session.keys.bakbak,
          text,
          voiceId: session.voiceId,
          language: session.sttLanguage,
        });
        session.totalCostInr += tts.costInr;
        session.cost.tts += tts.costInr;
        session.units.ttsChars += tts.charsUsed || 0;

        if (tts.audioBase64) {
          session.audioChunks.push(Buffer.from(tts.audioBase64, 'base64'));
        }

        ws.send(
          JSON.stringify({
            event: 'audio',
            mimeType: tts.mimeType,
            data: tts.audioBase64,
          })
        );
      };

      const handleUserTurn = async (userText) => {
        if (!userText || session.isProcessing) return;
        session.isProcessing = true;

        try {
          session.messages.push({ role: 'user', content: userText });
          session.transcript.push({ role: 'user', text: userText, ts: new Date().toISOString() });

          const llm = await generateReply({
            apiKey: session.keys.sarvam,
            messages: session.messages,
            model: session.llmModel,
          });
          session.totalCostInr += llm.costInr;
          session.cost.llm += llm.costInr;
          addLlmUnits(session.units, llm);

          if (llm.text) {
            await speakAssistant(llm.text);
          }
        } finally {
          session.isProcessing = false;
        }
      };

      await speakAssistant(greeting);

      ws.on('message', async (raw) => {
        try {
          const msg = JSON.parse(raw.toString());

          if (msg.event === 'user_audio' && msg.data) {
            const audioBuffer = Buffer.from(msg.data, 'base64');
            const stt = await transcribeAudioBuffer({
              apiKey: session.keys.sarvam,
              audioBuffer,
              filename: msg.filename || 'speech.webm',
              mimeType: msg.mimeType || 'audio/webm',
              language: session.sttLanguage,
            });

            if (stt.text) {
              ws.send(JSON.stringify({ event: 'user_transcript', text: stt.text }));
              await handleUserTurn(stt.text);
            }
          }

          if (msg.event === 'user_text' && msg.text?.trim()) {
            await handleUserTurn(msg.text.trim());
          }

          if (msg.event === 'stop') {
            ws.close();
          }
        } catch (err) {
          session.hadError = true;
          console.error('[Call Socket Message Error]:', err);
          ws.send(JSON.stringify({ event: 'error', message: err.message || 'Processing error' }));
        }
      });
    } catch (err) {
      console.error('[Call Socket Connection Error]:', err);
      if (callId && activeSessions.has(callId)) {
        activeSessions.get(callId).hadError = true;
      } else if (callId) {
        await prisma.outreachCallLog
          .update({ where: { id: callId }, data: { status: 'FAILED' } })
          .catch(() => {});
      }
      ws.close();
    }
  });
};