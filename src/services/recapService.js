import ListeningDaily from '../models/ListeningDaily.js';
import PlayHistory from '../models/PlayHistory.js';
import User from '../models/User.js';
import UserSongStats from '../models/UserSongStats.js';
import { getOrSet } from '../utils/catalogCache.js';
import { getIstDayBounds } from '../utils/istDayKey.js';
import { countLanguages, songCard, summarizeSongs } from '../utils/recapStats.js';
import { currentIstYear } from '../utils/recapYear.js';
import { findArtistImage } from './recapArtistImageService.js';

const MIN_MINUTES_FOR_FULL_RECAP = 30;
const ONE_HOUR_MS = 60 * 60 * 1000;

/** How long a built recap is reused: short while the year is still running. */
const RECAP_CACHE_TTL = {
  currentYear: 6 * ONE_HOUR_MS,
  pastYear: 30 * 24 * ONE_HOUR_MS,
};

/** One row per song the user played in the year, with totals. */
function aggregateSongRows(userId, year) {
  return ListeningDaily.aggregate([
    {
      $match: {
        listenerType: 'user',
        listenerId: String(userId),
        dayKey: { $gte: `${year}-01-01`, $lte: `${year}-12-31` },
      },
    },
    { $sort: { lastPlayedAt: -1 } },
    {
      $group: {
        _id: '$songId',
        title: { $first: '$title' },
        artist: { $first: '$artist' },
        artworkUrl: { $first: '$artworkUrl' },
        listenedMs: { $sum: '$listenedMs' },
        plays: { $sum: '$plays' },
        firstDayKey: { $min: '$dayKey' },
      },
    },
    {
      $project: {
        _id: 0,
        songId: '$_id',
        title: 1,
        artist: 1,
        artworkUrl: 1,
        listenedMs: 1,
        plays: 1,
        firstDayKey: 1,
      },
    },
  ]);
}

/** The user's first new song of the year (lifetime first play inside the year). */
function findFirstSongStats(userId, year) {
  const { start } = getIstDayBounds(`${year}-01-01`);
  const { start: end } = getIstDayBounds(`${year + 1}-01-01`);
  return UserSongStats.findOne({ userId, createdAt: { $gte: start, $lt: end } })
    .sort({ createdAt: 1 })
    .select('songId title artist artworkUrl createdAt')
    .lean();
}

/** Falls back to the earliest day played when no lifetime row started this year. */
function toFirstSong(firstStats, songRows) {
  if (firstStats) {
    return { ...songCard(firstStats), firstPlayedAt: firstStats.createdAt.toISOString() };
  }
  const earliest = songRows.reduce(
    (best, r) => (!best || r.firstDayKey < best.firstDayKey ? r : best),
    null
  );
  if (!earliest) return null;
  return {
    ...songCard(earliest),
    firstPlayedAt: getIstDayBounds(earliest.firstDayKey).start.toISOString(),
  };
}

/** Builds one user's recap for a year. Only fields the app's slides use. */
async function buildRecap(userId, year) {
  // Independent reads run together.
  const [songRows, user, firstStats] = await Promise.all([
    aggregateSongRows(userId, year),
    User.findById(userId).select('name').lean(),
    findFirstSongStats(userId, year),
  ]);

  const summary = summarizeSongs(songRows);
  const songIds = songRows.map((r) => r.songId);

  const [languageDocs, artistImages] = await Promise.all([
    songIds.length
      ? PlayHistory.find({ userId, songId: { $in: songIds } }).select('language -_id').lean()
      : [],
    Promise.all(summary.topArtists.map((a) => findArtistImage(a.name))),
  ]);

  return {
    year,
    firstName: String(user?.name ?? '').trim().split(/\s+/)[0] || 'there',
    hasEnoughData: summary.totalMinutes >= MIN_MINUTES_FOR_FULL_RECAP,
    totalMinutes: summary.totalMinutes,
    firstSong: toFirstSong(firstStats, songRows),
    topArtists: summary.topArtists.map((a, i) => ({
      name: a.name,
      artistId: artistImages[i].artistId,
      imageUrl: artistImages[i].imageUrl,
      minutes: a.minutes,
    })),
    topSongs: summary.topSongs,
    mostReplayed: summary.mostReplayed,
    uniqueSongs: summary.uniqueSongs,
    uniqueArtists: summary.uniqueArtists,
    languages: countLanguages(languageDocs),
  };
}

/** One user's recap for a year, cached per user and year. */
export function getRecap(userId, year, now = new Date()) {
  const ttl =
    year === currentIstYear(now) ? RECAP_CACHE_TTL.currentYear : RECAP_CACHE_TTL.pastYear;
  return getOrSet(`recap:${year}:${userId}`, ttl, () => buildRecap(userId, year));
}
