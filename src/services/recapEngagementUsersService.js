import mongoose from 'mongoose';
import RecapEngagement from '../models/RecapEngagement.js';
import User from '../models/User.js';
import { AppError } from '../utils/AppError.js';
import { escapeRegex } from '../utils/escapeRegex.js';

export const ENGAGEMENT_USER_SORTS = ['lastActivity', 'name', 'maxSlide', 'laterClicks', 'firstSeenAt'];
export const ENGAGEMENT_USER_STATUSES = ['finished', 'viewed', 'later', 'notOpened'];

const SEARCH_USER_LIMIT = 500;
const USER_FIELDS = { _id: 0, name: 1, email: 1, avatar: 1 };

const SORT_FIELDS = {
  lastActivity: 'updatedAt',
  name: 'user.name',
  maxSlide: 'maxSlide',
  laterClicks: 'laterClicks',
  firstSeenAt: 'firstSeenAt',
};

const STATUS_MATCH = {
  finished: { completed: true },
  viewed: { recapLoads: { $gt: 0 }, completed: { $ne: true } },
  later: { laterClicks: { $gt: 0 }, recapLoads: 0 },
  notOpened: { recapLoads: 0 },
};

const USER_LOOKUP = [
  {
    $lookup: {
      from: User.collection.name,
      localField: 'userId',
      foreignField: '_id',
      as: 'user',
      pipeline: [{ $project: USER_FIELDS }],
    },
  },
  { $unwind: { path: '$user', preserveNullAndEmptyArrays: true } },
];

/**
 * Rows for one year, paged. The user lookup runs after paging (only one page
 * of users is joined) except for the name sort, which needs names first.
 */
export function buildUsersPipeline({ year, userIds, status, sort, dir, limit, offset }) {
  const match = { year, ...(status ? STATUS_MATCH[status] : {}) };
  if (userIds) match.userId = { $in: userIds };

  const sortStage = { $sort: { [SORT_FIELDS[sort]]: dir === 'asc' ? 1 : -1, _id: 1 } };
  const page = [{ $skip: offset }, { $limit: limit }];
  const rows =
    sort === 'name' ? [...USER_LOOKUP, sortStage, ...page] : [sortStage, ...page, ...USER_LOOKUP];

  return [{ $match: match }, { $facet: { count: [{ $count: 'n' }], rows } }];
}

/** One status per row, from strongest to weakest signal. */
export function deriveEngagementStatus(doc) {
  if (doc.completed) return 'finished';
  if (doc.recapLoads > 0) return 'viewed';
  if (doc.laterClicks > 0) return 'later';
  if (doc.headerOpens > 0 && !(doc.popupShown > 0)) return 'header';
  return 'seen';
}

function toIso(value) {
  return value ? new Date(value).toISOString() : null;
}

function shapeUserRow(doc) {
  return {
    userId: String(doc.userId),
    name: doc.user?.name ?? 'Deleted user',
    email: doc.user?.email ?? null,
    avatar: doc.user?.avatar ?? null,
    status: deriveEngagementStatus(doc),
    popupShown: doc.popupShown ?? 0,
    playClicks: doc.playClicks ?? 0,
    laterClicks: doc.laterClicks ?? 0,
    headerOpens: doc.headerOpens ?? 0,
    recapLoads: doc.recapLoads ?? 0,
    replays: doc.replays ?? 0,
    maxSlide: doc.maxSlide ?? 0,
    totalSlides: doc.totalSlides ?? 0,
    completed: Boolean(doc.completed),
    firstSeenAt: toIso(doc.firstSeenAt),
    firstOpenedAt: toIso(doc.firstOpenedAt),
    lastOpenedAt: toIso(doc.lastOpenedAt),
    updatedAt: toIso(doc.updatedAt),
  };
}

/** Users with recap activity in a year, filtered, sorted and paged. */
export async function listEngagementUsers({ year, q, status, sort, dir, limit, offset }) {
  let userIds;
  if (q) {
    const regex = new RegExp(escapeRegex(q), 'i');
    const users = await User.find({ $or: [{ name: regex }, { email: regex }] })
      .select('_id')
      .limit(SEARCH_USER_LIMIT)
      .lean();
    userIds = users.map((u) => u._id);
    if (!userIds.length) return { rows: [], count: 0 };
  }

  const [result] = await RecapEngagement.aggregate(
    buildUsersPipeline({ year, userIds, status, sort, dir, limit, offset })
  );
  return {
    rows: (result?.rows ?? []).map(shapeUserRow),
    count: result?.count?.[0]?.n ?? 0,
  };
}

/** One user's engagement for a year, or null when they have none. */
export async function getEngagementUser(year, userId) {
  if (!mongoose.Types.ObjectId.isValid(userId)) throw new AppError('Invalid user id', 400);

  const doc = await RecapEngagement.findOne({ year, userId }).lean();
  if (!doc) return null;
  const user = await User.findById(userId).select(USER_FIELDS).lean();
  return shapeUserRow({ ...doc, user });
}
