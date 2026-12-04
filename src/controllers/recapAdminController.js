import { getEngagementSummary } from '../services/recapEngagementSummaryService.js';
import {
  ENGAGEMENT_USER_SORTS,
  ENGAGEMENT_USER_STATUSES,
  getEngagementUser,
  listEngagementUsers,
} from '../services/recapEngagementUsersService.js';
import {
  getRecapSettings,
  toAdminRecapSettings,
  updateRecapSettings,
} from '../services/recapSettingsService.js';
import { success, successPaginated } from '../utils/apiResponse.js';
import { AppError } from '../utils/AppError.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { parsePagination } from '../utils/pagination.js';
import { parseSchedulableRecapYear } from '../utils/recapYear.js';

const USERS_PAGE = { defaultLimit: 20, maxLimit: 50 };
const SEARCH_MAX_LENGTH = 100;

/** Explicit ?year= must be valid; otherwise the recap settings year is used. */
async function resolveAdminYear(raw) {
  if (raw === undefined) return (await getRecapSettings()).year ?? null;
  const year = parseSchedulableRecapYear(raw);
  if (!year) throw new AppError('Invalid recap year', 400);
  return year;
}

// ---------- settings ----------

/** GET /recap/settings */
export const getRecapSettingsAdmin = asyncHandler(async (req, res) => {
  success(res, toAdminRecapSettings(await getRecapSettings()));
});

/** PATCH /recap/settings */
export const patchRecapSettings = asyncHandler(async (req, res) => {
  success(res, toAdminRecapSettings(await updateRecapSettings(req.body)));
});

// ---------- engagement ----------

/** GET /recap/settings/engagement?year= — year-level funnel and totals. */
export const getRecapEngagementAdmin = asyncHandler(async (req, res) => {
  const year = await resolveAdminYear(req.query.year);
  success(res, await getEngagementSummary(year));
});

/** GET /recap/settings/engagement/users — one row per user, paged. */
export const getRecapEngagementUsers = asyncHandler(async (req, res) => {
  const year = await resolveAdminYear(req.query.year);
  const { limit, offset } = parsePagination(req.query, USERS_PAGE);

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

/** GET /recap/settings/engagement/users/:userId?year= — one user's activity. */
export const getRecapEngagementUser = asyncHandler(async (req, res) => {
  const year = await resolveAdminYear(req.query.year);
  const row = year ? await getEngagementUser(year, req.params.userId) : null;
  if (!row) throw new AppError('No recap activity for this user', 404);

  success(res, { year, ...row });
});
