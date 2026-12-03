import { getRecap, parseRecapYear } from '../services/recapService.js';
import { success } from '../utils/apiResponse.js';
import { AppError } from '../utils/AppError.js';
import { asyncHandler } from '../utils/asyncHandler.js';

/**
 * GET /recap/:year — the signed-in user's own recap.
 * The user always comes from the token, never from the URL, so one user
 * can never read another user's recap.
 */
export const getMyRecap = asyncHandler(async (req, res) => {
  const year = parseRecapYear(req.params.year);
  if (!year) throw new AppError('Invalid recap year', 400);

  const recap = await getRecap(req.user.id, year);
  res.set('Cache-Control', 'private, no-store');
  success(res, recap);
});
