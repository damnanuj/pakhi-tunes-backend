import {
  NEW_RELEASE_LANGUAGE_SLUGS,
  normalizeReleaseType,
  scrapeNewReleases,
} from '../scrapers/newReleasesScraper.js';
import { getNewReleasesByLanguage } from '../services/catalogSourcesService.js';
import { parseLanguages } from '../services/tasteOptionsService.js';
import { successPaginated } from '../utils/apiResponse.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { CATALOG_CACHE_TTL, getOrSet } from '../utils/catalogCache.js';
import { blendLists } from '../utils/languageBlend.js';

const DEFAULT_LIMIT = 20;
const DEFAULT_OFFSET = 0;

export const getNewReleases = asyncHandler(async (req, res) => {
  const limit = Math.max(1, parseInt(req.query.limit, 10) || DEFAULT_LIMIT);
  const offset = Math.max(0, parseInt(req.query.offset, 10) || DEFAULT_OFFSET);
  const language = typeof req.query.language === 'string' ? req.query.language : '';
  const typeRaw = typeof req.query.type === 'string' ? req.query.type : '';
  const type = normalizeReleaseType(typeRaw);

  if (typeRaw.trim() && !type) {
    return res.status(400).json({
      data: null,
      error: { message: 'Invalid type (use song or album)' },
      isSuccess: false,
    });
  }

  // → ?languages=english,hindi → each language's list, blended (first language leads)
  const languages = parseLanguages(req.query.languages);
  if (languages.length) {
    const pages = await Promise.all(languages.map((lang) => getNewReleasesByLanguage(lang)));
    const lists = pages.map(({ results }) => results.filter((item) => !type || item.type === type));
    const blended = blendLists(lists);
    const meta = { languages, type: type || null, supportedLanguages: NEW_RELEASE_LANGUAGE_SLUGS };
    return successPaginated(res, blended.slice(offset, offset + limit), blended.length, limit, offset, 200, req, {
      meta,
    });
  }

  // → ?language=punjabi (See all tabs) → same per-language cache
  const [single] = parseLanguages(language);
  if (single) {
    const page = await getNewReleasesByLanguage(single);
    if (page.results.length) {
      const results = page.results.filter((item) => !type || item.type === type);
      const meta = { ...page.meta, type: type || null };
      return successPaginated(res, results.slice(offset, offset + limit), results.length, limit, offset, 200, req, {
        meta,
      });
    }
  }

  const isHomepage =
    offset === 0 && language.trim() === '' && (type === 'song' || type === 'album');

  const load = () => scrapeNewReleases(language, limit, offset, type);
  const { results, total, meta } = isHomepage
    ? await getOrSet(`new-releases:${type}:${limit}`, CATALOG_CACHE_TTL.newReleases, load)
    : await load();

  successPaginated(res, results, total, limit, offset, 200, req, { meta });
});
