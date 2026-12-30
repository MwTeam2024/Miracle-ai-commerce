// Can one product appear in AI channels through Shopify's agentic storefronts (Shopify Catalog), and how complete is
// its listing?
//
// Eligibility rules: help.shopify.com/en/manual/shopify-catalog/requirements (read 2026-12-28): title, at least one
// image, price above 0, published to the Online Store, not Unlisted, not hidden from search engines, not in a
// category Shopify leaves out. Shopify classifies products itself, so the category check is a warning ("likely left
// out"), not a certainty.
// The score is OUR estimate, built from Shopify's "listing completeness" advice (shopify-catalog/optimizing-products):
// description, images, category, brand, barcode, option names, reviews, product type, tags. Shopify publishes no score.

export type CatalogProduct = {
  title: string;
  descriptionText: string | null;
  productType: string | null;
  vendor: string | null;
  tags: string[];
  status: "ACTIVE" | "DRAFT" | "ARCHIVED" | "UNLISTED";
  publishedOnline: boolean;
  imageCount: number;
  category: string | null;
  minPrice: number | null;
  options: { name: string; values: string[] }[];
  hiddenFromSearch: boolean;
  reviewCount: number | null;
  variants: { barcode: string | null }[];
};

export type IssueId =
  | "no_title"
  | "not_active"
  | "unlisted"
  | "not_online"
  | "no_image"
  | "zero_price"
  | "hidden_search"
  | "restricted"
  | "short_description"
  | "few_images"
  | "no_category"
  | "no_brand"
  | "no_barcode"
  | "unclear_options"
  | "no_reviews"
  | "no_type"
  | "no_tags";

export type IssueInfo = {
  /** blocker: Shopify leaves the product out. improve: shown, but a weaker listing. */
  kind: "blocker" | "improve";
  title: string;
  fix: string;
  /** Most score points this issue can cost (improve only). */
  points?: number;
};

export const ISSUES: Record<IssueId, IssueInfo> = {
  no_title: { kind: "blocker", title: "No title", fix: "Give the product a title." },
  not_active: { kind: "blocker", title: "Not active", fix: "Set the product status to Active (draft and archived products are left out)." },
  unlisted: { kind: "blocker", title: "Unlisted", fix: "Unlisted products are left out of AI channels. Set the status to Active." },
  not_online: { kind: "blocker", title: "Not on the Online Store", fix: "Add the product to the Online Store sales channel." },
  no_image: { kind: "blocker", title: "No image", fix: "Add at least one product image." },
  zero_price: { kind: "blocker", title: "Free or no price", fix: "Shopify leaves out free products: the price must be above 0." },
  hidden_search: {
    kind: "blocker",
    title: "Hidden from search engines",
    fix: "The product is set to be hidden from search engines (metafield seo.hidden). Remove that setting.",
  },
  restricted: {
    kind: "blocker",
    title: "Category Shopify leaves out",
    fix: "Shopify does not show this kind of product in AI channels. If the category is wrong, set the right product category.",
  },
  short_description: {
    kind: "improve",
    points: 20,
    title: "Short description",
    fix: "Write at least 50 words: what it is, material, size or fit, use and care. AI apps match buyers' questions against it.",
  },
  few_images: { kind: "improve", points: 15, title: "Few images", fix: "Add 3 or more images (different angles, in use)." },
  no_category: {
    kind: "improve",
    points: 15,
    title: "No product category",
    fix: "Set the Shopify product category. Without it Shopify guesses, and uncategorized products are left out.",
  },
  no_brand: { kind: "improve", points: 10, title: "No brand (vendor)", fix: "Fill in the vendor: AI apps show and filter by brand." },
  no_barcode: {
    kind: "improve",
    points: 10,
    title: "No barcode (GTIN)",
    fix: "Add the barcode (UPC, EAN, ISBN) to each variant of branded products. Own-brand products without one can skip this.",
  },
  unclear_options: {
    kind: "improve",
    points: 10,
    title: "Unclear option names",
    fix: "Name options for what they are: sizes under “Size”, colours under “Color” (not “Style” or “Option”).",
  },
  no_reviews: {
    kind: "improve",
    points: 10,
    title: "No reviews",
    fix: "Collect product reviews with a reviews app that saves Shopify's standard rating metafields.",
  },
  no_type: { kind: "improve", points: 5, title: "No product type", fix: "Fill in the product type (for example “T-shirt”)." },
  no_tags: { kind: "improve", points: 5, title: "No tags", fix: "Add a few tags buyers would search for (material, style, occasion)." },
};

