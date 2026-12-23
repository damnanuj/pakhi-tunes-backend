import { Router } from 'express';
import { getUpNextSongs } from '../controllers/recommendationController.js';
import { optionalAuth } from '../middlewares/auth.js';
import { ensureDbConnection } from '../middlewares/ensureDbConnection.js';

const router = Router();

router.use(ensureDbConnection);

// → personalised queue after a song (user, or guest by X-Device-Id)
router.get('/up-next', optionalAuth, getUpNextSongs);

export default router;
