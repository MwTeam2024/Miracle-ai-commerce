import type { Checkout, PaymentStatus } from "@prisma/client";
import { forMerchant, systemDb } from "../../db.server";
import { saveAiOrder, updateAiOrder, type AiOrderData } from "../agentic/ai-orders.server";
import { classifyOrder, hostOf, utmSourceOf } from "../agentic/attribution";
import { formatMoney } from "../catalog/money";
import { adminFor } from "../merchants/access.server";
import { hashIdentifier } from "../security/crypto.server";
import { canonicalEmail, canonicalPhone } from "../security/identity";
import { adminQuery, type AdminGraphql } from "../shopify/admin.server";
import { gidToId, toGid } from "../shopify/gid";
import { CommerceError } from "./errors";

// Orders that came through our surfaces (spec section 5 of the architecture: attribution).
// Shopify stays the source of truth; we keep the order number, status, totals and the surface it came from.
// The order is matched to our checkout by the hidden note attribute "_miracle_checkout" (cart attribute or
// draft order custom attribute), falling back to "_miracle_cart".

const ATTR_CHECKOUT = "_miracle_checkout";
const ATTR_CART = "_miracle_cart";

// ---------------------------------------------------------------- webhook payload (no personal data kept)

export type ReducedOrder = {
  id: number;
  name: string;
  financial_status: string | null;
  fulfillment_status: string | null;
  total_price: string;
  currency: string;
  cancelled_at: string | null;
  processed_at: string | null;
  updated_at: string | null;
  gateway: string | null;
  refunded: string;
  checkout_ref: string | null;
  cart_ref: string | null;
  phone_hash: string | null;
  email_hash: string | null;
  // Where the buyer came from (AI attribution, agentic/attribution.ts): only the referrer's host name and the
  // landing page's utm_source, never full URLs (they can carry personal data).
  created_at?: string | null;
  source_name?: string | null;
  referrer_host?: string | null;
  utm_source?: string | null;
};

/** Strips an orders/* webhook payload down to what we store; phone and email become hashes. */
export async function reduceOrderPayload(p: any): Promise<ReducedOrder> {
  const attrs: { name?: string; key?: string; value?: string }[] = Array.isArray(p?.note_attributes) ? p.note_attributes : [];
  const attr = (k: string) => attrs.find((a) => (a.name ?? a.key) === k)?.value ?? null;
  const refunded = (Array.isArray(p?.refunds) ? p.refunds : [])
    .flatMap((r: any) => (Array.isArray(r?.transactions) ? r.transactions : []))
    .filter((t: any) => t?.kind === "refund" && t?.status === "success")
    .reduce((sum: number, t: any) => sum + Number(t.amount ?? 0), 0);
  const phone = canonicalPhone(p?.phone ?? p?.customer?.phone ?? p?.shipping_address?.phone ?? p?.billing_address?.phone);
  const email = canonicalEmail(p?.email ?? p?.contact_email ?? p?.customer?.email);
  return {
    id: Number(p?.id),
    name: String(p?.name ?? ""),
    financial_status: p?.financial_status ?? null,
    fulfillment_status: p?.fulfillment_status ?? null,
    total_price: String(p?.current_total_price ?? p?.total_price ?? "0"),
    currency: String(p?.currency ?? "USD"),
    cancelled_at: p?.cancelled_at ?? null,
    processed_at: p?.processed_at ?? null,
    updated_at: p?.updated_at ?? null,
    gateway: Array.isArray(p?.payment_gateway_names) ? (p.payment_gateway_names[0] ?? null) : null,
    refunded: refunded.toFixed(2),
    checkout_ref: attr(ATTR_CHECKOUT),
    cart_ref: attr(ATTR_CART),
    phone_hash: phone ? await hashIdentifier(phone) : null,
    email_hash: email ? await hashIdentifier(email) : null,
    created_at: p?.created_at ?? null,
    source_name: typeof p?.source_name === "string" ? p.source_name.slice(0, 100) : null,
    referrer_host: hostOf(p?.referring_site),
    utm_source: utmSourceOf(p?.landing_site)?.slice(0, 100) ?? null,
  };
}

