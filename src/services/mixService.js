import Mix from '../models/Mix.js';
import { getIstDayKey } from '../utils/istDayKey.js';
import { languageShares } from '../utils/languageBlend.js';
import { getNewSongs, getRadioSongs, getSongsByIds } from './catalogSourcesService.js';
import {
  buildPool,
  latestPlayOutside,
  listenerLanguages,
  lovedSongs,
  primaryArtistIds,
  recentPlays,
  recentlyPlayedIds,
  sample,
  similarArtistSongs,
  songsOfArtists,
  trendingSongs,
  withTimeout,
} from './recommendationCandidates.js';
import { createScorer, rankPool } from './recommendationService.js';
import { getLanguageArtists } from './tasteOptionsService.js';
import { activeGuestMix, getTasteProfile, mixInGuest, recentSkipIds, topEntries } from './tasteService.js';

export const MIX_COUNT = 3;
export const MIX_SIZE = 20;
const MIN_MIX_SIZE = 10;
const MIN_OWN_ARTISTS = 4;
const MAX_PER_ARTIST = 3;
const MAX_PER_ALBUM = 2;
const SOURCE_TIMEOUT_MS = 6000;

// → new listening rebuilds the mixes, but not more often than this
const REBUILD_GAP_MS = 15 * 60 * 1000;

// → no seed song here, so taste and popularity carry the score
const MIX_WEIGHTS = { seed: 0, taste: 0.55, popularity: 0.25, freshness: 0.2 };

// → songs that come from what was just played lead the blend
const RECENT_SOURCES = ['recentRadio', 'recentArtist', 'recentSimilar'];
const RECENT_BOOST = 0.25;

const LOCKED = { isLocked: true, builtAt: null, mixes: [] };

// ---------------------------------------------------------------------------
// Pool
// ---------------------------------------------------------------------------

/** → favourite artist ids (DNA first, a third from before login as a guest); thin profiles borrow the language's top artists */
async function favouriteArtistIds(profile, language) {
  const liked = [
    ...new Set([
      ...(profile?.picks?.artists ?? []).map((a) => a.id),
      ...topEntries(profile, 'artists', 8).map((a) => a.id),
    ]),
  ];
  const fromGuest = activeGuestMix(profile).artists.map((a) => a.id);
  const own = mixInGuest(liked.filter((id) => !fromGuest.includes(id)), fromGuest);
  if (own.length >= MIN_OWN_ARTISTS) return own;
  const popular = (await getLanguageArtists(language)).slice(0, 8).map((a) => a.id);
  return [...new Set([...own, ...popular])];
}

/** → the listener's languages, with the languages they just played right after the first */
function mixLanguages(profile, recentSongs) {
  const [lead, ...rest] = listenerLanguages(profile);
  const recent = recentSongs.map((song) => song.language).filter(Boolean);
  return [...new Set([lead, ...recent, ...rest])].slice(0, 4);
}

async function gatherMixCandidates({ key, profile, seedSongs, languages }) {
  const recentArtists = [...new Set(seedSongs.flatMap(primaryArtistIds))];
  const favourites = await withTimeout(favouriteArtistIds(profile, languages[0]));
  const flat = (promises) => Promise.all(promises).then((lists) => lists.flat());

  const sources = {
    recentRadio: flat(seedSongs.slice(0, 3).map((song) => getRadioSongs(song.id))),
    recentArtist: songsOfArtists(recentArtists.slice(0, 3), 8),
    recentSimilar: flat(sample(recentArtists, 2).map((id) => similarArtistSongs(id, 2, 6))),
    topArtist: songsOfArtists(sample(favourites.slice(0, 6), 4), 6),
    trending: trendingSongs(languages, 12),
    newRelease: flat(languages.slice(0, 2).map((lang) => getNewSongs(lang, 30).then((s) => sample(s, 10)))),
    oldFavourite: lovedSongs(key, 10, 30),
  };

  const names = Object.keys(sources);
  const lists = await Promise.all(names.map((name) => withTimeout(sources[name], SOURCE_TIMEOUT_MS)));
  return buildPool(names.map((name, i) => [name, lists[i]]));
}

