import { success } from '../utils/apiResponse.js';
import { AppError } from '../utils/AppError.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import {
  getBecauseYouListened,
  getNewFromArtists,
  getTrendingPlaylists,
  getTrendingSongsList,
  trendingLanguageOf,
} from '../services/homeRecommendationService.js';
import { getUpNext } from '../services/recommendationService.js';
import { listenerKeyFromRequest } from '../services/tasteService.js';

const SONG_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 40;
const MAX_EXCLUDE = 200;
const HOME_ROW_LIMIT = 12;
const MAX_HOME_ROW_LIMIT = 20;

// → the Trending playlists See all screen asks for every playlist at once
const MAX_TRENDING_PLAYLISTS_LIMIT = 200;
// → one chart holds 50 songs
const MAX_TRENDING_SONGS_LIMIT = 50;

const homeRowLimit = (value, max = MAX_HOME_ROW_LIMIT) =>
  Math.min(max, Math.max(1, parseInt(value, 10) || HOME_ROW_LIMIT));

/** → ?language=tamil as a supported slug, null when not asked for */
function trendingLanguageParam(req) {
  if (!req.query.language) return null;
  const language = trendingLanguageOf(req.query.language);
  if (!language) throw new AppError('Unsupported language', 400);
  return language;
}

function parseExclude(input) {
  return String(input ?? '')
    .split(',')
    .map((id) => id.trim())
    .filter((id) => SONG_ID_PATTERN.test(id))
    .slice(0, MAX_EXCLUDE);
}

export const getUpNextSongs = asyncHandler(async (req, res) => {
  const seedSongId = String(req.query.seedSongId ?? '').trim();
  if (!SONG_ID_PATTERN.test(seedSongId)) throw new AppError('seedSongId is required', 400);

  const limit = Math.min(MAX_LIMIT, Math.max(1, parseInt(req.query.limit, 10) || DEFAULT_LIMIT));

  const results = await getUpNext({
    key: listenerKeyFromRequest(req),
    seedSongId,
    exclude: parseExclude(req.query.exclude),
    limit,
  });

  success(res, { seedSongId, results });
});

// → Home "Because you listened to": songs around the latest real listen
export const getBecauseYouListenedSongs = asyncHandler(async (req, res) => {
  const data = await getBecauseYouListened(listenerKeyFromRequest(req), homeRowLimit(req.query.limit));
  success(res, data);
});

// → Home "New from your artists": the last 60 days of releases by the listener's artists
export const getNewFromArtistsReleases = asyncHandler(async (req, res) => {
  const data = await getNewFromArtists(listenerKeyFromRequest(req), homeRowLimit(req.query.limit));
  success(res, data);
});

// → Home "Trending playlists" (row and See all): trending playlists blended from the listener's languages
// → ?language=tamil → that language only (See all tabs beyond the listener's own)
export const getTrendingPlaylistsList = asyncHandler(async (req, res) => {
  const data = await getTrendingPlaylists(
    listenerKeyFromRequest(req),
    homeRowLimit(req.query.limit, MAX_TRENDING_PLAYLISTS_LIMIT),
    { language: trendingLanguageParam(req) }
  );
  success(res, data);
});

// → Home "Trending songs" (row and See all): the charts of the listener's languages, blended
// → ?language=tamil → that language's chart only (See all tabs)
export const getTrendingSongs = asyncHandler(async (req, res) => {
  const data = await getTrendingSongsList(
    listenerKeyFromRequest(req),
    homeRowLimit(req.query.limit, MAX_TRENDING_SONGS_LIMIT),
    { language: trendingLanguageParam(req) }
  );
  success(res, data);
});
