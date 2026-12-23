import ListeningDaily, { LEGACY_GUEST_SONG_ID } from '../models/ListeningDaily.js';
import Mix from '../models/Mix.js';
import { MIN_LISTEN_MS } from '../services/recommendationCandidates.js';
import { buildListenerMixes } from '../services/mixService.js';
import { getIstDayKey } from '../utils/istDayKey.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const ACTIVE_DAYS = 14;
const CONCURRENCY = 3;

/** → listeners with a 30s+ play in the last 14 days (the ones whose mixes are unlocked) */
async function activeListeners() {
  const since = getIstDayKey(new Date(Date.now() - (ACTIVE_DAYS - 1) * DAY_MS));
  const rows = await ListeningDaily.aggregate([
    {
      $match: {
        dayKey: { $gte: since },
        songId: { $ne: LEGACY_GUEST_SONG_ID },
        listenedMs: { $gte: MIN_LISTEN_MS },
      },
    },
    { $group: { _id: { listenerType: '$listenerType', listenerId: '$listenerId' } } },
  ]);
  return rows.map((row) => ({ listenerType: row._id.listenerType, listenerId: row._id.listenerId }));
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
 * Nightly (Render) → fresh Daily Mixes for everyone who listened lately.
 * Mixes already built today are kept, so a re-run only fills the gaps.
 */
export async function runDailyMixJobs() {
  const dayKey = getIstDayKey();
  const listeners = await activeListeners();
  const mixes = await inBatches(listeners, async (key) =>
    (await Mix.exists({ ...key, dayKey })) ? false : buildListenerMixes(key)
  );
  return { dayKey, listeners: listeners.length, mixes };
}
