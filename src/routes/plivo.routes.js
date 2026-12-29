import { Router } from 'express';
import prisma from '../config/prisma.js';
import { pendingTransfers } from '../services/transferState.js';
import { buildPlivoStreamXml } from '../services/plivo.service.js';
import { sendCallWebhook } from '../services/webhook.service.js';
import { notifyMachine } from '../ws/plivo.socket.js';
import { last10 } from '../utils/phone.js';

const router = Router();

// Fallback: ask Plivo's Recordings API for the recording of a call (used if the callback never arrived)
const fetchRecordingUrlFromPlivo = async (callUuid) => {
  const { PLIVO_AUTH_ID, PLIVO_AUTH_TOKEN } = process.env;
  if (!PLIVO_AUTH_ID || !PLIVO_AUTH_TOKEN || !callUuid) return null;

  const auth = Buffer.from(`${PLIVO_AUTH_ID}:${PLIVO_AUTH_TOKEN}`).toString('base64');
  const response = await fetch(
    `https://api.plivo.com/v1/Account/${PLIVO_AUTH_ID}/Recording/?call_uuid=${encodeURIComponent(callUuid)}`,
    { headers: { Authorization: `Basic ${auth}` } }
  );
  if (!response.ok) return null;

  const data = await response.json().catch(() => ({}));
  return data.objects?.[0]?.recording_url || null;
};

// 1. Plivo hits this when the recipient answers the phone
router.post('/answer', async (req, res) => {
  const callId = String(req.query.callId || '');
  const callUuid = req.body.CallUUID || null;

  if (callId) {
    await prisma.outreachCallLog
      .update({
        where: { id: callId },
        data: {
          status: 'IN_PROGRESS',
          ...(callUuid && { externalCallId: callUuid }),
        },
      })
      .catch(() => { });
  }

  res.set('Content-Type', 'text/xml');
  res.send(buildPlivoStreamXml({ callId }));
});

// 1a. Asynchronous answering-machine detection result (only sent when PLIVO_MACHINE_DETECTION=true)
router.post('/machine', async (req, res) => {
  res.sendStatus(200);
  const callId = String(req.query.callId || '');
  // Never hangs up: the live call stays silent and waits for a person
  if (String(req.body.Machine).toLowerCase() === 'true' && callId) notifyMachine(callId);
});

// 1b. Plivo fetches this when we transfer a live call. The number comes from the AGENT in the DB
// (never from the URL), so this endpoint cannot be abused to dial arbitrary numbers.
router.all('/transfer', async (req, res) => {
  // Plivo reaches this <Redirect> every time a stream ends. Only dial out if WE asked for a transfer.
  {
    const cid = String(req.query.callId || '');
    const wanted = pendingTransfers.has(cid);
    console.log(`[Plivo Transfer][${cid}] after-stream redirect fetched | transferRequested=${wanted}`);
    if (!wanted) {
      res.set('Content-Type', 'text/xml');
      return res.send('<?xml version="1.0" encoding="UTF-8"?><Response><Hangup/></Response>');
    }
    setTimeout(() => pendingTransfers.delete(cid), 120000);
  }
  const callId = String(req.query.callId || '');
  const log = callId
    ? await prisma.outreachCallLog.findUnique({ where: { id: callId }, include: { agent: true } }).catch(() => null)
    : null;
  const to = String(log?.agent?.transferNumber || '').replace(/[^\d+]/g, '');

  const callerId = String(process.env.PLIVO_CALLER_ID || '').replace(/[^\d+]/g, '');
  console.log(`[Plivo Transfer][${callId}] Plivo fetched /transfer | to=${to || 'NONE'} | callerId=${callerId || 'NONE'} | agentFound=${!!log?.agent}`);

  res.set('Content-Type', 'text/xml');
  if (!to) return res.send('<?xml version="1.0" encoding="UTF-8"?><Response><Hangup/></Response>');

  // action = Plivo reports how the dial ended (answered / busy / failed ...) to /transfer-result
  const actionUrl = `${process.env.PUBLIC_BASE_URL}/api/plivo/transfer-result?callId=${encodeURIComponent(callId)}`;
  res.send(
    `<?xml version="1.0" encoding="UTF-8"?><Response><Dial${callerId ? ` callerId="${callerId}"` : ''} timeout="30" action="${actionUrl}" method="POST"><Number>${to}</Number></Dial></Response>`
  );
});

