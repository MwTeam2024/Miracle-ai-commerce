import { systemDb } from "../../db.server";
import { appUrl } from "../../env.server";
import { productUrl } from "../catalog/search.server";

// AI readiness: what AI platforms can see of the store, checked from the outside like a crawler would.
//  1. Catalogue data (our synced copy): descriptions, images, categories, barcodes (GTIN, needed by Google).
//  2. robots.txt: may the AI search crawlers read product pages?
//  3. Structured data: does a product page carry schema.org Product JSON-LD with price and stock?
// The report is saved in merchant_settings.readiness and shown on the AI platforms page.

/** Crawlers that decide whether a store can appear in AI answers. Training-only crawlers are not listed on purpose. */
export const CRAWLERS = [
  { agent: "OAI-SearchBot", platform: "chatgpt", purpose: "ChatGPT search results" },
  { agent: "ChatGPT-User", platform: "chatgpt", purpose: "pages ChatGPT opens for a user" },
  { agent: "Googlebot", platform: "gemini", purpose: "Google Search, AI Overviews and AI Mode" },
  { agent: "Claude-SearchBot", platform: "claude", purpose: "Claude search results" },
  { agent: "Claude-User", platform: "claude", purpose: "pages Claude opens for a user" },
  { agent: "PerplexityBot", platform: "other", purpose: "Perplexity search results" },
  { agent: "Perplexity-User", platform: "other", purpose: "pages Perplexity opens for a user" },
  { agent: "Bingbot", platform: "other", purpose: "Bing search and Microsoft Copilot" },
] as const;

export type ReadinessIssue = {
  id: string;
  severity: "high" | "medium" | "low";
  title: string;
  detail: string;
  count?: number;
  examples?: string[];
  platforms: string[];
};

export type ReadinessReport = {
  checkedAt: string;
  catalogue: {
    total: number;
    shown: number;
    notOnline: number;
    shortDescription: number;
    noImage: number;
    noCategory: number;
    variants: number;
    variantsNoBarcode: number;
  };
  robots: { url: string; fetched: boolean; status: number | null };
  crawlers: { agent: string; platform: string; purpose: string; allowed: boolean | null }[];
  structuredData: { url: string | null; checked: boolean; passwordProtected: boolean; product: boolean; offers: boolean; gtin: boolean; error?: string };
  issues: ReadinessIssue[];
};

const FETCH_TIMEOUT_MS = 8000;

async function fetchText(url: string): Promise<{ status: number; text: string; finalUrl: string } | { error: string }> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      redirect: "follow",
      signal: ctrl.signal,
      headers: { "User-Agent": `Mozilla/5.0 (compatible; MiracleCommerceReadiness/1.0; +${appUrl() || "https://example.invalid"})`, Accept: "text/html,text/plain,*/*" },
    });
    const text = (await res.text()).slice(0, 2_000_000);
    return { status: res.status, text, finalUrl: res.url || url };
  } catch (err: any) {
    return { error: err?.name === "AbortError" ? "timeout" : String(err?.message ?? err) };
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------- robots.txt (RFC 9309)

export type RobotsGroup = { agents: string[]; rules: { allow: boolean; path: string }[] };

export function parseRobots(text: string): RobotsGroup[] {
  const groups: RobotsGroup[] = [];
  let current: RobotsGroup | null = null;
  let lastWasAgent = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, "").trim();
    const m = line.match(/^([A-Za-z-]+)\s*:\s*(.*)$/);
    if (!m) continue;
    const field = m[1].toLowerCase();
    const value = m[2].trim();
    if (field === "user-agent") {
      if (!current || !lastWasAgent) {
        current = { agents: [], rules: [] };
        groups.push(current);
      }
      current.agents.push(value.toLowerCase());
      lastWasAgent = true;
      continue;
    }
    // Sitemap, Crawl-delay and other records are not part of a group and do not end the user-agent list.
    if (field !== "allow" && field !== "disallow") continue;
    lastWasAgent = false;
    if (!current) continue;
    if (field === "disallow" && value === "") continue; // "Disallow:" with no path allows everything
    current.rules.push({ allow: field === "allow", path: value });
  }
  return groups;
}

function ruleMatches(pattern: string, path: string): boolean {
  const anchored = pattern.endsWith("$");
  const body = (anchored ? pattern.slice(0, -1) : pattern)
    .split("*")
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
    .join(".*");
  return new RegExp(`^${body}${anchored ? "$" : ""}`).test(path);
}

