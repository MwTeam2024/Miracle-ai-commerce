import { systemDb, forMerchant } from "../../../db.server";
import { env } from "../../../env.server";
import { hasActivePlan } from "../../billing/billing.server";
import { liveCheckVariants } from "../../catalog/live.server";
import { productUrl } from "../../catalog/search.server";
import { assertReachable, type MerchantWithSettings } from "../../merchants/access.server";
import { executeTool } from "../../tools/registry.server";
import type { ToolContext } from "../../tools/types";
import type { AiPageInput, BuyPageInput } from "./aipage";

// Data and checkout for the AI page (see aipage.ts). The page counts as an "outside AI assistant" surface: the
// merchant's switch "AI shopping" and "outside AI assistants" (mcpEnabled) both apply. Carts and checkouts go through
// the same tools as the MCP server (validation, live price check, rate limits, audit), with channel LINK.

export const AI_PAGE_SIZE = 100; // products per page
const MAX_VARIANTS = 20; // per product on the page

/** Products the AI page may show: the same rules as search (active, on the Online Store, not hidden, in stock). */
const SHOWN = { deletedAt: null, status: "ACTIVE", excluded: false, publishedOnline: true, available: true } as const;

/** Store for /ai/<shop>: the myshopify domain or the store's own domain. Throws MerchantUnavailable. */
export async function aiPageMerchant(shopParam: string | undefined): Promise<MerchantWithSettings> {
  const shop = String(shopParam ?? "").trim().toLowerCase().replace(/^www\./, "");
  const merchant = /^[a-z0-9.-]{3,255}$/.test(shop)
    ? await systemDb.merchant.findFirst({
        where: { OR: [{ shopDomain: shop }, { primaryDomain: shop }, { primaryDomain: `www.${shop}` }] },
        include: { settings: true },
      })
    : null;
  return assertReachable(merchant, "own_mcp", merchant ? await hasActivePlan(merchant.id) : false);
}

/** https://<app>/ai/<shop>: absolute, because AI assistants pass the links on to the buyer. */
export function aiPageUrl(m: { shopDomain: string }, request: Request) {
  const origin = (env().SHOPIFY_APP_URL || new URL(request.url).origin).replace(/\/$/, "");
  return `${origin}/ai/${m.shopDomain}`;
}

export function storeUrlOf(m: { primaryDomain: string | null; shopDomain: string }) {
  return `https://${m.primaryDomain ?? m.shopDomain}`;
}

/** The AI page always ends on the store's own checkout (always on; onlinePaymentEnabled is about payment links). */
export function paymentOf(m: MerchantWithSettings) {
  return { online: true, cod: Boolean(m.settings?.codEnabled) };
}

export async function aiPageData(m: MerchantWithSettings, page: number, pageUrl: string): Promise<AiPageInput> {
  const db = forMerchant(m.id);
  const total = await db.product.count({ where: SHOWN });
  const pages = Math.max(1, Math.ceil(total / AI_PAGE_SIZE));
  const current = Math.min(page, pages);
  const rows = await db.product.findMany({
    where: SHOWN,
    orderBy: [{ productType: "asc" }, { title: "asc" }],
    skip: (current - 1) * AI_PAGE_SIZE,
    take: AI_PAGE_SIZE,
    include: {
      variants: { where: { availableForSale: true }, orderBy: { position: "asc" }, take: MAX_VARIANTS },
    },
  });
  return {
    storeName: m.name,
    storeUrl: storeUrlOf(m),
    currency: m.currency ?? rows[0]?.currency ?? "USD",
    pageUrl,
    page: current,
    pages,
    total,
    payment: paymentOf(m),
    products: rows
      .filter((p) => p.variants.length)
      .map((p) => ({
        title: p.title,
        vendor: p.vendor,
        productType: p.productType,
        descriptionText: p.descriptionText,
        url: productUrl({ onlineStoreUrl: p.onlineStoreUrl, handle: p.handle, primaryDomain: m.primaryDomain, shopDomain: m.shopDomain }),
        minPrice: p.minPrice,
        maxPrice: p.maxPrice,
        variants: p.variants.map((v) => ({ id: v.id, title: v.title, price: v.price, inventoryQuantity: v.inventoryQuantity })),
      })),
  };
}

export type BuyCheck =
  | { ok: true; view: Omit<BuyPageInput, "qty" | "actionUrl" | "backUrl" | "error"> }
  | { ok: false; status: number; title: string; message: string };

/** Live check of one variant for the buy page (price and stock from Shopify, not our copy). */
export async function buyCheck(m: MerchantWithSettings, variantId: string): Promise<BuyCheck> {
  const notSold = { ok: false as const, status: 404, title: "Item not found", message: "This item is not sold here." };
  if (!/^[a-z0-9]{10,40}$/i.test(variantId)) return notSold;
  const row = await forMerchant(m.id).productVariant.findFirst({
    where: { id: variantId },
    include: { product: { select: { title: true, featuredImageUrl: true } } },
  });
  if (!row) return notSold;
  const live = (await liveCheckVariants(m.id, [variantId])).get(variantId);
  if (!live || live.missing) return { ok: false, status: 410, title: "No longer available", message: `${row.product.title} is no longer sold.` };
  if (!live.available) return { ok: false, status: 409, title: "Out of stock", message: `${row.product.title} is out of stock right now.` };
  const pay = paymentOf(m);
  return {
    ok: true,
    view: {
      storeName: m.name,
      currency: live.currency,
      productTitle: row.product.title,
      variantTitle: row.title,
      price: live.price,
      imageUrl: row.imageUrl ?? row.product.featuredImageUrl,
      method: "online",
      cod: pay.cod,
    },
  };
}

/**
 * The buyer pressed the button on the buy page (they saw the item, price and quantity): create the cart and the
 * checkout through our tools and return where to send the buyer.
 */
export async function startCheckout(
  m: MerchantWithSettings,
  variantId: string,
  qty: number,
  ip: string,
): Promise<{ ok: true; url: string } | { ok: false; message: string }> {
  const ctx: ToolContext = { surface: "own_mcp", channel: "LINK", merchantId: m.id, ip, actor: "ai-page" };
  const cart = await executeTool("create_cart", { lines: [{ variant_id: variantId, quantity: qty }] }, ctx);
  if (!cart.ok) return { ok: false, message: cart.error.message };
  const cartId = (cart.data as { carts?: { cart_id?: string }[] } | null)?.carts?.[0]?.cart_id;
  if (!cartId) return { ok: false, message: "The cart could not be created. Please try again." };

  const checkout = await executeTool("create_checkout", { cart_id: cartId, payment_method: "online", buyer_confirmed: true }, ctx);
  if (!checkout.ok) return { ok: false, message: checkout.error.message };
  const url = (checkout.data as { checkout_url?: string } | null)?.checkout_url;
  if (typeof url !== "string" || !url.startsWith("https://")) return { ok: false, message: "The store did not return a checkout page. Please try again." };
  return { ok: true, url };
}
