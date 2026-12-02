import Guest from '../models/Guest.js';
import ListeningDaily, { LEGACY_GUEST_SONG_ID } from '../models/ListeningDaily.js';
import User from '../models/User.js';
import { IST_TIME_ZONE, getIstDayBounds } from '../utils/istDayKey.js';
import { resolveReportRange } from '../utils/reportRange.js';

export async function getAdminDashboard(rangeInput) {
  const { range, from, to, start, end, bucket, keys } = resolveReportRange(rangeInput);
  const createdMatch = { createdAt: { $gte: start, $lt: end } };
  // Listening figures come from per-day rows, so a range only counts time
  // actually listened inside it (not lifetime totals of recently played songs).
  const dailyMatch = { dayKey: { $gte: from, $lte: to } };

  const [
    newUsers,
    newGuests,
    conversions,
    listeningByBucket,
    usersByBucket,
    guestsByBucket,
    conversionsByBucket,
    recentPlayRows,
    recentUserRows,
  ] = await Promise.all([
    User.countDocuments(createdMatch),
    Guest.countDocuments(createdMatch),
    Guest.countDocuments({ convertedAt: { $gte: start, $lt: end } }),
    listeningTotalsByBucket(dailyMatch, bucket),
    countsByBucket(User, createdMatch, 'createdAt', bucket),
    countsByBucket(Guest, createdMatch, 'createdAt', bucket),
    countsByBucket(Guest, { convertedAt: { $gte: start, $lt: end } }, 'convertedAt', bucket),
    ListeningDaily.find({ listenerType: 'user' })
      .sort({ lastPlayedAt: -1 })
      .limit(5)
      .populate('userId', 'name')
      .lean(),
    User.find().sort({ createdAt: -1 }).limit(5).select('name email createdAt').lean(),
  ]);

  const { totals: playedTotals, byBucket: playedByBucket } = listeningByBucket;

  return {
    range,
    from,
    to,
    totals: {
      newUsers,
      newGuests,
      conversions,
      usersPlayed: playedTotals.usersPlayed,
      songsPlayed: playedTotals.songsPlayed,
      listenedMs: playedTotals.listenedMs,
    },
    series: keys.map((key) => {
      const played = playedByBucket.get(key);
      return {
        key,
        label: bucket === 'month' ? monthLabel(key) : dayLabel(key),
        newUsers: usersByBucket.get(key) ?? 0,
        newGuests: guestsByBucket.get(key) ?? 0,
        conversions: conversionsByBucket.get(key) ?? 0,
        usersPlayed: played?.usersPlayed ?? 0,
        songsPlayed: played?.songsPlayed ?? 0,
        listenedMs: played?.listenedMs ?? 0,
      };
    }),
    recentPlays: recentPlayRows.map((row) => {
      const user = playedUser(row.userId);
      return {
        songId: row.songId,
        title: row.title,
        artist: row.artist,
        artworkUrl: row.artworkUrl ?? '',
        userId: user.id,
        userName: user.name,
        playedAt: row.lastPlayedAt ? new Date(row.lastPlayedAt).toISOString() : null,
      };
    }),
    recentUsers: recentUserRows.map((row) => ({
      id: row._id.toString(),
      name: row.name,
      email: row.email,
      createdAt: row.createdAt ? new Date(row.createdAt).toISOString() : null,
    })),
  };
}

function dayLabel(dayKey) {
  const { start } = getIstDayBounds(dayKey);
  return new Intl.DateTimeFormat('en-IN', {
    day: 'numeric',
    month: 'short',
    timeZone: IST_TIME_ZONE,
  }).format(start);
}

function monthLabel(monthKey) {
  const [year, month] = monthKey.split('-').map(Number);
  return new Intl.DateTimeFormat('en-IN', {
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(new Date(Date.UTC(year, month - 1, 1)));
}

function bucketExpression(dateField, bucket) {
  return {
    $dateToString: {
      format: bucket === 'month' ? '%Y-%m' : '%Y-%m-%d',
      date: `$${dateField}`,
      timezone: IST_TIME_ZONE,
    },
  };
}

async function countsByBucket(Model, match, dateField, bucket) {
  const rows = await Model.aggregate([
    { $match: match },
    { $group: { _id: bucketExpression(dateField, bucket), count: { $sum: 1 } } },
  ]);
  return new Map(rows.map((row) => [row._id, row.count]));
}

/**
 * Range totals and per-bucket figures from ListeningDaily in one query.
 * usersPlayed counts registered users only (as before); songsPlayed and
 * listenedMs include guests.
 */
async function listeningTotalsByBucket(match, bucket) {
  const userIdIfUser = {
    $cond: [{ $eq: ['$listenerType', 'user'] }, '$listenerId', '$$REMOVE'],
  };
  const groupFields = {
    users: { $addToSet: userIdIfUser },
    songs: {
      $addToSet: {
        $cond: [{ $eq: ['$songId', LEGACY_GUEST_SONG_ID] }, '$$REMOVE', '$songId'],
      },
    },
    listenedMs: { $sum: '$listenedMs' },
  };
  const project = {
    usersPlayed: { $size: '$users' },
    songsPlayed: { $size: '$songs' },
    listenedMs: 1,
  };
  const bucketKey = bucket === 'month' ? { $substrBytes: ['$dayKey', 0, 7] } : '$dayKey';

  const [facet] = await ListeningDaily.aggregate([
    { $match: match },
    {
      $facet: {
        totals: [{ $group: { _id: null, ...groupFields } }, { $project: project }],
        byBucket: [{ $group: { _id: bucketKey, ...groupFields } }, { $project: project }],
      },
    },
  ]);

  const totalsRow = facet?.totals?.[0];
  return {
    totals: {
      usersPlayed: totalsRow?.usersPlayed ?? 0,
      songsPlayed: totalsRow?.songsPlayed ?? 0,
      listenedMs: totalsRow?.listenedMs ?? 0,
    },
    byBucket: new Map(
      (facet?.byBucket ?? []).map((row) => [
        row._id,
        {
          usersPlayed: row.usersPlayed,
          songsPlayed: row.songsPlayed,
          listenedMs: row.listenedMs ?? 0,
        },
      ])
    ),
  };
}

function playedUser(value) {
  if (!value) return { id: null, name: 'Unknown user' };
  if (typeof value === 'object') {
    const id = value._id?.toString?.() ?? null;
    return { id, name: value.name || 'Unknown user' };
  }
  return { id: String(value), name: 'Unknown user' };
}

