import ActiveSession from '../models/ActiveSession.js';

/** Heartbeats only confirm what is already saved, so saving them now and then is enough. */
const HEARTBEAT_SAVE_MS = 5_000;
/** How old a host's own timestamp may be before we stop believing it. */
const MAX_HOST_DELAY_MS = 10_000;

/**
 * What every open room is playing right now. Listeners are told from here at
 * once; the database copy is for Nearby, joining and server restarts.
 *
 * sessionId → { playback, musicUntil, savedAt, saving }
 */
const rooms = new Map();

const text = (value) => (typeof value === 'string' ? value : '');
const millis = (value) => Math.max(0, Number(value) || 0);

/** The song part of a message from the host. */
export function readTrack(payload) {
  const trackId = text(payload.trackId);
  if (!trackId) return emptyTrack();
  return {
    trackId,
    trackTitle: text(payload.trackTitle),
    trackArtist: text(payload.trackArtist),
    trackArtwork: text(payload.trackArtwork),
    trackUri: text(payload.trackUri),
    trackDuration: millis(payload.trackDuration),
  };
}

function emptyTrack() {
  return {
    trackId: '',
    trackTitle: '',
    trackArtist: '',
    trackArtwork: '',
    trackUri: '',
    trackDuration: 0,
  };
}

/**
 * How far the host is in the song, and when that was true. New apps send `at`
 * in server time, which takes the network delay out of the sync.
 */
export function readProgress(payload) {
  const now = Date.now();
  const at = Number(payload.at);
  const isUsable = at > now - MAX_HOST_DELAY_MS;
  return {
    positionMs: millis(payload.positionMs),
    positionAt: isUsable ? Math.min(at, now) : now,
    ...(payload.repeatMode ? { repeatMode: text(payload.repeatMode) } : {}),
  };
}

/**
 * Until when this room has music, as far as we know. A song that reached its
 * end without any news from the host counts as silence, unless it repeats.
 */
function musicEndsAt({ playing, trackDuration, positionMs, positionAt, repeatMode }) {
  if (!playing) return 0;
  if (!trackDuration || repeatMode === 'one') return Infinity;
  return positionAt + Math.max(0, trackDuration - positionMs);
}

/** Starts following a room, or takes over what the API saved if that is newer. */
export function openRoom(session) {
  const id = String(session._id);
  const positionAt = (session.positionAt ?? session.updatedAt)?.getTime() ?? Date.now();
  const known = rooms.get(id);
  if (known && known.playback.positionAt >= positionAt) return;

  const playback = {
    ...readTrack(session),
    playing: Boolean(session.playing),
    positionMs: session.positionMs ?? 0,
    positionAt,
    repeatMode: session.repeatMode ?? 'off',
  };
  rooms.set(id, {
    playback,
    musicUntil: Math.max(known?.musicUntil ?? Date.now(), musicEndsAt(playback)),
    savedAt: known?.savedAt ?? 0,
    saving: known?.saving ?? Promise.resolve(),
  });
}

export function openRoomIds() {
  return [...rooms.keys()];
}

export function forgetRoom(sessionId) {
  rooms.delete(String(sessionId));
}

export function getPlayback(sessionId) {
  return rooms.get(String(sessionId))?.playback ?? null;
}

export function updatePlayback(sessionId, change) {
  const room = rooms.get(String(sessionId));
  if (!room) return null;
  const silentSince = Math.min(room.musicUntil, Date.now());
  room.playback = { ...room.playback, ...change };
  room.musicUntil = Math.max(silentSince, musicEndsAt(room.playback));
  return room.playback;
}

/** How long nothing has been playing in this room. */
export function silentForMs(sessionId) {
  const room = rooms.get(String(sessionId));
  return room ? Math.max(0, Date.now() - room.musicUntil) : 0;
}

/** A host who comes back gets the full time again to start a song. */
export function restartSilence(sessionId) {
  const room = rooms.get(String(sessionId));
  if (room) room.musicUntil = Math.max(room.musicUntil, Date.now());
}

/** The room as the app needs it to start playing: with the position of this moment. */
export function roomSnapshot(session) {
  const playback = getPlayback(session._id);
  const now = Date.now();
  let { positionMs } = playback;
  if (playback.playing) positionMs += now - playback.positionAt;
  if (playback.trackDuration > 0) {
    positionMs =
      playback.repeatMode === 'one'
        ? positionMs % playback.trackDuration
        : Math.min(positionMs, playback.trackDuration);
  }

  return {
    ...session.toPublicObject(),
    ...playback,
    positionMs,
    positionAt: now,
    // → older apps read the age of the position from here
    updatedAt: new Date(now),
  };
}

/**
 * Saves run one after another, so an older state never overwrites a newer one.
 * `songId` also takes that song out of the room queue; the result has the queue.
 */
export function savePlayback(sessionId, { songId } = {}) {
  const id = String(sessionId);
  const room = rooms.get(id);
  if (!room) return Promise.resolve(null);

  room.savedAt = Date.now();
  room.saving = room.saving
    .catch(() => {})
    .then(() => {
      const { positionAt, ...playback } = room.playback;
      const update = { $set: { ...playback, positionAt: new Date(positionAt) } };
      if (songId) update.$pull = { queue: { songId } };
      return ActiveSession.findOneAndUpdate({ _id: id }, update, {
        new: true,
        projection: songId ? { queue: 1 } : { _id: 1 },
      });
    });
  return room.saving;
}

export async function saveHeartbeat(sessionId) {
  const room = rooms.get(String(sessionId));
  if (room && Date.now() - room.savedAt >= HEARTBEAT_SAVE_MS) await savePlayback(sessionId);
}

/** Before a planned restart, so every room continues where it was. */
export async function saveAllRooms() {
  await Promise.allSettled(openRoomIds().map((id) => savePlayback(id)));
}
