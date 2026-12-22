import { env } from "../../env.server";
import { redisClient } from "../jobs/redis.server";

// Fixed-window rate limits. With Redis: shared by all processes. Without Redis (development): per process.

export type Limit = { key: string; max: number; windowSec: number };
export type LimitResult = { ok: boolean; remaining: number; retryAfterSec: number };

const memory = new Map<string, { count: number; resetAt: number }>();

export async function hit(limit: Limit): Promise<LimitResult> {
  const now = Date.now();
  const windowMs = limit.windowSec * 1000;
  const bucket = Math.floor(now / windowMs);
  const key = `rl:${limit.key}:${bucket}`;
  const resetAt = (bucket + 1) * windowMs;

  const redis = redisClient();
  let count: number | null = null;
  if (redis) {
    try {
      const tx = await redis.multi().incr(key).pexpire(key, windowMs + 1000).exec();
      count = Number(tx?.[0]?.[1] ?? 1);
    } catch {
      // Redis is down: count in this process instead, so requests stay limited (/healthz reports Redis).
    }
  }
  if (count === null) {
    if (memory.size > 50_000) {
      for (const [k, v] of memory) if (v.resetAt <= now) memory.delete(k);
    }
    const cur = memory.get(key);
    count = (cur?.count ?? 0) + 1;
    memory.set(key, { count, resetAt });
  }
  return {
    ok: count <= limit.max,
    remaining: Math.max(0, limit.max - count),
    retryAfterSec: Math.max(1, Math.ceil((resetAt - now) / 1000)),
  };
}

/** Checks several limits; the first one that is over wins. */
export async function hitAll(limits: Limit[]): Promise<LimitResult> {
  let last: LimitResult = { ok: true, remaining: Infinity, retryAfterSec: 0 };
  for (const l of limits) {
    const r = await hit(l);
    if (!r.ok) return r;
    last = r.remaining < last.remaining ? r : last;
  }
  return last;
}

/**
 * Client address for per-IP limits. Only a header that the proxy in front of the app overwrites can be trusted:
 * CLIENT_IP_HEADER (default x-real-ip, set by Nginx in docs/06-deploy.md; cf-connecting-ip behind Cloudflare).
 * In development (Cloudflare tunnel of `shopify app dev`) cf-connecting-ip and X-Forwarded-For are used too.
 * Shopify app proxy requests come from Shopify, so per-store limits matter more there.
 */
export function clientIp(request: Request): string {
  const e = env();
  let ip = request.headers.get(e.CLIENT_IP_HEADER);
  if (!ip && e.NODE_ENV !== "production") {
    ip = request.headers.get("cf-connecting-ip") ?? request.headers.get("x-forwarded-for")?.split(",")[0] ?? null;
  }
  return (ip ?? "unknown").trim().slice(0, 64) || "unknown";
}

/**
 * Buyer address on a Shopify app proxy request. Call it only after authenticate.public.appProxy accepted the
 * request: Shopify connects from its own servers and puts the buyer's address first in X-Forwarded-For
 * (shopify.dev, "Authenticate app proxies"); Nginx appends Shopify's address after it.
 */
export function appProxyClientIp(request: Request): string {
  const first = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  return first ? first.slice(0, 64) : clientIp(request);
}

export function tooManyRequests(r: LimitResult, body: unknown = { error: "Too many requests. Please wait a moment." }) {
  return new Response(JSON.stringify(body), {
    status: 429,
    headers: { "Content-Type": "application/json", "Retry-After": String(r.retryAfterSec) },
  });
}
