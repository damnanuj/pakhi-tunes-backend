import ActiveSession, { sessionExpiryDate } from '../models/ActiveSession.js';

let ioRef = null;
let sweepTimer = null;
let isSweeping = false;
let hasCaughtUp = false;

/** Host may drop briefly (background, reconnect) without ending the room. */
export const HOST_DISCONNECT_GRACE_MS = 90_000;
const SWEEP_INTERVAL_MS = 10_000;
/** Connected rooms are marked every few seconds, so an older mark means the server was away. */
const LOST_ROOM_MS = 30_000;

export function setSessionIo(io) {
  ioRef = io;
}

export function getSessionIo() {
  return ioRef;
}

export function sessionRoom(sessionId) {
  return `session:${sessionId}`;
}

function roomSize(io, room) {
  try {
    return io?.sockets?.adapter?.rooms?.get(room)?.size ?? 0;
  } catch {
    return 0;
  }
}

/**
 * End a session for everyone: broadcast first, then delete.
 *
 * Safe to call more than once and from any path (socket host:stop, REST delete,
 * host timeout). Broadcasting is keyed off the sessionId alone so a room that
 * was already deleted by a competing path still notifies its listeners.
 */
export async function terminateSession(sessionId, { source = 'unknown' } = {}) {
  const id = sessionId ? String(sessionId) : '';
  if (!id) return { ok: false, sessionId: null, deleted: false, notified: 0 };

  const io = ioRef;
  const room = sessionRoom(id);
  const notified = roomSize(io, room);

  if (io) {
    io.to(room).emit('session:ended', {
      type: 'SESSION_ENDED',
      sessionId: id,
    });
  }

  let deleted = false;
  try {
    const result = await ActiveSession.deleteOne({ _id: id });
    deleted = (result?.deletedCount ?? 0) > 0;
  } catch (error) {
    console.error(
      `[session] terminate delete failed (source=${source}, sessionId=${id}):`,
      error?.message ?? error
    );
  }

  if (io) {
    try {
      io.socketsLeave(room);
    } catch {
      /* adapter may already have dropped the room */
    }
  }

  console.log(
    `[session] terminated sessionId=${id} source=${source} deleted=${deleted} notified=${notified}`
  );

  return { ok: true, sessionId: id, deleted, notified };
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

/**
 * Soft-mark host as disconnected without ending the room.
 * Listeners get session:hostConnection so they can show "reconnecting".
 * The sweeper ends the room if hostLastSeenAt stays stale past the grace window.
 */
export async function markHostDisconnected(sessionId, { excludingSocketId } = {}) {
  const id = sessionId ? String(sessionId) : '';
  if (!id) return { ok: false };

  const io = ioRef;
  if (io && excludingSocketId) {
    try {
      const sockets = await io.in(sessionRoom(id)).fetchSockets();
      const otherHostStillConnected = sockets.some(
        (s) =>
          s.id !== excludingSocketId &&
          s.data?.role === 'host' &&
          String(s.data?.sessionId) === id
      );
      if (otherHostStillConnected) {
        return { ok: true, skipped: true };
      }
    } catch (error) {
      console.error(
        '[session] markHostDisconnected socket check failed:',
        error?.message ?? error
      );
    }
  }

  const now = new Date();
  try {
    await ActiveSession.updateOne(
      { _id: id },
      {
        $set: {
          hostConnected: false,
          hostLastSeenAt: now,
        },
      }
    );
  } catch (error) {
    console.error(
      `[session] markHostDisconnected update failed sessionId=${id}:`,
      error?.message ?? error
    );
    return { ok: false };
  }

  if (io) {
    io.to(sessionRoom(id)).emit('session:hostConnection', {
      type: 'HOST_CONNECTION',
      connected: false,
      sessionId: id,
      sentAt: Date.now(),
    });
  }

  return { ok: true, skipped: false };
}

export function emitHostConnection(sessionId, connected) {
  const id = sessionId ? String(sessionId) : '';
  const io = ioRef;
  if (!id || !io) return;
  io.to(sessionRoom(id)).emit('session:hostConnection', {
    type: 'HOST_CONNECTION',
    connected: Boolean(connected),
    sessionId: id,
    sentAt: Date.now(),
  });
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

/** Rooms with someone connected to this server, and the ones whose host is here. */
function connectedRooms() {
  const all = new Set();
  const hosted = new Set();
  for (const { data } of ioRef?.sockets.sockets.values() ?? []) {
    if (!data.sessionId) continue;
    all.add(String(data.sessionId));
    if (data.role === 'host') hosted.add(String(data.sessionId));
  }
  return { all: [...all], hosted: [...hosted] };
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
async function closeRoomsEndedElsewhere(all) {
  if (all.length === 0) return;
  const open = await ActiveSession.find({ _id: { $in: all } }).select('_id').lean();
  const openIds = new Set(open.map((room) => String(room._id)));
  await Promise.all(
    all
      .filter((id) => !openIds.has(id))
      .map((id) => terminateSession(id, { source: 'ended-elsewhere' }))
  );
}

/** Ends rooms whose host has been gone for too long. */
async function closeAbandonedRooms(hosted) {
  const cutoff = new Date(Date.now() - HOST_DISCONNECT_GRACE_MS);
  const abandoned = await ActiveSession.find({
    _id: { $nin: hosted },
    hostLastSeenAt: { $lt: cutoff },
  })
    .select('_id')
    .lean();
  await Promise.all(
    abandoned.map((room) => terminateSession(room._id, { source: 'host-timeout' }))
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

    const { all, hosted } = connectedRooms();
    await keepHostedRoomsAlive(hosted);
    await closeRoomsEndedElsewhere(all);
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
    `[session] room check started graceMs=${HOST_DISCONNECT_GRACE_MS} intervalMs=${SWEEP_INTERVAL_MS}`
  );
}
