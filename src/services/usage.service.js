// Usage + balance report per tool.
// Usage is scoped to ONE tenant. Balances belong to the provider ACCOUNT, which all tenants share.
import prisma from '../config/prisma.js';
import { rates, emptyUnits } from '../config/pricing.js';

const IST_OFFSET_MS = 330 * 60 * 1000;
const BATCH = 2000;
const MAX_DAYS = 366;

const toIstDay = (d) => new Date(d.getTime() + IST_OFFSET_MS).toISOString().slice(0, 10);
const isYmd = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || '')) && !Number.isNaN(Date.parse(s));
const addDays = (ymd, n) => new Date(Date.parse(`${ymd}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const r4 = (n) => Number((Number(n) || 0).toFixed(4));

const topUpUrls = () => ({
  sarvam: process.env.SARVAM_TOPUP_URL || 'https://indus.sarvam.ai/key-management', // then Settings -> Billing
  bakbak: process.env.BAKBAK_TOPUP_URL || 'https://bakbak.getraya.app/tts/pricing',
  plivo: process.env.PLIVO_TOPUP_URL || 'https://cx.plivo.com/home', // then Billing -> Overview -> Add Credits
});

// Reads every matching call in batches, so totals are never cut off
const forEachCall = async (where, fn) => {
  let cursor;
  for (;;) {
    const rows = await prisma.outreachCallLog.findMany({
      where,
      select: { id: true, createdAt: true, mode: true, durationSec: true, costBreakdown: true, telephonyCostInr: true, estimatedCostInr: true },
      orderBy: { id: 'asc' },
      take: BATCH,
      ...(cursor && { cursor: { id: cursor }, skip: 1 }),
    });
    rows.forEach(fn);
    if (rows.length < BATCH) return;
    cursor = rows[rows.length - 1].id;
  }
};

// ---- Plivo: the only one of the three providers with a balance API ----
let plivoCache = { at: 0, value: null };
const fetchPlivoBalance = async () => {
  if (Date.now() - plivoCache.at < 60000) return plivoCache.value;
  const { PLIVO_AUTH_ID, PLIVO_AUTH_TOKEN } = process.env;
  let value = { source: 'unavailable', remaining: null, currency: 'USD', error: 'Plivo credentials not configured' };
  if (PLIVO_AUTH_ID && PLIVO_AUTH_TOKEN) {
    try {
      const auth = Buffer.from(`${PLIVO_AUTH_ID}:${PLIVO_AUTH_TOKEN}`).toString('base64');
      const res = await fetch(`https://api.plivo.com/v1/Account/${PLIVO_AUTH_ID}/`, {
        headers: { Authorization: `Basic ${auth}` },
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) throw new Error(`Plivo returned HTTP ${res.status}`);
      const data = await res.json();
      const usd = Number.parseFloat(data.cash_credits);
      if (!Number.isFinite(usd)) throw new Error('Plivo response had no cash_credits');
      value = {
        source: 'provider_api', // live from Plivo
        remaining: r4(usd),
        currency: 'USD',
        remainingInrApprox: r4(usd * rates.usdToInr()),
        autoRecharge: !!data.auto_recharge,
        asOf: new Date().toISOString(),
      };
    } catch (err) {
      value = { source: 'unavailable', remaining: null, currency: 'USD', error: err.message };
    }
  }
  plivoCache = { at: Date.now(), value };
  return value;
};

// ---- Sarvam / Bakbak: balance copied from their dashboard minus what this server used since ----
const meteredBalance = async (provider, tools, tenantId) => {
  // tenants with their own key do not spend the shared balance
  const owners = await prisma.outreachTenantKey.findMany({ where: { [`${provider}Key`]: { not: null } }, select: { tenantId: true } });
  const ids = owners.map((o) => o.tenantId);
  if (ids.includes(tenantId)) {
    return { source: 'unavailable', remaining: null, currency: 'INR', error: 'You use your own key. Check the provider dashboard.' };
  }
  const checkpoint = await prisma.outreachBalanceCheckpoint.findFirst({
    where: { provider },
    orderBy: { createdAt: 'desc' },
  });
  if (!checkpoint) {
    return { source: 'unavailable', remaining: null, currency: 'INR', error: 'No balance saved yet' };
  }
  let spent = 0;
  await forEachCall({ createdAt: { gte: checkpoint.createdAt }, tenantId: { notIn: ids } }, (c) => {
    for (const t of tools) spent += Number(c.costBreakdown?.[t]) || 0;
  });
  return {
    source: 'calculated', // NOT read from the provider
    remaining: r4(checkpoint.balanceInr - spent),
    currency: 'INR',
    startingBalance: r4(checkpoint.balanceInr),
    spentSinceRecorded: r4(spent),
    recordedAt: checkpoint.createdAt.toISOString(),
  };
};

