import type { Channel, ConnectionStatus, MerchantSetting, SubmissionStatus } from "@prisma/client";
import { mcpUrl } from "../../env.server";
import type { SurfaceKey } from "../merchants/access.server";
import type { UcpDiscovery } from "../protocols/ucp/client.server";
import { executeTool } from "../tools/registry.server";
import type { ToolResult } from "../tools/types";
import { PLATFORMS, type Capabilities } from "./platforms";
import type { ReadinessReport } from "./readiness.server";
import { appEmbedDeepLink, type EmbedStatus } from "./theme.server";

// AI platform connectors (spec section 4C). One common interface; each connector does only what its platform
// really supports (docs/01-research.md). No connector pretends to enrol a merchant or publish products where the
// platform offers no way to do it: it reports the real status and the steps the merchant (or we) must take.

export type MerchantStep = { id: string; title: string; detail: string; url?: string; done: boolean };

export type CheckResult = {
  status: ConnectionStatus;
  reason: string;
  steps: MerchantStep[];
  capabilities: Capabilities;
};

export type PublishResult = { supported: boolean; products: number; message: string };

export type CheckInput = {
  merchant: { id: string; name: string; shopDomain: string; primaryDomain: string | null; country: string | null };
  settings: MerchantSetting;
  enabledByMerchant: boolean;
  productsShown: number;
  readiness: ReadinessReport | null;
  ucp: UcpDiscovery | null;
  appEmbed: EmbedStatus;
  /** Status of our own directory listings (ChatGPT app, Claude connector), by platform key. */
  listings: Record<string, SubmissionStatus | undefined>;
  apiKey?: string;
};

export type CallOpts = { merchantId?: string | null; ip?: string; conversationId?: string | null; actor?: string | null };

export interface PlatformConnector {
  readonly key: string;
  readonly capabilities: Capabilities;
  /** Connect the merchant. Own surfaces: nothing to send, the status says if they are live. Others: eligibility only. */
  registerMerchant(input: CheckInput): Promise<CheckResult>;
  /** Make products available. Own surfaces read the synced catalogue; other platforms take products from Shopify or Google. */
  publishProducts(input: CheckInput): Promise<PublishResult>;
  updateProducts(input: CheckInput, productIds: string[]): Promise<PublishResult>;
  searchProducts(args: Record<string, unknown>, opts: CallOpts): Promise<ToolResult>;
  createCart(args: Record<string, unknown>, opts: CallOpts): Promise<ToolResult>;
  initiateCheckout(args: Record<string, unknown>, opts: CallOpts): Promise<ToolResult>;
  retrieveOrder(args: Record<string, unknown>, opts: CallOpts): Promise<ToolResult>;
  checkIntegrationStatus(input: CheckInput): Promise<CheckResult>;
}

const capsOf = (key: string): Capabilities => PLATFORMS.find((p) => p.key === key)!.capabilities;

const unsupported = (message: string) => async (): Promise<ToolResult> => ({ ok: false, error: { code: "UNSUPPORTED", message } });

/** Commerce calls through our tools, as one of our own surfaces. */
function viaTools(surface: SurfaceKey, channel: Channel) {
  const call = (tool: string) => (args: Record<string, unknown>, o: CallOpts) =>
    executeTool(tool, args, { surface, channel, merchantId: o.merchantId ?? null, ip: o.ip, conversationId: o.conversationId ?? null, actor: o.actor ?? null });
  return {
    searchProducts: call("search_products"),
    createCart: call("create_cart"),
    initiateCheckout: call("create_checkout"),
    retrieveOrder: call("retrieve_order_details"),
  };
}

const step = (id: string, title: string, detail: string, done: boolean, url?: string): MerchantStep => ({ id, title, detail, done, ...(url ? { url } : {}) });

function crawlerStep(input: CheckInput, platform: string): MerchantStep | null {
  const crawlers = input.readiness?.crawlers.filter((c) => c.platform === platform) ?? [];
  if (!crawlers.length || crawlers.every((c) => c.allowed === null)) return null;
  const blocked = crawlers.filter((c) => c.allowed === false).map((c) => c.agent);
  return step(
    "crawlers",
    blocked.length ? `Allow ${blocked.join(", ")} in robots.txt` : "AI crawlers can read your product pages",
    blocked.length ? "Your robots.txt blocks these crawlers, so this AI app cannot read your products." : `robots.txt allows ${crawlers.map((c) => c.agent).join(", ")}.`,
    blocked.length === 0,
  );
}

