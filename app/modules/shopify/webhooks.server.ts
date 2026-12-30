import { Prisma } from "@prisma/client";
import { forMerchant, systemDb } from "../../db.server";
import { onSubscriptionUpdate } from "../billing/billing.server";
import { finishFullSync, deleteProduct, refreshInventory, refreshProduct } from "../catalog/sync.server";
import { isCodGateway } from "../commerce/cod-verify";
import { reduceOrderPayload, refreshOrder, syncOrderFromWebhook, type ReducedOrder } from "../commerce/orders.server";
import { enqueue } from "../jobs/queue.server";
import { customersDataRequest, customersRedact, shopRedact, uninstallMerchant, updateScopes } from "../merchants/lifecycle.server";
import type { AdminGraphql } from "./admin.server";
import { toGid } from "./gid";

// Webhook intake: verify (done by authenticate.webhook in the route) → store once per webhook id → job.
// Customer-data topics are handled right away and their payload is never stored.
// Order payloads are cut down before storing (storedPayload): no names, addresses, phones or emails.

export type IncomingWebhook = {
  shop: string;
  topic: string;
  webhookId: string;
  apiVersion?: string;
  payload: any;
};

/** "products/update" and "PRODUCTS_UPDATE" → "PRODUCTS_UPDATE" */
export const normalizeTopic = (topic: string) => topic.toUpperCase().replace(/[/.]/g, "_");

const KEEP_PAYLOAD = new Set([
  "PRODUCTS_CREATE",
  "PRODUCTS_UPDATE",
  "PRODUCTS_DELETE",
  "INVENTORY_LEVELS_UPDATE",
  "BULK_OPERATIONS_FINISH",
  "APP_SCOPES_UPDATE",
]);
const ORDER_TOPICS = new Set(["ORDERS_CREATE", "ORDERS_UPDATED", "ORDERS_CANCELLED"]);
/** Shopify fills in the buyer's visits (customerJourneySummary) a little after the order. */
const ATTRIBUTION_DELAY_MS = 5 * 60 * 1000;
const HANDLE_NOW = new Set(["CUSTOMERS_DATA_REQUEST", "CUSTOMERS_REDACT"]);

/** What we store of a payload. Null: nothing (customer-data topics, uninstall, shop/redact). */
export async function storedPayload(topic: string, payload: any): Promise<Prisma.InputJsonValue | null> {
  if (KEEP_PAYLOAD.has(topic)) return payload as Prisma.InputJsonValue;
  if (ORDER_TOPICS.has(topic)) return (await reduceOrderPayload(payload)) as unknown as Prisma.InputJsonValue;
  if (topic === "REFUNDS_CREATE") return { order_id: payload?.order_id ?? null };
  if (topic === "APP_SUBSCRIPTIONS_UPDATE") {
    const s = payload?.app_subscription ?? {};
    return {
      app_subscription: {
        admin_graphql_api_id: s.admin_graphql_api_id ?? null,
        name: s.name ?? null,
        status: s.status ?? null,
        currency: s.currency ?? null,
        price: s.price ?? null,
        created_at: s.created_at ?? null,
      },
    };
  }
  return null;
}

/** The database calls receiveWebhook needs (injectable for tests). */
export type IntakeDeps = {
  findMerchantId(shop: string): Promise<string | null>;
  /** Creates the event row; returns null when this webhook id was received before. */
  createEvent(data: {
    merchantId: string | null;
    shopDomain: string;
    topic: string;
    webhookId: string;
    apiVersion: string | null;
    payload: Prisma.InputJsonValue | typeof Prisma.DbNull;
  }): Promise<{ id: string } | null>;
  findEvent(webhookId: string): Promise<{ id: string; status: string } | null>;
  markEvent(id: string, status: "PROCESSED" | "FAILED", error?: string): Promise<void>;
  enqueue(eventId: string): Promise<void>;
  handleNow(topic: string, merchantId: string | null, webhook: IncomingWebhook): Promise<void>;
};

export type IntakeResult = "queued" | "handled" | "duplicate";

