import { useEffect } from "react";
import type { ActionFunctionArgs, HeadersFunction, LoaderFunctionArgs } from "react-router";
import { useFetcher, useLoaderData, useNavigate, useRevalidator } from "react-router";
import { useAppBridge } from "@shopify/app-bridge-react";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { fmtDate, Stat } from "../components/ui";
import { aiSalesReport } from "../modules/agentic/ai-orders.server";
import { adminUrl, agenticAdminUrl, type ChannelState, type CheckState } from "../modules/agentic/store-rules";
import {
  aiSearchOf,
  catalogSummary,
  GOOD_SCORE,
  PRODUCT_FILTERS,
  productList,
  recheckStoredProducts,
  refreshShopInfo,
  storeChecksOf,
  type ProductFilter,
} from "../modules/agentic/visibility.server";
import { formatMoney } from "../modules/catalog/money";
import { runConnectorChecks } from "../modules/connectors/checks.server";
import { systemDb } from "../db.server";
import { auditMerchantAction, requireMerchant } from "../modules/dashboard/merchant.server";
import { enqueue } from "../modules/jobs/queue.server";
import { syncPolicies } from "../modules/merchants/policies.server";

// AI visibility: is the store ready for Shopify's agentic storefronts (ChatGPT, Copilot, Google AI Mode and
// Gemini, Meta), which products can appear and what to improve, and what AI apps sold (docs/08-ai-visibility.md).
// Shopify decides; we check what its published requirements say and measure the results.

/** Up to this many unchecked products are checked while the page loads; more go to a background job. */
const INLINE_CHECK_LIMIT = 500;

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { admin, merchant, db } = await requireMerchant(request);
  if (!merchant || !db) return { ready: false as const };
  const url = new URL(request.url);
  const show = url.searchParams.get("show") as ProductFilter | null;
  const filter: ProductFilter = show && PRODUCT_FILTERS.includes(show) ? show : "all";
  const page = Number.parseInt(url.searchParams.get("page") ?? "1", 10) || 1;

  // Products synced before these checks existed are checked once here (later syncs check every product they save).
  let summary = await catalogSummary(merchant.id);
  let checking = false;
  if (summary.unchecked > 0 && summary.unchecked <= INLINE_CHECK_LIMIT) {
    await recheckStoredProducts(merchant.id, { onlyUnchecked: true });
    summary = await catalogSummary(merchant.id);
  } else if (summary.unchecked > INLINE_CHECK_LIMIT) {
    checking = true;
    await enqueue("ai-checks", { merchantId: merchant.id }, { jobId: `ai-checks-${merchant.id}-${new Date().toISOString().slice(0, 13)}` });
  }
  // The countries the store ships to (AI channels need certain countries): read once, then nightly.
  let settings = merchant.settings;
  let facts = merchant;
  if (settings && !settings.shopInfoCheckedAt) {
    await refreshShopInfo(merchant.id, admin);
    const fresh = await systemDb.merchant.findUnique({ where: { id: merchant.id }, include: { settings: true } });
    if (fresh) {
      facts = { ...merchant, ...fresh };
      settings = fresh.settings;
    }
  }
  // Orders from AI apps: the first visit scans the last 60 days in the background.
  const scanning = Boolean(settings && !settings.aiOrdersScannedAt);
  if (scanning) await enqueue("ai-orders-scan", { merchantId: merchant.id }, { jobId: `ai-orders-scan-${merchant.id}-first` });

  const [products, sales] = await Promise.all([productList(merchant.id, filter, page), aiSalesReport(merchant, 30)]);
  return {
    ready: true as const,
    shopDomain: merchant.shopDomain,
    agenticUrl: agenticAdminUrl(merchant.shopDomain),
    store: storeChecksOf(facts, settings ?? null),
    aiSearch: aiSearchOf(settings ?? null),
    summary,
    checking,
    filter,
    products,
    sales,
    scanning,
    goodScore: GOOD_SCORE,
  };
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const { admin, merchant } = await requireMerchant(request);
  if (!merchant) return { ok: false, message: "Store is not registered yet." };
  const form = await request.formData();
  const intent = form.get("intent");
  if (intent === "check") {
    await syncPolicies(merchant.id, admin); // Terms of service, Privacy policy, Return and refund policy
    await runConnectorChecks(merchant.id, { admin }); // store password (readiness), plan, countries
    const r = await recheckStoredProducts(merchant.id);
    await auditMerchantAction(merchant.id, "ai_visibility.check", { products: r.checked });
    return { ok: true, message: `Checked the store and ${r.checked} products` };
  }
  if (intent === "sync") {
    // Hidden-from-search and reviews come from metafields: a full sync reads them again.
    await enqueue("full-sync", { merchantId: merchant.id }, { jobId: `full-sync-${merchant.id}-${Date.now()}` });
    return { ok: true, message: "Product sync started. Checks update as products are saved." };
  }
  if (intent === "scan") {
    await enqueue("ai-orders-scan", { merchantId: merchant.id }, { jobId: `ai-orders-scan-${merchant.id}-${Date.now()}` });
    return { ok: true, message: "Scanning the orders of the last 60 days. Reload in a minute." };
  }
  return { ok: false, message: "Unknown action" };
};

