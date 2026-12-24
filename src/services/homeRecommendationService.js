import { createHash } from 'node:crypto';
import Mix from '../models/Mix.js';
import { getOrSet } from '../utils/catalogCache.js';
import {
  getAlbumSongs,
  getArtistLatestSongs,
  getArtistPage,
  getFeaturedPlaylists,
  getNewSongs,
  getSongsByIds,
  getTrendingSongs,
} from './catalogSourcesService.js';
import {
  listenerLanguages,
  pickSeedPlay,
  primaryArtistIds,
  recentPlays,
  recentlyPlayedIds,
  withTimeout,
} from './recommendationCandidates.js';
import { getUpNext } from './recommendationService.js';
import { isPlaceholderImage } from '../scrapers/catalogScraperShared.js';
import { NEW_RELEASE_LANGUAGE_SLUGS } from '../scrapers/newReleasesScraper.js';
import { blendLists } from '../utils/languageBlend.js';
import { activeGuestMix, getTasteProfile, topEntries } from './tasteService.js';

/**
 * Personal Home rows built on top of the Up Next engine and the catalog cache.
 */

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
// → same seed = same row for a while, so Home doesn't reshuffle on every open
const BECAUSE_TTL_MS = 6 * HOUR_MS;
// → built a little longer than asked, so dropping mix songs on read still fills the row
const BECAUSE_SPARE = 6;
// → a discovery row: songs heard in this window never come back here
const PLAYED_WINDOW_DAYS = 14;

const listenerTag = (key) => `${key.listenerType}:${key.listenerId}`;

/** → every song in the listener's current Daily Mixes */
async function mixSongIds(key) {
  const doc = await Mix.findOne({ listenerType: key.listenerType, listenerId: key.listenerId })
    .select({ 'mixes.songs.id': 1 })
    .lean();
  return new Set((doc?.mixes ?? []).flatMap((mix) => (mix.songs ?? []).map((song) => song.id)));
}

// ---------------------------------------------------------------------------
// Because you listened to
// ---------------------------------------------------------------------------

/**
 * "Because you listened to X": songs around the latest real listen.
 * → no song from the Daily Mixes, nothing played in the last 14 days
 * → { seed: { id, name, artist, image }, results: [song + reason] } · seed null = nothing played yet
 */
export async function getBecauseYouListened(key, limit = 12) {
  const seedPlay = await pickSeedPlay(key);
  if (!seedPlay) return { seed: null, results: [] };

  // → read once: the build skips these songs, and so does every later read
  const mixIds = mixSongIds(key);
  const [built, inMixes] = await Promise.all([
    getOrSet(`because:${listenerTag(key)}:${seedPlay.songId}:${limit}`, BECAUSE_TTL_MS, async () => {
      const [mixed, played] = await Promise.all([mixIds, recentlyPlayedIds(key, PLAYED_WINDOW_DAYS)]);
      const songs = await getUpNext({
        key,
        seedSongId: seedPlay.songId,
        exclude: [...mixed, ...played],
        limit: limit + BECAUSE_SPARE,
        withReasons: true,
      });
      // → never cache an empty row: the next read tries again
      if (!songs.length) throw new Error('no songs for this seed');
      return songs;
    }).catch(() => []),
    // → mixes may rebuild after the row was cached: drop their songs on every read
    mixIds,
  ]);

  return {
    seed: {
      id: seedPlay.songId,
      name: seedPlay.title,
      artist: seedPlay.artist,
      image: seedPlay.artworkUrl,
    },
    results: built.filter((song) => !inMixes.has(song.id)).slice(0, limit),
  };
}

// ---------------------------------------------------------------------------
// New from your artists
// ---------------------------------------------------------------------------

