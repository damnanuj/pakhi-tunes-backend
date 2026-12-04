import RecapEngagement from '../models/RecapEngagement.js';
import { validateRecapEvent } from '../utils/recapValidation.js';

/**
 * Turns one event into a single atomic update for the user's yearly record.
 * Throws a 400 for unknown types or malformed progress.
 */
export function buildEventUpdate(event, now = new Date()) {
  const { type, slide, total } = validateRecapEvent(event);
  switch (type) {
    case 'popup_shown':
      return { $inc: { popupShown: 1 }, $min: { firstSeenAt: now } };
    case 'play_clicked':
      return { $inc: { playClicks: 1 } };
    case 'later_clicked':
      return { $inc: { laterClicks: 1 } };
    case 'header_opened':
      return { $inc: { headerOpens: 1 } };
    case 'recap_loaded':
      return {
        $inc: { recapLoads: 1 },
        $min: { firstOpenedAt: now },
        $set: { lastOpenedAt: now },
      };
    case 'replay_clicked':
      return { $inc: { replays: 1 } };
    case 'progress': {
      const update = { $max: { maxSlide: slide }, $set: { totalSlides: total } };
      // Only ever set to true, so a shorter later visit can't undo "finished".
      if (slide >= total) update.$set.completed = true;
      return update;
    }
    default:
      return undefined; // unreachable: validateRecapEvent rejects other types
  }
}

/** One indexed upsert per event; creates the user's yearly record on first use. */
export function recordRecapEvent(userId, year, event) {
  return RecapEngagement.updateOne({ userId, year }, buildEventUpdate(event), {
    upsert: true,
  });
}
