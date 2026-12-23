import { AssemblyAIStreamingSession, buildSttPrompt, estimateSttCostInr } from './assemblyai-stream.service.js';
import { SarvamStreamingSession, estimateSarvamSttCostInr } from './sarvam-stream.service.js';

// Picks the live-call STT. STT_STREAM_PROVIDER=assemblyai (default) | sarvam
export const createStreamingStt = ({ callId, agentLanguage, lockEnglish, tenantName, recipientName, greeting, apiKey }) => {
  const provider = String(process.env.STT_STREAM_PROVIDER || 'assemblyai').trim().toLowerCase();

  if (provider === 'sarvam') {
    // An English agent is not locked to en-IN unless STT_LOCK_LANGUAGE=true: the caller may switch to Hindi
    const languageCode = lockEnglish
      ? 'en-IN'
      : process.env.SARVAM_STT_LANGUAGE || (agentLanguage === 'en' ? 'auto' : 'hi-IN');
    // Do not boost recipientName: keyterms bias recognition, so a label such as "Test Phone Recipient"
    // can make unclear audio come out as "test".
    const keyterms = String(process.env.SARVAM_STT_KEYTERMS || '').split(',');
    return {
      provider,
      stt: new SarvamStreamingSession({ callId, languageCode, keyterms, apiKey }),
      estimateCostInr: estimateSarvamSttCostInr,
    };
  }

  if (provider !== 'assemblyai') console.error(`[STT] unknown STT_STREAM_PROVIDER "${provider}", using assemblyai`);
  return {
    provider: 'assemblyai',
    stt: new AssemblyAIStreamingSession({
      callId,
      languageCodes: lockEnglish ? ['en'] : null,
      prompt: buildSttPrompt({ language: lockEnglish ? 'en' : 'hinglish', tenantName, recipientName }),
      agentContext: greeting, // the caller's first words are a reply to the greeting
    }),
    estimateCostInr: estimateSttCostInr,
  };
};