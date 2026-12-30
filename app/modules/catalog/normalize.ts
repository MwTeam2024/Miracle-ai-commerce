import { checkProduct, hiddenFromSearchOf, reviewsOf } from "../agentic/catalog-rules";
import { gidToId, gidType } from "../shopify/gid";

// Admin GraphQL product/variant fields we sync. The bulk query (all products) and the single-product
// refresh after a webhook read the same fields; only the connection syntax differs.

export const PRODUCT_SCALAR_FIELDS = `
  id
  handle
  title
  description
  productType
  vendor
  tags
  status
  onlineStoreUrl
  publishedAt
  updatedAt
  category { fullName }
  options { name optionValues { name } }
  featuredMedia { preview { image { url altText } } }`;

export const VARIANT_FIELDS = `
  id
  title
  sku
  barcode
  price
  compareAtPrice
  availableForSale
  inventoryQuantity
  inventoryPolicy
  taxable
  position
  selectedOptions { name value }
  inventoryItem { id requiresShipping }`;

/**
 * Is the product published to the Online Store? onlineStoreUrl is null on a password-protected store even for
 * published products (seen on the dev store, 2026-12-21), so publishedAt decides; either one is enough.
 */
export function isOnOnlineStore(p: { publishedAt?: string | null; onlineStoreUrl?: string | null } | null | undefined) {
  return Boolean(p?.publishedAt || p?.onlineStoreUrl);
}

export const MEDIA_FIELDS = `... on MediaImage { id image { url altText } }`;
export const METAFIELD_FIELDS = `id namespace key type value`;

export type AdminProduct = {
  id: string;
  handle: string;
  title: string;
  description?: string | null;
  productType?: string | null;
  vendor?: string | null;
  tags?: string[] | null;
  status: string;
  onlineStoreUrl?: string | null;
  /** When the product was published to the Online Store (null = not published there). */
  publishedAt?: string | null;
  updatedAt?: string | null;
  category?: { fullName?: string | null } | null;
  options?: { name: string; optionValues?: { name: string }[] | null }[] | null;
  featuredMedia?: { preview?: { image?: { url?: string | null; altText?: string | null } | null } | null } | null;
};

export type AdminVariant = {
  id: string;
  title: string;
  sku?: string | null;
  barcode?: string | null;
  price: string;
  compareAtPrice?: string | null;
  availableForSale: boolean;
  inventoryQuantity?: number | null;
  inventoryPolicy?: string | null;
  taxable?: boolean | null;
  position?: number | null;
  selectedOptions?: { name: string; value: string }[] | null;
  inventoryItem?: { id: string; requiresShipping?: boolean | null } | null;
};

export type AdminMediaImage = { id: string; image?: { url?: string | null; altText?: string | null } | null };
export type AdminMetafield = { id: string; namespace: string; key: string; type: string; value: string };

export type ProductExtras = { media: AdminMediaImage[]; metafields: AdminMetafield[] };

const PRODUCT_STATUSES = new Set(["ACTIVE", "DRAFT", "ARCHIVED", "UNLISTED"]);
const MAX_DESCRIPTION = 5000;
const MAX_IMAGES = 10;
const MAX_SEARCH_TEXT = 4000;

// Only merchant-facing product facts are synced. Internal fields (cost, supplier...) never reach an AI.
const METAFIELD_NAMESPACES = new Set(["custom", "descriptors", "specs", "specifications", "details"]);
const METAFIELD_TYPES = new Set([
  "single_line_text_field",
  "multi_line_text_field",
  "number_integer",
  "number_decimal",
  "boolean",
  "rating",
  "dimension",
  "weight",
  "volume",
  "color",
  "list.single_line_text_field",
]);
const PRIVATE_KEY = /(cost|margin|supplier|vendor_code|wholesale|internal|private|secret|purchase|profit)/i;
const MAX_METAFIELDS = 20;
const MAX_METAFIELD_VALUE = 500;

