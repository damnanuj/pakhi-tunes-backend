import 'dotenv/config';
import mongoose from 'mongoose';
import Favorite from '../src/models/Favorite.js';
import Guest from '../src/models/Guest.js';
import ListeningDaily, { LEGACY_GUEST_SONG_ID } from '../src/models/ListeningDaily.js';
import TasteProfile from '../src/models/TasteProfile.js';
import { fetchSongsByIds } from '../src/scrapers/songDetailsScraper.js';
import { WEIGHTS } from '../src/services/tasteService.js';

/**
 * One-time: build taste profiles from listening that happened before the
 * taste engine existed.
 *
 *   node scripts/backfillTasteProfiles.js            → dry run, prints a summary
 *   node scripts/backfillTasteProfiles.js --write    → saves new profiles
 *   node scripts/backfillTasteProfiles.js --write --force → also overwrites existing ones
 *
 * Old rows only store artist names, so song language / artist ids / album ids
 * come from the catalog, in batches.
 */

const DAY_MS = 24 * 60 * 60 * 1000;
const DECAY_PER_DAY = 0.97;
const GUEST_ACTIVE_DAYS = 90;
const MAX_COMPLETES_PER_SONG = 10;
const MAX_ENTRIES = { languages: 40, artists: 300, albums: 300 };

const isWrite = process.argv.includes('--write');
const isForce = process.argv.includes('--force');

function ageFactor(date) {
  const days = Math.max(0, (Date.now() - new Date(date).getTime()) / DAY_MS);
  return DECAY_PER_DAY ** days;
}

// → plays that were most likely listened to ≥70%
function completedPlays({ plays, listenedMs, durationSec }) {
  if (!(durationSec > 0)) return Math.min(plays, MAX_COMPLETES_PER_SONG) * 0.5;
  const full = Math.floor(listenedMs / (durationSec * 1000 * 0.7));
  return Math.min(full, plays || full, MAX_COMPLETES_PER_SONG);
}

function createProfile() {
  return { languages: {}, artists: {}, albums: {} };
}

function bump(map, id, name, amount) {
  if (!id || !amount) return;
  const row = (map[id] ??= { name: name ?? '', score: 0 });
  row.score += amount;
  if (name) row.name = name;
}

function addSong(profile, meta, { artist, language, album }) {
  for (const a of meta.artists.primary.slice(0, 4)) bump(profile.artists, a.id, a.name, artist);
  if (meta.language) bump(profile.languages, meta.language, meta.language, language);
  if (meta.album?.id) bump(profile.albums, meta.album.id, meta.album.name, album);
}

function prune(map, limit) {
  const rows = Object.entries(map)
    .filter(([, row]) => row.score >= 0.05)
    .sort((a, b) => b[1].score - a[1].score)
    .slice(0, limit)
    .map(([id, row]) => [id, { name: row.name, score: Number(row.score.toFixed(3)) }]);
  return Object.fromEntries(rows);
}

async function loadListening() {
  const guestSince = new Date(Date.now() - GUEST_ACTIVE_DAYS * DAY_MS);
  const convertedGuests = new Set(
    (await Guest.find({ status: 'converted' }).select({ deviceId: 1 }).lean()).map((g) => g.deviceId)
  );

  const rows = await ListeningDaily.aggregate([
    { $match: { songId: { $ne: LEGACY_GUEST_SONG_ID } } },
    {
      $group: {
        _id: { type: '$listenerType', id: '$listenerId', songId: '$songId' },
        plays: { $sum: '$plays' },
        listenedMs: { $sum: '$listenedMs' },
        durationSec: { $max: '$durationSec' },
        lastPlayedAt: { $max: '$lastPlayedAt' },
      },
    },
  ]).allowDiskUse(true);

  return rows.filter((row) => {
    if (row._id.type !== 'guest') return true;
    return !convertedGuests.has(row._id.id) && new Date(row.lastPlayedAt) >= guestSince;
  });
}

async function main() {
  const uri = process.env.MONGODB_URI;
  const baseUrl = process.env.SCRAPER_SOURCE_BASE_URL;
  if (!uri || !baseUrl) {
    console.error('MONGODB_URI and SCRAPER_SOURCE_BASE_URL must be set');
    process.exit(1);
  }

  // → dry run stays read-only: no index builds either
  await mongoose.connect(uri, { autoIndex: isWrite });
  console.log(isWrite ? 'Mode: WRITE' : 'Mode: dry run (pass --write to save)');

  const [listening, favorites] = await Promise.all([
    loadListening(),
    Favorite.find().select({ userId: 1, songId: 1, createdAt: 1 }).lean(),
  ]);

  const songIds = new Set([...listening.map((r) => r._id.songId), ...favorites.map((f) => f.songId)]);
  console.log(`Listening rows: ${listening.length}, favourites: ${favorites.length}, songs: ${songIds.size}`);

  const metaList = await fetchSongsByIds(baseUrl, [...songIds]);
  const meta = new Map(metaList.map((song) => [song.id, song]));
  console.log(`Catalog details found for ${meta.size}/${songIds.size} songs`);

  /** @type {Map<string, { key: object, profile: object }>} */
  const profiles = new Map();
  const profileFor = (listenerType, listenerId) => {
    const id = `${listenerType}:${listenerId}`;
    if (!profiles.has(id)) profiles.set(id, { key: { listenerType, listenerId }, profile: createProfile() });
    return profiles.get(id).profile;
  };

  for (const row of listening) {
    const song = meta.get(row._id.songId);
    const completes = completedPlays(row);
    if (!song || completes <= 0) continue;
    const f = completes * ageFactor(row.lastPlayedAt);
    addSong(profileFor(row._id.type, row._id.id), song, {
      artist: WEIGHTS.listenArtist * f,
      language: WEIGHTS.listenLanguage * f,
      album: WEIGHTS.listenAlbum * f,
    });
  }

  for (const fav of favorites) {
    const song = meta.get(fav.songId);
    if (!song) continue;
    const f = ageFactor(fav.createdAt);
    addSong(profileFor('user', String(fav.userId)), song, {
      artist: WEIGHTS.like * f,
      language: (WEIGHTS.like / 2) * f,
      album: (WEIGHTS.like / 2) * f,
    });
  }

  let saved = 0;
  let kept = 0;
  for (const { key, profile } of profiles.values()) {
    const maps = {
      languages: prune(profile.languages, MAX_ENTRIES.languages),
      artists: prune(profile.artists, MAX_ENTRIES.artists),
      albums: prune(profile.albums, MAX_ENTRIES.albums),
    };
    if (!Object.keys(maps.artists).length) continue;

    if (!isWrite) {
      saved += 1;
      continue;
    }

    const exists = await TasteProfile.exists(key);
    if (exists && !isForce) {
      kept += 1;
      continue;
    }
    await TasteProfile.updateOne(
      key,
      { $set: { ...maps, lastDecayAt: new Date() } },
      { upsert: true }
    );
    saved += 1;
  }

  const users = [...profiles.values()].filter((p) => p.key.listenerType === 'user').length;
  console.log(`Listeners: ${profiles.size} (${users} users, ${profiles.size - users} guests)`);
  console.log(isWrite ? `Saved: ${saved}, kept existing: ${kept}` : `Would save: ${saved}`);

  await mongoose.disconnect();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
