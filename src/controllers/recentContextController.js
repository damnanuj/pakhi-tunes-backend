import { success } from '../utils/apiResponse.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { parseSyncBody, syncRecents } from '../services/recentContextService.js';

// → { items: tiles played since the last sync, removed: keys } → the account's merged list
export const syncMyRecents = asyncHandler(async (req, res) => {
  const results = await syncRecents(req.user.id, parseSyncBody(req.body));
  success(res, { results });
});
