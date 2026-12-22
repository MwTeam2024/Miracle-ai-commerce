import { systemDb } from "../../db.server";
import { deleteExpiredConversations } from "../agent/conversations.server";
import { syncSubscriptions } from "../billing/billing.server";
import { runPagedSync, startFullSync } from "../catalog/sync.server";
import { expireCheckouts } from "../commerce/checkout.server";
import { maintainCodVerifications, startCodVerification } from "../commerce/cod-verify.server";
import { refreshOrder } from "../commerce/orders.server";
import { runConnectorChecks } from "../connectors/checks.server";
import { adminFor, SkipJob } from "../merchants/access.server";
import { syncPolicies } from "../merchants/policies.server";
import { log } from "../observability/log.server";
import { processWebhookEvent } from "../shopify/webhooks.server";
import { enqueue, type JobMap, type JobName } from "./queue.server";

export { SkipJob };

const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;

// How long we keep operational rows (personal data is never in them; see SECURITY in docs/06-deploy.md).
export const RETENTION = {
  webhookEventsDays: 30,
  agentActionsDays: 90,
  inventorySnapshotsDays: 30,
  auditLogsDays: 365,
};

export async function runJob<K extends JobName>(name: K, data: JobMap[K]): Promise<unknown> {
  try {
    switch (name) {
      case "full-sync": {
        const { merchantId } = data as JobMap["full-sync"];
        return await startFullSync(merchantId, await adminFor(merchantId));
      }
      case "paged-sync": {
        const { merchantId, syncRunId } = data as JobMap["paged-sync"];
        return await runPagedSync(merchantId, syncRunId, await adminFor(merchantId));
      }
      case "webhook": {
        const { eventId } = data as JobMap["webhook"];
        return await processWebhookEvent(eventId, adminFor);
      }
      case "connector-checks": {
        const { merchantId } = data as JobMap["connector-checks"];
        return await runConnectorChecks(merchantId);
      }
      case "policies-sync": {
        const { merchantId } = data as JobMap["policies-sync"];
        return await syncPolicies(merchantId, await adminFor(merchantId));
      }
      case "order-refresh": {
        const { merchantId, shopifyOrderId } = data as JobMap["order-refresh"];
        return await refreshOrder(merchantId, BigInt(shopifyOrderId), await adminFor(merchantId));
      }
      case "cod-verify": {
        const { merchantId, shopifyOrderId } = data as JobMap["cod-verify"];
        return await startCodVerification(merchantId, shopifyOrderId, await adminFor(merchantId));
      }
      case "billing-sync": {
        const { merchantId } = data as JobMap["billing-sync"];
        return await syncSubscriptions(merchantId, await adminFor(merchantId));
      }
      case "nightly":
        return await nightly();
      case "maintenance":
        return await maintenance();
      default:
        throw new SkipJob(`Unknown job ${String(name)}`);
    }
  } catch (err) {
    if (err instanceof SkipJob) {
      log.warn(`job ${name} skipped`, { reason: err.message });
      return { skipped: err.message };
    }
    throw err;
  }
}

/** Once a day: catch up anything webhooks missed (full sync), refresh policies, billing and platform status. */
export async function nightly() {
  const merchants = await systemDb.merchant.findMany({ where: { status: "ACTIVE" }, select: { id: true } });
  const day = new Date().toISOString().slice(0, 10);
  let syncs = 0;
  for (const m of merchants) {
    const last = await systemDb.syncRun.findFirst({
      where: { merchantId: m.id, kind: "FULL" },
      orderBy: { startedAt: "desc" },
      select: { status: true, startedAt: true },
    });
    const age = last ? Date.now() - last.startedAt.getTime() : Infinity;
    const running = last && (last.status === "RUNNING" || last.status === "PROCESSING") && age < 6 * HOUR;
    if (!running && age > 20 * HOUR) {
      await enqueue("full-sync", { merchantId: m.id }, { jobId: `full-sync-${m.id}-${day}` });
      syncs++;
    }
    await enqueue("policies-sync", { merchantId: m.id }, { jobId: `policies-${m.id}-${day}` });
    await enqueue("billing-sync", { merchantId: m.id }, { jobId: `billing-${m.id}-${day}` });
    // After the sync had time to finish, so the catalogue numbers are fresh.
    await enqueue("connector-checks", { merchantId: m.id }, { jobId: `connectors-${m.id}-${day}`, delayMs: 30 * 60 * 1000 });
  }
  return { merchants: merchants.length, syncs };
}

/** Every 15 minutes: expire checkouts, carts and conversations; prune old operational rows. */
export async function maintenance() {
  const now = Date.now();
  const before = (days: number) => new Date(now - days * DAY);
  const checkouts = await expireCheckouts();
  const cod = await maintainCodVerifications().catch((err) => {
    log.warn("COD confirmation maintenance failed", { error: String(err) });
    return { codExpired: 0, codStarted: 0 };
  });
  const conversations = await deleteExpiredConversations();
  const carts = await systemDb.cart.updateMany({
    where: { status: { in: ["OPEN", "CHECKOUT_CREATED"] }, expiresAt: { lt: new Date(now) } },
    data: { status: "EXPIRED" },
  });
  const sessions = await systemDb.commerceSession.updateMany({
    where: { status: "OPEN", expiresAt: { lt: new Date(now) } },
    data: { status: "EXPIRED" },
  });
  const webhooks = await systemDb.webhookEvent.deleteMany({
    where: { receivedAt: { lt: before(RETENTION.webhookEventsDays) }, status: { in: ["PROCESSED", "SKIPPED", "FAILED"] } },
  });
  const actions = await systemDb.agentAction.deleteMany({ where: { createdAt: { lt: before(RETENTION.agentActionsDays) } } });
  const snapshots = await systemDb.inventorySnapshot.deleteMany({ where: { capturedAt: { lt: before(RETENTION.inventorySnapshotsDays) } } });
  const audits = await systemDb.auditLog.deleteMany({ where: { createdAt: { lt: before(RETENTION.auditLogsDays) } } });
  // Uninstalled shops whose shop/redact never came (Shopify sends it 48 hours after uninstall): delete after 30 days.
  const stale = await systemDb.merchant.findMany({
    where: { status: "UNINSTALLED", dataDeleteAfter: { lt: before(28) } },
    select: { id: true, shopDomain: true },
  });
  for (const m of stale) {
    await systemDb.merchant.delete({ where: { id: m.id } });
    await systemDb.auditLog.create({ data: { actorType: "SYSTEM", action: "merchant.purge", targetType: "shop", targetId: m.shopDomain } });
  }
  return {
    ...checkouts,
    ...cod,
    conversations,
    carts: carts.count,
    sessions: sessions.count,
    webhooks: webhooks.count,
    actions: actions.count,
    snapshots: snapshots.count,
    audits: audits.count,
    purged: stale.length,
  };
}
