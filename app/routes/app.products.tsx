import { useEffect } from "react";
import type { ActionFunctionArgs, HeadersFunction, LoaderFunctionArgs } from "react-router";
import { Form, useFetcher, useLoaderData, useRevalidator, useSearchParams } from "react-router";
import { useAppBridge } from "@shopify/app-bridge-react";
import { boundary } from "@shopify/shopify-app-react-router/server";
import type { Prisma } from "@prisma/client";
import { Badge, fmtDate, Stat } from "../components/ui";
import { formatMoney } from "../modules/catalog/money";
import { checkRunningSync, startFullSync } from "../modules/catalog/sync.server";
import { auditMerchantAction, requireMerchant } from "../modules/dashboard/merchant.server";
import { log } from "../modules/observability/log.server";

// Products: what AI surfaces can show, products with problems, merchant exclusions and sync history.

const PAGE_SIZE = 50;
const FILTERS = ["all", "shown", "excluded", "out_of_stock", "not_online", "errors"] as const;
type Filter = (typeof FILTERS)[number];

function whereFor(filter: Filter, q: string): Prisma.ProductWhereInput {
  const base: Prisma.ProductWhereInput = { deletedAt: null };
  if (q) base.OR = [{ title: { contains: q, mode: "insensitive" } }, { vendor: { contains: q, mode: "insensitive" } }, { tags: { has: q } }];
  switch (filter) {
    case "shown":
      return { ...base, status: "ACTIVE", publishedOnline: true, available: true, excluded: false };
    case "excluded":
      return { ...base, excluded: true };
    case "out_of_stock":
      return { ...base, status: "ACTIVE", available: false };
    case "not_online":
      return { ...base, status: "ACTIVE", publishedOnline: false };
    case "errors":
      return { ...base, syncError: { not: null } };
    default:
      return base;
  }
}

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { merchant, db } = await requireMerchant(request);
  if (!merchant || !db) return { ready: false as const };
  const url = new URL(request.url);
  const filter = (FILTERS as readonly string[]).includes(url.searchParams.get("filter") ?? "") ? (url.searchParams.get("filter") as Filter) : "all";
  const q = (url.searchParams.get("q") ?? "").trim().slice(0, 100);
  const page = Math.max(1, Number(url.searchParams.get("page") ?? 1) || 1);
  const live = { deletedAt: null };

  const [total, shown, excluded, outOfStock, notOnline, errors, matching, rows, runs] = await Promise.all([
    db.product.count({ where: live }),
    db.product.count({ where: whereFor("shown", "") }),
    db.product.count({ where: whereFor("excluded", "") }),
    db.product.count({ where: whereFor("out_of_stock", "") }),
    db.product.count({ where: whereFor("not_online", "") }),
    db.product.count({ where: whereFor("errors", "") }),
    db.product.count({ where: whereFor(filter, q) }),
    db.product.findMany({
      where: whereFor(filter, q),
      orderBy: { title: "asc" },
      take: PAGE_SIZE,
      skip: (page - 1) * PAGE_SIZE,
      select: {
        id: true,
        title: true,
        vendor: true,
        status: true,
        publishedOnline: true,
        available: true,
        excluded: true,
        manuallyExcluded: true,
        minPrice: true,
        maxPrice: true,
        currency: true,
        featuredImageUrl: true,
        syncError: true,
        syncedAt: true,
        _count: { select: { variants: true } },
      },
    }),
    db.syncRun.findMany({
      orderBy: { startedAt: "desc" },
      take: 10,
      select: { id: true, kind: true, status: true, productsUpserted: true, productsDeleted: true, error: true, startedAt: true, finishedAt: true },
    }),
  ]);

  return {
    ready: true as const,
    excludedTags: merchant.settings?.excludedTags ?? [],
    counts: { total, shown, excluded, outOfStock, notOnline, errors },
    filter,
    q,
    page,
    pages: Math.max(1, Math.ceil(matching / PAGE_SIZE)),
    matching,
    products: rows.map((p) => ({
      id: p.id,
      title: p.title,
      vendor: p.vendor,
      status: p.status,
      publishedOnline: p.publishedOnline,
      available: p.available,
      excluded: p.excluded,
      manuallyExcluded: p.manuallyExcluded,
      price:
        p.minPrice == null
          ? "-"
          : p.maxPrice != null && Number(p.maxPrice) > Number(p.minPrice)
            ? `${formatMoney(p.minPrice, p.currency)} – ${formatMoney(p.maxPrice, p.currency)}`
            : formatMoney(p.minPrice, p.currency),
      image: p.featuredImageUrl,
      syncError: p.syncError,
      syncedAt: p.syncedAt.toISOString(),
      variants: p._count.variants,
    })),
    runs: runs.map((r) => ({ ...r, startedAt: r.startedAt.toISOString(), finishedAt: r.finishedAt?.toISOString() ?? null })),
  };
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const { admin, merchant, db } = await requireMerchant(request);
  if (!merchant || !db) return { ok: false, message: "Store is not registered yet." };
  const form = await request.formData();
  const intent = form.get("intent");

  if (intent === "toggle") {
    const id = String(form.get("productId") ?? "");
    const p = await db.product.findFirst({ where: { id }, select: { id: true, tags: true, manuallyExcluded: true, title: true } });
    if (!p) return { ok: false, message: "Product not found" };
    const manual = !p.manuallyExcluded;
    const tagHidden = new Set((merchant.settings?.excludedTags ?? []).map((t) => t.trim().toLowerCase()));
    const byTag = p.tags.some((t) => tagHidden.has(t.trim().toLowerCase()));
    await db.product.update({ where: { id: p.id }, data: { manuallyExcluded: manual, excluded: manual || byTag } });
    await auditMerchantAction(merchant.id, manual ? "product.exclude" : "product.include", { productId: p.id });
    return {
      ok: true,
      message: manual ? `"${p.title}" is hidden from AI` : byTag ? `"${p.title}" is still hidden by an excluded tag` : `"${p.title}" can be shown to AI`,
    };
  }
  if (intent === "sync") {
    let r: Awaited<ReturnType<typeof startFullSync>>;
    try {
      r = await startFullSync(merchant.id, admin);
    } catch (err) {
      log.error("product sync could not start", err, { merchantId: merchant.id });
      return { ok: false, message: "Shopify did not accept the product sync. Try again in a few minutes." };
    }
    await auditMerchantAction(merchant.id, "sync.start", { started: r.started });
    return { ok: r.started, message: r.started ? "Product sync started" : r.reason };
  }
  if (intent === "check") {
    const r: any = await checkRunningSync(merchant.id, admin);
    if (r.failed) return { ok: false, message: r.reason };
    return { ok: true, message: r.handled ? `Sync finished: ${r.upserted} products saved` : r.reason };
  }
  return { ok: false, message: "Unknown action" };
};

