import { getIstDayKey } from './istDayKey.js';

/** The first year a recap exists for. */
export const RECAP_FIRST_YEAR = 2025;

const FOUR_DIGITS = /^\d{4}$/;

export function currentIstYear(now = new Date()) {
  return Number(getIstDayKey(now).slice(0, 4));
}

function toYear(raw) {
  return FOUR_DIGITS.test(String(raw ?? '')) ? Number(raw) : null;
}

/** A recap year with data: from RECAP_FIRST_YEAR up to the current IST year. */
export function parseRecapYear(raw, now = new Date()) {
  const year = toYear(raw);
  if (!year || year < RECAP_FIRST_YEAR || year > currentIstYear(now)) return null;
  return year;
}

/**
 * A year an admin may schedule or inspect: same as above, plus next year so a
 * recap can be set up before the year turns.
 */
export function parseSchedulableRecapYear(raw, now = new Date()) {
  const year = toYear(raw);
  if (!year || year < RECAP_FIRST_YEAR || year > currentIstYear(now) + 1) return null;
  return year;
}