export type SyncContext = { currency: string; excludedTags: string[] };

export function toVariantRow(v: AdminVariant, currency: string) {
  return {
    shopifyVariantId: gidToId(v.id),
    inventoryItemId: v.inventoryItem?.id ? gidToId(v.inventoryItem.id) : null,
    title: v.title,
    sku: v.sku || null,
    barcode: v.barcode || null,
    price: v.price,
    compareAtPrice: v.compareAtPrice || null,
    currency,
    selectedOptions: (v.selectedOptions ?? []).map((o) => ({ name: o.name, value: o.value })),
    availableForSale: Boolean(v.availableForSale),
    inventoryQuantity: v.inventoryQuantity ?? null,
    inventoryPolicy: v.inventoryPolicy ?? null,
    requiresShipping: v.inventoryItem?.requiresShipping ?? true,
    taxable: v.taxable ?? true,
    position: v.position ?? 1,
    syncedAt: new Date(),
  };
}

export type VariantRow = ReturnType<typeof toVariantRow>;

/** Readable value of a synced metafield ("12.5 cm", "Red, Blue", "true"). */
function metafieldValue(m: AdminMetafield): string {
  try {
    if (m.type === "list.single_line_text_field") return (JSON.parse(m.value) as string[]).join(", ");
    if (m.type === "dimension" || m.type === "weight" || m.type === "volume") {
      const v = JSON.parse(m.value) as { value: number; unit: string };
      return `${v.value} ${String(v.unit).toLowerCase()}`;
    }
    if (m.type === "rating") {
      const v = JSON.parse(m.value) as { value: string; scale_max: string };
      return `${v.value}/${v.scale_max}`;
    }
  } catch {
    /* fall through to the raw value */
  }
  return m.value;
}

export function pickMetafields(list: AdminMetafield[]): { key: string; value: string }[] {
  const out: { key: string; value: string }[] = [];
  for (const m of list) {
    if (!METAFIELD_NAMESPACES.has(m.namespace) || !METAFIELD_TYPES.has(m.type)) continue;
    if (PRIVATE_KEY.test(m.key)) continue;
    const value = metafieldValue(m).trim();
    if (!value) continue;
    out.push({ key: `${m.namespace}.${m.key}`, value: value.slice(0, MAX_METAFIELD_VALUE) });
    if (out.length >= MAX_METAFIELDS) break;
  }
  return out;
}

export function buildSearchText(p: AdminProduct, variants: VariantRow[]): string {
  const parts = [
    p.title,
    p.vendor,
    p.productType,
    p.category?.fullName,
    ...(p.tags ?? []),
    ...(p.options ?? []).flatMap((o) => [o.name, ...(o.optionValues ?? []).map((v) => v.name)]),
    ...variants.flatMap((v) => [v.title !== "Default Title" ? v.title : "", v.sku ?? "", v.barcode ?? ""]),
  ];
  const text = parts
    .filter(Boolean)
    .join(" ")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
  // Unique words keep the text short and stop repeated words from inflating similarity scores.
  return [...new Set(text.split(" "))].join(" ").slice(0, MAX_SEARCH_TEXT);
}

