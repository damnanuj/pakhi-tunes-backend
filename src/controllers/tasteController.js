import { getGenreBySlug } from '../config/genreConfig.js';
import { success, successPaginated } from '../utils/apiResponse.js';
import { AppError } from '../utils/AppError.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import {
  listTasteAlbums,
  listTasteArtists,
  listTasteLanguages,
  listTastePlaylists,
  parseIds,
  parseLanguages,
  playlistTopArtists,
} from '../services/tasteOptionsService.js';
import {
  getTasteProfile,
  listenerKeyFromRequest,
  saveTastePicks,
  toTasteSummary,
} from '../services/tasteService.js';

const DEFAULT_LIMIT = 30;
const MAX_LIMIT = 60;
const MAX_PICKS = 50;

function requireListener(req) {
  const key = listenerKeyFromRequest(req);
  if (!key) throw new AppError('Sign in or send X-Device-Id', 400);
  return key;
}

// → [{ id, name, image }] from the app, trimmed and capped
function parsePickList(input) {
  if (!Array.isArray(input)) return undefined;
  const seen = new Set();
  return input
    .map((item) => ({
      id: String(item?.id ?? '').trim(),
      name: String(item?.name ?? '').trim().slice(0, 120),
      image: typeof item?.image === 'string' ? item.image.slice(0, 500) : '',
    }))
    .filter((item) => /^\d{1,20}$/.test(item.id) && !seen.has(item.id) && seen.add(item.id))
    .slice(0, MAX_PICKS);
}

function parseGenres(input) {
  if (!Array.isArray(input)) return undefined;
  return [...new Set(input.map((slug) => getGenreBySlug(slug)?.slug).filter(Boolean))];
}

export const getLanguages = asyncHandler(async (req, res) => {
  success(res, { results: listTasteLanguages() });
});

export const getArtists = asyncHandler(async (req, res) => {
  const limit = Math.min(MAX_LIMIT, Math.max(1, parseInt(req.query.limit, 10) || DEFAULT_LIMIT));
  const offset = Math.max(0, parseInt(req.query.offset, 10) || 0);
  const languages = parseLanguages(req.query.languages);

  const { results, total } = await listTasteArtists(languages, { limit, offset });
  successPaginated(res, results, total, limit, offset, 200, req);
});

export const getAlbums = asyncHandler(async (req, res) => {
  const artistIds = parseIds(req.query.artistIds);
  if (!artistIds.length) throw new AppError('artistIds is required', 400);

  const results = await listTasteAlbums(artistIds, parseLanguages(req.query.languages));
  success(res, { results });
});

export const getPlaylists = asyncHandler(async (req, res) => {
  const artistIds = parseIds(req.query.artistIds);
  const { playlists, genres } = await listTastePlaylists(artistIds, parseLanguages(req.query.languages));
  success(res, { results: playlists, genres });
});

export const getMyTaste = asyncHandler(async (req, res) => {
  const key = listenerKeyFromRequest(req);
  const profile = key ? await getTasteProfile(key) : null;
  success(res, toTasteSummary(profile));
});

export const saveMyTaste = asyncHandler(async (req, res) => {
  const key = requireListener(req);
  const body = req.body ?? {};
  const status = ['completed', 'skipped'].includes(body.status) ? body.status : undefined;

  const picks = {
    languages: Array.isArray(body.languages) ? parseLanguages(body.languages) : undefined,
    artists: parsePickList(body.artists),
    albums: parsePickList(body.albums),
    playlists: parsePickList(body.playlists),
    genres: parseGenres(body.genres),
  };

  if (status === 'completed' && !picks.languages?.length) {
    throw new AppError('Pick at least one language', 400);
  }

  const profile = await saveTastePicks(key, picks, {
    status,
    playlistArtists: (id) => playlistTopArtists(id),
  });
  success(res, toTasteSummary(profile));
});
