import { useEffect } from "react";
import type { ActionFunctionArgs, HeadersFunction, LoaderFunctionArgs } from "react-router";
import { useFetcher, useLoaderData, useRevalidator } from "react-router";
import { useAppBridge } from "@shopify/app-bridge-react";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { systemDb } from "../db.server";
import { Badge, fmtDate, label, Stat } from "../components/ui";
import { formatMoney } from "../modules/catalog/money";
import { startFullSync } from "../modules/catalog/sync.server";
import { auditMerchantAction, requireMerchant } from "../modules/dashboard/merchant.server";
import { log } from "../modules/observability/log.server";
import { redisConnection } from "../modules/jobs/redis.server";
import { storefrontCredentialId } from "../modules/shopify/session-storage.server";

// Overview: what AI shopping did for this store in the last 30 days, and whether the connection is healthy.

const DISCOVERY_TOOLS = ["search_products", "recommend_products", "get_product_details", "compare_products"];

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { session, merchant, db } = await requireMerchant(request);
  if (!merchant || !db) return { merchant: null };

  const since = new Date(Date.now() - 30 * 24 * 3600 * 1000);
  const day = new Date(Date.now() - 24 * 3600 * 1000);
  const live = { deletedAt: null };
  const [
    products,
    shown,
    discovery,
    impressionRows,
    carts,
    checkouts,
    orders,
    revenue,
    byChannel,
    offline,
    storefront,
    lastSync,
    hooks,
    connections,
  ] = await Promise.all([
    db.product.count({ where: live }),
    db.product.count({ where: { ...live, available: true, excluded: false, publishedOnline: true, status: "ACTIVE" } }),
    db.agentAction.count({ where: { toolName: { in: DISCOVERY_TOOLS }, status: "OK", createdAt: { gte: since } } }),
    systemDb.$queryRaw<{ n: bigint | null }[]>`
      SELECT coalesce(sum((output->>'impressions')::int), 0)::bigint AS n FROM "agent_actions"
      WHERE "merchantId" = ${merchant.id} AND "createdAt" >= ${since} AND output->>'impressions' IS NOT NULL`,
    db.cart.count({ where: { createdAt: { gte: since } } }),
    db.checkout.count({ where: { createdAt: { gte: since } } }),
    db.order.count({ where: { createdAt: { gte: since }, cancelledAt: null } }),
    db.order.aggregate({ where: { createdAt: { gte: since }, cancelledAt: null }, _sum: { totalPrice: true, refundedAmount: true } }),
    db.order.groupBy({ by: ["channel"], where: { createdAt: { gte: since }, cancelledAt: null }, _count: { _all: true } }),
    db.shopifyCredential.findFirst({ where: { kind: "OFFLINE_SESSION" }, select: { scope: true, expires: true, updatedAt: true } }),
    db.shopifyCredential.findFirst({ where: { id: storefrontCredentialId(session.shop) }, select: { id: true } }),
    db.syncRun.findFirst({ where: { kind: "FULL" }, orderBy: { startedAt: "desc" }, select: { status: true, startedAt: true, finishedAt: true, error: true } }),
    db.webhookEvent.groupBy({ by: ["status"], where: { receivedAt: { gte: day } }, _count: { _all: true } }),
    db.merchantPlatformConnection.findMany({
      select: { id: true, status: true, statusReason: true, enabledByMerchant: true, platform: { select: { name: true } } },
      orderBy: { createdAt: "asc" },
    }),
  ]);

  const currency = merchant.currency ?? "USD";
  const gross = Number(revenue._sum.totalPrice ?? 0);
  const refunded = Number(revenue._sum.refundedAmount ?? 0);

  return {
    merchant: {
      name: merchant.name,
      shopDomain: merchant.shopDomain,
      status: merchant.status,
      onboardingStep: merchant.onboardingStep,
      installedAt: merchant.installedAt.toISOString(),
      aiOn: Boolean(merchant.settings?.aiShoppingEnabled),
    },
    metrics: {
      products,
      shown,
      discovery,
      impressions: Number(impressionRows[0]?.n ?? 0),
      carts,
      checkouts,
      orders,
      revenueText: formatMoney(gross - refunded, currency),
      byChannel: byChannel.map((c) => ({ channel: c.channel ?? "UNKNOWN", count: c._count._all })),
    },
    health: {
      oauth: offline ? { scope: offline.scope ?? "", expires: offline.expires?.toISOString() ?? null } : null,
      storefront: Boolean(storefront),
      lastSync: lastSync
        ? { status: lastSync.status, startedAt: lastSync.startedAt.toISOString(), finishedAt: lastSync.finishedAt?.toISOString() ?? null, error: lastSync.error }
        : null,
      hooks: Object.fromEntries(hooks.map((h) => [h.status, h._count._all])) as Record<string, number>,
      jobs: redisConnection() ? "Redis queue" : "In-process (development)",
    },
    connections,
  };
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const { admin, merchant, session } = await requireMerchant(request);
  if (!merchant) return { ok: false, message: "Store is not registered yet. Reload the app." };
  const intent = (await request.formData()).get("intent");
  if (intent === "sync") {
    let r: Awaited<ReturnType<typeof startFullSync>>;
    try {
      r = await startFullSync(merchant.id, admin);
    } catch (err) {
      log.error("product sync could not start", err, { merchantId: merchant.id });
      return { ok: false, message: "Shopify did not accept the product sync. Try again in a few minutes." };
    }
    await auditMerchantAction(merchant.id, "sync.start", { started: r.started }, session.onlineAccessInfo?.associated_user?.id?.toString());
    return { ok: r.started, message: r.started ? "Product sync started" : r.reason };
  }
  if (intent === "check") {
    const { enqueue } = await import("../modules/jobs/queue.server");
    await enqueue("connector-checks", { merchantId: merchant.id }, { jobId: `connectors-${merchant.id}-manual-${Date.now()}` });
    return { ok: true, message: "Platform checks started. Refresh in a minute." };
  }
  return { ok: false, message: "Unknown action" };
};

