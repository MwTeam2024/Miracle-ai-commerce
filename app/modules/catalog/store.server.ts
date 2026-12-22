import type { MerchantDb } from "../../db.server";
import type { ProductRow, VariantRow } from "./normalize";

/** Writes one product and its variants; variants that no longer exist in Shopify are removed. */
export async function saveProduct(db: MerchantDb, merchantId: string, product: ProductRow, variants: VariantRow[]) {
  await db.$transaction(async (tx) => {
    const key = { merchantId_shopifyProductId: { merchantId, shopifyProductId: product.shopifyProductId } };
    // A product the merchant hid on the Products page stays hidden whatever its tags say.
    const existing = await tx.product.findUnique({ where: key, select: { manuallyExcluded: true } });
    const row = { ...product, excluded: product.excluded || Boolean(existing?.manuallyExcluded) };
    const saved = await tx.product.upsert({
      where: key,
      create: { ...row, merchantId },
      update: row,
      select: { id: true },
    });
    for (const v of variants) {
      await tx.productVariant.upsert({
        where: { merchantId_shopifyVariantId: { merchantId, shopifyVariantId: v.shopifyVariantId } },
        create: { ...v, merchantId, productId: saved.id },
        update: { ...v, productId: saved.id },
      });
    }
    await tx.productVariant.deleteMany({
      where: { productId: saved.id, shopifyVariantId: { notIn: variants.map((v) => v.shopifyVariantId) } },
    });
  });
}

/** Product removed in Shopify: keep the row (orders may point to it) but hide it everywhere. */
export async function markProductDeleted(db: MerchantDb, shopifyProductId: bigint) {
  const res = await db.product.updateMany({
    where: { shopifyProductId, deletedAt: null },
    data: { deletedAt: new Date(), available: false },
  });
  return res.count;
}

/** Hidden-from-AI flag for every product after the merchant changed the excluded tags (tags compared lower-case). */
export async function recomputeExclusions(db: MerchantDb, merchantId: string, excludedTags: string[]) {
  const tags = excludedTags.map((t) => t.trim().toLowerCase()).filter(Boolean);
  return db.$executeRaw`
    UPDATE "products" SET "excluded" = ("manuallyExcluded" OR EXISTS (
      SELECT 1 FROM unnest("tags") AS t WHERE lower(trim(t)) = ANY(${tags}::text[])
    ))
    WHERE "merchantId" = ${merchantId}`;
}

/** Recomputes product availability from its stored variants (after an inventory change). */
export async function refreshProductAvailability(db: MerchantDb, productId: string) {
  const product = await db.product.findUnique({ where: { id: productId }, select: { status: true } });
  if (!product) return;
  const availableVariants = await db.productVariant.count({ where: { productId, availableForSale: true } });
  await db.product.update({
    where: { id: productId },
    data: { available: product.status === "ACTIVE" && availableVariants > 0 },
  });
}
