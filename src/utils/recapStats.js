// Pure helpers that turn a user's per-song listening rows into recap numbers.

const TOP_SONGS = 5;
const TOP_ARTISTS = 3;
const TOP_LANGUAGES = 5;
const MS_PER_MINUTE = 60_000;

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

/** The song fields every recap card uses. */
export function songCard(row) {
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