export default function Overview() {
  const data = useLoaderData<typeof loader>();
  const fetcher = useFetcher<typeof action>();
  const shopify = useAppBridge();
  const revalidator = useRevalidator();
  const busy = fetcher.state !== "idle";

  useEffect(() => {
    if (fetcher.data?.message) {
      shopify.toast.show(fetcher.data.message, { isError: !fetcher.data.ok });
      revalidator.revalidate();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fetcher.data]);

  if (!data.merchant) {
    return (
      <s-page heading="AI commerce">
        <s-banner tone="warning" heading="Setting up">
          The store is being registered. Reload this page in a few seconds.
        </s-banner>
      </s-page>
    );
  }

  const { merchant, metrics, health, connections } = data;
  const submit = (intent: string) => fetcher.submit({ intent }, { method: "POST" });
  const syncRunning = health.lastSync?.status === "RUNNING" || health.lastSync?.status === "PROCESSING";

  return (
    <s-page heading="AI commerce">
      <s-button slot="primary-action" onClick={() => submit("sync")} {...(busy ? { loading: true } : {})} disabled={syncRunning}>
        Sync products now
      </s-button>

      {!merchant.aiOn && (
        <s-banner tone="warning" heading="AI shopping is switched off">
          Buyers cannot shop this store through any AI surface. Switch it on in Settings.
        </s-banner>
      )}
      {!health.storefront && (
        <s-banner tone="warning" heading="Storefront access is missing">
          Carts and checkout links need a Storefront API token. Reinstall the app or check the app scopes.
        </s-banner>
      )}

      <s-section heading="Last 30 days">
        <s-stack direction="inline" gap="large">
          <Stat label="Products synced" value={metrics.products} />
          <Stat label="Shown to AI" value={metrics.shown} />
          <Stat label="Discovery requests" value={metrics.discovery} />
          <Stat label="Product impressions" value={metrics.impressions} />
        </s-stack>
        <s-box paddingBlockStart="base">
          <s-stack direction="inline" gap="large">
            <Stat label="Carts created" value={metrics.carts} />
            <Stat label="Checkouts started" value={metrics.checkouts} />
            <Stat label="Orders" value={metrics.orders} />
            <Stat label="Revenue (after refunds)" value={metrics.revenueText} />
          </s-stack>
        </s-box>
        <s-box paddingBlockStart="base">
          <s-paragraph color="subdued">
            Impressions count products shown in AI answers through our surfaces. Orders and revenue count only orders that came
            through our chat, MCP server or API{metrics.byChannel.length ? ` (${metrics.byChannel.map((c) => `${label(c.channel)}: ${c.count}`).join(", ")})` : ""}.
          </s-paragraph>
        </s-box>
      </s-section>

      <s-section heading="AI platforms">
        <s-table>
          <s-table-header-row>
            <s-table-header>Platform</s-table-header>
            <s-table-header>Status</s-table-header>
            <s-table-header>Note</s-table-header>
          </s-table-header-row>
          <s-table-body>
            {connections.map((c) => (
              <s-table-row key={c.id}>
                <s-table-cell>{c.platform.name}</s-table-cell>
                <s-table-cell>
                  <Badge status={c.enabledByMerchant ? c.status : "DISABLED"} />
                </s-table-cell>
                <s-table-cell>{c.statusReason ?? "Not checked yet"}</s-table-cell>
              </s-table-row>
            ))}
          </s-table-body>
        </s-table>
        <s-box paddingBlockStart="base">
          <s-stack direction="inline" gap="base" alignItems="center">
            <s-button onClick={() => submit("check")} {...(busy ? { loading: true } : {})}>
              Check again
            </s-button>
            <s-link href="/app/platforms">See the steps for each platform</s-link>
          </s-stack>
        </s-box>
      </s-section>

      <s-section heading="Shopify connection">
        <s-stack direction="inline" gap="base" alignItems="center">
          <s-text type="strong">{merchant.name}</s-text>
          <s-text color="subdued">{merchant.shopDomain}</s-text>
          <Badge status={merchant.status} />
        </s-stack>
        <s-unordered-list>
          <s-list-item>
            OAuth: {health.oauth ? `connected (scopes: ${health.oauth.scope || "-"})` : "no offline token, reinstall the app"}
          </s-list-item>
          <s-list-item>Storefront API token: {health.storefront ? "yes" : "no"}</s-list-item>
          <s-list-item>
            Last full sync:{" "}
            {health.lastSync ? `${label(health.lastSync.status)}, started ${fmtDate(health.lastSync.startedAt)}${health.lastSync.error ? ` (${health.lastSync.error})` : ""}` : "none yet"}
          </s-list-item>
          <s-list-item>
            Webhooks (24 hours): {health.hooks.PROCESSED ?? 0} processed, {health.hooks.SKIPPED ?? 0} skipped, {health.hooks.RECEIVED ?? 0} waiting,{" "}
            {health.hooks.FAILED ?? 0} failed
          </s-list-item>
          <s-list-item>Background jobs: {health.jobs}</s-list-item>
          <s-list-item>
            Installed {fmtDate(merchant.installedAt)} · last setup step: {merchant.onboardingStep ?? "-"}
          </s-list-item>
        </s-unordered-list>
      </s-section>
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => boundary.headers(headersArgs);
