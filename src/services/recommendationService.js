import { LEAD_LANGUAGE_SHARE } from '../utils/languageBlend.js';
import { getSongMeta } from './catalogSourcesService.js';
import {
  gatherUpNextCandidates,
  listenerLanguages,
  primaryArtistIds,
  recentlyPlayedIds,
} from './recommendationCandidates.js';
import { getTasteProfile, recentSkipIds } from './tasteService.js';

const UP_NEXT_WEIGHTS = { seed: 0.35, taste: 0.35, popularity: 0.15, freshness: 0.15 };
const RECENT_PENALTY = 0.5;
const DISLIKED_ARTIST_PENALTY = 0.3;
const OFF_LANGUAGE_PENALTY = 0.2;
const JITTER = 0.06;
// → share left for the seed's language when it is not one of the listener's
const SEED_LANGUAGE_SHARE = 0.25;

const MAX_IN_A_ROW = 2;
const MAX_PER_ARTIST = 3;
const MAX_PER_ALBUM = 3;
const THIS_YEAR = new Date().getFullYear();

const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

// ---------------------------------------------------------------------------
// Scoring
// ---------------------------------------------------------------------------

/** → id → score scaled by the best positive score, so 1 = favourite */
function affinityMap(profile, field) {
  const entries = Object.entries(profile?.[field] ?? {});
  const best = Math.max(1, ...entries.map(([, row]) => row?.score ?? 0));
  return new Map(entries.map(([id, row]) => [id, clamp((row?.score ?? 0) / best, -1, 1)]));
}

// → 100M plays ≈ 1, 10K plays ≈ 0.5
const popularity = (song) => clamp(Math.log10((Number(song.playCount) || 0) + 1) / 8, 0, 1);

const freshness = (song) => {
  const year = Number(song.year);
  return year ? clamp((year - 1990) / (THIS_YEAR - 1990), 0, 1) : 0.5;
};

/**
 * Builds a scorer for one listener (and an optional seed song).
 * Returns (song, sources) → number, higher = play sooner.
 */
export function createScorer({ profile, seed = null, languages = [], weights = UP_NEXT_WEIGHTS }) {
  const artistAffinity = affinityMap(profile, 'artists');
  const languageAffinity = affinityMap(profile, 'languages');
  const seedArtists = new Set(primaryArtistIds(seed));
  const seedLanguage = seed?.language ?? null;
  const wanted = new Set(languages);

  return (song, sources) => {
    const artists = primaryArtistIds(song);
    const artistScore = artists.length ? Math.max(...artists.map((id) => artistAffinity.get(id) ?? 0)) : 0;
    const languageScore = languageAffinity.get(song.language) ?? (wanted.has(song.language) ? 0.5 : 0);
    const fromPicks = sources.has('genre') || sources.has('pickedPlaylist') || sources.has('loved');
    const taste = 0.6 * artistScore + 0.3 * languageScore + 0.1 * (fromPicks ? 1 : 0);

    const seedMatch = seed
      ? 0.5 * (sources.has('radio') ? 1 : 0) +
        0.3 * (song.language === seedLanguage ? 1 : 0) +
        0.2 * (sources.has('similar') || artists.some((id) => seedArtists.has(id)) ? 1 : 0)
      : 0;

    let score =
      weights.seed * seedMatch +
      weights.taste * taste +
      weights.popularity * popularity(song) +
      weights.freshness * freshness(song);

    if (artistScore < 0) score -= DISLIKED_ARTIST_PENALTY;
    if (wanted.size && !wanted.has(song.language) && song.language !== seedLanguage) {
      score -= OFF_LANGUAGE_PENALTY;
    }
    return score;
  };
}

/** → pool entries scored, filtered and sorted best first (with a little jitter) */
export function rankPool(pool, { score, recent = new Set(), skips = new Set(), exclude = new Set() }) {
  const ranked = [];
  for (const { song, sources } of pool.values()) {
    if (exclude.has(song.id) || skips.has(song.id)) continue;
    let value = score(song, sources);
    if (recent.has(song.id)) value -= RECENT_PENALTY;
    // → light shuffle so the same song never gives the same list twice
    ranked.push({ song, sources, score: value + Math.random() * JITTER });
  }
  return ranked.sort((a, b) => b.score - a.score);
}

