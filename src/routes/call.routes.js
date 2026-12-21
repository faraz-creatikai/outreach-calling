import { Router } from 'express';
import prisma from '../config/prisma.js';
import ApiError from '../utils/ApiError.js';
import { tenantAuth } from '../middlewares/tenantAuth.js';
import { placePlivoOutboundCall } from '../services/plivo.service.js';
import { buildCallReport } from '../services/callReport.service.js';

const router = Router();
router.use(tenantAuth());

// Start a Call or WebSocket Test Session
router.post('/start', async (req, res, next) => {
  try {
    const {
      initiatedByAdminId,
      initiatedByAdminName,
      externalCustomerId,
      recipientName,
      recipientPhone,
      agentId,
      mode = 'AI', // 'AI' | 'MANUAL' | 'WEB_TEST'
      batchId,
      batchName,
    } = req.body;

    if (!initiatedByAdminId || !recipientPhone) {
      throw new ApiError(400, 'initiatedByAdminId and recipientPhone are required');
    }

    if (agentId) {
      const agent = await prisma.outreachVoiceAgent.findFirst({
        where: { id: agentId, tenantId: req.tenant.id, isActive: true },
      });
      if (!agent) {
        throw new ApiError(404, 'Active voice agent not found for this tenant');
      }
    }

    const callLog = await prisma.outreachCallLog.create({
      data: {
        tenantId: req.tenant.id,
        initiatedByAdminId: String(initiatedByAdminId),
        initiatedByAdminName: initiatedByAdminName || null,
        externalCustomerId: externalCustomerId ? String(externalCustomerId) : null,
        recipientName: recipientName?.trim() || null,
        recipientPhone: String(recipientPhone).trim(),
        agentId: agentId || null,
        mode,
        status: 'QUEUED',
        batchId: batchId || null,
        batchName: batchName || null,
      },
      include: { agent: { select: { id: true, name: true, ttsVoiceId: true } } },
    });

    let wsUrl = null;

    if (mode === 'AI') {
      // Timing logs for bulk calls: shows when each dial request was sent to Plivo and accepted
      const dialStart = Date.now();
      console.log(`[Dial][${callLog.id}] ${new Date().toISOString()} sending to Plivo | batch=${batchId || '-'} | to=...${callLog.recipientPhone.slice(-4)}`);
      const plivoCall = await placePlivoOutboundCall({
        callId: callLog.id,
        toPhone: callLog.recipientPhone,
      });
      console.log(`[Dial][${callLog.id}] ${new Date().toISOString()} Plivo accepted in ${Date.now() - dialStart}ms`);
      if (plivoCall.requestUuid) {
        await prisma.outreachCallLog.update({
          where: { id: callLog.id },
          data: { externalCallId: plivoCall.requestUuid },
        });
      }
    } else if (mode === 'WEB_TEST') {
      const protocol = req.protocol === 'https' ? 'wss' : 'ws';
      wsUrl = `${protocol}://${req.get('host')}/ws/call?callId=${callLog.id}`;
    }

    res.status(201).json({
      success: true,
      data: callLog,
      wsUrl,
    });
  } catch (err) {
    next(err);
  }
});


// List Call Logs (supports filtering by initiatedByAdminId for non-admin CRM users)
router.get('/', async (req, res, next) => {
  try {
    const { initiatedByAdminId, externalCustomerId, batchId, status, limit = 50 } = req.query;

    // Auto-close orphaned IN_PROGRESS / QUEUED calls older than 10 minutes
    const tenMinsAgo = new Date(Date.now() - 10 * 60 * 1000);
    await prisma.outreachCallLog.updateMany({
      where: {
        tenantId: req.tenant.id,
        status: { in: ['IN_PROGRESS', 'QUEUED'] },
        updatedAt: { lt: tenMinsAgo },
      },
      data: { status: 'COMPLETED' },
    });

    const logs = await prisma.outreachCallLog.findMany({
      where: {
        tenantId: req.tenant.id,
        ...(initiatedByAdminId && { initiatedByAdminId: String(initiatedByAdminId) }),
        ...(externalCustomerId && { externalCustomerId: String(externalCustomerId) }),
        ...(batchId && { batchId: String(batchId) }),
        ...(status && { status }),
      },
      include: {
        agent: { select: { id: true, name: true } },
      },
      orderBy: { createdAt: 'desc' },
      take: Math.min(Number(limit) || 50, 200),
    });

    res.json({ success: true, data: logs });
  } catch (err) {
    next(err);
  }
});

// Report for the call-logs page: filters + pagination + KPIs + charts + cost split per tool.
// (must stay ABOVE '/:id', otherwise "report" would be read as a call id)
router.get('/report', async (req, res, next) => {
  try {
    res.json(await buildCallReport(req.tenant.id, req.query));
  } catch (err) {
    next(err);
  }
});

// Get Single Call Log (with full transcript)
router.get('/:id', async (req, res, next) => {
  try {
    const log = await prisma.outreachCallLog.findFirst({
      where: { id: req.params.id, tenantId: req.tenant.id },
      include: { agent: true },
    });

    if (!log) {
      throw new ApiError(404, 'Call log not found');
    }

    res.json({ success: true, data: log });
  } catch (err) {
    next(err);
  }
});

export default router;