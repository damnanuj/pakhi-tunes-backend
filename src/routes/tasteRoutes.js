import { Router } from 'express';
import {
  getAlbums,
  getArtists,
  getLanguages,
  getMyTaste,
  getPlaylists,
  saveMyTaste,
} from '../controllers/tasteController.js';
import { optionalAuth } from '../middlewares/auth.js';
import { ensureDbConnection } from '../middlewares/ensureDbConnection.js';

const router = Router();

router.use(ensureDbConnection);
router.use(optionalAuth);

// → taste setup, step by step
router.get('/languages', getLanguages);
router.get('/artists', getArtists);
router.get('/albums', getAlbums);
router.get('/playlists', getPlaylists);

// → the listener's own taste (user, or guest by X-Device-Id)
router.get('/me', getMyTaste);
router.put('/me', saveMyTaste);

export default router;
