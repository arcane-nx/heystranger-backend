/**
 * Optional Redis adapter hook for horizontal multi-node Socket.IO scaling.
 * Activates only when REDIS_URL is set and `@socket.io/redis-adapter` + `redis` are installed.
 *
 * @param {import('socket.io').Server} io
 * @param {string} redisUrl
 * @returns {Promise<{ close: () => Promise<void> }>}
 */
async function attachOptionalRedisAdapter(io, redisUrl) {
  if (!redisUrl) {
    return { close: async () => {} };
  }

  let createAdapter;
  let createClient;
  try {
    ({ createAdapter } = require('@socket.io/redis-adapter'));
    ({ createClient } = require('redis'));
  } catch (_err) {
    console.warn(
      'REDIS_URL is set, but "@socket.io/redis-adapter" or "redis" is not installed; running in single-node mode.'
    );
    return { close: async () => {} };
  }

  const pubClient = createClient({ url: redisUrl });
  const subClient = pubClient.duplicate();

  pubClient.on('error', (err) => console.error('Redis pubClient error:', err));
  subClient.on('error', (err) => console.error('Redis subClient error:', err));

  await Promise.all([pubClient.connect(), subClient.connect()]);
  io.adapter(createAdapter(pubClient, subClient));

  return {
    close: async () => {
      await Promise.allSettled([pubClient.quit(), subClient.quit()]);
    },
  };
}

module.exports = { attachOptionalRedisAdapter };
