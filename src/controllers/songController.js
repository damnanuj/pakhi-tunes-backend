import { searchCatalog, searchCategory } from '../scrapers/catalogSearchScraper.js';
import { fetchSongByToken } from '../scrapers/songDetailsScraper.js';
import { fetchSongLyrics } from '../scrapers/songLyricsScraper.js';
import { fetchSongSuggestions } from '../scrapers/songSuggestionsScraper.js';
import { success, successPaginated } from '../utils/apiResponse.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { CATALOG_CACHE_TTL, getOrSet } from '../utils/catalogCache.js';

const SONG_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const LYRICS_HTTP_MAX_AGE_SEC = 24 * 60 * 60;
const NO_LYRICS_HTTP_MAX_AGE_SEC = 60 * 60;
const DEFAULT_LIMIT = 20;
const DEFAULT_OFFSET = 0;
const SUGGESTIONS_MAX_LIMIT = 40;

export const getSongsBySearch = asyncHandler(async (req, res) => {
  const q = req.query.q ?? req.query.query ?? '';
  const limit = Math.max(1, parseInt(req.query.limit, 10) || DEFAULT_LIMIT);
  const offset = Math.max(0, parseInt(req.query.offset, 10) || DEFAULT_OFFSET);
  const baseUrl = process.env.SCRAPER_SOURCE_BASE_URL;

  if (!baseUrl) {
    return res.status(400).json({
      data: null,
      error: { message: 'Missing SCRAPER_SOURCE_BASE_URL' },
      isSuccess: false,
    });
  }

  const trimmed = String(q).trim();
  if (!trimmed) {
    return res.status(400).json({
      data: null,
      error: { message: 'Missing search query (use q or query)' },
      isSuccess: false,
    });
  }

  const type = String(req.query.type ?? '').trim().toLowerCase();
  const categoryTypes = ['albums', 'artists', 'playlists'];

  try {
    if (categoryTypes.includes(type)) {
      const { results, total } = await searchCategory(
        baseUrl,
        trimmed,
        type,
        limit,
        offset
      );
      successPaginated(res, results, total, limit, offset, 200, req);
      return;
    }

    const result = await searchCatalog(baseUrl, trimmed, limit, offset);
    const extra =
      offset === 0
        ? {
            top: result.top,
            albums: result.albums,
            artists: result.artists,
            playlists: result.playlists,
          }
        : {};
    successPaginated(res, result.songs, result.total, limit, offset, 200, req, extra);
  } catch {
    return res.status(502).json({
      data: null,
      error: { message: 'Search unavailable' },
      isSuccess: false,
    });
  }
});

export const getSong = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const baseUrl = process.env.SCRAPER_SOURCE_BASE_URL;
  if (!baseUrl || !id) {
    return res.status(400).json({
      data: null,
      error: { message: 'Missing song id or SCRAPER_SOURCE_BASE_URL' },
      isSuccess: false,
    });
  }
  const song = await fetchSongByToken(baseUrl, id);
  if (!song) {
    return res.status(404).json({
      data: null,
      error: { message: 'Song not found' },
      isSuccess: false,
    });
  }
  success(res, song);
});

export const getSongLyrics = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const baseUrl = process.env.SCRAPER_SOURCE_BASE_URL;

  if (!baseUrl) {
    return res.status(400).json({
      data: null,
      error: { message: 'Missing SCRAPER_SOURCE_BASE_URL' },
      isSuccess: false,
    });
  }
  // The id becomes part of the cache key, so only accept catalog-style ids.
  if (!id || !SONG_ID_PATTERN.test(id)) {
    return res.status(400).json({
      data: null,
      error: { message: 'Invalid song id' },
      isSuccess: false,
    });
  }

  let cached;
  try {
    cached = await getOrSet(
      `lyrics:${id}`,
      (payload) => (payload.found ? CATALOG_CACHE_TTL.lyrics : CATALOG_CACHE_TTL.lyricsMissing),
      async () => {
        const lyrics = await fetchSongLyrics(baseUrl, id);
        return lyrics ? { found: true, lyrics } : { found: false };
      }
    );
  } catch {
    return res.status(502).json({
      data: null,
      error: { message: 'Lyrics unavailable' },
      isSuccess: false,
    });
  }

  if (!cached.found) {
    res.set('Cache-Control', `public, max-age=${NO_LYRICS_HTTP_MAX_AGE_SEC}`);
    return res.status(404).json({
      data: null,
      error: { message: 'No lyrics for this song' },
      isSuccess: false,
    });
  }

  res.set('Cache-Control', `public, max-age=${LYRICS_HTTP_MAX_AGE_SEC}`);
  success(res, cached.lyrics);
});

export const getSongSuggestions = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const limit = Math.min(
    SUGGESTIONS_MAX_LIMIT,
    Math.max(1, parseInt(req.query.limit, 10) || DEFAULT_LIMIT)
  );
  const offset = Math.max(0, parseInt(req.query.offset, 10) || DEFAULT_OFFSET);
  const baseUrl = process.env.SCRAPER_SOURCE_BASE_URL;

  if (!baseUrl || !id) {
    return res.status(400).json({
      data: null,
      error: { message: 'Missing song id or SCRAPER_SOURCE_BASE_URL' },
      isSuccess: false,
    });
  }

  const { songs, total } = await fetchSongSuggestions(baseUrl, id, limit, offset);
  successPaginated(res, songs, total, limit, offset, 200, req, { seedSongId: id });
});
