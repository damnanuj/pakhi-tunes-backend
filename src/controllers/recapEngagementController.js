import {
  getEngagementSummary,
  recordRecapEvent,
} from '../services/recapEngagementService.js';
import { parseRecapYear } from '../services/recapService.js';
import { getRecapSettings, resolveRecapState } from '../services/recapSettingsService.js';
import { success } from '../utils/apiResponse.js';
import { AppError } from '../utils/AppError.js';
import { asyncHandler } from '../utils/asyncHandler.js';

/**
 * POST /recap/:year/events — record one engagement event for the signed-in
 * user. Only the year that is live for this caller is accepted; anything else
 * is dropped. Always 204 with no body: the app fires and forgets.
 */
export const postRecapEvent = asyncHandler(async (req, res) => {
  const year = parseRecapYear(req.params.year);
  const state = resolveRecapState(await getRecapSettings(), req.user);

  if (year && state.active && state.year === year) {
    await recordRecapEvent(req.user.id, year, req.body);
  }
  res.status(204).end();
});

/** GET /recap/settings/engagement?year= (admin) — defaults to the recap year. */
export const getRecapEngagementAdmin = asyncHandler(async (req, res) => {
  let year = null;
  if (req.query.year !== undefined) {
    year = parseRecapYear(req.query.year);
    if (!year) throw new AppError('Invalid year', 400);
  } else {
    year = (await getRecapSettings()).year ?? null;
  }
  success(res, await getEngagementSummary(year));
});
