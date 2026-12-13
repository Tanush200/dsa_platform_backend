const logger = require('./logger');
const { sanitizeObjectInPlace } = require('./sanitize');

const RESERVED = new Set(['disconnect', 'disconnecting', 'error']);
const EVENTS_PER_10S = 100;

/**
 * Must be registered before every other `connection` listener. Wraps socket.on so that a
 * malformed or hostile payload can never throw out of a handler and take the process down.
 */
module.exports = function hardenSocket(socket) {
  let windowStart = Date.now();
  let count = 0;
  socket.use((packet, next) => {
    const now = Date.now();
    if (now - windowStart > 10000) { windowStart = now; count = 0; }
    if (++count > EVENTS_PER_10S) return; // silently drop floods
    next();
  });

  const on = socket.on.bind(socket);
  socket.on = (event, handler) => {
    if (RESERVED.has(event)) return on(event, handler);
    return on(event, (data) => {
      const payload = data && typeof data === 'object' && !Array.isArray(data)
        ? sanitizeObjectInPlace(data)
        : {};
      Promise.resolve()
        .then(() => handler(payload))
        .catch((err) => logger.error({ err }, `Socket handler failed: ${event}`));
    });
  };
};