// → "new" = released in the last 60 days
const NEW_WINDOW_DAYS = 60;
const MAX_ARTISTS = 15;
const RELEASES_PER_ARTIST = 3;
// → album pages looked up for a real release date (cached, shared with the album page)
const MAX_ALBUM_LOOKUPS = 20;
const MAX_PER_ARTIST = 2;
// → an album counts as theirs when they lead at least half of its tracks (not a compilation)
const MIN_ALBUM_LEAD_SHARE = 0.5;
const LOOKUP_TIMEOUT_MS = 4000;
const NEW_FROM_ARTISTS_TTL_MS = 2 * HOUR_MS;
// → affinity: DNA pick 1 · learned artists 0.5..1 by score · just-played artists 0.6
const LEARNED_MIN_AFFINITY = 0.5;
const RECENT_AFFINITY = 0.6;
const AFFINITY_WEIGHT = 0.6;
const FRESHNESS_WEIGHT = 0.4;
// → freshness when no release date is known (albums only carry a year upstream)
const UNKNOWN_DATE_FRESHNESS = 0.3;
const UNKNOWN_DATE_SONG_FRESHNESS = 0.5;

const parseDate = (value) => {
  const date = value ? new Date(value) : null;
  return date && !Number.isNaN(date.getTime()) ? date : null;
};
const ageInDays = (date) => Math.max(0, (Date.now() - date.getTime()) / DAY_MS);

/** → this year counts as recent; in Jan-Feb last year does too */
function isRecentYear(year) {
  const now = new Date();
  const value = Number(year);
  return value === now.getFullYear() || (now.getMonth() < 2 && value === now.getFullYear() - 1);
}

/** → the listener's artists, best first: [{ id, name, affinity }] */
async function listenerArtists(key, profile) {
  const artists = new Map();
  const add = (id, name, affinity) => {
    if (!id) return;
    const current = artists.get(String(id));
    if (current && current.affinity >= affinity) return;
    artists.set(String(id), { id: String(id), name: name || current?.name || '', affinity });
  };

  // → added first, so a long list of DNA artists never pushes out the ones from before login
  for (const artist of activeGuestMix(profile).artists) add(artist.id, artist.name, 1);
  for (const artist of profile?.picks?.artists ?? []) add(artist.id, artist.name, 1);

  const learned = topEntries(profile, 'artists', 10);
  const best = learned[0]?.score || 1;
  for (const artist of learned) {
    add(artist.id, artist.name, LEARNED_MIN_AFFINITY + (1 - LEARNED_MIN_AFFINITY) * (artist.score / best));
  }

  // → lead artists of the latest plays
  const { songIds } = await recentPlays(key, 10);
  const songs = await withTimeout(getSongsByIds(songIds), LOOKUP_TIMEOUT_MS);
  for (const song of songs) {
    const lead = song.artists?.primary?.[0];
    if (lead) add(lead.id, lead.name, RECENT_AFFINITY);
  }

  return [...artists.values()].sort((a, b) => b.affinity - a.affinity).slice(0, MAX_ARTISTS);
}

// → playlist-style album names: old songs packed into a new release, not new music
const COMPILATION_NAME =
  /\b(hits|mix|mixes|mashup|lo-?fi|party|bollywood|best of|grooves|feels|vibes|non ?stop|chartbusters|bangers|essentials|collection|trending|top \d+|songs|playlist|jukebox)\b/i;

const decode = (text) => String(text ?? '').replace(/&quot;/g, '"').replace(/&amp;/g, '&');

/**
 * → false for an old song dressed up as new:
 * a ℗ year older than the release, a film song sitting on someone else's album,
 * or a compilation-sounding album.
 */
function isFreshSong(song, date) {
  const albumName = decode(song.album?.name);
  if (COMPILATION_NAME.test(albumName)) return false;

  const film = decode(song.name).match(/\(From "([^"]+)"\)/i)?.[1];
  if (film && !albumName.toLowerCase().includes(film.toLowerCase())) return false;

  const copyrightYear = Number(String(song.copyright ?? '').match(/\b(19|20)\d{2}\b/)?.[0]);
  const releaseYear = date ? date.getFullYear() : Number(song.year);
  // → January releases often still carry last year's ℗
  const januaryGrace = date && date.getMonth() === 0 && copyrightYear === releaseYear - 1;
  return !(copyrightYear && releaseYear && copyrightYear < releaseYear && !januaryGrace);
}

