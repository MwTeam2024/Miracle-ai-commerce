// Background worker: runs the BullMQ jobs (product sync, webhooks, connector checks, policies, billing,
// nightly and 15-minute maintenance schedules). Start with `npm run worker` (PM2: ecosystem.config.cjs).
// Needs REDIS_URL. Without Redis (development) the web process runs jobs itself and this worker is not needed.
import { Worker } from "bullmq";
import { env } from "./app/env.server";
import { runJob } from "./app/modules/jobs/handlers.server";
import { QUEUE_NAME, registerSchedules, type JobName } from "./app/modules/jobs/queue.server";
import { redisConnection } from "./app/modules/jobs/redis.server";
import { initMonitoring, log } from "./app/modules/observability/log.server";

async function main() {
  env(); // fail fast on missing settings
  const connection = redisConnection();
  if (!connection) {
    log.error("REDIS_URL is not set: the worker has nothing to do. In development, jobs run inside `npm run dev`.");
    process.exit(1);
  }
  await initMonitoring();

  const worker = new Worker(
    QUEUE_NAME,
    async (job) => {
      const started = Date.now();
      const result = await runJob(job.name as JobName, job.data);
      log.info("job done", { job: job.name, id: job.id, ms: Date.now() - started });
      return result;
    },
    { connection, concurrency: Number(process.env.WORKER_CONCURRENCY ?? 5) },
  );

  worker.on("failed", (job, err) => {
    log.error("job failed", err, { job: job?.name, id: job?.id, attempt: job?.attemptsMade });
  });
  worker.on("error", (err) => log.error("worker error", err));

  await registerSchedules();
  log.info("worker started", { queue: QUEUE_NAME });

  const stop = async (signal: string) => {
    log.info("worker stopping", { signal });
    await worker.close();
    process.exit(0);
  };
  process.on("SIGINT", () => void stop("SIGINT"));
  process.on("SIGTERM", () => void stop("SIGTERM"));
}

main().catch((err) => {
  log.error("worker could not start", err);
  process.exit(1);
});
