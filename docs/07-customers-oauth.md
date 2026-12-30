# Buyer login, AI app login (OAuth) and store pages

For developers and the person who sets up the app. This covers what the "Final Technical Architecture" plan added
to the existing app: buyers may log in with their store account (the plan required it before cart; since
2026-12-29 carts and checkout also work as a guest, see "Guest checkout" below), AI apps (ChatGPT, Claude, any MCP
client) connect with OAuth, every store gets a public page, and the merchant gets an API. Nothing here replaces the existing MCP server, store chat widget, AI page or Buy links: they
keep working as before (plan section 8: existing routes stay).

Addresses (one app answers all of them; each is optional and falls back to `SHOPIFY_APP_URL`):

| Name below | Setting | Plan's example |
|---|---|---|
| `SITE` | `SHOPIFY_APP_URL` | `https://miracle-ai-commerce.com` |
| `AUTH` | `OAUTH_ISSUER` | `https://auth.miracle-ai-commerce.com` |
| `MCP` | `MCP_SERVER_URL` | `https://mcp.miracle-ai-commerce.com` |
| `API` | `API_BASE_URL` | `https://api.miracle-ai-commerce.com` |

The buyer login callback is `AUTH/api/commerce/customer/callback` (or `CUSTOMER_ACCOUNT_REDIRECT_URI`). The app
stops with an error naming these settings when they are on different domains: the buyer's cookie must be shared
between them. On Render
today all four are the one Render address.

## Guest checkout (2026-12-29)

Carts and checkout no longer need the buyer's login, on MCP and on our store pages. Why: AI app directories
(ChatGPT's app directory) reject apps that make people sign up or log in before they can buy, and the store's own
Shopify checkout asks for the email and address anyway.

| Scope | Without a login | With a login |
|---|---|---|
| `stores:discover`, `products:read` | yes | yes |
| `cart:read`, `cart:write`, `checkout:create` (`GUEST_SCOPES`) | yes: a guest cart (no buyer on it) | the cart is the buyer's; Shopify's checkout fills in their details |
| `orders:read` | only the order of a guest checkout made in this conversation (`checkout_id`, which only that conversation knows) | the buyer's orders at that store |
| `customer:authenticate` (profile) | no | yes |

- MCP `securitySchemes`: every tool is `noauth` + `oauth2` except `get_customer_profile` (`oauth2` only); a tool
  that needs the login still answers `AUTH_REQUIRED` with `_meta["mcp/www_authenticate"]`.
- A logged-in buyer's cart called without their token asks for the login again (`AUTH_REQUIRED`), it is not shown.
- A guest cart is taken over by the buyer when they log in and use it.
- `create_cart` with the buyer's `country`: a store that does not deliver there answers `INVALID` (`details.reason: "country"`)
  with the countries it delivers to (`merchant_settings.shipsToCountries`, read by the AI visibility checks). Items Shopify
  will not sell (sold out, or not sold in that country) give `OUT_OF_STOCK` instead of an empty cart, and
  `create_checkout` refuses a cart without items.

## Three logins, kept apart

| Login | Who | How | Code |
|---|---|---|---|
| Merchant | Store owner installs the app | Shopify app OAuth (unchanged) | `app/shopify.server.ts` |
| AI app | ChatGPT, Claude, any MCP client, on behalf of one buyer at one store | Our own OAuth 2.1 server: PKCE (S256), client metadata documents and dynamic registration, refresh token rotation | `app/modules/oauth/` |
| Buyer | A person who shops at one store | The store's Shopify customer account (Customer Account API, PKCE). We never see a password | `app/modules/customers/` |

A ChatGPT or Claude user is not a buyer at any store until they log in with that store's customer account. A
login at Store A gives nothing at Store B: every session, token and connection row carries one `merchantId`.

## Flow: buyer in an AI app

1. The AI app calls a tool that needs the buyer's login: `track_order` / `retrieve_order_details` for an order not
   made in this conversation, or `get_customer_profile`. Carts and checkout work without it (guest checkout); a
   buyer who logged in gets their details filled in at Shopify's checkout.
2. On `MCP/mcp` and `MCP/mcp/store/{shop}`: the tool result says `AUTH_REQUIRED` and carries
   `_meta["mcp/www_authenticate"]`. ChatGPT shows its "Connect" button from that. On `MCP/mcp/secure` and
   `MCP/mcp/store/{shop}/secure`: every call without a token gets `401` with `WWW-Authenticate`, so the login
   happens when the app is added (works with every MCP client that supports OAuth).
3. The app reads `MCP/.well-known/oauth-protected-resource/<mcp path>`, then `AUTH/.well-known/oauth-authorization-server`.
4. The app identifies itself: ChatGPT with its metadata document URL as `client_id`
   (`https://chatgpt.com/oauth/client.json`, fetched and cached 24 hours); Claude and others with
   `POST AUTH/oauth/register`. Only public clients (no secret); redirect URIs must be `https`, loopback `http` or an
   app scheme.
5. `GET AUTH/oauth/authorize`: the buyer picks the store (skipped when the MCP address names one), sees what the app
   asks for, and presses "Continue". That `POST` starts the store's Shopify login and sets a browser cookie
   (`__Host-mac_buyer` on one host; `__Secure-mac_buyer` for the shared domain when the addresses are subdomains).
6. Shopify sends the buyer to `AUTH/api/commerce/customer/callback`. We check the browser cookie (a login link
   opened in another browser gives no code), exchange Shopify's code, check the ID token (issuer, audience, expiry,
   nonce), read the customer's id, name and email, and save them encrypted.
