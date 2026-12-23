import mongoose from 'mongoose';
import AppUsageDay from '../models/AppUsageDay.js';
import Guest from '../models/Guest.js';
import PresenceSession from '../models/PresenceSession.js';
import User from '../models/User.js';
import ListeningDay from '../models/ListeningDay.js';
import ListeningDaily, { LEGACY_GUEST_SONG_ID } from '../models/ListeningDaily.js';
import UserSongStats from '../models/UserSongStats.js';
import { getIstDayBounds, getIstDayKey } from '../utils/istDayKey.js';
import { resolveReportRange } from '../utils/reportRange.js';
import { LIVE_WINDOW_MS } from './presenceService.js';
import { normalizeDeviceId } from './guestService.js';
import { escapeRegex } from '../utils/escapeRegex.js';
import { normalizeTasteSong } from './tasteService.js';

export const GUEST_LISTENING_LIMIT_MS = 120 * 60 * 1000;

const MIN_LISTENED_MS = 1000;
/** Extra time allowed over the song length (buffering jitter, clock drift). */
const DURATION_SLACK_MS = 30 * 1000;
/** Ceiling for one report when the client did not send the song length. */
const UNKNOWN_DURATION_MAX_MS = 15 * 60 * 1000;

function clampListenedMs(value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < MIN_LISTENED_MS) {
    return 0;
  }
  return Math.floor(parsed);
}

/**
 * One report can never be longer than the song itself (plus slack).
 * Protects the stats from clients that measured wall-clock time, e.g. older
 * app builds that kept counting while playback was paused from the lock screen.
 */
export function capListenedMs(listenedMs, durationSec) {
  const ms = clampListenedMs(listenedMs);
  if (ms <= 0) return 0;
  const duration = Number(durationSec);
  const max =
    Number.isFinite(duration) && duration > 0
      ? Math.floor(duration * 1000) + DURATION_SLACK_MS
      : UNKNOWN_DURATION_MAX_MS;
  return Math.min(ms, max);
}

function listWindow(options = {}) {
  const limit = Math.max(1, Number(options.limit) || 10);
  const offset = Math.max(0, Number(options.offset) || 0);
  return { limit, offset };
}

/** dayKey filter for a report range. YYYY-MM-DD strings compare in date order. */
function dayKeyRange(range) {
  const { from, to } = resolveReportRange(range);
  return { $gte: from, $lte: to };
}

function resolveSort(sort, dir, fields, fallbackField) {
  const known = Object.prototype.hasOwnProperty.call(fields, sort);
  if (sort && !known) {
    return { [fallbackField]: -1 };
  }
  const field = known ? fields[sort] : fallbackField;
  return { [field]: dir === 'asc' ? 1 : -1 };
}