const freshnessOf = (date, unknown) =>
  date ? Math.max(0, 1 - ageInDays(date) / NEW_WINDOW_DAYS) : unknown;

/** → the newest song of a list of album tracks, as its release date */
function latestReleaseDate(songs) {
  const dates = songs.map((song) => parseDate(song.releaseDate)).filter(Boolean);
  return dates.length ? new Date(Math.max(...dates.map(Number))) : null;
}

/**
 * Every new release by the listener's artists, scored.
 * → each artist's newest songs, plus the new-releases pages of the listener's languages
 * → albums and singles from each artist's latest releases, dated by their tracks
 */
async function gatherNewReleases(artists, languages) {
  const byId = new Map(artists.map((artist) => [artist.id, { ...artist, image: [] }]));

  const [pages, latestLists, songLists] = await Promise.all([
    Promise.all(artists.map((artist) => withTimeout(getArtistPage(artist.id), LOOKUP_TIMEOUT_MS, null))),
    Promise.all(artists.map((artist) => withTimeout(getArtistLatestSongs(artist.id), LOOKUP_TIMEOUT_MS))),
    Promise.all(languages.map((language) => withTimeout(getNewSongs(language, 100)))),
  ]);

  // → albums of this year, best-loved artists first, a few per artist
  const shortlist = [];
  pages.forEach((page, i) => {
    if (!page) return;
    const artist = byId.get(artists[i].id);
    artist.name = page.artist?.name || artist.name;
    artist.image = (page.artist?.image ?? []).filter((link) => !isPlaceholderImage(link.url));
    const recentAlbums = (page.latestReleases ?? []).filter(
      (album) => isRecentYear(album.year) && !COMPILATION_NAME.test(decode(album.name))
    );
    for (const album of recentAlbums.slice(0, RELEASES_PER_ARTIST)) {
      shortlist.push({ album, artist });
    }
  });
  const albums = shortlist.slice(0, MAX_ALBUM_LOOKUPS);
  const tracks = await Promise.all(
    albums.map(({ album }) => withTimeout(getAlbumSongs(album.id, 30), LOOKUP_TIMEOUT_MS, []))
  );

  const items = [];
  const albumIds = new Set();
  const songIds = new Set();
  const push = (item, date, unknownFreshness) => {
    if (date && ageInDays(date) > NEW_WINDOW_DAYS) return;
    const score =
      AFFINITY_WEIGHT * item.artist.affinity + FRESHNESS_WEIGHT * freshnessOf(date, unknownFreshness);
    items.push({ ...item, releaseDate: date ? date.toISOString() : null, score });
  };

  albums.forEach(({ album, artist }, i) => {
    const songs = tracks[i] ?? [];
    const led = songs.filter((song) => primaryArtistIds(song).includes(artist.id)).length;
    if (songs.length && led / songs.length < MIN_ALBUM_LEAD_SHARE) return;
    const date = latestReleaseDate(songs);
    const playable = songs.filter((song) => song.downloadUrl?.length && isFreshSong(song, date));
    // → tracks came back, but all of them are old songs → not a new release
    if (songs.length && !playable.length) return;
    albumIds.add(album.id);
    playable.forEach((song) => songIds.add(song.id));

    // → a one-track single plays straight from the card
    if (playable.length === 1) {
      const [song] = playable;
      push({ type: 'song', kind: 'single', id: song.id, name: song.name, image: song.image, year: album.year, artist, song, songIds: [song.id] }, date, UNKNOWN_DATE_FRESHNESS);
      return;
    }
    push(
      { type: 'album', kind: 'album', id: album.id, name: album.name, image: album.image, year: album.year, artist, songCount: songs.length, songIds: songs.map((s) => s.id) },
      date,
      UNKNOWN_DATE_FRESHNESS
    );
  });

  // → new songs by these artists, unless their album or the song itself is already in
  for (const song of [...latestLists.flat(), ...songLists.flat()]) {
    if (!song?.downloadUrl?.length) continue;
    if (songIds.has(song.id) || (song.album?.id && albumIds.has(String(song.album.id)))) continue;
    const artistId = primaryArtistIds(song).find((id) => byId.has(id));
    if (!artistId) continue;
    const date = parseDate(song.releaseDate);
    if (!isFreshSong(song, date)) continue;
    songIds.add(song.id);
    push(
      { type: 'song', kind: 'song', id: song.id, name: song.name, image: song.image, year: song.year, artist: byId.get(artistId), song, songIds: [song.id] },
      date,
      UNKNOWN_DATE_SONG_FRESHNESS
    );
  }

  return groupAlbumSongs(items).sort((a, b) => b.score - a.score);
}

