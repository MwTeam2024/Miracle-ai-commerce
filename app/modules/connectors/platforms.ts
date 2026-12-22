// AI platforms and surfaces we track per merchant. Facts come from docs/01-research.md (checked 2026-12-21).
// The status per merchant comes from the connector checks (connectors.server.ts, checks.server.ts).

export type Capabilities = {
  discovery: boolean;
  cart: boolean;
  inChatCheckout: boolean;
  cod: boolean;
  regions: string[] | "all";
  protocol: "mcp" | "ucp" | "acp" | "web" | "none";
};

export type PlatformDef = {
  key: string;
  name: string;
  kind: "EXTERNAL_AI" | "OWN_SURFACE" | "SHOPIFY";
  capabilities: Capabilities;
  notes: string;
};

export const FACTS_CHECKED_AT = new Date("2026-12-21T00:00:00Z");

export const PLATFORMS: PlatformDef[] = [
  {
    key: "own_widget",
    name: "Store chat widget",
    kind: "OWN_SURFACE",
    capabilities: { discovery: true, cart: true, inChatCheckout: false, cod: true, regions: "all", protocol: "web" },
    notes: "Theme app extension. Hands off to Shopify checkout; COD through draft orders with OTP.",
  },
  {
    key: "own_mcp",
    name: "Our MCP server (ChatGPT plugin, Claude connector)",
    kind: "OWN_SURFACE",
    capabilities: { discovery: true, cart: true, inChatCheckout: false, cod: false, regions: "all", protocol: "mcp" },
    notes: "One listing for all merchants; needs OpenAI / Anthropic directory review and Karam's approval.",
  },
  {
    key: "shopify_agentic",
    name: "Shopify Agentic Storefronts",
    kind: "SHOPIFY",
    capabilities: { discovery: true, cart: true, inChatCheckout: false, cod: false, regions: "all", protocol: "ucp" },
    notes: "Shopify syndicates products to AI platforms; the merchant switches it on in Shopify admin.",
  },
  {
    key: "chatgpt",
    name: "ChatGPT",
    kind: "EXTERNAL_AI",
    capabilities: { discovery: true, cart: false, inChatCheckout: false, cod: false, regions: "all", protocol: "mcp" },
    notes: "Instant Checkout wound down (March 2026); buyer pays on the store. Reached through our plugin or Shopify Catalog.",
  },
  {
    key: "gemini",
    name: "Google Gemini / AI Mode",
    kind: "EXTERNAL_AI",
    capabilities: { discovery: true, cart: false, inChatCheckout: true, cod: false, regions: ["US", "CA", "AU"], protocol: "ucp" },
    notes: "Products come from the merchant's Google Merchant Center; UCP checkout only in US, CA and AU.",
  },
  {
    key: "claude",
    name: "Claude",
    kind: "EXTERNAL_AI",
    capabilities: { discovery: true, cart: false, inChatCheckout: false, cod: false, regions: "all", protocol: "mcp" },
    notes: "No merchant programme; reached through our MCP connector after directory review.",
  },
];
