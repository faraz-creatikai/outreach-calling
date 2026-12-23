// One place for every provider rate. Override in .env when your plan's rate differs.
const num = (key, fallback) => {
  const v = process.env[key];
  const n = v === undefined || v === '' ? NaN : Number(v);
  return Number.isFinite(n) ? n : fallback;
};

export const rates = {
  // Sarvam realtime STT: ₹0.49 per minute, billed per second
  sttInrPerHour: () => num('SARVAM_STT_INR_PER_HOUR', 29.4),
  // Sarvam 105B, ₹ per 1M tokens (introductory pricing)
  llmInputInrPerM: () => num('SARVAM_LLM_INPUT_INR_PER_1M', 10),
  llmCachedInrPerM: () => num('SARVAM_LLM_CACHED_INR_PER_1M', 0.25),
  llmOutputInrPerM: () => num('SARVAM_LLM_OUTPUT_INR_PER_1M', 25),
  // Bakbak TTS, ₹ per 1000 characters
  ttsInrPer1k: (model) =>
    model === 'm1' ? num('BAKBAK_INR_PER_1K_M1', 0.39) : num('BAKBAK_INR_PER_1K_STANDARD', 0.39),
  usdToInr: () => num('USD_TO_INR', 88),
};

// Raw units stored next to the rupee split in OutreachCallLog.costBreakdown.units
export const emptyUnits = () => ({
  llmInputTokens: 0, // includes cached tokens
  llmCachedTokens: 0,
  llmOutputTokens: 0,
  llmRequests: 0,
  llmEstimatedRequests: 0, // requests where Sarvam sent no token usage (reply cut off early)
  ttsChars: 0,
  sttSeconds: 0,
});

export const addLlmUnits = (units, llm) => {
  units.llmInputTokens += llm.inputTokens || 0;
  units.llmCachedTokens += llm.cachedTokens || 0;
  units.llmOutputTokens += llm.outputTokens || 0;
  units.llmRequests += 1;
  if (llm.usageEstimated) units.llmEstimatedRequests += 1;
};