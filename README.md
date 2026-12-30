# Universal Agentic Commerce Platform (Shopify)

Multi-tenant Shopify app that lets buyers discover, compare and buy merchants' products through AI surfaces:
the store chat widget, our MCP server (for ChatGPT, Claude and other agents), a REST gateway for our own backends,
and status checks for ChatGPT, Gemini, Claude and Shopify Agentic Storefronts.

Status (2026-12-21): code for phases 1 to 7 is written. Unit tests, TypeScript, lint and the production build pass.
It runs on a development store (`miracle-agentic-commerce`) with PostgreSQL: product sync, search, carts and Shopify
checkout work through the store chat, the MCP server and the AI page. Not yet run: Redis and the worker, COD with a
real SMS provider, a production server. Karam approved building it (decision D-015 in the internal research repo);
launching to client stores, the App Store or AI directories needs his approval separately.

## Docs

- [docs/01-research.md](docs/01-research.md): what ChatGPT, Gemini, Claude, Shopify and the protocols (MCP, UCP, ACP)
  actually support, and what that changes in the spec
- [docs/02-architecture.md](docs/02-architecture.md): modules, flows, connector interface, security and tenancy
- [docs/03-plan.md](docs/03-plan.md): phases and their status
- [docs/04-api.md](docs/04-api.md): MCP server, commerce tools, REST gateway, widget API, errors, rate limits
- [docs/05-setup.md](docs/05-setup.md): run it on a Windows laptop with a development store
- [docs/06-deploy.md](docs/06-deploy.md): production server, PM2, Nginx, backups, key rotation, security checklist
- [docs/07-customers-oauth.md](docs/07-customers-oauth.md): buyer login, AI app login (OAuth), store pages, setup steps
- [docs/08-ai-visibility.md](docs/08-ai-visibility.md): Shopify agentic storefronts: store and product checks, listing score, orders from AI apps

## Code map

| Folder | What |
|---|---|
| `app/routes/app.*` | Merchant dashboard (Polaris web components): overview, AI visibility, products, AI platforms, carts and orders, settings, billing |
| `app/modules/agentic` | AI visibility: Shopify Catalog checks per product, store requirements per AI channel, orders from AI apps |
| `app/routes/mcp*.tsx`, `proxy.*`, `api.v1.*` | MCP server, app proxy (chat widget, store MCP), REST gateway |
| `app/routes/oauth.*`, `[.]well-known.*`, `stores.*`, `s.$slug`, `api.commerce.*`, `api.merchant.*` | AI app login (OAuth), store list and pages, buyer and merchant APIs |
| `app/modules/oauth`, `customers`, `marketplace` | OAuth server, buyer login with the store's customer account, store pages |
| `app/modules/catalog` | Product sync (bulk operation + webhooks), search (Hinglish parser, trigram), live price checks |
| `app/modules/commerce`, `payments` | Carts (Storefront API), checkout (Shopify checkout, payment links, COD with OTP), orders |
| `app/modules/tools` | The commerce tools every AI surface uses (validation, rate limits, logging) |
| `app/modules/agent` | Shopping agent: Ollama (local, default) or OpenAI, conversations |
| `app/modules/connectors`, `protocols` | AI platform connectors and readiness checks, MCP server, UCP client, ACP interface |
| `app/modules/merchants`, `security`, `jobs`, `billing` | Onboarding, tenant isolation, encryption, BullMQ jobs, Shopify Billing |
| `extensions/chat-widget` | Theme app embed (store chat) |
| `prisma/` | PostgreSQL schema and migration |
| `tests/` | Unit tests (`npm test`) |
| `worker.ts`, `ecosystem.config.cjs`, `scripts/` | Job worker, PM2 file, plans seed, submissions, load test, key rotation |
| `deploy/nginx/` | Nginx files for the VPS (main site, `api.`, `mcp.`, `auth.`) |

## Commands

```powershell
npm run dev          # shopify app dev (development store)
npm run worker       # job worker (only with REDIS_URL)
npm test             # unit tests
npm run typecheck    # TypeScript
npm run lint         # ESLint
npm run build        # production build
```

Related code in this folder: `../miracle-ai-shopping-agent` (first Shopify app: COD with OTP, MCP connector, chat
widget; parts were ported here) and `../universal-agent` (no-connector widget and AI pages for any store platform).
