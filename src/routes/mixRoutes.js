import { Router } from 'express';
import { listMixes } from '../controllers/mixController.js';
import { optionalAuth } from '../middlewares/auth.js';
import { ensureDbConnection } from '../middlewares/ensureDbConnection.js';

const router = Router();

router.use(ensureDbConnection);

// → the listener's 3 Daily Mixes (user, or guest by X-Device-Id)
router.get('/', optionalAuth, listMixes);

export default router;
