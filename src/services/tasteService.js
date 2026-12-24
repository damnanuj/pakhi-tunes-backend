import ListeningDaily from '../models/ListeningDaily.js';
import TasteProfile from '../models/TasteProfile.js';
import { NEW_RELEASE_LANGUAGE_SLUGS } from '../scrapers/newReleasesScraper.js';
import { getIstDayKey } from '../utils/istDayKey.js';
import { DEFAULT_LANGUAGE } from '../utils/languageBlend.js';
import { normalizeDeviceId } from './guestService.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const DECAY_PER_DAY = 0.97;
const DROP_BELOW = 0.05;
const MAX_DECAY_ATTEMPTS = 3;
const MAX_ENTRIES = { languages: 40, artists: 300, albums: 300, genres: 40 };
const SCORE_FIELDS = Object.keys(MAX_ENTRIES);

const MAX_SKIPS = 200;
const SKIP_MEMORY_MS = 14 * DAY_MS;
const SKIP_WINDOW_MS = 30 * 1000;
const COMPLETE_RATIO = 0.7;
const REPEAT_PLAYS = 3;
const REPEAT_WINDOW_DAYS = 7;
const MAX_SONG_ARTISTS = 4;

const MAX_HOME_LANGUAGES = 3;
// → ~10 full listens before listening alone moves Home
const MIN_LEARNED_LANGUAGE_SCORE = 5;
const LEARNED_LANGUAGE_FLOOR = 0.2;
// → recent listening wins fast: the languages of the last 15 full listens (14 days)
const RECENT_LANGUAGE_PLAYS = 15;
const RECENT_LANGUAGE_MS = 14 * DAY_MS;
// → language rank = 75% share of those recent listens + 25% long-term score
const RECENT_LANGUAGE_WEIGHT = 0.75;
// → fewer recent listens than this are noise: rank by the long-term score only
const MIN_RECENT_TO_BLEND = 3;
// → 6 recent full listens move Home on their own (no waiting for ~10 in total)
const MIN_RECENT_LANGUAGE_PLAYS = 6;

export const WEIGHTS = {
  pick: 5,
  playlistPickArtist: 2,
  listenArtist: 1,
  listenLanguage: 0.5,
  listenAlbum: 0.5,
  listenGenre: 1,
  skipArtist: -1,
  like: 3,
  playlistAdd: 2,
  repeat: 2,
};

const SAFE_KEY = /^[A-Za-z0-9_-]{1,64}$/;

function safeKey(value) {
  const key = String(value ?? '').trim();
  return SAFE_KEY.test(key) ? key : null;
}