const FILTER_LABEL: Record<Filter, string> = {
  all: "All",
  shown: "Shown to AI",
  excluded: "Hidden",
  out_of_stock: "Out of stock",
  not_online: "Not on Online Store",
  errors: "Sync errors",
};

export default function Products() {
  const data = useLoaderData<typeof loader>();
  const fetcher = useFetcher<typeof action>();
  const shopify = useAppBridge();
  const revalidator = useRevalidator();
  const [params] = useSearchParams();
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
      <s-page heading="Products">
        <s-banner tone="warning">The store is being registered. Reload in a few seconds.</s-banner>
      </s-page>
    );
  }

  const link = (changes: Record<string, string | number | null>) => {
    const next = new URLSearchParams(params);
    for (const [k, v] of Object.entries(changes)) {
      if (v === null || v === "") next.delete(k);
      else next.set(k, String(v));
    }
    return `/app/products?${next.toString()}`;
  };
  const submit = (fields: Record<string, string>) => fetcher.submit(fields, { method: "POST" });
  const running = data.runs.some((r) => r.status === "RUNNING" || r.status === "PROCESSING");

  return (
    <s-page heading="Products">
      <s-button slot="primary-action" onClick={() => submit({ intent: "sync" })} disabled={running} {...(busy ? { loading: true } : {})}>
        Sync products now
      </s-button>

      <s-section heading="Catalogue">
        <s-stack direction="inline" gap="large">
          <Stat label="Synced" value={data.counts.total} />
          <Stat label="Shown to AI" value={data.counts.shown} />
          <Stat label="Hidden" value={data.counts.excluded} />
          <Stat label="Out of stock" value={data.counts.outOfStock} />
          <Stat label="Not on Online Store" value={data.counts.notOnline} />
          <Stat label="Sync errors" value={data.counts.errors} />
        </s-stack>
        <s-box paddingBlockStart="base">
          <s-paragraph color="subdued">
            Shown to AI = active, in stock, on the Online Store sales channel and not hidden. Hidden = hidden by you here, or tagged with
            {data.excludedTags.length ? ` ${data.excludedTags.join(", ")}` : " an excluded tag (set them in Settings)"}.
          </s-paragraph>
        </s-box>
      </s-section>

      <s-section heading="Product list">
        <s-stack direction="inline" gap="base">
          {(Object.keys(FILTER_LABEL) as Filter[]).map((f) => (
            <s-link key={f} href={link({ filter: f === "all" ? null : f, page: null })}>
              {data.filter === f ? `[${FILTER_LABEL[f]}]` : FILTER_LABEL[f]}
            </s-link>
          ))}
        </s-stack>
        <s-box paddingBlock="base">
          <Form method="get">
            {data.filter !== "all" && <input type="hidden" name="filter" value={data.filter} />}
            <s-stack direction="inline" gap="base" alignItems="end">
              <s-text-field label="Search title, vendor or tag" name="q" defaultValue={data.q} />
              <s-button type="submit">Search</s-button>
            </s-stack>
          </Form>
        </s-box>

        {data.products.length === 0 ? (
          <s-paragraph>No products match.</s-paragraph>
        ) : (
          <s-table>
            <s-table-header-row>
              <s-table-header>Product</s-table-header>
              <s-table-header>Price</s-table-header>
              <s-table-header>Status</s-table-header>
              <s-table-header>Last sync</s-table-header>
              <s-table-header>AI</s-table-header>
            </s-table-header-row>
            <s-table-body>
              {data.products.map((p) => (
                <s-table-row key={p.id}>
                  <s-table-cell>
                    <s-stack direction="inline" gap="small" alignItems="center">
                      {p.image ? <s-thumbnail src={p.image} alt={p.title} size="small" /> : null}
                      <s-stack gap="small-200">
                        <s-text type="strong">{p.title}</s-text>
                        <s-text color="subdued">
                          {p.vendor ?? ""} · {p.variants} variant{p.variants === 1 ? "" : "s"}
                        </s-text>
                        {p.syncError ? <s-text tone="critical">{p.syncError}</s-text> : null}
                      </s-stack>
                    </s-stack>
                  </s-table-cell>
                  <s-table-cell>{p.price}</s-table-cell>
                  <s-table-cell>
                    <s-stack direction="inline" gap="small-200">
                      <Badge status={p.status} />
                      {!p.publishedOnline && <Badge status="DISABLED" text="Not online" />}
                      {p.status === "ACTIVE" && !p.available && <Badge status="FROZEN" text="Out of stock" />}
                      {p.excluded && <Badge status="CANCELLED" text={p.manuallyExcluded ? "Hidden by you" : "Hidden by tag"} />}
                    </s-stack>
                  </s-table-cell>
                  <s-table-cell>{fmtDate(p.syncedAt)}</s-table-cell>
                  <s-table-cell>
                    <s-button variant="tertiary" onClick={() => submit({ intent: "toggle", productId: p.id })}>
                      {p.manuallyExcluded ? "Show to AI" : "Hide from AI"}
                    </s-button>
                  </s-table-cell>
                </s-table-row>
              ))}
            </s-table-body>
          </s-table>
        )}
        {data.pages > 1 && (
          <s-box paddingBlockStart="base">
            <s-stack direction="inline" gap="base" alignItems="center">
              {data.page > 1 && <s-link href={link({ page: data.page - 1 })}>Previous</s-link>}
              <s-text color="subdued">
                Page {data.page} of {data.pages} ({data.matching} products)
              </s-text>
              {data.page < data.pages && <s-link href={link({ page: data.page + 1 })}>Next</s-link>}
            </s-stack>
          </s-box>
        )}
      </s-section>

      <s-section heading="Sync history">
        {data.runs.length === 0 ? (
          <s-paragraph>No sync yet.</s-paragraph>
        ) : (
          <s-table>
            <s-table-header-row>
              <s-table-header>Started</s-table-header>
              <s-table-header>Kind</s-table-header>
              <s-table-header>Status</s-table-header>
              <s-table-header format="numeric">Saved</s-table-header>
              <s-table-header format="numeric">Removed</s-table-header>
              <s-table-header>Note</s-table-header>
            </s-table-header-row>
            <s-table-body>
              {data.runs.map((r) => (
                <s-table-row key={r.id}>
                  <s-table-cell>{fmtDate(r.startedAt)}</s-table-cell>
                  <s-table-cell>{r.kind}</s-table-cell>
                  <s-table-cell>
                    <Badge status={r.status} />
                  </s-table-cell>
                  <s-table-cell>{r.productsUpserted}</s-table-cell>
                  <s-table-cell>{r.productsDeleted}</s-table-cell>
                  <s-table-cell>{r.error ?? (r.finishedAt ? `Finished ${fmtDate(r.finishedAt)}` : "Waiting for Shopify")}</s-table-cell>
                </s-table-row>
              ))}
            </s-table-body>
          </s-table>
        )}
        {running && (
          <s-box paddingBlockStart="base">
            <s-button onClick={() => submit({ intent: "check" })} {...(busy ? { loading: true } : {})}>
              Check sync status
            </s-button>
          </s-box>
        )}
      </s-section>
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => boundary.headers(headersArgs);
