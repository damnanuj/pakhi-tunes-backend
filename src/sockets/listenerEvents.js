import ActiveSession, { mapQueue } from '../models/ActiveSession.js';
import User from '../models/User.js';
import { sessionRoom } from '../services/sessionLifecycleService.js';
import { MAX_ROOM_QUEUE_SIZE, validateQueueAddPayload } from '../utils/roomQueue.js';
import { emitListenersUpdate, emitQueueUpdated } from './roomBroadcast.js';
import { safeEvents } from './safeEvents.js';

export async function removeListenerFromSession(io, session, userId) {
  if (!session) return;
  const before = session.listeners?.length ?? 0;
  session.listeners = (session.listeners ?? []).filter(
    (listener) => listener.userId.toString() !== userId
  );
  session.listenerCount = session.listeners.length;
  if (session.listeners.length !== before || session.listenerCount !== before) {
    try {
      // Stale private/nearby docs may have a partial location subdoc; never let
      // that ValidationError crash the Socket.IO process on Render.
      if (
        !session.location?.coordinates ||
        !Array.isArray(session.location.coordinates) ||
        session.location.coordinates.length < 2
      ) {
        session.set('location', undefined);
      }
      await session.save();
      emitListenersUpdate(io, session._id.toString(), session);
    } catch (error) {
      console.error(
        '[session] removeListenerFromSession save failed:',
        error?.message ?? error
      );
    }
  }
}

/** Everything a listener's app can tell the server. */
export function registerListenerEvents(io, socket) {
  const userId = socket.user.id;
  const on = safeEvents(socket);

  on('listener:join', async (payload, ack) => {
    const sessionId = payload.sessionId;
    const session = await ActiveSession.findById(sessionId);
    if (!session) {
      ack({ ok: false, error: 'Session not found' });
      return;
    }
    if (session.hostId.toString() === userId) {
      ack({ ok: false, error: 'Host cannot join own session as listener' });
      return;
    }

    const user = await User.findById(userId).select('name avatar');
    const member = {
      userId,
      name: user?.name ?? socket.user.name ?? 'Listener',
      avatar: user?.avatar ?? null,
    };

    const existingListeners = session.listeners ?? [];
    const withoutSelf = existingListeners.filter(
      (listener) => listener.userId.toString() !== userId
    );
    session.listeners = [...withoutSelf, member];
    session.listenerCount = session.listeners.length;

    socket.data.role = 'listener';
    socket.data.sessionId = sessionId;
    socket.join(sessionRoom(sessionId));

    if (
      !session.location?.coordinates ||
      !Array.isArray(session.location.coordinates) ||
      session.location.coordinates.length < 2
    ) {
      session.set('location', undefined);
    }
    await session.save();

    const snapshot = session.toPublicObject();
    ack({ ok: true, session: snapshot });

    emitListenersUpdate(io, sessionId, session);
  });

  on('listener:leave', async () => {
    const sessionId = socket.data.sessionId;
    if (socket.data.role !== 'listener' || !sessionId) return;

    const session = await ActiveSession.findById(sessionId);
    await removeListenerFromSession(io, session, userId);

    socket.leave(sessionRoom(sessionId));
    socket.data.role = null;
    socket.data.sessionId = null;
  });

  on('listener:queueAdd', async (payload, ack) => {
    const sessionId = socket.data.sessionId;
    if (socket.data.role !== 'listener' || !sessionId) {
      ack({ ok: false, error: 'Join a room as a listener first' });
      return;
    }

    const validated = validateQueueAddPayload(payload);
    if (!validated.ok) {
      ack({ ok: false, error: validated.error });
      return;
    }

    const lean = await ActiveSession.findById(sessionId)
      .select({
        visibility: 1,
        trackId: 1,
        trackUri: 1,
        listeners: 1,
        queue: 1,
      })
      .lean();

    if (!lean || lean.visibility !== 'private') {
      ack({ ok: false, error: 'Room not found' });
      return;
    }

    const isMember = (lean.listeners ?? []).some(
      (listener) => listener.userId.toString() === userId
    );
    if (!isMember) {
      ack({ ok: false, error: 'You are not in this room' });
      return;
    }

    if (!lean.trackId?.trim() || !lean.trackUri?.trim()) {
      ack({
        ok: false,
        error: 'Wait for the host to start a song first',
      });
      return;
    }

    const queue = lean.queue ?? [];
    if (queue.length >= MAX_ROOM_QUEUE_SIZE) {
      ack({ ok: false, error: 'Room queue is full' });
      return;
    }

    if (queue.some((item) => item.songId === validated.item.songId)) {
      ack({ ok: false, error: 'Song is already in the room queue' });
      return;
    }

    if (lean.trackId === validated.item.songId) {
      ack({ ok: false, error: 'That song is already playing' });
      return;
    }

    const member =
      (lean.listeners ?? []).find(
        (listener) => listener.userId.toString() === userId
      ) ?? null;

    const queueItem = {
      ...validated.item,
      addedBy: {
        userId,
        name: member?.name ?? socket.user.name ?? 'Listener',
        avatar: member?.avatar ?? null,
      },
      addedAt: new Date(),
    };

    const session = await ActiveSession.findOneAndUpdate(
      {
        _id: sessionId,
        visibility: 'private',
        'queue.songId': { $ne: validated.item.songId },
        $expr: { $lt: [{ $size: { $ifNull: ['$queue', []] } }, MAX_ROOM_QUEUE_SIZE] },
      },
      { $push: { queue: queueItem } },
      { new: true, projection: { queue: 1 } }
    );

    if (!session) {
      ack({
        ok: false,
        error: 'Could not add song to room queue',
      });
      return;
    }

    const mappedQueue = mapQueue(session.queue);
    emitQueueUpdated(io, sessionId, mappedQueue);
    ack({ ok: true, queue: mappedQueue });
  });
}
