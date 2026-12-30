import { describe, expect, it } from "vitest";
import { aiOrderDataOf, ATTRIBUTION_RETRY_MS, attributionOf, attributionRetryDelay, type JourneyOrder } from "../app/modules/agentic/ai-orders.server";
import { classifyOrder, hostOf, sourceFromAppName, sourceFromHost, sourceFromUtm, utmSourceOf } from "../app/modules/agentic/attribution";
import {
  checkProduct,
  hiddenFromSearchOf,
  ISSUES,
  restrictedGroupOf,
  reviewsOf,
  unclearOption,
  words,
  type CatalogProduct,
} from "../app/modules/agentic/catalog-rules";
import { agenticAdminUrl, checkStore, type StoreFacts } from "../app/modules/agentic/store-rules";
import { aiSearchOf, storeFactsOf } from "../app/modules/agentic/visibility.server";
import { toProductRow, toVariantRow, type AdminProduct, type AdminVariant } from "../app/modules/catalog/normalize";
import { reduceOrderPayload } from "../app/modules/commerce/orders.server";

const LONG = "Soft organic cotton t-shirt with a relaxed fit. ".repeat(8); // 64 words

const good: CatalogProduct = {
  title: "Organic Cotton T-shirt",
  descriptionText: LONG,
  productType: "T-shirt",
  vendor: "Acme",
  tags: ["organic", "cotton"],
  status: "ACTIVE",
  publishedOnline: true,
  imageCount: 4,
  category: "Apparel & Accessories > Clothing > Clothing Tops > T-Shirts",
  minPrice: 29,
  options: [{ name: "Size", values: ["S", "M", "L"] }],
  hiddenFromSearch: false,
  reviewCount: 12,
  variants: [{ barcode: "0123456789012" }, { barcode: "0123456789029" }],
};

describe("Shopify Catalog checks (one product)", () => {
  it("a complete product can appear and scores 100", () => {
    expect(checkProduct(good)).toEqual({ eligible: true, score: 100, issues: [] });
  });

  it("each Shopify requirement leaves the product out", () => {
    const cases: [Partial<CatalogProduct>, string][] = [
      [{ title: " " }, "no_title"],
      [{ status: "DRAFT" }, "not_active"],
      [{ status: "ARCHIVED" }, "not_active"],
      [{ status: "UNLISTED" }, "unlisted"],
      [{ publishedOnline: false }, "not_online"],
      [{ imageCount: 0 }, "no_image"],
      [{ minPrice: 0 }, "zero_price"],
      [{ minPrice: null }, "zero_price"],
      [{ hiddenFromSearch: true }, "hidden_search"],
      [{ category: "Food, Beverages & Tobacco > Beverages > Alcoholic Beverages > Wine" }, "restricted"],
    ];
    for (const [change, issue] of cases) {
      const r = checkProduct({ ...good, ...change });
      expect(r.eligible, issue).toBe(false);
      expect(r.issues, issue).toContain(issue);
      expect(ISSUES[r.issues.find((i) => i === issue)!].kind).toBe("blocker");
    }
  });

  it("weak listings stay eligible but lose points", () => {
    const r = checkProduct({
      ...good,
      descriptionText: "Nice shirt.",
      imageCount: 1,
      category: null,
      vendor: "",
      productType: null,
      tags: [],
      reviewCount: null,
      options: [{ name: "Style", values: ["S", "M", "L"] }],
      variants: [{ barcode: null }, { barcode: "123" }],
    });
    expect(r.eligible).toBe(true);
    expect(r.issues).toEqual(["short_description", "few_images", "no_category", "no_brand", "no_barcode", "unclear_options", "no_reviews", "no_type", "no_tags"]);
    // 20 + 10 + 15 + 10 + 5 (half the variants) + 10 + 10 + 5 + 5 = 90
    expect(r.score).toBe(10);
  });

  it("partial credit for medium descriptions and two images", () => {
    const r = checkProduct({ ...good, descriptionText: "word ".repeat(30), imageCount: 2 });
    expect(r.score).toBe(100 - 10 - 5);
  });

  it("counts words", () => {
    expect(words("  one two\nthree ")).toBe(3);
    expect(words(null)).toBe(0);
  });
});