/** Longest matching rule wins; on a tie, Allow wins. No group for the agent and no "*" group: allowed. */
export function isAllowed(groups: RobotsGroup[], agent: string, path: string): boolean {
  const a = agent.toLowerCase();
  const own = groups.filter((g) => g.agents.includes(a));
  const use = own.length ? own : groups.filter((g) => g.agents.includes("*"));
  let best: { allow: boolean; len: number } | null = null;
  for (const g of use) {
    for (const r of g.rules) {
      if (!ruleMatches(r.path, path)) continue;
      const len = r.path.length;
      if (!best || len > best.len || (len === best.len && r.allow && !best.allow)) best = { allow: r.allow, len };
    }
  }
  return best ? best.allow : true;
}

// ---------------------------------------------------------------- structured data (schema.org JSON-LD)

function* walk(node: any, depth = 0): Generator<any> {
  if (!node || typeof node !== "object" || depth > 6) return;
  if (Array.isArray(node)) {
    for (const n of node) yield* walk(n, depth + 1);
    return;
  }
  yield node;
  if (node["@graph"]) yield* walk(node["@graph"], depth + 1);
  if (node.hasVariant) yield* walk(node.hasVariant, depth + 1);
}

const typeIs = (node: any, name: string) => {
  const t = node?.["@type"];
  return Array.isArray(t) ? t.includes(name) : t === name;
};

