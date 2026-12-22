import type { ActionFunctionArgs } from "react-router";
import { systemDb } from "../db.server";
import { assertReachable, MerchantUnavailable } from "../modules/merchants/access.server";
import { hasActivePlan } from "../modules/billing/billing.server";
import { handleMcp, mcpNotAllowed, mcpOptions, mcpUnavailable } from "../modules/protocols/mcp/server.server";
import { clientIp, hit, tooManyRequests } from "../modules/security/rate-limit.server";

// POST /mcp/store/<shop> — MCP server for one store (shop = xyz.myshopify.com or the store's own domain).

export const loader = () => mcpNotAllowed();

export const action = async ({ request, params }: ActionFunctionArgs) => {
  if (request.method === "OPTIONS") return mcpOptions();
  if (request.method !== "POST") return mcpNotAllowed();
  const ip = clientIp(request);
  const limit = await hit({ key: `mcp:${ip}`, max: 300, windowSec: 60 });
  if (!limit.ok) return tooManyRequests(limit);

  const shop = String(params.shop ?? "").trim().toLowerCase().replace(/^www\./, "");
  if (!/^[a-z0-9.-]{3,255}$/.test(shop)) return mcpUnavailable("Store not found");
  const merchant = await systemDb.merchant.findFirst({
    where: { OR: [{ shopDomain: shop }, { primaryDomain: shop }, { primaryDomain: `www.${shop}` }] },
    include: { settings: true },
  });
  try {
    assertReachable(merchant, "own_mcp", merchant ? await hasActivePlan(merchant.id) : false);
  } catch (err) {
    if (err instanceof MerchantUnavailable) return mcpUnavailable(err.message, err.code === "NOT_FOUND" ? 404 : 403);
    throw err;
  }
  return handleMcp(request, { surface: "own_mcp", channel: "MCP", merchantId: merchant!.id, ip });
};