// ---------------------------------------------------------------------------
// Variety
// ---------------------------------------------------------------------------

/**
 * Language shares → first language leads.
 * ['hindi'] → hindi 1 · ['hindi','punjabi','english'] → 0.6 / 0.2 / 0.2
 */
export function languageShares(languages, leadShare = LEAD_LANGUAGE_SHARE) {
  const [lead, ...rest] = languages;
  if (!lead) return new Map();
  if (!rest.length) return new Map([[lead, 1]]);
  return new Map([[lead, leadShare], ...rest.map((lang) => [lang, (1 - leadShare) / rest.length])]);
}

/**
 * Greedy pick from the ranked list with variety rules:
 * no 3 in a row by one artist, max 3 per artist and per album, language quotas.
 * Songs that break a soft rule wait in a second pass, so the list still fills up.
 */
export function arrangeWithVariety(ranked, { limit, shares = new Map() }) {
  const picked = [];
  const artistCount = new Map();
  const albumCount = new Map();
  const languageCount = new Map();

  const inARow = (artists) => {
    const last = picked.slice(-MAX_IN_A_ROW);
    return last.length === MAX_IN_A_ROW && artists.some((id) => last.every((p) => primaryArtistIds(p).includes(id)));
  };

  const fits = (song, { strict }) => {
    const artists = primaryArtistIds(song);
    if (inARow(artists)) return false;
    const artistCap = strict ? MAX_PER_ARTIST : MAX_PER_ARTIST + 1;
    if (artists.some((id) => (artistCount.get(id) ?? 0) >= artistCap)) return false;
    if (song.album?.id && (albumCount.get(song.album.id) ?? 0) >= MAX_PER_ALBUM) return false;
    if (strict && shares.size) {
      const quota = Math.max(2, Math.ceil(limit * (shares.get(song.language) ?? 0.1)));
      if ((languageCount.get(song.language) ?? 0) >= quota) return false;
    }
    return true;
  };

  const add = (song) => {
    picked.push(song);
    for (const id of primaryArtistIds(song)) artistCount.set(id, (artistCount.get(id) ?? 0) + 1);
    if (song.album?.id) albumCount.set(song.album.id, (albumCount.get(song.album.id) ?? 0) + 1);
    languageCount.set(song.language, (languageCount.get(song.language) ?? 0) + 1);
  };

  let waiting = ranked.map((item) => item.song);
  for (const strict of [true, false]) {
    const next = [];
    for (const song of waiting) {
      if (picked.length >= limit) break;
      if (fits(song, { strict })) add(song);
      else next.push(song);
    }
    waiting = next;
  }
  return picked;
}

// ---------------------------------------------------------------------------
// Up Next
// ---------------------------------------------------------------------------

/**
 * Listener's languages lead. A seed in another language keeps ~25%,
 * so an English listener who plays a Hindi song gets mostly English, some Hindi.
 */
function upNextLanguageShares(languages, seedLanguage) {
  if (!seedLanguage || languages.includes(seedLanguage)) {
    return { upNextLanguages: languages, shares: languageShares(languages) };
  }
  const own = [...languageShares(languages)].map(([lang, share]) => [lang, share * (1 - SEED_LANGUAGE_SHARE)]);
  return {
    upNextLanguages: [...languages, seedLanguage],
    shares: new Map([...own, [seedLanguage, SEED_LANGUAGE_SHARE]]),
  };
}

/**
 * Songs to play after `seedSongId`, for this listener.
 * `exclude` = ids already in the queue, so a refill never repeats them.
 */
export async function getUpNext({ key, seedSongId, exclude = [], limit = 20 }) {
  const [profile, seed] = await Promise.all([getTasteProfile(key), getSongMeta(seedSongId)]);
  const languages = listenerLanguages(profile);
  const { upNextLanguages, shares } = upNextLanguageShares(languages, seed?.language);

  const [pool, recent] = await Promise.all([
    gatherUpNextCandidates({ key, profile, seed, languages }),
    recentlyPlayedIds(key),
  ]);

  const ranked = rankPool(pool, {
    score: createScorer({ profile, seed, languages: upNextLanguages }),
    recent,
    skips: recentSkipIds(profile),
    exclude: new Set([seedSongId, ...exclude]),
  });

  return arrangeWithVariety(ranked, { limit, shares });
}
