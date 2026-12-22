import { systemDb } from "../../db.server";
import { CommerceError } from "../commerce/errors";
import { MerchantUnavailable, reachableMerchant, reachableMerchantIds } from "../merchants/access.server";
import type { ToolContext } from "./types";

// Which merchant a tool call may touch. Ids that agents see (product, variant, cart, checkout) are ours,
// so the merchant is always looked up here, never taken from the caller.

function denied(err: unknown): never {
  if (err instanceof MerchantUnavailable) throw new CommerceError("DENIED", err.message);
  throw err;
}

export async function allowedMerchantIds(ctx: ToolContext): Promise<string[]> {
  if (ctx.merchantId) {
    await reachableMerchant(ctx.merchantId, ctx.surface).catch(denied);
    return [ctx.merchantId];
  }
  return reachableMerchantIds(ctx.surface);
}

/** The merchant behind an id must be the fixed store (if any) and reachable for this surface. */
export async function checkMerchant(merchantId: string, ctx: ToolContext) {
  if (ctx.merchantId && ctx.merchantId !== merchantId) {
    throw new CommerceError("NOT_FOUND", "That item is not from this store.", "use ids returned by this store's tools");
  }
  await reachableMerchant(merchantId, ctx.surface).catch(denied);
  return merchantId;
}

export async function productScope(productId: string, ctx: ToolContext) {
  const p = await systemDb.product.findUnique({ where: { id: productId }, select: { id: true, merchantId: true } });
  if (!p) throw new CommerceError("NOT_FOUND", "That product was not found.", "use a product_id returned by search_products");
  await checkMerchant(p.merchantId, ctx);
  return p;
}

/** Groups variant ids by merchant (create_cart with items from several stores makes one cart per store). */
export async function variantsByMerchant(variantIds: string[], ctx: ToolContext) {
  const rows = await systemDb.productVariant.findMany({ where: { id: { in: [...new Set(variantIds)] } }, select: { id: true, merchantId: true } });
  const found = new Set(rows.map((r) => r.id));
  const missing = variantIds.filter((id) => !found.has(id));
  if (missing.length) {
    throw new CommerceError("NOT_FOUND", "Some items were not found.", `unknown variant_id: ${missing.slice(0, 3).join(", ")}; use variant_id values from search_products or get_product_details`);
  }
  const out = new Map<string, string[]>();
  for (const r of rows) {
    const list = out.get(r.merchantId) ?? [];
    list.push(r.id);
    out.set(r.merchantId, list);
  }
  for (const merchantId of out.keys()) await checkMerchant(merchantId, ctx);
  return out;
}

export async function cartScope(cartId: string, ctx: ToolContext) {
  const c = await systemDb.cart.findUnique({ where: { id: cartId }, select: { id: true, merchantId: true } });
  if (!c) throw new CommerceError("NOT_FOUND", "That cart was not found.", "use a cart_id returned by create_cart");
  await checkMerchant(c.merchantId, ctx);
  return c.merchantId;
}

export async function checkoutScope(checkoutId: string, ctx: ToolContext) {
  const c = await systemDb.checkout.findUnique({ where: { id: checkoutId }, select: { id: true, merchantId: true } });
  if (!c) throw new CommerceError("NOT_FOUND", "That checkout was not found.", "use a checkout_id returned by create_checkout");
  await checkMerchant(c.merchantId, ctx);
  return c.merchantId;
}

/** A store named by the caller: our store id, its myshopify domain or its primary domain. */
export async function resolveStore(store: string | undefined | null, ctx: ToolContext): Promise<string | null> {
  if (ctx.merchantId) return ctx.merchantId;
  const s = String(store ?? "").trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "");
  if (!s) return null;
  const m = await systemDb.merchant.findFirst({
    where: { OR: [{ id: store!.trim() }, { shopDomain: s }, { primaryDomain: s }, { primaryDomain: s.replace(/^www\./, "") }] },
    select: { id: true },
  });
  if (!m) throw new CommerceError("NOT_FOUND", "That store is not connected to this assistant.", "leave store empty to search every connected store");
  await checkMerchant(m.id, ctx);
  return m.id;
}
