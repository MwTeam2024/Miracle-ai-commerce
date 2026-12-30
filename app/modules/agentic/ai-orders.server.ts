import type { AiOrderVia, Prisma } from "@prisma/client";
import { forMerchant } from "../../db.server";
import { adminQuery, type AdminGraphql } from "../shopify/admin.server";
import { gidToId, toGid } from "../shopify/gid";
import { AI_SOURCES, classifyOrder, type AiSource, type Attribution, type Visit } from "./attribution";

// Orders that came from outside AI apps (Shopify's agentic checkout, or a visit from an AI app), for the AI
// visibility page. Only these orders are copied; other store orders are not stored. No personal data: number,
// totals, status, dates, and which AI app.
//  - orders/create webhook: referring_site / landing_site in the payload (cheap, at once);
//  - otherwise a job a few minutes later asks the Admin API for the app that created the order and the buyer's
//    visits (customerJourneySummary needs the visits to be processed first);
//  - "Scan recent orders": the last 60 days (read_orders reaches 60 days back).

const JOURNEY_FIELDS = `
  id
  name
  createdAt
  updatedAt
  processedAt
  cancelledAt
  sourceName
  displayFinancialStatus
  displayFulfillmentStatus
  app { name }
  currentTotalPriceSet { shopMoney { amount currencyCode } }
  totalRefundedSet { shopMoney { amount } }
  customerJourneySummary {
    ready
    firstVisit { source referrerUrl landingPage utmParameters { source } }
    lastVisit { source referrerUrl landingPage utmParameters { source } }
  }`;

export const ORDER_ATTRIBUTION_QUERY = `#graphql
  query OrderAttribution($id: ID!) {
    order(id: $id) {${JOURNEY_FIELDS}
    }
  }`;

export const RECENT_ORDERS_QUERY = `#graphql
  query RecentOrdersForAttribution($after: String, $query: String) {
    orders(first: 50, after: $after, query: $query, sortKey: CREATED_AT, reverse: true) {
      pageInfo { hasNextPage endCursor }
      nodes {${JOURNEY_FIELDS}
      }
    }
  }`;

type VisitNode = { source?: string | null; referrerUrl?: string | null; landingPage?: string | null; utmParameters?: { source?: string | null } | null } | null;

export type JourneyOrder = {
  id: string;
  name: string;
  createdAt: string;
  updatedAt?: string | null;
  processedAt?: string | null;
  cancelledAt?: string | null;
  sourceName?: string | null;
  displayFinancialStatus?: string | null;
  displayFulfillmentStatus?: string | null;
  app?: { name?: string | null } | null;
  currentTotalPriceSet?: { shopMoney: { amount: string; currencyCode: string } } | null;
  totalRefundedSet?: { shopMoney: { amount: string } } | null;
  customerJourneySummary?: { ready?: boolean | null; firstVisit?: VisitNode; lastVisit?: VisitNode } | null;
};

const toVisit = (v: VisitNode): Visit | null =>
  v ? { source: v.source ?? null, referrerUrl: v.referrerUrl ?? null, landingPage: v.landingPage ?? null, utmSource: v.utmParameters?.source ?? null } : null;

/** AI app of an order read from the Admin API (first visit first: where the buyer found the store). */
export function attributionOf(o: JourneyOrder): Attribution | null {
  const j = o.customerJourneySummary;
  const visits = [toVisit(j?.firstVisit ?? null), toVisit(j?.lastVisit ?? null)].filter((v): v is Visit => Boolean(v));
  return classifyOrder({ appName: o.app?.name ?? null, visits });
}

export type AiOrderData = {
  shopifyOrderId: bigint;
  name: string;
  financialStatus: string | null;
  fulfillmentStatus: string | null;
  total: string;
  refunded: string;
  currency: string;
  cancelledAt: Date | null;
  processedAt: Date | null;
  createdAt: Date | null;
  shopifyUpdatedAt: Date | null;
};

export function aiOrderDataOf(o: JourneyOrder): AiOrderData {
  return {
    shopifyOrderId: gidToId(o.id),
    name: o.name,
    financialStatus: o.displayFinancialStatus ?? null,
    fulfillmentStatus: o.displayFulfillmentStatus ?? null,
    total: o.currentTotalPriceSet?.shopMoney.amount ?? "0",
    refunded: o.totalRefundedSet?.shopMoney.amount ?? "0",
    currency: o.currentTotalPriceSet?.shopMoney.currencyCode ?? "USD",
    cancelledAt: o.cancelledAt ? new Date(o.cancelledAt) : null,
    processedAt: o.processedAt ? new Date(o.processedAt) : null,
    createdAt: o.createdAt ? new Date(o.createdAt) : null,
    shopifyUpdatedAt: o.updatedAt ? new Date(o.updatedAt) : null,
  };
}