export function paymentStatusOf(financialStatus: string | null | undefined, cod: boolean): PaymentStatus {
  switch ((financialStatus ?? "").toLowerCase().replace(/ /g, "_")) {
    case "paid":
      return "PAID";
    case "authorized":
      return "AUTHORIZED";
    case "partially_refunded":
      return "PARTIALLY_REFUNDED";
    case "refunded":
      return "REFUNDED";
    case "voided":
      return "VOIDED";
    case "partially_paid":
    case "pending":
    case "expired":
    default:
      return cod ? "COD_PENDING" : "PENDING";
  }
}

async function platformIdFor(platformKey: string | null | undefined) {
  if (!platformKey) return null;
  const p = await systemDb.aiPlatform.findUnique({ where: { key: platformKey }, select: { id: true } });
  return p?.id ?? null;
}

async function findCheckout(merchantId: string, r: Pick<ReducedOrder, "checkout_ref" | "cart_ref">) {
  const db = forMerchant(merchantId);
  if (r.checkout_ref) {
    const c = await db.checkout.findFirst({ where: { id: r.checkout_ref } });
    if (c) return c;
  }
  if (r.cart_ref) {
    return db.checkout.findFirst({ where: { cartId: r.cart_ref }, orderBy: { createdAt: "desc" } });
  }
  return null;
}

async function upsertOrderAndPayment(
  merchantId: string,
  checkout: Checkout | null,
  o: {
    shopifyOrderId: bigint;
    name: string;
    financialStatus: string | null;
    fulfillmentStatus: string | null;
    total: string;
    refunded?: string;
    currency: string;
    cancelledAt?: Date | null;
    processedAt?: Date | null;
    shopifyUpdatedAt?: Date | null;
    gateway?: string | null;
    phoneHash?: string | null;
    emailHash?: string | null;
  },
) {
  const db = forMerchant(merchantId);
  const platformId = await platformIdFor(checkout?.platformKey);
  const existing = await db.order.findFirst({ where: { shopifyOrderId: o.shopifyOrderId }, select: { id: true, shopifyUpdatedAt: true } });
  // Webhooks can arrive out of order: never overwrite newer data with older.
  if (existing?.shopifyUpdatedAt && o.shopifyUpdatedAt && existing.shopifyUpdatedAt > o.shopifyUpdatedAt) return existing.id;

  const data = {
    name: o.name,
    financialStatus: o.financialStatus,
    fulfillmentStatus: o.fulfillmentStatus,
    totalPrice: o.total,
    currency: o.currency,
    ...(o.refunded !== undefined ? { refundedAmount: o.refunded } : {}),
    cancelledAt: o.cancelledAt ?? null,
    processedAt: o.processedAt ?? null,
    shopifyUpdatedAt: o.shopifyUpdatedAt ?? null,
    ...(o.phoneHash ? { buyerPhoneHash: o.phoneHash } : {}),
    ...(o.emailHash ? { buyerEmailHash: o.emailHash } : {}),
  };
  const order = await db.order.upsert({
    where: { merchantId_shopifyOrderId: { merchantId, shopifyOrderId: o.shopifyOrderId } },
    create: {
      merchantId,
      shopifyOrderId: o.shopifyOrderId,
      checkoutId: checkout?.id ?? null,
      platformId,
      channel: checkout?.channel ?? null,
      ...data,
    },
    update: data,
  });

  const cod = checkout?.mode === "COD_DRAFT_ORDER";
  const status = o.cancelledAt && !/paid|refund/i.test(o.financialStatus ?? "") ? "VOIDED" : paymentStatusOf(o.financialStatus, cod);
  const kind = cod ? "COD" : checkout?.mode === "PAYMENT_LINK" ? "PAYMENT_LINK" : "SHOPIFY_CHECKOUT";
  // The checkout's pending transaction becomes the order's transaction.
  const pending = checkout ? await db.paymentTransaction.findFirst({ where: { checkoutId: checkout.id, orderId: null } }) : null;
  if (pending) {
    await db.paymentTransaction.update({
      where: { id: pending.id },
      data: { orderId: order.id, status, amount: o.total, currency: o.currency, gateway: o.gateway ?? null, externalRef: o.shopifyOrderId.toString() },
    });
  } else {
    await db.paymentTransaction.upsert({
      where: { idempotencyKey: `order:${merchantId}:${o.shopifyOrderId}` },
      create: {
        merchantId,
        checkoutId: checkout?.id ?? null,
        orderId: order.id,
        kind,
        status,
        amount: o.total,
        currency: o.currency,
        gateway: o.gateway ?? null,
        externalRef: o.shopifyOrderId.toString(),
        idempotencyKey: `order:${merchantId}:${o.shopifyOrderId}`,
      },
      update: { status, amount: o.total, gateway: o.gateway ?? null },
    });
  }
  if (checkout && checkout.status !== "COMPLETED") {
    await db.checkout.update({ where: { id: checkout.id }, data: { status: "COMPLETED", buyerDataEnc: null, otpHash: null, otpTestCodeEnc: null } });
    if (checkout.cartId) await db.cart.updateMany({ where: { id: checkout.cartId }, data: { status: "CONVERTED" } });
  }
  return order.id;
}