describe("categories Shopify leaves out", () => {
  it("matches the listed groups on category or product type", () => {
    expect(restrictedGroupOf({ category: "Food, Beverages & Tobacco > Beverages > Alcoholic Beverages > Beer", productType: null })).toBe("Alcohol");
    expect(restrictedGroupOf({ category: null, productType: "Vape" })).toBe("Tobacco and vaping");
    expect(restrictedGroupOf({ category: "Health & Beauty > Health Care > Medicine & Drugs", productType: null })).toBe("Prescription and medical");
    expect(restrictedGroupOf({ category: "Sporting Goods > Outdoor Recreation > Hunting & Shooting > Airsoft", productType: null })).toBe("Weapons and ammunition");
    expect(restrictedGroupOf({ category: "Uncategorized", productType: null })).toBe("Uncategorized");
    expect(restrictedGroupOf({ category: null, productType: null, title: "Shipping Protection" })).toBe("Product add-on");
    expect(restrictedGroupOf({ category: null, productType: "Event tickets" })).toBe("Event tickets");
  });

  it("does not flag ordinary products with similar words", () => {
    for (const p of [
      { category: "Home & Garden > Kitchen & Dining > Barware > Wine Glasses", productType: "Glassware" },
      { category: "Arts & Entertainment > Hobbies & Creative Arts > Arts & Crafts > Glue Guns", productType: null },
      { category: "Hardware > Tools > Nail Guns", productType: null },
      { category: "Health & Beauty > Personal Care > Massage & Relaxation > Massage Guns", productType: null },
      { category: "Apparel & Accessories > Clothing > Clothing Tops > T-Shirts", productType: "T-shirt", title: "Team spirit tee" },
      { category: null, productType: null, title: "Gift card" },
    ]) {
      expect(restrictedGroupOf(p), JSON.stringify(p)).toBeNull();
    }
  });
});

describe("option names", () => {
  it("flags generic names holding sizes or colours, and swapped names", () => {
    expect(unclearOption([{ name: "Style", values: ["XL", "L"] }])).toBe("Style");
    expect(unclearOption([{ name: "Option1", values: ["Red", "Blue"] }])).toBe("Option1");
    expect(unclearOption([{ name: "Color", values: ["S", "M"] }])).toBe("Color");
  });

  it("accepts clear names, single values and real styles", () => {
    expect(unclearOption([{ name: "Size", values: ["S", "M"] }])).toBeNull();
    expect(unclearOption([{ name: "Title", values: ["Default Title"] }])).toBeNull();
    expect(unclearOption([{ name: "Style", values: ["Slim fit", "Regular fit"] }])).toBeNull();
  });
});

