import Mix from '../models/Mix.js';
import { getOrSet } from '../utils/catalogCache.js';
import { pickSeedPlay, recentlyPlayedIds } from './recommendationCandidates.js';
import { getUpNext } from './recommendationService.js';

/**
 * Personal Home rows built on top of the Up Next engine and the catalog cache.
 */

const HOUR_MS = 60 * 60 * 1000;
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

  const [built, inMixes] = await Promise.all([
    getOrSet(`because:${listenerTag(key)}:${seedPlay.songId}:${limit}`, BECAUSE_TTL_MS, async () => {
      const [mixIds, played] = await Promise.all([mixSongIds(key), recentlyPlayedIds(key, PLAYED_WINDOW_DAYS)]);
      const songs = await getUpNext({
        key,
        seedSongId: seedPlay.songId,
        exclude: [...mixIds, ...played],
        limit: limit + BECAUSE_SPARE,
        withReasons: true,
      });
      // → never cache an empty row: the next read tries again
      if (!songs.length) throw new Error('no songs for this seed');
      return songs;
    }).catch(() => []),
    // → mixes may rebuild after the row was cached: drop their songs on every read
    mixSongIds(key),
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
