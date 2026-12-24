import { GENRE_MAP } from '../config/genreConfig.js';
import { NEW_RELEASE_LANGUAGE_SLUGS } from '../scrapers/newReleasesScraper.js';
import { CATALOG_CACHE_TTL, getOrSet } from '../utils/catalogCache.js';
import { blendLists, DEFAULT_LANGUAGE } from '../utils/languageBlend.js';
import {
  getArtistPage,
  getLanguageCharts,
  getNewSongs,
  getPlaylistSongs,
} from './catalogSourcesService.js';

const ARTISTS_PER_LANGUAGE = 40;
const CHARTS_PER_LANGUAGE = 2;
const CHART_WEIGHT = 2;
const MAX_PICKED_ARTISTS = 10;
const MAX_ALBUMS = 30;
const MAX_PLAYLISTS = 30;

function titleCase(slug) {
  return slug.charAt(0).toUpperCase() + slug.slice(1);
}

/** → "hindi,Punjabi, ,tamil" → ['hindi', 'punjabi', 'tamil'] (known slugs only) */
export function parseLanguages(input) {
  const raw = Array.isArray(input) ? input : String(input ?? '').split(',');
  const known = new Set(NEW_RELEASE_LANGUAGE_SLUGS);
  return [...new Set(raw.map((l) => String(l).trim().toLowerCase()))].filter((l) => known.has(l));
}

export function parseIds(input, max = MAX_PICKED_ARTISTS) {
  const raw = Array.isArray(input) ? input : String(input ?? '').split(',');
  return [...new Set(raw.map((id) => String(id).trim()))].filter((id) => /^\d{1,20}$/.test(id)).slice(0, max);
}

/**
 * Round-robin over several lists → first list gets every other slot,
 * the rest share the remaining slots. Keeps the first preference on top.
 */
export function interleave(lists) {
  const [first = [], ...others] = lists.map((list) => [...list]);
  const out = [];
  const seen = new Set();
  const push = (item) => {
    if (!item || seen.has(item.id)) return;
    seen.add(item.id);
    out.push(item);
  };

  let turn = 0;
  while (first.length || others.some((list) => list.length)) {
    if (first.length) push(first.shift());
    const busy = others.filter((list) => list.length);
    if (busy.length) push(busy[turn++ % busy.length].shift());
  }
  return out;
}

// ---------------------------------------------------------------------------
// Step 1: languages
// ---------------------------------------------------------------------------

export function listTasteLanguages() {
  return NEW_RELEASE_LANGUAGE_SLUGS.map((slug) => ({ slug, name: titleCase(slug) }));
}

// ---------------------------------------------------------------------------
// Step 2: artists → counted from a language's charts + new releases
// ---------------------------------------------------------------------------

function countArtists(songs, weight, counts) {
  for (const song of songs) {
    for (const artist of song?.artists?.primary ?? []) {
      if (!artist?.id) continue;
      const row = counts.get(artist.id) ?? { id: artist.id, name: artist.name, image: [], cover: song.image ?? [], score: 0 };
      row.score += weight;
      if (!row.image.length && artist.image?.length) row.image = artist.image;
      counts.set(artist.id, row);
    }
  }
}

async function buildLanguageArtists(language) {
  const charts = (await getLanguageCharts(language))
    .filter((chart) => chart.isLanguageChart)
    .slice(0, CHARTS_PER_LANGUAGE);

  const [chartSongs, newSongs] = await Promise.all([
    Promise.all(charts.map((chart) => getPlaylistSongs(chart.id, 50))),
    getNewSongs(language, 50),
  ]);

  const counts = new Map();
  for (const songs of chartSongs) countArtists(songs, CHART_WEIGHT, counts);
  countArtists(newSongs, 1, counts);

  const artists = [...counts.values()]
    .sort((a, b) => b.score - a.score)
    .slice(0, ARTISTS_PER_LANGUAGE)
    .map(({ score, ...artist }) => ({ ...artist, language }));

  return artists.length ? artists : null;
}

/**
 * → [{ id, name, image, cover, language }], most played first.
 * `image` is empty for artists without a photo; `cover` is one of their songs' covers.
 */
export async function getLanguageArtists(language) {
  try {
    return await getOrSet(`tasteArtists2:${language}`, CATALOG_CACHE_TTL.languageArtists, () =>
      buildLanguageArtists(language).then((list) => {
        if (!list) throw new Error('no artists');
        return list;
      })
    );
  } catch {
    return [];
  }
}

/** → artists for the chosen languages, first language leading (~60%) */
export async function listTasteArtists(languages, { limit = 30, offset = 0 } = {}) {
  const langs = languages.length ? languages : [DEFAULT_LANGUAGE];
  const lists = await Promise.all(langs.map((lang) => getLanguageArtists(lang)));
  // → no photo of the artist → the cover of one of their songs
  const all = blendLists(lists).map(({ cover, ...artist }) => ({
    ...artist,
    image: artist.image.length ? artist.image : cover,
  }));
  return { results: all.slice(offset, offset + limit), total: all.length };
}

// ---------------------------------------------------------------------------
// Step 3 + 4: albums and playlists from the picked artists
// ---------------------------------------------------------------------------

async function loadArtistPages(artistIds) {
  const pages = await Promise.all(artistIds.map((id) => getArtistPage(id)));
  return pages.filter(Boolean);
}

function preferLanguages(items, languages) {
  if (!languages.length) return items;
  const matching = items.filter((item) => !item.language || languages.includes(item.language));
  return matching.length ? matching : items;
}

export async function listTasteAlbums(artistIds, languages = []) {
  const pages = await loadArtistPages(artistIds);
  const albums = interleave(pages.map((page) => preferLanguages(page.albums, languages)));
  return albums.slice(0, MAX_ALBUMS);
}

function genreOptions(languages) {
  // → editorial moods are Hindi playlists, so only offer them when Hindi is in
  if (languages.length && !languages.includes(DEFAULT_LANGUAGE)) return [];
  return GENRE_MAP.map((genre) => ({
    id: genre.slug,
    name: genre.name,
    type: 'genre',
    image: [], // → shown as text chips
  }));
}

export async function listTastePlaylists(artistIds, languages = []) {
  const langs = languages.length ? languages : [DEFAULT_LANGUAGE];
  const [pages, chartLists] = await Promise.all([
    loadArtistPages(artistIds),
    Promise.all(langs.map((lang) => getLanguageCharts(lang))),
  ]);

  const artistPlaylists = interleave(pages.map((page) => preferLanguages(page.playlists, langs)));
  const charts = interleave(chartLists.map((list) => list.filter((chart) => chart.isLanguageChart)))
    .map(({ isLanguageChart, ...chart }) => chart);

  return {
    playlists: interleave([artistPlaylists, charts]).slice(0, MAX_PLAYLISTS),
    genres: genreOptions(languages),
  };
}

/** → artist ids that appear most in a playlist (for "picked playlist" scores) */
export async function playlistTopArtists(playlistId, max = 10) {
  const songs = await getPlaylistSongs(playlistId, 50);
  const counts = new Map();
  countArtists(songs, 1, counts);
  return [...counts.values()].sort((a, b) => b.score - a.score).slice(0, max);
}
