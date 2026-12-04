import { searchCategory } from '../scrapers/catalogSearchScraper.js';
import { getOrSet } from '../utils/catalogCache.js';

const ONE_DAY_MS = 24 * 60 * 60 * 1000;
// Found photos rarely change. "No match" is kept briefly, because the catalog
// also answers with an empty list when it errors.
const FOUND_TTL_MS = 30 * ONE_DAY_MS;
const MISSING_TTL_MS = ONE_DAY_MS;

const NONE = Object.freeze({ artistId: null, imageUrl: null });

function pickImage(images) {
  if (!Array.isArray(images) || !images.length) return null;
  return (images.find((i) => i.quality === '500x500') ?? images[images.length - 1])?.url ?? null;
}

/**
 * Looks up an artist's catalog id and photo by exact name, cached for every
 * user. Never throws: a failed lookup returns nulls and is not cached.
 */
export async function findArtistImage(name) {
  const baseUrl = process.env.SCRAPER_SOURCE_BASE_URL;
  if (!baseUrl || !name) return { ...NONE };

  try {
    return await getOrSet(
      `artist:${name.toLowerCase()}`,
      (found) => (found.artistId ? FOUND_TTL_MS : MISSING_TTL_MS),
      async () => {
        const { results } = await searchCategory(baseUrl, name, 'artists', 3, 0);
        const match = results.find(
          (a) => a.name?.trim().toLowerCase() === name.trim().toLowerCase()
        );
        return match ? { artistId: match.id, imageUrl: pickImage(match.image) } : { ...NONE };
      }
    );
  } catch {
    return { ...NONE };
  }
}