export async function receiveWebhook(webhook: IncomingWebhook, deps: IntakeDeps): Promise<IntakeResult> {
  const topic = normalizeTopic(webhook.topic);
  const now = HANDLE_NOW.has(topic);
  const merchantId = await deps.findMerchantId(webhook.shop);
  const stored = now ? null : await storedPayload(topic, webhook.payload);

  let event = await deps.createEvent({
    merchantId,
    shopDomain: webhook.shop,
    topic,
    webhookId: webhook.webhookId,
    apiVersion: webhook.apiVersion ?? null,
    payload: stored ?? Prisma.DbNull,
  });
  if (!event) {
    // Same webhook id again. Queued topics are retried by the job queue, so stop here.
    // A customer-data request that failed last time is handled again.
    const existing = await deps.findEvent(webhook.webhookId);
    if (!existing || !now || existing.status === "PROCESSED" || existing.status === "SKIPPED") return "duplicate";
    event = existing;
  }

  if (now) {
    try {
      await deps.handleNow(topic, merchantId, webhook);
      await deps.markEvent(event.id, "PROCESSED");
      return "handled";
    } catch (err: any) {
      await deps.markEvent(event.id, "FAILED", String(err?.message ?? err));
      throw err; // 500 → Shopify sends it again
    }
  }
  await deps.enqueue(event.id);
  return "queued";
}

function isUniqueViolation(err: unknown) {
  return (err instanceof Prisma.PrismaClientKnownRequestError || (err as any)?.code) && (err as any).code === "P2002";
}

export function defaultIntakeDeps(): IntakeDeps {
  return {
    async findMerchantId(shop) {
      const m = await systemDb.merchant.findUnique({ where: { shopDomain: shop }, select: { id: true } });
      return m?.id ?? null;
    },
    async createEvent(data) {
      try {
        return await systemDb.webhookEvent.create({ data, select: { id: true } });
      } catch (err) {
        if (isUniqueViolation(err)) return null;
        throw err;
      }
    },
    findEvent: (webhookId) => systemDb.webhookEvent.findUnique({ where: { webhookId }, select: { id: true, status: true } }),
    async markEvent(id, status, error) {
      await systemDb.webhookEvent.update({
        where: { id },
        data: { status, error: error?.slice(0, 1000) ?? null, processedAt: status === "PROCESSED" ? new Date() : null },
      });
    },
    async enqueue(eventId) {
      const { enqueue } = await import("../jobs/queue.server");
      await enqueue("webhook", { eventId }, { jobId: `webhook-${eventId}` });
    },
    async handleNow(topic, merchantId, webhook) {
      if (!merchantId) return; // we hold nothing for an unknown shop
      if (topic === "CUSTOMERS_DATA_REQUEST") await customersDataRequest(merchantId, webhook.payload);
      if (topic === "CUSTOMERS_REDACT") await customersRedact(merchantId, webhook.payload);
    },
  };
}

// ------------------------------------------------------------------ processing (job)

type AdminFor = (merchantId: string) => Promise<AdminGraphql>;

export async function processWebhookEvent(eventId: string, adminFor: AdminFor) {
  const event = await systemDb.webhookEvent.findUnique({ where: { id: eventId } });
  if (!event || event.status === "PROCESSED" || event.status === "SKIPPED") return { status: "done-before" };

  await systemDb.webhookEvent.update({ where: { id: eventId }, data: { attempts: { increment: 1 } } });
  try {
    const result = await dispatch(event.topic, event.merchantId, event.shopDomain, event.payload as any, adminFor);
    if (event.topic === "SHOP_REDACT" && result.status === "processed") {
      return result; // the event row was deleted together with the merchant
    }
    await systemDb.webhookEvent.update({
      where: { id: eventId },
      data: { status: result.status === "skipped" ? "SKIPPED" : "PROCESSED", error: result.reason ?? null, processedAt: new Date() },
    });
    return result;
  } catch (err: any) {
    await systemDb.webhookEvent.updateMany({
      where: { id: eventId },
      data: { status: "FAILED", error: String(err?.message ?? err).slice(0, 1000) },
    });
    throw err; // BullMQ retries
  }
}

type DispatchResult = { status: "processed" | "skipped"; reason?: string };