export function toProductRow(p: AdminProduct, variants: VariantRow[], ctx: SyncContext, extras?: ProductExtras) {
  const status = PRODUCT_STATUSES.has(p.status) ? (p.status as "ACTIVE" | "DRAFT" | "ARCHIVED" | "UNLISTED") : "DRAFT";
  const tags = p.tags ?? [];
  const excludedTags = new Set(ctx.excludedTags.map((t) => t.trim().toLowerCase()));
  const prices = variants.map((v) => Number(v.price)).filter((n) => Number.isFinite(n));
  const featured = p.featuredMedia?.preview?.image;
  const images = (extras?.media ?? [])
    .filter((m) => m.image?.url)
    .slice(0, MAX_IMAGES)
    .map((m) => ({ url: m.image!.url!, alt: m.image!.altText ?? null }));
  if (!images.length && featured?.url) images.push({ url: featured.url, alt: featured.altText ?? null });
  const options = (p.options ?? []).map((o) => ({ name: o.name, values: (o.optionValues ?? []).map((v) => v.name) }));
  const publishedOnline = isOnOnlineStore(p); // onlineStoreUrl alone is null while the store has a password
  const minPrice = prices.length ? Math.min(...prices) : null;
  const rawMetafields = extras?.metafields ?? [];
  const hiddenFromSearch = hiddenFromSearchOf(rawMetafields);
  const reviews = reviewsOf(rawMetafields);
  // Shopify Catalog checks (agentic storefronts): saved with the product so the AI visibility page can filter them.
  const ai = checkProduct({
    title: p.title,
    descriptionText: p.description ?? null,
    productType: p.productType || null,
    vendor: p.vendor || null,
    tags,
    status,
    publishedOnline,
    imageCount: images.length,
    category: p.category?.fullName ?? null,
    minPrice,
    options,
    hiddenFromSearch,
    reviewCount: reviews.count,
    variants: variants.map((v) => ({ barcode: v.barcode })),
  });
  return {
    shopifyProductId: gidToId(p.id),
    handle: p.handle,
    title: p.title,
    descriptionText: p.description ? p.description.slice(0, MAX_DESCRIPTION) : null,
    productType: p.productType || null,
    vendor: p.vendor || null,
    tags,
    status,
    publishedOnline,
    onlineStoreUrl: p.onlineStoreUrl ?? null,
    featuredImageUrl: featured?.url ?? images[0]?.url ?? null,
    images,
    options,
    metafields: pickMetafields(rawMetafields),
    category: p.category?.fullName ?? null,
    minPrice: minPrice != null ? minPrice.toFixed(2) : null,
    maxPrice: prices.length ? Math.max(...prices).toFixed(2) : null,
    currency: ctx.currency,
    available: status === "ACTIVE" && variants.some((v) => v.availableForSale),
    excluded: tags.some((t) => excludedTags.has(t.trim().toLowerCase())),
    searchText: buildSearchText(p, variants),
    hiddenFromSearch,
    reviewRating: reviews.rating != null ? reviews.rating.toFixed(2) : null,
    reviewCount: reviews.count,
    aiEligible: ai.eligible,
    aiScore: ai.score,
    aiIssues: ai.issues as string[],
    aiCheckedAt: new Date(),
    syncError: null,
    shopifyUpdatedAt: p.updatedAt ? new Date(p.updatedAt) : null,
    syncedAt: new Date(),
    deletedAt: null,
  };
}

export type ProductRow = ReturnType<typeof toProductRow>;

export type GroupedProduct = { product?: AdminProduct; variants: AdminVariant[] } & ProductExtras;

/**
 * Groups bulk-operation JSONL lines. Product lines have a Product GID; child lines (variants, media,
 * metafields) carry `__parentId` (the product GID). Without groupObjects, a child can come before its product.
 */
export function groupBulkLines(lines: Iterable<any>) {
  const products = new Map<string, GroupedProduct>();
  const entry = (id: string) => {
    let e = products.get(id);
    if (!e) products.set(id, (e = { variants: [], media: [], metafields: [] }));
    return e;
  };
  for (const line of lines) {
    if (!line || typeof line.id !== "string") continue;
    if (line.__parentId) {
      const { __parentId, ...child } = line;
      const type = gidType(child.id);
      if (type === "ProductVariant") entry(__parentId).variants.push(child as AdminVariant);
      else if (type === "MediaImage") entry(__parentId).media.push(child as AdminMediaImage);
      else if (type === "Metafield") entry(__parentId).metafields.push(child as AdminMetafield);
    } else if (line.id.startsWith("gid://shopify/Product/")) {
      entry(line.id).product = line as AdminProduct;
    }
  }
  return products;
}