// 1c. Plivo reports the outcome of the transfer dial here. Logs the real reason when a transfer fails
// and records it on the call log so it shows in the CRM.
router.post('/transfer-result', async (req, res) => {
  const callId = String(req.query.callId || '');
  const { DialStatus, DialHangupCause, DialHangupCauseName, DialHangupCauseCode, DialBLegStatus } = req.body || {};
  console.log(`[Plivo Transfer][${callId}] dial result: status=${DialStatus} cause=${DialHangupCauseName || DialHangupCause} code=${DialHangupCauseCode} bleg=${DialBLegStatus}`);

  if (callId && DialStatus && String(DialStatus).toLowerCase() !== 'completed') {
    await prisma.outreachCallLog
      .update({ where: { id: callId }, data: { notes: `Transfer FAILED: ${DialStatus} (${DialHangupCauseName || DialHangupCause || 'unknown'})` } })
      .catch(() => { });
  }
  res.set('Content-Type', 'text/xml');
  res.send('<?xml version="1.0" encoding="UTF-8"?><Response><Hangup/></Response>');
});

// 2. Plivo posts the MP3 recording URL here (called twice: at start, and again when the file is ready)
router.post('/recording', async (req, res) => {
  const callId = String(req.query.callId || '');
  const recordUrl = req.body.RecordUrl || null;
  const durMs = Number(req.body.RecordingDurationMs ?? req.body.RecordingDuration ?? -1);

  // The first request has duration -1 (file doesn't exist yet), so we only save once it is ready
  if (callId && recordUrl && durMs > 0) {
    await prisma.outreachCallLog
      .update({
        where: { id: callId },
        data: { recordingUrl: recordUrl },
      })
      .catch(() => { });
  }

  res.sendStatus(200);
});