describe("metafields read by the sync", () => {
  it("hidden from search engines and reviews", () => {
    expect(hiddenFromSearchOf([{ namespace: "seo", key: "hidden", value: "1" }])).toBe(true);
    expect(hiddenFromSearchOf([{ namespace: "seo", key: "hidden", value: "0" }])).toBe(false);
    expect(hiddenFromSearchOf([])).toBe(false);
    expect(
      reviewsOf([
        { namespace: "reviews", key: "rating", type: "rating", value: '{"value":"4.6","scale_min":"1.0","scale_max":"5.0"}' },
        { namespace: "reviews", key: "rating_count", type: "number_integer", value: "37" },
      ]),
    ).toEqual({ rating: 4.6, count: 37 });
    expect(reviewsOf([])).toEqual({ rating: null, count: null });
  });

  it("the sync saves the checks with the product", () => {
    const product: AdminProduct = {
      id: "gid://shopify/Product/7",
      handle: "tee",
      title: "Organic Cotton T-shirt",
      description: LONG,
      productType: "T-shirt",
      vendor: "Acme",
      tags: ["organic"],
      status: "ACTIVE",
      onlineStoreUrl: null,
      publishedAt: "2026-12-01T00:00:00Z",
      updatedAt: "2026-12-02T00:00:00Z",
      category: { fullName: "Apparel & Accessories > Clothing > Clothing Tops > T-Shirts" },
      options: [{ name: "Size", optionValues: [{ name: "S" }, { name: "M" }] }],
      featuredMedia: { preview: { image: { url: "https://cdn.example/a.jpg", altText: null } } },
    };
    const v = (n: number): AdminVariant => ({
      id: `gid://shopify/ProductVariant/${n}`,
      title: n === 1 ? "S" : "M",
      sku: null,
      barcode: null,
      price: "25.00",
      compareAtPrice: null,
      availableForSale: true,
      inventoryQuantity: 3,
      inventoryPolicy: "DENY",
      taxable: true,
      position: n,
      selectedOptions: [{ name: "Size", value: n === 1 ? "S" : "M" }],
      inventoryItem: { id: `gid://shopify/InventoryItem/${n}`, requiresShipping: true },
    });
    const row = toProductRow(product, [toVariantRow(v(1), "USD"), toVariantRow(v(2), "USD")], { currency: "USD", excludedTags: [] }, {
      media: [],
      metafields: [
        { id: "gid://shopify/Metafield/1", namespace: "seo", key: "hidden", type: "number_integer", value: "1" },
        { id: "gid://shopify/Metafield/2", namespace: "reviews", key: "rating_count", type: "number_integer", value: "4" },
      ],
    });
    expect(row).toMatchObject({ hiddenFromSearch: true, reviewCount: 4, aiEligible: false });
    expect(row.aiIssues).toEqual(["hidden_search", "few_images", "no_barcode"]);
    expect(row.aiScore).toBe(100 - 10 - 10);
    expect(row.aiCheckedAt).toBeInstanceOf(Date);
    // seo/reviews metafields are not shown to AI apps as product details
    expect(row.metafields).toEqual([]);
  });
});

describe("store requirements and AI channels", () => {
  const live: StoreFacts = {
    shopDomain: "acme.myshopify.com",
    isDevStore: false,
    plan: "Grow",
    passwordProtected: false,
    policyTypes: ["TERMS_OF_SERVICE", "PRIVACY_POLICY", "REFUND_POLICY", "SHIPPING_POLICY"],
    shipsTo: ["US", "CA"],
  };

  it("a live US store can appear in every channel it sells to", () => {
    const r = checkStore(live);
    expect(r.storeOk).toBe(true);
    expect(r.checks.find((c) => c.id === "agentic")).toMatchObject({ state: "manual", url: "https://admin.shopify.com/store/acme/apps/agentic" });
    expect(Object.fromEntries(r.channels.map((c) => [c.key, c.state]))).toEqual({ chatgpt: "ready", copilot: "ready", google: "ready", meta: "ready" });
  });

  it("countries decide per channel", () => {
    const au = checkStore({ ...live, shipsTo: ["AU", "NZ"] });
    expect(Object.fromEntries(au.channels.map((c) => [c.key, c.state]))).toEqual({ chatgpt: "country", copilot: "country", google: "ready", meta: "ready" });
    const india = checkStore({ ...live, shipsTo: ["IN"] });
    expect(india.channels.filter((c) => c.state === "country").map((c) => c.key)).toEqual(["chatgpt", "copilot", "google"]);
  });

  it("development stores, passwords and missing policies block every channel", () => {
    for (const facts of [{ ...live, isDevStore: true }, { ...live, passwordProtected: true }, { ...live, policyTypes: ["PRIVACY_POLICY"] }, { ...live, plan: "Pause and Build" }]) {
      const r = checkStore(facts);
      expect(r.storeOk).toBe(false);
      expect(r.channels.every((c) => c.state === "store_blocked")).toBe(true);
    }
    const missing = checkStore({ ...live, policyTypes: ["PRIVACY_POLICY"] }).checks.find((c) => c.id === "policies");
    expect(missing?.title).toBe("Missing: Terms of service, Return and refund policy");
  });

  it("not yet checked: unknown, not blocked", () => {
    const r = checkStore({ ...live, passwordProtected: null, policyTypes: null, shipsTo: null });
    expect(r.storeOk).toBeNull();
    expect(r.channels.map((c) => c.state)).toEqual(["unknown", "unknown", "unknown", "unknown"]);
  });

  it("store facts from saved settings", () => {
    const f = storeFactsOf(
      { shopDomain: "acme.myshopify.com", isDevStore: false, shopifyPlan: "Basic" },
      {
        readiness: { structuredData: { checked: true, passwordProtected: false } },
        policies: [
          { type: "TERMS_OF_SERVICE", source: "shopify", summary: "Terms" },
          { type: "REFUND_POLICY", source: "shopify", summary: "" , url: null },
          { type: "PRIVACY_POLICY", source: "merchant", summary: "note" },
        ],
        policiesSyncedAt: new Date(),
        shipsToCountries: ["US"],
        shopInfoCheckedAt: new Date(),
      },
    );
    expect(f).toEqual({ shopDomain: "acme.myshopify.com", isDevStore: false, plan: "Basic", passwordProtected: false, policyTypes: ["TERMS_OF_SERVICE"], shipsTo: ["US"] });
    expect(storeFactsOf({ shopDomain: "a.myshopify.com", isDevStore: true, shopifyPlan: null }, null)).toMatchObject({ passwordProtected: null, policyTypes: null, shipsTo: null });
    expect(agenticAdminUrl("acme.myshopify.com")).toBe("https://admin.shopify.com/store/acme/apps/agentic");
  });
});

