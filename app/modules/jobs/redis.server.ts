import { Redis } from "ioredis";

// Redis settings from REDIS_URL (redis://user:pass@host:6379/0, rediss:// for TLS).
// BullMQ makes its own connections from redisConnection(); redisClient() is shared for rate limits and health checks.

export function redisConnection() {
  const url = process.env.REDIS_URL;
  if (!url) return undefined;
  const u = new URL(url);
  return {
    host: u.hostname,
    port: Number(u.port || 6379),
    username: u.username || undefined,
    password: u.password ? decodeURIComponent(u.password) : undefined,
    db: u.pathname.length > 1 ? Number(u.pathname.slice(1)) : undefined,
    tls: u.protocol === "rediss:" ? {} : undefined,
    maxRetriesPerRequest: null,
  };
}

declare global {
  // eslint-disable-next-line no-var
  var redisGlobal: Redis | null | undefined;
}

export function redisClient(): Redis | null {
  if (globalThis.redisGlobal !== undefined) return globalThis.redisGlobal;
  const conn = redisConnection();
  globalThis.redisGlobal = conn ? new Redis({ ...conn, maxRetriesPerRequest: 2, enableOfflineQueue: false, lazyConnect: false }) : null;
  globalThis.redisGlobal?.on("error", () => {
    /* reported by health checks; ioredis reconnects by itself */
  });
  return globalThis.redisGlobal;
}