// 3. Plivo posts final call status & duration on hangup
router.post('/hangup', async (req, res) => {
  const callId = String(req.query.callId || '');
  const duration = Number(req.body.Duration || req.body.BillDuration || 0);
  const hangupCause = String(req.body.HangupCause || '').toUpperCase();

  const callStatus = String(req.body.CallStatus || '').toLowerCase();
  const source = String(req.body.HangupSource || '').toLowerCase();
  const causeText = `${hangupCause} ${String(req.body.HangupCauseName || '').toUpperCase()}`.replace(/[^A-Z0-9]+/g, '_');
  console.log(
    `[Plivo Hangup][${callId}] status=${callStatus || '-'} cause=${causeText.trim() || '-'} source=${source || '-'} duration=${duration}`
  );

  // Never answered / declined / cut while ringing => NO_ANSWER. Only real network or number errors => FAILED.
  const NOT_ANSWERED = ['NO_ANSWER', 'NO_USER_RESPONSE', 'ORIGINATOR_CANCEL', 'REJECT', 'BUSY', 'CANCEL', 'TIMEOUT', 'ABSENT', 'DECLINE'];
  const REAL_FAILURE = ['UNALLOCATED', 'INVALID', 'TEMPORARY_FAILURE', 'NETWORK', 'CONGESTION', 'UNAVAILABLE', 'OUT_OF_ORDER', 'INTERWORKING', 'RECOVERY', 'BLOCKED'];
  let status = 'COMPLETED';
  let reason = null;
  if (duration === 0) {
    const name = req.body.HangupCauseName || req.body.HangupCause || 'Unknown';
    const code = req.body.HangupCauseCode || '-';
    const unanswered = ['RING_TIMEOUT', 'NO_ANSWER', 'NO_USER_RESPONSE', 'ORIGINATOR_CANCEL']
      .some((w) => causeText.includes(w));
    const declined = source === 'callee';

    status = unanswered || declined ? 'NO_ANSWER' : 'FAILED';
    reason = `${declined ? 'Declined by recipient' : name} (code ${code}, source ${source || '-'})`;
  }

  if (callId) {
    await prisma.outreachCallLog
      .update({
        where: { id: callId },
                data: {
          status,
          ...(reason && { notes: reason }),
          ...(duration > 0 && { durationSec: duration }),
        },
      })
      .catch(() => { });

    // Telephony (Plivo carrier) cost. Plivo's hangup callback carries the billed duration and the call cost (USD);
    // if the cost field is missing, PLIVO_INR_PER_MIN (optional .env) is used as an estimate. "telephonyCostInr: null"
    // in the where makes this run only once, even if Plivo repeats the callback.
    {
      const costUsd = Number(req.body.TotalCost);
      const billSec = Number(req.body.BillDuration || req.body.Duration || 0);
      const usdToInr = Number(process.env.USD_TO_INR) || 88;
      const perMinInr = Number(process.env.PLIVO_INR_PER_MIN) || 0;
      let telephonyInr = null;
      if (Number.isFinite(costUsd) && costUsd !== 0) telephonyInr = Math.abs(costUsd) * usdToInr;
      else if (perMinInr > 0 && billSec > 0) telephonyInr = Math.ceil(billSec / 60) * perMinInr;
      console.log(
        `[Plivo Hangup][${callId}] telephony cost fields: BillDuration=${req.body.BillDuration ?? '-'} BillRate=${req.body.BillRate ?? '-'} TotalCost=${req.body.TotalCost ?? '-'} -> ${telephonyInr === null ? 'not tracked' : 'INR ' + telephonyInr.toFixed(4)}`
      );
      if (telephonyInr !== null) {
        await prisma.outreachCallLog
          .updateMany({
            where: { id: callId, telephonyCostInr: null },
            data: { telephonyCostInr: telephonyInr, estimatedCostInr: { increment: telephonyInr } },
          })
          .catch((e) => console.error('[Plivo Hangup] telephony cost save failed:', e.message));
      }
    }

    // Safety net: if no recording URL arrived after ~10s, fetch it from Plivo directly
    if (duration > 0) {
      setTimeout(async () => {
        try {
          const log = await prisma.outreachCallLog.findUnique({ where: { id: callId } });
          if (!log || log.recordingUrl || !log.externalCallId) return;

          const url = await fetchRecordingUrlFromPlivo(log.externalCallId);
          if (url) {
            await prisma.outreachCallLog.update({ where: { id: callId }, data: { recordingUrl: url } });
          }
        } catch (err) {
          console.error('[Plivo Recording Fallback Error]:', err.message);
        }
      }, 10000);
    }

    // Tell the tenant's CRM the call is over (tenant webhookUrl). Fire-and-forget: can never affect this callback.
    // Answered call: wait a little so the transcript, end reason and recording URL are saved first.
    // Unanswered / failed call: nothing more will be saved, send right away.
    setTimeout(() => sendCallWebhook(callId).catch(() => { }), duration > 0 ? 15000 : 0);
  }

  res.sendStatus(200);
});



// ============================================================================
// INCOMING CALL FORWARDING
// Plivo number's Application Answer URL = {PUBLIC_BASE_URL}/api/plivo/incoming (POST)
// Tenant = the one that most recently called this caller (last 10 digits).
// Destination = that tenant's ACTIVE incoming number (from the DB, never from the URL).
// No tenant / inactive / no active number => call rejected (not answered, no cost).
// Every matched callback is written to OutreachIncomingCallLog.
// ============================================================================
const xml = (res, inner) => {
  res.set('Content-Type', 'text/xml');
  res.send(`<?xml version="1.0" encoding="UTF-8"?><Response>${inner}</Response>`);
};

