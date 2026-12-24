import RecentContext, { RECENT_KINDS } from '../models/RecentContext.js';
import { AppError } from '../utils/AppError.js';

/** Jump back in shows 6 at most: a 7th play pushes the oldest out. */
export const MAX_RECENT_CONTEXTS = 6;
// → room for an older app that still holds a few more
const MAX_INPUT = 20;
const MAX_IMAGES = 4;
const MAX_ATTEMPTS = 4;
const KINDS = new Set(RECENT_KINDS);

const text = (value, max) => (typeof value === 'string' ? value.trim().slice(0, max) : '');
const imageUrl = (value) => (/^https?:\/\//i.test(text(value, 500)) ? text(value, 500) : '');

function parseSong(input) {
  const songId = text(input?.songId, 64);
  if (!songId) return null;
  const durationSec = Number(input.durationSec);
  return {
    songId,
    encryptedId: text(input.encryptedId, 200),
    title: text(input.title, 200),
    artist: text(input.artist, 300),
    artworkUrl: imageUrl(input.artworkUrl),
    albumId: text(input.albumId, 64),
    albumName: text(input.albumName, 200),
    durationSec: Number.isFinite(durationSec) && durationSec > 0 ? durationSec : 0,
    language: text(input.language, 30),
  };
}

/** → one clean tile, or null when it could not be opened anyway */
function parseItem(input, now) {
  const key = text(input?.key, 120);
  const id = text(input?.id, 100);
  const name = text(input?.name, 200);
  const playedAtMs = Number(input?.playedAtMs);
  if (!key || !id || !KINDS.has(input.kind)) return null;
  if (!Number.isFinite(playedAtMs) || playedAtMs <= 0) return null;

  const song = input.kind === 'song' ? parseSong(input.song) : null;
  if (input.kind === 'song' && !song) return null;

  return {
    key,
    kind: input.kind,
    id,
    name,
    subtitle: text(input.subtitle, 300),
    images: (Array.isArray(input.images) ? input.images : []).map(imageUrl).filter(Boolean).slice(0, MAX_IMAGES),
    ...(song ? { song } : {}),
    // → a phone clock running ahead must not pin its tiles to the top
    playedAt: new Date(Math.min(playedAtMs, now)),
  };
}

export function parseSyncBody(body = {}, now = Date.now()) {
  const { items = [], removed = [] } = body ?? {};
  if (!Array.isArray(items) || !Array.isArray(removed)) {
    throw new AppError('items and removed must be lists', 400);
  }
  return {
    items: items.slice(0, MAX_INPUT).map((item) => parseItem(item, now)).filter(Boolean),
    removed: removed.slice(0, MAX_INPUT).map((key) => text(key, 120)).filter(Boolean),
  };
}

/** → saved tiles minus the removed ones, plus the new ones: newest first, one per key, 6 at most */
export function mergeRecents(saved, { items, removed }) {
  const gone = new Set(removed);
  const byKey = new Map(saved.filter((item) => !gone.has(item.key)).map((item) => [item.key, item]));
  for (const item of items) {
    const current = byKey.get(item.key);
    if (!current || new Date(item.playedAt) >= new Date(current.playedAt)) byKey.set(item.key, item);
  }
  return [...byKey.values()]
    .sort((a, b) => new Date(b.playedAt) - new Date(a.playedAt))
    .slice(0, MAX_RECENT_CONTEXTS);
}

const toTile = ({ playedAt, ...item }) => ({ ...item, playedAtMs: new Date(playedAt).getTime() });

/**
 * Applies what changed on one phone and returns the account's list.
 * Nothing changed → a plain read.
 */
export async function syncRecents(userId, changes) {
  const hasChanges = changes.items.length > 0 || changes.removed.length > 0;

  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    const doc = await RecentContext.findOne({ userId }).lean();
    if (!hasChanges) return (doc?.items ?? []).map(toTile);

    const items = mergeRecents(doc?.items ?? [], changes);
    if (doc) {
      const result = await RecentContext.updateOne(
        { userId, revision: doc.revision },
        { $set: { items }, $inc: { revision: 1 } }
      );
      if (result.matchedCount === 1) return items.map(toTile);
    } else {
      try {
        await RecentContext.create({ userId, items, revision: 1 });
        return items.map(toTile);
      } catch (error) {
        // → another phone created it first: merge into that one
        if (error?.code !== 11000) throw error;
      }
    }
  }
  throw new AppError('Could not save, try again', 409);
}
