import { LEAD_LANGUAGE_SHARE } from '../utils/languageBlend.js';
import { getSongMeta } from './catalogSourcesService.js';
import {
  gatherUpNextCandidates,
  listenerLanguages,
  primaryArtistIds,
  recentlyPlayedIds,
} from './recommendationCandidates.js';
import { getTasteProfile, recentSkipIds } from './tasteService.js';

// → closeness to the seed leads; popularity only breaks ties (else trending wins every list)
const UP_NEXT_WEIGHTS = { seed: 0.5, taste: 0.3, popularity: 0.1, freshness: 0.1 };
const RECENT_PENALTY = 0.5;
const DISLIKED_ARTIST_PENALTY = 0.3;
const OFF_LANGUAGE_PENALTY = 0.2;
// → randomness of the pick: higher = more varied lists, lower = always the top scores
const TEMPERATURE = 0.035;
// → at most this share of Up Next may come only from the source radio
const MAX_RADIO_ONLY_SHARE = 0.25;
// → share left for the seed's language when it is not one of the listener's
const SEED_LANGUAGE_SHARE = 0.25;

const MAX_IN_A_ROW = 2;
const MAX_PER_ARTIST = 3;
const MAX_PER_ALBUM = 3;
const THIS_YEAR = new Date().getFullYear();

const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

// → how strongly a source ties a song to the seed's artist (same artist = 1)
const ARTIST_LINK = { seedArtist: 1, album: 1, similar: 0.7, artistPlaylist: 0.6, neighbour: 0.6, session: 0.3 };
const isRadioOnly = (sources) => sources?.size === 1 && sources.has('radio');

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

// → same era as the seed: same year 1, 10+ years apart 0
const eraMatch = (song, seed) => {
  const a = Number(song.year);
  const b = Number(seed?.year);
  return a && b ? clamp(1 - Math.abs(a - b) / 10, 0, 1) : 0.5;
};

/**
 * How close a song is to the seed, from our own signals (0..1):
 * artist link · language · era · listeners in common · sources agreeing.
 * The source radio only adds a little.
 */
function seedSimilarity(song, sources, { seed, seedArtists, coCounts, maxCo }) {
  const artists = primaryArtistIds(song);
  const artistLink = artists.some((id) => seedArtists.has(id))
    ? 1
    : Math.max(0, ...[...sources].map((name) => ARTIST_LINK[name] ?? 0));
  const coListen = maxCo ? (coCounts.get(song.id) ?? 0) / maxCo : 0;
  const ownSources = [...sources].filter((name) => name !== 'radio').length;
  const agreement = clamp((ownSources - 1) / 2, 0, 1);

  return (
    0.3 * artistLink +
    0.2 * (song.language === seed.language ? 1 : 0) +
    0.15 * eraMatch(song, seed) +
    0.15 * coListen +
    0.1 * agreement +
    0.1 * (sources.has('radio') ? 1 : 0)
  );
}

/**
 * Builds a scorer for one listener (and an optional seed song).
 * `coCounts` = songId → listeners who also played the seed (our own data).
 * Returns (song, sources) → number, higher = play sooner.
 */
