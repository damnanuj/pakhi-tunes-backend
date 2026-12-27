import ActiveSession, {
  HOST_REJOIN_WINDOW_MS,
  sessionExpiryDate,
} from '../models/ActiveSession.js';
import { forgetRoom, openRoomIds, silentForMs } from './roomPlaybackService.js';

let ioRef = null;
let sweepTimer = null;
let isSweeping = false;
let hasCaughtUp = false;

const SWEEP_INTERVAL_MS = 10_000;
/** A room where nothing plays for this long is closed. */
const IDLE_ROOM_MS = 5 * 60_000;
/** Connected rooms are marked every few seconds, so an older mark means the server was away. */
const LOST_ROOM_MS = 30_000;

export function setSessionIo(io) {
  ioRef = io;
}

export function sessionRoom(sessionId) {
  return `session:${sessionId}`;
}

/** Nobody connected here is in this room any more. */
function leaveClosedRoom(id) {
  for (const { data } of ioRef?.sockets.sockets.values() ?? []) {
    if (data.sessionId === id) {
      data.role = null;
      data.sessionId = null;
    }
  }
  ioRef?.socketsLeave(sessionRoom(id));
}

/**
 * End a session for everyone: broadcast first, then delete.
 *
 * Safe to call more than once and from any path (socket host:stop, REST delete,
 * host timeout). Broadcasting is keyed off the sessionId alone so a room that
 * was already deleted by a competing path still notifies its listeners.
 *
 * `reason` tells the app what to show: 'ended' (the host ended it),
 * 'host-left' (the host didn't come back in time) or 'idle' (nothing played).
 */
export async function terminateSession(
  sessionId,
  { source = 'unknown', reason = 'ended' } = {}
) {
  const id = sessionId ? String(sessionId) : '';
  if (!id) return { ok: false, sessionId: null, deleted: false, notified: 0 };

  const room = sessionRoom(id);
  const members = (ioRef?.sockets.adapter.rooms.get(room)?.size) ?? 0;
  ioRef?.to(room).emit('session:ended', {
    type: 'SESSION_ENDED',
    sessionId: id,
    reason,
  });
  leaveClosedRoom(id);
  forgetRoom(id);

  let deleted = false;
  try {
    const result = await ActiveSession.deleteOne({ _id: id });
    deleted = result.deletedCount > 0;
  } catch (error) {
    console.error(
      `[session] terminate delete failed (source=${source}, sessionId=${id}):`,
      error?.message ?? error
    );
  }

  console.log(
    `[session] terminated sessionId=${id} source=${source} deleted=${deleted} notified=${members}`
  );

  return { ok: true, sessionId: id, deleted, notified: members };
}

/**
 * Terminate sessions owned by a host.
 * Pass `visibility` to scope (e.g. 'nearby' when discoverable is turned off,
 * so private rooms stay alive).
 */
export async function terminateSessionsByHost(
  hostId,
  { source = 'unknown', visibility } = {}
) {
  if (!hostId) return [];

  const filter = { hostId };
  if (visibility === 'nearby' || visibility === 'private') {
    filter.visibility = visibility;
  }

  const sessions = await ActiveSession.find(filter).select({ _id: 1 }).lean();

  return Promise.all(
    sessions.map((session) => terminateSession(session._id, { source }))
  );
}

/** Tells everyone in the room whether the host is here, and if not, when the room closes. */
export function emitHostConnection(sessionId, connected) {
  const id = String(sessionId);
  ioRef?.to(sessionRoom(id)).emit('session:hostConnection', {
    type: 'HOST_CONNECTION',
    connected,
    // → time left, not a clock time: phone clocks can be wrong
    closesInMs: connected ? null : HOST_REJOIN_WINDOW_MS,
    sessionId: id,
    sentAt: Date.now(),
  });
}

/**
 * True when the same person is in the room through another socket. A phone that
 * switches network joins again long before its old socket times out.
 */
export function isStillInRoom(socket) {
  const { role, sessionId } = socket.data;
  for (const other of ioRef?.sockets.sockets.values() ?? []) {
    if (
      other.id !== socket.id &&
      other.user.id === socket.user.id &&
      other.data.role === role &&
      other.data.sessionId === sessionId
    ) {
      return true;
    }
  }
  return false;
}

/** The host is gone for now. The room waits for them, see closeAbandonedRooms. */
export async function markHostDisconnected(sessionId) {
  emitHostConnection(sessionId, false);
  await ActiveSession.updateOne(
    { _id: sessionId },
    { $set: { hostConnected: false, hostLastSeenAt: new Date() } },
    { timestamps: false }
  );
}