/**
 * Saves an order from an outside AI app. An order that came through our own surfaces (it has a checkout) keeps
 * its own attribution and is not touched.
 */
export async function saveAiOrder(merchantId: string, o: AiOrderData, a: Attribution) {
  const db = forMerchant(merchantId);
  const existing = await db.order.findFirst({ where: { shopifyOrderId: o.shopifyOrderId }, select: { id: true, checkoutId: true, aiVia: true, shopifyUpdatedAt: true } });
  if (existing && (existing.checkoutId || !existing.aiVia)) return { saved: false as const, reason: "Order from our own surfaces" };
  const status = {
    name: o.name,
    financialStatus: o.financialStatus,
    fulfillmentStatus: o.fulfillmentStatus,
    totalPrice: o.total,
    refundedAmount: o.refunded,
    currency: o.currency,
    cancelledAt: o.cancelledAt,
    processedAt: o.processedAt,
    shopifyUpdatedAt: o.shopifyUpdatedAt,
  };
  if (existing) {
    // Webhooks can arrive out of order: never overwrite newer data with older.
    if (existing.shopifyUpdatedAt && o.shopifyUpdatedAt && existing.shopifyUpdatedAt > o.shopifyUpdatedAt) return { saved: false as const, reason: "Older update" };
    await db.order.update({ where: { id: existing.id }, data: { ...status, aiSource: a.source, aiVia: a.via as AiOrderVia } });
    return { saved: true as const, id: existing.id };
  }
  const row = await db.order.create({
    data: {
      merchantId,
      shopifyOrderId: o.shopifyOrderId,
      ...status,
      aiSource: a.source,
      aiVia: a.via as AiOrderVia,
      ...(o.createdAt ? { createdAt: o.createdAt } : {}),
    },
    select: { id: true },
  });
  return { saved: true as const, id: row.id };
}

/** Status update (orders/updated, orders/cancelled) for an AI order we already hold. */
export async function updateAiOrder(merchantId: string, id: string, o: Omit<AiOrderData, "createdAt">) {
  const db = forMerchant(merchantId);
  const row = await db.order.findFirst({ where: { id }, select: { shopifyUpdatedAt: true } });
  if (row?.shopifyUpdatedAt && o.shopifyUpdatedAt && row.shopifyUpdatedAt > o.shopifyUpdatedAt) return;
  await db.order.update({
    where: { id },
    data: {
      name: o.name,
      financialStatus: o.financialStatus,
      fulfillmentStatus: o.fulfillmentStatus,
      totalPrice: o.total,
      refundedAmount: o.refunded,
      currency: o.currency,
      cancelledAt: o.cancelledAt,
      processedAt: o.processedAt,
      shopifyUpdatedAt: o.shopifyUpdatedAt,
    },
  });
}

export type AttributeResult =
  | { found: false }
  | { found: true; ai: null; journeyReady: boolean }
  | { found: true; ai: Attribution; saved: boolean };

/** Job "order-attribution": one new order, read from the Admin API a few minutes after it was placed. */
export async function attributeOrder(merchantId: string, shopifyOrderId: bigint, admin: AdminGraphql): Promise<AttributeResult> {
  const data = await adminQuery<{ order: JourneyOrder | null }>(admin, ORDER_ATTRIBUTION_QUERY, { id: toGid("Order", shopifyOrderId) });
  if (!data.order) return { found: false };
  const a = attributionOf(data.order);
  if (!a) return { found: true, ai: null, journeyReady: data.order.customerJourneySummary?.ready !== false };
  const r = await saveAiOrder(merchantId, aiOrderDataOf(data.order), a);
  return { found: true, ai: a, saved: r.saved };
}

/**
 * Shopify links the buyer's visits to an order some time after the order (customerJourneySummary.ready is false
 * until then; on the development store still after 5 minutes). Until then the job looks again after these waits.
 */
export const ATTRIBUTION_RETRY_MS = [30 * 60_000, 2 * 3600_000, 12 * 3600_000];