function catalogueStep(input: CheckInput): MerchantStep {
  return step(
    "products",
    input.productsShown > 0 ? `${input.productsShown} products can be shown` : "Publish products to the Online Store",
    input.productsShown > 0
      ? "Active, in stock, on the Online Store and not excluded."
      : "AI shopping shows only active, in-stock products on the Online Store sales channel. Sync after publishing.",
    input.productsShown > 0,
  );
}

const passwordStep = (input: CheckInput): MerchantStep | null =>
  input.readiness?.structuredData.passwordProtected
    ? step("password", "Remove the store password", "Buyers coming from AI apps cannot open a password-protected store.", false, `https://${input.merchant.shopDomain}/admin/online_store/preferences`)
    : null;

function result(status: ConnectionStatus, reason: string, steps: (MerchantStep | null)[], key: string): CheckResult {
  return { status, reason, steps: steps.filter((s): s is MerchantStep => Boolean(s)), capabilities: capsOf(key) };
}

function base(key: string) {
  return {
    key,
    capabilities: capsOf(key),
    async registerMerchant(this: PlatformConnector, input: CheckInput) {
      return this.checkIntegrationStatus(input);
    },
  };
}

// ---------------------------------------------------------------- our own surfaces

const ownWidget: PlatformConnector = {
  ...base("own_widget"),
  async publishProducts(input) {
    return { supported: true, products: input.productsShown, message: "The store chat searches the synced catalogue directly; products are live after each sync." };
  },
  async updateProducts(input, ids) {
    return { supported: true, products: ids.length, message: "Product updates arrive through Shopify webhooks; nothing to send." };
  },
  ...viaTools("own_widget", "WIDGET"),
  async checkIntegrationStatus(input) {
    const s = input.settings;
    if (!input.enabledByMerchant || !s.aiShoppingEnabled || !s.widgetEnabled) {
      return result("DISABLED", "Switched off in Settings.", [], "own_widget");
    }
    const embed = step(
      "app_embed",
      input.appEmbed.enabled ? "Chat is switched on in your theme" : "Switch on the chat in your theme",
      input.appEmbed.enabled
        ? `App embed "AI shopping chat" is on in ${input.appEmbed.theme ?? "the live theme"}.`
        : input.appEmbed.enabled === null
          ? "We could not read the theme settings. Open the theme editor → App embeds and check that \"AI shopping chat\" is on."
          : "Open the theme editor → App embeds, switch on \"AI shopping chat\" and click Save.",
      input.appEmbed.enabled === true,
      appEmbedDeepLink(input.merchant.shopDomain, input.apiKey),
    );
    const steps = [catalogueStep(input), embed, passwordStep(input)];
    if (input.productsShown === 0) return result("NEEDS_MERCHANT_ACTION", "No products can be shown yet.", steps, "own_widget");
    if (input.appEmbed.enabled !== true) return result("NEEDS_MERCHANT_ACTION", "The chat is not switched on in the live theme.", steps, "own_widget");
    return result("ACTIVE", "Buyers can search, add to cart and check out from the chat on your store.", steps, "own_widget");
  },
};

const ownMcp: PlatformConnector = {
  ...base("own_mcp"),
  async publishProducts(input) {
    return { supported: true, products: input.productsShown, message: "Agents using our MCP server search the synced catalogue directly." };
  },
  async updateProducts(input, ids) {
    return { supported: true, products: ids.length, message: "Product updates arrive through Shopify webhooks; nothing to send." };
  },
  ...viaTools("own_mcp", "MCP"),
  async checkIntegrationStatus(input) {
    const s = input.settings;
    if (!input.enabledByMerchant || !s.aiShoppingEnabled || !s.mcpEnabled) {
      return result("DISABLED", "Outside AI assistants are switched off in Settings.", [], "own_mcp");
    }
    const url = `${mcpUrl()}/mcp/store/${input.merchant.shopDomain}`;
    const steps = [
      catalogueStep(input),
      step("endpoint", "Store MCP address", `AI agents and assistants that support MCP connectors can shop your store at ${url}.`, true, url),
      passwordStep(input),
    ];
    if (input.productsShown === 0) return result("NEEDS_MERCHANT_ACTION", "No products can be shown yet.", steps, "own_mcp");
    return result("ACTIVE", "AI agents can search, build carts and start checkout through our MCP server.", steps, "own_mcp");
  },
};

// ---------------------------------------------------------------- Shopify Agentic Storefronts (UCP, Shopify Catalog)

const AGENTIC_HELP = "https://help.shopify.com/en/search?q=agentic%20storefronts";

