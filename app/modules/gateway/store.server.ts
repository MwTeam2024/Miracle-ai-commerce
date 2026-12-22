import { systemDb } from "../../db.server";
import { jsonResponse } from "./auth.server";

/** Optional "X-Store: <shop>.myshopify.com" (or the store's own domain) → merchant id; no header → null (all stores). */
export async function storeFromRequest(request: Request): Promise<string | null | Response> {
  const raw = request.headers.get("x-store")?.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "");
  if (!raw) return null;
  const domain = raw.replace(/^www\./, "");
  const m = await systemDb.merchant.findFirst({
    where: { OR: [{ shopDomain: domain }, { primaryDomain: domain }, { primaryDomain: `www.${domain}` }] },
    select: { id: true },
  });
  if (!m) return jsonResponse({ error: { code: "NOT_FOUND", message: "That store is not connected" } }, 404);
  return m.id;
}
