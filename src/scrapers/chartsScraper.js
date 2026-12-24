import axios from 'axios';
import {
  buildCatalogApiUrl,
  CATALOG_UA,
  catalogImageLinks,
  decodeCatalogHtml,
} from './catalogScraperShared.js';

/**
 * Charts for one language (Top 50, Most Searched, Trending...).
 * The source picks the language from a cookie, not a query param.
 */
export async function fetchLanguageCharts(baseUrl, language) {
  const lang = String(language ?? '').trim().toLowerCase();
  if (!baseUrl || !/^[a-z]{2,20}$/.test(lang)) return [];

  const url = buildCatalogApiUrl(baseUrl, 'content.getCharts', {});
  const { data } = await axios.get(url, {
    headers: { 'User-Agent': CATALOG_UA, Cookie: `L=${lang}` },
    timeout: 15000,
  });

  const list = Array.isArray(data) ? data : Object.values(data ?? {});
  return list
    .filter((chart) => chart?.id && /^\d+$/.test(String(chart.id)))
    .map((chart) => {
      const name = decodeCatalogHtml(chart.title ?? chart.listname);
      return {
        id: String(chart.id),
        name,
        type: 'playlist',
        // → charts named after the language are the useful ones ("Punjabi: India Superhits Top 50")
        isLanguageChart: name.toLowerCase().includes(lang),
        image: catalogImageLinks(chart.image),
      };
    });
}

/**
 * Trending (featured) playlists for one language, in the source's order.
 * → [{ id, name, type: 'playlist', image, songCount, followerCount }]
 */
export async function fetchFeaturedPlaylists(baseUrl, language, count = 30) {
  const lang = String(language ?? '').trim().toLowerCase();
  if (!baseUrl || !/^[a-z]{2,20}$/.test(lang)) return [];

  const url = buildCatalogApiUrl(baseUrl, 'content.getFeaturedPlaylists', {
    fetch_from_serialized_files: true,
    p: 1,
    n: count,
  });
  const { data } = await axios.get(url, {
    headers: { 'User-Agent': CATALOG_UA, Cookie: `L=${lang}` },
    timeout: 15000,
  });

  const list = Array.isArray(data?.data) ? data.data : [];
  return list
    .filter((playlist) => playlist?.id && /^\d+$/.test(String(playlist.id)))
    .map((playlist) => ({
      id: String(playlist.id),
      name: decodeCatalogHtml(playlist.title ?? playlist.listname),
      type: 'playlist',
      image: catalogImageLinks(playlist.image),
      songCount: Number(playlist.more_info?.song_count) || 0,
      followerCount: Number(playlist.more_info?.follower_count) || 0,
    }));
}
