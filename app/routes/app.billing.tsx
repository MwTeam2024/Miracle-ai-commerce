import { useEffect } from "react";
import type { ActionFunctionArgs, HeadersFunction, LoaderFunctionArgs } from "react-router";
import { useFetcher, useLoaderData } from "react-router";
import { useAppBridge } from "@shopify/app-bridge-react";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { Badge, fmtDate } from "../components/ui";
import { env } from "../env.server";
import { cancelSubscription, currentBilling, listPlans, startSubscription, syncSubscriptions } from "../modules/billing/billing.server";
import { formatMoney } from "../modules/catalog/money";
import { requireMerchant } from "../modules/dashboard/merchant.server";
import { log } from "../modules/observability/log.server";

// Billing through Shopify (the charge appears on the merchant's Shopify bill). Plans come from subscription_plans.

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { admin, merchant } = await requireMerchant(request);
  if (!merchant) return { ready: false as const };
  const url = new URL(request.url);
  // Back from Shopify's approval page: read the subscription state now instead of waiting for the webhook.
  if (url.searchParams.get("charge_id")) {
    await syncSubscriptions(merchant.id, admin).catch((err) => log.warn("billing sync after approval failed", { error: String(err) }));
  }
  const [plans, current] = await Promise.all([listPlans(), currentBilling(merchant.id)]);
  return {
    ready: true as const,
    required: env().BILLING_REQUIRED,
    plans: plans.map((p) => ({
      key: p.key,
      name: p.name,
      price: formatMoney(p.priceAmount, p.currency),
      interval: p.interval === "ANNUAL" ? "year" : "30 days",
      trialDays: p.trialDays,
      features: Array.isArray(p.features) ? (p.features as string[]) : [],
    })),
    current: current
      ? {
          planName: current.plan?.name ?? "Plan",
          status: current.status,
          amount: formatMoney(current.amount, current.currency),
          test: current.test,
          periodEnd: current.periodEnd?.toISOString() ?? null,
          subscriptionId: current.shopifySubscriptionId,
        }
      : null,
  };
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const { admin, merchant, session } = await requireMerchant(request);
  if (!merchant) return { ok: false, message: "Store is not registered yet." };
  const form = await request.formData();
  const intent = form.get("intent");
  if (intent === "subscribe") {
    const returnUrl = `https://${session.shop}/admin/apps/${process.env.SHOPIFY_API_KEY}/app/billing`;
    const { confirmationUrl } = await startSubscription(merchant.id, admin, String(form.get("plan") ?? ""), returnUrl);
    // The approval page is in Shopify admin: the browser opens it in the top frame (App Bridge allows "_top").
    return { ok: true, message: "", confirmationUrl };
  }
  if (intent === "cancel") {
    const id = String(form.get("subscriptionId") ?? "");
    await cancelSubscription(merchant.id, admin, id);
    return { ok: true, message: "Plan cancelled" };
  }
  return { ok: false, message: "Unknown action" };
};

export default function Billing() {
  const data = useLoaderData<typeof loader>();
  const fetcher = useFetcher<typeof action>();
  const shopify = useAppBridge();
  const busy = fetcher.state !== "idle";

  useEffect(() => {
    const d = fetcher.data as { ok?: boolean; message?: string; confirmationUrl?: string } | undefined;
    if (d?.confirmationUrl) window.open(d.confirmationUrl, "_top");
    else if (d?.message) shopify.toast.show(d.message, { isError: !d.ok });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fetcher.data]);

  if (!data.ready) {
    return (
      <s-page heading="Billing">
        <s-banner tone="warning">The store is being registered. Reload in a few seconds.</s-banner>
      </s-page>
    );
  }
  const submit = (fields: Record<string, string>) => fetcher.submit(fields, { method: "POST" });

  return (
    <s-page heading="Billing">
      {!data.required && (
        <s-banner tone="info">A plan is not needed right now: every feature works without one during the trial phase.</s-banner>
      )}
      <s-section heading="Current plan">
        {data.current ? (
          <s-stack gap="base">
            <s-stack direction="inline" gap="base" alignItems="center">
              <s-text type="strong">{data.current.planName}</s-text>
              <Badge status={data.current.status} />
              {data.current.test ? <Badge status="PENDING" text="Test charge" /> : null}
            </s-stack>
            <s-paragraph>
              {data.current.amount}
              {data.current.periodEnd ? ` · renews ${fmtDate(data.current.periodEnd)}` : ""}
            </s-paragraph>
            {data.current.status === "ACTIVE" && data.current.subscriptionId && (
              <s-box>
                <s-button tone="critical" variant="secondary" onClick={() => submit({ intent: "cancel", subscriptionId: data.current!.subscriptionId! })} {...(busy ? { loading: true } : {})}>
                  Cancel plan
                </s-button>
              </s-box>
            )}
          </s-stack>
        ) : (
          <s-paragraph>No plan yet.</s-paragraph>
        )}
      </s-section>

      <s-section heading="Plans">
        {data.plans.length === 0 ? (
          <s-paragraph color="subdued">No plans are set up yet.</s-paragraph>
        ) : (
          <s-stack gap="base">
            {data.plans.map((p) => (
              <s-box key={p.key} padding="base" border="base" borderRadius="base">
                <s-stack gap="small">
                  <s-heading>{p.name}</s-heading>
                  <s-text>
                    {p.price} every {p.interval}
                    {p.trialDays ? ` · ${p.trialDays}-day free trial` : ""}
                  </s-text>
                  {p.features.length > 0 && (
                    <s-unordered-list>
                      {p.features.map((f) => (
                        <s-list-item key={f}>{f}</s-list-item>
                      ))}
                    </s-unordered-list>
                  )}
                  <s-box>
                    <s-button variant="primary" onClick={() => submit({ intent: "subscribe", plan: p.key })} {...(busy ? { loading: true } : {})}>
                      {data.current?.status === "ACTIVE" ? "Switch to this plan" : "Choose plan"}
                    </s-button>
                  </s-box>
                </s-stack>
              </s-box>
            ))}
          </s-stack>
        )}
      </s-section>
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => boundary.headers(headersArgs);
