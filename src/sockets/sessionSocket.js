import {
  isStillInRoom,
  markHostDisconnected,
  setSessionIo,
} from '../services/sessionLifecycleService.js';
import { verifyToken } from '../utils/jwt.js';
import { registerHostEvents } from './hostEvents.js';
import { registerListenerEvents, removeListener } from './listenerEvents.js';
import { safeEvents } from './safeEvents.js';

/** Only signed-in people can open a socket. */
function authenticate(socket, next) {
  const token = socket.handshake.auth?.token;
  if (!token) {
    next(new Error('Authentication required'));
    return;
  }
  try {
    const { id, email, name } = verifyToken(token);
    socket.user = { id, email, name };
    next();
  } catch {
    next(new Error('Invalid or expired token'));
  }
}

async function handleDisconnect(io, socket) {
  const { role, sessionId } = socket.data;
  if (!sessionId || isStillInRoom(socket)) return;

  if (role === 'host') {
    await markHostDisconnected(sessionId);
  } else {
    await removeListener(io, sessionId, socket.user.id);
  }
}

export function registerSessionSocket(io) {
  setSessionIo(io);
  io.use(authenticate);

  io.on('connection', (socket) => {
    socket.data.role = null;
    socket.data.sessionId = null;

    const on = safeEvents(socket);
    // → phones measure how far their clock is from the server's, see serverClock.ts
    on('clock:sync', (_payload, ack) => ack({ now: Date.now() }));
    on('disconnect', () => handleDisconnect(io, socket));
    registerHostEvents(io, socket);
    registerListenerEvents(io, socket);
  });
}
