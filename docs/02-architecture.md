# Architecture

Design for the Universal Agentic Commerce Platform, based on [01-research.md](01-research.md).
Principle: Shopify stays the source of truth for products, prices, stock, checkout and orders. We keep a synced copy
for search, plus our own records (conversations, carts, checkouts, attribution, audit).

## Big picture

```
                 Buyers                                           Merchants
   ┌──────────────┬──────────────┬─────────────┐            Shopify admin (embedded app)
   │ Store chat   │ ChatGPT /    │ Other agents│                     │
   │ widget       │ Claude plugin│ (MCP, UCP)  │                     ▼
   └──────┬───────┴──────┬───────┴──────┬──────┘        ┌──────────────────────────┐
          │ app proxy    │ MCP          │ MCP / REST    │ Dashboard (Polaris)      │
          ▼              ▼              ▼               └────────────┬─────────────┘
   ┌─────────────────────────────────────────────────┐               │
   │ Commerce Gateway (one Node.js app)              │◄──────────────┘
   │  tools: search_products … get_store_policies    │
   │  agent: LLM service (local or OpenAI) + tools   │
   │  commerce engine: carts, checkouts, orders      │
   │  connectors: platform status + capabilities     │
   └───────┬───────────────┬───────────────┬─────────┘
           │               │               │
     PostgreSQL       Redis + BullMQ    Shopify APIs
     (Prisma)         (jobs, limits)    Admin GraphQL (sync, draft orders, webhooks)
                                        Storefront API (carts → checkoutUrl)
                                        Shopify Catalog / UCP (optional, for agents)
```

## Code layout

One Shopify app (React Router template, TypeScript) plus one worker process. Modules are folders with a small
public `index.ts`; other modules import only that.

```
Miracle AI Commerce/        (repository root)
  app/
    routes/                  thin: parse input, call a module, return output
      app.*.tsx              merchant dashboard (Polaris web components, no Tailwind)
      webhooks.*.tsx         Shopify webhooks (HMAC checked by the Shopify library)
      api.*.ts               gateway REST for our own surfaces
      mcp.ts                 our MCP server (one endpoint, all merchants)
      proxy.*.ts             storefront app proxy (chat widget, COD page)
    modules/
      merchants/             install, onboarding steps, settings, uninstall and data deletion
      shopify/               admin client, encrypted session storage, storefront tokens, bulk sync, webhook handlers
      catalog/               product + variant store, search (PostgreSQL full text + trigram; semantic later)
      commerce/              carts, checkouts, orders, discounts, shipping and tax estimates
      payments/              Shopify checkout URL, COD (draft order + OTP), payment links, reconciliation
      agent/                 LLM service (provider interface), conversation loop, prompt, guardrails
      tools/                 one file per tool: input schema, authorisation, handler, output schema
      protocols/mcp/         MCP server binding of the tools
      protocols/ucp/         UCP client (Shopify Catalog, Cart, Checkout MCP; store /.well-known/ucp)
      protocols/acp/         interface only (see research)
      connectors/            chatgpt, gemini, claude, shopify-agentic, own-widget, own-mcp
      security/              crypto (AES-256-GCM), rate limits, idempotency, audit log
      analytics/             counters for the dashboard
      jobs/                  BullMQ queues: product-sync, webhook-processing, reconciliation, connector-checks
  worker.ts                  runs the BullMQ workers (PM2 process 2)
  prisma/schema.prisma       see the draft in this folder
  extensions/
    chat-widget/             theme app extension (app embed): chat-loader.js (button, every page) loads chat-widget.js on click
```

## Main flows

### 1. Install and onboarding
1. Merchant installs → Shopify OAuth (managed install, token exchange).
2. `afterAuth`: create or re-activate `merchants` row; store the offline token **encrypted** in
   `shopify_credentials` (custom session storage, because the stock Prisma session storage keeps tokens in plain
   text).
3. Register webhooks (declared in `shopify.app.miracle-ai-commerce.toml`): products create/update/delete, inventory_levels/update,
   orders create/updated/cancelled, app/uninstalled, app_subscriptions/update, GDPR topics.
4. Create a Storefront API access token (`storefrontAccessTokenCreate`) and store it encrypted.
5. Queue a full product sync (bulk operation).
6. Create `merchant_platform_connections` rows for every platform and run each connector's status check.
7. The dashboard shows each step's progress and what the merchant has to do themselves (for example, switch on
   Shopify's Agentic channel or link Google Merchant Center).

### 2. Product sync
- Full sync: Admin GraphQL bulk operation → JSONL → upsert products and variants in batches. If Shopify refuses the
  bulk query (bulk queries not enabled for the app), a "paged-sync" job reads 5 products per request instead.
- Updates: product and inventory webhooks → `webhook_events` (unique Shopify webhook ID = idempotency) → job → upsert.
- Nightly reconciliation job compares `updatedAt` and fixes drift.
- Only products published to the Online Store and not excluded by the merchant are searchable.

### 3. Discovery (tools)
`search_products` → catalog module → SQL with merchant filter, price range, attributes, availability →
results with merchant name. Live stock and price are re-checked from Shopify (Storefront API) before a cart is
created, because the synced copy can be minutes old.