function cleanText(value, max = 120) {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

// ---------------------------------------------------------------------------
// Listener + song shape
// ---------------------------------------------------------------------------

/** → { listenerType, listenerId } for a user or a guest device, or null */
export function listenerKeyFrom({ userId = null, deviceId = null } = {}) {
  if (userId) return { listenerType: 'user', listenerId: String(userId) };
  const device = normalizeDeviceId(deviceId);
  return device ? { listenerType: 'guest', listenerId: device } : null;
}

/** → taste fields of a song from any request body (report, like, playlist add) */
export function normalizeTasteSong(body = {}) {
  const artists = (Array.isArray(body.artists) ? body.artists : [])
    .map((a) => ({ id: safeKey(a?.id), name: cleanText(a?.name) }))
    .filter((a) => a.id)
    .slice(0, MAX_SONG_ARTISTS);

  return {
    songId: cleanText(body.songId, 64),
    language: safeKey(String(body.language ?? '').toLowerCase()),
    artists,
    albumId: safeKey(body.albumId),
    albumName: cleanText(body.albumName),
  };
}

// ---------------------------------------------------------------------------
// Score writes
// ---------------------------------------------------------------------------

/** → collects $inc / $set paths for one update */
function createScoreUpdate() {
  const $inc = {};
  const $set = {};
  return {
    add(field, id, name, amount) {
      const key = safeKey(id);
      if (!key || !amount) return;
      $inc[`${field}.${key}.score`] = ($inc[`${field}.${key}.score`] ?? 0) + amount;
      if (name) $set[`${field}.${key}.name`] = name;
    },
    /** → removals only take away what is still there, so nothing ends up disliked */
    limitRemovals(profile) {
      for (const [path, amount] of Object.entries($inc)) {
        if (amount >= 0) continue;
        const [field, id] = path.split('.');
        const left = Math.max(0, profile?.[field]?.[id]?.score ?? 0);
        if (left > 0) $inc[path] = Math.max(amount, -left);
        else delete $inc[path];
      }
    },
    build() {
      const update = {};
      if (Object.keys($inc).length) update.$inc = $inc;
      if (Object.keys($set).length) update.$set = $set;
      return update;
    },
  };
}

function addSongScores(scores, song, { artist = 0, language = 0, album = 0 }) {
  for (const a of song.artists) scores.add('artists', a.id, a.name, artist);
  if (song.language) scores.add('languages', song.language, song.language, language);
  if (song.albumId) scores.add('albums', song.albumId, song.albumName, album);
}

// → { $inc, $set } + { $set, $push } → one update, operators merged field by field
function mergeUpdates(...updates) {
  const merged = {};
  for (const update of updates) {
    for (const [op, fields] of Object.entries(update ?? {})) {
      merged[op] = { ...merged[op], ...fields };
    }
  }
  return merged;
}

async function writeScores(key, update, extra = {}) {
  const merged = mergeUpdates(update, extra);
  if (!Object.keys(merged).length) return;
  await decayBeforeWrite(key);
  await TasteProfile.updateOne(
    key,
    { ...merged, $setOnInsert: { lastDecayAt: new Date() } },
    { upsert: true }
  );
}

/** → creates an empty profile when missing, never touches an existing one */
export async function ensureTasteProfile(key) {
  await TasteProfile.updateOne(
    key,
    { $setOnInsert: { lastDecayAt: new Date() } },
    { upsert: true }
  );
}

// ---------------------------------------------------------------------------
// Decay: scores fade 3% a day so old habits lose weight
// ---------------------------------------------------------------------------

function decayField(entries, factor, limit) {
  const rows = Object.entries(entries ?? {})
    .map(([id, row]) => [id, { name: row?.name ?? '', score: (row?.score ?? 0) * factor }])
    .filter(([, row]) => Math.abs(row.score) >= DROP_BELOW)
    .sort((a, b) => b[1].score - a[1].score)
    .slice(0, limit);
  return Object.fromEntries(rows.map(([id, row]) => [id, { ...row, score: Number(row.score.toFixed(3)) }]));
}

const lastDecayOf = (doc) => new Date(doc.lastDecayAt ?? doc.createdAt ?? Date.now());
const daysSinceDecay = (doc) => Math.floor((Date.now() - lastDecayOf(doc).getTime()) / DAY_MS);

function decayedFields(doc, days) {
  const factor = DECAY_PER_DAY ** days;
  const $set = { lastDecayAt: new Date(lastDecayOf(doc).getTime() + days * DAY_MS) };
  for (const field of SCORE_FIELDS) {
    $set[field] = decayField(doc[field], factor, MAX_ENTRIES[field]);
  }
  $set.recentSkips = (doc.recentSkips ?? []).filter(
    (s) => Date.now() - new Date(s.at).getTime() < SKIP_MEMORY_MS
  );
  return $set;
}

/** → applies pending decay once per day, returns the fresh lean profile */
async function decayIfDue(key) {
  let doc = await TasteProfile.findOne(key).lean();

  for (let attempt = 1; doc; attempt += 1) {
    const days = daysSinceDecay(doc);
    if (days < 1) return doc;

    const $set = decayedFields(doc, days);
    // → lastDecayAt: two parallel calls never decay twice
    // → updatedAt: a listen saved since the read is never overwritten
    const guard = { ...key, lastDecayAt: doc.lastDecayAt };
    if (doc.updatedAt) guard.updatedAt = doc.updatedAt;
    const result = await TasteProfile.updateOne(guard, { $set });
    // → still busy after a few tries: use the decayed numbers now, save them next time
    if (result.matchedCount || attempt >= MAX_DECAY_ATTEMPTS) return { ...doc, ...$set };
    doc = await TasteProfile.findOne(key).lean();
  }
  return null;
}

/** → decay must land before new scores do; most days this is one tiny read */
async function decayBeforeWrite(key) {
  const dates = await TasteProfile.findOne(key).select({ lastDecayAt: 1, createdAt: 1 }).lean();
  if (dates && daysSinceDecay(dates) >= 1) await decayIfDue(key);
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/** → decayed lean profile, or null when the listener has none yet */
export async function getTasteProfile(key) {
  if (!key) return null;
  return decayIfDue(key);
}

/** → song ids skipped in the last 14 days */
export function recentSkipIds(profile) {
  const now = Date.now();
  return new Set(
    (profile?.recentSkips ?? [])
      .filter((s) => now - new Date(s.at).getTime() < SKIP_MEMORY_MS)
      .map((s) => s.songId)
  );
}

/** → languages of the latest full listens (14 days, max 15), oldest first */
function recentLanguageIds(profile) {
  const now = Date.now();
  return (profile?.recentLanguages ?? [])
    .filter((row) => row?.id && now - new Date(row.at).getTime() < RECENT_LANGUAGE_MS)
    .slice(-RECENT_LANGUAGE_PLAYS)
    .map((row) => row.id);
}

/**
 * Learned languages, best first, with recent listening winning fast:
 * weight = 75% share of the latest full listens + 25% long-term score (both 0..1).
 * → [{ id, weight, score, recentPlays }] · recentTotal = full listens counted
 */
export function rankedLanguages(profile) {
  const learned = topEntries(profile, 'languages', 10);
  const topScore = learned[0]?.score ?? 0;
  const recent = recentLanguageIds(profile);
  const counts = new Map();
  for (const id of recent) counts.set(id, (counts.get(id) ?? 0) + 1);

  const recentWeight = recent.length >= MIN_RECENT_TO_BLEND ? RECENT_LANGUAGE_WEIGHT : 0;
  const scoreOf = new Map(learned.map((row) => [row.id, row.score]));
  const ids = new Set([...scoreOf.keys(), ...(recentWeight ? counts.keys() : [])]);

  const rows = [...ids]
    .map((id) => {
      const score = scoreOf.get(id) ?? 0;
      const recentPlays = counts.get(id) ?? 0;
      const longTerm = topScore > 0 ? score / topScore : 0;
      const share = recent.length ? recentPlays / recent.length : 0;
      return { id, weight: (1 - recentWeight) * longTerm + recentWeight * share, score, recentPlays };
    })
    .filter((row) => row.weight > 0)
    .sort((a, b) => b.weight - a.weight);
  return Object.assign(rows, { recentTotal: recent.length, topScore });
}

/** → top n entries of a score map, highest first: [{ id, name, score }] */
export function topEntries(profile, field, n = 10) {
  return Object.entries(profile?.[field] ?? {})
    .map(([id, row]) => ({ id, name: row?.name ?? '', score: row?.score ?? 0 }))
    .filter((row) => row.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, n);
}

async function playsInLastWeek(key, songId) {
  const fromKey = getIstDayKey(new Date(Date.now() - (REPEAT_WINDOW_DAYS - 1) * DAY_MS));
  const rows = await ListeningDaily.find({
    listenerType: key.listenerType,
    listenerId: key.listenerId,
    dayKey: { $gte: fromKey },
    songId,
  })
    .select({ plays: 1 })
    .lean();
  return rows.reduce((sum, row) => sum + (row.plays ?? 0), 0);
}

/**
 * End of one play → taste update.
 * completed ≥70% = positive, skipped within 30s = negative, anything else is ignored.
 */
export async function applyListenSignal(key, signal) {
  if (!key) return;
  const song = normalizeTasteSong(signal);
  if (!song.songId) return;

  const playedMs = Math.max(0, Number(signal.playedMs) || 0);
  const durationMs = Math.max(0, Number(signal.durationSec) || 0) * 1000;
  const scores = createScoreUpdate();

  if (signal.endReason === 'skipped' && playedMs < SKIP_WINDOW_MS) {
    addSongScores(scores, song, { artist: WEIGHTS.skipArtist });
    await writeScores(key, scores.build(), {
      $push: { recentSkips: { $each: [{ songId: song.songId, at: new Date() }], $slice: -MAX_SKIPS } },
    });
    return;
  }

  const ratio = durationMs > 0 ? playedMs / durationMs : 0;
  if (ratio < COMPLETE_RATIO) return;

  addSongScores(scores, song, {
    artist: WEIGHTS.listenArtist,
    language: WEIGHTS.listenLanguage,
    album: WEIGHTS.listenAlbum,
  });
  const extra = song.language
    ? {
        $push: {
          recentLanguages: {
            $each: [{ id: song.language, at: new Date() }],
            $slice: -RECENT_LANGUAGE_PLAYS,
          },
        },
      }
    : {};

  if (signal.sourceType === 'genre' && signal.sourceId) {
    scores.add('genres', signal.sourceId, signal.sourceId, WEIGHTS.listenGenre);
  }

  // → 3rd play of the same song this week = a favourite in the making
  if ((await playsInLastWeek(key, song.songId)) === REPEAT_PLAYS) {
    addSongScores(scores, song, { artist: WEIGHTS.repeat });
  }

  await writeScores(key, scores.build(), extra);
}

/** → one song body or an array (bulk favourite sync) in a single write */
export async function applyLike(key, bodies) {
  if (!key) return;
  const scores = createScoreUpdate();
  for (const body of [].concat(bodies)) {
    addSongScores(scores, normalizeTasteSong(body), {
      artist: WEIGHTS.like,
      language: WEIGHTS.like / 2,
      album: WEIGHTS.like / 2,
    });
  }
  await writeScores(key, scores.build());
}

export async function applyPlaylistAdd(key, body) {
  if (!key) return;
  const scores = createScoreUpdate();
  addSongScores(scores, normalizeTasteSong(body), {
    artist: WEIGHTS.playlistAdd,
    language: WEIGHTS.playlistAdd / 2,
    album: WEIGHTS.playlistAdd / 2,
  });
  await writeScores(key, scores.build());
}

// ---------------------------------------------------------------------------
// Taste setup picks
// ---------------------------------------------------------------------------

/** → listener from a request: logged-in user, else the X-Device-Id header */
export function listenerKeyFromRequest(req) {
  return listenerKeyFrom({
    userId: req.user?.id,
    deviceId: req.get?.('x-device-id') ?? req.query?.deviceId ?? req.body?.deviceId,
  });
}

function diffById(before = [], after = []) {
  const id = (item) => (typeof item === 'string' ? item : item?.id);
  const beforeIds = new Set(before.map(id));
  const afterIds = new Set(after.map(id));
  return {
    added: after.filter((item) => !beforeIds.has(id(item))),
    removed: before.filter((item) => !afterIds.has(id(item))),
  };
}

const PICK_FIELDS = {
  languages: 'languages',
  artists: 'artists',
  albums: 'albums',
  genres: 'genres',
};

/**
 * Save the setup picks. Only the difference with the previous picks is
 * scored, so saving the same picks twice never double counts.
 * `playlistArtists(id)` → top artists of a picked playlist (+2 each).
 */
export async function saveTastePicks(key, picks, { status, playlistArtists } = {}) {
  if (!key) return null;
  const profile = await getTasteProfile(key);
  const previous = profile?.picks ?? {};
  const scores = createScoreUpdate();
  const $set = {};

  for (const [pickField, scoreField] of Object.entries(PICK_FIELDS)) {
    if (!picks[pickField]) continue;
    const { added, removed } = diffById(previous[pickField], picks[pickField]);
    for (const item of added) scores.add(scoreField, item.id ?? item, item.name ?? item, WEIGHTS.pick);
    for (const item of removed) scores.add(scoreField, item.id ?? item, '', -WEIGHTS.pick);
    $set[`picks.${pickField}`] = picks[pickField];
  }

  if (picks.playlists) {
    const { added, removed } = diffById(previous.playlists, picks.playlists);
    const changes = [
      ...added.slice(0, 5).map((p) => [p.id, WEIGHTS.playlistPickArtist]),
      ...removed.slice(0, 5).map((p) => [p.id, -WEIGHTS.playlistPickArtist]),
    ];
    const artistLists = playlistArtists
      ? await Promise.all(changes.map(([id]) => playlistArtists(id).catch(() => [])))
      : [];
    changes.forEach(([, weight], i) => {
      for (const artist of artistLists[i] ?? []) scores.add('artists', artist.id, artist.name, weight);
    });
    $set['picks.playlists'] = picks.playlists;
  }

  if (status === 'completed') {
    $set['picks.completedAt'] = new Date();
    $set['picks.skippedAt'] = null;
  } else if (status === 'skipped') {
    $set['picks.skippedAt'] = new Date();
  }

  scores.limitRemovals(profile);
  await writeScores(key, scores.build(), { $set });
  return getTasteProfile(key);
}

/**
 * Languages that drive Home, in order (first one leads).
 * → DNA picks · else clear listening · else Hindi (isDefault → today's Home)
 * A skipped setup that kept the untouched ['hindi'] draft is not a pick.
 */
export function homeLanguages(profile) {
  const picks = profile?.picks ?? {};
  const picked = picks.languages ?? [];
  const untouchedSkip =
    !picks.completedAt && picked.length === 1 && picked[0] === DEFAULT_LANGUAGE;
  if (picked.length && !untouchedSkip) {
    return { languages: picked.slice(0, MAX_HOME_LANGUAGES), isDefault: false };
  }

  // → listening moves Home after ~10 full listens in total, or 6 recent ones
  const known = new Set(NEW_RELEASE_LANGUAGE_SLUGS);
  const ranked = rankedLanguages(profile);
  const learned = ranked.filter((l) => known.has(l.id));
  const clear =
    ranked.topScore >= MIN_LEARNED_LANGUAGE_SCORE || ranked.recentTotal >= MIN_RECENT_LANGUAGE_PLAYS;
  if (clear && learned.length) {
    const best = learned[0].weight;
    const languages = learned
      .filter((l) => l.weight >= best * LEARNED_LANGUAGE_FLOOR)
      .slice(0, MAX_HOME_LANGUAGES)
      .map((l) => l.id);
    return { languages, isDefault: false };
  }

  return { languages: [DEFAULT_LANGUAGE], isDefault: true };
}

/** → what the app needs to show: picks + learned top lists + Home languages */
export function toTasteSummary(profile) {
  const picks = profile?.picks ?? {};
  const home = homeLanguages(profile);
  return {
    picks: {
      languages: picks.languages ?? [],
      artists: picks.artists ?? [],
      albums: picks.albums ?? [],
      playlists: picks.playlists ?? [],
      genres: picks.genres ?? [],
    },
    isCompleted: Boolean(picks.completedAt),
    completedAt: picks.completedAt ?? null,
    skippedAt: picks.skippedAt ?? null,
    top: {
      languages: topEntries(profile, 'languages', 5),
      artists: topEntries(profile, 'artists', 10),
      genres: topEntries(profile, 'genres', 5),
    },
    homeLanguages: home.languages,
    isDefaultLanguages: home.isDefault,
  };
}

/** → never throws: taste updates must not break the request that triggered them */
export function applySafely(task) {
  return Promise.resolve()
    .then(task)
    .catch((error) => console.error('[taste] update failed:', error?.message ?? error));
}

async function addGuestScores(guest, userKey) {
  const scores = createScoreUpdate();
  for (const field of SCORE_FIELDS) {
    for (const [id, row] of Object.entries(guest[field] ?? {})) {
      scores.add(field, id, row?.name, row?.score ?? 0);
    }
  }

  const $push = {};
  if (guest.recentSkips?.length) {
    $push.recentSkips = { $each: guest.recentSkips, $slice: -MAX_SKIPS };
  }
  // → the guest's recent listening keeps steering Home right after login
  if (guest.recentLanguages?.length) {
    $push.recentLanguages = { $each: guest.recentLanguages, $slice: -RECENT_LANGUAGE_PLAYS };
  }
  await writeScores(userKey, scores.build(), Object.keys($push).length ? { $push } : {});
}

/**
 * Guest → user on login / signup.
 * Scores add up, picks move over only if the user has not finished setup.
 */
export async function mergeGuestIntoUser(deviceId, userId) {
  const guestKey = listenerKeyFrom({ deviceId });
  const userKey = listenerKeyFrom({ userId });
  if (!guestKey || !userKey) return;

  await decayIfDue(guestKey);
  // → taken out first: of two logins at once only one gets it, so scores never add up twice
  const guest = await TasteProfile.findOneAndDelete(guestKey).lean();
  if (!guest) return;

  try {
    // → picks first: they can be repeated safely, the scores (one write) can't
    if (guest.picks?.completedAt) {
      await ensureTasteProfile(userKey);
      await TasteProfile.updateOne(
        { ...userKey, 'picks.completedAt': null },
        { $set: { picks: guest.picks } }
      );
    }
    await addGuestScores(guest, userKey);
  } catch (error) {
    // → no scores moved: put the guest back for the next login
    await TasteProfile.collection.insertOne(guest).catch(() => {});
    throw error;
  }
}
