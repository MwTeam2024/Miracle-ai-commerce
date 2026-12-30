import type { HeadersFunction, LoaderFunctionArgs } from "react-router";
import { useLoaderData } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { Badge, fmtDate, label, Stat } from "../components/ui";
import { formatMoney } from "../modules/catalog/money";
import { testCodesFor } from "../modules/commerce/checkout.server";
import { recentCodVerifications } from "../modules/commerce/cod-verify.server";
import { requireMerchant } from "../modules/dashboard/merchant.server";

// Carts, checkouts, orders and payments that came through our AI surfaces (Shopify admin has the full orders).

const VIEWS = ["orders", "checkouts", "carts", "payments"] as const;
type View = (typeof VIEWS)[number];
const SURFACE: Record<string, string> = { own_widget: "Store chat", own_mcp: "MCP / AI apps", api: "API", ucp_agent: "UCP agent" };

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { merchant, db } = await requireMerchant(request);
  if (!merchant || !db) return { ready: false as const };
  const url = new URL(request.url);
  const view: View = (VIEWS as readonly string[]).includes(url.searchParams.get("view") ?? "") ? (url.searchParams.get("view") as View) : "orders";
  const since = new Date(Date.now() - 30 * 24 * 3600 * 1000);

  const [openCarts, awaiting, handedOff, completed, orders, checkouts, carts, payments] = await Promise.all([
    db.cart.count({ where: { status: "OPEN", expiresAt: { gt: new Date() } } }),
    db.checkout.count({ where: { status: "AWAITING_CONFIRMATION" } }),
    db.checkout.count({ where: { status: "HANDED_OFF", createdAt: { gte: since } } }),
    db.checkout.count({ where: { status: "COMPLETED", createdAt: { gte: since } } }),
    view === "orders"
      ? db.order.findMany({ where: { aiVia: null }, orderBy: { createdAt: "desc" }, take: 50, include: { checkout: { select: { platformKey: true, mode: true } } } })
      : [],
    view === "checkouts"
      ? db.checkout.findMany({
          orderBy: { createdAt: "desc" },
          take: 50,
          select: { id: true, mode: true, status: true, platformKey: true, total: true, currency: true, confirmationMethod: true, createdAt: true, orders: { select: { name: true } } },
        })
      : [],
    view === "carts"
      ? db.cart.findMany({
          orderBy: { createdAt: "desc" },
          take: 50,
          select: { id: true, status: true, platformKey: true, subtotal: true, currency: true, createdAt: true, expiresAt: true, discountCodes: true, _count: { select: { items: true } } },
        })
      : [],
    view === "payments"
      ? db.paymentTransaction.findMany({
          orderBy: { createdAt: "desc" },
          take: 50,
          select: { id: true, kind: true, status: true, amount: true, currency: true, gateway: true, createdAt: true, order: { select: { name: true } } },
        })
      : [],
  ]);

  // Development store without SMS: the buyer's code is shown here (behind the Shopify admin login), never to the AI.
  const testMode = merchant.isDevStore && merchant.settings?.codOtpMode === "test";
  const testCodes = testMode ? await testCodesFor(merchant.id) : [];
  const codVerifications = merchant.settings?.codVerifyEnabled ? await recentCodVerifications(merchant.id, testMode) : [];

  return {
    ready: true as const,
    view,
    testMode,
    testCodes: testCodes.map((t) => ({ ...t, surface: SURFACE[t.platformKey ?? ""] ?? "-" })),
    codVerifyEnabled: Boolean(merchant.settings?.codVerifyEnabled),
    codVerifications,
    stats: { openCarts, awaiting, handedOff, completed },
    orders: orders.map((o) => ({
      id: o.id,
      shopifyOrderId: o.shopifyOrderId.toString(),
      name: o.name,
      surface: SURFACE[o.checkout?.platformKey ?? ""] ?? (o.channel ? label(o.channel) : "-"),
      financial: o.financialStatus ?? "-",
      fulfillment: o.fulfillmentStatus ?? "-",
      total: formatMoney(o.totalPrice, o.currency),
      refunded: Number(o.refundedAmount) > 0 ? formatMoney(o.refundedAmount, o.currency) : "",
      cancelled: Boolean(o.cancelledAt),
      createdAt: o.createdAt.toISOString(),
    })),
    checkouts: checkouts.map((c) => ({
      id: c.id,
      mode: c.mode,
      status: c.status,
      surface: SURFACE[c.platformKey ?? ""] ?? "-",
      total: c.total != null ? formatMoney(c.total, c.currency) : "-",
      confirmation: c.confirmationMethod ?? "-",
      order: c.orders[0]?.name ?? "",
      createdAt: c.createdAt.toISOString(),
    })),
    carts: carts.map((c) => ({
      id: c.id,
      status: c.status,
      surface: SURFACE[c.platformKey ?? ""] ?? "-",
      items: c._count.items,
      subtotal: c.subtotal != null ? formatMoney(c.subtotal, c.currency) : "-",
      discounts: c.discountCodes.join(", "),
      createdAt: c.createdAt.toISOString(),
    })),
    payments: payments.map((p) => ({
      id: p.id,
      kind: p.kind,
      status: p.status,
      amount: formatMoney(p.amount, p.currency),
      gateway: p.gateway ?? "-",
      order: p.order?.name ?? "",
      createdAt: p.createdAt.toISOString(),
    })),
  };
};

