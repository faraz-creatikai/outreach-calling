import { Router } from 'express';
import prisma from '../config/prisma.js';
import ApiError from '../utils/ApiError.js';
import { tenantAuth } from '../middlewares/tenantAuth.js';
import { getTenantKeys } from '../services/tenantKeys.service.js';
import { buildUsageReport } from '../services/usage.service.js';

const router = Router();

// CRM backend (x-api-key): GET /api/usage?startDate=YYYY-MM-DD&endDate=YYYY-MM-DD
router.get('/', tenantAuth(), async (req, res, next) => {
  try {
    res.json(await buildUsageReport(req.tenant.id, req.query));
  } catch (err) {
    next(err);
  }
});

// CRM backend (x-api-key): save the balance shown on the Sarvam / Bakbak dashboard after a top-up.
// Own key = the tenant's own balance, otherwise the shared one. Let only CRM admins call this.
router.post('/balance', tenantAuth(), async (req, res, next) => {
  try {
    const provider = String(req.body?.provider || '').toLowerCase();
    const raw = req.body?.balanceInr;
    const balanceInr = Number(raw);
    if (!['sarvam', 'bakbak'].includes(provider)) throw new ApiError(400, 'provider must be "sarvam" or "bakbak"');
    if (raw === '' || raw == null || !Number.isFinite(balanceInr) || balanceInr < 0) {
      throw new ApiError(400, 'balanceInr must be a number, 0 or more');
    }
    const tenantId = (await getTenantKeys(req.tenant.id))[provider] ? req.tenant.id : '';
    const data = await prisma.outreachBalanceCheckpoint.create({ data: { tenantId, provider, balanceInr } });
    res.status(201).json({ success: true, data });
  } catch (err) {
    next(err);
  }
});

export default router;