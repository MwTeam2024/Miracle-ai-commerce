import type { MerchantSetting } from "@prisma/client";
import { describe, expect, it } from "vitest";
import { CONNECTORS, connectorFor, type CheckInput } from "../app/modules/connectors/connectors.server";
import { PLATFORMS } from "../app/modules/connectors/platforms";
import { inspectJsonLd, isAllowed, parseRobots } from "../app/modules/connectors/readiness.server";
import { appEmbedDeepLink, embedEnabledIn } from "../app/modules/connectors/theme.server";

describe("robots.txt", () => {
  const robots = parseRobots(`
# Shopify default plus a block
User-agent: *
Disallow: /admin
Disallow: /cart
Allow: /products/*.json$
Sitemap: https://shop.example/sitemap.xml

User-agent: GPTBot
User-agent: OAI-SearchBot
Crawl-delay: 5
User-agent: PerplexityBot
Disallow: /

User-agent: Claude-SearchBot
Disallow: /products
Allow: /products/

User-agent: Googlebot
Disallow:
`);

  it("uses the * group for crawlers without their own group", () => {
    expect(isAllowed(robots, "Claude-User", "/products/shoe")).toBe(true);
    expect(isAllowed(robots, "Claude-User", "/cart")).toBe(false);
  });

  it("joins user-agent lines into one group, even with other records between them", () => {
    expect(isAllowed(robots, "OAI-SearchBot", "/products/shoe")).toBe(false);
    expect(isAllowed(robots, "PerplexityBot", "/products/shoe")).toBe(false);
    expect(isAllowed(robots, "gptbot", "/")).toBe(false);
  });

  it("lets the longest rule win, Allow on a tie, and empty Disallow allow all", () => {
    expect(isAllowed(robots, "Claude-SearchBot", "/products/shoe")).toBe(true);
    expect(isAllowed(robots, "Claude-SearchBot", "/products")).toBe(false);
    expect(isAllowed(robots, "Googlebot", "/cart")).toBe(true);
    expect(isAllowed(parseRobots("User-agent: *\nDisallow: /a\nAllow: /a"), "x", "/a")).toBe(true);
  });

  it("supports * and $ in paths", () => {
    const g = parseRobots("User-agent: *\nDisallow: /*.json$\nDisallow: /search*q=");
    expect(isAllowed(g, "x", "/products/a.json")).toBe(false);
    expect(isAllowed(g, "x", "/products/a.json?x=1")).toBe(true);
    expect(isAllowed(g, "x", "/search?type=p&q=shoe")).toBe(false);
  });

  it("allows everything without rules", () => {
    expect(isAllowed([], "OAI-SearchBot", "/products/a")).toBe(true);
  });
});

describe("product structured data", () => {
  const page = (...blocks: unknown[]) => blocks.map((b) => `<script type="application/ld+json">${typeof b === "string" ? b : JSON.stringify(b)}</script>`).join("\n");

  it("finds Product with offers and GTIN", () => {
    expect(inspectJsonLd(page({ "@context": "https://schema.org", "@type": "Product", name: "Shoe", gtin13: "8901234567890", offers: { "@type": "Offer", price: "1999.00", priceCurrency: "INR" } }))).toEqual({
      product: true,
      offers: true,
      gtin: true,
    });
  });

  it("reads ProductGroup variants and @graph, and skips broken JSON", () => {
    const html = page("{ broken", {
      "@graph": [
        { "@type": "Organization", name: "Store" },
        { "@type": "ProductGroup", name: "Shoe", hasVariant: [{ "@type": "Product", gtin: "123", offers: { price: 10 } }] },
      ],
    });
    expect(inspectJsonLd(html)).toEqual({ product: true, offers: true, gtin: true });
  });

  it("reports missing data", () => {
    expect(inspectJsonLd("<html><body>No data</body></html>")).toEqual({ product: false, offers: false, gtin: false });
    expect(inspectJsonLd(page({ "@type": "Product", name: "Shoe" }))).toEqual({ product: true, offers: false, gtin: false });
  });
});

describe("theme app embed", () => {
  const settings = (blocks: Record<string, unknown>, header = "") =>
    `${header}${JSON.stringify({ current: { blocks }, presets: { Default: { blocks: {} } } })}`;
  const ours = "shopify://apps/miracle-ai-commerce/blocks/chat-embed/0b3b2f2e-1111-2222-3333-444455556666";

  it("is on when our block is in the current settings and not disabled", () => {
    expect(embedEnabledIn(settings({ a: { type: ours, disabled: false } }, "/* auto-generated */\n"))).toBe(true);
    expect(embedEnabledIn(settings({ a: { type: ours, disabled: true } }))).toBe(false);
    expect(embedEnabledIn(settings({ a: { type: "shopify://apps/other/blocks/chat-embed-x/1" } }))).toBe(false);
  });

  it("follows a preset named in current", () => {
    expect(embedEnabledIn(JSON.stringify({ current: "Dawn", presets: { Dawn: { blocks: { a: { type: ours } } } } }))).toBe(true);
  });

  it("links to the theme editor with our embed", () => {
    expect(appEmbedDeepLink("demo.myshopify.com", "abc123")).toBe("https://demo.myshopify.com/admin/themes/current/editor?context=apps&activateAppId=abc123/chat-embed");
    expect(appEmbedDeepLink("demo.myshopify.com", undefined)).toBe("https://demo.myshopify.com/admin/themes/current/editor?context=apps");
  });
});

