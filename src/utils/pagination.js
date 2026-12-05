/**
 * Parses ?limit= / ?offset= with bounds. The offset is capped so a huge
 * $skip can never be requested.
 */
export function parsePagination(query, { defaultLimit = 20, maxLimit = 100, maxOffset = 10_000 } = {}) {
  const limit = Math.min(maxLimit, Math.max(1, parseInt(query?.limit, 10) || defaultLimit));
  const offset = Math.min(maxOffset, Math.max(0, parseInt(query?.offset, 10) || 0));
  return { limit, offset };
}