function toIso(value) {
  if (!value) return null;
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

const USER_LIST_SORTS = {
  listened: 'totalListenedMs',
  plays: 'totalPlays',
  songs: 'totalSongs',
  lastPlayed: 'lastPlayedAt',
  name: 'user.name',
};

const GUEST_LIST_SORTS = {
  listened: 'totalListenedMs',
  lastActive: 'guest.lastActiveAt',
  status: 'guest.status',
};

const SONG_STAT_SORTS = {
  listened: 'totalListenedMs',
  plays: 'playCount',
  lastPlayed: 'lastPlayedAt',
  title: 'title',
};

const GUEST_LIST_STATUSES = new Set(['active', 'inactive', 'converted', 'banned']);

/** Song metadata fields kept from the most recent row in a group. */
const LATEST_SONG_FIELDS = {
  encryptedId: { $first: '$encryptedId' },
  title: { $first: '$title' },
  artist: { $first: '$artist' },
  artworkUrl: { $first: '$artworkUrl' },
  albumName: { $first: '$albumName' },
  durationSec: { $first: '$durationSec' },
};

// ---------------------------------------------------------------------------
// Write path
// ---------------------------------------------------------------------------

export function normalizeListeningPayload(body = {}) {
  const songId = typeof body.songId === 'string' ? body.songId.trim() : '';
  const title = typeof body.title === 'string' ? body.title.trim() : '';
  const artist = typeof body.artist === 'string' ? body.artist.trim() : '';

  if (!songId) {
    throw new Error('songId is required');
  }
  if (!title) {
    throw new Error('title is required');
  }
  if (!artist) {
    throw new Error('artist is required');
  }

  const durationSec =
    typeof body.durationSec === 'number' && body.durationSec >= 0
      ? body.durationSec
      : 0;

  return {
    songId,
    title,
    artist,
    encryptedId:
      typeof body.encryptedId === 'string'
        ? body.encryptedId.trim()
        : typeof body.encrypted_id === 'string'
          ? body.encrypted_id.trim()
          : '',
    artworkUrl: typeof body.artworkUrl === 'string' ? body.artworkUrl : '',
    albumName: typeof body.albumName === 'string' ? body.albumName.trim() : '',
    durationSec,
    listenedMs: capListenedMs(body.listenedMs, durationSec),
    // Older app builds do not send newPlay: every report from them was one play.
    newPlay: body.newPlay !== false,
    taste: normalizeTasteSignal(body, durationSec),
  };
}

const END_REASONS = new Set(['completed', 'skipped', 'stopped']);

/**
 * Only the last report of a play carries endReason → that is the one the taste
 * profile learns from. Older builds never send it, so they never touch taste.
 */
function normalizeTasteSignal(body, durationSec) {
  const endReason = typeof body.endReason === 'string' ? body.endReason : '';
  if (!END_REASONS.has(endReason)) return null;

  return {
    ...normalizeTasteSong(body),
    endReason,
    durationSec,
    playedMs: Math.max(0, Number(body.playedMs) || 0),
    sourceType: typeof body.sourceType === 'string' ? body.sourceType.trim() : '',
    sourceId: typeof body.sourceId === 'string' ? body.sourceId.trim() : '',
  };
}

function songMetadata(payload) {
  return {
    encryptedId: payload.encryptedId,
    title: payload.title,
    artist: payload.artist,
    artworkUrl: payload.artworkUrl,
    albumName: payload.albumName,
    durationSec: payload.durationSec,
  };
}

async function upsertUserSongStats(userId, payload, plays, now) {
  return UserSongStats.updateOne(
    { userId, songId: payload.songId },
    {
      $set: { ...songMetadata(payload), lastPlayedAt: now },
      $inc: { totalListenedMs: payload.listenedMs, playCount: plays },
      $setOnInsert: { userId, songId: payload.songId },
    },
    { upsert: true }
  );
}

async function recordListeningDay(dayKey, listenedMs, plays) {
  await ListeningDay.updateOne(
    { dayKey },
    { $inc: { listenedMs, playCount: plays }, $setOnInsert: { dayKey } },
    { upsert: true }
  );
}

async function recordListeningDaily({ dayKey, listenerType, listenerId, userId, deviceId, payload, plays, now }) {
  await ListeningDaily.updateOne(
    { dayKey, listenerType, listenerId, songId: payload.songId },
    {
      $set: { ...songMetadata(payload), lastPlayedAt: now },
      $inc: { listenedMs: payload.listenedMs, plays },
      $setOnInsert: {
        dayKey,
        listenerType,
        listenerId,
        songId: payload.songId,
        userId: userId ?? null,
        deviceId: deviceId ?? null,
      },
    },
    { upsert: true }
  );
}

async function incrementGuestListening(deviceId, listenedMs) {
  return Guest.findOneAndUpdate(
    { deviceId },
    {
      $inc: { totalListenedMs: listenedMs },
      $set: { lastActiveAt: new Date() },
    },
    { new: true }
  );
}

export async function reportListening({
  userId = null,
  deviceId,
  songId,
  encryptedId,
  title,
  artist,
  artworkUrl,
  albumName,
  durationSec,
  listenedMs,
  newPlay = true,
}) {
  const normalizedDeviceId = normalizeDeviceId(deviceId);
  const payload = {
    songId,
    encryptedId,
    title,
    artist,
    artworkUrl,
    albumName,
    durationSec,
    listenedMs: capListenedMs(listenedMs, durationSec),
  };

  if (payload.listenedMs <= 0) {
    return {
      recorded: false,
      guestRemainingMs: userId ? null : GUEST_LISTENING_LIMIT_MS,
      guestTotalListenedMs: 0,
    };
  }

  const now = new Date();
  const dayKey = getIstDayKey(now);
  const plays = newPlay === false ? 0 : 1;

  if (userId) {
    await Promise.all([
      upsertUserSongStats(userId, payload, plays, now),
      recordListeningDay(dayKey, payload.listenedMs, plays),
      recordListeningDaily({
        dayKey,
        listenerType: 'user',
        listenerId: String(userId),
        userId,
        deviceId: normalizedDeviceId,
        payload,
        plays,
        now,
      }),
    ]);
    return {
      recorded: true,
      guestRemainingMs: null,
      guestTotalListenedMs: null,
    };
  }

  if (!normalizedDeviceId) {
    return {
      recorded: false,
      guestRemainingMs: GUEST_LISTENING_LIMIT_MS,
      guestTotalListenedMs: 0,
    };
  }

  const [, , guest] = await Promise.all([
    recordListeningDay(dayKey, payload.listenedMs, plays),
    recordListeningDaily({
      dayKey,
      listenerType: 'guest',
      listenerId: normalizedDeviceId,
      userId: null,
      deviceId: normalizedDeviceId,
      payload,
      plays,
      now,
    }),
    incrementGuestListening(normalizedDeviceId, payload.listenedMs),
  ]);
  const guestTotalListenedMs = guest?.totalListenedMs ?? payload.listenedMs;
  const guestRemainingMs = Math.max(
    0,
    GUEST_LISTENING_LIMIT_MS - guestTotalListenedMs
  );

  return {
    recorded: true,
    guestRemainingMs,
    guestTotalListenedMs,
  };
}

// ---------------------------------------------------------------------------
// Read path: every date-range view reads ListeningDaily
// ---------------------------------------------------------------------------

/** Rows holding live per-day tracking (not only time imported from old totals). */
const LIVE_TRACKED_ROW = {
  $or: [
    { legacyListenedMs: { $exists: false } },
    {
      $expr: {
        $or: [
          { $gt: ['$listenedMs', { $ifNull: ['$legacyListenedMs', 0] }] },
          { $gt: ['$plays', { $ifNull: ['$legacyPlays', 0] }] },
        ],
      },
    },
  ],
};

/** Earliest day with live per-day listening data, or null when there is none yet. */
export async function getListeningTrackingSince() {
  const first = await ListeningDaily.findOne(LIVE_TRACKED_ROW)
    .sort({ dayKey: 1 })
    .select({ dayKey: 1 })
    .lean();
  return first?.dayKey ?? null;
}

export async function getUserSongStats(userId, options = {}) {
  if (!mongoose.Types.ObjectId.isValid(userId)) {
    return { results: [], count: 0 };
  }

  const { limit, offset } = listWindow(options);
  const match = {
    listenerType: 'user',
    listenerId: String(userId),
    dayKey: dayKeyRange(options.range),
  };
  const search = options.search?.trim();
  if (search) {
    const pattern = new RegExp(escapeRegex(search), 'i');
    match.$or = [{ title: pattern }, { artist: pattern }];
  }

  const sort = {
    ...resolveSort(options.sort, options.dir, SONG_STAT_SORTS, 'totalListenedMs'),
    _id: 1,
  };

  const [facet] = await ListeningDaily.aggregate([
    { $match: match },
    { $sort: { lastPlayedAt: -1 } },
    {
      $group: {
        _id: '$songId',
        ...LATEST_SONG_FIELDS,
        totalListenedMs: { $sum: '$listenedMs' },
        playCount: { $sum: '$plays' },
        lastPlayedAt: { $max: '$lastPlayedAt' },
        createdAt: { $min: '$createdAt' },
        updatedAt: { $max: '$updatedAt' },
      },
    },
    {
      $facet: {
        rows: [{ $sort: sort }, { $skip: offset }, { $limit: limit }],
        total: [{ $count: 'count' }],
      },
    },
  ]);

  const rows = facet?.rows ?? [];
  return {
    results: rows.map((row) => ({
      id: `${userId}:${row._id}`,
      userId: String(userId),
      songId: row._id,
      encryptedId: row.encryptedId ?? '',
      title: row.title ?? '',
      artist: row.artist ?? '',
      artworkUrl: row.artworkUrl ?? '',
      albumName: row.albumName ?? '',
      durationSec: row.durationSec ?? 0,
      totalListenedMs: row.totalListenedMs ?? 0,
      playCount: row.playCount ?? 0,
      lastPlayedAt: toIso(row.lastPlayedAt),
      createdAt: row.createdAt ?? null,
      updatedAt: row.updatedAt ?? null,
    })),
    count: facet?.total?.[0]?.count ?? 0,
  };
}

export async function getUserListeningSummary(userId, options = {}) {
  if (!mongoose.Types.ObjectId.isValid(userId)) {
    return null;
  }

  const user = await User.findById(userId).select('name email avatar role').lean();
  if (!user) {
    return null;
  }

  const [aggregate] = await ListeningDaily.aggregate([
    {
      $match: {
        listenerType: 'user',
        listenerId: String(user._id),
        dayKey: dayKeyRange(options.range),
      },
    },
    {
      $group: {
        _id: null,
        totalListenedMs: { $sum: '$listenedMs' },
        songs: { $addToSet: '$songId' },
        totalPlays: { $sum: '$plays' },
      },
    },
  ]);

  return {
    user: {
      id: user._id.toString(),
      name: user.name,
      email: user.email,
      avatar: user.avatar ?? null,
      role: user.role ?? 'user',
    },
    totalListenedMs: aggregate?.totalListenedMs ?? 0,
    totalSongs: aggregate?.songs?.length ?? 0,
    totalPlays: aggregate?.totalPlays ?? 0,
  };
}

export async function listUsersWithListeningStats(options = {}) {
  const { limit, offset } = listWindow(options);
  const search = options.search?.trim();
  const pattern = search ? escapeRegex(search) : '';
  const sort = {
    ...resolveSort(options.sort, options.dir, USER_LIST_SORTS, 'totalListenedMs'),
    _id: 1,
  };
  const needsUserBeforePaging = Boolean(pattern) || 'user.name' in sort;

  const lookupUser = [
    {
      $lookup: {
        from: 'users',
        localField: '_id',
        foreignField: '_id',
        as: 'user',
      },
    },
    { $unwind: '$user' },
  ];

  const pipeline = [
    { $match: { listenerType: 'user', dayKey: dayKeyRange(options.range) } },
    {
      $group: {
        _id: '$userId',
        totalListenedMs: { $sum: '$listenedMs' },
        totalPlays: { $sum: '$plays' },
        songs: { $addToSet: '$songId' },
        lastPlayedAt: { $max: '$lastPlayedAt' },
      },
    },
    { $addFields: { totalSongs: { $size: '$songs' } } },
    { $project: { songs: 0 } },
  ];

  if (needsUserBeforePaging) {
    pipeline.push(...lookupUser);
    if (pattern) {
      pipeline.push({
        $match: {
          $or: [
            { 'user.name': { $regex: pattern, $options: 'i' } },
            { 'user.email': { $regex: pattern, $options: 'i' } },
          ],
        },
      });
    }
    pipeline.push({
      $facet: {
        rows: [{ $sort: sort }, { $skip: offset }, { $limit: limit }],
        total: [{ $count: 'count' }],
      },
    });
  } else {
    // Page first, then look up only the users on this page.
    pipeline.push({
      $facet: {
        rows: [{ $sort: sort }, { $skip: offset }, { $limit: limit }, ...lookupUser],
        total: [{ $count: 'count' }],
      },
    });
  }

  const [facet] = await ListeningDaily.aggregate(pipeline);
  const rows = facet?.rows ?? [];

  return {
    results: rows.map((row) => ({
      userId: row._id.toString(),
      name: row.user?.name ?? 'Unknown user',
      email: row.user?.email ?? '',
      avatar: row.user?.avatar ?? null,
      role: row.user?.role ?? 'user',
      totalListenedMs: row.totalListenedMs ?? 0,
      totalSongs: row.totalSongs ?? 0,
      totalPlays: row.totalPlays ?? 0,
      lastPlayedAt: toIso(row.lastPlayedAt),
    })),
    count: facet?.total?.[0]?.count ?? 0,
  };
}

export async function listGuestsWithListeningStats(options = {}) {
  const { limit, offset } = listWindow(options);
  const search = options.search?.trim();

  const match = { listenerType: 'guest', dayKey: dayKeyRange(options.range) };
  if (search) {
    match.listenerId = { $regex: escapeRegex(search), $options: 'i' };
  }

  const sort = {
    ...resolveSort(options.sort, options.dir, GUEST_LIST_SORTS, 'totalListenedMs'),
    _id: 1,
  };

  const pipeline = [
    { $match: match },
    {
      $group: {
        _id: '$listenerId',
        totalListenedMs: { $sum: '$listenedMs' },
        lastPlayedAt: { $max: '$lastPlayedAt' },
      },
    },
    {
      $lookup: {
        from: 'guests',
        localField: '_id',
        foreignField: 'deviceId',
        as: 'guest',
      },
    },
    { $unwind: { path: '$guest', preserveNullAndEmptyArrays: true } },
  ];

  if (GUEST_LIST_STATUSES.has(options.status)) {
    pipeline.push({ $match: { 'guest.status': options.status } });
  }

  pipeline.push({
    $facet: {
      rows: [{ $sort: sort }, { $skip: offset }, { $limit: limit }],
      total: [{ $count: 'count' }],
    },
  });

  const [facet] = await ListeningDaily.aggregate(pipeline);
  const rows = facet?.rows ?? [];

  const convertedIds = rows
    .map((row) => row.guest?.convertedUserId)
    .filter(Boolean);
  const convertedUsers = convertedIds.length
    ? await User.find({ _id: { $in: convertedIds } }).select('name email').lean()
    : [];
  const userMap = new Map(convertedUsers.map((user) => [user._id.toString(), user]));

  return {
    results: rows.map((row) => {
      const guest = row.guest ?? null;
      const convertedUserId = guest?.convertedUserId?.toString?.() ?? null;
      const converted = convertedUserId ? userMap.get(convertedUserId) : null;

      return {
        guestId: guest?._id?.toString?.() ?? row._id,
        deviceId: row._id,
        platform: guest?.platform ?? 'android',
        totalListenedMs: row.totalListenedMs ?? 0,
        lastActiveAt: toIso(guest?.lastActiveAt ?? row.lastPlayedAt),
        status: guest?.status ?? 'active',
        convertedUserId,
        convertedAt: toIso(guest?.convertedAt),
        convertedUser: converted
          ? {
              id: converted._id.toString(),
              name: converted.name ?? 'Unknown user',
              email: converted.email ?? '',
            }
          : null,
      };
    }),
    count: facet?.total?.[0]?.count ?? 0,
  };
}

export async function getSongPopularity(options = {}) {
  const { limit, offset } = listWindow(options);

  const [facet] = await ListeningDaily.aggregate([
    {
      $match: {
        dayKey: dayKeyRange(options.range),
        songId: { $ne: LEGACY_GUEST_SONG_ID },
      },
    },
    { $sort: { lastPlayedAt: -1 } },
    {
      $group: {
        _id: '$songId',
        ...LATEST_SONG_FIELDS,
        totalListenedMs: { $sum: '$listenedMs' },
        totalPlayCount: { $sum: '$plays' },
        listeners: {
          $addToSet: { $concat: ['$listenerType', ':', '$listenerId'] },
        },
      },
    },
    {
      $project: {
        songId: '$_id',
        encryptedId: 1,
        title: 1,
        artist: 1,
        artworkUrl: 1,
        totalListenedMs: 1,
        totalPlayCount: 1,
        uniqueListenerCount: { $size: '$listeners' },
      },
    },
    {
      $facet: {
        rows: [
          { $sort: { uniqueListenerCount: -1, totalListenedMs: -1, _id: 1 } },
          { $skip: offset },
          { $limit: limit },
        ],
        total: [{ $count: 'count' }],
      },
    },
  ]);

  return {
    results: facet?.rows ?? [],
    count: facet?.total?.[0]?.count ?? 0,
  };
}

export async function getSongListeners(songId, options = {}) {
  const { limit, offset } = listWindow(options);
  const normalizedSongId = String(songId).trim();

  const [facet] = await ListeningDaily.aggregate([
    {
      $match: {
        songId: normalizedSongId,
        dayKey: dayKeyRange(options.range),
      },
    },
    { $sort: { lastPlayedAt: -1 } },
    {
      $group: {
        _id: { listenerType: '$listenerType', listenerId: '$listenerId' },
        userId: { $first: '$userId' },
        deviceId: { $first: '$deviceId' },
        ...LATEST_SONG_FIELDS,
        totalListenedMs: { $sum: '$listenedMs' },
        playCount: { $sum: '$plays' },
        lastPlayedAt: { $max: '$lastPlayedAt' },
        createdAt: { $min: '$createdAt' },
        updatedAt: { $max: '$updatedAt' },
      },
    },
    {
      $facet: {
        rows: [
          { $sort: { totalListenedMs: -1, lastPlayedAt: -1 } },
          { $skip: offset },
          { $limit: limit },
        ],
        total: [{ $count: 'count' }],
      },
    },
  ]);

  const rows = facet?.rows ?? [];
  const userIds = rows.map((row) => row.userId).filter(Boolean);
  const users = userIds.length
    ? await User.find({ _id: { $in: userIds } }).select('name email avatar').lean()
    : [];
  const userMap = new Map(users.map((user) => [user._id.toString(), user]));

  const results = rows.map((row) => {
    const isGuest = row._id.listenerType === 'guest';
    const userId = row.userId?.toString?.() ?? null;
    const user = userId ? userMap.get(userId) : null;
    return {
      id: `${row._id.listenerType}:${row._id.listenerId}:${normalizedSongId}`,
      userId,
      listenerType: row._id.listenerType,
      deviceId: isGuest ? row._id.listenerId : null,
      songId: normalizedSongId,
      encryptedId: row.encryptedId ?? '',
      title: row.title ?? '',
      artist: row.artist ?? '',
      artworkUrl: row.artworkUrl ?? '',
      albumName: row.albumName ?? '',
      durationSec: row.durationSec ?? 0,
      totalListenedMs: row.totalListenedMs ?? 0,
      playCount: row.playCount ?? 0,
      lastPlayedAt: toIso(row.lastPlayedAt),
      createdAt: row.createdAt ?? null,
      updatedAt: row.updatedAt ?? null,
      user: user
        ? {
            id: user._id.toString(),
            name: user.name ?? '',
            email: user.email ?? '',
            avatar: user.avatar ?? null,
          }
        : isGuest
          ? { id: null, name: 'Guest', email: '', avatar: null }
          : null,
    };
  });

  return {
    results,
    count: facet?.total?.[0]?.count ?? 0,
  };
}

export async function getLiveListeners(now = new Date()) {
  const cutoff = new Date(now.getTime() - LIVE_WINDOW_MS);

  const sessions = await PresenceSession.find({
    endedAt: null,
    lastSeenAt: { $gte: cutoff },
    isPlayingSong: true,
    currentSongId: { $ne: null },
  })
    .sort({ lastSeenAt: -1 })
    .lean();

  const userIds = [
    ...new Set(
      sessions
        .map((session) => session.userId?.toString?.())
        .filter((value) => Boolean(value))
    ),
  ];

  const users = userIds.length
    ? await User.find({ _id: { $in: userIds } }).select('name email').lean()
    : [];
  const userMap = new Map(users.map((user) => [user._id.toString(), user]));

  const grouped = new Map();

  for (const session of sessions) {
    const songId = session.currentSongId;
    if (!songId) continue;

    if (!grouped.has(songId)) {
      grouped.set(songId, {
        songId,
        songTitle: session.currentSongTitle ?? '',
        songArtist: session.currentSongArtist ?? '',
        songArtwork: session.currentSongArtwork ?? '',
        songEncryptedId: session.currentSongEncryptedId ?? '',
        listenerCount: 0,
        listeners: [],
      });
    }

    const group = grouped.get(songId);
    group.listenerCount += 1;

    const userId = session.userId?.toString?.() ?? null;
    const user = userId ? userMap.get(userId) : null;

    group.listeners.push({
      userId,
      userName: user?.name ?? 'Guest',
      userEmail: user?.email ?? '',
      deviceId: session.deviceId,
      lastSeenAt: session.lastSeenAt?.toISOString?.() ?? session.lastSeenAt,
    });
  }

  return {
    sampledAt: now.toISOString(),
    songs: [...grouped.values()].sort((a, b) => b.listenerCount - a.listenerCount),
  };
}

function listeningAnalyticsNotes(trackingSince) {
  const notes = [
    'Listening time counts only while a song is actually playing (pauses excluded); each report is capped at the song length.',
    'A play is one start of a song, including skips after 1 second. Pausing and resuming does not add a play.',
    'Peak concurrent users and app time come from presence tracking, not playback reports.',
  ];
  notes.push(
    trackingSince
      ? `Exact per-day listening data starts on ${trackingSince}. Earlier days come from the old lifetime totals: each song's full old listening time and plays appear on the day it was last played, and old guest time appears on the guest's last active day.`
      : 'No live per-day listening data has been recorded yet.'
  );
  return notes;
}

export async function getListeningAnalyticsForDate(dayKey, now = new Date()) {
  const { start: dayStart, end: dayEnd } = getIstDayBounds(dayKey);
  const [usageDay, listeningAggregate, activeGuests, trackingSince] = await Promise.all([
    AppUsageDay.findOne({ dayKey }).lean(),
    ListeningDaily.aggregate([
      { $match: { dayKey } },
      {
        $group: {
          _id: null,
          userListeners: {
            $addToSet: {
              $cond: [{ $eq: ['$listenerType', 'user'] }, '$listenerId', '$$REMOVE'],
            },
          },
          guestListeners: {
            $addToSet: {
              $cond: [{ $eq: ['$listenerType', 'guest'] }, '$listenerId', '$$REMOVE'],
            },
          },
          songs: {
            $addToSet: {
              $cond: [{ $eq: ['$songId', LEGACY_GUEST_SONG_ID] }, '$$REMOVE', '$songId'],
            },
          },
          listeningEntries: { $sum: 1 },
          listenedMs: { $sum: '$listenedMs' },
          plays: { $sum: '$plays' },
        },
      },
    ]),
    Guest.countDocuments({ lastActiveAt: { $gte: dayStart, $lt: dayEnd } }),
    getListeningTrackingSince(),
  ]);

  const listening = listeningAggregate[0];

  return {
    date: dayKey,
    sampledAt: now.toISOString(),
    trackingSince,
    presence: {
      peakLiveCount: usageDay?.peakLiveCount ?? 0,
      totalSessions: usageDay?.totalSessions ?? 0,
      uniqueDevices: usageDay?.uniqueDevices ?? 0,
      totalForegroundMs: usageDay?.totalDurationMs ?? 0,
    },
    listening: {
      uniqueListeners: listening?.userListeners?.length ?? 0,
      uniqueGuestListeners: listening?.guestListeners?.length ?? 0,
      uniqueSongsPlayed: listening?.songs?.length ?? 0,
      listeningEntries: listening?.listeningEntries ?? 0,
      listenedMs: listening?.listenedMs ?? 0,
      plays: listening?.plays ?? 0,
    },
    guests: {
      activeGuests,
    },
    dataNotes: listeningAnalyticsNotes(trackingSince),
  };
}

export function resolveListeningAnalyticsDayKey(dateParam) {
  if (!dateParam) {
    return getIstDayKey();
  }
  return String(dateParam).trim();
}
