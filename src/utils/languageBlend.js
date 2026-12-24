/**
 * Blending lists that are already ordered by language preference.
 * First language leads (~60%), the others share the rest.
 */

export const DEFAULT_LANGUAGE = 'hindi';
export const LEAD_LANGUAGE_SHARE = 0.6;

/** → [0.6, 0.2, 0.2] for 3 lists · [1] for one */
export function languageWeights(count, leadShare = LEAD_LANGUAGE_SHARE) {
  if (count <= 1) return [1];
  return [leadShare, ...Array(count - 1).fill((1 - leadShare) / (count - 1))];
}

/** → ['hindi','punjabi','english'] → hindi 0.6 / punjabi 0.2 / english 0.2 · ['hindi'] → hindi 1 */
export function languageShares(languages) {
  if (!languages.length) return new Map();
  const weights = languageWeights(languages.length);
  return new Map(languages.map((language, i) => [language, weights[i]]));
}

/**
 * Weighted round-robin over lists (smooth, so languages alternate instead of clumping).
 * 2 lists at 0.6 → A B A B A · A B A B A ...
 * A list that runs dry drops out and the others fill its slots. Duplicates are skipped.
 */
export function blendLists(lists, { leadShare = LEAD_LANGUAGE_SHARE, keyOf = (item) => item?.id } = {}) {
  const queues = lists.map((list) => [...(list ?? [])]);
  const weights = languageWeights(queues.length, leadShare);
  const credit = queues.map(() => 0);
  const seen = new Set();
  const out = [];

  for (;;) {
    const active = queues.map((queue, i) => (queue.length ? i : -1)).filter((i) => i >= 0);
    if (!active.length) break;

    const total = active.reduce((sum, i) => sum + weights[i], 0);
    let pick = active[0];
    for (const i of active) {
      credit[i] += weights[i];
      if (credit[i] > credit[pick]) pick = i;
    }
    credit[pick] -= total;

    const item = queues[pick].shift();
    const key = keyOf(item);
    if (key == null || seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}
