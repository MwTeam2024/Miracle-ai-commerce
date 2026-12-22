// Records the status of OUR OWN directory listings (ChatGPT app, Claude connector), which every merchant's
// platform status depends on. Run by the team when OpenAI or Anthropic answers:
//   npm run submission -- list
//   npm run submission -- set chatgpt SUBMITTED "app directory" "reference or note"
//   npm run submission -- set claude APPROVED "connector directory"
import "../app/env.server";
import type { SubmissionStatus } from "@prisma/client";
import { systemDb } from "../app/db.server";
import { ensurePlatformRows } from "../app/modules/connectors/checks.server";

const STATUSES: SubmissionStatus[] = ["DRAFT", "SUBMITTED", "IN_REVIEW", "APPROVED", "REJECTED", "WITHDRAWN"];

async function main() {
  const [cmd, platformKey, status, kind, note] = process.argv.slice(2);
  await ensurePlatformRows();
  if (cmd === "list" || !cmd) {
    const rows = await systemDb.platformSubmission.findMany({
      where: { merchantId: null },
      include: { platform: { select: { key: true } } },
      orderBy: { updatedAt: "desc" },
    });
    if (!rows.length) console.log("No submissions recorded.");
    for (const r of rows) console.log(`${r.platform.key.padEnd(16)} ${r.status.padEnd(10)} ${r.kind}  ${r.reference ?? ""}  ${r.updatedAt.toISOString()}`);
    return;
  }
  if (cmd !== "set" || !platformKey || !status) throw new Error('Usage: set <platform> <STATUS> ["kind"] ["reference"]');
  if (!STATUSES.includes(status as SubmissionStatus)) throw new Error(`Status must be one of ${STATUSES.join(", ")}`);
  const platform = await systemDb.aiPlatform.findUnique({ where: { key: platformKey } });
  if (!platform) throw new Error(`Unknown platform ${platformKey}`);
  const existing = await systemDb.platformSubmission.findFirst({ where: { platformId: platform.id, merchantId: null }, orderBy: { updatedAt: "desc" } });
  const now = new Date();
  const data = {
    status: status as SubmissionStatus,
    kind: kind || existing?.kind || "directory_listing",
    reference: note ?? existing?.reference ?? null,
    submittedAt: status === "SUBMITTED" ? now : (existing?.submittedAt ?? null),
    decidedAt: ["APPROVED", "REJECTED"].includes(status) ? now : (existing?.decidedAt ?? null),
  };
  if (existing) await systemDb.platformSubmission.update({ where: { id: existing.id }, data });
  else await systemDb.platformSubmission.create({ data: { platformId: platform.id, merchantId: null, ...data } });
  await systemDb.auditLog.create({ data: { actorType: "SYSTEM", action: "submission.set", targetType: "platform", targetId: platformKey, metadata: { status } } });
  console.log(`${platformKey}: ${status}. Merchant statuses update with the next connector check (nightly, or "Check again").`);
}

main()
  .catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  })
  .finally(() => systemDb.$disconnect());
