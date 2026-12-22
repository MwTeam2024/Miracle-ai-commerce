import { forMerchant } from "../../db.server";
import { adminFor } from "../merchants/access.server";
import { adminQuery, type AdminGraphql } from "../shopify/admin.server";
import { toGid } from "../shopify/gid";
import { refreshProductAvailability } from "./store.server";
import { sameMoney } from "./money";
import { isOnOnlineStore } from "./normalize";

// Live price and stock from Shopify (Admin API), right before a cart or checkout.
// Our synced copy can be minutes old; Shopify is the source of truth. The copy is corrected on the way.

const LIVE_VARIANTS = `#graphql
  query LiveVariants($ids: [ID!]!) {
    nodes(ids: $ids) {
      ... on ProductVariant {
        id
        price
        compareAtPrice
        availableForSale
        inventoryQuantity
        product { id status publishedAt onlineStoreUrl }
      }
    }
  }`;

export type LiveVariant = {
  variantId: string; // our id
  shopifyVariantId: bigint;
  title: string;
  productTitle: string;
  price: string;
  currency: string;
  available: boolean;
  priceChanged: boolean;
  missing: boolean; // deleted in Shopify, or product not active / not on the Online Store
};

/** Checks variants (our ids) of ONE merchant. Unknown ids are left out of the result. */
export async function liveCheckVariants(merchantId: string, variantIds: string[], admin?: AdminGraphql): Promise<Map<string, LiveVariant>> {
  const db = forMerchant(merchantId);
  const rows = await db.productVariant.findMany({
    where: { id: { in: [...new Set(variantIds)] } },
    include: { product: { select: { id: true, title: true, status: true, deletedAt: true, excluded: true } } },
  });
  const out = new Map<string, LiveVariant>();
  if (!rows.length) return out;

  const client = admin ?? (await adminFor(merchantId));
  const data = await adminQuery<{ nodes: any[] }>(client, LIVE_VARIANTS, {
    ids: rows.map((r) => toGid("ProductVariant", r.shopifyVariantId)),
  });
  const live = new Map<string, any>();
  for (const n of data.nodes ?? []) if (n?.id) live.set(n.id, n);

  const touchedProducts = new Set<string>();
  for (const r of rows) {
    const n = live.get(toGid("ProductVariant", r.shopifyVariantId));
    const missing =
      !n || n.product?.status !== "ACTIVE" || !isOnOnlineStore(n.product) || Boolean(r.product.deletedAt) || r.product.excluded;
    const price = n ? String(n.price) : String(r.price);
    const available = !missing && Boolean(n.availableForSale);
    out.set(r.id, {
      variantId: r.id,
      shopifyVariantId: r.shopifyVariantId,
      title: r.title,
      productTitle: r.product.title,
      price,
      currency: r.currency,
      available,
      priceChanged: !sameMoney(price, r.price),
      missing,
    });
    if (n && (!sameMoney(price, r.price) || n.availableForSale !== r.availableForSale || n.inventoryQuantity !== r.inventoryQuantity)) {
      await db.productVariant.update({
        where: { id: r.id },
        data: {
          price,
          compareAtPrice: n.compareAtPrice ?? null,
          availableForSale: Boolean(n.availableForSale),
          inventoryQuantity: typeof n.inventoryQuantity === "number" ? n.inventoryQuantity : r.inventoryQuantity,
          syncedAt: new Date(),
        },
      });
      if (typeof n.inventoryQuantity === "number") {
        await db.inventorySnapshot.create({
          data: { merchantId, variantId: r.id, available: n.inventoryQuantity, source: "LIVE_CHECK" },
        });
      }
      touchedProducts.add(r.productId);
    }
  }
  for (const productId of touchedProducts) await refreshProductAvailability(db, productId);
  return out;
}