7. We send the app our own code (5 minutes, single use, with `iss`). The app exchanges it at `POST AUTH/oauth/token`
   with its PKCE verifier and gets an access token (1 hour) and a refresh token (30 days).
8. MCP calls carry `Authorization: Bearer <token>`. The token works only for its store and only on the MCP address
   family it was issued for (`/mcp...` or `/mcp/store/{shop}...`).

Tokens are random strings; only their SHA-256 hash is stored. A refresh gives a new pair and ends the old one. A
refresh token or code used twice ends the whole login (likely stolen). `POST AUTH/oauth/revoke` ends a login at once.
The buyer's Shopify token is stored encrypted and put on the store's cart (`cartBuyerIdentityUpdate`) so Shopify's
checkout knows the customer.

## Flow: buyer on our store pages

- `SITE/stores` lists stores that are on, listed and have a page name. `SITE/stores/{slug}` and the merchant's own
  link `SITE/s/{slug}` show the products (browsing never needs a login).
- "Buy" without a login sends the buyer to `SITE/stores/{slug}/login`, then to Shopify, then back to the page.
  After it the page shows "Logged in as …" and Buy creates the cart and opens the store's own Shopify checkout.
- The login is per store and per browser (7 days). `SITE/stores/{slug}/logout` ends it.
- Our own scripts can use `API/api/commerce/stores/{slug}/auth/start`, `/connect`, `API/api/commerce/customer/me`
  and `/logout` (cookie; CORS for `SITE` only when the API is on its own subdomain). `connect` records the buyer's
  store connection (plan's `StoreConnection`) with our site as the app and answers the store's MCP address.

## What each AI app may do (scopes)

| Scope | Tools |
|---|---|
| `stores:discover` | `search_stores`, `get_store` |
| `products:read` | `search_products`, `get_product_details`, `get_product_variants`, `compare_products`, `recommend_products`, `check_inventory`, `get_store_policies` |
| `customer:authenticate` | `get_customer_profile` (only on the OAuth addresses) |
| `cart:read` | `get_cart`, `estimate_shipping` |
| `cart:write` | `create_cart`, `update_cart`, `apply_discount` |
| `checkout:create` | `create_checkout`, `confirm_checkout`, `cancel_checkout` |
| `orders:read` | `track_order`, `retrieve_order_details`: only the buyer's own orders at the store they logged in to |

An app that asks for no scope gets all but `orders:read`. Browsing (`stores:discover`, `products:read`) never
needs a token. A cart made with a token belongs to that buyer: no other caller sees it. A cart made before the
login is taken over by the buyer at first use.

Which surfaces ask for a login:

| Surface | Buyer login |
|---|---|
| `MCP/mcp`, `MCP/mcp/store/{shop}` (+ `/secure`) | Yes, at every store, for cart, checkout, orders and profile. Browsing is open |
| `SITE/stores`, `SITE/s/{slug}` | Yes, before Buy |
| Store chat widget, `SITE/ai/{shop}` page and its Buy links, `/api/v1` (our backends) | No (existing surfaces, unchanged) |
| App proxy MCP (`https://{store}/apps/miracle-commerce/mcp`) | Browsing only: it cannot show a login, so buyer steps answer `DENIED` with the store's MCP address |

## Merchant settings

App → Settings → "Store page and buyer login":

- Page name (`slug`): lowercase letters, digits and single `-`, 3 to 63 characters, some names reserved. Set at install from the shop name
  (`my-shop.myshopify.com` → `my-shop`), with a random ending if taken.
- Show in the store list (`isListed`). An unlisted store still works through its own link.
- Description and logo (`https` only).
- Buyer login is always on (no switch: the plan makes it required). The section shows whether it can work at this
  store: "Buyer login is ready" when the store publishes its customer account login, otherwise what to change.
  The same check is `buyer_login` in the merchant API.

## Merchant API

The plan's merchant routes, for our dashboard or the merchant's own tools. Auth: the Shopify session token App
Bridge gives the embedded app, `Authorization: Bearer <token>` (checked by the Shopify library like every admin
page). A token only ever reaches its own store; another store's id is `404`.

| Request | Does |
|---|---|
| `GET API/api/merchant/stores` | The token's store (as a list of one) |
| `GET API/api/merchant/stores/{id}` | Store details: addresses, switches, `buyer_login` readiness |
| `POST API/api/merchant/stores/{id}/settings` | JSON, any of `slug`, `is_listed`, `description`, `logo_url`, `store_chat`, `ai_apps`, `payment_links`. Cash on Delivery stays in the admin page |
| `POST API/api/merchant/stores/{id}/enable`, `/disable` | AI shopping on or off |
| `DELETE API/api/merchant/stores/{id}` | Disconnect: AI shopping off, hidden from the store list, every buyer login and AI app connection ended. The app stays installed |
| `GET API/api/merchant/analytics?days=30` | Products, AI searches, connected buyers, carts, checkouts, orders, revenue (1 to 90 days) |

## Data stored

| Table | What | Personal data |
|---|---|---|
| `customers` | One row per buyer across stores (no data, only an id) | No |
| `store_customer_accounts` | Buyer at one store: Shopify customer id | Email and name encrypted, email hash |
| `customer_sessions` | Web or OAuth login at one store | Shopify token encrypted |
| `customer_login_requests` | A login in progress (15 minutes) | No (hashes and encrypted PKCE verifier) |
| `oauth_clients` | Registered AI apps | No |
| `store_connections` | Buyer + store + app, with the allowed scopes | No |
| `oauth_codes`, `oauth_tokens` | Hashes only | No |

- App uninstalled: every token, connection and session at that store is revoked and the Shopify tokens are
  deleted (`app/modules/merchants/lifecycle.server.ts`).
- `customers/redact`: the buyer's account, sessions and connections at that store are deleted; a buyer with no
  store left is deleted. `customers/data_request` counts the accounts.
- Maintenance (every 15 minutes, `pruneLogins`) ends expired logins and deletes their Shopify tokens, and deletes
  old login requests, codes and tokens, and registered apps that never got a token (after 30 days).

## Setup before it works on a real store

1. **Database**: `npm run setup` (runs `prisma migrate deploy`). Render does this at start, so the next push to
   `main` changes the live database: new tables and columns and a page name for every store. The migration was
   tested on a copy of the old schema with data in it. Carts and checkout work without a login; order history and
   the profile ask for it, so steps 2 to 5 are needed for those.
2. **Callback URL at Shopify**: `shopify.app.render.toml` has
   `[customer_authentication] redirect_uris = ["https://miracle-ai-commerce.onrender.com/api/commerce/customer/callback"]`.
   Push it with `npm run deploy -- --config render`. Shopify CLI 5.2.9 does not list this section in its local
   schema; if the deploy refuses it, update the CLI. The laptop config has the section commented out so
   `npm run dev` keeps working. A production domain needs its own callback URL there
   (`https://auth.<domain>/api/commerce/customer/callback` with the plan's subdomains).
3. **New scope** `customer_read_customers`: merchants approve it the next time they open the app.
4. **Protected customer data**: Dev Dashboard → app → API access → request access to protected customer data
   with the name and email fields (Level 2). Live stores need Shopify's approval of that request.
5. **Each store**: Shopify admin → Settings → Customer accounts → new customer accounts on. App → Settings shows
   whether the store's login can be found. Checked 2026-12-25 on our development store (password page on): its
   login documents answer and our code reads them.
6. **Merchant**: App → Settings → check the page name and the buyer login banner.

Not yet tried against real Shopify (the automated tests fake it): the Customer Account login itself, and whether
Shopify accepts our app's customer token on the cart. If the cart step is refused it is logged
(`cart buyer identity not set`) and checkout still works, without the customer filled in.

## Connecting AI apps

| App | Address | Login |
|---|---|---|
| ChatGPT (developer mode → Apps → Create) | `MCP/mcp` (all stores) or `MCP/mcp/store/{shop}` | OAuth. ChatGPT registers itself; the login appears when a cart step needs it |
| Claude (Settings → Connectors → Add custom connector) | `MCP/mcp/secure` or `MCP/mcp/store/{shop}/secure` | OAuth at connect time |
| Other MCP clients with OAuth | the `/secure` addresses | OAuth at connect time |
| Clients without OAuth | `MCP/mcp` | Browse only |

A public MCP address does not list the app in any AI platform's directory: that is a separate submission per
platform (needs Karam's approval, as all launches do).

## Plan → code

| Plan | Where | Notes |
|---|---|---|
| Multi-tenant database | `prisma/schema.prisma`, migration `20261225000000_customers_oauth` | Store tables are guarded by `forMerchant`; `customers` and `oauth_clients` have no store and are refused by it on purpose |
| Store discovery: marketplace + own link | `app/modules/marketplace/`, routes `stores.*`, `s.$slug`, `api.commerce.stores*` | |
| Customer routes (`/api/commerce/*`, incl. `connect`) | routes `api.commerce.*` | |
| Merchant routes (`/api/merchant/*`) | `app/modules/merchants/merchant-api.server.ts`, routes `api.merchant.*` | Shopify session token |
| Customer login | `app/modules/customers/`, `requireBuyer` and `GUEST_SCOPES` in `app/modules/tools/scope.server.ts` | **Differs from the plan** since 2026-12-29: optional for cart and checkout (guest checkout), needed for orders and the profile; on MCP and store pages |
| Onboarding check: store's customer accounts | `buyerLoginReadiness` in `customer-login.server.ts`; Settings banner; merchant API | Sees what is public; Shopify's approval of the app shows only as a failed login |
| OAuth 2.1 server for AI apps | `app/modules/oauth/`, routes `oauth.*`, `[.]well-known.*` | **Differs from the plan**: built in the app. The plan prefers Auth0 or Keycloak (needs an account or a server); its third option, a Node OpenID provider, is closest to this. Opaque tokens, not JWT: the store, buyer, app and scopes are looked up from the token's row |
| MCP gateway | `app/modules/protocols/mcp/` | Existing server kept; `endpoints.server.ts` adds the token check |
| Tool registry and scopes | `app/modules/tools/` | Every tool declares one scope |
| Hostinger VPS, Nginx, PM2 | [06-deploy.md](06-deploy.md), `deploy/nginx/`, `ecosystem.config.cjs` | Files ready; nothing is on a VPS yet. Test hosting is still Render |
| Subdomains `api.`, `mcp.`, `auth.` | `app/env.server.ts`, `app/modules/oauth/origins.server.ts` | `API_BASE_URL`, `MCP_SERVER_URL`, `OAUTH_ISSUER`, `CUSTOMER_ACCOUNT_REDIRECT_URI` (tested both ways) |
| `cdn.` subdomain | Not used | The plan says "if needed"; the app serves its own files |

## Production checklist from the plan

| Check | State |
|---|---|
| Merchant can install the public Shopify app | Works today on the development store; App Store listing not done (needs approval) |
| Many stores connect independently | Yes (one `merchants` row per shop, tenant guard) |
| Store A cannot reach Store B's credentials | Yes: tenant guard tests; a Store A token gets `401` on Store B's address |
| Store list shows only stores that are on and listed | Yes (tested) |
| Own store links work | Yes (`/s/{slug}`, also for unlisted stores; tested) |
| Login before add to cart | Yes, every store (tested on MCP and on the store page) |
| Buyer sessions kept per store | Yes (tested: logged in at A is not logged in at B) |
| MCP OAuth with PKCE | Yes (tested end to end with a fake Shopify) |
| Expired and revoked tokens refused | Yes (tested) |
| Variants checked against Shopify | Yes (existing live check before every cart) |
| Cart steps safe to retry | Checkout and order: yes (`idempotency_key`). `create_cart` makes a new cart per call |
| Checkout opens the right store | Yes (the store's own Shopify checkout URL; the variant must belong to the store) |
| Orders need the buyer's login | Yes on MCP (`orders:read`, own orders at the login's store only) |
| Webhook HMAC | Yes (existing, `authenticate.webhook`) |
| Uninstall revokes and removes credentials | Yes (tested) |
| AI platform tests | Not done: needs the deploy, then a real ChatGPT and Claude connection |
