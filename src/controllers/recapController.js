import { getRecap } from '../services/recapService.js';
import { isRecapOpenFor } from '../services/recapSettingsService.js';
import { hasViewedRecap, markRecapViewed as saveRecapViewed } from '../services/recapViewService.js';
import { success } from '../utils/apiResponse.js';
import { AppError } from '../utils/AppError.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { parseRecapYear } from '../utils/recapYear.js';

function requireRecapYear(raw) {
  const year = parseRecapYear(raw);
  if (!year) throw new AppError('Invalid recap year', 400);
  return year;
}

/**
 * GET /recap/:year — the signed-in user's own recap.
 * The user always comes from the token, never from the URL, so one user
 * can never read another user's recap. Only served while that year's recap
 * is open in RecapSettings (admins can preview it early).
 */
export const getMyRecap = asyncHandler(async (req, res) => {
  const year = requireRecapYear(req.params.year);
  if (!(await isRecapOpenFor(req.user, year))) {
    throw new AppError('Recap not available', 404);
  }

  const recap = await getRecap(req.user.id, year);
  res.set('Cache-Control', 'private, no-store');
  success(res, recap);
});

/** GET /recap/:year/viewed — has this user opened that year's recap? */
export const getRecapViewed = asyncHandler(async (req, res) => {
  const year = requireRecapYear(req.params.year);
  success(res, { viewed: await hasViewedRecap(req.user.id, year) });
});

/** PUT /recap/:year/viewed — remember that this user opened the recap. */
export const markRecapViewed = asyncHandler(async (req, res) => {
  const year = requireRecapYear(req.params.year);
  await saveRecapViewed(req.user.id, year);
  success(res, { viewed: true });
});
