import { Router } from 'express';
import {
  getBecauseYouListenedSongs,
  getNewFromArtistsReleases,
  getTrendingPlaylistsList,
  getTrendingSongs,
  getUpNextSongs,
} from '../controllers/recommendationController.js';
import { optionalAuth } from '../middlewares/auth.js';
import { ensureDbConnection } from '../middlewares/ensureDbConnection.js';

const router = Router();

router.use(ensureDbConnection);

// → personalised queue after a song (user, or guest by X-Device-Id)
router.get('/up-next', optionalAuth, getUpNextSongs);
// → Home row: songs around the latest real listen (no Daily Mix songs)
router.get('/because-you-listened', optionalAuth, getBecauseYouListenedSongs);
// → Home row: the last 60 days of releases by the listener's artists
router.get('/new-from-artists', optionalAuth, getNewFromArtistsReleases);
// → Home row: trending playlists blended from the listener's languages
router.get('/trending-playlists', optionalAuth, getTrendingPlaylistsList);
// → Home row: trending songs from the charts of the listener's languages
router.get('/trending-songs', optionalAuth, getTrendingSongs);

export default router;
