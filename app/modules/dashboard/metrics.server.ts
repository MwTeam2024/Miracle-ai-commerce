import { forMerchant, systemDb } from "../../db.server";
import { formatMoney } from "../catalog/money";
import { WEB_CLIENT_ID } from "../oauth/oauth";

// What AI shopping did for one store (admin Overview page and GET /api/merchant/analytics). Orders here are the
// ones through our own surfaces (aiVia null); orders from outside AI apps are on the AI visibility page.

const DISCOVERY_TOOLS = ["search_products", "recommend_products", "get_product_details", "compare_products"];

export type MerchantMetrics = {
  days: number;
  products: number;
  shown: number;
  discovery: number;
  impressions: number;
  carts: number;
  checkouts: number;
  orders: number;
  revenue: number;
  currency: string;
  revenueText: string;
  byChannel: { channel: string; count: number }[];
  buyers: number;
  aiConnections: number;
};

export async function merchantMetrics(merchant: { id: string; currency: string | null }, days = 30): Promise<MerchantMetrics> {
  const db = forMerchant(merchant.id);
  const since = new Date(Date.now() - days * 24 * 3600 * 1000);
  const live = { deletedAt: null };
  const [products, shown, discovery, impressionRows, carts, checkouts, orders, revenue, byChannel, buyers, aiConnections] = await Promise.all([
    db.product.count({ where: live }),
    db.product.count({ where: { ...live, available: true, excluded: false, publishedOnline: true, status: "ACTIVE" } }),
    db.agentAction.count({ where: { toolName: { in: DISCOVERY_TOOLS }, status: "OK", createdAt: { gte: since } } }),
    systemDb.$queryRaw<{ n: bigint | null }[]>`
      SELECT coalesce(sum((output->>'impressions')::int), 0)::bigint AS n FROM "agent_actions"
      WHERE "merchantId" = ${merchant.id} AND "createdAt" >= ${since} AND output->>'impressions' IS NOT NULL`,
    db.cart.count({ where: { createdAt: { gte: since } } }),
    db.checkout.count({ where: { createdAt: { gte: since } } }),
    db.order.count({ where: { aiVia: null, createdAt: { gte: since }, cancelledAt: null } }),
    db.order.aggregate({ where: { aiVia: null, createdAt: { gte: since }, cancelledAt: null }, _sum: { totalPrice: true, refundedAmount: true } }),
    db.order.groupBy({ by: ["channel"], where: { aiVia: null, createdAt: { gte: since }, cancelledAt: null }, _count: { _all: true } }),
    db.storeCustomerAccount.count({}),
    db.storeConnection.count({ where: { status: "ACTIVE", clientId: { not: WEB_CLIENT_ID } } }),
  ]);
  const currency = merchant.currency ?? "USD";
  const net = Number(revenue._sum.totalPrice ?? 0) - Number(revenue._sum.refundedAmount ?? 0);
  return {
    days,
    products,
    shown,
    discovery,
    impressions: Number(impressionRows[0]?.n ?? 0),
    carts,
    checkouts,
    orders,
    revenue: Math.round(net * 100) / 100,
    currency,
    revenueText: formatMoney(net, currency),
    byChannel: byChannel.map((c) => ({ channel: c.channel ?? "UNKNOWN", count: c._count._all })),
    buyers,
    aiConnections,
  };
}
