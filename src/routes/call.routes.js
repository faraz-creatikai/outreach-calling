import { Router } from 'express';
import prisma from '../config/prisma.js';
import ApiError from '../utils/ApiError.js';
import { tenantAuth } from '../middlewares/tenantAuth.js';
import { placePlivoOutboundCall } from '../services/plivo.service.js';
import { buildCallReport } from '../services/callReport.service.js';
import { cleanLeadContext } from '../services/leadContext.service.js';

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
      leadContext,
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

    const lead = cleanLeadContext(leadContext);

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
        ...(lead.length && { leadContext: lead }),
      },
      include: { agent: { select: { id: true, name: true, ttsVoiceId: true } } },
    });

    let wsUrl = null;

    if (mode === 'AI') {
      let plivoCall;
      try {
        plivoCall = await placePlivoOutboundCall({
          callId: callLog.id,
          toPhone: callLog.recipientPhone,
        });
      } catch (err) {
        // Dialling failed: record it now, so this call is never shown as completed
        await prisma.outreachCallLog
          .update({
            where: { id: callLog.id },
            data: { status: 'FAILED', notes: String(err.message).slice(0, 500) },
          })
          .catch((e) => console.error('[Call Start] could not mark call FAILED:', e.message));
        throw err;
      }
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
    const { initiatedByAdminId, externalCustomerId, batchId, status, ids, limit = 50 } = req.query;

    // Auto-close orphaned calls. A live call gets no DB update while people talk,
    // so IN_PROGRESS needs a longer limit (assumes no call lasts over an hour).
    const closeStale = (from, minutes, to) =>
      prisma.outreachCallLog.updateMany({
        where: {
          tenantId: req.tenant.id,
          status: from,
          updatedAt: { lt: new Date(Date.now() - minutes * 60 * 1000) },
        },
        data: { status: to },
      });

    await closeStale('QUEUED', 10, 'FAILED'); // never connected
    await closeStale('IN_PROGRESS', 70, 'COMPLETED');

    const logs = await prisma.outreachCallLog.findMany({
      where: {
        tenantId: req.tenant.id,
        ...(initiatedByAdminId && { initiatedByAdminId: String(initiatedByAdminId) }),
        ...(externalCustomerId && { externalCustomerId: String(externalCustomerId) }),
        ...(batchId && { batchId: String(batchId) }),
        ...(status && { status }),
        ...(ids && { id: { in: String(ids).split(',') } }),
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