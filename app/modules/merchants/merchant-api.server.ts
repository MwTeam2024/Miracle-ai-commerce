import type { Merchant, MerchantSetting } from "@prisma/client";
import { z } from "zod";
import { systemDb } from "../../db.server";
import { mcpUrl, siteUrl } from "../../env.server";
import { buyerLoginReadiness } from "../customers/customer-login.server";
import { auditMerchantAction, requireMerchant } from "../dashboard/merchant.server";
import { merchantMetrics } from "../dashboard/metrics.server";
import { jsonResponse } from "../gateway/auth.server";
import { checkStoreProfile, saveStoreProfile } from "../marketplace/store-profile.server";
import { slugFromShop } from "../marketplace/slug";
import { apiOrigin, siteOrigin } from "../oauth/origins.server";
import { revokeBuyerAccess } from "./lifecycle.server";

// Merchant API (/api/merchant/*): the store owner's own store, from our merchant dashboard or their tools.
// Auth: the Shopify session token App Bridge gives the embedded app (Authorization: Bearer <token>), checked by the
// Shopify library like every admin page. A merchant only ever sees the store the token is for.

export type ApiMerchant = Merchant & { settings: MerchantSetting | null };

function merchantCors(request: Request): Record<string, string> {
  const site = siteOrigin(request);
  if (request.headers.get("origin") !== site || site === apiOrigin(request)) return {};
  return {
    "Access-Control-Allow-Origin": site,
    "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type",
    "Access-Control-Max-Age": "600",
    Vary: "Origin",
  };
}

export const merchantJson = (request: Request, body: unknown, status = 200) =>
  jsonResponse(body, status, { "Cache-Control": "no-store", ...merchantCors(request) });

const apiError = (request: Request, status: number, code: string, message: string, extra: Record<string, unknown> = {}) =>
  merchantJson(request, { error: { code, message, ...extra } }, status);

/** Runs a merchant API call for the store behind the session token. OPTIONS answers the CORS preflight. */
export async function merchantApi(request: Request, run: (merchant: ApiMerchant) => Promise<Response>): Promise<Response> {
  if (request.method === "OPTIONS") {
    const headers = merchantCors(request);
    return new Response(null, { status: Object.keys(headers).length ? 204 : 403, headers });
  }
  if (!/^Bearer\s+\S+$/i.test(request.headers.get("authorization") ?? "")) {
    return apiError(request, 401, "UNAUTHORIZED", "Send the Shopify session token: Authorization: Bearer <token>");
  }
  let merchant: ApiMerchant | null;
  try {
    ({ merchant } = await requireMerchant(request));
  } catch (err) {
    if (err instanceof Response) return apiError(request, 401, "UNAUTHORIZED", "The session token is not valid or has expired");
    throw err;
  }
  if (!merchant || merchant.status === "UNINSTALLED" || merchant.status === "DELETED") {
    return apiError(request, 404, "NOT_FOUND", "This store is not registered with Miracle AI Commerce");
  }
  return run(merchant);
}

/** The store in the URL must be the token's store. */
export function sameStore(request: Request, merchant: ApiMerchant, id: string | undefined): Response | null {
  return id === merchant.id ? null : apiError(request, 404, "NOT_FOUND", "No such store");
}

export async function storeView(m: ApiMerchant) {
  const slug = m.slug ?? slugFromShop(m.shopDomain);
  const s = m.settings;
  return {
    id: m.id,
    shop_domain: m.shopDomain,
    name: m.name,
    status: m.status,
    ai_shopping: Boolean(s?.aiShoppingEnabled),
    listed: m.isListed,
    slug,
    description: m.description ?? null,
    logo_url: m.logoUrl ?? null,
    currency: m.currency ?? null,
    country: m.country ?? null,
    page_url: `${siteUrl()}/stores/${slug}`,
    own_link: `${siteUrl()}/s/${slug}`,
    mcp_url: `${mcpUrl()}/mcp/store/${m.shopDomain}`,
    surfaces: {
      store_chat: Boolean(s?.widgetEnabled),
      ai_apps: Boolean(s?.mcpEnabled),
      payment_links: Boolean(s?.onlinePaymentEnabled),
      cash_on_delivery: Boolean(s?.codEnabled),
    },
    buyer_login: await buyerLoginReadiness(m.shopDomain),
    installed_at: m.installedAt.toISOString(),
  };
}

// ---------------------------------------------------------------- settings

const SettingsBody = z
  .object({
    slug: z.string().max(63).optional(),
    is_listed: z.boolean().optional(),
    description: z.string().max(300).optional(),
    logo_url: z.string().max(500).optional(),
    store_chat: z.boolean().optional(),
    ai_apps: z.boolean().optional(),
    payment_links: z.boolean().optional(),
  })
  .strict();

