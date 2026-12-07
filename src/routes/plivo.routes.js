import { Router } from 'express';
import prisma from '../config/prisma.js';
import { buildPlivoStreamXml } from '../services/plivo.service.js';

const router = Router();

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
      .catch(() => {});
  }

  res.set('Content-Type', 'text/xml');
  res.send(buildPlivoStreamXml({ callId }));
});

// 2. Plivo posts native MP3 recording URL here
router.post('/recording', async (req, res) => {
  const callId = String(req.query.callId || '');
  const recordUrl = req.body.RecordUrl || null;

  if (callId && recordUrl) {
    await prisma.outreachCallLog
      .update({
        where: { id: callId },
        data: { recordingUrl: recordUrl },
      })
      .catch(() => {});
  }

  res.sendStatus(200);
});

// 3. Plivo posts final call status & duration on hangup
router.post('/hangup', async (req, res) => {
  const callId = String(req.query.callId || '');
  const duration = Number(req.body.Duration || req.body.BillDuration || 0);
  const hangupCause = String(req.body.HangupCause || '').toUpperCase();

  let status = 'COMPLETED';
  if (duration === 0 && (hangupCause.includes('NO_ANSWER') || hangupCause.includes('ORIGINATOR_CANCEL'))) {
    status = 'NO_ANSWER';
  } else if (duration === 0 && hangupCause !== 'NORMAL_CLEARING') {
    status = 'FAILED';
  }

  if (callId) {
    await prisma.outreachCallLog
      .update({
        where: { id: callId },
        data: {
          status,
          ...(duration > 0 && { durationSec: duration }),
        },
      })
      .catch(() => {});
  }

  res.sendStatus(200);
});

export default router;