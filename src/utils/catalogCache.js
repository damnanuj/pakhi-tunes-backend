import CatalogCache from '../models/CatalogCache.js';

const TWO_DAYS_MS = 2 * 24 * 60 * 60 * 1000;
const ONE_HOUR_MS = 60 * 60 * 1000;

export const CATALOG_CACHE_TTL = {
  genres: TWO_DAYS_MS,
  topArtists: TWO_DAYS_MS,
  newReleases: ONE_HOUR_MS,
  lyrics: 30 * 24 * ONE_HOUR_MS,
  lyricsMissing: 24 * ONE_HOUR_MS,
  languageArtists: TWO_DAYS_MS,
  artistPage: TWO_DAYS_MS,
  artistLatest: 12 * ONE_HOUR_MS,
  charts: 24 * ONE_HOUR_MS,
  featuredPlaylists: 6 * ONE_HOUR_MS,
  playlistSongs: 6 * ONE_HOUR_MS,
  radio: 30 * 60 * 1000,
  // → playable songs, so no longer than the artist and album lists
  songMeta: TWO_DAYS_MS,
};

// → hot entries stay in this process for a while, so one Up Next or mix build
//   doesn't read the same pages from Mongo again and again
const MEMORY_MAX_ENTRIES = 150;
const MEMORY_MAX_AGE_MS = 10 * 60 * 1000;

function isFresh(entry) {
  return Boolean(entry?.expiresAt) && new Date(entry.expiresAt).getTime() > Date.now();
}

/** → small least-recently-used map; entries never outlive their Mongo expiry */
function createMemory(maxEntries, maxAgeMs) {
  const entries = new Map();
  return {
    get(key) {
      const entry = entries.get(key);
      if (!entry) return null;
      entries.delete(key);
      if (entry.until <= Date.now()) return null;
      entries.set(key, entry);
      return entry;
    },
    set(key, payload, expiresAt) {
      const until = Math.min(new Date(expiresAt).getTime(), Date.now() + maxAgeMs);
      entries.delete(key);
      entries.set(key, { payload, until });
      if (entries.size > maxEntries) entries.delete(entries.keys().next().value);
    },
  };
}

// → a failed save only costs a second fetch later: the caller still gets its data
const logSaveError = (error) => console.error('[catalogCache] save failed:', error?.message ?? error);

/**
 * Cached payloads are shared between requests: never change them, copy first.
 */
export function createCatalogCache(
  store,
  { maxEntries = MEMORY_MAX_ENTRIES, maxAgeMs = MEMORY_MAX_AGE_MS } = {}
) {
  const memory = createMemory(maxEntries, maxAgeMs);
  const inflight = new Map();

  /**
   * Return the saved payload when it is still inside its window.
   * Otherwise one caller runs fetcher and saves the result. Concurrent callers
   * for the same key wait on that refresh instead of fetching again.
   * A second server process can still fetch once on its own. That is acceptable.
   * ttlMs is a number, or (payload) => ms when the window depends on the result.
   */
  async function getOrSet(key, ttlMs, fetcher) {
    const hot = memory.get(key);
    if (hot) return hot.payload;

    const current = inflight.get(key);
    if (current) return current;

    const load = (async () => {
      const existing = await store.findOne(key);
      if (isFresh(existing)) {
        memory.set(key, existing.payload, existing.expiresAt);
        return existing.payload;
      }

      const payload = await fetcher();
      const ttl = typeof ttlMs === 'function' ? ttlMs(payload) : ttlMs;
      const expiresAt = new Date(Date.now() + ttl);
      memory.set(key, payload, expiresAt);
      await store.save([{ key, payload, expiresAt }]).catch(logSaveError);
      return payload;
    })().finally(() => {
      inflight.delete(key);
    });

    inflight.set(key, load);
    return load;
  }

  /**
   * Many small entries at once: one read for all ids, one fetch for the missing ones.
   * `fetchMissing(ids)` → [{ id, ... }]; ids it doesn't return are left out and not cached.
   * → payloads in the order of `ids`
   */
  async function getOrSetMany(ids, { keyOf, ttlMs, fetchMissing }) {
    const unique = [...new Set(ids)];
    if (!unique.length) return [];

    const rows = await store.findMany(unique.map(keyOf)).catch(() => []);
    const byKey = new Map(rows.filter(isFresh).map((row) => [row.key, row.payload]));

    const missing = unique.filter((id) => !byKey.has(keyOf(id)));
    if (missing.length) {
      const fetched = await fetchMissing(missing);
      const expiresAt = new Date(Date.now() + ttlMs);
      const entries = fetched.map((payload) => ({ key: keyOf(payload.id), payload, expiresAt }));
      for (const { key, payload } of entries) byKey.set(key, payload);
      if (entries.length) await store.save(entries).catch(logSaveError);
    }
    return unique.map((id) => byKey.get(keyOf(id))).filter(Boolean);
  }

  return { getOrSet, getOrSetMany };
}

const mongoStore = {
  findOne(key) {
    return CatalogCache.findOne({ key }).select({ payload: 1, expiresAt: 1 }).lean();
  },
  findMany(keys) {
    return CatalogCache.find({ key: { $in: keys } }).select({ key: 1, payload: 1, expiresAt: 1 }).lean();
  },
  async save(entries) {
    await CatalogCache.bulkWrite(
      entries.map(({ key, payload, expiresAt }) => ({
        updateOne: { filter: { key }, update: { $set: { payload, expiresAt } }, upsert: true },
      })),
      { ordered: false }
    );
  },
};

export const { getOrSet, getOrSetMany } = createCatalogCache(mongoStore);
