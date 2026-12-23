import Mix from '../models/Mix.js';
import { getIstDayKey } from '../utils/istDayKey.js';
import { LEAD_LANGUAGE_SHARE } from '../utils/languageBlend.js';
import { getNewSongs } from './catalogSourcesService.js';
import {
  buildPool,
  listenerLanguages,
  lovedSongs,
  primaryArtistIds,
  recentlyPlayedIds,
  sample,
  similarArtistSongs,
  songsOfArtists,
  trendingSongs,
  withTimeout,
} from './recommendationCandidates.js';
import { createScorer, languageShares, rankPool } from './recommendationService.js';
import { getLanguageArtists } from './tasteOptionsService.js';
import { getTasteProfile, recentSkipIds, topEntries } from './tasteService.js';

export const MIX_SIZE = 20;
const MIX_TITLE = 'Daily Mix';
const MIN_MIX_SIZE = 10;
const MIN_OWN_ARTISTS = 4;
const MAX_PER_ARTIST = 3;
const MAX_PER_ALBUM = 2;

// → no seed song here, so taste and popularity carry the score
const MIX_WEIGHTS = { seed: 0, taste: 0.55, popularity: 0.25, freshness: 0.2 };

// → source → songs it gives the mix (8 + 4 + 3 + 3 + 2 = 20)
const MIX_BUCKETS = [
  ['topArtist', 8],
  ['similar', 4],
  ['trending', 3],
  ['oldFavourite', 3],
  ['newRelease', 2],
];

// ---------------------------------------------------------------------------
// Build
// ---------------------------------------------------------------------------

/** → favourite artist ids; thin profiles borrow the language's top artists */
async function mixArtistIds(profile, language) {
  const own = [
    ...new Set([
      ...(profile?.picks?.artists ?? []).map((a) => a.id),
      ...topEntries(profile, 'artists', 8).map((a) => a.id),
    ]),
  ];
  if (own.length >= MIN_OWN_ARTISTS) return own;
  const popular = (await getLanguageArtists(language)).slice(0, 8).map((a) => a.id);
  return [...new Set([...own, ...popular])];
}

async function gatherMixCandidates({ key, profile, languages }) {
  const artistIds = await withTimeout(mixArtistIds(profile, languages[0]));
  const newSongs = (lang) => getNewSongs(lang, 30).then((songs) => sample(songs, 8));

  const sources = {
    topArtist: songsOfArtists(sample(artistIds.slice(0, 6), 4), 6),
    similar: Promise.all(sample(artistIds.slice(0, 4), 2).map((id) => similarArtistSongs(id, 2, 5))).then(
      (lists) => lists.flat()
    ),
    trending: trendingSongs(languages, 10),
    oldFavourite: lovedSongs(key, 8, 30),
    newRelease: Promise.all(languages.slice(0, 2).map(newSongs)).then((lists) => lists.flat()),
  };

  const names = Object.keys(sources);
  const lists = await Promise.all(names.map((name) => withTimeout(sources[name], 6000)));
  return buildPool(names.map((name, i) => [name, lists[i]]));
}

/**
 * → each bucket gives its share (best first), then the best of the rest fills gaps.
 * Language quotas keep a blend (lead language ~60%); the last pass relaxes the caps
 * so a small catalog still gives a full mix.
 */
