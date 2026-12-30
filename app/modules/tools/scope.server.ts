import { systemDb } from "../../db.server";
import { CommerceError } from "../commerce/errors";
import { listedMerchantIds } from "../marketplace/stores.server";
import { loadMerchant, MerchantUnavailable, reachableMerchant, reachableMerchantIds } from "../merchants/access.server";
import type { Scope } from "../oauth/oauth";
import type { ToolContext } from "./types";

// Which merchant a tool call may touch. Ids that agents see (product, variant, cart, checkout) are ours,
// so the merchant is always looked up here, never taken from the caller.
// Buyer login (docs/07-customers-oauth.md): the store and the buyer come only from the verified token (ctx.auth).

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

/** Stores a search without a named store covers: our MCP for all stores only searches listed stores. */
export async function searchMerchantIds(ctx: ToolContext): Promise<string[]> {
  if (ctx.merchantId || ctx.surface !== "own_mcp") return allowedMerchantIds(ctx);
  const [reachable, listed] = await Promise.all([reachableMerchantIds(ctx.surface), listedMerchantIds()]);
  const ok = new Set(reachable);
  return listed.filter((id) => ok.has(id));
}

// ---------------------------------------------------------------- buyer login

/**
 * Buyer scopes that work without logging in (guest checkout): a cart and the store's own checkout, which asks
 * for the email and address itself. Logging in adds the buyer's account: saved details at checkout, their orders and
 * profile. AI app directories reject apps that make people sign up before they can buy.
 */
export const GUEST_SCOPES: Scope[] = ["cart:read", "cart:write", "checkout:create"];

/**
 * A tool that acts for a buyer at this store (cart, checkout, orders, profile). With a token: it must be for this
 * store and have the scope. Without one: carts and checkout work as a guest; orders and profile need the buyer to log
 * in to the store first (on our MCP endpoints the AI app shows the login). Surfaces without buyer login (store
 * widget, Buy links, our own backends) are not changed by this.
 */
export async function requireBuyer(merchantId: string | null, ctx: ToolContext, scope: Scope): Promise<void> {
  if (ctx.auth) {
    if (merchantId && ctx.auth.merchantId !== merchantId) {
      const m = await loadMerchant(merchantId);
      const name = m?.name ?? "that store";
      throw new CommerceError(
        "AUTH_REQUIRED",
        `You are logged in to another store. To shop at ${name}, connect again and choose ${name}.`,
        "ask the buyer to connect the app again and pick this store; one login covers one store",
        { reason: "other_store", store: name },
      );
    }
    if (!ctx.auth.scopes.includes(scope)) {
      throw new CommerceError("AUTH_REQUIRED", "The app needs one more permission for this.", `connect again with scope ${scope}`, { reason: "scope", scope });
    }
    return;
  }
  if (!ctx.buyerLogin || GUEST_SCOPES.includes(scope)) return;
  const m = merchantId ? await loadMerchant(merchantId) : null;
  const name = m?.name ?? "the store";
  if (ctx.buyerLogin === "none") {
    throw new CommerceError("DENIED", `${name} asks buyers to log in first, which is not possible here.`, "connect to this store's Miracle AI Commerce MCP URL (/mcp/store/<shop>) to log in");
  }
  throw new CommerceError("AUTH_REQUIRED", `Please log in with your ${m ? `${name} ` : ""}store account first.`, "the app shows a login; after it, call this tool again", {
    reason: "login",
    scope,
  });
}

/**
 * A cart or checkout of a logged-in buyer is theirs only; an anonymous (guest) one is taken over at the buyer's first
 * use. Without a login, a logged-in buyer's cart asks for the login again where the AI app can show it.
 */
async function checkOwner(kind: "cart" | "checkout", row: { id: string; customerId: string | null }, ctx: ToolContext, scope: Scope) {
  const notFound = () =>
    new CommerceError("NOT_FOUND", `That ${kind} was not found.`, kind === "cart" ? "use a cart_id returned by create_cart" : "use a checkout_id returned by create_checkout");
  if (ctx.auth) {
    if (row.customerId && row.customerId !== ctx.auth.customerId) throw notFound();
    if (!row.customerId) {
      if (kind === "cart") await systemDb.cart.update({ where: { id: row.id }, data: { customerId: ctx.auth.customerId } });
      else await systemDb.checkout.update({ where: { id: row.id }, data: { customerId: ctx.auth.customerId } });
    }
    return;
  }
  if (!row.customerId) return;
  if (ctx.buyerLogin === "oauth") {
    throw new CommerceError("AUTH_REQUIRED", `Please log in again to see this ${kind}.`, "the app shows a login; after it, call this tool again", { reason: "login", scope });
  }
  throw notFound();
}

/** The store of a guest checkout (no buyer on it): only the conversation that made it knows its id. */
export async function guestCheckoutMerchant(checkoutId: string, ctx: ToolContext): Promise<string | null> {
  const c = await systemDb.checkout.findUnique({ where: { id: checkoutId }, select: { merchantId: true, customerId: true } });
  if (!c || c.customerId) return null;
  await checkMerchant(c.merchantId, ctx);
  return c.merchantId;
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
export async function variantsByMerchant(variantIds: string[], ctx: ToolContext, scope?: Scope) {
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
  for (const merchantId of out.keys()) {
    await checkMerchant(merchantId, ctx);
    if (scope) await requireBuyer(merchantId, ctx, scope);
  }
  return out;
}

export async function cartScope(cartId: string, ctx: ToolContext, scope: Scope) {
  const c = await systemDb.cart.findUnique({ where: { id: cartId }, select: { id: true, merchantId: true, customerId: true } });
  if (!c) throw new CommerceError("NOT_FOUND", "That cart was not found.", "use a cart_id returned by create_cart");
  await checkMerchant(c.merchantId, ctx);
  await requireBuyer(c.merchantId, ctx, scope);
  await checkOwner("cart", c, ctx, scope);
  return c.merchantId;
}

export async function checkoutScope(checkoutId: string, ctx: ToolContext, scope: Scope) {
  const c = await systemDb.checkout.findUnique({ where: { id: checkoutId }, select: { id: true, merchantId: true, customerId: true } });
  if (!c) throw new CommerceError("NOT_FOUND", "That checkout was not found.", "use a checkout_id returned by create_checkout");
  await checkMerchant(c.merchantId, ctx);
  await requireBuyer(c.merchantId, ctx, scope);
  await checkOwner("checkout", c, ctx, scope);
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