export async function updateSettings(request: Request, m: ApiMerchant): Promise<Response> {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return apiError(request, 400, "INVALID_INPUT", "Send a JSON object");
  }
  const parsed = SettingsBody.safeParse(body);
  if (!parsed.success) {
    return apiError(request, 400, "INVALID_INPUT", "Some fields are not valid", { fields: parsed.error.issues.map((i) => i.path.join(".") || i.message) });
  }
  const v = parsed.data;
  const changed: string[] = [];
  if (v.slug !== undefined || v.is_listed !== undefined || v.description !== undefined || v.logo_url !== undefined) {
    const profile = await checkStoreProfile(m, {
      slug: v.slug ?? m.slug ?? slugFromShop(m.shopDomain),
      isListed: v.is_listed ?? m.isListed,
      description: v.description ?? m.description ?? "",
      logoUrl: v.logo_url ?? m.logoUrl ?? "",
    });
    if (Object.keys(profile.errors).length) return apiError(request, 400, "INVALID", "Some fields are not valid", { fields: profile.errors });
    if (!(await saveStoreProfile(m.id, profile.data))) {
      return apiError(request, 400, "INVALID", "Some fields are not valid", { fields: { slug: "Another store already uses this address." } });
    }
    changed.push(...["slug", "is_listed", "description", "logo_url"].filter((k) => k in v));
  }
  const surfaces = {
    ...(v.store_chat !== undefined ? { widgetEnabled: v.store_chat } : {}),
    ...(v.ai_apps !== undefined ? { mcpEnabled: v.ai_apps } : {}),
    ...(v.payment_links !== undefined ? { onlinePaymentEnabled: v.payment_links } : {}),
  };
  if (Object.keys(surfaces).length) {
    await systemDb.merchantSetting.updateMany({ where: { merchantId: m.id }, data: surfaces });
    changed.push(...["store_chat", "ai_apps", "payment_links"].filter((k) => k in v));
  }
  if (changed.length) await auditMerchantAction(m.id, "settings.update", { changed, via: "api" });
  return merchantJson(request, { store: await storeView((await loadMerchant(m.id))!) });
}

const loadMerchant = (id: string) => systemDb.merchant.findUnique({ where: { id }, include: { settings: true } });

// ---------------------------------------------------------------- AI shopping on / off, disconnect

export async function setAiShopping(request: Request, m: ApiMerchant, on: boolean): Promise<Response> {
  await systemDb.merchantSetting.updateMany({ where: { merchantId: m.id }, data: { aiShoppingEnabled: on } });
  await auditMerchantAction(m.id, on ? "ai_shopping.enable" : "ai_shopping.disable", { via: "api" });
  return merchantJson(request, { store: await storeView((await loadMerchant(m.id))!) });
}

/**
 * Disconnects the store from AI shopping: every surface off, hidden from the store list, every buyer login and AI
 * app connection ended. The Shopify app stays installed (uninstalling it in Shopify admin removes the data).
 */
export async function disconnectStore(request: Request, m: ApiMerchant): Promise<Response> {
  const now = new Date();
  await systemDb.$transaction([
    systemDb.merchantSetting.updateMany({ where: { merchantId: m.id }, data: { aiShoppingEnabled: false } }),
    systemDb.merchant.update({ where: { id: m.id }, data: { isListed: false } }),
    ...revokeBuyerAccess(m.id, now),
  ]);
  await auditMerchantAction(m.id, "store.disconnect", { via: "api" });
  return merchantJson(request, {
    disconnected: true,
    store: await storeView((await loadMerchant(m.id))!),
    note: "AI shopping is off, the store is hidden and every buyer login ended. Uninstall the app in Shopify admin to remove the store's data.",
  });
}

// ---------------------------------------------------------------- analytics

export async function analytics(request: Request, m: ApiMerchant): Promise<Response> {
  const raw = Number.parseInt(new URL(request.url).searchParams.get("days") ?? "30", 10);
  const days = Number.isFinite(raw) ? Math.min(Math.max(raw, 1), 90) : 30;
  const x = await merchantMetrics(m, days);
  return merchantJson(request, {
    store_id: m.id,
    days: x.days,
    products: { synced: x.products, shown_to_ai: x.shown },
    ai: { product_searches: x.discovery, products_shown: x.impressions, connected_buyers: x.buyers, active_ai_connections: x.aiConnections },
    sales: { carts: x.carts, checkouts: x.checkouts, orders: x.orders, revenue: x.revenue, currency: x.currency, by_channel: x.byChannel },
  });
}
