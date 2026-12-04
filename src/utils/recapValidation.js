import { AppError } from './AppError.js';
import { RECAP_FIRST_YEAR, parseSchedulableRecapYear } from './recapYear.js';

const SETTINGS_FIELDS = new Set(['enabled', 'year', 'startsAt', 'endsAt']);
const MAX_SLIDES = 20;

export const RECAP_EVENT_TYPES = [
  'popup_shown',
  'play_clicked',
  'later_clicked',
  'header_opened',
  'recap_loaded',
  'replay_clicked',
  'progress',
];

function parseDate(body, key, updates) {
  if (!(key in body)) return;
  const value = body[key];
  if (value === null || value === '') {
    updates[key] = null;
    return;
  }
  const date = typeof value === 'string' ? new Date(value) : null;
  if (!date || Number.isNaN(date.getTime())) {
    throw new AppError(`${key} must be an ISO date or null`, 400);
  }
  updates[key] = date;
}

/**
 * Validates a PATCH /recap/settings body. The start/end order is checked
 * against the merged result, so changing one date can't invert the window.
 */
export function validateRecapSettingsPatch(body, current = {}, now = new Date()) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new AppError('Request body must be a JSON object', 400);
  }

  const unknownKeys = Object.keys(body).filter((key) => !SETTINGS_FIELDS.has(key));
  if (unknownKeys.length > 0) {
    throw new AppError(`Unknown fields: ${unknownKeys.join(', ')}`, 400);
  }

  const updates = {};

  if ('enabled' in body) {
    if (typeof body.enabled !== 'boolean') {
      throw new AppError('enabled must be a boolean', 400);
    }
    updates.enabled = body.enabled;
  }

  if ('year' in body) {
    const { year } = body;
    if (year !== null && (!Number.isInteger(year) || !parseSchedulableRecapYear(year, now))) {
      throw new AppError(
        `year must be from ${RECAP_FIRST_YEAR} to next year, or null`,
        400
      );
    }
    updates.year = year;
  }

  parseDate(body, 'startsAt', updates);
  parseDate(body, 'endsAt', updates);

  if (Object.keys(updates).length === 0) {
    throw new AppError('At least one field is required', 400);
  }

  const startsAt = 'startsAt' in updates ? updates.startsAt : current.startsAt;
  const endsAt = 'endsAt' in updates ? updates.endsAt : current.endsAt;
  if (startsAt && endsAt && new Date(startsAt) >= new Date(endsAt)) {
    throw new AppError('endsAt must be after startsAt', 400);
  }

  return updates;
}

function isSlideNumber(value) {
  return Number.isInteger(value) && value >= 1 && value <= MAX_SLIDES;
}

/** Validates a POST /recap/:year/events body; returns the event or throws 400. */
export function validateRecapEvent(event) {
  if (!RECAP_EVENT_TYPES.includes(event?.type)) {
    throw new AppError('Unknown recap event', 400);
  }
  if (event.type === 'progress') {
    const { slide, total } = event;
    if (!isSlideNumber(slide) || !isSlideNumber(total) || slide > total) {
      throw new AppError('progress needs slide and total from 1 to 20', 400);
    }
  }
  return event;
}
