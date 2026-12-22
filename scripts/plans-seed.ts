// Loads billing plans into subscription_plans: npm run plans:seed -- prisma/plans.json
// Plans are matched by key; a plan missing from the file is left as it is (set "active": false to retire one).
import "../app/env.server";
import { readFileSync } from "node:fs";
import { z } from "zod";
import { systemDb } from "../app/db.server";

const Plan = z.object({
  key: z.string().regex(/^[a-z0-9_-]{2,40}$/),
  name: z.string().min(2).max(100),
  priceAmount: z.string().regex(/^\d{1,8}(\.\d{1,2})?$/),
  currency: z.string().length(3),
  interval: z.enum(["EVERY_30_DAYS", "ANNUAL"]),
  trialDays: z.number().int().min(0).max(60).default(0),
  features: z.array(z.string().max(120)).max(20).default([]),
  active: z.boolean().default(true),
});
const File = z.object({ plans: z.array(Plan).min(1) });

async function main() {
  const path = process.argv[2];
  if (!path) throw new Error("Usage: npm run plans:seed -- <plans.json>");
  const { plans } = File.parse(JSON.parse(readFileSync(path, "utf8")));
  for (const p of plans) {
    if (p.active && Number(p.priceAmount) <= 0) throw new Error(`Plan ${p.key}: an active plan needs a price above 0`);
    await systemDb.subscriptionPlan.upsert({ where: { key: p.key }, create: p, update: p });
    console.log(`${p.active ? "active  " : "inactive"} ${p.key}: ${p.priceAmount} ${p.currency} / ${p.interval}`);
  }
}

main()
  .catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  })
  .finally(() => systemDb.$disconnect());
