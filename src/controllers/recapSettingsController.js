import {
  getRecapSettings,
  toAdminRecapSettings,
  updateRecapSettings,
} from '../services/recapSettingsService.js';
import { success } from '../utils/apiResponse.js';
import { asyncHandler } from '../utils/asyncHandler.js';

/** GET /recap/settings (admin) */
export const getRecapSettingsAdmin = asyncHandler(async (req, res) => {
  success(res, toAdminRecapSettings(await getRecapSettings()));
});

/** PATCH /recap/settings (admin) */
export const patchRecapSettings = asyncHandler(async (req, res) => {
  const updated = await updateRecapSettings(req.body);
  success(res, toAdminRecapSettings(updated));
});
