import mongoose from 'mongoose';
import RecapEngagement from '../models/RecapEngagement.js';
import User from '../models/User.js';
import { AppError } from '../utils/AppError.js';

const MAX_SLIDES = 20;

const COUNTER_FIELDS = [
  'popupShown',
  'playClicks',
  'laterClicks',
  'headerOpens',
  'recapLoads',
  'replays',
];

function isSlideNumber(value) {
  return Number.isInteger(value) && value >= 1 && value <= MAX_SLIDES;
}

/**
 * Turns one event into a single atomic update for the user's yearly record.
 * Throws a 400 for unknown types or malformed progress.
 */
export function buildEventUpdate(event, now = new Date()) {
  switch (event?.type) {
    case 'popup_shown':
      return { $inc: { popupShown: 1 }, $min: { firstSeenAt: now } };
    case 'play_clicked':
      return { $inc: { playClicks: 1 } };
    case 'later_clicked':
      return { $inc: { laterClicks: 1 } };
    case 'header_opened':
      return { $inc: { headerOpens: 1 } };
    case 'recap_loaded':
      return {
        $inc: { recapLoads: 1 },
        $min: { firstOpenedAt: now },
        $set: { lastOpenedAt: now },
      };
    case 'replay_clicked':
      return { $inc: { replays: 1 } };
    case 'progress': {
      const { slide, total } = event;
      if (!isSlideNumber(slide) || !isSlideNumber(total) || slide > total) {
        throw new AppError('progress needs slide and total from 1 to 20', 400);
      }
      const update = { $max: { maxSlide: slide }, $set: { totalSlides: total } };
      // Only ever set to true, so a shorter later visit can't undo "finished".
      if (slide >= total) update.$set.completed = true;
      return update;
    }
    default:
      throw new AppError('Unknown recap event', 400);
  }
}

/** One indexed upsert per event; creates the user's yearly record on first use. */
export function recordRecapEvent(userId, year, event) {
  return RecapEngagement.updateOne({ userId, year }, buildEventUpdate(event), {
    upsert: true,
  });
}

/** Aggregation for one year: totals, funnel (users per step) and drop-off. */
export function buildEngagementPipeline(year) {
  const sums = Object.fromEntries(COUNTER_FIELDS.map((f) => [f, { $sum: `$${f}` }]));
  const usersWhere = (field) => ({ $sum: { $cond: [{ $gt: [`$${field}`, 0] }, 1, 0] } });

  return [
    { $match: { year } },
    {
      $facet: {
        totals: [
          {
            $group: {
              _id: null,
              users: { $sum: 1 },
              ...sums,
              avgMaxSlide: { $avg: { $cond: [{ $gt: ['$maxSlide', 0] }, '$maxSlide', null] } },
            },
          },
        ],
        funnel: [
          {
            $group: {
              _id: null,
              shown: usersWhere('popupShown'),
              clickedPlay: usersWhere('playClicks'),
              clickedLater: usersWhere('laterClicks'),
              openedFromHeader: usersWhere('headerOpens'),
              viewed: usersWhere('recapLoads'),
              completed: { $sum: { $cond: ['$completed', 1, 0] } },
            },
          },
        ],
        dropOff: [
          { $match: { maxSlide: { $gt: 0 } } },
          { $group: { _id: '$maxSlide', users: { $sum: 1 } } },
          { $sort: { _id: 1 } },
        ],
      },
    },
  ];
}

const EMPTY_TOTALS = {
  users: 0,
  ...Object.fromEntries(COUNTER_FIELDS.map((f) => [f, 0])),
  avgMaxSlide: null,
};
const EMPTY_FUNNEL = {
  shown: 0,
  clickedPlay: 0,
  clickedLater: 0,
  openedFromHeader: 0,
  viewed: 0,
  completed: 0,
};

/** Shapes the raw $facet result for the admin page. */
export function shapeEngagementSummary(year, years, facetResult) {
  const facet = facetResult?.[0] ?? {};
  const { _id: _t, ...totals } = facet.totals?.[0] ?? EMPTY_TOTALS;
  const { _id: _f, ...funnel } = facet.funnel?.[0] ?? EMPTY_FUNNEL;
  return {
    year,
    years,
    totals: {
      ...totals,
      avgMaxSlide: totals.avgMaxSlide == null ? null : Math.round(totals.avgMaxSlide * 10) / 10,
    },
    funnel,
    dropOff: (facet.dropOff ?? []).map((d) => ({ slide: d._id, users: d.users })),
  };
}

export async function getEngagementSummary(year) {
  const [years, facetResult] = await Promise.all([
    RecapEngagement.distinct('year'),
    year ? RecapEngagement.aggregate(buildEngagementPipeline(year)) : [],
  ]);
  return shapeEngagementSummary(year, years.sort((a, b) => b - a), facetResult);
}

// ---------- per-user list and detail (admin) ----------

export const ENGAGEMENT_USER_SORTS = ['lastActivity', 'name', 'maxSlide', 'laterClicks', 'firstSeenAt'];
export const ENGAGEMENT_USER_STATUSES = ['finished', 'viewed', 'later', 'notOpened'];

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

function userLookupStage() {
  return {
    $lookup: {
      from: User.collection.name,
      localField: 'userId',
      foreignField: '_id',
      as: 'user',
      pipeline: [{ $project: { _id: 0, name: 1, email: 1, avatar: 1 } }],
    },
  };
}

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
    sort === 'name'
      ? [userLookupStage(), { $unwind: { path: '$user', preserveNullAndEmptyArrays: true } }, sortStage, ...page]
      : [sortStage, ...page, userLookupStage(), { $unwind: { path: '$user', preserveNullAndEmptyArrays: true } }];

  return [{ $match: match }, { $facet: { count: [{ $count: 'n' }], rows } }];
}

/** One status per row, from strongest to weakest signal. */
export function deriveEngagementStatus(doc) {
  if (doc.completed) return 'finished';
  if (doc.recapLoads > 0) return 'viewed';
  if (doc.laterClicks > 0) return 'later';
  if (doc.popupShown > 0) return 'seen';
  if (doc.headerOpens > 0) return 'header';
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

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const SEARCH_USER_LIMIT = 500;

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

export async function getEngagementUser(year, userId) {
  const [doc] = await RecapEngagement.aggregate([
    { $match: { year, userId: new mongoose.Types.ObjectId(userId) } },
    { $limit: 1 },
    userLookupStage(),
    { $unwind: { path: '$user', preserveNullAndEmptyArrays: true } },
  ]);
  return doc ? shapeUserRow(doc) : null;
}
