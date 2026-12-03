import { Router } from 'express';
import {
  getSong,
  getSongLyrics,
  getSongsBySearch,
  getSongSuggestions,
} from '../controllers/songController.js';
import { ensureDbConnection } from '../middlewares/ensureDbConnection.js';

const router = Router();

router.use(ensureDbConnection);

router.get('/search', getSongsBySearch);
router.get('/:id/suggestions', getSongSuggestions);
router.get('/:id/lyrics', getSongLyrics);
router.get('/:id', getSong);

export default router;