/** The wait before looking at the order again (attempt 0 = the first look), or null: nothing left to wait for. */
export function attributionRetryDelay(result: AttributeResult, attempt: number): number | null {
  if (!result.found || result.ai || result.journeyReady) return null;
  return ATTRIBUTION_RETRY_MS[attempt] ?? null;
}

export const SCAN_DAYS = 60;
const SCAN_MAX_PAGES = 20; // 1000 orders

/** Job "ai-orders-scan": the store's orders of the last 60 days, newest first. */
export async function scanRecentOrders(merchantId: string, admin: AdminGraphql, now = new Date()) {
  const since = new Date(now.getTime() - SCAN_DAYS * 24 * 3600 * 1000);
  let after: string | null = null;
  let scanned = 0;
  let found = 0;
  for (let page = 0; page < SCAN_MAX_PAGES; page++) {
    const data: { orders: { pageInfo: { hasNextPage: boolean; endCursor: string | null }; nodes: JourneyOrder[] } } = await adminQuery(
      admin,
      RECENT_ORDERS_QUERY,
      { after, query: `created_at:>=${since.toISOString().slice(0, 10)}` },
    );
    for (const o of data.orders.nodes) {
      scanned++;
      const a = attributionOf(o);
      if (!a) continue;
      const r = await saveAiOrder(merchantId, aiOrderDataOf(o), a);
      if (r.saved) found++;
    }
    if (!data.orders.pageInfo.hasNextPage) break;
    after = data.orders.pageInfo.endCursor;
  }
  await forMerchant(merchantId).merchantSetting.update({ where: { merchantId }, data: { aiOrdersScannedAt: now } });
  return { scanned, found };
}

// ---------------------------------------------------------------- report

export type AiSalesRow = { source: AiSource | string; name: string; orders: number; agentic: number; referral: number; revenue: number };

export type AiSalesReport = {
  days: number;
  currency: string;
  rows: AiSalesRow[];
  totalOrders: number;
  totalRevenue: number;
  /** Orders through our own surfaces (chat widget, MCP, links), same period. */
  ourOrders: number;
  ourRevenue: number;
  scannedAt: string | null;
};

export async function aiSalesReport(merchant: { id: string; currency: string | null }, days = 30, now = new Date()): Promise<AiSalesReport> {
  const db = forMerchant(merchant.id);
  const since = new Date(now.getTime() - days * 24 * 3600 * 1000);
  const [groups, ours, settings] = await Promise.all([
    db.order.groupBy({
      by: ["aiSource", "aiVia"],
      where: { aiSource: { not: null }, createdAt: { gte: since }, cancelledAt: null },
      _count: { _all: true },
      _sum: { totalPrice: true, refundedAmount: true },
    }),
    db.order.aggregate({ where: { aiVia: null, createdAt: { gte: since }, cancelledAt: null }, _count: { _all: true }, _sum: { totalPrice: true, refundedAmount: true } }),
    db.merchantSetting.findFirst({ select: { aiOrdersScannedAt: true } }),
  ]);
  const net = (s: { totalPrice: Prisma.Decimal | null; refundedAmount: Prisma.Decimal | null }) => Number(s.totalPrice ?? 0) - Number(s.refundedAmount ?? 0);
  const bySource = new Map<string, AiSalesRow>();
  for (const g of groups) {
    const key = g.aiSource as string;
    const row = bySource.get(key) ?? { source: key, name: AI_SOURCES[key as AiSource] ?? key, orders: 0, agentic: 0, referral: 0, revenue: 0 };
    row.orders += g._count._all;
    if (g.aiVia === "AGENTIC_CHECKOUT") row.agentic += g._count._all;
    else row.referral += g._count._all;
    row.revenue += net(g._sum);
    bySource.set(key, row);
  }
  const rows = [...bySource.values()].map((r) => ({ ...r, revenue: Math.round(r.revenue * 100) / 100 })).sort((a, b) => b.revenue - a.revenue || b.orders - a.orders);
  return {
    days,
    currency: merchant.currency ?? "USD",
    rows,
    totalOrders: rows.reduce((s, r) => s + r.orders, 0),
    totalRevenue: Math.round(rows.reduce((s, r) => s + r.revenue, 0) * 100) / 100,
    ourOrders: ours._count._all,
    ourRevenue: Math.round(net(ours._sum) * 100) / 100,
    scannedAt: settings?.aiOrdersScannedAt?.toISOString() ?? null,
  };
}
