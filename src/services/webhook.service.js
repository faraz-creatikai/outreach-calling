import prisma from '../config/prisma.js';

// ============================================================================
// TENANT WEBHOOK: tells the tenant's CRM that a call has finished.
// POSTs the call log (same data saved in OutreachCallLog) to the tenant's `webhookUrl`,
// authenticated with the tenant's own apiKey in the `x-api-key` header.
//
// Safe by design: this function NEVER throws and never blocks the caller, so a slow or broken
// CRM endpoint can not affect calls, Plivo callbacks or anything else in this server.
// ============================================================================

const REQUEST_TIMEOUT_MS = 10000;
const RETRY_DELAYS_MS = [0, 2000, 8000]; // up to 3 attempts: now, +2s, +8s
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// callIds already delivered (or being delivered) by this process: a repeated /hangup callback must not send twice
const handled = new Set();

// Same fields as the call log. `tenant` is removed on purpose (it holds the tenant's apiKey).
// `callId` and `event` are added because the CRM handler reads them.
export const buildCallWebhookPayload = (log, event = 'call.completed') => {
  const { tenant, ...call } = log;
  return { event, callId: log.id, ...call };
};

const postOnce = async (url, apiKey, payload) => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': apiKey,
        'User-Agent': 'outreach-calling-webhook/1.0',
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    return { ok: res.ok, status: res.status };
  } catch (err) {
    return { ok: false, status: 0, error: err.name === 'AbortError' ? 'timeout' : err.message };
  } finally {
    clearTimeout(timer);
  }
};

export const sendCallWebhook = async (callId, event = 'call.completed') => {
  try {
    if (!callId || handled.has(callId)) return;

    // read the row fresh, so transcript / final status / end reason / recording saved by now are included
    const log = await prisma.outreachCallLog.findUnique({
      where: { id: callId },
      include: {
        agent: { select: { id: true, name: true } },
        tenant: { select: { webhookUrl: true, apiKey: true } },
      },
    });
    if (!log) return;

    const url = String(log.tenant?.webhookUrl || '').trim();
    if (!url) return; // tenant has no webhook configured: nothing to do

    handled.add(callId);
    const payload = buildCallWebhookPayload(log, event);

    let last = null;
    for (let i = 0; i < RETRY_DELAYS_MS.length; i++) {
      if (RETRY_DELAYS_MS[i]) await sleep(RETRY_DELAYS_MS[i]);
      last = await postOnce(url, log.tenant.apiKey, payload);
      if (last.ok) {
        console.log(`[Webhook][${callId}] ${event} delivered (HTTP ${last.status})`);
        return;
      }
      // 4xx (except 408 / 429) means the CRM rejected the request itself: retrying will not help
      if (last.status >= 400 && last.status < 500 && last.status !== 408 && last.status !== 429) break;
    }

    console.error(`[Webhook][${callId}] ${event} FAILED: ${last?.status || last?.error || 'unknown'}`);
    handled.delete(callId); // allow a later attempt (for example a repeated hangup callback)
  } catch (err) {
    handled.delete(callId);
    console.error(`[Webhook][${callId}] error:`, err.message || err);
  }
};