import { useEffect } from "react";
import type { ActionFunctionArgs, HeadersFunction, LoaderFunctionArgs } from "react-router";
import { useFetcher, useLoaderData, useRevalidator } from "react-router";
import { useAppBridge } from "@shopify/app-bridge-react";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { Badge, fmtDate, label } from "../components/ui";
import { runConnectorChecks } from "../modules/connectors/checks.server";
import type { MerchantStep } from "../modules/connectors/connectors.server";
import type { Capabilities } from "../modules/connectors/platforms";
import type { ReadinessReport } from "../modules/connectors/readiness.server";
import { auditMerchantAction, requireMerchant } from "../modules/dashboard/merchant.server";
import { aiPageUrl } from "../modules/protocols/link/aipage.server";

// AI platforms: real status per platform, what the merchant (or we) must do, and the AI-readiness report.
// We cannot enrol a store on ChatGPT, Gemini or Claude; this page says what each platform supports today.

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { merchant, db } = await requireMerchant(request);
  if (!merchant || !db) return { ready: false as const };
  const connections = await db.merchantPlatformConnection.findMany({
    orderBy: { createdAt: "asc" },
    include: { platform: { select: { key: true, name: true, kind: true, notes: true, factsCheckedAt: true } } },
  });
  return {
    ready: true as const,
    // The AI page: products + Buy links that any AI assistant can read from a link (no plugin).
    aiLink: aiPageUrl(merchant, request),
    aiLinkOn: Boolean(merchant.settings?.aiShoppingEnabled && merchant.settings?.mcpEnabled),
    readiness: (merchant.settings?.readiness ?? null) as ReadinessReport | null,
    readinessCheckedAt: merchant.settings?.readinessCheckedAt?.toISOString() ?? null,
    connections: connections.map((c) => ({
      id: c.id,
      key: c.platform.key,
      name: c.platform.name,
      kind: c.platform.kind,
      notes: c.platform.notes,
      factsCheckedAt: c.platform.factsCheckedAt?.toISOString() ?? null,
      status: c.status,
      reason: c.statusReason,
      steps: (Array.isArray(c.merchantSteps) ? c.merchantSteps : []) as unknown as MerchantStep[],
      capabilities: (c.capabilities ?? null) as unknown as Capabilities | null,
      enabledByMerchant: c.enabledByMerchant,
      lastCheckedAt: c.lastCheckedAt?.toISOString() ?? null,
    })),
  };
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const { admin, merchant, db } = await requireMerchant(request);
  if (!merchant || !db) return { ok: false, message: "Store is not registered yet." };
  const form = await request.formData();
  const intent = form.get("intent");
  if (intent === "check") {
    const r = await runConnectorChecks(merchant.id, { admin });
    return "skipped" in r ? { ok: false, message: r.skipped } : { ok: true, message: `Checked ${r.checked} platforms` };
  }
  if (intent === "toggle") {
    const id = String(form.get("connectionId") ?? "");
    const c = await db.merchantPlatformConnection.findFirst({ where: { id }, include: { platform: { select: { key: true, kind: true } } } });
    if (!c) return { ok: false, message: "Not found" };
    if (c.platform.kind === "OWN_SURFACE") return { ok: false, message: "Switch the chat or MCP server on and off in Settings." };
    await db.merchantPlatformConnection.update({ where: { id: c.id }, data: { enabledByMerchant: !c.enabledByMerchant } });
    await auditMerchantAction(merchant.id, "platform.toggle", { platform: c.platform.key, enabled: !c.enabledByMerchant });
    await runConnectorChecks(merchant.id, { admin });
    return { ok: true, message: c.enabledByMerchant ? "Hidden" : "Shown again" };
  }
  return { ok: false, message: "Unknown action" };
};

const yesNo = (v: boolean | undefined) => (v ? "Yes" : "No");