const VIEW_LABEL: Record<View, string> = { orders: "Orders", checkouts: "Checkouts", carts: "Carts", payments: "Payments" };

export default function Commerce() {
  const data = useLoaderData<typeof loader>();
  if (!data.ready) {
    return (
      <s-page heading="Carts and orders">
        <s-banner tone="warning">The store is being registered. Reload in a few seconds.</s-banner>
      </s-page>
    );
  }
  return (
    <s-page heading="Carts and orders">
      {data.testMode && (
        <s-section heading="Test confirmation codes">
          <s-paragraph>
            Development store: no SMS is sent. When a buyer asks for Cash on Delivery, their 6-digit code appears here
            instead (reload the page). Type it in the chat yourself, as the buyer would from the SMS. AI assistants never
            receive the code, so they cannot place an order on their own.
          </s-paragraph>
          {data.testCodes.length === 0 ? (
            <s-paragraph>No code is waiting right now.</s-paragraph>
          ) : (
            <s-table>
              <s-table-header-row>
                <s-table-header>Code</s-table-header>
                <s-table-header>Buyer mobile</s-table-header>
                <s-table-header>Came from</s-table-header>
                <s-table-header>Valid until</s-table-header>
                <s-table-header format="numeric">Total</s-table-header>
              </s-table-header-row>
              <s-table-body>
                {data.testCodes.map((t) => (
                  <s-table-row key={t.id}>
                    <s-table-cell>
                      <s-heading>{t.code}</s-heading>
                    </s-table-cell>
                    <s-table-cell>{t.phone}</s-table-cell>
                    <s-table-cell>{t.surface}</s-table-cell>
                    <s-table-cell>{fmtDate(t.expiresAt)}</s-table-cell>
                    <s-table-cell>{t.total}</s-table-cell>
                  </s-table-row>
                ))}
              </s-table-body>
            </s-table>
          )}
        </s-section>
      )}
      {data.codVerifyEnabled && (
        <s-section heading="COD orders from your checkout">
          <s-paragraph>
            Buyers confirm Cash on Delivery orders by a link sent to their mobile.
            {data.testMode ? " Development store: no SMS is sent, open the test link yourself (reload the page to see new orders)." : ""}
          </s-paragraph>
          {data.codVerifications.length === 0 ? (
            <s-paragraph>No Cash on Delivery orders to confirm yet.</s-paragraph>
          ) : (
            <s-table>
              <s-table-header-row>
                <s-table-header>Order</s-table-header>
                <s-table-header>Status</s-table-header>
                <s-table-header>Buyer mobile</s-table-header>
                <s-table-header>Valid until</s-table-header>
                <s-table-header format="numeric">Total</s-table-header>
              </s-table-header-row>
              <s-table-body>
                {data.codVerifications.map((v) => (
                  <s-table-row key={v.id}>
                    <s-table-cell>
                      <s-link href={`shopify://admin/orders/${v.shopifyOrderId}`}>{v.orderName}</s-link>
                    </s-table-cell>
                    <s-table-cell>
                      <Badge status={v.status} />
                      {v.testLink ? (
                        <>
                          {" "}
                          <s-link href={v.testLink} target="_blank">
                            Open test link
                          </s-link>
                        </>
                      ) : null}
                      {v.error ? ` ${v.error}` : ""}
                    </s-table-cell>
                    <s-table-cell>{v.phone || "-"}</s-table-cell>
                    <s-table-cell>{v.status === "PENDING" ? fmtDate(v.expiresAt) : "-"}</s-table-cell>
                    <s-table-cell>{v.total}</s-table-cell>
                  </s-table-row>
                ))}
              </s-table-body>
            </s-table>
          )}
        </s-section>
      )}
      <s-section>
        <s-stack direction="inline" gap="large">
          <Stat label="Open carts" value={data.stats.openCarts} />
          <Stat label="COD waiting for code" value={data.stats.awaiting} />
          <Stat label="Sent to checkout (30 days)" value={data.stats.handedOff} />
          <Stat label="Completed (30 days)" value={data.stats.completed} />
        </s-stack>
      </s-section>

      <s-section heading={VIEW_LABEL[data.view]}>
        <s-stack direction="inline" gap="base">
          {VIEWS.map((v) => (
            <s-link key={v} href={`/app/commerce?view=${v}`}>
              {data.view === v ? `[${VIEW_LABEL[v]}]` : VIEW_LABEL[v]}
            </s-link>
          ))}
        </s-stack>
        <s-box paddingBlockStart="base">
          {data.view === "orders" &&
            (data.orders.length === 0 ? (
              <s-paragraph>No orders from AI surfaces yet.</s-paragraph>
            ) : (
              <s-table>
                <s-table-header-row>
                  <s-table-header>Order</s-table-header>
                  <s-table-header>Date</s-table-header>
                  <s-table-header>Came from</s-table-header>
                  <s-table-header>Payment</s-table-header>
                  <s-table-header>Fulfilment</s-table-header>
                  <s-table-header format="numeric">Total</s-table-header>
                </s-table-header-row>
                <s-table-body>
                  {data.orders.map((o) => (
                    <s-table-row key={o.id}>
                      <s-table-cell>
                        <s-link href={`shopify://admin/orders/${o.shopifyOrderId}`}>{o.name}</s-link>
                        {o.cancelled ? <Badge status="CANCELLED" /> : null}
                      </s-table-cell>
                      <s-table-cell>{fmtDate(o.createdAt)}</s-table-cell>
                      <s-table-cell>{o.surface}</s-table-cell>
                      <s-table-cell>{label(o.financial)}</s-table-cell>
                      <s-table-cell>{label(o.fulfillment)}</s-table-cell>
                      <s-table-cell>
                        {o.total}
                        {o.refunded ? ` (refunded ${o.refunded})` : ""}
                      </s-table-cell>
                    </s-table-row>
                  ))}
                </s-table-body>
              </s-table>
            ))}
          {data.view === "checkouts" &&
            (data.checkouts.length === 0 ? (
              <s-paragraph>No checkouts yet.</s-paragraph>
            ) : (
              <s-table>
                <s-table-header-row>
                  <s-table-header>Date</s-table-header>
                  <s-table-header>Type</s-table-header>
                  <s-table-header>Status</s-table-header>
                  <s-table-header>Came from</s-table-header>
                  <s-table-header>Buyer confirmed by</s-table-header>
                  <s-table-header format="numeric">Total</s-table-header>
                </s-table-header-row>
                <s-table-body>
                  {data.checkouts.map((c) => (
                    <s-table-row key={c.id}>
                      <s-table-cell>{fmtDate(c.createdAt)}</s-table-cell>
                      <s-table-cell>{label(c.mode)}</s-table-cell>
                      <s-table-cell>
                        <Badge status={c.status} />
                        {c.order ? ` ${c.order}` : ""}
                      </s-table-cell>
                      <s-table-cell>{c.surface}</s-table-cell>
                      <s-table-cell>{label(c.confirmation)}</s-table-cell>
                      <s-table-cell>{c.total}</s-table-cell>
                    </s-table-row>
                  ))}
                </s-table-body>
              </s-table>
            ))}
          {data.view === "carts" &&
            (data.carts.length === 0 ? (
              <s-paragraph>No carts yet.</s-paragraph>
            ) : (
              <s-table>
                <s-table-header-row>
                  <s-table-header>Date</s-table-header>
                  <s-table-header>Status</s-table-header>
                  <s-table-header>Came from</s-table-header>
                  <s-table-header format="numeric">Items</s-table-header>
                  <s-table-header format="numeric">Subtotal</s-table-header>
                  <s-table-header>Discount codes</s-table-header>
                </s-table-header-row>
                <s-table-body>
                  {data.carts.map((c) => (
                    <s-table-row key={c.id}>
                      <s-table-cell>{fmtDate(c.createdAt)}</s-table-cell>
                      <s-table-cell>
                        <Badge status={c.status} />
                      </s-table-cell>
                      <s-table-cell>{c.surface}</s-table-cell>
                      <s-table-cell>{c.items}</s-table-cell>
                      <s-table-cell>{c.subtotal}</s-table-cell>
                      <s-table-cell>{c.discounts || "-"}</s-table-cell>
                    </s-table-row>
                  ))}
                </s-table-body>
              </s-table>
            ))}
          {data.view === "payments" &&
            (data.payments.length === 0 ? (
              <s-paragraph>No payments yet.</s-paragraph>
            ) : (
              <s-table>
                <s-table-header-row>
                  <s-table-header>Date</s-table-header>
                  <s-table-header>Kind</s-table-header>
                  <s-table-header>Status</s-table-header>
                  <s-table-header>Gateway</s-table-header>
                  <s-table-header>Order</s-table-header>
                  <s-table-header format="numeric">Amount</s-table-header>
                </s-table-header-row>
                <s-table-body>
                  {data.payments.map((p) => (
                    <s-table-row key={p.id}>
                      <s-table-cell>{fmtDate(p.createdAt)}</s-table-cell>
                      <s-table-cell>{label(p.kind)}</s-table-cell>
                      <s-table-cell>
                        <Badge status={p.status} />
                      </s-table-cell>
                      <s-table-cell>{p.gateway}</s-table-cell>
                      <s-table-cell>{p.order || "-"}</s-table-cell>
                      <s-table-cell>{p.amount}</s-table-cell>
                    </s-table-row>
                  ))}
                </s-table-body>
              </s-table>
            ))}
        </s-box>
        <s-box paddingBlockStart="base">
          <s-paragraph color="subdued">
            We never store card details. Online payments happen on Shopify checkout; Cash on Delivery orders are Shopify draft orders
            confirmed with a one-time code.
          </s-paragraph>
        </s-box>
      </s-section>
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => boundary.headers(headersArgs);