- AI page (`/ai/{shop}`, `/ai/{shop}/llms.txt`): products and Buy links for AI assistants that read a link (no plugin).
  A Buy link (`/ai/{shop}/buy?v=&q=`) creates nothing on our side: a small page forwards the buyer to the store's own
  checkout permalink (`https://{store}/buy/...`, from the store's `/.well-known/ucp`; legacy `/cart/...` otherwise).
  The AI assistant asks for the delivery details in the chat and adds them after `#`, so they are filled in at
  checkout without ever reaching our server or its request log.
  When the store offers Cash on Delivery (switch on and a way to send codes) every Buy link opens our own short page
  instead, also when the AI assistant ignored the page's guide (assistants treat web pages as untrusted): the details
  are filled in from `#`, "Send code" runs create_cart + create_checkout (cod, channel LINK) which texts a 6-digit
  code, and "Place order" runs confirm_checkout with it. No checkout page; the order exists only after the code.
  The page links to the same Buy link with `&pay=online` (the store's checkout, details carried over).

### 4. Cart and checkout
| Mode | When | How |
|---|---|---|
| Shopify checkout (default) | Online payment | Storefront API `cartCreate` with lines + cart attribute `Ordered via` → `checkoutUrl` → buyer pays in Shopify checkout |
| Cash on Delivery | Merchant enabled COD, total under the merchant's COD limit | Draft order with "due on fulfillment" payment terms → OTP to buyer's phone → `draftOrderComplete` (built and tested in `miracle-ai-shopping-agent`) |
| Payment link | Agent surfaces without a browser cart | Draft order invoice URL |
| Protocol checkout | Only if Shopify grants checkout permission | Checkout MCP `complete_checkout` (later) |

Every checkout needs an explicit buyer confirmation (button, OTP, or the platform's own confirmation) recorded in
`checkouts.buyer_confirmed_at`. Checkout creation uses an idempotency key, so a retried tool call never creates two
orders.

### 5. Orders and attribution
`orders/create` webhook → match the cart attribute or draft order ID to our `checkouts` row → `orders` row with the
surface and platform. Refunds and cancellations come from `orders/updated` and `orders/cancelled`.

## Connector interface

```ts
type ConnectionStatus =
  | "native_shopify"          // Shopify already handles it (e.g. Agentic Storefronts)
  | "needs_merchant_action"   // merchant must do something on the platform; we show the steps
  | "needs_our_review"        // waiting for the platform to approve our plugin/listing
  | "active" | "not_in_region" | "unsupported" | "error" | "disabled";

interface Capabilities {
  discovery: boolean; cart: boolean; inChatCheckout: boolean; cod: boolean;
  regions: string[] | "all"; protocol: "mcp" | "ucp" | "acp" | "web" | "none";
}

interface PlatformConnector {
  key: string;                                     // "chatgpt", "gemini", "claude", "own_widget", ...
  capabilities(merchant: Merchant): Capabilities;  // from verified facts, reviewed by date
  checkStatus(merchant: Merchant): Promise<{ status: ConnectionStatus; reason: string; steps?: string[] }>;
  registerMerchant?(merchant: Merchant): Promise<Result>;   // only where an official API exists
  publishProducts?(merchant: Merchant): Promise<Result>;
  updateProducts?(merchant: Merchant, ids: string[]): Promise<Result>;
}
```

Search, carts, checkouts and orders are not per-platform: every surface calls the same tools. A connector only
describes and checks how a platform reaches those tools.

## AI layer

- **LLM service** with one interface (`chat(messages, tools) → message | tool calls`) and providers:
  `ollama` (local `miracle-e2b` or another local model) and `openai`. Which one is the default is a decision for
  the team and Karam (see research).
- The model gets only tool names, schemas and tool results. Never tokens, never raw admin data.
- Every tool call goes through: input validation (zod) → authorisation (merchant scope, surface, buyer consent) →
  handler → output filter → `agent_actions` row.
- Write tools (`create_cart`, `update_cart`, `create_checkout`, `apply_discount`) need a commerce session; `create_checkout`
  also needs buyer confirmation.
- Our own MCP server exposes the same tools to ChatGPT, Claude and other agents.

## Tenancy and security

- Every merchant-owned table has `merchant_id`. Code reaches the database through `db.forMerchant(id)`, a Prisma
  client extension that adds the merchant filter to every query; a test checks that no query leaks across merchants.
- Shopify tokens and any temporary buyer data (COD address, phone) are encrypted with AES-256-GCM. The key comes from
  an environment variable with a key version, so keys can rotate.
- Webhook HMAC (Shopify library), app proxy signature check, rate limits per IP, merchant and surface (Redis),
  request size limits.
- Idempotency: unique Shopify webhook IDs, unique checkout idempotency keys, unique payment transaction keys.
- Audit log for merchant setting changes, checkouts, cancellations and uninstall.
- Uninstall: mark merchant, revoke surfaces at once; delete data after the GDPR `shop/redact` webhook (48 hours later).
- Buyer data: only what a checkout needs; COD details deleted after the order is created; phone stored as a hash.

## Running it

| Environment | Setup |
|---|---|
| Development (this laptop, Windows) | `shopify app dev` (Cloudflare tunnel), PostgreSQL 19 (installed), Redis-compatible server needed for BullMQ (not installed), Ollama |
| Production (later) | Linux VPS or AWS: Node.js (PM2: web + worker), PostgreSQL, Redis, Sentry, HTTPS, backups |
