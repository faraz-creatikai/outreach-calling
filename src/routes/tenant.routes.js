import { Router } from 'express';
import crypto from 'crypto';
import prisma from '../config/prisma.js';
import ApiError from '../utils/ApiError.js';
import { tenantAuth } from '../middlewares/tenantAuth.js';

const router = Router();
const adminGuard = tenantAuth({ adminOnly: true });

// Simple login verification for your Admin UI
router.post('/verify-admin', adminGuard, (_req, res) => {
  res.json({ success: true, message: 'Authenticated' });
});

// Create a new CRM Tenant
router.post('/', adminGuard, async (req, res, next) => {
  try {
    const { name, domain, webhookUrl } = req.body;
    if (!name || !domain) {
      throw new ApiError(400, 'Tenant name and domain are required');
    }

    const apiKey = `oc_${crypto.randomBytes(24).toString('hex')}`;

    const tenant = await prisma.outreachTenant.create({
      data: {
        name: name.trim(),
        domain: domain.trim().toLowerCase(),
        apiKey,
        webhookUrl: webhookUrl?.trim() || null,
      },
    });

    res.status(201).json({ success: true, data: tenant });
  } catch (err) {
    if (err.code === 'P2002') {
      return next(new ApiError(409, 'A tenant with this domain already exists'));
    }
    next(err);
  }
});

// List all Tenants
router.get('/', adminGuard, async (_req, res, next) => {
  try {
    const tenants = await prisma.outreachTenant.findMany({
      orderBy: { createdAt: 'desc' },
      include: {
        _count: { select: { agents: true, callLogs: true } },
      },
    });
    res.json({ success: true, data: tenants });
  } catch (err) {
    next(err);
  }
});

// Update Tenant (name, domain, webhookUrl, isActive)
router.patch('/:id', adminGuard, async (req, res, next) => {
  try {
    const { name, domain, webhookUrl, isActive } = req.body;

    const tenant = await prisma.outreachTenant.update({
      where: { id: req.params.id },
      data: {
        ...(name !== undefined && { name: name.trim() }),
        ...(domain !== undefined && { domain: domain.trim().toLowerCase() }),
        ...(webhookUrl !== undefined && { webhookUrl: webhookUrl?.trim() || null }),
        ...(isActive !== undefined && { isActive: Boolean(isActive) }),
      },
    });

    res.json({ success: true, data: tenant });
  } catch (err) {
    if (err.code === 'P2025') {
      return next(new ApiError(404, 'Tenant not found'));
    }
    next(err);
  }
});

// Regenerate API Key if compromised
router.post('/:id/regenerate-key', adminGuard, async (req, res, next) => {
  try {
    const apiKey = `oc_${crypto.randomBytes(24).toString('hex')}`;

    const tenant = await prisma.outreachTenant.update({
      where: { id: req.params.id },
      data: { apiKey },
    });

    res.json({ success: true, data: tenant });
  } catch (err) {
    if (err.code === 'P2025') {
      return next(new ApiError(404, 'Tenant not found'));
    }
    next(err);
  }
});

// Delete Tenant
router.delete('/:id', adminGuard, async (req, res, next) => {
  try {
    await prisma.outreachTenant.delete({
      where: { id: req.params.id },
    });
    res.json({ success: true, message: 'Tenant deleted' });
  } catch (err) {
    if (err.code === 'P2025') {
      return next(new ApiError(404, 'Tenant not found'));
    }
    next(err);
  }
});

export default router;