import { systemDb } from "../../../db.server";
import { hasActivePlan } from "../../billing/billing.server";
import { assertReachable, MerchantUnavailable } from "../../merchants/access.server";
import { authenticateMcp } from "../../oauth/mcp-auth.server";
import { wwwAuthenticate } from "../../oauth/oauth";
import { clientIp, hit, tooManyRequests } from "../../security/rate-limit.server";
import { handleMcp, mcpNotAllowed, mcpOptions, mcpUnauthorized, mcpUnavailable } from "./server.server";

// Our MCP endpoints with buyer login (OAuth): routes mcp.tsx, mcp_.secure.tsx, mcp_.store.$shop.tsx and
// mcp_.store.$shop_.secure.tsx all call these. The store-domain MCP (proxy.mcp.tsx) has no login.

async function limited(request: Request) {
  const ip = clientIp(request);
  const limit = await hit({ key: `mcp:${ip}`, max: 300, windowSec: 60 });
  return limit.ok ? { ip } : tooManyRequests(limit);
}

/** POST /mcp[/secure]: every listed store. A logged-in buyer's cart and checkout stay at the store they logged in to. */
export async function allStoresMcp(request: Request): Promise<Response> {
  if (request.method === "OPTIONS") return mcpOptions();
  if (request.method !== "POST") return mcpNotAllowed();
  const l = await limited(request);
  if (l instanceof Response) return l;
  const a = await authenticateMcp(request);
  if (a instanceof Response) return a;
  return handleMcp(request, { surface: "own_mcp", channel: "MCP", ip: l.ip, auth: a.auth, buyerLogin: "oauth" }, a.info);
}

/** POST /mcp/store/<shop>[/secure]: one store (myshopify domain or the store's own domain). */
export async function storeMcp(request: Request, shopParam: string | undefined): Promise<Response> {
  if (request.method === "OPTIONS") return mcpOptions();
  if (request.method !== "POST") return mcpNotAllowed();
  const l = await limited(request);
  if (l instanceof Response) return l;

  const shop = String(shopParam ?? "").trim().toLowerCase().replace(/^www\./, "");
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
  const a = await authenticateMcp(request);
  if (a instanceof Response) return a;
  if (a.auth && a.auth.merchantId !== merchant!.id) {
    const reason = "The access token is for another store";
    return mcpUnauthorized(wwwAuthenticate(a.info.metadataUrl, { error: "invalid_token", description: reason }), reason);
  }
  return handleMcp(request, { surface: "own_mcp", channel: "MCP", merchantId: merchant!.id, ip: l.ip, auth: a.auth, buyerLogin: "oauth" }, a.info);
}