/** COD orders we placed ourselves (no need to wait for the webhook). */
export async function recordOrderFromCheckout(
  checkout: Checkout,
  o: { shopifyOrderGid: string; name: string; financialStatus: string; total: string; currency: string; draftId: string; phoneHash: string | null; emailHash: string | null },
) {
  return upsertOrderAndPayment(checkout.merchantId, checkout, {
    shopifyOrderId: gidToId(o.shopifyOrderGid),
    name: o.name,
    financialStatus: o.financialStatus,
    fulfillmentStatus: null,
    total: o.total,
    currency: o.currency,
    processedAt: new Date(),
    phoneHash: o.phoneHash,
    emailHash: o.emailHash,
  });
}

const aiOrderDataOfWebhook = (r: ReducedOrder): AiOrderData => ({
  shopifyOrderId: BigInt(r.id),
  name: r.name,
  financialStatus: r.financial_status,
  fulfillmentStatus: r.fulfillment_status,
  total: r.total_price,
  refunded: r.refunded,
  currency: r.currency,
  cancelledAt: r.cancelled_at ? new Date(r.cancelled_at) : null,
  processedAt: r.processed_at ? new Date(r.processed_at) : null,
  createdAt: r.created_at ? new Date(r.created_at) : r.processed_at ? new Date(r.processed_at) : null,
  shopifyUpdatedAt: r.updated_at ? new Date(r.updated_at) : null,
});

/**
 * orders/create, orders/updated, orders/cancelled. Orders through our surfaces (our attribute) are copied with
 * their payment; orders from an outside AI app (agentic/ai-orders.server.ts) are copied without; other orders are
 * not stored. checkAttribution: the payload says nothing about AI, ask the Admin API later (job order-attribution).
 */
