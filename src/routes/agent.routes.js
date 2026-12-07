import { Router } from 'express';
import { tenantAuth } from '../middlewares/tenantAuth.js';
import {
  listAgentVoices,
  createAgent,
  listAgents,
  updateAgent,
  deleteAgent,
} from '../controllers/agent.controller.js';

const router = Router();
router.use(tenantAuth());

router.get('/voices', listAgentVoices);
router.post('/', createAgent);
router.get('/', listAgents);
router.patch('/:id', updateAgent);
router.delete('/:id', deleteAgent);

export default router;