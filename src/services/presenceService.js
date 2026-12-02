import PresenceSession from '../models/PresenceSession.js';
import AppUsageDay from '../models/AppUsageDay.js';
import { getIstDayKey } from '../utils/istDayKey.js';

export const LIVE_WINDOW_MS = 2 * 60 * 1000;
export const STALE_WINDOW_MS = 3 * 60 * 1000;

const VALID_PLATFORMS = new Set(['ios', 'android', 'web']);

function normalizeCurrentTrack(currentTrack) {
  if (!currentTrack || typeof currentTrack !== 'object') {
    return {
      currentSongId: null,
      currentSongTitle: '',
      currentSongArtist: '',
      currentSongArtwork: '',
      currentSongEncryptedId: '',
      isPlayingSong: false,
    };
  }

  const songId =
    typeof currentTrack.songId === 'string' ? currentTrack.songId.trim() : '';
  const isPlayingSong = Boolean(currentTrack.isPlaying && songId);

  return {
    currentSongId: isPlayingSong ? songId : null,
    currentSongTitle:
      typeof currentTrack.title === 'string' ? currentTrack.title.trim() : '',
    currentSongArtist:
      typeof currentTrack.artist === 'string' ? currentTrack.artist.trim() : '',
    currentSongArtwork:
      typeof currentTrack.artworkUrl === 'string' ? currentTrack.artworkUrl : '',
    currentSongEncryptedId:
      typeof currentTrack.encryptedId === 'string'
        ? currentTrack.encryptedId.trim()
        : '',
    isPlayingSong,
  };
}

export function normalizePlatform(platform) {
  const value = String(platform ?? 'android').trim().toLowerCase();
  return VALID_PLATFORMS.has(value) ? value : 'android';
}