const CHECK_TONE: Record<CheckState, "success" | "critical" | "neutral" | "info"> = { ok: "success", fail: "critical", unknown: "neutral", manual: "info" };
const CHECK_TEXT: Record<CheckState, string> = { ok: "Done", fail: "To fix", unknown: "Not checked", manual: "Check in Shopify" };
const CHANNEL_TONE: Record<ChannelState, "success" | "critical" | "neutral" | "warning"> = { ready: "success", store_blocked: "critical", country: "neutral", unknown: "warning" };
const CHANNEL_TEXT: Record<ChannelState, string> = { ready: "Can appear", store_blocked: "Blocked", country: "Not for your countries", unknown: "Unknown" };
const FILTER_TEXT: Record<ProductFilter, string> = { all: "All", blocked: "Left out", improve: "Can improve", ready: "Complete" };
const ordersText = (n: number) => `${n} ${n === 1 ? "order" : "orders"}`;

export default function Visibility() {
  const data = useLoaderData<typeof loader>();
  const fetcher = useFetcher<typeof action>();
  const shopify = useAppBridge();
  const revalidator = useRevalidator();
  const navigate = useNavigate();
  const busy = fetcher.state !== "idle";

  useEffect(() => {
    if (fetcher.data?.message) {
      shopify.toast.show(fetcher.data.message, { isError: !fetcher.data.ok });
      revalidator.revalidate();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fetcher.data]);

  if (!data.ready) {
    return (
      <s-page heading="AI visibility">
        <s-banner tone="warning">The store is being registered. Reload in a few seconds.</s-banner>
      </s-page>
    );
  }
  const submit = (intent: string) => fetcher.submit({ intent }, { method: "POST" });
  const { summary, store, products, sales } = data;
  const go = (filter: ProductFilter, page = 1) => navigate(`?show=${filter}&page=${page}`);
  const money = (n: number) => formatMoney(n, sales.currency);

  return (
    <s-page heading="AI visibility">
      <s-button slot="primary-action" onClick={() => submit("check")} {...(busy ? { loading: true } : {})}>
        Check again
      </s-button>

      <s-section>
        <s-paragraph>
          Shopify’s agentic storefronts show your products in ChatGPT, Microsoft Copilot, Google AI Mode and Gemini, and Meta, with
          checkout inside the chat where Shopify offers it. Buyers install nothing. This page checks your store and products against
          Shopify’s published requirements and shows what AI apps sold. Shopify makes the final decision.
        </s-paragraph>
        {store.storeOk === false && (
          <s-box paddingBlockStart="base">
            <s-banner tone="critical" heading="AI channels leave the whole store out for now">
              Fix the store requirements below first. Until then no product appears, whatever its own checks say.
            </s-banner>
          </s-box>
        )}
        <s-box paddingBlockStart="base">
          <s-stack direction="inline" gap="large">
            <Stat label="Products that meet the product rules" value={`${summary.eligible} of ${summary.forSale}`} />
            <Stat label="Left out by the product rules" value={summary.blocked} />
            <Stat label={`Complete listings (score ${data.goodScore}+)`} value={summary.complete} />
            <Stat label="Average listing score" value={summary.averageScore ?? "-"} help="Our estimate, out of 100" />
          </s-stack>
        </s-box>
        {data.checking && (
          <s-box paddingBlockStart="base">
            <s-banner tone="info">Checking {summary.unchecked} products in the background. Reload in a minute.</s-banner>
          </s-box>
        )}
        <s-box paddingBlockStart="base">
          <s-link href={data.agenticUrl} target="_blank">
            Open Sales channels → Agentic in Shopify
          </s-link>
        </s-box>
      </s-section>

      {/* Lists, not tables: table cells do not wrap, and these explanations are long. */}
      <s-section heading="Store requirements">
        <s-stack gap="small">
          {store.checks.map((c) => (
            <s-box key={c.id} padding="base" border="base" borderRadius="base">
              <s-stack gap="small-200">
                <s-stack direction="inline" gap="small" alignItems="center">
                  <s-badge tone={CHECK_TONE[c.state]}>{CHECK_TEXT[c.state]}</s-badge>
                  <s-text type="strong">{c.title}</s-text>
                </s-stack>
                <s-paragraph>
                  {c.detail}{" "}
                  {c.url ? (
                    <s-link href={c.url} target="_blank">
                      Open
                    </s-link>
                  ) : null}
                </s-paragraph>
              </s-stack>
            </s-box>
          ))}
        </s-stack>
      </s-section>

      <s-section heading="AI channels">
        <s-stack gap="small">
          {store.channels.map((ch) => (
            <s-box key={ch.key} padding="base" border="base" borderRadius="base">
              <s-stack gap="small-200">
                <s-stack direction="inline" gap="small" alignItems="center">
                  <s-badge tone={CHANNEL_TONE[ch.state]}>{CHANNEL_TEXT[ch.state]}</s-badge>
                  <s-text type="strong">{ch.name}</s-text>
                </s-stack>
                <s-paragraph>{ch.reason}</s-paragraph>
                {ch.extra ? (
                  <s-paragraph>
                    <s-text color="subdued">{ch.extra}</s-text>
                  </s-paragraph>
                ) : null}
                <s-paragraph>
                  <s-text color="subdued">Checkout: {ch.checkout}</s-text>
                </s-paragraph>
              </s-stack>
            </s-box>
          ))}
        </s-stack>
      </s-section>

      <s-section heading="Products">
        {summary.issues.length > 0 && (
          <s-box paddingBlockEnd="base">
            <s-unordered-list>
              {summary.issues.map((i) => (
                <s-list-item key={i.id}>
                  <s-text type="strong">
                    {i.title} ({i.count})
                  </s-text>
                  {i.kind === "blocker" ? " · left out: " : " · "}
                  <s-text color="subdued">{i.fix}</s-text>
                </s-list-item>
              ))}
            </s-unordered-list>
          </s-box>
        )}
        <s-stack direction="inline" gap="small-200">
          {(["all", "blocked", "improve", "ready"] as ProductFilter[]).map((f) => (
            <s-button key={f} variant={data.filter === f ? "primary" : "secondary"} onClick={() => go(f)}>
              {FILTER_TEXT[f]}
            </s-button>
          ))}
          <s-button variant="tertiary" onClick={() => submit("sync")}>
            Sync products
          </s-button>
        </s-stack>
        <s-box paddingBlockStart="base">
          {products.rows.length === 0 ? (
            <s-paragraph color="subdued">No products in this list.</s-paragraph>
          ) : (
            <s-table>
              <s-table-header-row>
                <s-table-header>Product</s-table-header>
                <s-table-header>Status</s-table-header>
                <s-table-header>Score</s-table-header>
                <s-table-header>What to fix</s-table-header>
              </s-table-header-row>
              <s-table-body>
                {products.rows.map((p) => (
                  <s-table-row key={p.id}>
                    <s-table-cell>
                      <s-link href={adminUrl(data.shopDomain, `products/${p.shopifyProductId}`)} target="_blank">
                        {p.title}
                      </s-link>
                    </s-table-cell>
                    <s-table-cell>
                      {p.eligible === null ? (
                        <s-badge tone="neutral">Not checked</s-badge>
                      ) : p.eligible ? (
                        <s-badge tone={(p.score ?? 0) >= data.goodScore ? "success" : "warning"}>
                          {(p.score ?? 0) >= data.goodScore ? "Complete" : "Can improve"}
                        </s-badge>
                      ) : (
                        <s-badge tone="critical">Left out</s-badge>
                      )}
                    </s-table-cell>
                    <s-table-cell>{p.score ?? "-"}</s-table-cell>
                    <s-table-cell>
                      {p.issues.length === 0
                        ? "Nothing"
                        : p.issues
                            .map((i) => (i.id === "restricted" && p.restricted ? `${i.title}: ${p.restricted}` : i.title))
                            .join(" · ")}
                    </s-table-cell>
                  </s-table-row>
                ))}
              </s-table-body>
            </s-table>
          )}
        </s-box>
        {products.pages > 1 && (
          <s-box paddingBlockStart="base">
            <s-stack direction="inline" gap="base" alignItems="center">
              <s-button variant="secondary" disabled={products.page <= 1} onClick={() => go(data.filter, products.page - 1)}>
                Previous
              </s-button>
              <s-text color="subdued">
                Page {products.page} of {products.pages} ({products.total} products)
              </s-text>
              <s-button variant="secondary" disabled={products.page >= products.pages} onClick={() => go(data.filter, products.page + 1)}>
                Next
              </s-button>
            </s-stack>
          </s-box>
        )}
        {summary.notForSale > 0 && (
          <s-box paddingBlockStart="base">
            <s-text color="subdued">{summary.notForSale} draft or archived products are not counted.</s-text>
          </s-box>
        )}
      </s-section>

      <s-section heading="AI search (nothing to connect)">
        <s-paragraph>
          Buyers who ask ChatGPT, Perplexity, Claude, Copilot or Google find products on your store’s own pages and buy on your
          checkout, in every country. Nobody installs or connects anything. That needs the AI search crawlers allowed in robots.txt and
          product data on your product pages.
        </s-paragraph>
        {!data.aiSearch ? (
          <s-box paddingBlockStart="base">
            <s-paragraph>Not checked yet. Press Check again.</s-paragraph>
          </s-box>
        ) : (
          <s-box paddingBlockStart="base">
            <s-stack gap="small">
              {data.aiSearch.passwordProtected && (
                <s-banner tone="critical" heading="Your store has a password">
                  No AI search can open your pages until you remove it.
                </s-banner>
              )}
              {data.aiSearch.crawlers.map((c) => (
                <s-stack key={c.agent} direction="inline" gap="small" alignItems="center">
                  <s-badge tone={c.allowed === false ? "critical" : c.allowed ? "success" : "neutral"}>
                    {c.allowed === false ? "Blocked" : c.allowed ? "Allowed" : "Unknown"}
                  </s-badge>
                  <s-text type="strong">{c.agent}</s-text>
                  <s-text color="subdued">{c.purpose}</s-text>
                </s-stack>
              ))}
              {data.aiSearch.blocked.length > 0 && (
                <s-paragraph>
                  robots.txt blocks {data.aiSearch.blocked.join(", ")} from your product pages. Edit robots.txt.liquid in your theme, or remove
                  the app that adds the block.
                </s-paragraph>
              )}
              <s-stack direction="inline" gap="small" alignItems="center">
                <s-text type="strong">Product page data</s-text>
                {data.aiSearch.productData ? (
                  <>
                    <s-badge tone={data.aiSearch.productData.product ? "success" : "critical"}>Product</s-badge>
                    <s-badge tone={data.aiSearch.productData.offers ? "success" : "critical"}>Price and stock</s-badge>
                    <s-badge tone={data.aiSearch.productData.gtin ? "success" : "warning"}>Barcode (GTIN)</s-badge>
                  </>
                ) : (
                  <s-text color="subdued">Could not open a product page.</s-text>
                )}
              </s-stack>
              <s-text color="subdued">Last checked: {fmtDate(data.aiSearch.checkedAt)}</s-text>
            </s-stack>
          </s-box>
        )}
      </s-section>

      <s-section heading="Sales from AI apps (last 30 days)">
        {sales.rows.length === 0 ? (
          <s-paragraph>
            {data.scanning
              ? "Looking through the orders of the last 60 days. Reload in a minute."
              : "No orders from AI apps found yet. New orders are checked as they come in."}
          </s-paragraph>
        ) : (
          <s-table>
            <s-table-header-row>
              <s-table-header>AI app</s-table-header>
              <s-table-header>Orders</s-table-header>
              <s-table-header>Paid inside the AI app</s-table-header>
              <s-table-header>Came to your store from it</s-table-header>
              <s-table-header>Revenue (after refunds)</s-table-header>
            </s-table-header-row>
            <s-table-body>
              {sales.rows.map((r) => (
                <s-table-row key={r.source}>
                  <s-table-cell>{r.name}</s-table-cell>
                  <s-table-cell>{r.orders}</s-table-cell>
                  <s-table-cell>{r.agentic}</s-table-cell>
                  <s-table-cell>{r.referral}</s-table-cell>
                  <s-table-cell>{money(r.revenue)}</s-table-cell>
                </s-table-row>
              ))}
            </s-table-body>
          </s-table>
        )}
        <s-box paddingBlockStart="base">
          <s-paragraph color="subdued">
            {sales.totalOrders > 0 ? `Total from AI apps: ${ordersText(sales.totalOrders)}, ${money(sales.totalRevenue)}. ` : ""}
            Through this app’s own chat, MCP and links: {ordersText(sales.ourOrders)}, {money(sales.ourRevenue)}. Google AI Mode sends
            buyers from google.com like normal search, so those visits cannot be counted here (Shopify’s Agentic reports show them).
          </s-paragraph>
        </s-box>
        <s-box paddingBlockStart="base">
          <s-stack direction="inline" gap="base" alignItems="center">
            <s-button variant="secondary" onClick={() => submit("scan")} {...(busy ? { loading: true } : {})}>
              Scan the last 60 days
            </s-button>
            <s-text color="subdued">Last scan: {fmtDate(sales.scannedAt)}</s-text>
          </s-stack>
        </s-box>
      </s-section>
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => boundary.headers(headersArgs);
