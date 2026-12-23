import { success } from '../utils/apiResponse.js';
import { AppError } from '../utils/AppError.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { getDailyMix } from '../services/mixService.js';
import { listenerKeyFromRequest } from '../services/tasteService.js';

export const getDaily = asyncHandler(async (req, res) => {
  const mix = await getDailyMix(listenerKeyFromRequest(req));
  if (!mix) throw new AppError('Daily mix is not ready yet', 503);
  success(res, mix);
});
