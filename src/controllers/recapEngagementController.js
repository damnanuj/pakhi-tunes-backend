import mongoose from 'mongoose';
import {
  ENGAGEMENT_USER_SORTS,
  ENGAGEMENT_USER_STATUSES,
  getEngagementSummary,
  getEngagementUser,
  listEngagementUsers,
  recordRecapEvent,
} from '../services/recapEngagementService.js';
import { parseRecapYear } from '../services/recapService.js';
import { getRecapSettings, resolveRecapState } from '../services/recapSettingsService.js';
import { success, successPaginated } from '../utils/apiResponse.js';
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
  const year = await resolveAdminYear(req.query.year);
  success(res, await getEngagementSummary(year));
});

const USERS_DEFAULT_LIMIT = 20;
const USERS_MAX_LIMIT = 50;
const SEARCH_MAX_LENGTH = 100;

/** Explicit ?year= must be valid; otherwise the recap settings year is used. */
async function resolveAdminYear(raw) {
  if (raw === undefined) return (await getRecapSettings()).year ?? null;
  const year = parseRecapYear(raw);
  if (!year) throw new AppError('Invalid year', 400);
  return year;
}

/** GET /recap/settings/engagement/users (admin) — one row per user, paged. */
export const getRecapEngagementUsers = asyncHandler(async (req, res) => {
  const year = await resolveAdminYear(req.query.year);
  const limit = Math.min(
    USERS_MAX_LIMIT,
    Math.max(1, parseInt(req.query.limit, 10) || USERS_DEFAULT_LIMIT)
  );
  const offset = Math.max(0, parseInt(req.query.offset, 10) || 0);

  const sort = req.query.sort ?? 'lastActivity';
  if (!ENGAGEMENT_USER_SORTS.includes(sort)) throw new AppError('Invalid sort', 400);
  const dir = req.query.dir === 'asc' ? 'asc' : 'desc';

  const status = req.query.status || null;
  if (status && !ENGAGEMENT_USER_STATUSES.includes(status)) {
    throw new AppError('Invalid status', 400);
  }

  const q = String(req.query.q ?? '').trim().slice(0, SEARCH_MAX_LENGTH);

  if (!year) {
    successPaginated(res, [], 0, limit, offset, 200, req, { year: null });
    return;
  }

  const { rows, count } = await listEngagementUsers({ year, q, status, sort, dir, limit, offset });
  successPaginated(res, rows, count, limit, offset, 200, req, { year });
});

/** GET /recap/settings/engagement/users/:userId?year= (admin) */
export const getRecapEngagementUser = asyncHandler(async (req, res) => {
  const { userId } = req.params;
  if (!mongoose.Types.ObjectId.isValid(userId)) throw new AppError('Invalid user id', 400);

  const year = await resolveAdminYear(req.query.year);
  const row = year ? await getEngagementUser(year, userId) : null;
  if (!row) throw new AppError('No recap activity for this user', 404);

  success(res, { year, ...row });
});