describe("platform connectors", () => {
  const input = (over: Partial<CheckInput> = {}): CheckInput => ({
    merchant: { id: "m1", name: "Demo", shopDomain: "demo.myshopify.com", primaryDomain: null, country: "IN" },
    settings: { aiShoppingEnabled: true, widgetEnabled: true, mcpEnabled: true } as MerchantSetting,
    enabledByMerchant: true,
    productsShown: 12,
    readiness: null,
    ucp: null,
    appEmbed: { enabled: true, theme: "Dawn" },
    listings: {},
    apiKey: "abc123",
    ...over,
  });
  const ucpServed = { served: true, status: 200, version: "2026-08-25", mcpEndpoint: "https://demo.myshopify.com/api/ucp/mcp", permalinkEndpoint: "https://demo.myshopify.com/buy" };
  const status = async (key: string, over: Partial<CheckInput> = {}) => (await CONNECTORS[key].checkIntegrationStatus(input(over))).status;

  it("has one connector per platform, with the platform's capabilities", () => {
    expect(Object.keys(CONNECTORS).sort()).toEqual(PLATFORMS.map((p) => p.key).sort());
    for (const p of PLATFORMS) expect(CONNECTORS[p.key].capabilities).toEqual(p.capabilities);
    expect(connectorFor("constructor")).toBeUndefined();
  });

  it("store chat: live only with products and the app embed on", async () => {
    expect(await status("own_widget")).toBe("ACTIVE");
    const off = await CONNECTORS.own_widget.checkIntegrationStatus(input({ appEmbed: { enabled: false, theme: "Dawn" } }));
    expect(off.status).toBe("NEEDS_MERCHANT_ACTION");
    expect(off.steps.find((s) => s.id === "app_embed")?.url).toContain("activateAppId=abc123/chat-embed");
    expect(await status("own_widget", { productsShown: 0 })).toBe("NEEDS_MERCHANT_ACTION");
    expect(await status("own_widget", { settings: { aiShoppingEnabled: true, widgetEnabled: false, mcpEnabled: true } as MerchantSetting })).toBe("DISABLED");
  });

  it("our MCP server: live with products, shows the store address", async () => {
    const r = await CONNECTORS.own_mcp.checkIntegrationStatus(input());
    expect(r.status).toBe("ACTIVE");
    expect(r.steps.find((s) => s.id === "endpoint")?.url).toBe("https://app.example.test/mcp/store/demo.myshopify.com");
  });

  it("Shopify agentic: native when the store serves UCP, error when it cannot be reached", async () => {
    expect(await status("shopify_agentic", { ucp: ucpServed })).toBe("NATIVE_SHOPIFY");
    expect(await status("shopify_agentic", { ucp: { served: false, status: null, version: null, mcpEndpoint: null, permalinkEndpoint: null, error: "timeout" } })).toBe("ERROR");
    expect(await status("shopify_agentic", { ucp: { served: false, status: 404, version: null, mcpEndpoint: null, permalinkEndpoint: null } })).toBe("NEEDS_MERCHANT_ACTION");
  });

  it("ChatGPT and Claude: waiting for our directory review until approved", async () => {
    expect(await status("chatgpt")).toBe("NEEDS_OUR_REVIEW");
    expect(await status("chatgpt", { ucp: ucpServed })).toBe("NATIVE_SHOPIFY");
    expect(await status("chatgpt", { listings: { chatgpt: "APPROVED" } })).toBe("ACTIVE");
    expect(await status("claude")).toBe("NEEDS_OUR_REVIEW");
    expect(await status("claude", { listings: { claude: "APPROVED" } })).toBe("ACTIVE");
    expect(await status("claude", { settings: { aiShoppingEnabled: true, widgetEnabled: true, mcpEnabled: false } as MerchantSetting })).toBe("NEEDS_MERCHANT_ACTION");
  });

  it("Gemini: always the merchant's Merchant Center; checkout only in its regions", async () => {
    const india = await CONNECTORS.gemini.checkIntegrationStatus(input());
    expect(india.status).toBe("NEEDS_MERCHANT_ACTION");
    expect(india.steps.find((s) => s.id === "ucp_checkout")?.done).toBe(true);
    const us = await CONNECTORS.gemini.checkIntegrationStatus(input({ merchant: { ...input().merchant, country: "US" } }));
    expect(us.steps.find((s) => s.id === "ucp_checkout")?.done).toBe(false);
    expect((await CONNECTORS.gemini.createCart({}, {})).ok).toBe(false);
  });

  it("hidden platforms are disabled", async () => {
    for (const key of Object.keys(CONNECTORS)) expect(await status(key, { enabledByMerchant: false })).toBe("DISABLED");
  });
});
