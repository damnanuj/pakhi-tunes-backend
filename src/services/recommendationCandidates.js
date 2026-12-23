import { getGenreBySlug } from '../config/genreConfig.js';
import ListeningDaily, { LEGACY_GUEST_SONG_ID } from '../models/ListeningDaily.js';
import UserSongStats from '../models/UserSongStats.js';
import { getIstDayKey } from '../utils/istDayKey.js';
import {
  getArtistPage,
  getArtistTopSongs,
  getNewSongs,
  getPlaylistSongs,
  getRadioSongs,
  getSongsByIds,
  getTrendingSongs,
} from './catalogSourcesService.js';
import { homeLanguages, topEntries } from './tasteService.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const SOURCE_TIMEOUT_MS = 4000;
// → a play counts as "listened" after 30s (unlocks mixes, seeds them)
export const MIN_LISTEN_MS = 30 * 1000;
export const DEFAULT_LANGUAGE = 'hindi';

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

/** → a slow source gives up and returns the fallback, the rest keep going */
export function withTimeout(promise, ms = SOURCE_TIMEOUT_MS, fallback = []) {
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(fallback), ms);
  });
  return Promise.race([Promise.resolve(promise).catch(() => fallback), timeout]).finally(() =>
    clearTimeout(timer)
  );
}

/** → n random items, order shuffled */
export function sample(list, n) {
  const copy = [...(list ?? [])];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy.slice(0, n);
}

export const primaryArtistIds = (song) =>
  (song?.artists?.primary ?? []).map((a) => String(a.id)).filter(Boolean);

/** → listener languages in order: Home languages (DNA first), then learned, else Hindi */
export function listenerLanguages(profile) {
  const home = homeLanguages(profile);
  // → a language heard once or twice is not a taste yet
  const top = topEntries(profile, 'languages', 4);
  const floor = (top[0]?.score ?? 0) * 0.2;
  const learned = top.filter((l) => l.score >= floor).map((l) => l.id);
  const all = [...new Set([...(home.isDefault ? [] : home.languages), ...learned])];
  return all.length ? all : [DEFAULT_LANGUAGE];
}

/** → song ids this listener played in the last `days` days */
export async function recentlyPlayedIds(key, days = 3) {
  if (!key) return new Set();
  const fromKey = getIstDayKey(new Date(Date.now() - (days - 1) * DAY_MS));
  const rows = await ListeningDaily.find({
    listenerType: key.listenerType,
    listenerId: key.listenerId,
    dayKey: { $gte: fromKey },
  })
    .select({ songId: 1 })
    .lean();
  return new Set(rows.map((row) => row.songId));
}

/**
 * → latest songs listened to for 30s+ (last 14 days), newest first.
 * { songIds, lastPlayAt } · no songIds = nothing listened yet.
 */
export async function recentPlays(key, limit = 5) {
  if (!key) return { songIds: [], lastPlayAt: null };
  const rows = await ListeningDaily.find({
    listenerType: key.listenerType,
    listenerId: key.listenerId,
    dayKey: { $gte: getIstDayKey(new Date(Date.now() - 13 * DAY_MS)) },
    songId: { $ne: LEGACY_GUEST_SONG_ID },
    listenedMs: { $gte: MIN_LISTEN_MS },
  })
    .sort({ lastPlayedAt: -1 })
    .limit(limit * 3)
    .select({ songId: 1, lastPlayedAt: 1 })
    .lean();

  // → same song on several days → once
  const songIds = [...new Set(rows.map((row) => row.songId))].slice(0, limit);
  return { songIds, lastPlayAt: rows[0]?.lastPlayedAt ?? null };
}

// ---------------------------------------------------------------------------
// Sources → each returns songs, tagged later with its source name
// ---------------------------------------------------------------------------

async function songsOfArtists(artistIds, perArtist) {
  const lists = await Promise.all(artistIds.map((id) => getArtistTopSongs(id, 20)));
  return lists.flatMap((songs) => sample(songs, perArtist));
}

