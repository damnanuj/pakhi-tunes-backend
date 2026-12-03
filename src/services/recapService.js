import ListeningDaily from '../models/ListeningDaily.js';
import PlayHistory from '../models/PlayHistory.js';
import User from '../models/User.js';
import UserSongStats from '../models/UserSongStats.js';
import { searchCategory } from '../scrapers/catalogSearchScraper.js';
import { RECAP_FIRST_YEAR } from '../utils/appConfigShared.js';
import { CATALOG_CACHE_TTL, getOrSet } from '../utils/catalogCache.js';
import { getIstDayBounds, getIstDayKey } from '../utils/istDayKey.js';

const MIN_MINUTES_FOR_FULL_RECAP = 30;
const TOP_SONGS = 5;
const TOP_ARTISTS = 3;
const TOP_LANGUAGES = 5;
const MS_PER_MINUTE = 60_000;

// ---------- pure helpers (no DB) ----------

/** Returns the year as a number when it is a valid recap year, else null. */
export function parseRecapYear(raw, now = new Date()) {
  if (!/^\d{4}$/.test(String(raw ?? ''))) return null;
  const year = Number(raw);
  const currentYear = Number(getIstDayKey(now).slice(0, 4));
  if (year < RECAP_FIRST_YEAR || year > currentYear) return null;
  return year;
}

function toMinutes(ms) {
  return Math.round((ms || 0) / MS_PER_MINUTE);
}

/** "A, B & C" style credits are stored comma-separated; split and clean them. */
export function splitArtists(artist) {
  return String(artist ?? '')
    .split(',')
    .map((name) => name.trim())
    .filter(Boolean);
}

function songCard(row) {
  return {
    songId: row.songId,
    title: row.title,
    artist: row.artist,
    artworkUrl: row.artworkUrl || '',
  };
}

/**
 * Everything the recap needs from one-row-per-song totals for the year.
 * rows: [{ songId, title, artist, artworkUrl, listenedMs, plays }]
 */
export function summarizeSongs(rows) {
  const songs = rows.filter((r) => r.songId && r.listenedMs > 0);
  const totalMs = songs.reduce((sum, r) => sum + r.listenedMs, 0);

  const topSongs = [...songs]
    .sort((a, b) => b.listenedMs - a.listenedMs)
    .slice(0, TOP_SONGS)
    .map((r) => ({ ...songCard(r), minutes: toMinutes(r.listenedMs), playCount: r.plays }));

  const replayed = songs.reduce(
    (best, r) => (!best || r.plays > best.plays ? r : best),
    null
  );

  const artistMs = new Map();
  for (const r of songs) {
    for (const name of splitArtists(r.artist)) {
      const key = name.toLowerCase();
      const entry = artistMs.get(key) ?? { name, ms: 0 };
      entry.ms += r.listenedMs;
      artistMs.set(key, entry);
    }
  }
  const topArtists = [...artistMs.values()]
    .sort((a, b) => b.ms - a.ms)
    .slice(0, TOP_ARTISTS)
    .map((a) => ({ name: a.name, minutes: toMinutes(a.ms) }));

  return {
    totalMinutes: toMinutes(totalMs),
    topSongs,
    mostReplayed: replayed ? { ...songCard(replayed), playCount: replayed.plays } : null,
    uniqueSongs: songs.length,
    uniqueArtists: artistMs.size,
    topArtists,
  };
}

/** [{ language }] -> top languages by number of songs. */
export function countLanguages(docs) {
  const counts = new Map();
  for (const { language } of docs) {
    const raw = String(language ?? '').trim();
    if (!raw) continue;
    const name = raw.charAt(0).toUpperCase() + raw.slice(1).toLowerCase();
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, TOP_LANGUAGES)
    .map(([name, songs]) => ({ name, songs }));
}

// ---------- artist photos ----------

function pickImage(images) {
  if (!Array.isArray(images) || !images.length) return null;
  return (images.find((i) => i.quality === '500x500') ?? images[images.length - 1])?.url ?? null;
}

/**
 * Looks up an artist's catalog id and photo by exact name.
 * Cached for every user, so each artist is searched once per window.
 * Never throws: a failed lookup returns nulls and is not cached.
 */
export async function findArtistImage(name) {
  const baseUrl = process.env.SCRAPER_SOURCE_BASE_URL;
  const none = { artistId: null, imageUrl: null };
  if (!baseUrl || !name) return none;

  try {
    return await getOrSet(
      `artist:${name.toLowerCase()}`,
      CATALOG_CACHE_TTL.artistImage,
      async () => {
        const { results } = await searchCategory(baseUrl, name, 'artists', 3, 0);
        const match = results.find(
          (a) => a.name?.trim().toLowerCase() === name.trim().toLowerCase()
        );
        return match ? { artistId: match.id, imageUrl: pickImage(match.image) } : none;
      }
    );
  } catch {
    return none;
  }
}

// ---------- recap ----------

async function findFirstSong(userId, year, songRows) {
  const { start } = getIstDayBounds(`${year}-01-01`);
  const { start: end } = getIstDayBounds(`${year + 1}-01-01`);

  const first = await UserSongStats.findOne({
    userId,
    createdAt: { $gte: start, $lt: end },
  })
    .sort({ createdAt: 1 })
    .select('songId title artist artworkUrl createdAt')
    .lean();

  if (first) {
    return { ...songCard(first), firstPlayedAt: first.createdAt.toISOString() };
  }

  // No lifetime row started this year: fall back to the earliest day played.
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
export async function buildRecap(userId, year) {
  const userIdStr = String(userId);

  const [songRows, user] = await Promise.all([
    ListeningDaily.aggregate([
      {
        $match: {
          listenerType: 'user',
          listenerId: userIdStr,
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
    ]),
    User.findById(userId).select('name').lean(),
  ]);

  const summary = summarizeSongs(songRows);
  const songIds = songRows.map((r) => r.songId);

  const [firstSong, languageDocs, artistImages] = await Promise.all([
    findFirstSong(userId, year, songRows),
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
    firstSong,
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

/** Cached per user and year: short while the year is still running. */
export function getRecap(userId, year, now = new Date()) {
  const currentYear = Number(getIstDayKey(now).slice(0, 4));
  const ttl = year === currentYear ? CATALOG_CACHE_TTL.recapCurrent : CATALOG_CACHE_TTL.recapPast;
  return getOrSet(`recap:${year}:${userId}`, ttl, () => buildRecap(userId, year));
}
