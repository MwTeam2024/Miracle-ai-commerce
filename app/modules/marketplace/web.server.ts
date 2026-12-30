import { systemDb } from "../../db.server";
import { createCart } from "../commerce/cart.server";
import { createCheckout } from "../commerce/checkout.server";
import { isCommerceError } from "../commerce/errors";
import { safeReturnPath } from "../customers/customer-auth";
import {
  accountProfile,
  anyWebCustomerId,
  CustomerLoginUnavailable,
  ensureBrowserKey,
  startCustomerLogin,
  webBuyer,
  webLogout,
} from "../customers/customer-login.server";
import { MerchantUnavailable } from "../merchants/access.server";
import { log } from "../observability/log.server";
import { fromOurSite } from "../oauth/origins.server";
import { clientIp, hit } from "../security/rate-limit.server";
import { htmlResponse, marketplaceHtml, messagePageHtml, storePageHtml } from "./pages";
import { listStores, PAGE_SIZE, storeBySlug, storeProducts, storeSummary } from "./stores.server";

// Our own store pages: the marketplace (/stores), a store (/stores/<slug>) and the merchant's link (/s/<slug>).
// Browsing is open. Buying goes to the store's own Shopify checkout, as a guest or logged in with the buyer's account
// at that store (optional; it fills in their details). Sessions are per store (one browser cookie finds them).

const pageNo = (raw: string | null) => Math.max(1, Math.min(Number.parseInt(raw ?? "1", 10) || 1, 100));
const see = (location: string, setCookie?: string | null) =>
  new Response(null, { status: 303, headers: { Location: location, "Cache-Control": "no-store", ...(setCookie ? { "Set-Cookie": setCookie } : {}) } });

async function limited(request: Request, key: string, max: number) {
  const r = await hit({ key: `${key}:${clientIp(request)}`, max, windowSec: 60 });
  return r.ok ? null : htmlResponse(messagePageHtml("Too many requests", "Please wait a minute and try again."), { status: 429 });
}

function unavailable(err: unknown) {
  if (err instanceof MerchantUnavailable) {
    return htmlResponse(messagePageHtml("Store not available", err.message, undefined, { href: "/stores", label: "All stores" }), {
      status: err.code === "NOT_FOUND" ? 404 : 403,
    });
  }
  throw err;
}

/** Forms post only from our own pages (the cookie is SameSite=Lax as well). */
const sameOrigin = fromOurSite;

export async function marketplacePage(request: Request) {
  const tooMany = await limited(request, "stores", 120);
  if (tooMany) return tooMany;
  const url = new URL(request.url);
  const query = url.searchParams.get("q")?.trim().slice(0, 80) || null;
  const page = pageNo(url.searchParams.get("page"));
  const { stores, hasMore } = await listStores({ query, limit: 24, offset: (page - 1) * 24 });
  return htmlResponse(marketplaceHtml({ stores, query, page, hasMore }), { cacheSeconds: query ? 0 : 60 });
}

export async function storePage(request: Request, slug: string | undefined, dedicated: boolean) {
  const tooMany = await limited(request, "store-page", 120);
  if (tooMany) return tooMany;
  try {
    const m = await storeBySlug(slug);
    const url = new URL(request.url);
    const query = url.searchParams.get("q")?.trim().slice(0, 200) || null;
    const page = pageNo(url.searchParams.get("page"));
    const store = storeSummary(m);
    const [result, buyer] = await Promise.all([storeProducts(m.id, { query, page, limit: PAGE_SIZE }), webBuyer(request, m.id)]);
    const profile = buyer ? await accountProfile(buyer.accountId) : null;
    const msg = url.searchParams.get("msg");
    return htmlResponse(
      storePageHtml({
        store,
        basePath: dedicated ? `/s/${store.slug}` : `/stores/${store.slug}`,
        products: result.products,
        query,
        page: result.page,
        hasMore: result.hasMore,
        buyer: buyer ? { name: profile?.name ?? null, email: profile?.email ?? null } : null,
        message: msg === "loggedout" ? { text: "You are logged out." } : null,
        dedicated,
      }),
    );
  } catch (err) {
    return unavailable(err);
  }
}