describe("AI attribution of orders", () => {
  it("referrer hosts and utm_source values", () => {
    expect(sourceFromHost("https://chatgpt.com/c/abc")).toBe("chatgpt");
    expect(sourceFromHost("www.perplexity.ai")).toBe("perplexity");
    expect(sourceFromHost("https://gemini.google.com/app")).toBe("gemini");
    expect(sourceFromHost("https://copilot.microsoft.com/")).toBe("copilot");
    expect(sourceFromHost("https://claude.ai/chat/1")).toBe("claude");
    expect(sourceFromHost("https://www.google.com/")).toBeNull(); // AI Mode cannot be told from search
    expect(sourceFromHost("https://notchatgpt.com.evil.example/")).toBeNull();
    expect(sourceFromUtm("chatgpt.com")).toBe("chatgpt");
    expect(sourceFromUtm("Perplexity")).toBe("perplexity");
    expect(sourceFromUtm("newsletter")).toBeNull();
    expect(utmSourceOf("/products/tee?utm_source=chatgpt.com&utm_medium=referral")).toBe("chatgpt.com");
    expect(utmSourceOf("https://acme.com/?x=1")).toBeNull();
    expect(hostOf("not a url at all")).toBeNull();
  });

  it("the app that created the order means agentic checkout", () => {
    expect(sourceFromAppName("ChatGPT")).toBe("chatgpt");
    expect(sourceFromAppName("Microsoft Copilot")).toBe("copilot");
    expect(sourceFromAppName("Online Store")).toBeNull();
    expect(sourceFromAppName("Facebook & Instagram")).toBeNull();
    expect(classifyOrder({ appName: "OpenAI ChatGPT", visits: [{ referrerUrl: "https://perplexity.ai" }] })).toEqual({ source: "chatgpt", via: "AGENTIC_CHECKOUT" });
    expect(classifyOrder({ appName: "Online Store", visits: [{ referrerUrl: "https://www.google.com" }, { landingPage: "/p?utm_source=perplexity" }] })).toEqual({
      source: "perplexity",
      via: "REFERRAL",
    });
    expect(classifyOrder({ appName: "Online Store", visits: [{ referrerUrl: "https://www.google.com" }] })).toBeNull();
  });

  it("reads the Admin API order (first visit first)", () => {
    const o: JourneyOrder = {
      id: "gid://shopify/Order/9001",
      name: "#1042",
      createdAt: "2026-12-20T10:00:00Z",
      updatedAt: "2026-12-20T11:00:00Z",
      processedAt: "2026-12-20T10:00:00Z",
      cancelledAt: null,
      displayFinancialStatus: "PAID",
      displayFulfillmentStatus: "UNFULFILLED",
      app: { name: "Online Store" },
      currentTotalPriceSet: { shopMoney: { amount: "58.00", currencyCode: "USD" } },
      totalRefundedSet: { shopMoney: { amount: "0.0" } },
      customerJourneySummary: {
        ready: true,
        firstVisit: { source: "chatgpt.com", referrerUrl: "https://chatgpt.com/", landingPage: "/products/tee?utm_source=chatgpt.com", utmParameters: { source: "chatgpt.com" } },
        lastVisit: { source: "direct", referrerUrl: null, landingPage: "/", utmParameters: null },
      },
    };
    expect(attributionOf(o)).toEqual({ source: "chatgpt", via: "REFERRAL" });
    expect(aiOrderDataOf(o)).toMatchObject({ shopifyOrderId: 9001n, name: "#1042", total: "58.00", currency: "USD", financialStatus: "PAID" });
    expect(attributionOf({ ...o, customerJourneySummary: null })).toBeNull();
  });

  it("the webhook keeps only the referrer host and utm_source", async () => {
    const r = await reduceOrderPayload({
      id: 1,
      name: "#1",
      total_price: "10.00",
      currency: "USD",
      source_name: "web",
      created_at: "2026-12-20T10:00:00Z",
      referring_site: "https://chatgpt.com/c/123?email=buyer@example.com",
      landing_site: "/products/tee?utm_source=chatgpt.com&email=buyer@example.com",
    });
    expect(r).toMatchObject({ source_name: "web", referrer_host: "chatgpt.com", utm_source: "chatgpt.com", created_at: "2026-12-20T10:00:00Z" });
    expect(JSON.stringify(r)).not.toContain("buyer@example.com");
  });
});