/**
 * Rooms nobody looked after while the server was down or restarting get their
 * full time again, so their hosts can come back.
 */
export async function giveLostRoomsTime() {
  const now = Date.now();
  await ActiveSession.updateMany(
    { hostLastSeenAt: { $lt: new Date(now - LOST_ROOM_MS) } },
    { $set: { hostConnected: false, hostLastSeenAt: new Date(now) } },
    { timestamps: false }
  );
}

/** Rooms whose host is connected to this server. */
function hostedRoomIds() {
  const ids = new Set();
  for (const { data } of ioRef?.sockets.sockets.values() ?? []) {
    if (data.role === 'host') ids.add(data.sessionId);
  }
  return [...ids];
}

/** A room lives as long as its host is connected, however quiet the host's app is. */
async function keepHostedRoomsAlive(hosted) {
  if (hosted.length === 0) return;
  const now = new Date();
  await ActiveSession.updateMany(
    { _id: { $in: hosted } },
    {
      $set: {
        hostConnected: true,
        hostLastSeenAt: now,
        expiresAt: sessionExpiryDate(now.getTime()),
      },
    },
    // → updatedAt stays: Nearby uses it to hide hosts who stopped playing
    { timestamps: false }
  );
}

/** The API runs on another server, so a room ended there still has to be closed here. */
async function closeRoomsEndedElsewhere() {
  const ids = openRoomIds();
  if (ids.length === 0) return;
  const open = await ActiveSession.find({ _id: { $in: ids } }).select('_id').lean();
  const openIds = new Set(open.map((room) => String(room._id)));
  await Promise.all(
    ids
      .filter((id) => !openIds.has(id))
      .map((id) => terminateSession(id, { source: 'ended-elsewhere' }))
  );
}

/** Ends rooms where the host is here, but nothing has played for a while. */
async function closeIdleRooms(hosted) {
  const idle = hosted.filter((id) => silentForMs(id) >= IDLE_ROOM_MS);
  await Promise.all(
    idle.map((id) => terminateSession(id, { source: 'idle', reason: 'idle' }))
  );
}

/** Ends rooms whose host has been gone for too long. */
async function closeAbandonedRooms(hosted) {
  const cutoff = new Date(Date.now() - HOST_REJOIN_WINDOW_MS);
  const abandoned = await ActiveSession.find({
    _id: { $nin: hosted },
    hostLastSeenAt: { $lt: cutoff },
  })
    .select('_id')
    .lean();
  await Promise.all(
    abandoned.map((room) =>
      terminateSession(room._id, { source: 'host-timeout', reason: 'host-left' })
    )
  );
}

/**
 * Regular check of all rooms. The order matters: if rooms can't be marked as
 * alive, the check stops there and nothing gets closed by mistake.
 */
export async function sweepStaleHostSessions() {
  if (isSweeping) return;
  isSweeping = true;
  try {
    if (!hasCaughtUp) await giveLostRoomsTime();
    hasCaughtUp = true;

    const hosted = hostedRoomIds();
    await keepHostedRoomsAlive(hosted);
    await closeRoomsEndedElsewhere();
    await closeIdleRooms(hosted);
    await closeAbandonedRooms(hosted);
  } catch (error) {
    console.error('[session] room check failed:', error?.message ?? error);
  } finally {
    isSweeping = false;
  }
}

/** Drop the legacy updatedAt TTL index if it still exists. */
export async function dropLegacySessionTtlIndex() {
  try {
    const indexes = await ActiveSession.collection.indexes();
    const legacy = indexes.find(
      (idx) =>
        idx.key?.updatedAt === 1 &&
        typeof idx.expireAfterSeconds === 'number' &&
        !idx.key?.expiresAt
    );
    if (legacy?.name) {
      await ActiveSession.collection.dropIndex(legacy.name);
      console.log(`[session] dropped legacy TTL index: ${legacy.name}`);
    }
  } catch (error) {
    // Index may not exist yet on fresh DBs.
    if (error?.codeName !== 'IndexNotFound') {
      console.error(
        '[session] dropLegacySessionTtlIndex failed:',
        error?.message ?? error
      );
    }
  }
}

export function startHostTimeoutSweeper() {
  if (sweepTimer) return;
  void dropLegacySessionTtlIndex();
  void sweepStaleHostSessions();
  sweepTimer = setInterval(() => void sweepStaleHostSessions(), SWEEP_INTERVAL_MS);
  // Allow the process to exit without waiting on the interval (Node/tests).
  sweepTimer.unref();
  console.log(
    `[session] room check started rejoinWindowMs=${HOST_REJOIN_WINDOW_MS} intervalMs=${SWEEP_INTERVAL_MS}`
  );
}
