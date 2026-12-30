import type { ActionFunctionArgs } from "react-router";
import { authenticate } from "../shopify.server";
import { loadMerchantByShop } from "../modules/merchants/access.server";
import { handleMcp, mcpNotAllowed, mcpUnavailable } from "../modules/protocols/mcp/server.server";
import { appProxyClientIp, hit, tooManyRequests } from "../modules/security/rate-limit.server";

// https://<store>/apps/miracle-commerce/mcp — the same store MCP server on the store's own domain,
// through the Shopify app proxy (Shopify signs the request; authenticate.public.appProxy checks it).

export const loader = () => mcpNotAllowed();

export const action = async ({ request }: ActionFunctionArgs) => {
  const { session } = await authenticate.public.appProxy(request);
  if (!session) return mcpUnavailable("This store does not use Miracle AI Commerce");
  const ip = appProxyClientIp(request);
  const limit = await hit({ key: `mcp:${ip}`, max: 300, windowSec: 60 });
  if (!limit.ok) return tooManyRequests(limit);
  const merchant = await loadMerchantByShop(session.shop);
  if (!merchant) return mcpUnavailable("This store does not use Miracle AI Commerce");
  // No buyer login on the store's domain: stores that ask for it are shopped through /mcp/store/<shop>.
  return handleMcp(request, { surface: "own_mcp", channel: "MCP", merchantId: merchant.id, ip, buyerLogin: "none" });
};