/** GET /stores/<slug>/login?return=<our path>: the store's Shopify customer login. */
export async function storeLogin(request: Request, slug: string | undefined) {
  const tooMany = await limited(request, "store-login", 20);
  if (tooMany) return tooMany;
  try {
    const m = await storeBySlug(slug);
    const back = safeReturnPath(new URL(request.url).searchParams.get("return"), `/stores/${m.slug}`);
    const browser = ensureBrowserKey(request);
    try {
      const url = await startCustomerLogin(m.id, browser.key, { purpose: "WEB", returnTo: back, linkCustomerId: await anyWebCustomerId(request) });
      return new Response(null, { status: 302, headers: { Location: url, "Cache-Control": "no-store", ...(browser.setCookie ? { "Set-Cookie": browser.setCookie } : {}) } });
    } catch (err) {
      if (err instanceof CustomerLoginUnavailable) {
        return htmlResponse(messagePageHtml(`${m.name} login is not available`, err.message, undefined, { href: back, label: "Back to the store" }), { status: 503 });
      }
      throw err;
    }
  } catch (err) {
    return unavailable(err);
  }
}

/** POST /stores/<slug>/logout */
export async function storeLogout(request: Request, slug: string | undefined) {
  if (!sameOrigin(request)) return htmlResponse(messagePageHtml("Not allowed", "Use the button on the store page."), { status: 403 });
  try {
    const m = await storeBySlug(slug);
    await webLogout(request, m.id);
    const form = await request.formData();
    const back = safeReturnPath(String(form.get("return") ?? ""), `/stores/${m.slug}`);
    return see(`${back}${back.includes("?") ? "&" : "?"}msg=loggedout`);
  } catch (err) {
    return unavailable(err);
  }
}

/** POST /stores/<slug>/buy: cart -> the store's Shopify checkout (the buyer pays and confirms there). */
export async function storeBuy(request: Request, slug: string | undefined) {
  if (!sameOrigin(request)) return htmlResponse(messagePageHtml("Not allowed", "Use the Buy button on the store page."), { status: 403 });
  const tooMany = await limited(request, "store-buy", 10);
  if (tooMany) return tooMany;
  try {
    const m = await storeBySlug(slug);
    const form = await request.formData();
    const back = safeReturnPath(String(form.get("return") ?? ""), `/stores/${m.slug}`);
    const buyer = await webBuyer(request, m.id);
    const variantId = String(form.get("variant") ?? "");
    const qty = Math.max(1, Math.min(Number.parseInt(String(form.get("qty") ?? "1"), 10) || 1, 5));
    const variant = /^[\w-]{3,80}$/.test(variantId)
      ? await systemDb.productVariant.findUnique({ where: { id: variantId }, select: { merchantId: true } })
      : null;
    if (!variant || variant.merchantId !== m.id) {
      return htmlResponse(messagePageHtml("Item not found", "That item is not sold by this store.", undefined, { href: back, label: "Back to the store" }), { status: 404 });
    }
    try {
      const cart = await createCart({ merchantId: m.id, lines: [{ variantId, quantity: qty }], platformKey: "marketplace", customerId: buyer?.customerId ?? null });
      const checkout = await createCheckout({
        ctx: { platformKey: "marketplace", channel: "LINK", merchantId: m.id },
        cartId: cart.cart_id,
        method: "online",
        buyerConfirmed: true, // the buyer pressed Buy on our page; they pay and confirm on Shopify's checkout
        customer: buyer ? { customerId: buyer.customerId, sessionId: buyer.sessionId } : null,
      });
      if (!checkout.checkout_url) throw new Error("No checkout URL");
      return see(checkout.checkout_url);
    } catch (err) {
      if (isCommerceError(err)) {
        return htmlResponse(messagePageHtml("Could not start checkout", err.publicMessage, undefined, { href: back, label: "Back to the store" }), { status: 409 });
      }
      log.error("store page buy failed", err, { store: m.id });
      return htmlResponse(messagePageHtml("Something went wrong", "Please try again in a minute.", undefined, { href: back, label: "Back to the store" }), { status: 500 });
    }
  } catch (err) {
    return unavailable(err);
  }
}