export function inspectJsonLd(html: string) {
  const out = { product: false, offers: false, gtin: false };
  const scripts = html.matchAll(/<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi);
  for (const m of scripts) {
    let data: any;
    try {
      data = JSON.parse(m[1].trim());
    } catch {
      continue;
    }
    for (const node of walk(data)) {
      if (!typeIs(node, "Product") && !typeIs(node, "ProductGroup")) continue;
      out.product = true;
      const offers = [...walk(node.offers ?? [])];
      if (offers.some((o) => o.price != null || o.lowPrice != null || o.priceSpecification)) out.offers = true;
      if (Object.keys(node).some((k) => /^gtin(8|12|13|14)?$/i.test(k) && node[k])) out.gtin = true;
      for (const v of walk(node.hasVariant ?? [])) {
        if (Object.keys(v).some((k) => /^gtin(8|12|13|14)?$/i.test(k) && v[k])) out.gtin = true;
        if ([...walk(v.offers ?? [])].some((o) => o.price != null)) out.offers = true;
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------- report

async function catalogue(merchantId: string) {
  const listed = { merchantId, deletedAt: null, status: "ACTIVE" as const, excluded: false };
  const online = { ...listed, publishedOnline: true };
  const [total, shown, notOnline, noImage, noCategory, variants, variantsNoBarcode, shortRows] = await Promise.all([
    systemDb.product.count({ where: online }),
    systemDb.product.count({ where: { ...online, available: true } }),
    systemDb.product.count({ where: { ...listed, publishedOnline: false } }),
    systemDb.product.count({ where: { ...online, featuredImageUrl: null } }),
    systemDb.product.count({ where: { ...online, category: null, productType: null } }),
    systemDb.productVariant.count({ where: { merchantId, product: { is: online } } }),
    systemDb.productVariant.count({ where: { merchantId, product: { is: online }, OR: [{ barcode: null }, { barcode: "" }] } }),
    systemDb.$queryRaw<{ n: bigint }[]>`
      SELECT count(*)::bigint AS n FROM "products"
      WHERE "merchantId" = ${merchantId} AND "deletedAt" IS NULL AND "status" = 'ACTIVE' AND "excluded" = false
        AND "publishedOnline" = true AND coalesce(length("descriptionText"), 0) < 50`,
  ]);
  return { total, shown, notOnline, shortDescription: Number(shortRows[0]?.n ?? 0), noImage, noCategory, variants, variantsNoBarcode };
}

async function examples(merchantId: string, where: Record<string, unknown>) {
  const rows = await systemDb.product.findMany({
    where: { merchantId, deletedAt: null, status: "ACTIVE", excluded: false, publishedOnline: true, ...where },
    select: { title: true },
    take: 5,
    orderBy: { title: "asc" },
  });
  return rows.map((r) => r.title);
}

export async function checkReadiness(merchant: { id: string; shopDomain: string; primaryDomain: string | null }): Promise<ReadinessReport> {
  const domain = merchant.primaryDomain ?? merchant.shopDomain;
  const cat = await catalogue(merchant.id);
  const issues: ReadinessIssue[] = [];

  // robots.txt
  const robotsUrl = `https://${domain}/robots.txt`;
  const robots = await fetchText(robotsUrl);
  // RFC 9309: 200 = rules apply; 4xx (no robots.txt) = everything allowed; 5xx or no answer = unknown.
  const groups =
    "text" in robots ? (robots.status === 200 ? parseRobots(robots.text) : robots.status >= 400 && robots.status < 500 ? [] : null) : null;
  const crawlers = CRAWLERS.map((c) => ({
    agent: c.agent,
    platform: c.platform,
    purpose: c.purpose,
    allowed: groups ? isAllowed(groups, c.agent, "/products/example") : null,
  }));
  const blocked = crawlers.filter((c) => c.allowed === false);
  if (blocked.length) {
    issues.push({
      id: "robots_blocked",
      severity: "high",
      title: "AI search crawlers are blocked",
      detail: `robots.txt blocks product pages for ${blocked.map((c) => c.agent).join(", ")}. Those AI apps cannot read or show these products. Edit robots.txt.liquid in the theme, or remove the app that adds the block.`,
      platforms: [...new Set(blocked.map((c) => c.platform))],
    });
  }

  // structured data on one product page
  const sample = await systemDb.product.findFirst({
    where: { merchantId: merchant.id, deletedAt: null, status: "ACTIVE", excluded: false, publishedOnline: true, available: true },
    select: { handle: true, onlineStoreUrl: true },
    orderBy: { syncedAt: "desc" },
  });
  const structuredData: ReadinessReport["structuredData"] = { url: null, checked: false, passwordProtected: false, product: false, offers: false, gtin: false };
  if (sample) {
    const url = productUrl({ onlineStoreUrl: sample.onlineStoreUrl, handle: sample.handle, primaryDomain: merchant.primaryDomain, shopDomain: merchant.shopDomain });
    structuredData.url = url;
    const page = await fetchText(url);
    if ("error" in page) structuredData.error = page.error;
    else if (/\/password(\/|$|\?)/.test(new URL(page.finalUrl).pathname)) structuredData.passwordProtected = true;
    else {
      structuredData.checked = true;
      Object.assign(structuredData, inspectJsonLd(page.text));
    }
  }
  if (structuredData.passwordProtected) {
    issues.push({
      id: "password",
      severity: "high",
      title: "The online store is password protected",
      detail: "AI apps and crawlers cannot open any page. Remove the password in Online Store → Preferences when the store is ready to sell.",
      platforms: ["chatgpt", "gemini", "claude", "other"],
    });
  } else if (structuredData.checked && !structuredData.product) {
    issues.push({
      id: "no_jsonld",
      severity: "medium",
      title: "Product pages have no Product structured data",
      detail: "The theme does not add schema.org Product JSON-LD. Search engines and AI apps read price and stock from it. Most Shopify themes add it; update or change the theme.",
      platforms: ["gemini", "chatgpt"],
    });
  } else if (structuredData.checked && !structuredData.offers) {
    issues.push({
      id: "jsonld_no_offer",
      severity: "medium",
      title: "Structured data has no price",
      detail: "The Product JSON-LD on product pages has no offers (price, currency, availability).",
      platforms: ["gemini", "chatgpt"],
    });
  }

  // catalogue data
  if (cat.total === 0) {
    issues.push({ id: "no_products", severity: "high", title: "No products on the Online Store", detail: "Publish products to the Online Store sales channel, then sync.", platforms: ["all"] });
  }
  if (cat.notOnline > 0) {
    issues.push({
      id: "not_online",
      severity: "low",
      title: "Active products not on the Online Store",
      detail: "These products are hidden from buyers and AI apps. Add them to the Online Store sales channel if they should be sold.",
      count: cat.notOnline,
      examples: await examples(merchant.id, { publishedOnline: false }),
      platforms: ["all"],
    });
  }
  if (cat.shortDescription > 0) {
    issues.push({
      id: "short_description",
      severity: "medium",
      title: "Short or missing descriptions",
      detail: "AI apps match buyers' questions against the description. Write at least two sentences: material, fit, use, care.",
      count: cat.shortDescription,
      platforms: ["all"],
    });
  }
  if (cat.noImage > 0) {
    issues.push({
      id: "no_image",
      severity: "high",
      title: "Products without an image",
      detail: "Products without images are rarely shown by AI shopping apps and Google.",
      count: cat.noImage,
      examples: await examples(merchant.id, { featuredImageUrl: null }),
      platforms: ["all"],
    });
  }
  if (cat.noCategory > 0) {
    issues.push({
      id: "no_category",
      severity: "low",
      title: "Products without a category",
      detail: "Set the Shopify product category (or at least a product type) so AI apps know what the item is.",
      count: cat.noCategory,
      platforms: ["shopify_agentic", "gemini"],
    });
  }
  if (cat.variants > 0 && cat.variantsNoBarcode / cat.variants > 0.5) {
    issues.push({
      id: "no_gtin",
      severity: "low",
      title: "Most variants have no barcode (GTIN)",
      detail: "Google Merchant Center uses GTINs to match products. Add the barcode for branded products; own-brand products can do without.",
      count: cat.variantsNoBarcode,
      platforms: ["gemini"],
    });
  }

  return {
    checkedAt: new Date().toISOString(),
    catalogue: cat,
    robots: { url: robotsUrl, fetched: Boolean(groups), status: "status" in robots ? robots.status : null },
    crawlers,
    structuredData,
    issues,
  };
}
