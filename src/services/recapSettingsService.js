import RecapSettings from '../models/RecapSettings.js';
import { AppError } from '../utils/AppError.js';

export const RECAP_FIRST_YEAR = 2025;

const DEFAULT_RECAP_SETTINGS = {
  enabled: false,
  year: null,
  startsAt: null,
  endsAt: null,
};

const PATCHABLE_FIELDS = new Set(['enabled', 'year', 'startsAt', 'endsAt']);

// Read on every app launch (/app-config) and every recap event, but changed
// rarely by an admin, so keep it in memory briefly. Cleared on update.
const SETTINGS_CACHE_MS = 30_000;
let settingsCache = { value: null, expiresAt: 0 };

/** The single settings document as a plain object, or the defaults. */
export async function getRecapSettings() {
  if (settingsCache.value && Date.now() < settingsCache.expiresAt) {
    return settingsCache.value;
  }
  const value = (await RecapSettings.findOne().lean()) ?? { ...DEFAULT_RECAP_SETTINGS };
  settingsCache = { value, expiresAt: Date.now() + SETTINGS_CACHE_MS };
  return value;
}

/**
 * Whether the recap is open for this caller, and for which year.
 * Open = enabled, a year is set, and now is inside the window (an empty
 * start or end counts as open on that side). Admins see it whenever a year
 * is set, so it can be checked on a real phone before launch.
 */
export function resolveRecapState(settings, user = null, now = new Date()) {
  const year = Number.isInteger(settings?.year) ? settings.year : null;
  if (!year) return { active: false, year: null };

  if (user?.role === 'admin') return { active: true, year };

  const startsAt = settings.startsAt ? new Date(settings.startsAt) : null;
  const endsAt = settings.endsAt ? new Date(settings.endsAt) : null;
  const inWindow = (!startsAt || now >= startsAt) && (!endsAt || now < endsAt);

  return { active: Boolean(settings.enabled) && inWindow, year };
}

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
 * Validates a PATCH body. The start/end order is checked against the merged
 * result, so changing only one date can never leave an inverted window.
 */
export function validateRecapSettingsPatch(body, current = DEFAULT_RECAP_SETTINGS) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new AppError('Request body must be a JSON object', 400);
  }

  const unknownKeys = Object.keys(body).filter((key) => !PATCHABLE_FIELDS.has(key));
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
    const year = body.year;
    if (year !== null && (!Number.isInteger(year) || year < RECAP_FIRST_YEAR || year > 9999)) {
      throw new AppError(`year must be a year from ${RECAP_FIRST_YEAR} or null`, 400);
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

function toIsoOrNull(value) {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/** Admin view. `active` is what regular users see right now (the Live badge). */
export function toAdminRecapSettings(settings) {
  const source = settings ?? DEFAULT_RECAP_SETTINGS;
  return {
    enabled: Boolean(source.enabled),
    year: Number.isInteger(source.year) ? source.year : null,
    startsAt: toIsoOrNull(source.startsAt),
    endsAt: toIsoOrNull(source.endsAt),
    active: resolveRecapState(source, null).active,
    updatedAt: toIsoOrNull(source.updatedAt),
  };
}

/** Applies a validated patch to the single settings document, creating it if needed. */
export async function updateRecapSettings(body) {
  // Validate against the stored values, never the cache.
  const current = (await RecapSettings.findOne().lean()) ?? { ...DEFAULT_RECAP_SETTINGS };
  const updates = validateRecapSettingsPatch(body, current);
  const updated = await RecapSettings.findOneAndUpdate({}, { $set: updates }, {
    upsert: true,
    new: true,
    lean: true,
    setDefaultsOnInsert: true,
  });
  settingsCache = { value: null, expiresAt: 0 };
  return updated;
}