// ---------------------------------------------------------------------------
// Split → 3 × 20, no song twice
// ---------------------------------------------------------------------------

/**
 * Mixes take turns in snake order (1 2 3 3 2 1 ...) over the ranked list,
 * so each one gets equally good songs. Per mix: max 3 per artist, 2 per album,
 * language quotas (lead ~60%). The second pass relaxes the caps to fill up.
 */
function splitIntoMixes(ranked, languages) {
  const shares = languageShares(languages);
  const used = new Set();
  const mixes = Array.from({ length: MIX_COUNT }, () => ({
    songs: [],
    artists: new Map(),
    albums: new Map(),
    languages: new Map(),
  }));
  const count = (map, id) => map.get(id) ?? 0;

  const fits = (mix, song, strict) => {
    const extra = strict ? 0 : 1;
    if (primaryArtistIds(song).some((id) => count(mix.artists, id) >= MAX_PER_ARTIST + extra)) return false;
    if (song.album?.id && count(mix.albums, song.album.id) >= MAX_PER_ALBUM + extra) return false;
    if (strict && shares.size > 1) {
      const quota = Math.ceil(MIX_SIZE * (shares.get(song.language) ?? 0.1));
      if (count(mix.languages, song.language) >= quota) return false;
    }
    return true;
  };

  const add = (mix, song) => {
    used.add(song.id);
    mix.songs.push(song);
    for (const id of primaryArtistIds(song)) mix.artists.set(id, count(mix.artists, id) + 1);
    if (song.album?.id) mix.albums.set(song.album.id, count(mix.albums, song.album.id) + 1);
    mix.languages.set(song.language, count(mix.languages, song.language) + 1);
  };

  for (const strict of [true, false]) {
    for (let round = 0; ; round += 1) {
      const order = round % 2 ? [...mixes].reverse() : mixes;
      let took = false;
      for (const mix of order) {
        if (mix.songs.length >= MIX_SIZE) continue;
        const next = ranked.find(({ song }) => !used.has(song.id) && fits(mix, song, strict));
        if (next) {
          add(mix, next.song);
          took = true;
        }
      }
      if (!took) break;
    }
  }
  return mixes.map((mix) => mix.songs);
}

/** → shuffled, but never the same artist twice in a row when it can be helped */
function spreadArtists(songs) {
  const left = sample(songs, songs.length);
  const ordered = [];
  while (left.length) {
    const prev = new Set(primaryArtistIds(ordered[ordered.length - 1]));
    const index = left.findIndex((song) => !primaryArtistIds(song).some((id) => prev.has(id)));
    ordered.push(...left.splice(Math.max(0, index), 1));
  }
  return ordered;
}

/** → "Arijit Singh, Shreya Ghoshal and more" */
function mixSubtitle(songs) {
  const counts = new Map();
  for (const song of songs) {
    const artist = song.artists?.primary?.[0];
    if (artist?.name) counts.set(artist.name, (counts.get(artist.name) ?? 0) + 1);
  }
  const names = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([name]) => name);
  return names.length ? `${names.join(', ')} and more` : '';
}

/**
 * 3 mixes for a listener, led by what they just played, shaped by their DNA and taste.
 * Returns [{ key, title, subtitle, image, languages, songs }] (mixes under 10 songs are dropped).
 */
