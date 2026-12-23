import { success } from '../utils/apiResponse.js';
import { AppError } from '../utils/AppError.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { getUpNext } from '../services/recommendationService.js';
import { listenerKeyFromRequest } from '../services/tasteService.js';

const SONG_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 40;
const MAX_EXCLUDE = 200;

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
