import Guest from '../models/Guest.js';
import ListeningDaily from '../models/ListeningDaily.js';
import Mix from '../models/Mix.js';
import TasteProfile from '../models/TasteProfile.js';
import { NEW_RELEASE_LANGUAGE_SLUGS } from '../scrapers/newReleasesScraper.js';
import { recentListens } from './recommendationCandidates.js';
import {
  activeGuestMix,
  createScoreUpdate,
  ensureTasteProfile,
  getTasteProfile,
  homeLanguages,
  listenerKeyFrom,
  MAX_SKIPS,
  RECENT_LANGUAGE_PLAYS,
  recentLanguageRows,
  SCORE_FIELDS,
  topEntries,
  writeScores,
} from './tasteService.js';

/**
 * Guest → account at login / signup, so nothing learned as a guest feels lost.
 *
 * → a new account takes over everything
 * → an account with its own taste stays in the lead, the guest gets about 30%:
 *   scores (here), plus `guestMix`, which mixes the guest's plays, artists and
 *   languages into Home (see activeGuestMix in tasteService)
 *
 * Listening rows stay with the guest: moving them would change the dashboards.
 */

const GUEST_SHARE = 0.3;
// → guest : account = 30 : 70
const GUEST_TO_ACCOUNT = GUEST_SHARE / (1 - GUEST_SHARE);
// → two songs heard as a guest must not become 30% of a big account
const MAX_GUEST_BOOST = 3;

const MAX_GUEST_PLAYS = 30;
const MAX_GUEST_ARTISTS = 4;
const MAX_GUEST_LANGUAGES = 3;

/** → first row of each id, order kept */
function uniqueBy(rows, idOf) {
  const seen = new Set();
  return rows.filter((row) => !seen.has(idOf(row)) && seen.add(idOf(row)));
}

const positiveTotal = (entries) =>
  Object.values(entries ?? {}).reduce((sum, row) => sum + Math.max(0, row?.score ?? 0), 0);

/** → what the guest really listened to since the last login on this device, newest first */
async function guestPlaysSince(guestKey, since) {
  const rows = await ListeningDaily.find({
    ...recentListens(guestKey),
    ...(since ? { lastPlayedAt: { $gt: since } } : {}),
  })
    .sort({ lastPlayedAt: -1 })
    .limit(MAX_GUEST_PLAYS)
    .select({ songId: 1, title: 1, artist: 1, artworkUrl: 1, durationSec: 1, listenedMs: 1, lastPlayedAt: 1 })
    .lean();
  return uniqueBy(rows, (row) => row.songId).map(({ _id, ...play }) => play);
}

/** → guest scores, lifted so each field reaches about 30% of the merged total */
function guestScoreUpdate(guest, account) {
  const scores = createScoreUpdate();
  for (const field of SCORE_FIELDS) {
    const guestTotal = positiveTotal(guest[field]);
    const wanted = positiveTotal(account?.[field]) * GUEST_TO_ACCOUNT;
    const boost = guestTotal ? Math.min(MAX_GUEST_BOOST, Math.max(1, wanted / guestTotal)) : 1;
    for (const [id, row] of Object.entries(guest[field] ?? {})) {
      const score = row?.score ?? 0;
      scores.add(field, id, row?.name, score > 0 ? score * boost : score);
    }
  }
  return scores.build();
}

/** → the guest's latest listens by language: all for a new account, about 30% otherwise */
function guestRecentLanguages(guest, account) {
  const rows = guest.recentLanguages ?? [];
  if (homeLanguages(account).isDefault) return rows;
  const count = Math.floor(recentLanguageRows(account).length * GUEST_TO_ACCOUNT);
  return count ? rows.slice(-count) : [];
}

/** → the part of the guest that Home blends in; an earlier guest's leftovers come after it */
function buildGuestMix(guest, plays, account) {
  const before = activeGuestMix(account);
  const home = homeLanguages(guest);
  const ownArtists = new Set((account?.picks?.artists ?? []).map((artist) => String(artist.id)));
  const artists = [...(guest?.picks?.artists ?? []), ...topEntries(guest, 'artists', MAX_GUEST_ARTISTS * 2)]
    .map(({ id, name }) => ({ id: String(id), name: name ?? '' }))
    .filter((artist) => !ownArtists.has(artist.id));

  return {
    at: new Date(),
    languages: [...new Set([...(home.isDefault ? [] : home.languages), ...before.languages])]
      .filter((language) => NEW_RELEASE_LANGUAGE_SLUGS.includes(language))
      .slice(0, MAX_GUEST_LANGUAGES),
    artists: uniqueBy([...artists, ...before.artists], (artist) => artist.id).slice(0, MAX_GUEST_ARTISTS),
    plays: uniqueBy([...plays, ...before.plays], (play) => play.songId).slice(0, MAX_GUEST_PLAYS),
  };
}

async function moveIntoAccount(guest, plays, userKey) {
  const account = await getTasteProfile(userKey);

  // → picks first: they can be repeated safely, the scores (one write) can't
  if (guest?.picks?.completedAt) {
    await ensureTasteProfile(userKey);
    await TasteProfile.updateOne({ ...userKey, 'picks.completedAt': null }, { $set: { picks: guest.picks } });
  }

  const $push = {};
  if (guest?.recentSkips?.length) {
    $push.recentSkips = { $each: guest.recentSkips, $slice: -MAX_SKIPS };
  }
  const languages = guest ? guestRecentLanguages(guest, account) : [];
  if (languages.length) {
    $push.recentLanguages = { $each: languages, $sort: { at: 1 }, $slice: -RECENT_LANGUAGE_PLAYS };
  }

  await writeScores(userKey, guest ? guestScoreUpdate(guest, account) : {}, {
    $set: { guestMix: buildGuestMix(guest, plays, account) },
    ...(Object.keys($push).length ? { $push } : {}),
  });
}

/** → called on every login and signup; a device with nothing new changes nothing */
export async function mergeGuestIntoUser(deviceId, userId) {
  const guestKey = listenerKeyFrom({ deviceId });
  const userKey = listenerKeyFrom({ userId });
  if (!guestKey || !userKey) return;

  await getTasteProfile(guestKey); // → applies pending decay
  // → both are taken in one step each: of two logins at once only one gets them
  const [device, guest] = await Promise.all([
    Guest.findOneAndUpdate({ deviceId: guestKey.listenerId }, { $set: { tasteMergedAt: new Date() } })
      .select({ tasteMergedAt: 1 })
      .lean(),
    TasteProfile.findOneAndDelete(guestKey).lean(),
  ]);
  const lastMergeAt = device?.tasteMergedAt ?? null;

  try {
    const plays = await guestPlaysSince(guestKey, lastMergeAt);
    if (!guest && !plays.length) return;
    await moveIntoAccount(guest, plays, userKey);
  } catch (error) {
    // → no scores moved: put the guest back for the next login
    if (guest) await TasteProfile.collection.insertOne(guest).catch(() => {});
    await Guest.updateOne({ deviceId: guestKey.listenerId }, { $set: { tasteMergedAt: lastMergeAt } }).catch(() => {});
    throw error;
  }

  // → the saved mixes don't know the guest yet: rebuilt on the next read, kept if that fails
  await Mix.updateOne(userKey, { $set: { dayKey: '' } });
}
