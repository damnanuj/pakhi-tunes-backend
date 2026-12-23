import { Router } from 'express';
import { getBecauseYouListenedSongs, getUpNextSongs } from '../controllers/recommendationController.js';
import { optionalAuth } from '../middlewares/auth.js';
import { ensureDbConnection } from '../middlewares/ensureDbConnection.js';

const router = Router();

router.use(ensureDbConnection);

// → personalised queue after a song (user, or guest by X-Device-Id)
router.get('/up-next', optionalAuth, getUpNextSongs);
// → Home row: songs around the latest real listen (no Daily Mix songs)
router.get('/because-you-listened', optionalAuth, getBecauseYouListenedSongs);

export default router;
