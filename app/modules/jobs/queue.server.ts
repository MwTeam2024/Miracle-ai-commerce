import { Queue } from "bullmq";
import { env } from "../../env.server";
import { log } from "../observability/log.server";
import { redisConnection } from "./redis.server";

// Background jobs. With REDIS_URL: BullMQ queue, run by `npm run worker` (retries with backoff).
// Without REDIS_URL (development, or production with JOBS_INLINE=true on a single test instance): the job runs in
// this process right after the response, no retries, and the schedules below run on timers in the web process.

export type JobMap = {
  "full-sync": { merchantId: string };
  "paged-sync": { merchantId: string; syncRunId: string };
  webhook: { eventId: string };
  "connector-checks": { merchantId: string };
  "policies-sync": { merchantId: string };
  "order-refresh": { merchantId: string; shopifyOrderId: string };
  "cod-verify": { merchantId: string; shopifyOrderId: string };
  "billing-sync": { merchantId: string };
  // AI visibility (agentic/): AI app of a new order, scan of recent orders, Shopify Catalog checks of stored products
  "order-attribution": { merchantId: string; shopifyOrderId: string; attempt?: number }; // attempt: 0 = first look
  "ai-orders-scan": { merchantId: string };
  "ai-checks": { merchantId: string };
  // Schedules: fan out per-merchant jobs / clean up
  nightly: Record<string, never>;
  maintenance: Record<string, never>;
};
export type JobName = keyof JobMap;

export const QUEUE_NAME = "commerce";

let queue: Queue | undefined;

export function getQueue(): Queue | undefined {
  const connection = redisConnection();
  if (!connection) return undefined;
  queue ??= new Queue(QUEUE_NAME, { connection });
  return queue;
}

export async function enqueue<K extends JobName>(
  name: K,
  data: JobMap[K],
  opts: { jobId?: string; delayMs?: number } = {},
) {
  const q = getQueue();
  if (!q) {
    if (!inlineJobsAllowed()) throw new Error("REDIS_URL is required in production (or JOBS_INLINE=true on one test instance)");
    setTimeout(async () => {
      try {
        const { runJob } = await import("./handlers.server");
        await runJob(name, data);
      } catch (err) {
        log.error(`inline job ${name} failed`, err);
      }
    }, opts.delayMs ?? 0);
    return;
  }
  await q.add(name, data, {
    jobId: opts.jobId, // same id = same job, BullMQ ignores the duplicate
    delay: opts.delayMs,
    attempts: 5,
    backoff: { type: "exponential", delay: 5000 },
    removeOnComplete: { age: 24 * 3600, count: 1000 },
    removeOnFail: { age: 7 * 24 * 3600 },
  });
}

/** Repeating jobs (called by the worker on start). */
export async function registerSchedules() {
  const q = getQueue();
  if (!q) return;
  await q.upsertJobScheduler("nightly", { pattern: "0 3 * * *", tz: "UTC" }, { name: "nightly", data: {} });
  await q.upsertJobScheduler("maintenance", { every: 15 * 60 * 1000 }, { name: "maintenance", data: {} });
}

declare global {
  // eslint-disable-next-line no-var
  var devSchedulerStarted: boolean | undefined;
}

/** Jobs without Redis: always in development, in production only with JOBS_INLINE=true. */
function inlineJobsAllowed() {
  const e = env();
  return e.NODE_ENV !== "production" || e.JOBS_INLINE;
}

/** No Redis (development, or JOBS_INLINE in production): run the same schedules on timers inside the web process. */
export function ensureDevScheduler() {
  if (globalThis.devSchedulerStarted || redisConnection() || !inlineJobsAllowed()) return;
  if (process.env.NODE_ENV === "test") return;
  globalThis.devSchedulerStarted = true;
  const run = (name: "nightly" | "maintenance") => () => void enqueue(name, {});
  setInterval(run("maintenance"), 15 * 60 * 1000).unref();
  setInterval(run("nightly"), 24 * 3600 * 1000).unref();
  setTimeout(run("maintenance"), 60 * 1000).unref();
}