export async function syncOrderFromWebhook(
  merchantId: string,
  r: ReducedOrder,
): Promise<{ status: "processed" } | { status: "skipped"; reason: string; checkAttribution?: boolean }> {
  const checkout = await findCheckout(merchantId, r);
  const known = await forMerchant(merchantId).order.findFirst({ where: { shopifyOrderId: BigInt(r.id) }, select: { id: true, aiVia: true } });
  if (!checkout && known?.aiVia) {
    await updateAiOrder(merchantId, known.id, aiOrderDataOfWebhook(r));
    return { status: "processed" as const };
  }
  if (!checkout && !known) {
    const ai = classifyOrder({ visits: [{ referrerUrl: r.referrer_host ?? null, utmSource: r.utm_source ?? null }] });
    if (ai) {
      await saveAiOrder(merchantId, aiOrderDataOfWebhook(r), ai);
      return { status: "processed" as const };
    }
    return { status: "skipped" as const, reason: "Not an order from our surfaces", checkAttribution: true };
  }
  await upsertOrderAndPayment(merchantId, checkout, {
    shopifyOrderId: BigInt(r.id),
    name: r.name,
    financialStatus: r.financial_status,
    fulfillmentStatus: r.fulfillment_status,
    total: r.total_price,
    refunded: r.refunded,
    currency: r.currency,
    cancelledAt: r.cancelled_at ? new Date(r.cancelled_at) : null,
    processedAt: r.processed_at ? new Date(r.processed_at) : null,
    shopifyUpdatedAt: r.updated_at ? new Date(r.updated_at) : null,
    gateway: r.gateway,
    phoneHash: r.phone_hash,
    emailHash: r.email_hash,
  });
  return { status: "processed" as const };
}

// ---------------------------------------------------------------- live order status (Admin API)

const ORDER_STATUS = `#graphql
  query OrderStatus($id: ID!) {
    order(id: $id) {
      id
      name
      createdAt
      updatedAt
      cancelledAt
      displayFinancialStatus
      displayFulfillmentStatus
      totalPriceSet { shopMoney { amount currencyCode } }
      totalRefundedSet { shopMoney { amount } }
      lineItems(first: 50) { nodes { title variantTitle quantity } }
      fulfillments(first: 10) {
        displayStatus
        estimatedDeliveryAt
        deliveredAt
        trackingInfo(first: 3) { company number url }
      }
    }
  }`;

export async function refreshOrder(merchantId: string, shopifyOrderId: bigint, admin?: AdminGraphql) {
  const client = admin ?? (await adminFor(merchantId));
  const data = await adminQuery(client, ORDER_STATUS, { id: toGid("Order", shopifyOrderId) });
  const o = data.order;
  if (!o) return null;
  const db = forMerchant(merchantId);
  const row = await db.order.findFirst({ where: { shopifyOrderId }, include: { checkout: true } });
  if (row?.aiVia && !row.checkout) {
    // Order from an outside AI app: status only, no payment rows (those are for our own checkouts).
    await updateAiOrder(merchantId, row.id, {
      shopifyOrderId,
      name: o.name,
      financialStatus: o.displayFinancialStatus,
      fulfillmentStatus: o.displayFulfillmentStatus,
      total: o.totalPriceSet.shopMoney.amount,
      refunded: o.totalRefundedSet?.shopMoney?.amount ?? "0",
      currency: o.totalPriceSet.shopMoney.currencyCode,
      cancelledAt: o.cancelledAt ? new Date(o.cancelledAt) : null,
      processedAt: row.processedAt,
      shopifyUpdatedAt: o.updatedAt ? new Date(o.updatedAt) : null,
    });
  } else if (row) {
    await upsertOrderAndPayment(merchantId, row.checkout, {
      shopifyOrderId,
      name: o.name,
      financialStatus: o.displayFinancialStatus,
      fulfillmentStatus: o.displayFulfillmentStatus,
      total: o.totalPriceSet.shopMoney.amount,
      refunded: o.totalRefundedSet?.shopMoney?.amount ?? "0",
      currency: o.totalPriceSet.shopMoney.currencyCode,
      cancelledAt: o.cancelledAt ? new Date(o.cancelledAt) : null,
      shopifyUpdatedAt: o.updatedAt ? new Date(o.updatedAt) : null,
    });
  }
  return o;
}

export type OrderView = {
  order_name: string;
  store: { id: string; name: string };
  placed_at: string | null;
  payment_status: string | null;
  delivery_status: string | null;
  cancelled: boolean;
  total_text: string;
  refunded_text: string | null;
  items?: { title: string; quantity: number }[];
  tracking?: { status: string | null; company: string | null; number: string | null; url: string | null; estimated_delivery: string | null }[];
};

