import mongoose from 'mongoose';
import ActiveSession, {
  mapListeners,
  mapQueue,
  sessionExpiryDate,
} from '../models/ActiveSession.js';
import {
  emitHostConnection,
  sessionRoom,
  terminateSession,
} from '../services/sessionLifecycleService.js';
import {
  getPlayback,
  openRoom,
  readProgress,
  readTrack,
  restartSilence,
  roomSnapshot,
  saveHeartbeat,
  savePlayback,
  updatePlayback,
} from '../services/roomPlaybackService.js';
import { emitQueueUpdated } from './roomBroadcast.js';
import { safeEvents } from './safeEvents.js';

/** Everything the host's app can tell the server. */
export function registerHostEvents(io, socket) {
  const userId = socket.user.id;
  const on = safeEvents(socket);

  const hostedRoomId = () => (socket.data.role === 'host' ? socket.data.sessionId : null);

  /** Listeners hear about a change first; saving comes after. */
  const tellListeners = (sessionId, event, type, { playback, payload, withTrack }) => {
    const { positionMs, positionAt, playing, repeatMode, ...track } = playback;
    socket.to(sessionRoom(sessionId)).emit(event, {
      type,
      ...(withTrack ? track : { trackId: track.trackId }),
      playing,
      positionMs,
      sentAt: positionAt,
      repeatMode,
      loading: Boolean(payload.loading),
    });
  };

  /** Host events that only change the position or play/pause. */
  const onPlaybackEvent = (event, outgoing, type, change = {}) => {
    on(event, async (payload) => {
      const sessionId = hostedRoomId();
      if (!sessionId) return;
      const playback = updatePlayback(sessionId, { ...change, ...readProgress(payload) });
      tellListeners(sessionId, outgoing, type, { playback, payload });
      await savePlayback(sessionId);
    });
  };

  onPlaybackEvent('host:play', 'session:play', 'PLAY', { playing: true });
  onPlaybackEvent('host:pause', 'session:pause', 'PAUSE', { playing: false });
  onPlaybackEvent('host:seek', 'session:seek', 'SEEK');

  const changeTrack = async (sessionId, payload) => {
    const playback = updatePlayback(sessionId, {
      ...readTrack(payload),
      ...readProgress(payload),
      playing: Boolean(payload.trackId) && payload.playing !== false,
    });
    tellListeners(sessionId, 'session:trackChange', 'TRACK_CHANGE', {
      playback,
      payload,
      withTrack: true,
    });

    // → a queued song leaves the queue once it plays, wherever it was in the list
    const session = await savePlayback(sessionId, { songId: playback.trackId });
    if (playback.trackId && session) emitQueueUpdated(io, sessionId, session);
    return session;
  };

  /** The host is where we think it is: same song, maybe a new position or play/pause. */
  const confirmPlayback = (sessionId, payload) => {
    const playback = updatePlayback(sessionId, {
      ...readProgress(payload),
      playing:
        payload.playing === undefined
          ? getPlayback(sessionId).playing
          : Boolean(payload.playing),
    });
    tellListeners(sessionId, 'session:heartbeat', 'HEARTBEAT', { playback, payload });
  };

  /**
   * Starts or resumes hosting. A returning host sends what its player is doing
   * (`playback`), so changes made while it was offline still reach everyone.
   */
  on('host:start', async ({ sessionId, playback }, ack) => {
    const now = new Date();
    const session = mongoose.isValidObjectId(sessionId)
      ? await ActiveSession.findOneAndUpdate(
          { _id: sessionId, hostId: userId },
          {
            $set: {
              hostConnected: true,
              hostLastSeenAt: now,
              expiresAt: sessionExpiryDate(now.getTime()),
            },
          },
          { new: true, timestamps: false }
        )
      : null;
    if (!session) {
      ack({ ok: false, error: 'Session not found' });
      return;
    }

    openRoom(session);
    restartSilence(sessionId);
    socket.data.role = 'host';
    socket.data.sessionId = String(sessionId);
    socket.join(sessionRoom(sessionId));
    emitHostConnection(sessionId, true);

    let { queue } = session;
    if (playback?.trackId && playback.trackId === getPlayback(sessionId).trackId) {
      confirmPlayback(sessionId, playback);
    } else if (playback?.trackId) {
      const saved = await changeTrack(sessionId, playback);
      queue = saved?.queue ?? queue;
    }

    ack({
      ok: true,
      sessionId,
      listeners: mapListeners(session.listeners),
      listenerCount: session.listeners.length,
      queue: mapQueue(queue),
      session: { ...roomSnapshot(session), queue: mapQueue(queue) },
    });
  });

  on('host:trackChange', async (payload) => {
    const sessionId = hostedRoomId();
    if (sessionId) await changeTrack(sessionId, payload);
  });

  on('host:heartbeat', async (payload) => {
    const sessionId = hostedRoomId();
    const current = sessionId && getPlayback(sessionId);
    // → this server missed something (a restart, a lost song change): ask for all of it
    if (!current || (payload.trackId && payload.trackId !== current.trackId)) {
      socket.emit('session:resync');
      return;
    }

    confirmPlayback(sessionId, payload);
    await Promise.all([saveHeartbeat(sessionId), saveLocation(sessionId, payload)]);
  });

  on('host:stop', async (_payload, ack) => {
    const sessionId = hostedRoomId();
    if (!sessionId) {
      ack({ ok: false, error: 'Not hosting a session' });
      return;
    }
    await terminateSession(sessionId, { source: 'socket' });
    ack({ ok: true, sessionId });
  });

  /** Takes a song out of the queue for the host to play; its song change follows. */
  on('host:queuePlayNow', async ({ queueItemId }, ack) => {
    const sessionId = hostedRoomId();
    if (!sessionId) {
      ack({ ok: false, error: 'Host a private room first' });
      return;
    }
    if (!queueItemId || !mongoose.isValidObjectId(queueItemId)) {
      ack({ ok: false, error: 'queueItemId is required' });
      return;
    }

    const before = await ActiveSession.findOneAndUpdate(
      { _id: sessionId, visibility: 'private', 'queue._id': queueItemId },
      { $pull: { queue: { _id: queueItemId } } },
      { projection: { queue: 1 } }
    );
    if (!before) {
      ack({ ok: false, error: 'Song not found in room queue' });
      return;
    }

    const songs = mapQueue(before.queue);
    const item = songs.find((song) => song.queueItemId === queueItemId);
    const queue = songs.filter((song) => song !== item);
    emitQueueUpdated(io, sessionId, queue);
    ack({ ok: true, queue, item });
  });
}

/** Only nearby hosts send where they are, and it changes slowly. */
async function saveLocation(sessionId, { latitude, longitude }) {
  const coordinates = [Number(longitude), Number(latitude)];
  if (latitude == null || longitude == null || !coordinates.every(Number.isFinite)) return;
  await ActiveSession.updateOne(
    { _id: sessionId, visibility: 'nearby' },
    { $set: { location: { type: 'Point', coordinates } } }
  );
}