export function createScorer({
  profile,
  seed = null,
  languages = [],
  weights = UP_NEXT_WEIGHTS,
  coCounts = new Map(),
}) {
  const artistAffinity = affinityMap(profile, 'artists');
  const languageAffinity = affinityMap(profile, 'languages');
  const seedArtists = new Set(primaryArtistIds(seed));
  const seedLanguage = seed?.language ?? null;
  const wanted = new Set(languages);
  const seedContext = { seed, seedArtists, coCounts, maxCo: Math.max(0, ...coCounts.values()) };

  return (song, sources) => {
    const artists = primaryArtistIds(song);
    const artistScore = artists.length ? Math.max(...artists.map((id) => artistAffinity.get(id) ?? 0)) : 0;
    const languageScore = languageAffinity.get(song.language) ?? (wanted.has(song.language) ? 0.5 : 0);
    const fromPicks = sources.has('genre') || sources.has('pickedPlaylist') || sources.has('loved');
    const taste = 0.6 * artistScore + 0.3 * languageScore + 0.1 * (fromPicks ? 1 : 0);

    const seedMatch = seed ? seedSimilarity(song, sources, seedContext) : 0;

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

// → Gumbel noise: adding it to score/T and sorting = drawing songs in proportion to exp(score/T)
const gumbel = () => -Math.log(-Math.log(Math.random() || Number.MIN_VALUE));

/**
 * → pool entries scored, filtered and ordered best first.
 * Not a plain sort: a weighted draw, so good songs stay likely but every call
 * (and every listener) gets a different list.
 */
export function rankPool(pool, { score, recent = new Set(), skips = new Set(), exclude = new Set() }) {
  const ranked = [];
  for (const { song, sources } of pool.values()) {
    if (exclude.has(song.id) || skips.has(song.id)) continue;
    let value = score(song, sources);
    if (recent.has(song.id)) value -= RECENT_PENALTY;
    ranked.push({ song, sources, score: value + TEMPERATURE * gumbel() });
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
 * no 3 in a row by one artist, max 3 per artist and per album, language quotas,
 * at most 25% that only the source radio suggested.
 * Songs that break a soft rule wait in a second pass, so the list still fills up.
 */
export function arrangeWithVariety(ranked, { limit, shares = new Map(), keepSources = false }) {
  const picked = [];
  const pickedItems = [];
  const artistCount = new Map();
  const albumCount = new Map();
  const languageCount = new Map();
  const radioOnlyCap = Math.ceil(limit * MAX_RADIO_ONLY_SHARE);
  let radioOnly = 0;

  const inARow = (artists) => {
    const last = picked.slice(-MAX_IN_A_ROW);
    return last.length === MAX_IN_A_ROW && artists.some((id) => last.every((p) => primaryArtistIds(p).includes(id)));
  };

  const fits = ({ song, sources }, { strict }) => {
    const artists = primaryArtistIds(song);
    if (inARow(artists)) return false;
    if (strict && isRadioOnly(sources) && radioOnly >= radioOnlyCap) return false;
    const artistCap = strict ? MAX_PER_ARTIST : MAX_PER_ARTIST + 1;
    if (artists.some((id) => (artistCount.get(id) ?? 0) >= artistCap)) return false;
    if (song.album?.id && (albumCount.get(song.album.id) ?? 0) >= MAX_PER_ALBUM) return false;
    if (strict && shares.size) {
      const quota = Math.max(2, Math.ceil(limit * (shares.get(song.language) ?? 0.1)));
      if ((languageCount.get(song.language) ?? 0) >= quota) return false;
    }
    return true;
  };

  const add = (item) => {
    const { song, sources } = item;
    if (isRadioOnly(sources)) radioOnly += 1;
    picked.push(song);
    pickedItems.push(item);
    for (const id of primaryArtistIds(song)) artistCount.set(id, (artistCount.get(id) ?? 0) + 1);
    if (song.album?.id) albumCount.set(song.album.id, (albumCount.get(song.album.id) ?? 0) + 1);
    languageCount.set(song.language, (languageCount.get(song.language) ?? 0) + 1);
  };

  let waiting = ranked;
  for (const strict of [true, false]) {
    const next = [];
    for (const item of waiting) {
      if (picked.length >= limit) break;
      if (fits(item, { strict })) add(item);
      else next.push(item);
    }
    waiting = next;
  }
  // → keepSources: { song, sources } items, so callers can say why a song was picked
  return keepSources ? pickedItems : picked;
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

// → "Zeher (Acoustic Version)", "Zeher - Lofi" → same song as the seed for Up Next
const baseTitle = (name) =>
  String(name ?? '')
    .toLowerCase()
    .replace(/\(.*?\)|\[.*?\]/g, '')
    .split(/\s[-|]\s/)[0]
    .trim();

// → the first source that explains a pick, in this order, becomes its short reason
const REASONS = [
  [['album'], 'Same album'],
  [['seedArtist'], 'Same artist'],
  [['coListened'], 'Fans also play'],
  [['similar', 'neighbour'], 'Similar artist'],
  [['artistPlaylist'], 'From their playlists'],
  [['session'], 'Your recent artists'],
  [['tasteArtist', 'genre', 'pickedPlaylist', 'loved'], 'Your taste'],
  [['newRelease'], 'New release'],
  [['trending'], 'Trending'],
];

/** → "Fans also play", "Same artist"... why this song sits next to the seed */
function reasonFor({ song, sources }, seedArtists) {
  if (!sources.has('album') && primaryArtistIds(song).some((id) => seedArtists.has(id))) {
    return 'Same artist';
  }
  const match = REASONS.find(([names]) => names.some((name) => sources.has(name)));
  return match?.[1] ?? 'Similar vibe';
}

/**
 * Songs to play after `seedSongId`, for this listener.
 * `exclude` = ids already in the queue, so a refill never repeats them.
 * `withReasons` → each song also gets a short `reason` (Home "Because you listened to").
 */
export async function getUpNext({ key, seedSongId, exclude = [], limit = 20, withReasons = false }) {
  const [profile, seed] = await Promise.all([getTasteProfile(key), getSongMeta(seedSongId)]);
  const languages = listenerLanguages(profile);
  const { upNextLanguages, shares } = upNextLanguageShares(languages, seed?.language);

  const [{ pool, coCounts }, recent] = await Promise.all([
    gatherUpNextCandidates({ key, profile, seed, languages }),
    recentlyPlayedIds(key),
  ]);

  // → other versions of the seed song never play right after it
  const seedTitle = baseTitle(seed?.name);
  const versions = [...pool.values()]
    .filter(({ song }) => seedTitle && baseTitle(song.name) === seedTitle)
    .map(({ song }) => song.id);

  const ranked = rankPool(pool, {
    score: createScorer({ profile, seed, languages: upNextLanguages, coCounts }),
    recent,
    skips: recentSkipIds(profile),
    exclude: new Set([seedSongId, ...exclude, ...versions]),
  });

  if (!withReasons) return arrangeWithVariety(ranked, { limit, shares });

  const seedArtists = new Set(primaryArtistIds(seed));
  return arrangeWithVariety(ranked, { limit, shares, keepSources: true }).map((item) => ({
    ...item.song,
    reason: reasonFor(item, seedArtists),
  }));
}
