import { afterEach, describe, expect, it, vi } from "vitest";

import { resetEnvForTests } from "../app/env.server";
import { enqueue } from "../app/modules/jobs/queue.server";

// The job handlers would reach the database: replace them (vi.mock is hoisted above the imports).
const { runJob } = vi.hoisted(() => ({
  runJob: vi.fn(async (..._args: unknown[]) => {}),
}));
vi.mock("../app/modules/jobs/handlers.server", () => ({ runJob }));

const tick = () => new Promise((resolve) => setTimeout(resolve, 20));

describe("jobs without Redis", () => {
  afterEach(() => {
    process.env.NODE_ENV = "test";
    delete process.env.JOBS_INLINE;
    resetEnvForTests();
    runJob.mockClear();
  });

  it("runs the job inside the process outside production", async () => {
    await enqueue("policies-sync", { merchantId: "m1" });
    await tick();
    expect(runJob).toHaveBeenCalledWith("policies-sync", { merchantId: "m1" });
  });

  it("refuses in production unless JOBS_INLINE is on", async () => {
    process.env.NODE_ENV = "production";
    resetEnvForTests();
    await expect(
      enqueue("policies-sync", { merchantId: "m1" }),
    ).rejects.toThrow(/REDIS_URL is required/);
    await tick();
    expect(runJob).not.toHaveBeenCalled();
  });

  it("runs inside the process in production with JOBS_INLINE=true", async () => {
    process.env.NODE_ENV = "production";
    process.env.JOBS_INLINE = "true";
    resetEnvForTests();
    await enqueue("webhook", { eventId: "evt_1" });
    await tick();
    expect(runJob).toHaveBeenCalledWith("webhook", { eventId: "evt_1" });
  });
});