async function dispatch(
  topic: string,
  merchantId: string | null,
  shop: string,
  payload: any,
  adminFor: AdminFor,
): Promise<DispatchResult> {
  if (!merchantId) return { status: "skipped", reason: "Unknown shop" };

  switch (topic) {
    case "PRODUCTS_CREATE":
    case "PRODUCTS_UPDATE": {
      const gid = payload?.admin_graphql_api_id ?? (payload?.id ? toGid("Product", payload.id) : null);
      if (!gid) return { status: "skipped", reason: "No product id in payload" };
      await refreshProduct(merchantId, gid, await adminFor(merchantId));
      return { status: "processed" };
    }
    case "PRODUCTS_DELETE": {
      if (payload?.id == null) return { status: "skipped", reason: "No product id in payload" };
      await deleteProduct(merchantId, BigInt(payload.id));
      return { status: "processed" };
    }
    case "INVENTORY_LEVELS_UPDATE": {
      if (payload?.inventory_item_id == null) return { status: "skipped", reason: "No inventory item in payload" };
      const r = await refreshInventory(
        merchantId,
        {
          inventoryItemId: BigInt(payload.inventory_item_id),
          locationId: payload.location_id != null ? BigInt(payload.location_id) : null,
          available: typeof payload.available === "number" ? payload.available : null,
        },
        await adminFor(merchantId),
      );
      return r.action === "skipped" ? { status: "skipped", reason: r.reason } : { status: "processed" };
    }
    case "BULK_OPERATIONS_FINISH": {
      const id = payload?.admin_graphql_api_id;
      if (!id) return { status: "skipped", reason: "No bulk operation id" };
      const r = await finishFullSync(merchantId, id, await adminFor(merchantId));
      return r.handled ? { status: "processed" } : { status: "skipped", reason: r.reason };
    }
    case "APP_UNINSTALLED":
      await uninstallMerchant(merchantId, shop);
      return { status: "processed" };
    case "APP_SCOPES_UPDATE":
      await updateScopes(merchantId, payload?.current);
      return { status: "processed" };
    case "SHOP_REDACT": {
      const r = await shopRedact(merchantId, shop);
      return r.deleted ? { status: "processed" } : { status: "skipped", reason: r.reason };
    }
    case "ORDERS_CREATE":
    case "ORDERS_UPDATED":
    case "ORDERS_CANCELLED": {
      const r = payload as ReducedOrder | null;
      if (!r?.id) return { status: "skipped", reason: "No order id in payload" };
      // Cash on Delivery from the store's own checkout: ask the buyer to confirm (cod-verify.server.ts).
      if (topic === "ORDERS_CREATE" && isCodGateway([r.gateway])) {
        await enqueue("cod-verify", { merchantId, shopifyOrderId: String(r.id) }, { jobId: `cod-verify-${r.id}` });
      }
      const out = await syncOrderFromWebhook(merchantId, r);
      if (out.status === "processed") return { status: "processed" };
      // Nothing in the payload about an AI app: in a few minutes ask the Admin API for the app that created the
      // order (agentic checkout) and the buyer's visits, once Shopify has processed them (agentic/ai-orders.server.ts).
      if (topic === "ORDERS_CREATE" && out.checkAttribution) {
        await enqueue("order-attribution", { merchantId, shopifyOrderId: String(r.id) }, { jobId: `order-attribution-${r.id}`, delayMs: ATTRIBUTION_DELAY_MS });
        return { status: "processed" };
      }
      return { status: "skipped", reason: out.reason };
    }
    case "REFUNDS_CREATE": {
      const orderId = payload?.order_id;
      if (orderId == null) return { status: "skipped", reason: "No order id in payload" };
      const known = await forMerchant(merchantId).order.findFirst({ where: { shopifyOrderId: BigInt(orderId) }, select: { id: true } });
      if (!known) return { status: "skipped", reason: "Not an order from our surfaces" };
      await refreshOrder(merchantId, BigInt(orderId), await adminFor(merchantId));
      return { status: "processed" };
    }
    case "APP_SUBSCRIPTIONS_UPDATE": {
      const r = await onSubscriptionUpdate(merchantId, payload);
      return "skipped" in r ? { status: "skipped", reason: r.skipped } : { status: "processed" };
    }
    default:
      return { status: "skipped", reason: `No handler for ${topic}` };
  }
}
