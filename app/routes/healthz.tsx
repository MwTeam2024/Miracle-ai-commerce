import { systemDb } from "../db.server";
import { jsonResponse } from "../modules/gateway/auth.server";
import { redisClient } from "../modules/jobs/redis.server";

// GET /healthz — for the load balancer and uptime checks. 200 when the database (and Redis, if set) answer.

export const loader = async () => {
  const checks: Record<string, "ok" | "down" | "not_configured"> = {};
  try {
    await systemDb.$queryRaw`SELECT 1`;
    checks.database = "ok";
  } catch {
    checks.database = "down";
  }
  const redis = redisClient();
  if (!redis) checks.redis = "not_configured";
  else {
    try {
      checks.redis = (await Promise.race([redis.ping(), new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), 2000))])) === "PONG" ? "ok" : "down";
    } catch {
      checks.redis = "down";
    }
  }
  const ok = Object.values(checks).every((v) => v !== "down");
  return jsonResponse({ ok, checks, time: new Date().toISOString() }, ok ? 200 : 503);
};
