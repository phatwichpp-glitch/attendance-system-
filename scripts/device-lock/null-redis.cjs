// No Redis: device-lock and session-store use their in-process fallbacks.
module.exports = { getRedis: () => null, isRedisConfigured: () => false };
