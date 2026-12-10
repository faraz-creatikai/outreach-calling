import { Router } from 'express';
import prisma from '../config/prisma.js';
import { tenantAuth } from '../middlewares/tenantAuth.js';
import { cleanForwardNumber } from '../utils/phone.js';

const router = Router();
router.use(tenantAuth());

// GET /api/incoming-forward
router.get('/', async (req, res, next) => {
  try {
    const row = await prisma.outreachIncomingForward.findUnique({ where: { tenantId: req.tenant.id } });
    res.json({ success: true, data: { forwardNumber: row?.forwardNumber || null } });
  } catch (err) {
    next(err);
  }
});

// PUT /api/incoming-forward   body: { forwardNumber: "+919876543210" }  ("" = off)
router.put('/', async (req, res, next) => {
  try {
    const forwardNumber = cleanForwardNumber(req.body?.forwardNumber);
    const row = await prisma.outreachIncomingForward.upsert({
      where: { tenantId: req.tenant.id },
      update: { forwardNumber },
      create: { tenantId: req.tenant.id, forwardNumber },
    });
    res.json({ success: true, data: { forwardNumber: row.forwardNumber } });
  } catch (err) {
    next(err);
  }
});

export default router;