const shopifyAgentic: PlatformConnector = {
  ...base("shopify_agentic"),
  async publishProducts(input) {
    return {
      supported: false,
      products: input.productsShown,
      message: "Shopify syndicates products to AI apps itself (Shopify Catalog). The merchant manages it in Shopify admin; apps cannot publish for them.",
    };
  },
  async updateProducts() {
    return { supported: false, products: 0, message: "Shopify updates Shopify Catalog from the store's own product data." };
  },
  async searchProducts(args) {
    // Read-only discovery through the store's own UCP server (same data AI apps get from Shopify).
    const { ucpSearch } = await import("../protocols/ucp/client.server");
    const domain = String(args.domain ?? "");
    if (!domain) return { ok: false, error: { code: "INVALID_INPUT", message: "domain is required" } };
    try {
      return { ok: true, data: await ucpSearch(domain, String(args.query ?? ""), args.country ? String(args.country) : undefined) };
    } catch (err: any) {
      return { ok: false, error: { code: "UNAVAILABLE", message: String(err?.message ?? err).slice(0, 300) } };
    }
  },
  createCart: unsupported("Agents on Shopify Catalog use Shopify's own cart and checkout servers; our app is not in that path."),
  initiateCheckout: unsupported("Completing a checkout inside an agent needs Shopify's permission; buyers finish on the store's checkout page."),
  retrieveOrder: unsupported("Orders placed through Shopify Catalog are in Shopify admin; our app does not track them."),
  async checkIntegrationStatus(input) {
    if (!input.enabledByMerchant) return result("DISABLED", "Hidden by you.", [], "shopify_agentic");
    const u = input.ucp;
    const steps = [
      step(
        "ucp",
        u?.served ? `Store serves UCP${u.version ? ` (${u.version})` : ""}` : "Store does not answer UCP requests",
        u?.served
          ? "Shopify serves the Universal Commerce Protocol for your store, so AI agents can read your catalogue."
          : u?.error
            ? `We could not reach ${input.merchant.shopDomain}/.well-known/ucp (${u.error}).`
            : "Password-protected or paused stores do not answer UCP requests.",
        Boolean(u?.served),
      ),
      step(
        "agentic_storefronts",
        "Check Agentic Storefronts in Shopify admin",
        "Shopify decides eligibility. If it is offered to your store, switch on the AI channels you want (for example ChatGPT). Our app cannot do this for you.",
        false,
        AGENTIC_HELP,
      ),
      catalogueStep(input),
      passwordStep(input),
    ];
    if (u?.error && !u.served) return result("ERROR", "The store did not answer.", steps, "shopify_agentic");
    if (!u?.served) return result("NEEDS_MERCHANT_ACTION", "The store does not serve UCP right now.", steps, "shopify_agentic");
    return result("NATIVE_SHOPIFY", "Handled by Shopify. AI channels are managed in Shopify admin.", steps, "shopify_agentic");
  },
};

// ---------------------------------------------------------------- external AI platforms

const LISTING_DONE: SubmissionStatus[] = ["APPROVED"];

function listingStep(input: CheckInput, platform: string, label: string): MerchantStep {
  const st = input.listings[platform];
  const live = st ? LISTING_DONE.includes(st) : false;
  return step(
    "listing",
    live ? `Our ${label} is live` : `Our ${label} is waiting for review`,
    live
      ? "Buyers who add our app can shop your store in this AI assistant."
      : `Miracle AI Commerce has applied for the ${label} directory (status: ${st ? st.toLowerCase().replace(/_/g, " ") : "not submitted yet"}). Nothing to do on your side.`,
    live,
  );
}

const chatgpt: PlatformConnector = {
  ...base("chatgpt"),
  async publishProducts(input) {
    return { supported: false, products: input.productsShown, message: "ChatGPT takes products from Shopify Catalog (Agentic Storefronts), its own crawler, or our app. There is no API to send products." };
  },
  async updateProducts() {
    return { supported: false, products: 0, message: "No product API; ChatGPT reads Shopify Catalog and crawls the store." };
  },
  // Inside ChatGPT, buyers reach our merchants through our MCP app.
  ...viaTools("own_mcp", "MCP"),
  async checkIntegrationStatus(input) {
    if (!input.enabledByMerchant) return result("DISABLED", "Hidden by you.", [], "chatgpt");
    const listing = listingStep(input, "chatgpt", "ChatGPT app");
    const steps = [
      listing,
      step("shopify_catalog", "Shopify Catalog (Agentic Storefronts)", "If Shopify offers Agentic Storefronts to your store, switch on ChatGPT there. Products then appear in ChatGPT shopping results.", false, AGENTIC_HELP),
      crawlerStep(input, "chatgpt"),
      step("checkout", "Payment happens on your store", "ChatGPT sends buyers to your checkout page (Instant Checkout ended in March 2026). Cash on Delivery is not offered inside ChatGPT.", true),
      passwordStep(input),
    ];
    if (input.listings.chatgpt === "APPROVED" && input.settings.mcpEnabled && input.settings.aiShoppingEnabled) {
      return result("ACTIVE", "Buyers can shop your store through our ChatGPT app.", steps, "chatgpt");
    }
    if (input.ucp?.served) return result("NATIVE_SHOPIFY", "Through Shopify Catalog if you switch on ChatGPT in Agentic Storefronts.", steps, "chatgpt");
    return result("NEEDS_OUR_REVIEW", "Our ChatGPT app is waiting for OpenAI's review.", steps, "chatgpt");
  },
};

