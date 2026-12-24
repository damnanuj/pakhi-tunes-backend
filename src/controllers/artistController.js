import { scrapeTopArtists } from '../scrapers/topArtistsScraper.js';
import { scrapeArtistSongs } from '../scrapers/artistSongsScraper.js';
import { successPaginated } from '../utils/apiResponse.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { CATALOG_CACHE_TTL, getOrSet } from '../utils/catalogCache.js';
import { getLanguageArtists, parseLanguages } from '../services/tasteOptionsService.js';
import { blendLists } from '../utils/languageBlend.js';

const DEFAULT_LIMIT = 20;
const DEFAULT_OFFSET = 0;

// → language artist → the shape of the global top-artists list
function toTopArtist(artist) {
  const images = artist.image ?? [];
  const image = images.find((i) => i.quality === '500x500')?.url ?? images[images.length - 1]?.url ?? '';
  return {
    type: 'artist',
    id: String(artist.id),
    encrypted_id: null,
    perma_url: null,
    name: artist.name,
    fansText: null,
    image,
  };
}

/** → top artists of each language, blended (first language leads) */
async function topArtistsForLanguages(languages) {
  const lists = await Promise.all(languages.map((lang) => getLanguageArtists(lang)));
  return blendLists(lists)
    .map(toTopArtist)
    .filter((artist) => artist.image);
}

export const getTopArtists = asyncHandler(async (req, res) => {
  const limit = Math.max(1, parseInt(req.query.limit, 10) || DEFAULT_LIMIT);
  const offset = Math.max(0, parseInt(req.query.offset, 10) || DEFAULT_OFFSET);
  const languages = parseLanguages(req.query.languages);

  // → ?languages=english,hindi → per-language artists; none found → the global list
  const byLanguage = languages.length ? await topArtistsForLanguages(languages) : [];
  const artists = byLanguage.length
    ? byLanguage
    : await getOrSet('top-artists', CATALOG_CACHE_TTL.topArtists, scrapeTopArtists);
  const count = artists.length;
  const results = artists.slice(offset, offset + limit);

  successPaginated(res, results, count, limit, offset, 200, req);
});

export const getArtistSongs = asyncHandler(async (req, res) => {
  const id = req.params.artistId || req.params.encryptedId;
  const limit = Math.max(1, parseInt(req.query.limit, 10) || DEFAULT_LIMIT);
  const offset = Math.max(0, parseInt(req.query.offset, 10) || DEFAULT_OFFSET);

  const { artist, songs, total } = await scrapeArtistSongs(id, limit, offset);

  successPaginated(res, songs, total, limit, offset, 200, req, artist ? { artist } : {});
});
