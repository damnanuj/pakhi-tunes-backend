import { Router } from 'express';
import { getDaily } from '../controllers/mixController.js';
import { optionalAuth } from '../middlewares/auth.js';
import { ensureDbConnection } from '../middlewares/ensureDbConnection.js';

const router = Router();

router.use(ensureDbConnection);

// → today's 20-song mix (user, or guest by X-Device-Id)
router.get('/daily', optionalAuth, getDaily);

export default router;