const GOOGLE_REGIONS = ["US", "CA", "AU"];

const gemini: PlatformConnector = {
  ...base("gemini"),
  async publishProducts(input) {
    return { supported: false, products: input.productsShown, message: "Gemini and AI Mode use the merchant's Google Merchant Center feed (Google & YouTube app). We check data quality only." };
  },
  async updateProducts() {
    return { supported: false, products: 0, message: "Product updates reach Google through the merchant's Merchant Center feed." };
  },
  searchProducts: unsupported("Google offers no product search API for third-party agents."),
  createCart: unsupported("Carts in Gemini are Google's; our app cannot create them."),
  initiateCheckout: unsupported("Google's agentic checkout is for participating merchants in the US, Canada and Australia, run by Google."),
  retrieveOrder: unsupported("Orders from Google checkout arrive in Shopify admin."),
  async checkIntegrationStatus(input) {
    if (!input.enabledByMerchant) return result("DISABLED", "Hidden by you.", [], "gemini");
    const inRegion = input.merchant.country ? GOOGLE_REGIONS.includes(input.merchant.country) : false;
    const gtin = input.readiness?.issues.find((i) => i.id === "no_gtin");
    const steps = [
      step("merchant_center", "Connect Google Merchant Center", "Install Google's \"Google & YouTube\" app in Shopify and connect a Merchant Center account. Gemini and AI Mode show products from that feed.", false, "https://apps.shopify.com/google"),
      step("gtin", gtin ? "Add barcodes (GTIN) where you have them" : "Barcodes look fine", gtin ? gtin.detail : "Most variants have a barcode.", !gtin),
      crawlerStep(input, "gemini"),
      inRegion
        ? step("ucp_checkout", "Google agentic checkout", "Your country can join Google's UCP checkout. Apply through Google's interest form; Shopify stores already speak UCP.", false, "https://developers.google.com/merchant/ucp")
        : step("ucp_checkout", "Checkout in Gemini is not offered in your country", "Google's buy button works only in the US, Canada and Australia. Buyers click through to your store.", true),
      passwordStep(input),
    ];
    return result(
      "NEEDS_MERCHANT_ACTION",
      inRegion ? "Connect Merchant Center; agentic checkout needs Google's approval." : "Connect Merchant Center so products can appear in Gemini and AI Mode.",
      steps,
      "gemini",
    );
  },
};

const claude: PlatformConnector = {
  ...base("claude"),
  async publishProducts(input) {
    return { supported: false, products: input.productsShown, message: "Claude has no merchant programme. Buyers reach your store through our MCP connector." };
  },
  async updateProducts() {
    return { supported: false, products: 0, message: "Nothing to send; our connector searches the synced catalogue." };
  },
  ...viaTools("own_mcp", "MCP"),
  async checkIntegrationStatus(input) {
    if (!input.enabledByMerchant) return result("DISABLED", "Hidden by you.", [], "claude");
    const steps = [
      listingStep(input, "claude", "Claude connector"),
      step("custom_connector", "Buyers can add the connector themselves", `Claude users can add ${mcpUrl()}/mcp/secure as a custom connector today.`, true),
      crawlerStep(input, "claude"),
      passwordStep(input),
    ];
    if (!input.settings.mcpEnabled || !input.settings.aiShoppingEnabled) {
      return result("NEEDS_MERCHANT_ACTION", "Switch on outside AI assistants in Settings.", steps, "claude");
    }
    if (input.listings.claude === "APPROVED") return result("ACTIVE", "Buyers can shop your store through our Claude connector.", steps, "claude");
    return result("NEEDS_OUR_REVIEW", "Our Claude connector is waiting for Anthropic's directory review.", steps, "claude");
  },
};

export const CONNECTORS: Record<string, PlatformConnector> = {
  own_widget: ownWidget,
  own_mcp: ownMcp,
  shopify_agentic: shopifyAgentic,
  chatgpt,
  gemini,
  claude,
};

export function connectorFor(key: string): PlatformConnector | undefined {
  return Object.hasOwn(CONNECTORS, key) ? CONNECTORS[key] : undefined;
}