function pickMixSongs(ranked, languages) {
  const shares = languageShares(languages, LEAD_LANGUAGE_SHARE);
  const chosen = new Map();
  const artistCount = new Map();
  const albumCount = new Map();
  const languageCount = new Map();
  const count = (map, id) => map.get(id) ?? 0;

  const fits = (song, strict = true) => {
    const extra = strict ? 0 : 1;
    if (chosen.has(song.id)) return false;
    if (primaryArtistIds(song).some((id) => count(artistCount, id) >= MAX_PER_ARTIST + extra)) return false;
    if (song.album?.id && count(albumCount, song.album.id) >= MAX_PER_ALBUM + extra) return false;
    if (strict && shares.size > 1) {
      const quota = Math.ceil(MIX_SIZE * (shares.get(song.language) ?? 0.1));
      if (count(languageCount, song.language) >= quota) return false;
    }
    return true;
  };

  const take = (song) => {
    chosen.set(song.id, song);
    for (const id of primaryArtistIds(song)) artistCount.set(id, count(artistCount, id) + 1);
    if (song.album?.id) albumCount.set(song.album.id, count(albumCount, song.album.id) + 1);
    languageCount.set(song.language, count(languageCount, song.language) + 1);
  };

  for (const [source, share] of MIX_BUCKETS) {
    let taken = 0;
    for (const { song, sources } of ranked) {
      if (taken >= share) break;
      if (sources.has(source) && fits(song)) {
        take(song);
        taken += 1;
      }
    }
  }

  // → no favourites yet, or a slow source → fill up from everything else
  for (const strict of [true, false]) {
    for (const { song } of ranked) {
      if (chosen.size >= MIX_SIZE) break;
      if (fits(song, strict)) take(song);
    }
  }
  return [...chosen.values()];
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
 * One mix for a listener (or a language when key is null).
 * Returns { title, subtitle, image, languages, songs } or null when too few songs came back.
 */
export async function buildMix({ key = null, profile = null }) {
  const languages = listenerLanguages(profile);
  const [pool, recent] = await Promise.all([
    gatherMixCandidates({ key, profile, languages }),
    recentlyPlayedIds(key),
  ]);

  const ranked = rankPool(pool, {
    score: createScorer({ profile, languages, weights: MIX_WEIGHTS }),
    recent,
    skips: recentSkipIds(profile),
  });

  const songs = spreadArtists(pickMixSongs(ranked, languages));
  if (songs.length < MIN_MIX_SIZE) return null;

  return {
    title: MIX_TITLE,
    subtitle: mixSubtitle(songs),
    image: songs[0]?.image ?? [],
    languages,
    songs,
  };
}

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

export const defaultMixOwner = (language) => ({ listenerType: 'default', listenerId: language });

const ownerOf = (key) => ({ listenerType: key.listenerType, listenerId: key.listenerId });

/** → saves today's mix; a parallel build of the same mix just keeps the first */
async function saveMix(owner, dayKey, mix) {
  try {
    return await Mix.findOneAndUpdate(
      { ...owner, dayKey },
      { $set: { ...mix, builtAt: new Date() } },
      { upsert: true, new: true, lean: true }
    );
  } catch (error) {
    if (error?.code !== 11000) throw error;
    return Mix.findOne({ ...owner, dayKey }).lean();
  }
}

/** → builds and saves the listener's mix for the day, null if there is no profile */
export async function buildListenerMix(key, dayKey = getIstDayKey()) {
  const profile = await getTasteProfile(key);
  if (!profile) return null;
  const mix = await buildMix({ key, profile });
  return mix ? saveMix(ownerOf(key), dayKey, mix) : null;
}

/** → builds and saves the language mix for the day */
export async function buildDefaultMix(language, dayKey = getIstDayKey()) {
  const mix = await buildMix({ profile: { picks: { languages: [language] } } });
  return mix ? saveMix(defaultMixOwner(language), dayKey, mix) : null;
}

// ---------------------------------------------------------------------------
// Read
// ---------------------------------------------------------------------------

const latestMix = (owner) => Mix.findOne(owner).sort({ dayKey: -1 }).lean();

function toMixResponse(mix, isPersonal) {
  return {
    id: String(mix._id),
    title: mix.title,
    subtitle: mix.subtitle,
    image: mix.image ?? [],
    dayKey: mix.dayKey,
    languages: mix.languages ?? [],
    isPersonal,
    songs: mix.songs ?? [],
  };
}

/**
 * Today's mix for a listener.
 * → own mix built tonight (or now, once, if the job missed them)
 * → else the mix of their top language
 * → a build that fails falls back to the latest older mix
 */
export async function getDailyMix(key) {
  const dayKey = getIstDayKey();
  const profile = key ? await getTasteProfile(key) : null;

  if (profile) {
    const own = await latestMix(ownerOf(key));
    if (own?.dayKey === dayKey) return toMixResponse(own, true);
    const built = await buildListenerMix(key, dayKey).catch(() => null);
    if (built || own) return toMixResponse(built ?? own, true);
  }

  const language = listenerLanguages(profile)[0];
  const fallback = await latestMix(defaultMixOwner(language));
  if (fallback?.dayKey === dayKey) return toMixResponse(fallback, false);
  const built = await buildDefaultMix(language, dayKey).catch(() => null);
  return built || fallback ? toMixResponse(built ?? fallback, false) : null;
}
