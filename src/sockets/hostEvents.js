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
import { bestDownloadUrl } from '../utils/roomQueue.js';
import { emitQueueUpdated } from './roomBroadcast.js';
import { safeEvents } from './safeEvents.js';

/** Everything the host's app can tell the server. */
export function registerHostEvents(io, socket) {
  const userId = socket.user.id;
  const on = safeEvents(socket);

  on('host:start', async (payload, ack) => {
    const sessionId = payload.sessionId;
    const session = await ActiveSession.findById(sessionId);
    if (!session || session.hostId.toString() !== userId) {
      ack({ ok: false, error: 'Session not found' });
      return;
    }

    const now = new Date();
    await ActiveSession.updateOne(
      { _id: sessionId },
      {
        $set: {
          hostConnected: true,
          hostLastSeenAt: now,
          expiresAt: sessionExpiryDate(now.getTime()),
        },
      }
    );

    socket.data.role = 'host';
    socket.data.sessionId = sessionId;
    socket.join(sessionRoom(sessionId));
    emitHostConnection(sessionId, true);
    ack({
      ok: true,
      sessionId,
      listeners: mapListeners(session.listeners),
      listenerCount: session.listeners?.length ?? 0,
      queue: mapQueue(session.queue),
    });
  });

  on('host:play', async (payload) => {
    const sessionId = socket.data.sessionId;
    if (socket.data.role !== 'host' || !sessionId) return;

    const $set = { playing: true, hostLastSeenAt: new Date() };
    if (payload.positionMs !== undefined) {
      $set.positionMs = Math.max(0, Number(payload.positionMs) || 0);
    }

    const session = await ActiveSession.findByIdAndUpdate(
      sessionId,
      { $set },
      { new: true, projection: { positionMs: 1, playing: 1 } }
    );
    if (!session) return;

    socket.to(sessionRoom(sessionId)).emit('session:play', {
      type: 'PLAY',
      positionMs: session.positionMs,
      sentAt: Date.now(),
      repeatMode: payload.repeatMode,
    });
  });

  on('host:pause', async (payload) => {
    const sessionId = socket.data.sessionId;
    if (socket.data.role !== 'host' || !sessionId) return;

    const $set = { playing: false, hostLastSeenAt: new Date() };
    if (payload.positionMs !== undefined) {
      $set.positionMs = Math.max(0, Number(payload.positionMs) || 0);
    }

    const session = await ActiveSession.findByIdAndUpdate(
      sessionId,
      { $set },
      { new: true, projection: { positionMs: 1, playing: 1 } }
    );
    if (!session) return;

    socket.to(sessionRoom(sessionId)).emit('session:pause', {
      type: 'PAUSE',
      positionMs: session.positionMs,
      sentAt: Date.now(),
      repeatMode: payload.repeatMode,
    });
  });

  on('host:seek', async (payload) => {
    const sessionId = socket.data.sessionId;
    if (socket.data.role !== 'host' || !sessionId) return;

    const positionMs = Math.max(0, Number(payload.positionMs) || 0);
    const session = await ActiveSession.findByIdAndUpdate(
      sessionId,
      { $set: { positionMs } },
      { new: true, projection: { positionMs: 1 } }
    );
    if (!session) return;

    socket.to(sessionRoom(sessionId)).emit('session:seek', {
      type: 'SEEK',
      positionMs,
      sentAt: Date.now(),
      repeatMode: payload.repeatMode,
    });
  });

  on('host:trackChange', async (payload) => {
    const sessionId = socket.data.sessionId;
    if (socket.data.role !== 'host' || !sessionId) return;

    const clearing = !payload.trackId;
    const now = new Date();
    let $set;
    let queuePullSongId = null;

    if (clearing) {
      $set = {
        trackId: '',
        trackTitle: '',
        trackArtist: '',
        trackArtwork: '',
        trackUri: '',
        trackDuration: 0,
        positionMs: 0,
        playing: false,
        hostLastSeenAt: now,
        expiresAt: sessionExpiryDate(now.getTime()),
      };
    } else {
      const trackId = payload.trackId;
      $set = {
        trackId,
        positionMs: Math.max(0, Number(payload.positionMs) || 0),
        playing: payload.playing !== false,
        hostLastSeenAt: now,
        expiresAt: sessionExpiryDate(now.getTime()),
      };
      if (payload.trackTitle !== undefined) $set.trackTitle = payload.trackTitle;
      if (payload.trackArtist !== undefined) $set.trackArtist = payload.trackArtist;
      if (payload.trackArtwork !== undefined) {
        $set.trackArtwork = payload.trackArtwork;
      }
      if (payload.trackUri !== undefined) $set.trackUri = payload.trackUri;
      if (payload.trackDuration !== undefined) {
        $set.trackDuration = Number(payload.trackDuration) || 0;
      }

      // Consume the matching queue item wherever it sits (head OR play-now
      // from middle). Leaving a stale head was a primary "songs stuck" bug.
      const lean = await ActiveSession.findById(sessionId)
        .select({ queue: 1 })
        .lean();
      const match = (lean?.queue ?? []).find(
        (item) => item.songId === trackId
      );
      if (match?.songId) {
        queuePullSongId = match.songId;
      }
    }

    const update = { $set };
    if (queuePullSongId) {
      update.$pull = { queue: { songId: queuePullSongId } };
    }

    const session = await ActiveSession.findByIdAndUpdate(
      sessionId,
      update,
      {
        new: true,
        projection: {
          trackId: 1,
          trackTitle: 1,
          trackArtist: 1,
          trackArtwork: 1,
          trackUri: 1,
          trackDuration: 1,
          positionMs: 1,
          playing: 1,
          queue: 1,
        },
      }
    );
    if (!session) return;

    socket.to(sessionRoom(sessionId)).emit('session:trackChange', {
      type: 'TRACK_CHANGE',
      trackId: session.trackId,
      trackTitle: session.trackTitle,
      trackArtist: session.trackArtist,
      trackArtwork: session.trackArtwork,
      trackUri: session.trackUri,
      trackDuration: session.trackDuration,
      positionMs: session.positionMs,
      playing: session.playing,
      sentAt: Date.now(),
      repeatMode: payload.repeatMode,
    });

    if (!clearing) {
      emitQueueUpdated(io, sessionId, session);
    }
  });

  on('host:heartbeat', async (payload) => {
    const sessionId = socket.data.sessionId;
    if (socket.data.role !== 'host' || !sessionId) return;

    const now = new Date();
    const positionMs = Math.max(0, Number(payload.positionMs) || 0);
    const $set = {
      positionMs,
      hostConnected: true,
      hostLastSeenAt: now,
      expiresAt: sessionExpiryDate(now.getTime()),
    };
    if (payload.playing !== undefined) {
      $set.playing = Boolean(payload.playing);
    }
    if (payload.trackId) {
      $set.trackId = payload.trackId;
    }

    const hasCoords =
      payload.latitude !== undefined &&
      payload.longitude !== undefined &&
      Number.isFinite(Number(payload.latitude)) &&
      Number.isFinite(Number(payload.longitude));

    if (hasCoords) {
      $set.location = {
        type: 'Point',
        coordinates: [Number(payload.longitude), Number(payload.latitude)],
      };
    }

    const session = await ActiveSession.findByIdAndUpdate(
      sessionId,
      { $set },
      {
        new: true,
        projection: {
          positionMs: 1,
          playing: 1,
          trackId: 1,
          visibility: 1,
        },
      }
    );
    if (!session) return;

    if (!hasCoords && session.visibility === 'private') {
      await ActiveSession.updateOne(
        { _id: sessionId },
        { $unset: { location: 1 } }
      );
    }

    socket.to(sessionRoom(sessionId)).emit('session:heartbeat', {
      type: 'HEARTBEAT',
      positionMs,
      playing: session.playing,
      trackId: session.trackId,
      sentAt: Date.now(),
      repeatMode: payload.repeatMode,
    });
  });

  on('host:stop', async (_payload, ack) => {
    const sessionId = socket.data.sessionId;

    if (socket.data.role !== 'host' || !sessionId) {
      ack({ ok: false, error: 'Not hosting a session' });
      return;
    }

    const result = await terminateSession(sessionId, { source: 'socket' });
    socket.data.role = null;
    socket.data.sessionId = null;
    ack({ ok: true, sessionId: result.sessionId });
  });

  on('host:queuePlayNow', async (payload, ack) => {
    const sessionId = socket.data.sessionId;
    if (socket.data.role !== 'host' || !sessionId) {
      ack({ ok: false, error: 'Host a private room first' });
      return;
    }

    const queueItemId =
      typeof payload.queueItemId === 'string'
        ? payload.queueItemId.trim()
        : '';
    if (!queueItemId || !mongoose.Types.ObjectId.isValid(queueItemId)) {
      ack({ ok: false, error: 'queueItemId is required' });
      return;
    }

    const objectId = new mongoose.Types.ObjectId(queueItemId);
    const before = await ActiveSession.findOne(
      {
        _id: sessionId,
        visibility: 'private',
        'queue._id': objectId,
      },
      { 'queue.$': 1 }
    ).lean();

    if (!before?.queue?.[0]) {
      ack({ ok: false, error: 'Song not found in room queue' });
      return;
    }

    const removed = before.queue[0];
    const trackUri = bestDownloadUrl(removed.downloadUrl);
    const now = new Date();
    const positionMs = 0;
    const playing = true;
    const trackDurationMs = Math.max(
      0,
      (Number(removed.durationSec) || 0) * 1000
    );

    const session = await ActiveSession.findOneAndUpdate(
      {
        _id: sessionId,
        visibility: 'private',
        'queue._id': objectId,
      },
      {
        $pull: { queue: { _id: objectId } },
        $set: {
          trackId: removed.songId ?? '',
          trackTitle: removed.title ?? '',
          trackArtist: removed.artist ?? '',
          trackArtwork: removed.artworkUrl ?? '',
          trackUri,
          trackDuration: trackDurationMs,
          positionMs,
          playing,
          hostConnected: true,
          hostLastSeenAt: now,
          expiresAt: sessionExpiryDate(now.getTime()),
        },
      },
      {
        new: true,
        projection: {
          queue: 1,
          trackId: 1,
          trackTitle: 1,
          trackArtist: 1,
          trackArtwork: 1,
          trackUri: 1,
          trackDuration: 1,
          positionMs: 1,
          playing: 1,
        },
      }
    );

    if (!session) {
      ack({ ok: false, error: 'Song not found in room queue' });
      return;
    }

    const mappedQueue = mapQueue(session.queue);
    const mappedItem = mapQueue([removed])[0] ?? null;
    emitQueueUpdated(io, sessionId, mappedQueue);
    socket.to(sessionRoom(sessionId)).emit('session:trackChange', {
      type: 'TRACK_CHANGE',
      trackId: session.trackId,
      trackTitle: session.trackTitle,
      trackArtist: session.trackArtist,
      trackArtwork: session.trackArtwork,
      trackUri: session.trackUri,
      trackDuration: session.trackDuration,
      positionMs: session.positionMs,
      playing: session.playing,
      sentAt: Date.now(),
    });
    ack({ ok: true, queue: mappedQueue, item: mappedItem });
  });
}
