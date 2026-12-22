import { Prisma } from "@prisma/client";
import { systemDb } from "../../db.server";
import { formatMoney, toAmount } from "./money";
import { stem } from "./query";

// Catalogue search across one or many merchants (spec sections 7 and 10).
// Our synced copy is searched; prices and stock are re-checked live (live.server.ts) before a cart is made.
// Only active, published, not-excluded, not-deleted products of the given merchants are ever returned.
// Raw SQL: the merchant filter is written here explicitly (the tenant extension does not cover raw SQL).

export type SearchFilters = {
  merchantIds: string[];
  keywords: string[];
  minPrice?: number | null;
  maxPrice?: number | null;
  colours?: string[];
  sizes?: string[];
  vendor?: string | null;
  productType?: string | null;
  availableOnly?: boolean;
  excludeProductIds?: string[];
  limit?: number;
  offset?: number;
};

export type SearchRow = {
  id: string;
  merchantId: string;
  title: string;
  handle: string;
  vendor: string | null;
  productType: string | null;
  category: string | null;
  minPrice: Prisma.Decimal | null;
  maxPrice: Prisma.Decimal | null;
  currency: string;
  available: boolean;
  featuredImageUrl: string | null;
  onlineStoreUrl: string | null;
  descriptionText: string | null;
  score: number;
  merchantName: string;
  shopDomain: string;
  primaryDomain: string | null;
};

const MAX_LIMIT = 20;

const likeEscape = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`);
const clean = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N} ]+/gu, " ").replace(/\s+/g, " ").trim();

/** Builds the search query. Exported for tests (they check the SQL text and the parameter list). */
export function buildSearchQuery(f: SearchFilters): Prisma.Sql {
  const limit = Math.min(Math.max(f.limit ?? 10, 1), MAX_LIMIT);
  const offset = Math.max(f.offset ?? 0, 0);
  const words = [...new Set(f.keywords.map(clean).flatMap((k) => k.split(" ")).filter((w) => w.length >= 2))].slice(0, 6);

  const where: Prisma.Sql[] = [
    Prisma.sql`p."merchantId" IN (${Prisma.join(f.merchantIds)})`,
    Prisma.sql`p."deletedAt" IS NULL`,
    Prisma.sql`p.excluded = false`,
    Prisma.sql`p.status = 'ACTIVE'`,
    Prisma.sql`p."publishedOnline" = true`,
  ];
  if (f.availableOnly !== false) where.push(Prisma.sql`p.available = true`);
  if (f.excludeProductIds?.length) where.push(Prisma.sql`p.id NOT IN (${Prisma.join(f.excludeProductIds)})`);
  if (f.vendor?.trim()) where.push(Prisma.sql`p.vendor ILIKE ${`%${likeEscape(f.vendor.trim().slice(0, 80))}%`}`);
  if (f.productType) {
    const t = `%${likeEscape(clean(f.productType))}%`;
    where.push(Prisma.sql`(p."productType" ILIKE ${t} OR p.category ILIKE ${t})`);
  }

  // Each keyword matches the title, the search text (vendor, type, tags, options...), the description,
  // or is close to a word in the search text (typos). At least one keyword must match; more = higher score.
  const scoreParts: Prisma.Sql[] = [];
  if (words.length) {
    const any: Prisma.Sql[] = [];
    for (const w of words) {
      const like = `%${likeEscape(stem(w))}%`;
      any.push(
        Prisma.sql`(p."searchText" LIKE ${like} OR p."descriptionText" ILIKE ${like} OR ${w} <% p."searchText")`,
      );
      scoreParts.push(Prisma.sql`(CASE
        WHEN lower(p.title) LIKE ${like} THEN 3
        WHEN p."searchText" LIKE ${like} THEN 2
        WHEN p."descriptionText" ILIKE ${like} THEN 1
        ELSE word_similarity(${w}, p."searchText") END)`);
    }
    where.push(Prisma.sql`(${Prisma.join(any, " OR ")})`);
  }

  // Variant-level filters: price window, colour and size options, stock.
  const v: Prisma.Sql[] = [Prisma.sql`v."productId" = p.id`];
  if (f.availableOnly !== false) v.push(Prisma.sql`v."availableForSale" = true`);
  if (f.minPrice != null) v.push(Prisma.sql`v.price >= ${f.minPrice}`);
  if (f.maxPrice != null) v.push(Prisma.sql`v.price <= ${f.maxPrice}`);
  for (const size of f.sizes ?? []) {
    v.push(Prisma.sql`EXISTS (SELECT 1 FROM jsonb_array_elements(v."selectedOptions") o
      WHERE lower(o->>'value') = ${size.toLowerCase()} OR lower(o->>'value') = ${"size " + size.toLowerCase()})`);
  }
  if (v.length > 1) where.push(Prisma.sql`EXISTS (SELECT 1 FROM product_variants v WHERE ${Prisma.join(v, " AND ")})`);
  for (const colour of f.colours ?? []) {
    const like = `%${likeEscape(colour.toLowerCase())}%`;
    // Colour as a variant option, or in the title/tags (single-colour products often have no option).
    where.push(Prisma.sql`(p."searchText" LIKE ${like} OR EXISTS (SELECT 1 FROM product_variants cv,
      jsonb_array_elements(cv."selectedOptions") co WHERE cv."productId" = p.id AND lower(co->>'value') LIKE ${like}))`);
  }

  const score = scoreParts.length ? Prisma.join(scoreParts, " + ") : Prisma.sql`0`;
  return Prisma.sql`
    SELECT p.id, p."merchantId", p.title, p.handle, p.vendor, p."productType", p.category, p."minPrice", p."maxPrice",
           p.currency, p.available, p."featuredImageUrl", p."onlineStoreUrl", p."descriptionText",
           (${score})::float AS score, m.name AS "merchantName", m."shopDomain", m."primaryDomain"
    FROM products p
    JOIN merchants m ON m.id = p."merchantId"
    WHERE ${Prisma.join(where, " AND ")}
    ORDER BY score DESC, p.available DESC, p."minPrice" ASC NULLS LAST, p.title ASC
    LIMIT ${limit} OFFSET ${offset}`;
}

export function productUrl(p: { onlineStoreUrl: string | null; handle: string; primaryDomain: string | null; shopDomain: string }) {
  return p.onlineStoreUrl ?? `https://${p.primaryDomain ?? p.shopDomain}/products/${p.handle}`;
}

