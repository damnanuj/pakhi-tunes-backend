import { success } from '../utils/apiResponse.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { getMixes } from '../services/mixService.js';
import { listenerKeyFromRequest } from '../services/tasteService.js';

// → { isLocked, builtAt, mixes } · locked until the listener played a song for 30s
export const listMixes = asyncHandler(async (req, res) => {
  success(res, await getMixes(listenerKeyFromRequest(req)));
});
