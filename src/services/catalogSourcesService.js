import { scrapeAlbumSongs } from '../scrapers/albumSongsScraper.js';
import { fetchArtistLatestSongIds, fetchArtistPage } from '../scrapers/artistPageScraper.js';
import { scrapeArtistSongs } from '../scrapers/artistSongsScraper.js';
import { scrapeCatalogPlaylist } from '../scrapers/catalogPlaylistScraper.js';
import { fetchFeaturedPlaylists, fetchLanguageCharts } from '../scrapers/chartsScraper.js';
import { scrapeNewReleases } from '../scrapers/newReleasesScraper.js';
import { fetchSongsByIds } from '../scrapers/songDetailsScraper.js';
import { fetchSongSuggestions } from '../scrapers/songSuggestionsScraper.js';
import { CATALOG_CACHE_TTL, getOrSet, getOrSetMany } from '../utils/catalogCache.js';

/**
 * Cached catalog lookups shared by the taste setup, Up Next and mixes.
 * Every call is safe: on upstream failure it returns an empty result
 * (and caches nothing), so one dead source never breaks a whole list.
 */

const baseUrl = () => process.env.SCRAPER_SOURCE_BASE_URL;

async function cached(key, ttl, fetcher, empty) {
  try {
    return await getOrSet(key, ttl, async () => {
      const value = await fetcher();
      if (value == null) throw new Error('empty upstream result');
      return value;
    });
  } catch {
    return empty;
  }
}

/** → { artist, albums, latestReleases, playlists, similarArtists } or null */
export function getArtistPage(artistId) {
  return cached(
    // → v2 key: pages cached before `latestReleases` existed are fetched once more
    `artistPage2:${artistId}`,
    CATALOG_CACHE_TTL.artistPage,
    () => fetchArtistPage(baseUrl(), artistId),
    null
  );
}

/** → an artist's newest songs, full details (release date, artists), newest first */
export function getArtistLatestSongs(artistId, count = 10) {
  return cached(
    `artistLatest:${artistId}:${count}`,
    CATALOG_CACHE_TTL.artistLatest,
    async () => {
      const ids = await fetchArtistLatestSongIds(baseUrl(), artistId, count);
      if (!ids.length) return null;
      const songs = await fetchSongsByIds(baseUrl(), ids);
      return songs.length ? songs : null;
    },
    []
  );
}

/** → songs of one album (the seed's album mates) */
export function getAlbumSongs(albumId, limit = 30) {
  return cached(
    `albumSongs:${albumId}:${limit}`,
    CATALOG_CACHE_TTL.artistPage,
    async () => {
      const { songs } = await scrapeAlbumSongs(albumId, limit, 0);
      return songs.length ? songs : null;
    },
    []
  );
}

/** → most popular songs of one artist */
export function getArtistTopSongs(artistId, limit = 20) {
  return cached(
    `artistTopSongs:${artistId}:${limit}`,
    CATALOG_CACHE_TTL.artistPage,
    async () => (await scrapeArtistSongs(artistId, limit, 0)).songs,
    []
  );
}

/** → charts for one language, language-named charts first */
export async function getLanguageCharts(language) {
  const charts = await cached(
    `charts:${language}`,
    CATALOG_CACHE_TTL.charts,
    async () => {
      const list = await fetchLanguageCharts(baseUrl(), language);
      return list.length ? list : null;
    },
    []
  );
  return [...charts].sort((a, b) => Number(b.isLanguageChart) - Number(a.isLanguageChart));
}

// → the source lists about 50 trending playlists per language
const FEATURED_PLAYLISTS_COUNT = 50;

/** → trending playlists for one language, source order (shared by every listener) */
export function getFeaturedPlaylists(language) {
  return cached(
    `featuredPlaylists:${language}:${FEATURED_PLAYLISTS_COUNT}`,
    CATALOG_CACHE_TTL.featuredPlaylists,
    async () => {
      const list = await fetchFeaturedPlaylists(baseUrl(), language, FEATURED_PLAYLISTS_COUNT);
      return list.length ? list : null;
    },
    []
  );
}

/** → first `limit` songs of a catalog playlist or chart */
export function getPlaylistSongs(playlistId, limit = 50) {
  return cached(
    `playlistSongs:${playlistId}:${limit}`,
    CATALOG_CACHE_TTL.playlistSongs,
    async () => {
      const { songs } = await scrapeCatalogPlaylist(playlistId, limit, 0);
      return songs.length ? songs : null;
    },
    []
  );
}

/**
 * → one language's new-releases page (songs + albums, newest first) and its meta.
 * Shared by Home, See all tabs and mixes, so one fetch serves them all.
 */
export function getNewReleasesByLanguage(language) {
  return cached(
    `newReleases:${language}`,
    CATALOG_CACHE_TTL.newReleases,
    async () => {
      const { results, meta } = await scrapeNewReleases(language, 100, 0, '');
      return results?.length ? { results, meta } : null;
    },
    { results: [], meta: null }
  );
}

/** → newest songs in a language */
export async function getNewSongs(language, limit = 50) {
  const { results } = await getNewReleasesByLanguage(language);
  return results.filter((item) => item?.type === 'song').slice(0, limit);
}

/** → upstream radio for a seed song ("sounds like this") */
export function getRadioSongs(seedSongId) {
  return cached(
    `radio:${seedSongId}`,
    CATALOG_CACHE_TTL.radio,
    async () => {
      const { songs } = await fetchSongSuggestions(baseUrl(), seedSongId, 40, 0);
      return songs.length ? songs : null;
    },
    []
  );
}

const songMetaKey = (songId) => `songMeta:${songId}`;

/** → one full song (language, artists, album...) by id */
export function getSongMeta(songId) {
  return cached(
    songMetaKey(songId),
    CATALOG_CACHE_TTL.songMeta,
    async () => (await fetchSongsByIds(baseUrl(), [songId]))[0] ?? null,
    null
  );
}

/** → full songs by id, in the order asked; unknown ids are left out */
export function getSongsByIds(ids) {
  return getOrSetMany(ids.map(String), {
    keyOf: songMetaKey,
    ttlMs: CATALOG_CACHE_TTL.songMeta,
    fetchMissing: (missing) => fetchSongsByIds(baseUrl(), missing),
  }).catch(() => []);
}

/** → the "Top 50" style chart songs for a language */
export async function getTrendingSongs(language, limit = 50) {
  const charts = await getLanguageCharts(language);
  const top = charts.find((chart) => chart.isLanguageChart) ?? charts[0];
  return top ? getPlaylistSongs(top.id, limit) : [];
}
