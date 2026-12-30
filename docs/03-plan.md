# Development plan

Phases follow the spec (section 13), adjusted by [01-research.md](01-research.md). Each phase ends with working
code, tests, API notes and setup steps. Nothing goes to a client store, the Shopify App Store or an AI platform
directory before Karam approves it.

**Status 2026-12-21:** the code for phases 1 to 7 is written. Checked: 139 unit tests (`npm test`), TypeScript,
ESLint (0 errors; warnings for `any` types at data boundaries), production build. **Not checked yet:** a run against a
real database, Redis and the development store. The "On the dev store" tests below are the next step.

## Phase 0: decisions and setup (before code)

| Item | Status |
|---|---|
| Karam's approval | Approved to build (DECISION_LOG D-015, 2026-12-21). Launch needs his approval separately |
| LLM default | Local `miracle-e2b` via Ollama (guided mode). OpenAI optional (`LLM_PROVIDER=openai`), only with approval: buyer messages would leave our servers |
| Shopify app registration | Done 2026-12-21: app "Miracle AI Commerce", config `shopify.app.miracle-ai-commerce.toml` (do not run `config:link` again) |
| PostgreSQL | Installed (service `postgresql-x64-19`); user `commerce` and its password still to set (05-setup.md step 2) |
| Redis | Optional in development (jobs run in the web process). Required in production |
| Protected customer data access | To request for the new app: orders; name, email, phone, address |
| Bulk queries | Dev Dashboard → Settings → Access requests → Enable bulk queries (full product sync). Without it the paged sync runs |
| SMS provider for COD | Open. Twilio and MSG91 senders are written but untested; Indian numbers need DLT registration |
| Plan prices | Open (Karam). Example file: `prisma/plans.example.json` |

## Phase 1: Shopify foundation
Deliverables:
- TypeScript app from the Shopify React Router template; PostgreSQL + Prisma with the schema in `prisma/`.
- Encrypted session storage on `shopify_credentials` (AES-256-GCM, key version).
- Install → `merchants` + `merchant_settings` rows; onboarding steps recorded.
- Storefront API token created and stored encrypted.
- Full product sync with a bulk operation (BullMQ job), then product, inventory and uninstall webhooks with idempotency
  on `webhook_events`.
- GDPR webhooks (`customers/data_request`, `customers/redact`, `shop/redact`) and data deletion.
- Dashboard: store connection, sync progress, product count, webhook health (Polaris web components).

Tests and checks:
- Unit: crypto round-trip, tenant-scope extension (a query for merchant A never returns merchant B rows),
  webhook idempotency (same webhook ID twice = one update).
- On the dev store: install, sync all products, edit a product in Shopify → change appears within a minute,
  uninstall → surfaces off, `shop/redact` → data gone.

**Status:** done in code. Unit tests: encryption, tenant scope (checked against the schema), webhook idempotency,
product normalisation. Dev store tests pending.

## Phase 2: commerce gateway
- Catalog search: full text + trigram on title, type, vendor, tags, options; filters for price, availability,
  merchant, attributes; Hindi/Hinglish product words (reuse the rule parser from `universal-agent`).
- Gateway REST for our own surfaces; live price and stock re-check before carts.
- Merchant registry for multi-merchant search (only merchants with `mcpEnabled`).
- Tests: search quality set (50 queries with expected products on the dev store), live re-check catches a price change.

**Status:** done in code (trigram search, filters, multi-store search, live re-check, REST gateway). Unit tests:
query parser (English and Hinglish), search SQL. The 50-query quality set needs synced products: pending.

## Phase 3: AI integration
- LLM service with `ollama` and `openai` providers; tool registry (spec section 8 tools) with zod schemas,
  authorisation and `agent_actions` logging.
- Conversation storage with retention (messages deleted after `messageRetentionDays`).
- Our MCP server (one endpoint, all merchants) with the same tools.
- Chat widget (theme app extension) moved from `miracle-ai-shopping-agent`.
- Tests: tool authorisation (a tool call for a merchant that switched AI off is denied), prompt-injection cases from
  product descriptions, no tool can read tokens.

