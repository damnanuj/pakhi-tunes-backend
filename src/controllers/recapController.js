import User from '../models/User.js';
import { getRecap, parseRecapYear } from '../services/recapService.js';
import { success } from '../utils/apiResponse.js';
import { resolveRecapState } from '../utils/appConfigShared.js';
import { AppError } from '../utils/AppError.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { findLiveAppConfig } from './appConfigController.js';

function requireRecapYear(raw) {
  const year = parseRecapYear(raw);
  if (!year) throw new AppError('Invalid recap year', 400);
  return year;
}

/**
 * GET /recap/:year — the signed-in user's own recap.
 * The user always comes from the token, never from the URL, so one user
 * can never read another user's recap. Only served while that year's recap
 * is open in AppConfig (admins can preview it early).
 */
export const getMyRecap = asyncHandler(async (req, res) => {
  const year = requireRecapYear(req.params.year);

  const state = resolveRecapState(await findLiveAppConfig(), req.user);
  if (!state.active || state.year !== year) {
    throw new AppError('Recap not available', 404);
  }

  const recap = await getRecap(req.user.id, year);
  res.set('Cache-Control', 'private, no-store');
  success(res, recap);
});

/** GET /recap/:year/viewed — has this user opened that year's recap? */
export const getRecapViewed = asyncHandler(async (req, res) => {
  const year = requireRecapYear(req.params.year);
  const user = await User.findById(req.user.id).select('recapViewedYears').lean();
  if (!user) throw new AppError('User not found', 404);

  success(res, { viewed: (user.recapViewedYears ?? []).includes(year) });
});

/** PUT /recap/:year/viewed — remember that this user opened the recap. */
export const markRecapViewed = asyncHandler(async (req, res) => {
  const year = requireRecapYear(req.params.year);
  const result = await User.updateOne(
    { _id: req.user.id },
    { $addToSet: { recapViewedYears: year } }
  );
  if (!result.matchedCount) throw new AppError('User not found', 404);

  success(res, { viewed: true });
});