export const BLOCKERS = (Object.keys(ISSUES) as IssueId[]).filter((id) => ISSUES[id].kind === "blocker");

// ---------------------------------------------------------------- categories Shopify leaves out

// Shopify's list (requirements page): alcohol; tobacco and vaping; drugs and smoking accessories (CBD, rolling
// papers); prescription and medical; weapons and ammunition; recreational or imitation weapons; explosives;
// science/lab and hazardous materials; adult content; sexual health; money-related (bullion, collectible coins,
// virtual currency); prop money; product add-ons (warranties, installation, shipping insurance); finance and
// insurance; event tickets; live animals; uncategorized. Matched on the product category path and product type
// (and on the title for add-ons, which rarely have a category).
const RESTRICTED: { group: string; pattern: RegExp; titleToo?: boolean }[] = [
  { group: "Alcohol", pattern: /alcoholic beverages|\bliquor\b|\bspirits\b/i },
  { group: "Tobacco and vaping", pattern: /tobacco|cigar(ette)?s?\b|e-cigarette|electronic cigarette|vaporizer|vaping|\bvape\b/i },
  { group: "Drugs and smoking accessories", pattern: /smoking accessor|rolling paper|hookah|cannabis|marijuana|\bcbd\b/i },
  { group: "Prescription and medical", pattern: /prescription|medicine & drugs|medications?\b/i },
  // Not a bare "gun": glue guns, nail guns and massage guns are ordinary products.
  { group: "Weapons and ammunition", pattern: /weapon|firearm|ammunition|airsoft|crossbow|paintball (guns|markers)|gun (parts|accessories|cleaning)/i },
  { group: "Explosives", pattern: /explosive|firework/i },
  { group: "Hazardous materials", pattern: /hazardous|laboratory chemicals?/i },
  { group: "Adult content and sexual health", pattern: /adult toys|sex toys?|erotic|sexual wellness|condom|personal lubricant/i },
  { group: "Money-related", pattern: /bullion|collectible coins|coins & currency|virtual currency|prop money/i },
  {
    group: "Product add-on",
    pattern: /extended warrant(y|ies)|protection plan|shipping (protection|insurance)|package protection|installation service/i,
    titleToo: true,
  },
  { group: "Finance and insurance", pattern: /\binsurance\b|financial services/i },
  { group: "Event tickets", pattern: /event tickets?|\btickets?\b.*\b(concert|event|show)\b/i },
  { group: "Live animals", pattern: /live animals?|live fish/i },
];

/** Which group of products Shopify leaves out this product is likely in, or null. */
export function restrictedGroupOf(p: { category: string | null; productType: string | null; title?: string | null }): string | null {
  if (p.category && /^uncategori[sz]ed\b/i.test(p.category.trim())) return "Uncategorized";
  const text = [p.category, p.productType].filter(Boolean).join(" | ");
  for (const r of RESTRICTED) {
    if (text && r.pattern.test(text)) return r.group;
    if (r.titleToo && p.title && r.pattern.test(p.title)) return r.group;
  }
  return null;
}

// ---------------------------------------------------------------- option names

const SIZE_VALUE = /^(xxs|xs|s|m|l|xl|xxl|xxxl|[2-6]xl|small|medium|large|x-large|one size|free size|\d+(\.\d+)?\s*(cm|mm|in|inch|ml|l|g|kg|oz|lb|us|uk|eu)?)$/i;
const COLOR_VALUE =
  /^(black|white|red|blue|green|yellow|pink|purple|orange|brown|grey|gray|beige|navy|maroon|gold|silver|cream|ivory|olive|teal|khaki|tan|charcoal|multicolou?r)$/i;
const GENERIC_NAME = /^(title|option\s*\d*|style|variant|type|choice|select)$/i;

