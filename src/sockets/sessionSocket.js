import ActiveSession from '../models/ActiveSession.js';
import {
  isStillInRoom,
  markHostDisconnected,
  setSessionIo,
} from '../services/sessionLifecycleService.js';
import { verifyToken } from '../utils/jwt.js';
import { registerHostEvents } from './hostEvents.js';
import { registerListenerEvents, removeListenerFromSession } from './listenerEvents.js';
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
    const session = await ActiveSession.findById(sessionId);
    await removeListenerFromSession(io, session, socket.user.id);
  }
}

export function registerSessionSocket(io) {
  setSessionIo(io);
  io.use(authenticate);

  io.on('connection', (socket) => {
    socket.data.role = null;
    socket.data.sessionId = null;

    registerHostEvents(io, socket);
    registerListenerEvents(io, socket);
    safeEvents(socket)('disconnect', () => handleDisconnect(io, socket));
  });
}
