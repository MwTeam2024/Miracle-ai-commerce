# API reference

For developers who connect an AI agent, a chat surface or a partner backend to the platform. Everything here is
served by the one web app (`npm run dev` locally, `commerce-web` under PM2 in production). `APP` below is the app's
public URL (`SHOPIFY_APP_URL`).

All AI surfaces call the same commerce tools (`app/modules/tools/`). Each call is validated with zod, rate limited,
checked against the merchant's settings and logged in `agent_actions` without personal data.

## Endpoints

| Endpoint | Who calls it | Auth |
|---|---|---|
| `POST APP/mcp` | AI agents (ChatGPT app, Claude connector, any MCP client): all connected stores | None (public). Only merchants with "outside AI assistants" on are searched |
| `POST APP/mcp/store/{shop}` | MCP client for one store. `{shop}` = `xyz.myshopify.com` or the store's own domain | None (public). 404 unknown store, 403 store has AI off |
| `POST https://{store}/apps/miracle-commerce/mcp` | Same store MCP server on the store's own domain (Shopify app proxy) | Shopify app proxy signature |
| `GET/POST https://{store}/apps/miracle-commerce/chat` | Our chat widget (theme app embed) | Shopify app proxy signature |
| `GET APP/ai/{shop}` (`?page=N`) | Any AI assistant that reads a link (ChatGPT, Gemini, Claude...), no plugin: products, prices, a Buy link per variant | None (public, noindex). Same switches as MCP |
| `GET APP/ai/{shop}/llms.txt` | Same page as plain text (Markdown) | Same |
| `GET APP/ai/{shop}/buy?v={variant_id}&q={1-10}#name=…&phone=…&address=…&city=…&state=…&pin=…&email=…` | The buyer, from a Buy link: checks the item (live stock), then forwards at once to the store's checkout with the details after `#` filled in (they stay in the browser). Creates nothing | None; 120 per IP per minute |
| `GET APP/ai/{shop}/buy?v=…&q=…&pay=cod#name=…` | Cash on Delivery: our short page with the item and the details from `#` filled in (in the browser), editable. Creates nothing | None; 120 per IP per minute |
| `POST APP/ai/{shop}/buy?v=…&q=…&pay=cod` | The buyer's buttons, form body `step`=`send` (details: `create_cart` + `create_checkout` cod, code by SMS), `confirm` (`checkout`, `code`: `confirm_checkout`, order placed) or `resend` | None; 30 per IP per 10 minutes, 5 code sends per IP per 10 minutes, plus the checkout tools' own limits |
| `GET APP/api/v1/tools` | Our trusted backends (WhatsApp bot, partners) | `Authorization: Bearer <key>` |
| `POST APP/api/v1/tools/{name}` | Same: run one tool | Bearer key |
| `POST APP/api/v1/chat` | Same: one buyer message to our shopping agent | Bearer key |
| `GET APP/healthz` | Load balancer, uptime monitor | None |
| `GET APP/ucp/agent-profile.json` | Shopify stores' UCP servers (our agent profile) | None |
| `POST APP/webhooks` | Shopify | HMAC (checked by `authenticate.webhook`) |
| `APP/app/*`, `APP/auth/*` | Merchant admin (embedded app) | Shopify session token / OAuth |

## Commerce tools

`*` = required. "write" tools change something and have stricter rate limits.

| Tool | Type | Inputs | Notes |
|---|---|---|---|
| `search_products` | read | `query*`, `min_price`, `max_price`, `brand`, `product_type`, `color`, `size`, `store`, `include_out_of_stock`, `limit` | English, Hindi words and Hinglish (`"2000 ke andar kala joota"`). Up to 3 variants per product |
| `get_product_details` | read | `product_id*` | Description, options, all variants, images |
| `get_product_variants` | read | `product_id*`, `options` (e.g. `{"Size":"9"}`), `only_available` | Returns `variant_id` for carts |
| `compare_products` | read | `product_ids*` (2 to 5) | May mix stores |
| `recommend_products` | read | `product_id` or `query`, `max_price`, `store`, `limit` | In-stock items only |
| `check_inventory` | read | `variant_ids` or `product_id` | Asks the store live (Storefront API) |
| `get_store_policies` | read | `store` | Shopify legal policies (summaries + links), merchant notes, payment options |
| `create_cart` | write | `lines*` (`[{variant_id, quantity}]`), `discount_code`, `country` | Price and stock checked live. One cart per store |
| `update_cart` | write | `cart_id*`, `lines*` | Quantity 0 removes a line |
| `get_cart` | read | `cart_id*` | Store's subtotal and discount codes |
| `apply_discount` | write | `cart_id*`, `code*` | The store decides if the code applies |
| `estimate_shipping` | read | `cart_id*`, `country*`, `province`, `city`, `zip` | Estimate only; checkout shows the final amount |
| `create_checkout` | write | `cart_id*`, `payment_method*` (`online` \| `payment_link` \| `cod`), `buyer_confirmed*`, `idempotency_key`, `cod_details` | See "Checkout" below |
| `confirm_checkout` | write | `checkout_id*`, `otp`, `resend` | COD: places the order with the buyer's code. Online: payment status |
| `cancel_checkout` | write | `checkout_id*` | Only before payment or order |
| `track_order` | read | `checkout_id`, or `order_name` + `phone` or `email`, `store` | Only orders placed through our surfaces |
| `retrieve_order_details` | read | Same as `track_order` | Items, totals, refunds, tracking |