export const buildUsageReport = async (tenantId, q = {}) => {
  const today = toIstDay(new Date());
  let startDate = isYmd(q.startDate) ? q.startDate : addDays(today, -29);
  let endDate = isYmd(q.endDate) ? q.endDate : today;
  if (startDate > endDate) [startDate, endDate] = [endDate, startDate];
  if (addDays(startDate, MAX_DAYS) < endDate) startDate = addDays(endDate, -MAX_DAYS);

  const units = emptyUnits();
  const cost = { llm: 0, tts: 0, stt: 0, telephony: 0 };
  const calls = { total: 0, withUnitDetail: 0, talkSeconds: 0, telephonyBilled: 0, telephonyMissing: 0 };
  const days = new Map();
  for (let d = startDate; d <= endDate; d = addDays(d, 1)) {
    days.set(d, { date: d, calls: 0, llm: 0, tts: 0, stt: 0, telephony: 0, ...emptyUnits() });
  }

  let otherInr = 0; // cost of calls that was never split by service (mostly older calls)

  await forEachCall(
    {
      tenantId,
      createdAt: { gte: new Date(`${startDate}T00:00:00+05:30`), lte: new Date(`${endDate}T23:59:59.999+05:30`) },
    },
    (c) => {
      const day = days.get(toIstDay(c.createdAt));
      const b = c.costBreakdown || {};
      const spend = { llm: Number(b.llm) || 0, tts: Number(b.tts) || 0, stt: Number(b.stt) || 0, telephony: Number(c.telephonyCostInr) || 0 };
      otherInr += Math.max(0, (Number(c.estimatedCostInr) || 0) - spend.llm - spend.tts - spend.stt - spend.telephony);
      calls.total += 1;
      calls.talkSeconds += c.durationSec || 0;
      if (c.telephonyCostInr !== null) calls.telephonyBilled += 1;
      else if (c.mode === 'AI' && c.durationSec > 0) calls.telephonyMissing += 1;
      if (day) day.calls += 1;
      for (const k of Object.keys(spend)) {
        cost[k] += spend[k];
        if (day) day[k] += spend[k];
      }
      if (b.units) {
        calls.withUnitDetail += 1;
        for (const k of Object.keys(units)) {
          const v = Number(b.units[k]) || 0;
          units[k] += v;
          if (day) day[k] += v;
        }
      }
    }
  );

  const [plivo, sarvam, bakbak] = await Promise.all([
    fetchPlivoBalance(),
    meteredBalance('sarvam', ['llm', 'stt'], tenantId),
    meteredBalance('bakbak', ['tts'], tenantId),
  ]);
  const urls = topUpUrls();
  const round = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, typeof v === 'number' ? r4(v) : v]));

  return {
    success: true,
    period: { startDate, endDate, timezone: 'Asia/Kolkata' },
    tools: [
      {
        key: 'tts', provider: 'bakbak', label: 'Text to speech (Bakbak)', account: 'bakbak', costInr: r4(cost.tts),
        usage: { characters: units.ttsChars },
      },
      {
        key: 'stt', provider: 'sarvam', label: 'Speech to text (Sarvam)', account: 'sarvam', costInr: r4(cost.stt),
        usage: { audioSeconds: r4(units.sttSeconds), audioMinutes: r4(units.sttSeconds / 60) },
      },
      {
        key: 'llm', provider: 'sarvam', label: 'LLM (Sarvam 105B)', account: 'sarvam', costInr: r4(cost.llm),
        usage: {
          inputTokens: units.llmInputTokens,
          cachedInputTokens: units.llmCachedTokens,
          outputTokens: units.llmOutputTokens,
          requests: units.llmRequests,
          estimatedRequests: units.llmEstimatedRequests,
        },
      },
      {
        key: 'telephony', provider: 'plivo', label: 'Telephony (Plivo)', account: 'plivo', costInr: r4(cost.telephony),
        usage: { billedCalls: calls.telephonyBilled, callsWithoutCost: calls.telephonyMissing, talkSeconds: calls.talkSeconds },
      },
    ],
    totalCostInr: r4(cost.llm + cost.tts + cost.stt + cost.telephony + otherInr),
    otherCostInr: r4(otherInr),
    calls: { total: calls.total, withUnitDetail: calls.withUnitDetail },
    accounts: {
      sarvam: { ...sarvam, covers: ['stt', 'llm'], topUpUrl: urls.sarvam },
      bakbak: { ...bakbak, covers: ['tts'], topUpUrl: urls.bakbak },
      plivo: { ...plivo, covers: ['telephony'], topUpUrl: urls.plivo },
    },
    daily: [...days.values()].map(round),
    meta: { generatedAt: new Date().toISOString() },
  };
};