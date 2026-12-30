# 08 · AI visibility (Shopify agentic storefronts)

Shopify's **agentic storefronts** put a store's products into ChatGPT, Microsoft Copilot, Google AI Mode and Gemini,
and Meta, with checkout inside the chat where Shopify offers it. Buyers install nothing and no app can enrol a store:
Shopify decides. This app works **with** that channel. It checks a store against Shopify's published requirements,
shows which products are left out and what to improve, and reports the orders that came from AI apps.

Admin page: **AI visibility** (`app/routes/app.visibility.tsx`).

## Shopify's requirements (read 2026-12-28)

Sources: help.shopify.com `manual/online-sales-channels/agentic-storefronts` (+ `/agentic-home`, `/products`,
`/chatgpt`, `/google`, `/microsoft`, `/meta`) and `manual/shopify-catalog/requirements`, `/optimizing-products`.

**Store** (`app/modules/agentic/store-rules.ts`)

| Requirement | How we check it |
|---|---|
| Starter plan or higher, not a development store | `shop.plan` (`partnerDevelopment`, `publicDisplayName`) |
| Not password protected ("private mode") | readiness check opens a product page (`connectors/readiness.server.ts`) |
| Terms of service, Privacy policy, Return and refund policy | `shop.shopPolicies` (policies sync) |
| Agentic Storefronts Supplemental Terms accepted, channel on, account in good standing | Not in the Admin API: shown as "Check in Shopify" with a link to Sales channels → Agentic |

**AI channels** (countries the store must sell to, from `shop.shipsToCountries`)

| Channel | Countries | Checkout |
|---|---|---|
| ChatGPT | United States | In ChatGPT, or the store's checkout in ChatGPT's browser |
| Microsoft Copilot | United States | In Copilot |
| Google AI Mode and Gemini | United States, Canada or Australia (+ Google Merchant Center linked) | In AI Mode / Gemini, otherwise the store |
| Meta | Where Meta's shopping (Muse) runs; Shopify lists no countries | On Meta, or the store's checkout |

**Product** (`app/modules/agentic/catalog-rules.ts`). Left out (blockers): no title, not Active, Unlisted, not on the
Online Store, no image, price 0 or none, hidden from search engines (metafield `seo.hidden`), or in a category
Shopify leaves out (alcohol, tobacco and vaping, drugs and smoking accessories, prescription and medical, weapons,
explosives, hazardous materials, adult and sexual health, money-related, product add-ons such as warranties or
shipping protection, finance and insurance, event tickets, live animals, uncategorized). Shopify classifies products
itself, so a category match is shown as "likely left out".

**Listing score** (0-100). This is our estimate, not a number Shopify publishes. It follows Shopify's "listing
completeness" advice:

| Item | Points |
|---|---|
| Description, 50+ words | 20 (10 for 20-49) |
| 3+ images | 15 |
| Product category | 15 |
| Brand (vendor) | 10 |
| Barcode on every variant | 10 |
| Clear option names | 10 |
| Reviews (`reviews.rating_count`) | 10 |
| Product type | 5 |
| Tags | 5 |

Price competitiveness (Shopify compares prices across Shopify Catalog) cannot be checked by an app.

The sync works out the checks for every product it saves and stores them in `products.aiEligible`, `aiScore`,
`aiIssues`, `hiddenFromSearch`, `reviewRating` and `reviewCount`. Products synced before this existed are checked
from the stored rows when the page opens (in the background above 500 products, job `ai-checks`).
`seo.hidden` and the review metafields are read again only by a sync ("Sync products").

## AI search (nothing to connect)

Buyers who ask ChatGPT, Perplexity, Claude, Copilot or Google find products on the store's own pages and buy on its
checkout, in every country, with no app or connector. The page shows the readiness check
(`connectors/readiness.server.ts`, saved in `merchant_settings.readiness`, run by "Check again" and nightly):

- robots.txt per AI search crawler: OAI-SearchBot, ChatGPT-User, Googlebot, Claude-SearchBot, Claude-User,
  PerplexityBot, Perplexity-User, Bingbot (training-only crawlers such as GPTBot are not listed: blocking them does
  not hide a store from AI answers);
- schema.org Product data on one product page: Product, price and stock (offers), barcode (GTIN);
- a password blocks all of it.

Our own store pages (`/stores`, `/s/<slug>`) stay `noindex` on purpose: an indexed copy of the merchant's products
would compete with the merchant's own pages in search and AI answers.

## Orders from AI apps (`app/modules/agentic/attribution.ts`, `ai-orders.server.ts`)

| How | Signal | `orders.aiVia` |
|---|---|---|
| Paid inside the AI app (agentic checkout) | `Order.app.name` names the AI app (ChatGPT, OpenAI, Copilot, Gemini, Perplexity, Meta AI) | `AGENTIC_CHECKOUT` |
| Came to the store from the AI app | a visit's referrer is the AI app (chatgpt.com, perplexity.ai, gemini.google.com, copilot.microsoft.com, claude.ai, meta.ai...), or `utm_source` names it | `REFERRAL` |

- `orders/create`: the webhook's `referring_site` and `landing_site` (only the host and `utm_source` are kept).
  Nothing there: job `order-attribution` 5 minutes later reads `Order.app` and `customerJourneySummary` (first and
  last visit) from the Admin API. While Shopify has not linked the visits yet (`customerJourneySummary.ready`
  false: on the development store still the case after 5 minutes) it looks again after 30 minutes, 2 hours and
  12 hours.
- The landing page is the first page of the buyer's session. On a password-protected store the first page is the
  password page or the admin's preview link (`/?_bt=...`), so a tracking link opened afterwards is not in the
  order; only a live store shows the real flow.
- The page's first visit (and "Scan the last 60 days") reads up to 1000 orders of the last 60 days (job
  `ai-orders-scan`; `read_orders` reaches 60 days back).
- Only AI orders are stored, with no personal data: number, totals, status, dates and the AI app. Orders through
  our own surfaces keep `aiVia = null` and stay in the Overview metrics and on Carts and orders.
- Shopify does not document the app names of agentic-checkout orders; the name match is a best guess and the
  referrer check still counts buyers who arrive from an AI app.
- Google AI Mode sends buyers from google.com like normal search, so those visits are not counted (Shopify's own
  Agentic reports show them).

Checked on the development store (2026-12-28, local copy of the database): 30 products checked, store blocked
(development store, password, policies), shop countries read, 2 recent orders scanned with the journey query
accepted by Shopify (no AI orders yet).

## Not done yet

- Fixing listings from the app (writing descriptions, categories, option names): needs `write_products`.
- Non-Shopify stores (WooCommerce, BigCommerce, Magento), which have no agentic storefronts.
