import RecapEngagement from '../models/RecapEngagement.js';

const COUNTER_FIELDS = [
  'popupShown',
  'playClicks',
  'laterClicks',
  'headerOpens',
  'recapLoads',
  'replays',
];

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

/** Year-level engagement plus the list of years that have data. */
export async function getEngagementSummary(year) {
  const [years, facetResult] = await Promise.all([
    RecapEngagement.distinct('year'),
    year ? RecapEngagement.aggregate(buildEngagementPipeline(year)) : [],
  ]);
  return shapeEngagementSummary(year, years.sort((a, b) => b - a), facetResult);
}