/** An option whose name says nothing about its values ("Style: S, M, L"), or a size option named after colours etc. */
export function unclearOption(options: { name: string; values: string[] }[]): string | null {
  for (const o of options) {
    const values = o.values.filter((v) => v && v !== "Default Title");
    if (values.length < 2) continue;
    const sizes = values.filter((v) => SIZE_VALUE.test(v.trim())).length;
    const colors = values.filter((v) => COLOR_VALUE.test(v.trim())).length;
    const name = o.name.trim();
    if (GENERIC_NAME.test(name) && (sizes === values.length || colors === values.length)) return name;
    if (/^colou?r$/i.test(name) && sizes === values.length) return name;
    if (/^size$/i.test(name) && colors === values.length) return name;
  }
  return null;
}

// ---------------------------------------------------------------- one product

export const words = (text: string | null) => (text ?? "").trim().split(/\s+/).filter(Boolean).length;

export type ProductCheck = { eligible: boolean; score: number; issues: IssueId[] };

export function checkProduct(p: CatalogProduct): ProductCheck {
  const issues: IssueId[] = [];
  let lost = 0;

  // Eligibility (Shopify Catalog requirements)
  if (!p.title.trim()) issues.push("no_title");
  if (p.status === "UNLISTED") issues.push("unlisted");
  else if (p.status !== "ACTIVE") issues.push("not_active");
  if (!p.publishedOnline) issues.push("not_online");
  if (p.imageCount < 1) issues.push("no_image");
  if (p.minPrice == null || p.minPrice <= 0) issues.push("zero_price");
  if (p.hiddenFromSearch) issues.push("hidden_search");
  if (restrictedGroupOf(p)) issues.push("restricted");

  // Listing completeness (our score)
  const w = words(p.descriptionText);
  if (w < 50) {
    issues.push("short_description");
    lost += w < 20 ? 20 : 10;
  }
  if (p.imageCount < 3) {
    issues.push("few_images");
    lost += p.imageCount === 0 ? 15 : p.imageCount === 1 ? 10 : 5;
  }
  if (!p.category) {
    issues.push("no_category");
    lost += 15;
  }
  if (!p.vendor?.trim()) {
    issues.push("no_brand");
    lost += 10;
  }
  const variants = p.variants.length ? p.variants : [{ barcode: null }];
  const missingBarcode = variants.filter((v) => !v.barcode?.trim()).length;
  if (missingBarcode > 0) {
    issues.push("no_barcode");
    lost += Math.round((10 * missingBarcode) / variants.length);
  }
  if (unclearOption(p.options)) {
    issues.push("unclear_options");
    lost += 10;
  }
  if (!p.reviewCount) {
    issues.push("no_reviews");
    lost += 10;
  }
  if (!p.productType?.trim()) {
    issues.push("no_type");
    lost += 5;
  }
  if (!p.tags.length) {
    issues.push("no_tags");
    lost += 5;
  }

  const eligible = !issues.some((i) => ISSUES[i].kind === "blocker");
  return { eligible, score: Math.max(0, 100 - lost), issues };
}

// ---------------------------------------------------------------- metafields the sync reads for these checks

type RawMetafield = { namespace: string; key: string; type?: string; value: string };

/** seo.hidden = 1 hides a product from search engines (and from Shopify Catalog). */
export function hiddenFromSearchOf(metafields: RawMetafield[]): boolean {
  const m = metafields.find((x) => x.namespace === "seo" && x.key === "hidden");
  return Boolean(m && /^(1|true)$/i.test(m.value.trim()));
}

/** Shopify's standard review metafields (reviews.rating, reviews.rating_count), written by reviews apps. */
export function reviewsOf(metafields: RawMetafield[]): { rating: number | null; count: number | null } {
  const ratingField = metafields.find((x) => x.namespace === "reviews" && x.key === "rating");
  const countField = metafields.find((x) => x.namespace === "reviews" && x.key === "rating_count");
  let rating: number | null = null;
  if (ratingField) {
    try {
      const v = JSON.parse(ratingField.value);
      const n = Number(typeof v === "object" && v ? v.value : v);
      rating = Number.isFinite(n) ? n : null;
    } catch {
      const n = Number(ratingField.value);
      rating = Number.isFinite(n) ? n : null;
    }
  }
  const count = countField ? Number.parseInt(countField.value, 10) : NaN;
  return { rating, count: Number.isFinite(count) ? count : null };
}
