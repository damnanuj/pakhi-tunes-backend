import User from '../models/User.js';
import { AppError } from '../utils/AppError.js';

/** Whether this user has opened the recap for that year. */
export async function hasViewedRecap(userId, year) {
  const user = await User.findById(userId).select('recapViewedYears').lean();
  if (!user) throw new AppError('User not found', 404);
  return (user.recapViewedYears ?? []).includes(year);
}

/** Remembers on the account that this user opened the year's recap. */
export async function markRecapViewed(userId, year) {
  const result = await User.updateOne({ _id: userId }, { $addToSet: { recapViewedYears: year } });
  if (!result.matchedCount) throw new AppError('User not found', 404);
}