export default function Platforms() {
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

  if (!data.ready) {
    return (
      <s-page heading="AI platforms">
        <s-banner tone="warning">The store is being registered. Reload in a few seconds.</s-banner>
      </s-page>
    );
  }
  const submit = (fields: Record<string, string>) => fetcher.submit(fields, { method: "POST" });
  const r = data.readiness;

  return (
    <s-page heading="AI platforms">
      <s-button slot="primary-action" onClick={() => submit({ intent: "check" })} {...(busy ? { loading: true } : {})}>
        Check again
      </s-button>

      <s-banner tone="info" heading="What this app can and cannot do">
        Our chat widget and MCP server work for every store right away. ChatGPT, Gemini and Claude decide themselves which stores they
        show: we check your store against what each platform needs and tell you the next step. No app can sign a store up for them.
      </s-banner>

      <s-section heading="AI shopping link (no plugin needed)">
        <s-text>
          Give this link to any AI assistant that reads web pages (ChatGPT, Gemini, Claude, Copilot, Perplexity) or put it on your
          website. The assistant reads your products and prices from it, asks the buyer for the delivery details in the chat and gives a
          Buy link that opens your own checkout with those details filled in.
        </s-text>
        <s-box paddingBlockStart="base">
          <s-link href={data.aiLink} target="_blank">
            {data.aiLink}
          </s-link>
        </s-box>
        {!data.aiLinkOn && (
          <s-box paddingBlockStart="base">
            <s-banner tone="warning">
              The link is off: switch on AI shopping and outside AI assistants on the <s-link href="/app/settings">Settings</s-link> page.
            </s-banner>
          </s-box>
        )}
      </s-section>

      {data.connections.map((c) => (
        <s-section key={c.id} heading={c.name}>
          <s-stack direction="inline" gap="base" alignItems="center">
            <Badge status={c.enabledByMerchant ? c.status : "DISABLED"} />
            <s-text>{c.reason ?? "Not checked yet"}</s-text>
          </s-stack>
          {c.steps.length > 0 && (
            <s-box paddingBlockStart="base">
              <s-unordered-list>
                {c.steps.map((st) => (
                  <s-list-item key={st.id}>
                    <s-text type="strong">{st.done ? "Done: " : "To do: "}</s-text>
                    {st.title}. <s-text color="subdued">{st.detail}</s-text>{" "}
                    {st.url ? (
                      <s-link href={st.url} target="_blank">
                        Open
                      </s-link>
                    ) : null}
                  </s-list-item>
                ))}
              </s-unordered-list>
            </s-box>
          )}
          {c.capabilities && (
            <s-box paddingBlockStart="base">
              <s-paragraph color="subdued">
                Product discovery: {yesNo(c.capabilities.discovery)} · Cart: {yesNo(c.capabilities.cart)} · Checkout inside the AI app:{" "}
                {yesNo(c.capabilities.inChatCheckout)} · Cash on Delivery: {yesNo(c.capabilities.cod)} · Regions:{" "}
                {c.capabilities.regions === "all" ? "all" : c.capabilities.regions.join(", ")} · Protocol: {c.capabilities.protocol.toUpperCase()}
              </s-paragraph>
            </s-box>
          )}
          <s-box paddingBlockStart="base">
            <s-stack direction="inline" gap="base" alignItems="center">
              <s-text color="subdued">
                Checked {fmtDate(c.lastCheckedAt)}. Platform facts verified {c.factsCheckedAt ? new Date(c.factsCheckedAt).toLocaleDateString() : "-"}.
              </s-text>
              {c.kind !== "OWN_SURFACE" && (
                <s-button variant="tertiary" onClick={() => submit({ intent: "toggle", connectionId: c.id })}>
                  {c.enabledByMerchant ? "Not interested" : "Show again"}
                </s-button>
              )}
            </s-stack>
          </s-box>
        </s-section>
      ))}

      <s-section heading="AI readiness">
        {!r ? (
          <s-paragraph>Not checked yet. Click “Check again”.</s-paragraph>
        ) : (
          <>
            <s-paragraph color="subdued">Checked {fmtDate(data.readinessCheckedAt)}.</s-paragraph>
            {r.issues.length === 0 ? (
              <s-banner tone="success">No problems found.</s-banner>
            ) : (
              <s-table>
                <s-table-header-row>
                  <s-table-header>Problem</s-table-header>
                  <s-table-header>Impact</s-table-header>
                  <s-table-header>What to do</s-table-header>
                </s-table-header-row>
                <s-table-body>
                  {r.issues.map((i) => (
                    <s-table-row key={i.id}>
                      <s-table-cell>
                        {i.title}
                        {i.count != null ? ` (${i.count})` : ""}
                        {i.examples?.length ? <s-text color="subdued"> e.g. {i.examples.join(", ")}</s-text> : null}
                      </s-table-cell>
                      <s-table-cell>
                        <Badge status={i.severity} text={label(i.severity)} />
                      </s-table-cell>
                      <s-table-cell>{i.detail}</s-table-cell>
                    </s-table-row>
                  ))}
                </s-table-body>
              </s-table>
            )}
            <s-box paddingBlockStart="base">
              <s-heading>AI crawlers (robots.txt)</s-heading>
              {r.robots.fetched ? (
                <s-unordered-list>
                  {r.crawlers.map((c) => (
                    <s-list-item key={c.agent}>
                      {c.agent} ({c.purpose}): {c.allowed === null ? "unknown" : c.allowed ? "allowed" : "blocked"}
                    </s-list-item>
                  ))}
                </s-unordered-list>
              ) : (
                <s-paragraph color="subdued">Could not read {r.robots.url}.</s-paragraph>
              )}
            </s-box>
            <s-box paddingBlockStart="base">
              <s-heading>Structured data on product pages</s-heading>
              <s-paragraph color="subdued">
                {r.structuredData.passwordProtected
                  ? "The store is password protected, so pages could not be read."
                  : r.structuredData.checked
                    ? `Product: ${yesNo(r.structuredData.product)} · Price: ${yesNo(r.structuredData.offers)} · Barcode (GTIN): ${yesNo(r.structuredData.gtin)}`
                    : r.structuredData.error
                      ? `Could not open a product page (${r.structuredData.error}).`
                      : "No product page to check yet."}
              </s-paragraph>
            </s-box>
          </>
        )}
      </s-section>
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => boundary.headers(headersArgs);