`GET /api/v1/tools` and MCP `tools/list` return the full JSON Schema of every tool.

### Checkout (spec section 9)

1. `search_products` → `create_cart` with the chosen `variant_id`s. Items from different stores get separate carts.
2. Show the buyer the cart total. Ask how they want to pay: `online` (store checkout page), `payment_link`
   (Shopify invoice link) or `cod` (Cash on Delivery: India, if the store switched it on). Never choose for them.
3. After the buyer says yes: `create_checkout` with `buyer_confirmed: true`.
   - `online` / `payment_link`: give the buyer the returned URL. Shopify takes the payment; we never see card data.
   - `cod`: send `cod_details` (`name`, `phone`, `address`, `city`, `state`, `pincode`, optional `email`). The buyer
     gets a 6-digit code by SMS; call `confirm_checkout` with it. `resend: true` sends a new code (max 3 sends,
     5 wrong tries, 10 minutes).
4. `track_order` / `retrieve_order_details` later.

Same `idempotency_key` = same checkout (safe retries). A price change between cart and checkout returns
`PRICE_CHANGED` with the new cart in `details.cart`: show it and ask again.

## Errors

Tool errors look the same on every surface: `{ code, message, hint?, details? }`. `message` is safe to show the
buyer; `hint` tells an agent what to send instead.

| Code | Meaning | REST status |
|---|---|---|
| `INVALID_INPUT` | Input failed the schema (`hint` lists the fields) | 400 |
| `INVALID` | Input is valid JSON but not acceptable (bad address, bad discount code) | 400 |
| `NOT_FOUND` | Product, cart, checkout or order not found (or not visible to this surface) | 404 |
| `DENIED` | Store switched this surface off, or the item belongs to another store | 403 |
| `OUT_OF_STOCK`, `PRICE_CHANGED`, `LIMIT`, `EXPIRED` | Cart or checkout no longer valid as asked | 400 |
| `PAYMENT_OFF`, `NEEDS_CONFIRMATION` | Payment method off for this store, or `buyer_confirmed` missing | 400 |
| `OTP_WRONG`, `OTP_EXPIRED`, `OTP_LIMIT`, `CANNOT_CANCEL` | COD code and cancel states | 400 |
| `RATE_LIMIT` | Too many calls (`hint`: retry after N seconds) | 429 |
| `UNAVAILABLE` | Shopify did not answer | 503 |
| `UNKNOWN_TOOL` | No such tool | 404 |
| `INTERNAL` | Bug; logged with details, generic message to the caller | 500 |

## MCP server

- Transport: Streamable HTTP, stateless, JSON responses only (no SSE). `GET` and `DELETE` answer 405; `OPTIONS`
  answers CORS preflight.
- Protocol versions: `2025-11-25` (default), `2025-06-18`, `2025-03-26`, `2024-11-05`; we answer with the client's
  version when we know it.
- Methods: `initialize`, `ping`, `tools/list`, `tools/call`, `resources/list` and `prompts/list` (both empty).
  Notifications get `202`. Batches up to 20 messages. Body up to 256 KB.
- `initialize` returns `instructions` with the shopping rules above.
- Tool results: `content` (JSON text) plus `structuredContent`. A failed tool call is a result with
  `isError: true`, not a protocol error. An unknown tool is JSON-RPC error `-32602`.
- Other JSON-RPC errors: `-32700` parse error (400), `-32600` invalid request or body too large (413),
  `-32601` unknown method, `-32001` store not available (404 or 403 on `/mcp/store/{shop}`).
