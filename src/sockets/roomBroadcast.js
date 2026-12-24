import { mapListeners, mapQueue } from '../models/ActiveSession.js';
import { sessionRoom } from '../services/sessionLifecycleService.js';

export function emitListenersUpdate(io, sessionId, session) {
  const listeners = mapListeners(session.listeners);
  const listenerCount = listeners.length;
  io.to(sessionRoom(sessionId)).emit('session:listeners', {
    type: 'LISTENERS_UPDATED',
    listenerCount,
    listeners,
  });
  io.to(sessionRoom(sessionId)).emit('session:listenerCount', {
    type: 'LISTENERS_UPDATED',
    listenerCount,
  });
}

export function emitQueueUpdated(io, sessionId, queueOrSession) {
  const queue = Array.isArray(queueOrSession)
    ? queueOrSession
    : mapQueue(queueOrSession?.queue);
  io.to(sessionRoom(sessionId)).emit('session:queueUpdated', {
    type: 'QUEUE_UPDATED',
    queue,
  });
}
