import type { Merchant, MerchantSetting, Prisma } from "@prisma/client";
import { systemDb } from "../../db.server";
import { env } from "../../env.server";
import type { AdminGraphql } from "../shopify/admin.server";

// Which merchants a buyer surface may reach, and Admin API access outside a request.

/** Surfaces (AiPlatform keys of kind OWN_SURFACE, plus "api" for our gateway REST clients). */
export type SurfaceKey = "own_widget" | "own_mcp" | "api" | "ucp_agent";

export class MerchantUnavailable extends Error {
  constructor(
    message: string,
    public code: "NOT_FOUND" | "NOT_ACTIVE" | "AI_OFF" | "SURFACE_OFF" | "NO_PLAN",
  ) {
    super(message);
  }
}

export type MerchantWithSettings = Merchant & { settings: MerchantSetting | null };

/** Prisma filter for merchants a surface may show (status, switches, plan). */
export function reachableWhere(surface: SurfaceKey): Prisma.MerchantWhereInput {
  const settings: Prisma.MerchantSettingWhereInput = { aiShoppingEnabled: true };
  if (surface === "own_widget") settings.widgetEnabled = true;
  if (surface === "own_mcp" || surface === "ucp_agent") settings.mcpEnabled = true;
  return {
    status: "ACTIVE",
    settings: { is: settings },
    ...(env().BILLING_REQUIRED ? { billingRecords: { some: { status: "ACTIVE" } } } : {}),
  };
}

/** Checks one merchant for a surface; throws MerchantUnavailable with a reason. */
export function assertReachable(m: MerchantWithSettings | null, surface: SurfaceKey, hasActivePlan = true): MerchantWithSettings {
  if (!m) throw new MerchantUnavailable("Store not found", "NOT_FOUND");
  if (m.status !== "ACTIVE") throw new MerchantUnavailable("This store is not available right now", "NOT_ACTIVE");
  const s = m.settings;
  if (!s || !s.aiShoppingEnabled) throw new MerchantUnavailable("This store has switched off AI shopping", "AI_OFF");
  if (surface === "own_widget" && !s.widgetEnabled) throw new MerchantUnavailable("The store chat is switched off", "SURFACE_OFF");
  if ((surface === "own_mcp" || surface === "ucp_agent") && !s.mcpEnabled) {
    throw new MerchantUnavailable("This store does not take orders through outside AI assistants", "SURFACE_OFF");
  }
  if (env().BILLING_REQUIRED && !hasActivePlan) throw new MerchantUnavailable("This store is not available right now", "NO_PLAN");
  return m;
}

export async function loadMerchant(merchantId: string): Promise<MerchantWithSettings | null> {
  return systemDb.merchant.findUnique({ where: { id: merchantId }, include: { settings: true } });
}

export async function loadMerchantByShop(shop: string): Promise<MerchantWithSettings | null> {
  return systemDb.merchant.findUnique({ where: { shopDomain: shop }, include: { settings: true } });
}

export async function reachableMerchant(merchantId: string, surface: SurfaceKey): Promise<MerchantWithSettings> {
  const m = await loadMerchant(merchantId);
  const plan = env().BILLING_REQUIRED
    ? (await systemDb.billingRecord.count({ where: { merchantId, status: "ACTIVE" } })) > 0
    : true;
  return assertReachable(m, surface, plan);
}

export async function reachableMerchantIds(surface: SurfaceKey): Promise<string[]> {
  const rows = await systemDb.merchant.findMany({ where: reachableWhere(surface), select: { id: true } });
  return rows.map((r) => r.id);
}

/** Thrown when a background job should stop without a retry. */
export class SkipJob extends Error {}

/** Admin API client for a shop outside a request (uses the stored offline token). */
export async function adminFor(merchantId: string): Promise<AdminGraphql> {
  const merchant = await systemDb.merchant.findUnique({
    where: { id: merchantId },
    select: { shopDomain: true, status: true },
  });
  if (!merchant) throw new SkipJob("Merchant no longer exists");
  if (merchant.status === "UNINSTALLED" || merchant.status === "DELETED") {
    throw new SkipJob(`Merchant is ${merchant.status}`);
  }
  const { unauthenticated } = await import("../../shopify.server");
  const { admin } = await unauthenticated.admin(merchant.shopDomain);
  return admin;
}
