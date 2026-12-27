/**
 * Listens to socket events without letting an error escape. An unhandled one
 * would stop the whole server, and every open room with it.
 *
 * Handlers always get a payload object and an `ack` they can call, even when an
 * older app sends neither.
 */
export function safeEvents(socket) {
  return (event, handler) => {
    socket.on(event, async (...args) => {
      const ack = typeof args.at(-1) === 'function' ? args.pop() : () => {};
      try {
        await handler(args[0] ?? {}, ack);
      } catch (error) {
        console.error(`[session] ${event} failed:`, error?.message ?? error);
        ack({ ok: false, error: 'Something went wrong. Please try again.' });
      }
    });
  };
}