describe("looking at a new order again", () => {
  const notReady = { found: true as const, ai: null, journeyReady: false };
  it("waits while Shopify has not linked the buyer's visits, then stops", () => {
    expect(attributionRetryDelay(notReady, 0)).toBe(ATTRIBUTION_RETRY_MS[0]);
    expect(attributionRetryDelay(notReady, 1)).toBe(ATTRIBUTION_RETRY_MS[1]);
    expect(attributionRetryDelay(notReady, 2)).toBe(ATTRIBUTION_RETRY_MS[2]);
    expect(attributionRetryDelay(notReady, ATTRIBUTION_RETRY_MS.length)).toBeNull();
  });
  it("stops when there is an answer", () => {
    expect(attributionRetryDelay({ found: false }, 0)).toBeNull();
    expect(attributionRetryDelay({ found: true, ai: null, journeyReady: true }, 0)).toBeNull();
    expect(attributionRetryDelay({ found: true, ai: { source: "chatgpt", via: "REFERRAL" }, saved: true }, 0)).toBeNull();
  });
});

describe("AI search (store's own pages)", () => {
  it("is empty until the readiness check ran", () => {
    expect(aiSearchOf(null)).toBeNull();
    expect(aiSearchOf({ readiness: null })).toBeNull();
  });
  it("lists blocked crawlers and the product page data", () => {
    const v = aiSearchOf({
      readiness: {
        checkedAt: "2026-12-29T06:00:00Z",
        crawlers: [
          { agent: "OAI-SearchBot", platform: "chatgpt", purpose: "ChatGPT search results", allowed: false },
          { agent: "Googlebot", platform: "gemini", purpose: "Google", allowed: true },
          { agent: "Bingbot", platform: "other", purpose: "Bing", allowed: null },
        ],
        structuredData: { url: "https://shop.example/products/a", checked: true, passwordProtected: false, product: true, offers: true, gtin: false },
      },
    });
    expect(v?.blocked).toEqual(["OAI-SearchBot"]);
    expect(v?.productData).toEqual({ url: "https://shop.example/products/a", product: true, offers: true, gtin: false });
    expect(v?.passwordProtected).toBe(false);
  });
  it("a password store has no product page data", () => {
    const v = aiSearchOf({
      readiness: {
        checkedAt: "2026-12-29T06:00:00Z",
        crawlers: [],
        structuredData: { url: "https://shop.example/products/a", checked: false, passwordProtected: true, product: false, offers: false, gtin: false },
      },
    });
    expect(v).toMatchObject({ passwordProtected: true, productData: null, blocked: [] });
  });
});