export function normalizeDeviceId(deviceId) {
  if (!deviceId || typeof deviceId !== 'string') {
    return null;
  }
  const trimmed = deviceId.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export async function ensureUsageDay(dayKey) {
  let day = await AppUsageDay.findOne({ dayKey });
  if (day) return day;

  try {
    day = await AppUsageDay.create({ dayKey });
    return day;
  } catch (error) {
    if (error?.code === 11000) {
      return AppUsageDay.findOne({ dayKey });
    }
    throw error;
  }
}

export async function getLiveCount(now = new Date()) {
  const cutoff = new Date(now.getTime() - LIVE_WINDOW_MS);
  return PresenceSession.countDocuments({
    endedAt: null,
    lastSeenAt: { $gte: cutoff },
  });
}

/**
 * Atomic day-counter update. Never load-modify-save AppUsageDay: concurrent
 * heartbeats would overwrite each other's counts.
 */
async function bumpUsageDay(dayKey, { inc = {}, max = {} } = {}) {
  const update = { $setOnInsert: { dayKey } };
  if (Object.keys(inc).length) update.$inc = inc;
  if (Object.keys(max).length) update.$max = max;
  try {
    await AppUsageDay.updateOne({ dayKey }, update, { upsert: true });
  } catch (error) {
    // Two first writes of the day can race on the unique dayKey; retry once.
    if (error?.code !== 11000) throw error;
    await AppUsageDay.updateOne({ dayKey }, update);
  }
}

/** Add the device to the day's unique set and keep uniqueDevices in sync, atomically. */
async function trackDeviceOnDay(dayKey, deviceId) {
  await bumpUsageDay(dayKey);
  await AppUsageDay.updateOne({ dayKey, deviceIds: { $ne: deviceId } }, [
    {
      $set: {
        deviceIds: { $setUnion: [{ $ifNull: ['$deviceIds', []] }, [deviceId]] },
      },
    },
    { $set: { uniqueDevices: { $size: '$deviceIds' } } },
  ]);
}

export async function heartbeatPresence({
  deviceId,
  platform,
  appVersion,
  userId = null,
  currentTrack = null,
}) {
  const normalizedDeviceId = normalizeDeviceId(deviceId);
  if (!normalizedDeviceId) {
    return null;
  }

  const now = new Date();
  const normalizedPlatform = normalizePlatform(platform);
  const version = String(appVersion ?? '').trim();
  const trackFields = normalizeCurrentTrack(currentTrack);

  let session = await PresenceSession.findOne({
    deviceId: normalizedDeviceId,
    endedAt: null,
  });

  if (!session) {
    const dayKey = getIstDayKey(now);
    session = await PresenceSession.create({
      deviceId: normalizedDeviceId,
      userId: userId || null,
      platform: normalizedPlatform,
      appVersion: version,
      startedAt: now,
      lastSeenAt: now,
      endedAt: null,
      durationMs: 0,
      dayKey,
      ...trackFields,
    });

    await bumpUsageDay(dayKey, { inc: { totalSessions: 1 } });
    await trackDeviceOnDay(dayKey, normalizedDeviceId);
  } else {
    // The device was added to the session's day when the session was created,
    // so an ongoing heartbeat only touches the session itself.
    session.lastSeenAt = now;
    session.platform = normalizedPlatform;
    session.appVersion = version;
    if (userId) {
      session.userId = userId;
    }
    Object.assign(session, trackFields);
    await session.save();
  }

  return session;
}

export async function closePresenceSession(session, endedAt = new Date()) {
  if (!session || session.endedAt) {
    return session;
  }

  const end = endedAt;
  const start = session.startedAt ? new Date(session.startedAt) : end;
  const durationMs = Math.max(0, end.getTime() - start.getTime());

  // Claim the close atomically so two closers (end + stale sweep) never both
  // add this session's duration to the day.
  const claimed = await PresenceSession.findOneAndUpdate(
    { _id: session._id, endedAt: null },
    { $set: { endedAt: end, durationMs } },
    { new: true }
  );
  if (!claimed) {
    return session;
  }

  await bumpUsageDay(claimed.dayKey, { inc: { totalDurationMs: durationMs } });
  return claimed;
}

export async function endPresence(deviceId) {
  const normalizedDeviceId = normalizeDeviceId(deviceId);
  if (!normalizedDeviceId) {
    return null;
  }

  const session = await PresenceSession.findOne({
    deviceId: normalizedDeviceId,
    endedAt: null,
  });

  if (!session) {
    return null;
  }

  return closePresenceSession(session);
}

export async function closeStalePresenceSessions(now = new Date()) {
  const cutoff = new Date(now.getTime() - STALE_WINDOW_MS);
  const staleSessions = await PresenceSession.find({
    endedAt: null,
    lastSeenAt: { $lt: cutoff },
  })
    .select({ _id: 1, startedAt: 1, lastSeenAt: 1, dayKey: 1, endedAt: 1 })
    .lean();

  // The app stopped sending heartbeats, so the session really ended at its
  // last heartbeat, not when this job happened to notice.
  const results = await Promise.all(
    staleSessions.map((session) =>
      closePresenceSession(session, new Date(session.lastSeenAt ?? now))
    )
  );
  const closed = results.filter((session) => session?.endedAt).length;

  return { closed, cutoff: cutoff.toISOString() };
}

export async function sampleLivePeakForToday(now = new Date()) {
  const dayKey = getIstDayKey(now);
  const liveCount = await getLiveCount(now);

  // Only raise the peak (and its time) when this sample beats it.
  await bumpUsageDay(dayKey);
  await AppUsageDay.updateOne(
    { dayKey, peakLiveCount: { $lt: liveCount } },
    { $set: { peakLiveCount: liveCount, peakAt: now } }
  );
  const day = await AppUsageDay.findOne({ dayKey })
    .select({ peakLiveCount: 1, peakAt: 1 })
    .lean();

  return {
    dayKey,
    liveCount,
    peakLiveCount: day?.peakLiveCount ?? liveCount,
    peakAt: day?.peakAt ?? null,
  };
}