async function orderView(merchantId: string, shopifyOrderId: bigint, withDetails: boolean): Promise<OrderView> {
  const m = await systemDb.merchant.findUniqueOrThrow({ where: { id: merchantId }, select: { id: true, name: true } });
  const o = await refreshOrder(merchantId, shopifyOrderId);
  if (!o) throw new CommerceError("NOT_FOUND", "The store has no such order.");
  const cur = o.totalPriceSet.shopMoney.currencyCode;
  const refunded = Number(o.totalRefundedSet?.shopMoney?.amount ?? 0);
  const view: OrderView = {
    order_name: o.name,
    store: { id: m.id, name: m.name },
    placed_at: o.createdAt,
    payment_status: o.displayFinancialStatus,
    delivery_status: o.displayFulfillmentStatus,
    cancelled: Boolean(o.cancelledAt),
    total_text: formatMoney(o.totalPriceSet.shopMoney.amount, cur),
    refunded_text: refunded > 0 ? formatMoney(refunded, cur) : null,
    tracking: (o.fulfillments ?? []).map((f: any) => ({
      status: f.displayStatus ?? null,
      company: f.trackingInfo?.[0]?.company ?? null,
      number: f.trackingInfo?.[0]?.number ?? null,
      url: f.trackingInfo?.[0]?.url ?? null,
      estimated_delivery: f.estimatedDeliveryAt ?? f.deliveredAt ?? null,
    })),
  };
  if (withDetails) {
    view.items = (o.lineItems?.nodes ?? []).map((l: any) => ({
      title: l.variantTitle && l.variantTitle !== "Default Title" ? `${l.title} (${l.variantTitle})` : l.title,
      quantity: l.quantity,
    }));
  }
  return view;
}

/**
 * Finds an order placed through our surfaces: by checkout id (same conversation), or by order number plus the
 * buyer's phone or email (checked as hashes). Never reveals addresses or other buyers' data.
 */
export async function findOrder(opts: {
  merchantIds: string[];
  checkoutId?: string | null;
  orderName?: string | null;
  phone?: string | null;
  email?: string | null;
  withDetails?: boolean;
}): Promise<OrderView> {
  if (opts.checkoutId) {
    const c = await systemDb.checkout.findUnique({ where: { id: opts.checkoutId }, select: { id: true, merchantId: true, status: true } });
    if (!c || !opts.merchantIds.includes(c.merchantId)) throw new CommerceError("NOT_FOUND", "No order was found for that checkout.");
    const o = await systemDb.order.findFirst({ where: { checkoutId: c.id, merchantId: c.merchantId } });
    if (!o) {
      throw new CommerceError("NOT_FOUND", c.status === "HANDED_OFF" ? "The order is not placed yet: the buyer has not finished paying." : "No order was found for that checkout.");
    }
    return orderView(c.merchantId, o.shopifyOrderId, Boolean(opts.withDetails));
  }
  const num = String(opts.orderName ?? "").replace(/[^\d]/g, "");
  const phone = canonicalPhone(opts.phone);
  const email = canonicalEmail(opts.email);
  if (!num || (!phone && !email)) {
    throw new CommerceError("INVALID", "Please give the order number and the phone number or email used for the order.", "send order_name with phone or email");
  }
  const hashes = [phone ? await hashIdentifier(phone) : null, email ? await hashIdentifier(email) : null].filter((h): h is string => Boolean(h));
  const o = await systemDb.order.findFirst({
    where: {
      merchantId: { in: opts.merchantIds },
      name: { contains: num }, // stores may use a prefix or suffix ("MW1001", "#1001-IN")
      OR: [{ buyerPhoneHash: { in: hashes } }, { buyerEmailHash: { in: hashes } }],
    },
  });
  if (!o) throw new CommerceError("NOT_FOUND", "No order from this assistant matches that order number and contact.");
  return orderView(o.merchantId, o.shopifyOrderId, Boolean(opts.withDetails));
}