const findCallerContext = async (from) => {
  const tail = last10(from);
  if (tail.length < 10) return null;

  const rows = await prisma.outreachCallLog.findMany({
    where: {
      mode: 'AI',
      createdAt: { gte: new Date(Date.now() - 90 * 86400000) },
      recipientPhone: { contains: tail.slice(-4) }, // cheap pre-filter, exact check below
    },
    orderBy: { createdAt: 'desc' },
    take: 50,
    select: {
      tenantId: true,
      recipientPhone: true,
      recipientName: true,
      externalCustomerId: true,
      tenant: { select: { isActive: true } },
    },
  });
  const hit = rows.find((r) => last10(r.recipientPhone) === tail);
  if (!hit || !hit.tenant?.isActive) return null;
  return { tenantId: hit.tenantId, callerName: hit.recipientName || null, customerId: hit.externalCustomerId || null };
};

// A logging problem must never break a live call
const writeIncomingLog = async (callUuid, data) => {
  try {
    if (callUuid) {
      await prisma.outreachIncomingCallLog.upsert({ where: { callUuid }, update: {}, create: { callUuid, ...data } });
    } else {
      await prisma.outreachIncomingCallLog.create({ data });
    }
  } catch (err) {
    console.error('[Plivo Incoming] log error:', err.message);
  }
};

router.post('/incoming', async (req, res) => {
  try {
    const from = req.body.From || '';
    const callUuid = req.body.CallUUID || null;

    const ctx = await findCallerContext(from);
    const active = ctx
      ? await prisma.outreachIncomingNumber.findFirst({ where: { tenantId: ctx.tenantId, isActive: true } })
      : null;
    const to = active ? String(active.number).replace(/[^\d+]/g, '') : '';
    console.log(`[Plivo Incoming] from=${from || '-'} tenant=${ctx?.tenantId || 'NONE'} forwardTo=${to || 'NONE'}`);

    if (ctx) {
      await writeIncomingLog(callUuid, {
        tenantId: ctx.tenantId,
        fromNumber: from,
        callerName: ctx.callerName,
        externalCustomerId: ctx.customerId,
        forwardedToName: active?.name || null,
        forwardedToNumber: to || null,
        outcome: to ? 'RINGING' : 'REJECTED',
      });
    }

    if (!to) return xml(res, '<Hangup reason="rejected"/>');

    const callerId = String(process.env.PLIVO_CALLER_ID || '').replace(/[^\d+]/g, '');
    const actionUrl = `${process.env.PUBLIC_BASE_URL}/api/plivo/incoming-result?tenantId=${encodeURIComponent(ctx.tenantId)}`;
    xml(res, `<Dial${callerId ? ` callerId="${callerId}"` : ''} timeout="30" action="${actionUrl}" method="POST"><Number>${to}</Number></Dial>`);
  } catch (err) {
    console.error('[Plivo Incoming Error]:', err.message);
    xml(res, '<Hangup reason="rejected"/>');
  }
});

router.post('/incoming-result', async (req, res) => {
  const b = req.body || {};
  const callUuid = b.CallUUID || b.DialALegUUID || null;
  const status = String(b.DialStatus || '').toLowerCase();
  const answered = status === 'completed';
  const dur = parseInt(b.DialBLegDuration ?? b.DialBLegBillDuration ?? b.Duration, 10);

  console.log(`[Plivo Incoming][tenant ${req.query.tenantId || '-'}] from=${b.From || '-'} dial=${status || '-'} cause=${b.DialHangupCauseName || b.DialHangupCause || '-'} dur=${Number.isFinite(dur) ? dur : '-'}`);
  console.log('[Plivo Incoming] result body:', JSON.stringify(b));

  if (callUuid) {
    try {
      await prisma.outreachIncomingCallLog.updateMany({
        where: { callUuid },
        data: {
          outcome: answered ? 'ANSWERED' : 'NOT_ANSWERED',
          dialStatus: status || null,
          hangupCause: b.DialHangupCauseName || b.DialHangupCause || null,
          durationSec: Number.isFinite(dur) ? dur : null,
        },
      });
    } catch (err) {
      console.error('[Plivo Incoming] log update error:', err.message);
    }
  }

  if (answered) return xml(res, '<Hangup/>');
  xml(res, '<Speak>Sorry, the person you are trying to reach is not available right now. Please try again later.</Speak><Hangup/>');
});

export default router;