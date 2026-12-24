import { getGenreBySlug } from '../config/genreConfig.js';
import ListeningDaily, { LEGACY_GUEST_SONG_ID } from '../models/ListeningDaily.js';
import TasteProfile from '../models/TasteProfile.js';
import UserSongStats from '../models/UserSongStats.js';
import { getIstDayKey } from '../utils/istDayKey.js';
import { DEFAULT_LANGUAGE } from '../utils/languageBlend.js';
import {
  getAlbumSongs,
  getArtistPage,
  getArtistTopSongs,
  getNewSongs,
  getPlaylistSongs,
  getRadioSongs,
  getSongsByIds,
  getTrendingSongs,
} from './catalogSourcesService.js';
import { activeGuestMix, homeLanguages, mixInGuest, rankedLanguages, topEntries } from './tasteService.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const SOURCE_TIMEOUT_MS = 4000;
// → a play counts as "listened" after 30s (unlocks mixes, seeds them)
export const MIN_LISTEN_MS = 30 * 1000;
const GUEST_PLAY_MS = 14 * DAY_MS;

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
  // → recent listening leads; a language heard once or twice is not a taste yet
  const top = rankedLanguages(profile).slice(0, 4);
  const floor = (top[0]?.weight ?? 0) * 0.2;
  const learned = top.filter((l) => l.weight >= floor).map((l) => l.id);
  const all = [...new Set([...(home.isDefault ? [] : home.languages), ...learned])];
  return all.length ? all : [DEFAULT_LANGUAGE];
}

/** → what a user played as a guest before logging in (kept 14 days), newest first */
async function guestPlays(key) {
  if (key?.listenerType !== 'user') return [];
  const profile = await TasteProfile.findOne(key).select({ guestMix: 1 }).lean();
  return activeGuestMix(profile).plays.filter(
    (play) => Date.now() - new Date(play.lastPlayedAt).getTime() < GUEST_PLAY_MS
  );
}

/** → song ids this listener played in the last `days` days */
export async function recentlyPlayedIds(key, days = 3) {
  if (!key) return new Set();
  const fromKey = getIstDayKey(new Date(Date.now() - (days - 1) * DAY_MS));
  const [rows, asGuest] = await Promise.all([
    ListeningDaily.find({
      listenerType: key.listenerType,
      listenerId: key.listenerId,
      dayKey: { $gte: fromKey },
    })
      .select({ songId: 1 })
      .lean(),
    guestPlays(key),
  ]);
  const heardAsGuest = asGuest.filter((play) => getIstDayKey(new Date(play.lastPlayedAt)) >= fromKey);
  return new Set([...rows, ...heardAsGuest].map((row) => row.songId));
}

/** → filter: songs listened to for 30s+ in the last 14 days, `excludeIds` left out */
export const recentListens = (key, excludeIds = []) => ({
  listenerType: key.listenerType,
  listenerId: key.listenerId,
  dayKey: { $gte: getIstDayKey(new Date(Date.now() - 13 * DAY_MS)) },
  songId: { $nin: [LEGACY_GUEST_SONG_ID, ...excludeIds] },
  listenedMs: { $gte: MIN_LISTEN_MS },
});

/**
 * → latest songs listened to for 30s+ (last 14 days), newest first.
 * After a login about a third of them are the songs played as a guest.
 * { songIds, lastPlayAt } · no songIds = nothing listened yet.
 */
export async function recentPlays(key, limit = 5) {
  if (!key) return { songIds: [], lastPlayAt: null };
  const [rows, asGuest] = await Promise.all([
    ListeningDaily.find(recentListens(key))
      .sort({ lastPlayedAt: -1 })
      .limit(limit * 3)
      .select({ songId: 1, lastPlayedAt: 1 })
      .lean(),
    guestPlays(key),
  ]);

  // → same song on several days → once
  const own = [...new Set(rows.map((row) => row.songId))];
  const songIds = mixInGuest(own, asGuest.map((play) => play.songId)).slice(0, limit);
  const lastPlays = [rows[0], asGuest[0]].filter(Boolean).map((row) => new Date(row.lastPlayedAt));
  return { songIds, lastPlayAt: lastPlays.length ? new Date(Math.max(...lastPlays)) : null };
}