export async function buildMixes({ key, profile, seedSongIds }) {
  const seedSongs = await withTimeout(getSongsByIds(seedSongIds));
  const languages = mixLanguages(profile, seedSongs);

  const [pool, recent] = await Promise.all([
    gatherMixCandidates({ key, profile, seedSongs, languages }),
    recentlyPlayedIds(key),
  ]);

  const baseScore = createScorer({ profile, languages, weights: MIX_WEIGHTS });
  const score = (song, sources) =>
    baseScore(song, sources) + (RECENT_SOURCES.some((name) => sources.has(name)) ? RECENT_BOOST : 0);

  const ranked = rankPool(pool, {
    score,
    recent,
    skips: recentSkipIds(profile),
    exclude: new Set(seedSongIds),
  });

  return splitIntoMixes(ranked, languages)
    .filter((songs) => songs.length >= MIN_MIX_SIZE)
    .map((songs, i) => {
      const ordered = spreadArtists(songs);
      return {
        key: `mix-${i + 1}`,
        title: `Daily Mix ${i + 1}`,
        subtitle: mixSubtitle(ordered),
        image: ordered[0]?.image ?? [],
        languages,
        songs: ordered,
      };
    });
}

// ---------------------------------------------------------------------------
// Store + read
// ---------------------------------------------------------------------------

const ownerOf = (key) => ({ listenerType: key.listenerType, listenerId: key.listenerId });

/**
 * → builds and saves the listener's 3 mixes.
 * null when they haven't listened to anything for 30s yet, or nothing came back.
 */
export async function buildListenerMixes(key, plays = null) {
  const { songIds, lastPlayAt } = plays ?? (await recentPlays(key));
  if (!songIds.length) return null;

  const profile = await getTasteProfile(key);
  const mixes = await buildMixes({ key, profile, seedSongIds: songIds });
  if (!mixes.length) return null;

  return Mix.findOneAndUpdate(
    ownerOf(key),
    { $set: { dayKey: getIstDayKey(), builtAt: new Date(), lastPlayAt, mixes } },
    { upsert: true, new: true, lean: true }
  );
}

/**
 * → stale when it's a new day, or new listening came in and the build is 15+ min old.
 * Songs from the mixes themselves are not new listening: playing a mix must
 * never swap it for a new one while it is still in the queue.
 */
async function isStale(key, doc, plays) {
  if (doc.dayKey !== getIstDayKey()) return true;
  const age = Date.now() - new Date(doc.builtAt).getTime();
  const anyNewPlay = plays.lastPlayAt && (!doc.lastPlayAt || plays.lastPlayAt > doc.lastPlayAt);
  if (!anyNewPlay || age < REBUILD_GAP_MS) return false;

  const mixSongIds = (doc.mixes ?? []).flatMap((mix) => (mix.songs ?? []).map((song) => song.id));
  const outsideAt = await latestPlayOutside(key, mixSongIds);
  return Boolean(outsideAt && (!doc.lastPlayAt || outsideAt > doc.lastPlayAt));
}

function toMixesResponse(doc) {
  const builtAt = new Date(doc.builtAt);
  return {
    isLocked: false,
    builtAt,
    mixes: (doc.mixes ?? []).map((mix) => ({
      // → a rebuilt mix gets a new id, so it is a new queue
      id: `${doc._id}:${mix.key}:${builtAt.getTime()}`,
      key: mix.key,
      title: mix.title,
      subtitle: mix.subtitle,
      image: mix.image ?? [],
      languages: mix.languages ?? [],
      songs: mix.songs ?? [],
    })),
  };
}

// → two requests at once share one rebuild, so both get the same mixes
const building = new Map();

function buildOnce(key, plays) {
  const id = `${key.listenerType}:${key.listenerId}`;
  if (!building.has(id)) {
    building.set(id, buildListenerMixes(key, plays).finally(() => building.delete(id)));
  }
  return building.get(id);
}

/**
 * The listener's Daily Mixes.
 * → locked until a song was listened to for 30s
 * → rebuilt on read when stale; a failed rebuild keeps the old mixes
 */
export async function getMixes(key) {
  if (!key) return LOCKED;
  const [plays, doc] = await Promise.all([recentPlays(key), Mix.findOne(ownerOf(key)).lean()]);
  if (!plays.songIds.length) return LOCKED;
  if (doc && !(await isStale(key, doc, plays))) return toMixesResponse(doc);

  const built = await buildOnce(key, plays).catch(() => null);
  const result = built ?? doc;
  return result ? toMixesResponse(result) : { isLocked: false, builtAt: null, mixes: [] };
}
