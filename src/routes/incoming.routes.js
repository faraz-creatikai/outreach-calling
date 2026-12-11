import { Router } from 'express';
import prisma from '../config/prisma.js';
import ApiError from '../utils/ApiError.js';
import { tenantAuth } from '../middlewares/tenantAuth.js';
import { cleanForwardNumber } from '../utils/phone.js';

const router = Router();
router.use(tenantAuth());

const cleanName = (v) => {
  const n = String(v ?? '').trim();
  if (n.length < 2 || n.length > 40) throw new ApiError(400, 'Name must be 2 to 40 characters');
  return n;
};

const requireNumber = (v) => {
  const n = cleanForwardNumber(v);
  if (!n) throw new ApiError(400, 'Phone number is required');
  return n.startsWith('+') ? n : `+${n}`;
};

const mapErr = (err) =>
  err?.code === 'P2002' ? new ApiError(409, 'This number is already added') : err;

const toDto = (r) => ({
  id: r.id,
  name: r.name,
  number: r.number,
  isActive: r.isActive,
  createdAt: r.createdAt,
  updatedAt: r.updatedAt,
});

// GET /api/incoming-forward/logs?limit=50   (must stay above the /:id routes)
router.get('/logs', async (req, res, next) => {
  try {
    const limit = Math.min(200, Math.max(1, parseInt(req.query.limit, 10) || 50));
    const rows = await prisma.outreachIncomingCallLog.findMany({
      where: { tenantId: req.tenant.id },
      orderBy: { createdAt: 'desc' },
      take: limit,
    });
    const now = Date.now();
    const data = rows.map((r) => ({
      id: r.id,
      fromNumber: r.fromNumber,
      callerName: r.callerName,
      externalCustomerId: r.externalCustomerId,
      forwardedToName: r.forwardedToName,
      forwardedToNumber: r.forwardedToNumber,
      // still "ringing" after 3 minutes means the caller hung up before any result arrived
      outcome: r.outcome === 'RINGING' && now - r.createdAt.getTime() > 3 * 60 * 1000 ? 'DROPPED' : r.outcome,
      dialStatus: r.dialStatus,
      hangupCause: r.hangupCause,
      durationSec: r.durationSec,
      createdAt: r.createdAt,
    }));
    res.json({ success: true, data });
  } catch (err) {
    next(err);
  }
});

// GET /api/incoming-forward
router.get('/', async (req, res, next) => {
  try {
    const rows = await prisma.outreachIncomingNumber.findMany({
      where: { tenantId: req.tenant.id },
      orderBy: { createdAt: 'asc' },
    });
    res.json({ success: true, data: rows.map(toDto) });
  } catch (err) {
    next(err);
  }
});

// POST /api/incoming-forward   body: { name, number, isActive? }
router.post('/', async (req, res, next) => {
  try {
    const name = cleanName(req.body?.name);
    const number = requireNumber(req.body?.number);
    const makeActive = !!req.body?.isActive;
    const tenantId = req.tenant.id;

    const row = await prisma.$transaction(async (tx) => {
      if (makeActive) {
        await tx.outreachIncomingNumber.updateMany({ where: { tenantId, isActive: true }, data: { isActive: false } });
      }
      return tx.outreachIncomingNumber.create({ data: { tenantId, name, number, isActive: makeActive } });
    });
    res.status(201).json({ success: true, data: toDto(row) });
  } catch (err) {
    next(mapErr(err));
  }
});

// PATCH /api/incoming-forward/:id   body: { name?, number?, isActive? }
router.patch('/:id', async (req, res, next) => {
  try {
    const tenantId = req.tenant.id;
    const existing = await prisma.outreachIncomingNumber.findFirst({ where: { id: req.params.id, tenantId } });
    if (!existing) throw new ApiError(404, 'Number not found');

    const data = {};
    if (req.body?.name !== undefined) data.name = cleanName(req.body.name);
    if (req.body?.number !== undefined) data.number = requireNumber(req.body.number);
    if (req.body?.isActive !== undefined) data.isActive = !!req.body.isActive;

    const row = await prisma.$transaction(async (tx) => {
      if (data.isActive === true) {
        await tx.outreachIncomingNumber.updateMany({
          where: { tenantId, isActive: true, NOT: { id: existing.id } },
          data: { isActive: false },
        });
      }
      return tx.outreachIncomingNumber.update({ where: { id: existing.id }, data });
    });
    res.json({ success: true, data: toDto(row) });
  } catch (err) {
    next(mapErr(err));
  }
});

// DELETE /api/incoming-forward/:id
router.delete('/:id', async (req, res, next) => {
  try {
    const existing = await prisma.outreachIncomingNumber.findFirst({
      where: { id: req.params.id, tenantId: req.tenant.id },
    });
    if (!existing) throw new ApiError(404, 'Number not found');
    await prisma.outreachIncomingNumber.delete({ where: { id: existing.id } });
    res.json({ success: true, message: 'Number deleted' });
  } catch (err) {
    next(err);
  }
});

export default router;