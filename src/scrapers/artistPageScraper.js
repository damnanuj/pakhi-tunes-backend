import axios from 'axios';
import {
  buildCatalogApiUrl,
  CATALOG_UA,
  catalogImageLinks,
  decodeCatalogHtml,
} from './catalogScraperShared.js';

const ALBUM_COUNT = 12;

function asArray(value) {
  if (Array.isArray(value)) return value;
  return value && typeof value === 'object' ? Object.values(value) : [];
}

function formatAlbum(raw) {
  if (!raw?.id) return null;
  return {
    id: String(raw.id),
    name: decodeCatalogHtml(raw.title ?? raw.name),
    subtitle: decodeCatalogHtml(raw.subtitle),
    type: 'album',
    language: raw.language || null,
    year: raw.year ? String(raw.year) : null,
    image: catalogImageLinks(raw.image),
  };
}

function formatPlaylist(raw) {
  if (!raw?.id || !/^\d+$/.test(String(raw.id))) return null;
  return {
    id: String(raw.id),
    name: decodeCatalogHtml(raw.title ?? raw.name),
    subtitle: decodeCatalogHtml(raw.subtitle),
    type: 'playlist',
    language: raw.more_info?.language || raw.language || null,
    image: catalogImageLinks(raw.image),
  };
}

function formatArtistRef(raw) {
  const id = raw?.id ?? raw?.artistId;
  if (!id) return null;
  return {
    id: String(id),
    name: decodeCatalogHtml(raw.name ?? raw.title),
    image: catalogImageLinks(raw.image_url ?? raw.image),
  };
}

function uniqueById(items) {
  const seen = new Set();
  return items.filter((item) => {
    if (!item || seen.has(item.id)) return false;
    seen.add(item.id);
    return true;
  });
}

/**
 * Everything the taste setup and the recommender need from one artist:
 * top albums, latest releases, playlists built around them and similar artists.
 * The new-from-your-artists row reads `latestReleases`.
 */
export async function fetchArtistPage(baseUrl, artistId) {
  const id = String(artistId ?? '').trim();
  if (!baseUrl || !/^\d+$/.test(id)) return null;

  const url = buildCatalogApiUrl(baseUrl, 'artist.getArtistPageDetails', {
    artistId: id,
    n_song: 0,
    n_album: ALBUM_COUNT,
    page: 0,
    category: 'popularity',
    sort_order: 'desc',
  });

  const { data } = await axios.get(url, {
    headers: { 'User-Agent': CATALOG_UA },
    timeout: 15000,
  });
  if (!data?.artistId && !data?.name) return null;

  return {
    artist: {
      id,
      name: decodeCatalogHtml(data.name),
      image: catalogImageLinks(data.image),
      language: data.dominantLanguage || null,
    },
    albums: uniqueById([...asArray(data.topAlbums), ...asArray(data.latest_release)].map(formatAlbum)),
    // → newest first: latest releases, then singles (both only carry a year)
    latestReleases: uniqueById([...asArray(data.latest_release), ...asArray(data.singles)].map(formatAlbum)),
    playlists: uniqueById(
      [...asArray(data.dedicated_artist_playlist), ...asArray(data.featured_artist_playlist)].map(formatPlaylist)
    ),
    similarArtists: uniqueById(asArray(data.similarArtists).map(formatArtistRef)),
  };
}

/**
 * → ids of an artist's newest songs (upstream sorted by release, newest first).
 * Details (release date, artists) come from a song lookup by id.
 */
export async function fetchArtistLatestSongIds(baseUrl, artistId, count = 10) {
  const id = String(artistId ?? '').trim();
  if (!baseUrl || !/^\d+$/.test(id)) return [];

  const url = buildCatalogApiUrl(baseUrl, 'artist.getArtistPageDetails', {
    artistId: id,
    n_song: count,
    n_album: 0,
    page: 0,
    category: 'latest',
    sort_order: 'desc',
  });

  const { data } = await axios.get(url, {
    headers: { 'User-Agent': CATALOG_UA },
    timeout: 15000,
  });
  return asArray(data?.topSongs?.songs ?? data?.topSongs)
    .map((song) => (song?.id ? String(song.id) : null))
    .filter(Boolean);
}
