# Research: what AI platforms and protocols actually support

Checked on 2026-12-21 for the "Universal Agentic Commerce Platform for Shopify" spec.
Sources are listed at the end. Shopify facts come from shopify.dev (official). Most facts about ChatGPT,
Gemini and Claude come from secondary articles; re-check them on the official pages before a client promise.

## Summary

1. **Shopify already connects merchants to AI platforms itself.** Every Shopify store serves the Universal Commerce
   Protocol (UCP). Shopify runs hosted MCP servers for agents (Shop MCP, Global Catalog, Storefront Catalog, Cart,
   Checkout). Through "Agentic Storefronts" (March 2026), eligible merchants' products reach ChatGPT and other AI
   apps through Shopify Catalog, managed in the Shopify admin, with no app.
2. **Our app cannot register a merchant with ChatGPT, Gemini or Claude.** None of them offers an API that lets a
   third-party Shopify app enrol merchants. Shopify allows a sales channel app only for a surface we own and operate,
   or are contracted to represent.
3. **In-chat checkout needs the platform's permission and is narrow today.**
   - ChatGPT moved Instant Checkout out of product listings in March 2026; merchants use their own checkout.
   - An agent completes a Shopify checkout itself only with Shopify's permission; otherwise the buyer finishes on
     the merchant's checkout page (`continue_url`).
   - Google's UCP checkout in AI Mode and Gemini is for participating merchants in the US, Canada and Australia.
   - Claude has no merchant programme; Anthropic's "Claude Commerce Agents" (September 2026) is an open-source
     blueprint, and checkout stays with the merchant.
4. **India:** no agentic checkout supports Cash on Delivery. Google's buy button is not available in India.
   Whether Indian stores are eligible for Shopify Agentic Storefronts is unclear (some sources say the store must
   sell to US customers).
5. **What is left for us**, and where the product can be different:
   - our own buyer surfaces: the store chat widget, our own MCP server (one ChatGPT/Claude plugin for all our
     merchants), later WhatsApp;
   - Indian payments: Cash on Delivery with OTP through Shopify draft orders (already built in
     `miracle-ai-shopping-agent`), Shopify checkout links for online payment;
   - search across all our merchants (spec section 10);
   - AI readiness: catalogue data quality for Shopify Catalog and Google, crawler access, and a clear status per
     platform in the dashboard;
   - attribution: which orders came from AI, and from which surface;
   - Hindi and Hinglish shoppers.

## AI platforms

| Platform | How products are found | Cart / checkout | How a merchant gets in | What our app can automate | India |
|---|---|---|---|---|---|
| ChatGPT | Shopify Catalog (Agentic Storefronts); crawling with OAI-SearchBot; plugins (MCP) for agents | Instant Checkout wound down (March 2026); buyer pays on the merchant site. ChatGPT Wallet (November 2026): US Pro accounts only, card payments | Shopify admin → Agentic channel; or chatgpt.com/merchants feed (approval only, US focus) | Not merchant enrolment. We can publish **one** plugin (our MCP server) in the plugin directory after OpenAI review; every ChatGPT user can then add it | Organic results only; no COD |
| Gemini / Google AI Mode | Google Merchant Center feeds | UCP checkout for participating merchants in US, CA, AU | Merchant's own Merchant Center account; Google's interest form | Feed quality checks and guidance; not enrolment | AI Mode shopping without a buy button (secondary source) |
| Claude | MCP connectors (directory); web search | No merchant checkout programme | None for merchants | We can submit our MCP server as a Claude connector | Same as everywhere |
| Microsoft Copilot, Perplexity | Not verified | Not verified | Not verified | Research in Phase 5 | Not verified |
| Shopify for agents (Shop MCP, Catalog, Cart, Checkout MCP, UCP) | Global Catalog (all Shopify merchants) or Storefront Catalog (one store); no API key for search | Cart MCP, Checkout MCP; `complete_checkout` only with Shopify's permission, otherwise hand-off to `continue_url` | Automatic for Shopify stores | Our own agent can use these instead of our own search, or alongside it | Same rules |

## Protocols

| Protocol | State (December 2026) | What we do with it |
|---|---|---|
| MCP | Standard way for ChatGPT plugins, Claude connectors and other agents to call tools | Build our MCP server (spec section 8 tools). Use the MCP spec version current at build time |
| UCP | Open standard (Google, Shopify and others). Latest spec 2026-08-25; Google surfaces reportedly on 2026-04-08. Every Shopify store already serves it at `/.well-known/ucp` | Shopify stores already speak UCP, so we do **not** re-implement UCP for them. We are a UCP **client** (our agent calls store or Shopify UCP/MCP servers). Calling Shopify's UCP needs our own hosted agent profile (a placeholder profile fails with `profile_unreachable`, tested 2026-12-18) |
| ACP | Spec still maintained by OpenAI and Stripe (snapshot 2026-04-17), but its main consumer, ChatGPT Instant Checkout, was wound down | Define the adapter interface only. Build it when a platform accepts ACP checkouts from us |