- Tool hints: `readOnlyHint` for read tools, `destructiveHint` on `cancel_checkout`.

```bash
curl -s APP/mcp -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"search_products","arguments":{"query":"running shoes under 3000"}}}'
```

## Gateway REST API (`/api/v1`)

For our own trusted surfaces only. Keys are set in `GATEWAY_API_KEYS="name:key,name2:key2"` (keys at least 32
characters; the name is logged as the actor).

- `Authorization: Bearer <key>` on every call (401 otherwise).
- `X-Store: <shop>.myshopify.com` (or the store's domain) limits the call to one store; 404 if not connected.
- `X-Conversation-Id` (optional) links tool calls to a conversation in `agent_actions`.
- Answers: `{ "data": ... }` or `{ "error": { code, message, hint?, details? } }`, `Cache-Control: no-store`.

```bash
curl -s -X POST APP/api/v1/tools/search_products \
  -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
  -d '{"query":"kurta","max_price":1500}'

curl -s -X POST APP/api/v1/chat -H "Authorization: Bearer $KEY" -H "X-Store: demo.myshopify.com" \
  -H "Content-Type: application/json" -d '{"message":"mujhe 2000 ke andar kala joota chahiye","language":"hinglish"}'
# → { "conversation_id": "...", "reply": "...", "cards": [...], "mode": "guided" }
```

Body limits: 64 KB for tools, 16 KB for chat.

## Store chat widget API (app proxy)

The widget (`extensions/chat-widget`) calls `https://{store}/apps/miracle-commerce/chat`. Shopify signs the request
and forwards it to `APP/proxy/chat`; requests without a valid signature are refused.

- `GET` → `{ ok, assistant_name, language, country, texts, payment: { online, payment_link, cod }, states }`.
  `ok: false` with a message when the store has the chat off.
- `POST` (JSON, max 16 KB), by `type`:
  - `{ "type": "message", "message", "conversation_id" }` → `{ ok, conversation_id, reply, cards }`.
  - `{ "type": "add_to_cart", "variant_id", "quantity", "conversation_id" }` → cart card.
  - `{ "type": "tool", "tool", "args", "conversation_id" }` for the widget's buttons. Allowed tools only:
    `get_product_details`, `get_product_variants`, `get_cart`, `update_cart`, `apply_discount`,
    `estimate_shipping`, `create_checkout`, `confirm_checkout`, `cancel_checkout`, `get_store_policies`, `track_order`.
- Cards: `products`, `product`, `cart`, `checkout`, `order`, `policies`, `comparison`, `estimate`.

## Rate limits

Counted in Redis when `REDIS_URL` is set (shared by all processes), otherwise per process.

| Limit | Value |
|---|---|
| MCP requests per client address | 300 / minute |
| Chat messages per buyer address (widget) | 20 / minute |
| Chat messages per store (widget) | 600 / minute |
| REST chat per API key | 600 / minute |
| Tool calls per surface and address | 120 / minute |
| Write tool calls per surface and address | 30 / minute |
| `create_checkout` + `confirm_checkout` per surface and address | 10 / minute |
| Tool calls per store | 2000 / minute |

The client address comes from `CLIENT_IP_HEADER` (default `x-real-ip`, set by Nginx). On app proxy requests it is the
buyer address Shopify puts first in `X-Forwarded-For`.

## Health and UCP profile

- `GET /healthz` → `{ ok, checks: { database, redis }, time }`; 200, or 503 when the database or Redis is down.
  `redis: "not_configured"` without `REDIS_URL`.
- `GET /ucp/agent-profile.json` → our UCP agent profile (version `2026-08-25`, shopping service over MCP, no
  payment handlers). Sent as `meta["ucp-agent"].profile` when we read a store through its own UCP server.

## Webhooks (Shopify → `POST /webhooks`)

Verified with HMAC, stored once per webhook id in `webhook_events` (a retry is a no-op), then handled by a job.

- App: `app/uninstalled`, `app/scopes_update`, `app_subscriptions/update`, `bulk_operations/finish`
- Catalogue: `products/create`, `products/update`, `products/delete`, `inventory_levels/update`
- Orders (need protected customer data access): `orders/create`, `orders/updated`, `orders/cancelled`, `refunds/create`.
  Stored cut down: order number, status, totals, our checkout reference, and phone/email as one-way hashes only.
- Privacy (handled at once, payload never stored): `customers/data_request`, `customers/redact`, `shop/redact`.
