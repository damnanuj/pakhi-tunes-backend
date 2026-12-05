import { recordRecapEvent } from '../services/recapEventService.js';
import { isRecapOpenFor } from '../services/recapSettingsService.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { parseRecapYear } from '../utils/recapYear.js';

/**
 * POST /recap/:year/events — record one engagement event for the signed-in
 * user. Only the year that is live for this caller is accepted; anything else
 * (including an invalid year) is dropped on purpose. Always 204 with no body:
 * the app fires and forgets.
 */
export const postRecapEvent = asyncHandler(async (req, res) => {
  const year = parseRecapYear(req.params.year);
  if (year && (await isRecapOpenFor(req.user, year))) {
    await recordRecapEvent(req.user.id, year, req.body);
  }
  res.status(204).end();
});
