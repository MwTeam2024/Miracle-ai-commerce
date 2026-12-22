import { systemDb, forMerchant } from "../../../db.server";
import { env } from "../../../env.server";
import { hasActivePlan } from "../../billing/billing.server";
import { liveCheckVariants } from "../../catalog/live.server";
import { productUrl } from "../../catalog/search.server";
import { assertReachable, type MerchantWithSettings } from "../../merchants/access.server";
import { log } from "../../observability/log.server";
import { codAvailableFor } from "../../payments/otp.server";
import { discoverUcp } from "../ucp/client.server";
import { variantName, type AiPageInput } from "./aipage";
import { trustedPermalink } from "./checkout-link";

// Data for the AI page (see aipage.ts) and its Buy links (see checkout-link.ts). The page counts as an "outside AI
// assistant" surface: the merchant's switch "AI shopping" and "outside AI assistants" (mcpEnabled) both apply.
// A Buy link creates nothing here: it sends the buyer to the store's own checkout permalink.

export const AI_PAGE_SIZE = 100; // products per page
const MAX_VARIANTS = 20; // per product on the page

/** Products shown to AI: the same rules as search (active, on the Online Store, not hidden); the page also needs stock. */
const LISTED = { deletedAt: null, status: "ACTIVE", excluded: false, publishedOnline: true } as const;
const SHOWN = { ...LISTED, available: true } as const;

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

/**
 * Cash on Delivery on the AI page: the same rules as create_checkout (switch on, Indian store, and a way to send the
 * code: an SMS provider, or test codes on a development store).
 */
export function codOffered(m: MerchantWithSettings) {
  const s = m.settings;
  return Boolean(s?.codEnabled) && (!m.country || m.country === "IN") && codAvailableFor(s?.codOtpMode ?? "sms", m.isDevStore);
}

/** Test codes: no SMS, the store owner reads the code in the app (development stores only). */
export function codTestMode(m: MerchantWithSettings) {
  return m.settings?.codOtpMode === "test" && m.isDevStore;
}

export function storeUrlOf(m: { primaryDomain: string | null; shopDomain: string }) {
  return `https://${m.primaryDomain ?? m.shopDomain}`;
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
    country: m.country ?? null,
    cod: codOffered(m),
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
  | { ok: true; shopifyVariantId: string; itemName: string; price: string; currency: string; imageUrl: string | null }
  | { ok: false; status: number; title: string; message: string };

/**
 * One variant of a Buy link: ours, on a product the AI page may show, still sold and in stock. Stock is checked live
 * with Shopify; when that check fails, our synced copy decides (the store's checkout checks stock again anyway).
 */
export async function buyCheck(m: MerchantWithSettings, variantId: string, opts: { live?: boolean } = {}): Promise<BuyCheck> {
  const notSold = { ok: false as const, status: 404, title: "Item not found", message: "This item is not sold here." };
  if (!/^[a-z0-9]{10,40}$/i.test(variantId)) return notSold;
  const row = await forMerchant(m.id).productVariant.findFirst({
    where: { id: variantId, product: LISTED },
    include: { product: { select: { title: true, featuredImageUrl: true } } },
  });
  if (!row) return notSold;
  const title = row.product.title;
  let available = row.availableForSale;
  let price = String(row.price);
  let currency = row.currency;
  if (opts.live !== false) {
    try {
      const live = (await liveCheckVariants(m.id, [variantId])).get(variantId);
      if (!live || live.missing) return { ok: false, status: 410, title: "No longer available", message: `${title} is no longer sold.` };
      available = live.available;
      price = live.price;
      currency = live.currency;
    } catch (err) {
      log.warn("ai buy link: live check failed, using the synced stock", { merchantId: m.id, error: err instanceof Error ? err.message : String(err) });
    }
  }
  if (!available) return { ok: false, status: 409, title: "Out of stock", message: `${title} is out of stock right now.` };
  return {
    ok: true,
    shopifyVariantId: row.shopifyVariantId.toString(),
    itemName: variantName(row) ? `${title} (${row.title})` : title,
    price,
    currency,
    imageUrl: row.imageUrl ?? row.product.featuredImageUrl,
  };
}

type StoreLink = { permalink: string | null; version: string | null; at: number };
const storeLinks = new Map<string, StoreLink>();
const LINK_TTL_MS = 60 * 60 * 1000;
const LINK_RETRY_MS = 5 * 60 * 1000;

/** The store's checkout permalink endpoint (https://<store>/buy) from its /.well-known/ucp, cached per store. */
export async function storePermalink(m: { shopDomain: string; primaryDomain: string | null }) {
  const cached = storeLinks.get(m.shopDomain);
  if (cached && Date.now() - cached.at < (cached.permalink ? LINK_TTL_MS : LINK_RETRY_MS)) return cached;
  const d = await discoverUcp(m.shopDomain, 3000);
  const own = m.primaryDomain?.replace(/^www\./, "") ?? null;
  const link: StoreLink = {
    permalink: trustedPermalink(d.permalinkEndpoint, [m.shopDomain, own, own ? `www.${own}` : null]),
    version: d.version,
    at: Date.now(),
  };
  if (!link.permalink) log.warn("ai buy link: store has no /buy permalink, using the cart link", { shop: m.shopDomain, status: d.status, error: d.error });
  storeLinks.set(m.shopDomain, link);
  return link;
}
