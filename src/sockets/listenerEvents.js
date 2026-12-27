import mongoose from 'mongoose';
import ActiveSession, { mapQueue } from '../models/ActiveSession.js';
import User from '../models/User.js';
import { getPlayback, openRoom, roomSnapshot } from '../services/roomPlaybackService.js';
import { sessionRoom } from '../services/sessionLifecycleService.js';
import { MAX_ROOM_QUEUE_SIZE, validateQueueAddPayload } from '../utils/roomQueue.js';
import { emitListenersUpdate, emitQueueUpdated } from './roomBroadcast.js';
import { safeEvents } from './safeEvents.js';

/** Name and photo of this person, looked up once per connection. */
async function getMember(socket) {
  if (!socket.data.member) {
    const user = await User.findById(socket.user.id).select('name avatar').lean();
    socket.data.member = {
      userId: socket.user.id,
      name: user?.name ?? socket.user.name ?? 'Listener',
      avatar: user?.avatar ?? null,
    };
  }
  return socket.data.member;
}

/** Adds or refreshes one member without touching the others, so two people can join at once. */
async function addListener(sessionId, member) {
  const room = { _id: sessionId, hostId: { $ne: member.userId } };
  const options = { new: true, timestamps: false };
  return (
    (await ActiveSession.findOneAndUpdate(
      { ...room, 'listeners.userId': { $ne: member.userId } },
      { $push: { listeners: member } },
      options
    )) ??
    ActiveSession.findOneAndUpdate(
      { ...room, 'listeners.userId': member.userId },
      { $set: { 'listeners.$': member } },
      options
    )
  );
}

export async function removeListener(io, sessionId, userId) {
  const session = await ActiveSession.findOneAndUpdate(
    { _id: sessionId },
    { $pull: { listeners: { userId } } },
    { new: true, projection: { listeners: 1 }, timestamps: false }
  );
  if (session) emitListenersUpdate(io, sessionId, session);
}

/** Why a song could not be added; only looked up when adding it failed. */
async function queueAddError(sessionId, userId, songId) {
  const room = await ActiveSession.findById(sessionId)
    .select('visibility listeners.userId queue.songId')
    .lean();
  if (room?.visibility !== 'private') return 'Room not found';
  if (!room.listeners.some((listener) => String(listener.userId) === userId)) {
    return 'You are not in this room';
  }
  if (room.queue.some((song) => song.songId === songId)) {
    return 'Song is already in the room queue';
  }
  return room.queue.length >= MAX_ROOM_QUEUE_SIZE
    ? 'Room queue is full'
    : 'Could not add song to room queue';
}

/** Everything a listener's app can tell the server. */
export function registerListenerEvents(io, socket) {
  const userId = socket.user.id;
  const on = safeEvents(socket);

  const joinedRoomId = () => (socket.data.role === 'listener' ? socket.data.sessionId : null);

  on('listener:join', async ({ sessionId }, ack) => {
    const session = mongoose.isValidObjectId(sessionId)
      ? await addListener(sessionId, await getMember(socket))
      : null;
    if (!session) {
      const isOwnRoom =
        mongoose.isValidObjectId(sessionId) &&
        (await ActiveSession.exists({ _id: sessionId, hostId: userId }));
      ack({
        ok: false,
        error: isOwnRoom ? 'Host cannot join own session as listener' : 'Session not found',
      });
      return;
    }

    openRoom(session);
    socket.data.role = 'listener';
    socket.data.sessionId = String(sessionId);
    socket.join(sessionRoom(sessionId));
    ack({ ok: true, session: roomSnapshot(session) });
    emitListenersUpdate(io, sessionId, session);
  });

  on('listener:leave', async () => {
    const sessionId = joinedRoomId();
    if (!sessionId) return;
    socket.leave(sessionRoom(sessionId));
    socket.data.role = null;
    socket.data.sessionId = null;
    await removeListener(io, sessionId, userId);
  });

  on('listener:queueAdd', async (payload, ack) => {
    const sessionId = joinedRoomId();
    if (!sessionId) {
      ack({ ok: false, error: 'Join a room as a listener first' });
      return;
    }

    const { ok, error, item } = validateQueueAddPayload(payload);
    if (!ok) {
      ack({ ok: false, error });
      return;
    }

    const playback = getPlayback(sessionId);
    if (!playback?.trackId || !playback.trackUri) {
      ack({ ok: false, error: 'Wait for the host to start a song first' });
      return;
    }
    if (playback.trackId === item.songId) {
      ack({ ok: false, error: 'That song is already playing' });
      return;
    }

    const session = await ActiveSession.findOneAndUpdate(
      {
        _id: sessionId,
        visibility: 'private',
        'listeners.userId': userId,
        'queue.songId': { $ne: item.songId },
        [`queue.${MAX_ROOM_QUEUE_SIZE - 1}`]: { $exists: false },
      },
      { $push: { queue: { ...item, addedBy: await getMember(socket), addedAt: new Date() } } },
      { new: true, projection: { queue: 1 }, timestamps: false }
    );
    if (!session) {
      ack({ ok: false, error: await queueAddError(sessionId, userId, item.songId) });
      return;
    }

    const queue = mapQueue(session.queue);
    emitQueueUpdated(io, sessionId, queue);
    ack({ ok: true, queue });
  });
}