## Shopify rules that shape the design

- **Sales channels:** "Only create a sales channel if you own and operate, or are contracted to represent, a distinct
  surface where merchants can promote or sell products outside Shopify." App Store sales channels must take
  customers to Shopify checkout with the items already in the cart (requirement 5.7.14).
- **Checkout:** the merchant is always the merchant of record. Completing a checkout inside an agent needs Shopify's
  permission.
- **Payments:** no card data in our system. Online payment always happens in Shopify checkout or Shopify's
  draft-order invoice page.
- **Orders and customers:** reading orders and draft orders needs protected customer data access (Dev Dashboard →
  access requests). Uninstall and GDPR webhooks (`customers/data_request`, `customers/redact`, `shop/redact`) are
  required for App Store apps.

## What changes in the spec

| Spec section | Change |
|---|---|
| 3.7 "Register eligible products with supported AI commerce channels" | Replace with: check and show the merchant's status on each platform (Shopify Agentic channel, Google Merchant Center), fix catalogue data problems, and switch on our own surfaces (widget, our MCP plugin). We cannot enrol merchants on other companies' platforms |
| 4C connector methods `registerMerchant()`, `publishProducts()` | Keep the interface, but each connector reports its real capability: `native_shopify`, `needs_merchant_action`, `needs_our_review`, `not_in_region`, `unsupported`. No connector pretends to publish |
| 4D UCP / ACP adapters | UCP as a client; ACP interface only (see above) |
| 4F Payments | Shopify checkout and draft-order invoices only. Cash on Delivery through draft orders with OTP. No tokenised card handling in phase 1-6 |
| 5 "AI: OpenAI API" | Decision needed. The Miracle AI project rule is local models and no paid AI APIs for routine work. The LLM service is provider-independent either way (local `miracle-e2b` through Ollama, or OpenAI) |
| 9 "Advanced checkout" | Only where Shopify grants checkout permission; apply later |
| 10 Multi-merchant | Keep. Search across our merchants' synced catalogues; one cart and checkout per merchant |

## Sources

Shopify (official):
- [Agentic commerce: choose your path](https://shopify.dev/docs/agents)
- [Shop MCP launch, 2026-10-13](https://shopify.dev/changelog/posts/add-shopping-and-shop-pay-checkout-to-any-agent-with-shop-mcp)
- [Carts and checkout for agents](https://shopify.dev/docs/agents/carts-and-checkout)
- [About Catalogs](https://shopify.dev/docs/agents/catalog) and [Global Catalog MCP](https://shopify.dev/docs/agents/catalog/global-catalog)
- [Build directly with UCP](https://shopify.dev/docs/agents/ucp)
- [Apps as sales channels](https://shopify.dev/docs/apps/build/sales-channels)
- [AI and agents for apps](https://shopify.dev/docs/apps/build/ai)
- [Shopify news: agentic commerce momentum](https://shopify.com/news/agentic-commerce-momentum)

Protocols:
- [UCP specification overview (2026-08-25)](https://ucp.dev/2026-08-25/specification/overview/)
- [UCP releases on GitHub](https://github.com/Universal-Commerce-Protocol/ucp/releases)
- [Google UCP guide, latest updates](https://developers.google.com/merchant/ucp/latest-updates)
- [OpenAI: Buy it in ChatGPT (Instant Checkout and ACP)](https://openai.com/index/buy-it-in-chatgpt/)
- [Stripe: developing an open standard for agentic commerce](https://stripe.com/blog/developing-an-open-standard-for-agentic-commerce)
- [ACP checkout flow and 2026 status](https://www.kleio.ai/article/agentic-commerce-protocol) (secondary)

Platforms (mostly secondary):
- [OpenAI: Connecting custom MCP servers in ChatGPT](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt)
- [ChatGPT release notes](https://help.openai.com/en/articles/6825453-chatgpt-release-notes)
- [The state of agentic checkout](https://junaidmubashar.com/blog/agentic-commerce-checkout-in-ai-assistants/)
- [ChatGPT Wallet for agent purchases](https://bymachine.news/chatgpt-wallet-agent-purchases-user-approval)
- [ChatGPT shopping: organic results and merchant feed](https://foundbychat.com/guides/chatgpt-shopping)
- [Google UCP guide](https://developers.google.com/merchant/ucp) and [Google agentic checkout (BigCommerce)](https://www.bigcommerce.com/articles/ecommerce/google-agentic-checkout/)
- [Google AI Mode for D2C brands (India)](https://eldor.ai/blogs/google-ai-mode-shopping-for-d2c-brands)
- [Anthropic Claude Commerce Agents blueprint (PYMNTS)](https://www.pymnts.com/news/artificial-intelligence/2026/anthropic-built-the-shopping-brain-and-skipped-the-wallet/)
- [Shopify Agentic Storefronts for merchants](https://www.gladly.ai/blog/shopify-agentic-storefronts/)
