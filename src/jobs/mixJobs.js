import ListeningDaily, { LEGACY_GUEST_SONG_ID } from '../models/ListeningDaily.js';
import Mix from '../models/Mix.js';
import TasteProfile from '../models/TasteProfile.js';
import { NEW_RELEASE_LANGUAGE_SLUGS } from '../scrapers/newReleasesScraper.js';
import { buildDefaultMix, buildListenerMix, defaultMixOwner } from '../services/mixService.js';
import { getIstDayKey } from '../utils/istDayKey.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const ACTIVE_DAYS = 14;
const CONCURRENCY = 3;

/** → listeners who played something, or finished the taste setup, in the last 14 days */
async function activeListeners() {
  const since = new Date(Date.now() - ACTIVE_DAYS * DAY_MS);
  const [played, setUp] = await Promise.all([
    ListeningDaily.aggregate([
      { $match: { dayKey: { $gte: getIstDayKey(since) }, songId: { $ne: LEGACY_GUEST_SONG_ID } } },
      { $group: { _id: { listenerType: '$listenerType', listenerId: '$listenerId' } } },
    ]),
    TasteProfile.find({ 'picks.completedAt': { $gte: since } })
      .select({ listenerType: 1, listenerId: 1 })
      .lean(),
  ]);

  const keys = new Map();
  for (const key of [...played.map((row) => row._id), ...setUp]) {
    keys.set(`${key.listenerType}:${key.listenerId}`, {
      listenerType: key.listenerType,
      listenerId: key.listenerId,
    });
  }
  return [...keys.values()];
}

/** → runs `task` over items, a few at a time, never throws */
async function inBatches(items, task) {
  const stats = { built: 0, skipped: 0, failed: 0 };
  for (let i = 0; i < items.length; i += CONCURRENCY) {
    const results = await Promise.allSettled(items.slice(i, i + CONCURRENCY).map(task));
    for (const result of results) {
      if (result.status === 'rejected') stats.failed += 1;
      else if (result.value) stats.built += 1;
      else stats.skipped += 1;
    }
  }
  return stats;
}

/**
 * Nightly (Render) → builds today's Daily Mix.
 * Language mixes first (they also warm the catalog cache), then every active listener.
 * Mixes already built today are kept, so a re-run only fills the gaps.
 */
export async function runDailyMixJobs() {
  const dayKey = getIstDayKey();
  const exists = (owner) => Mix.exists({ ...owner, dayKey });

  const defaults = await inBatches(NEW_RELEASE_LANGUAGE_SLUGS, async (language) =>
    (await exists(defaultMixOwner(language))) ? false : buildDefaultMix(language, dayKey)
  );

  const listeners = await activeListeners();
  const personal = await inBatches(listeners, async (key) =>
    (await exists(key)) ? false : buildListenerMix(key, dayKey)
  );

  return { dayKey, defaults, listeners: listeners.length, personal };
}
