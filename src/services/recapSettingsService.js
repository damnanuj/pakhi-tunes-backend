import RecapSettings from '../models/RecapSettings.js';
import { validateRecapSettingsPatch } from '../utils/recapValidation.js';

const DEFAULT_RECAP_SETTINGS = Object.freeze({
  enabled: false,
  year: null,
  startsAt: null,
  endsAt: null,
});

// Read on every app launch (/app-config) and every recap event, but changed
// rarely by an admin, so keep it in memory briefly. Cleared on update.
const SETTINGS_CACHE_MS = 30_000;
let settingsCache = { value: null, expiresAt: 0 };

/** The stored settings document, or the defaults when none exists. */
async function loadSettingsDoc() {
  return (await RecapSettings.findOne().lean()) ?? { ...DEFAULT_RECAP_SETTINGS };
}

/** The recap settings, served from a short in-memory cache. */
export async function getRecapSettings() {
  if (settingsCache.value && Date.now() < settingsCache.expiresAt) {
    return settingsCache.value;
  }
  const value = await loadSettingsDoc();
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

/** True when `year` is the recap that is open for this caller right now. */
export async function isRecapOpenFor(user, year) {
  const state = resolveRecapState(await getRecapSettings(), user);
  return state.active && state.year === year;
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
  const updates = validateRecapSettingsPatch(body, await loadSettingsDoc());
  const updated = await RecapSettings.findOneAndUpdate({}, { $set: updates }, {
    upsert: true,
    new: true,
    lean: true,
    setDefaultsOnInsert: true,
  });
  settingsCache = { value: null, expiresAt: 0 };
  return updated;
}