async function similarArtistSongs(artistId, artists = 2, perArtist = 8) {
  const page = await getArtistPage(artistId);
  const similar = sample(page?.similarArtists ?? [], artists).map((a) => a.id);
  return songsOfArtists(similar, perArtist);
}

async function tasteArtistSongs(profile, excludeIds, artists = 2, perArtist = 8) {
  const pool = [
    ...(profile?.picks?.artists ?? []).map((a) => a.id),
    ...topEntries(profile, 'artists', 8).map((a) => a.id),
  ].filter((id) => !excludeIds.has(id));
  return songsOfArtists(sample([...new Set(pool)], artists), perArtist);
}

async function trendingSongs(languages, perLanguage = 12) {
  const lists = await Promise.all(languages.slice(0, 2).map((lang) => getTrendingSongs(lang, 50)));
  return lists.flatMap((songs) => sample(songs, perLanguage));
}

async function moodSongs(profile, count = 12) {
  const slugs = [...(profile?.picks?.genres ?? []), ...topEntries(profile, 'genres', 3).map((g) => g.id)];
  const genre = getGenreBySlug(sample([...new Set(slugs)], 1)[0]);
  const playlist = sample(genre?.playlists ?? [], 1)[0];
  return playlist ? sample(await getPlaylistSongs(playlist.id, 50), count) : [];
}

async function pickedPlaylistSongs(profile, count = 12) {
  const playlist = sample(profile?.picks?.playlists ?? [], 1)[0];
  return playlist ? sample(await getPlaylistSongs(playlist.id, 50), count) : [];
}

/** → a few songs the user loved but has not played for `idleDays` (users only) */
async function lovedSongs(key, count = 5, idleDays = 7) {
  if (key?.listenerType !== 'user') return [];
  const rows = await UserSongStats.find({
    userId: key.listenerId,
    lastPlayedAt: { $lt: new Date(Date.now() - idleDays * DAY_MS) },
  })
    .sort({ totalListenedMs: -1 })
    .limit(30)
    .select({ songId: 1 })
    .lean();
  return getSongsByIds(sample(rows, count).map((row) => row.songId));
}

// ---------------------------------------------------------------------------
// Pool
// ---------------------------------------------------------------------------

/** → Map songId → { song, sources:Set } from many named song lists */
export function buildPool(namedLists) {
  const pool = new Map();
  for (const [source, songs] of namedLists) {
    for (const song of songs ?? []) {
      if (!song?.id || !song.downloadUrl?.length) continue;
      const entry = pool.get(song.id) ?? { song, sources: new Set() };
      entry.sources.add(source);
      pool.set(song.id, entry);
    }
  }
  return pool;
}

/** → everything that could play after `seed`, for this listener */
export async function gatherUpNextCandidates({ key, profile, seed, languages }) {
  const seedArtist = primaryArtistIds(seed)[0];
  const seedArtists = new Set(primaryArtistIds(seed));

  const sources = {
    radio: seed ? getRadioSongs(seed.id) : [],
    seedArtist: seedArtist ? songsOfArtists([seedArtist], 10) : [],
    similar: seedArtist ? similarArtistSongs(seedArtist) : [],
    tasteArtist: tasteArtistSongs(profile, seedArtists),
    trending: trendingSongs(languages),
    // → fresh songs in the listener's first language, so a seed in another language
    //   still leaves enough of their own language to fill the list
    newRelease: getNewSongs(languages[0], 40).then((songs) => sample(songs, 10)),
    genre: moodSongs(profile),
    pickedPlaylist: pickedPlaylistSongs(profile),
    loved: lovedSongs(key),
  };

  const names = Object.keys(sources);
  const lists = await Promise.all(names.map((name) => withTimeout(sources[name])));
  return buildPool(names.map((name, i) => [name, lists[i]]));
}

export {
  lovedSongs,
  moodSongs,
  pickedPlaylistSongs,
  similarArtistSongs,
  songsOfArtists,
  tasteArtistSongs,
  trendingSongs,
};