/**
 * → when the listener last played (30s+, last 14 days) a song NOT in `excludeIds`.
 * Mixes use it so playing a mix never counts as new listening for that mix.
 */
export async function latestPlayOutside(key, excludeIds) {
  if (!key) return null;
  const row = await ListeningDaily.findOne(recentListens(key, excludeIds))
    .sort({ lastPlayedAt: -1 })
    .select({ lastPlayedAt: 1 })
    .lean();
  return row?.lastPlayedAt ?? null;
}

// → a "real" listen: 90s+, and most of the song
const STRONG_LISTEN_MS = 90 * 1000;
const STRONG_LISTEN_SHARE = 0.6;

/**
 * → the song to build "Because you listened to" around:
 * the latest song really listened to (last 14 days), else the latest 30s+ play.
 * Plays from before the login (as a guest) count too.
 * { songId, title, artist, artworkUrl } or null when nothing was played yet.
 */
export async function pickSeedPlay(key) {
  if (!key) return null;
  const [own, asGuest] = await Promise.all([
    ListeningDaily.find(recentListens(key))
      .sort({ lastPlayedAt: -1 })
      .limit(30)
      .select({ songId: 1, title: 1, artist: 1, artworkUrl: 1, durationSec: 1, listenedMs: 1, lastPlayedAt: 1 })
      .lean(),
    guestPlays(key),
  ]);
  const rows = asGuest.length
    ? [...own, ...asGuest].sort((a, b) => new Date(b.lastPlayedAt) - new Date(a.lastPlayedAt))
    : own;

  const isStrong = (row) =>
    row.listenedMs >= Math.max(STRONG_LISTEN_MS, (row.durationSec ?? 0) * 1000 * STRONG_LISTEN_SHARE);
  const row = rows.find(isStrong) ?? rows[0];
  if (!row) return null;
  return { songId: row.songId, title: row.title, artist: row.artist, artworkUrl: row.artworkUrl };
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

// ---------------------------------------------------------------------------
// Our own signals around a seed
// ---------------------------------------------------------------------------

const CO_LISTEN_DAYS = 60;
const CO_LISTEN_MAX_LISTENERS = 100;

/**
 * "Listeners who played this also played" → from our own ListeningDaily (30s+ plays).
 * Returns { songs, counts: Map songId → listeners in common }.
 */
async function coListenedSongs(seedId, key, limit = 15) {
  const since = getIstDayKey(new Date(Date.now() - CO_LISTEN_DAYS * DAY_MS));
  const listened = { dayKey: { $gte: since }, listenedMs: { $gte: MIN_LISTEN_MS } };

  const fans = await ListeningDaily.find({ songId: seedId, ...listened })
    .select({ listenerType: 1, listenerId: 1 })
    .limit(CO_LISTEN_MAX_LISTENERS)
    .lean();
  // → rows are per day, so a daily fan comes back many times: keep each listener once
  const others = [
    ...new Map(fans.map((row) => [`${row.listenerType}:${row.listenerId}`, row])).values(),
  ].filter((row) => !(row.listenerType === key?.listenerType && row.listenerId === key?.listenerId));
  if (!others.length) return { songs: [], counts: new Map() };

  const rows = await ListeningDaily.aggregate([
    {
      $match: {
        ...listened,
        songId: { $nin: [seedId, LEGACY_GUEST_SONG_ID] },
        $or: others.map(({ listenerType, listenerId }) => ({ listenerType, listenerId })),
      },
    },
    { $group: { _id: '$songId', listeners: { $addToSet: '$listenerId' } } },
    { $project: { together: { $size: '$listeners' } } },
    { $sort: { together: -1 } },
    { $limit: limit * 2 },
  ]);

  const counts = new Map(rows.map((row) => [row._id, row.together]));
  const songs = await getSongsByIds(rows.slice(0, limit).map((row) => row._id));
  return { songs, counts };
}

/**
 * → songs from the artist's own playlists ("This Is X", "Best of X"): curated "goes well with".
 * Big charts the artist is merely featured in are skipped, they say little about the seed.
 */
async function artistPlaylistSongs(artist, playlists = 2, perPlaylist = 10) {
  const name = String(artist?.name ?? '').trim().toLowerCase();
  if (!artist?.id || name.length < 3) return [];
  const page = await getArtistPage(artist.id);
  const own = (page?.playlists ?? []).filter((p) => String(p.name ?? '').toLowerCase().includes(name));
  const picked = sample(own, playlists);
  const lists = await Promise.all(picked.map((p) => getPlaylistSongs(p.id, 50)));
  return lists.flatMap((songs) => sample(songs, perPlaylist));
}

/**
 * → neighbour artists: the ones the radio keeps returning next to the seed,
 * then their own top songs (we pick the songs, the radio only hints who is close).
 */
async function neighbourArtistSongs(seedId, seedArtists, artists = 3, perArtist = 4) {
  const radio = await getRadioSongs(seedId);
  const counts = new Map();
  for (const id of radio.flatMap(primaryArtistIds)) {
    if (!seedArtists.has(id)) counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  const top = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, artists * 2).map(([id]) => id);
  return songsOfArtists(sample(top, artists), perArtist);
}

/** → similar artists of the seed's first artists (artist pages) */
async function seedSimilarSongs(seedArtists) {
  const lists = await Promise.all(seedArtists.slice(0, 2).map((id) => similarArtistSongs(id, 2, 5)));
  return lists.flat();
}

/** → the seed's album mates */
async function albumSongs(seed, count = 6) {
  return seed?.album?.id ? sample(await getAlbumSongs(seed.album.id), count) : [];
}

/** → songs of artists the listener played in the last few plays (session context) */
async function sessionArtistSongs(key, seedArtists) {
  const { songIds } = await recentPlays(key, 3);
  const recent = await getSongsByIds(songIds);
  const artists = [...new Set(recent.flatMap(primaryArtistIds))].filter((id) => !seedArtists.has(id));
  return songsOfArtists(artists.slice(0, 2), 5);
}

/**
 * → everything that could play after `seed`, for this listener.
 * Our own sources lead; the source radio is just one small input.
 * Returns { pool, coCounts }.
 */
export async function gatherUpNextCandidates({ key, profile, seed, languages }) {
  const seedArtists = primaryArtistIds(seed);
  const seedArtistSet = new Set(seedArtists);
  const [lead] = seedArtists;
  const leadArtist = seed?.artists?.primary?.[0];

  const sources = {
    seedArtist: seedArtists.length ? songsOfArtists(seedArtists.slice(0, 2), 6) : [],
    album: albumSongs(seed),
    similar: seedArtists.length ? seedSimilarSongs(seedArtists) : [],
    neighbour: seed ? neighbourArtistSongs(seed.id, seedArtistSet) : [],
    artistPlaylist: leadArtist ? artistPlaylistSongs(leadArtist) : [],
    coListened: seed ? coListenedSongs(seed.id, key) : { songs: [] },
    session: sessionArtistSongs(key, seedArtistSet),
    tasteArtist: tasteArtistSongs(profile, seedArtistSet),
    // → a few charts songs only: Up Next is about the seed, not about what's hot
    trending: trendingSongs(languages, 6),
    // → fresh songs in the listener's first language, so a seed in another language
    //   still leaves enough of their own language to fill the list
    newRelease: getNewSongs(languages[0], 40).then((songs) => sample(songs, 10)),
    genre: moodSongs(profile),
    pickedPlaylist: pickedPlaylistSongs(profile),
    loved: lovedSongs(key),
    // → the source radio: a handful only, never the whole list
    radio: seed ? getRadioSongs(seed.id).then((songs) => sample(songs, 10)) : [],
  };

  const names = Object.keys(sources);
  const lists = await Promise.all(names.map((name) => withTimeout(sources[name])));
  const co = lists[names.indexOf('coListened')] ?? {};
  lists[names.indexOf('coListened')] = co.songs ?? [];

  return {
    pool: buildPool(names.map((name, i) => [name, lists[i]])),
    coCounts: co.counts ?? new Map(),
  };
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