/** → 2+ new songs of one artist from the same album → one album card instead */
function groupAlbumSongs(items) {
  const groups = new Map();
  for (const item of items) {
    const album = item.song?.album;
    if (item.kind !== 'song' || !album?.id) continue;
    const groupKey = `${item.artist.id}:${album.id}`;
    groups.set(groupKey, [...(groups.get(groupKey) ?? []), item]);
  }

  const grouped = new Set();
  const albums = [];
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const [best] = group;
    group.forEach((item) => grouped.add(item));
    albums.push({
      type: 'album',
      kind: 'album',
      id: String(best.song.album.id),
      name: decode(best.song.album.name),
      image: best.image,
      year: best.year,
      artist: best.artist,
      songCount: group.length,
      songIds: group.map((item) => item.id),
      releaseDate: best.releaseDate,
      score: Math.max(...group.map((item) => item.score)),
    });
  }
  // → a song whose album already has its own card (by any of their artists) goes
  const albumIds = new Set([...items, ...albums].filter((item) => item.type === 'album').map((item) => item.id));
  const songs = items.filter(
    (item) => !grouped.has(item) && !(item.type === 'song' && albumIds.has(String(item.song?.album?.id)))
  );
  return [...songs, ...albums];
}

/** → best first, at most 2 per artist, nothing the listener already played */
function pickReleases(items, played, limit) {
  const perArtist = new Map();
  const picked = [];
  for (const item of items) {
    if (picked.length >= limit) break;
    if (item.songIds.length && item.songIds.every((id) => played.has(id))) continue;
    const count = perArtist.get(item.artist.id) ?? 0;
    if (count >= MAX_PER_ARTIST) continue;
    perArtist.set(item.artist.id, count + 1);
    picked.push(item);
  }
  return picked;
}

const toRelease = ({ songIds, score, artist, ...item }) => ({
  ...item,
  artist: { id: artist.id, name: artist.name, image: artist.image },
});

/**
 * "New from your artists": releases of the last 60 days by the listener's
 * DNA artists, learned favourites and just-played artists.
 * → { results: [{ type: 'song'|'album', kind, id, name, image, releaseDate, year, artist, song?, songCount? }] }
 */
export async function getNewFromArtists(key, limit = 12) {
  if (!key) return { results: [] };
  const profile = await getTasteProfile(key);
  const [artists, played] = await Promise.all([
    listenerArtists(key, profile),
    recentlyPlayedIds(key, PLAYED_WINDOW_DAYS),
  ]);
  if (!artists.length) return { results: [] };

  const languages = listenerLanguages(profile).slice(0, 3);
  // → same artists + languages = same catalog work, so it is cached for a while
  const signature = createHash('sha1')
    .update(JSON.stringify([artists.map((a) => [a.id, a.affinity.toFixed(2)]), languages]))
    .digest('hex')
    .slice(0, 12);

  const items = await getOrSet(`newFromArtists:${listenerTag(key)}:${signature}`, NEW_FROM_ARTISTS_TTL_MS, async () => {
    const found = await gatherNewReleases(artists, languages);
    if (!found.length) throw new Error('no new releases');
    return found;
  }).catch(() => []);

  // → played filter on every read, so a song played since the cache was built drops out
  return { results: pickReleases(items, played, limit).map(toRelease) };
}

// ---------------------------------------------------------------------------
// Trending playlists and songs
// ---------------------------------------------------------------------------