**Status:** done in code (17 tools: the spec's 15 plus `confirm_checkout` and `cancel_checkout`; MCP server; chat
widget; conversation retention). Unit tests: tool registry, input validation, log redaction, MCP protocol.
Prompt-injection and model tests need a model run: pending.

## Phase 4: checkout
- Storefront API carts with discounts and buyer country; `checkoutUrl` hand-off with the `Ordered via` attribute.
- COD with OTP through draft orders (port from `miracle-ai-shopping-agent`); real SMS provider (needs a decision and
  cost approval; test mode never on live stores).
- Shipping and tax estimates from the Storefront API cart (`cost` fields, delivery groups).
- Order sync and attribution from order webhooks; refunds and cancellations.
- Tests: idempotent checkout creation, COD limit, OTP limits, attribution of a test order end to end.

**Status:** done in code. Shipping and tax come from Shopify (draft order calculation for estimates). Real SMS and
the end-to-end order attribution test are pending.

## Phase 5: AI platform connectors
- Connectors with real capability reports: `shopify_agentic` (status of the merchant's Agentic channel where the
  API allows it, else merchant steps), `chatgpt` (our plugin listing + organic visibility checks), `gemini`
  (Merchant Center steps; checkout only in supported regions), `claude` (our connector listing), `own_widget`,
  `own_mcp`. Copilot and Perplexity after research.
- UCP client (Shopify Catalog/Cart/Checkout MCP) with our hosted agent profile, for agent flows that need it.
- ACP adapter interface only.
- AI-readiness checks per merchant: product data completeness, crawler access (robots.txt for OAI-SearchBot),
  structured data on product pages.
- Submissions: our MCP server to the ChatGPT plugin directory and Claude connector directory (needs Karam's approval).

**Status:** done in code (six connectors with the common interface, readiness checks, UCP client, ACP interface).
Unit tests: robots.txt rules, structured data, app embed detection, connector statuses. Directory submissions wait
for approval (`npm run submission`).

## Phase 6: SaaS dashboard
- Overview, Shopify integration, AI platform connections (status + merchant steps), products (errors, exclusions,
  sync history), commerce (carts, checkouts, orders), settings (policies, COD, language, privacy).
- Billing with the Shopify Billing API and `subscription_plans` (prices need a business decision).

**Status:** done in code (six pages, Billing API). Plans are not seeded: prices are open.

## Phase 7: production
- Hosting (VPS or AWS), PM2 (web + worker), PostgreSQL backups, Redis, Sentry, structured logs.
- Security review, load test of search and webhooks, checkout tests on a real store, App Store review checklist.

**Status:** PM2 file, worker, `/healthz`, Sentry (no personal data), Redis rate limits, load test script, key rotation
script and [06-deploy.md](06-deploy.md). No server yet; security review and load test pending.

## Phase 8: buyer login, AI app login, store pages

From the "Final Technical Architecture" plan: buyers log in with their store's customer account before they add to
cart (every store), AI apps connect with OAuth 2.1 (PKCE), every store gets a public page and a place in the store
list, merchants get an API, and the plan's `api.` / `mcp.` / `auth.` subdomains and Hostinger VPS files are ready.

**Status:** built and tested (unit tests, plus an end-to-end run on a scratch database with Shopify faked, on one
host and on subdomains). Not yet deployed. Needs the Shopify callback URL deployed, the new `customer_read_customers`
scope, protected customer data (name, email) and new customer accounts on each store. Open decision: the plan
prefers Auth0 or Keycloak for the AI app login; it is built into the app for now. See
[07-customers-oauth.md](07-customers-oauth.md).

## Next steps

1. Create the database and `.env`, link the new Shopify app, request protected customer data access (05-setup.md).
2. Run on the development store and work through the manual checklist in 05-setup.md.
3. Decisions: SMS provider, plan prices, production hosting.
4. Karam's approval before any client store, App Store listing or ChatGPT / Claude directory submission.
