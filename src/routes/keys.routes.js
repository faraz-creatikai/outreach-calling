import { Router } from 'express';
import { tenantAuth } from '../middlewares/tenantAuth.js';
import { keyStatus, saveTenantKeys } from '../services/tenantKeys.service.js';

const router = Router();
router.use(tenantAuth());

router.get('/', async (req, res, next) => {
  try {
    res.json({ success: true, data: await keyStatus(req.tenant.id) });
  } catch (err) {
    next(err);
  }
});

router.put('/', async (req, res, next) => {
  try {
    res.json({ success: true, data: await saveTenantKeys(req.tenant.id, req.body) });
  } catch (err) {
    next(err);
  }
});

export default router;