export type VariantView = {
  variant_id: string;
  title: string;
  options: { name: string; value: string }[];
  price: string;
  price_text: string;
  compare_at_price: string | null;
  available: boolean;
};

export type ProductCard = {
  product_id: string;
  store: { id: string; name: string; domain: string };
  title: string;
  vendor: string | null;
  product_type: string | null;
  price_text: string;
  min_price: string | null;
  max_price: string | null;
  currency: string;
  available: boolean;
  image: string | null;
  url: string;
  variants: VariantView[];
};

export function variantView(v: {
  id: string;
  title: string;
  selectedOptions: unknown;
  price: Prisma.Decimal | string;
  compareAtPrice: Prisma.Decimal | string | null;
  currency: string;
  availableForSale: boolean;
}): VariantView {
  const price = String(v.price);
  return {
    variant_id: v.id,
    title: v.title,
    options: Array.isArray(v.selectedOptions) ? (v.selectedOptions as { name: string; value: string }[]) : [],
    price,
    price_text: formatMoney(price, v.currency),
    compare_at_price: v.compareAtPrice != null && toAmount(v.compareAtPrice)! > toAmount(price)! ? String(v.compareAtPrice) : null,
    available: v.availableForSale,
  };
}

function priceText(min: unknown, max: unknown, currency: string) {
  const a = toAmount(min);
  const b = toAmount(max);
  if (a === null) return "";
  return b !== null && b - a > 0.005 ? `${formatMoney(a, currency)} – ${formatMoney(b, currency)}` : formatMoney(a, currency);
}

export async function searchCatalog(f: SearchFilters, variantsPerProduct = 3): Promise<ProductCard[]> {
  if (!f.merchantIds.length) return [];
  const rows = await systemDb.$queryRaw<SearchRow[]>(buildSearchQuery(f));
  if (!rows.length) return [];

  const variants = await systemDb.productVariant.findMany({
    where: {
      productId: { in: rows.map((r) => r.id) },
      merchantId: { in: f.merchantIds },
      ...(f.availableOnly !== false ? { availableForSale: true } : {}),
      ...(f.minPrice != null || f.maxPrice != null
        ? { price: { ...(f.minPrice != null ? { gte: f.minPrice } : {}), ...(f.maxPrice != null ? { lte: f.maxPrice } : {}) } }
        : {}),
    },
    orderBy: [{ position: "asc" }],
  });
  const byProduct = new Map<string, typeof variants>();
  for (const v of variants) {
    const list = byProduct.get(v.productId) ?? [];
    list.push(v);
    byProduct.set(v.productId, list);
  }

  return rows.map((r) => ({
    product_id: r.id,
    store: { id: r.merchantId, name: r.merchantName, domain: r.primaryDomain ?? r.shopDomain },
    title: r.title,
    vendor: r.vendor,
    product_type: r.productType,
    price_text: priceText(r.minPrice, r.maxPrice, r.currency),
    min_price: r.minPrice != null ? String(r.minPrice) : null,
    max_price: r.maxPrice != null ? String(r.maxPrice) : null,
    currency: r.currency,
    available: r.available,
    image: r.featuredImageUrl,
    url: productUrl(r),
    variants: (byProduct.get(r.id) ?? []).slice(0, variantsPerProduct).map(variantView),
  }));
}