// → no DNA and no clear listening yet: a mixed row, Hindi leading
const TRENDING_DEFAULT_LANGUAGES = ['hindi', 'punjabi', 'english'];
// → the row is always a blend: one-language listeners get the defaults after theirs
const TRENDING_MIN_LANGUAGES = 3;
const TRENDING_MAX_LANGUAGES = 4;
// → tiny playlists feel empty when opened
const MIN_PLAYLIST_SONGS = 10;
const TRENDING_ARTIST_COUNT = 8;

const normalise = (text) => String(text ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

/** → languages for the trending rows, the listener's own first */
function trendingLanguages(profile) {
  // → no taste yet → ['hindi'] → hindi, punjabi, english
  const own = listenerLanguages(profile).slice(0, TRENDING_MAX_LANGUAGES);
  return [...new Set([...own, ...TRENDING_DEFAULT_LANGUAGES])].slice(
    0,
    Math.max(TRENDING_MIN_LANGUAGES, own.length)
  );
}

/** → names of the listener's artists, for spotting their playlists ("Let's Play - Cheema Y") */
function tasteArtistNames(profile) {
  const names = [
    ...(profile?.picks?.artists ?? []).map((artist) => artist.name),
    ...topEntries(profile, 'artists', TRENDING_ARTIST_COUNT).map((artist) => artist.name),
  ];
  return [...new Set(names.map(normalise).filter((name) => name.length >= 3))];
}

/** → a supported language slug, or null */
export function trendingLanguageOf(value) {
  const language = String(value ?? '').trim().toLowerCase();
  return NEW_RELEASE_LANGUAGE_SLUGS.includes(language) ? language : null;
}

/**
 * "Trending playlists": the source's trending playlists of the listener's
 * languages, blended (first language ~60%), playlists of their artists first.
 * `language` → that one language only (See all's extra tabs).
 * → { languages, supportedLanguages, results: [{ id, name, image, songCount, followerCount, language }] }
 */
export async function getTrendingPlaylists(key, limit = 12, { language = null } = {}) {
  const profile = key ? await getTasteProfile(key) : null;
  const languages = language ? [language] : trendingLanguages(profile);
  const artistNames = tasteArtistNames(profile);
  const namesArtist = (playlist) => {
    const name = ` ${normalise(playlist.name)} `;
    return artistNames.some((artist) => name.includes(` ${artist} `));
  };

  const lists = await Promise.all(
    languages.map(async (language) => {
      const playlists = (await withTimeout(getFeaturedPlaylists(language), LOOKUP_TIMEOUT_MS, [])) ?? [];
      const full = playlists
        .filter((playlist) => playlist.songCount >= MIN_PLAYLIST_SONGS)
        .map((playlist) => ({ ...playlist, language }));
      // → stable: source trending order is kept inside each group
      return [...full.filter(namesArtist), ...full.filter((playlist) => !namesArtist(playlist))];
    })
  );

  const results = blendLists(lists)
    .slice(0, limit)
    .map(({ id, name, image, songCount, followerCount, language }) => ({
      id,
      name,
      image,
      songCount,
      followerCount,
      language,
    }));
  return { languages, supportedLanguages: NEW_RELEASE_LANGUAGE_SLUGS, results };
}

const TRENDING_CHART_SIZE = 50;

/**
 * "Trending songs": the Top 50 chart of each of the listener's languages,
 * blended (first language ~60%), chart order kept inside each language.
 * `language` → that one chart only (See all's language tabs).
 * → { languages, supportedLanguages, results: [song] } · the rank is the position in results
 */
export async function getTrendingSongsList(key, limit = 10, { language = null } = {}) {
  const languages = language ? [language] : trendingLanguages(key ? await getTasteProfile(key) : null);

  const charts = await Promise.all(
    languages.map(async (lang) => {
      const songs = (await withTimeout(getTrendingSongs(lang, TRENDING_CHART_SIZE), LOOKUP_TIMEOUT_MS, [])) ?? [];
      // → a language without its own chart gets a general, mostly Hindi one: keep only its songs
      return songs.filter((song) => !song.language || song.language.toLowerCase() === lang);
    })
  );

  return {
    languages,
    supportedLanguages: NEW_RELEASE_LANGUAGE_SLUGS,
    results: blendLists(charts).slice(0, limit),
  };
}
