import RecapEngagement from '../models/RecapEngagement.js';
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
