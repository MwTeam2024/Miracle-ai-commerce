import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { forMerchant, systemDb } from "../../db.server";
import { enqueue } from "../jobs/queue.server";
import { log } from "../observability/log.server";
import { adminQuery, assertNoUserErrors, ShopifyApiError, type AdminGraphql } from "../shopify/admin.server";
import { gidToId, toGid } from "../shopify/gid";
import {
  groupBulkLines,
  MEDIA_FIELDS,
  METAFIELD_FIELDS,
  PRODUCT_SCALAR_FIELDS,
  toProductRow,
  toVariantRow,
  VARIANT_FIELDS,
  type AdminMediaImage,
  type AdminMetafield,
  type AdminProduct,
  type AdminVariant,
  type SyncContext,
} from "./normalize";
import { markProductDeleted, refreshProductAvailability, saveProduct } from "./store.server";

// Product sync:
//  - full sync = Admin GraphQL bulk operation; Shopify calls bulk_operations/finish when the file is ready
//    (the dashboard can also check the status by hand)
//  - paged full sync when Shopify refuses the bulk query: apps must enable "Bulk queries" in the Dev Dashboard
//    (Settings → Access requests), and Shopify switches it off again after 31 days without a bulk query
//  - single product refresh after products/create|update webhooks
//  - inventory refresh after inventory_levels/update

export const BULK_PRODUCTS_QUERY = `{
  products {
    edges {
      node {${PRODUCT_SCALAR_FIELDS}
        variants {
          edges {
            node {${VARIANT_FIELDS}
            }
          }
        }
        media {
          edges {
            node { ${MEDIA_FIELDS} }
          }
        }
        metafields {
          edges {
            node { ${METAFIELD_FIELDS} }
          }
        }
      }
    }
  }
}`;

const RUN_BULK = `#graphql
  mutation RunProductBulkQuery($query: String!) {
    bulkOperationRunQuery(query: $query, groupObjects: false) {
      bulkOperation { id status }
      userErrors { field message code }
    }
  }`;

const BULK_STATUS = `#graphql
  query BulkOperationStatus($id: ID!) {
    bulkOperation(id: $id) {
      id
      status
      errorCode
      url
      partialDataUrl
      objectCount
      rootObjectCount
    }
  }`;

const PRODUCT_QUERY = `
  query ProductForSync($id: ID!, $after: String) {
    product(id: $id) {${PRODUCT_SCALAR_FIELDS}
      media(first: 10) { nodes { ${MEDIA_FIELDS} } }
      metafields(first: 50) { nodes { ${METAFIELD_FIELDS} } }
      variants(first: 250, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes {${VARIANT_FIELDS}
        }
      }
    }
  }`;

// Paged fallback: the same fields, a few products per request. Requested cost is about 145 points per product
// (30 variants ≈ 92, media ≈ 22, metafields ≈ 22), so 5 products stay under Shopify's 1000-point query limit.
// A product with more variants or metafields than one page holds is read again on its own (refreshProduct).
export const PAGED_PRODUCTS_QUERY = `
  query ProductsPageForSync($after: String) {
    products(first: 5, after: $after) {
      pageInfo { hasNextPage endCursor }
      nodes {${PRODUCT_SCALAR_FIELDS}
        variants(first: 30) {
          pageInfo { hasNextPage }
          nodes {${VARIANT_FIELDS}
          }
        }
        media(first: 10) { nodes { ${MEDIA_FIELDS} } }
        metafields(first: 20) {
          pageInfo { hasNextPage }
          nodes { ${METAFIELD_FIELDS} }
        }
      }
    }
  }`;

const INVENTORY_ITEM_QUERY = `#graphql
  query InventoryItemForSync($id: ID!) {
    inventoryItem(id: $id) {
      id
      variant {
        id
        availableForSale
        inventoryQuantity
      }
    }
  }`;

/** A bulk run that is older than this is treated as lost (no webhook arrived) and may be restarted. */
const STALE_RUN_MS = 6 * 60 * 60 * 1000;

async function syncContext(merchantId: string): Promise<SyncContext> {
  const merchant = await systemDb.merchant.findUniqueOrThrow({
    where: { id: merchantId },
    select: { currency: true, settings: { select: { excludedTags: true } } },
  });
  if (!merchant.currency) throw new Error("Shop currency is not known yet (onboarding has not finished)");
  return { currency: merchant.currency, excludedTags: merchant.settings?.excludedTags ?? [] };
}

// ------------------------------------------------------------------ Shopify errors

function errorText(err: unknown): string {
  if (!(err instanceof ShopifyApiError)) return "";
  try {
    return `${err.message} ${JSON.stringify(err.details ?? null)}`;
  } catch {
    return err.message;
  }
}

/** Shopify refused a bulk operation because it is not enabled for the app (Dev Dashboard → Access requests). */
export function isBulkAccessDenied(err: unknown): boolean {
  const text = errorText(err);
  return text.includes("ACCESS_DENIED") && text.includes("bulkOperation");
}

export function isThrottled(err: unknown): boolean {
  return errorText(err).includes("THROTTLED");
}

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** adminQuery that waits and tries again while Shopify answers THROTTLED (query cost bucket empty). */
export async function adminQueryWithRetry<T = any>(
  admin: AdminGraphql,
  query: string,
  variables?: Record<string, unknown>,
  sleep: (ms: number) => Promise<void> = wait,
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await adminQuery<T>(admin, query, variables);
    } catch (err) {
      if (!isThrottled(err) || attempt >= 8) throw err;
      await sleep(Math.min(1000 * 2 ** (attempt - 1), 20_000));
    }
  }
}

// ------------------------------------------------------------------ full sync

export async function startFullSync(merchantId: string, admin: AdminGraphql) {
  const db = forMerchant(merchantId);
  const running = await db.syncRun.findFirst({
    where: { kind: "FULL", status: { in: ["RUNNING", "PROCESSING"] } },
    orderBy: { startedAt: "desc" },
  });
  if (running && Date.now() - running.startedAt.getTime() < STALE_RUN_MS) {
    return { started: false as const, syncRunId: running.id, reason: "A full sync is already running" };
  }
  if (running) {
    await db.syncRun.update({
      where: { id: running.id },
      data: { status: "FAILED", error: "No result after 6 hours", finishedAt: new Date() },
    });
  }

  let data: any;
  try {
    data = await adminQueryWithRetry(admin, RUN_BULK, { query: BULK_PRODUCTS_QUERY });
  } catch (err) {
    if (!isBulkAccessDenied(err)) throw err;
    return startPagedSync(merchantId);
  }
  const payload = data.bulkOperationRunQuery;
  try {
    assertNoUserErrors("bulkOperationRunQuery", payload?.userErrors);
  } catch (err: any) {
    const run = await db.syncRun.create({
      data: { merchantId, kind: "FULL", status: "FAILED", error: err.message, finishedAt: new Date() },
    });
    return { started: false as const, syncRunId: run.id, reason: err.message as string };
  }
  const run = await db.syncRun.create({
    data: { merchantId, kind: "FULL", status: "RUNNING", bulkOperationId: payload.bulkOperation.id },
  });
  return { started: true as const, syncRunId: run.id };
}

/** Result of finishing a full sync (bulk or paged). */
export type FullRunResult = { handled: boolean; reason?: string; failed?: boolean; upserted?: number; deleted?: number };

/**
 * Reads a finished bulk operation and stores the products. Safe to call more than once
 * (webhook and manual check): only the caller that moves the run from RUNNING to PROCESSING works on it.
 */
export async function finishFullSync(
  merchantId: string,
  bulkOperationId: string,
  admin: AdminGraphql,
): Promise<FullRunResult> {
  const db = forMerchant(merchantId);
  const run = await db.syncRun.findFirst({ where: { bulkOperationId } });
  if (!run) return { handled: false, reason: "Not one of our bulk operations" };
  if (run.status !== "RUNNING") return { handled: false, reason: `Run is already ${run.status}` };

  const { bulkOperation: op } = await adminQuery(admin, BULK_STATUS, { id: bulkOperationId });
  if (!op) return failRun(merchantId, run.id, "Shopify no longer knows this bulk operation");
  if (op.status === "CREATED" || op.status === "RUNNING" || op.status === "CANCELING") {
    return { handled: false, reason: `Bulk operation is ${op.status}` };
  }
  if (op.status !== "COMPLETED") {
    return failRun(merchantId, run.id, `Bulk operation ${op.status}${op.errorCode ? ` (${op.errorCode})` : ""}`);
  }

  const claimed = await db.syncRun.updateMany({
    where: { id: run.id, status: "RUNNING" },
    data: { status: "PROCESSING", objectCount: op.objectCount != null ? Number(op.objectCount) : null },
  });
  if (claimed.count !== 1) return { handled: false, reason: "Another worker is processing this run" };

  try {
    const ctx = await syncContext(merchantId);
    const lines = op.url ? await downloadJsonl(op.url) : [];
    const grouped = groupBulkLines(lines);
    let upserted = 0;
    for (const { product, variants, media, metafields } of grouped.values()) {
      if (!product) continue;
      const variantRows = variants.map((v) => toVariantRow(v, ctx.currency));
      await saveProduct(db, merchantId, toProductRow(product, variantRows, ctx, { media, metafields }), variantRows);
      upserted++;
    }
    return await completeFullRun(merchantId, run, upserted);
  } catch (err: any) {
    await failRun(merchantId, run.id, err?.message ?? String(err));
    throw err;
  }
}

/** End of a full sync (bulk or paged): products Shopify no longer listed are marked deleted. */
async function completeFullRun(
  merchantId: string,
  run: { id: string; startedAt: Date },
  upserted: number,
): Promise<FullRunResult> {
  const db = forMerchant(merchantId);
  // Products that were not in the sync and were not touched by a webhook since the run started are gone.
  const deleted = await db.product.updateMany({
    where: { deletedAt: null, syncedAt: { lt: run.startedAt } },
    data: { deletedAt: new Date(), available: false },
  });
  await db.syncRun.update({
    where: { id: run.id },
    data: { status: "SUCCEEDED", productsUpserted: upserted, productsDeleted: deleted.count, finishedAt: new Date() },
  });
  return { handled: true, upserted, deleted: deleted.count };
}

// ------------------------------------------------------------------ paged full sync (no bulk access)

async function startPagedSync(merchantId: string) {
  log.warn(
    "Shopify refused the bulk product query: enable Bulk queries for the app (Dev Dashboard → Settings → Access requests). Using the paged sync.",
    { merchantId },
  );
  const run = await forMerchant(merchantId).syncRun.create({ data: { merchantId, kind: "FULL", status: "RUNNING" } });
  await enqueue("paged-sync", { merchantId, syncRunId: run.id }, { jobId: `paged-sync-${run.id}` });
  return { started: true as const, syncRunId: run.id, mode: "paged" as const };
}

export type PagedProduct = {
  product: AdminProduct;
  variants: AdminVariant[];
  media: AdminMediaImage[];
  metafields: AdminMetafield[];
  /** false: the product has more variants or metafields than one page holds. */
  complete: boolean;
};

/** Every product of the shop, a page at a time (Admin GraphQL). */
export async function* pagedProducts(
  admin: AdminGraphql,
  sleep?: (ms: number) => Promise<void>,
): AsyncGenerator<PagedProduct> {
  let after: string | null = null;
  do {
    const data: any = await adminQueryWithRetry(admin, PAGED_PRODUCTS_QUERY, { after }, sleep);
    const page = data?.products;
    if (!page) throw new Error("Shopify returned no products page");
    for (const node of page.nodes ?? []) {
      const { variants, media, metafields, ...product } = node;
      yield {
        product,
        variants: variants?.nodes ?? [],
        media: (media?.nodes ?? []).filter((m: any) => m?.id),
        metafields: metafields?.nodes ?? [],
        complete: !variants?.pageInfo?.hasNextPage && !metafields?.pageInfo?.hasNextPage,
      };
    }
    after = page.pageInfo?.hasNextPage ? page.pageInfo.endCursor : null;
  } while (after);
}

/** Job "paged-sync": reads all products page by page. Only the caller that moves the run to PROCESSING works on it. */
export async function runPagedSync(merchantId: string, syncRunId: string, admin: AdminGraphql): Promise<FullRunResult> {
  const db = forMerchant(merchantId);
  const claimed = await db.syncRun.updateMany({
    where: { id: syncRunId, status: "RUNNING", bulkOperationId: null },
    data: { status: "PROCESSING" },
  });
  if (claimed.count !== 1) return { handled: false, reason: "Run is not waiting" };
  const run = await db.syncRun.findFirstOrThrow({ where: { id: syncRunId }, select: { id: true, startedAt: true } });

  try {
    const ctx = await syncContext(merchantId);
    let upserted = 0;
    for await (const p of pagedProducts(admin)) {
      if (p.complete) {
        const variantRows = p.variants.map((v) => toVariantRow(v, ctx.currency));
        await saveProduct(
          db,
          merchantId,
          toProductRow(p.product, variantRows, ctx, { media: p.media, metafields: p.metafields }),
          variantRows,
        );
      } else {
        await refreshProduct(merchantId, p.product.id, admin);
      }
      upserted++;
      if (upserted % 25 === 0) await db.syncRun.update({ where: { id: run.id }, data: { objectCount: upserted } });
    }
    return await completeFullRun(merchantId, run, upserted);
  } catch (err: any) {
    await failRun(merchantId, run.id, err?.message ?? String(err));
    throw err;
  }
}

/** For the dashboard: checks the newest running full sync at Shopify and finishes it if the file is ready. */
export async function checkRunningSync(merchantId: string, admin: AdminGraphql): Promise<FullRunResult> {
  const run = await forMerchant(merchantId).syncRun.findFirst({
    where: { kind: "FULL", status: "RUNNING", bulkOperationId: { not: null } },
    orderBy: { startedAt: "desc" },
  });
  if (!run?.bulkOperationId) {
    const paged = await forMerchant(merchantId).syncRun.findFirst({
      where: { kind: "FULL", status: { in: ["RUNNING", "PROCESSING"] }, bulkOperationId: null },
      orderBy: { startedAt: "desc" },
    });
    if (paged) return { handled: false, reason: `Sync is running: ${paged.objectCount ?? 0} products saved so far` };
    return { handled: false, reason: "No running sync" };
  }
  return finishFullSync(merchantId, run.bulkOperationId, admin);
}

async function failRun(merchantId: string, runId: string, error: string): Promise<FullRunResult> {
  await forMerchant(merchantId).syncRun.update({
    where: { id: runId },
    data: { status: "FAILED", error: error.slice(0, 1000), finishedAt: new Date() },
  });
  return { handled: true, failed: true, reason: error };
}

/** Streams the JSONL result file (the URL is a signed Google Cloud Storage link, valid for 7 days). */
export async function downloadJsonl(url: string): Promise<any[]> {
  if (!/^https:\/\//.test(url)) throw new Error("Bulk result URL must be https");
  const res = await fetch(url);
  if (!res.ok || !res.body) throw new Error(`Bulk result download failed: HTTP ${res.status}`);
  const out: any[] = [];
  const rl = createInterface({ input: Readable.fromWeb(res.body as any), crlfDelay: Infinity });
  for await (const line of rl) {
    if (line.trim()) out.push(JSON.parse(line));
  }
  return out;
}

// ------------------------------------------------------------------ single product (webhooks)

export async function refreshProduct(merchantId: string, productGid: string, admin: AdminGraphql) {
  const db = forMerchant(merchantId);
  let product: AdminProduct | null = null;
  const variants: AdminVariant[] = [];
  let media: AdminMediaImage[] = [];
  let metafields: AdminMetafield[] = [];
  let after: string | null = null;
  do {
    const data: any = await adminQueryWithRetry(admin, PRODUCT_QUERY, { id: productGid, after });
    if (!data.product) break;
    const { variants: page, media: mediaPage, metafields: metaPage, ...fields } = data.product;
    product = fields;
    if (!after) {
      media = (mediaPage?.nodes ?? []).filter((m: any) => m?.id);
      metafields = metaPage?.nodes ?? [];
    }
    variants.push(...page.nodes);
    after = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
  } while (after);

  if (!product) {
    const count = await markProductDeleted(db, gidToId(productGid));
    return { action: "deleted" as const, count };
  }
  const ctx = await syncContext(merchantId);
  const variantRows = variants.map((v) => toVariantRow(v, ctx.currency));
  await saveProduct(db, merchantId, toProductRow(product, variantRows, ctx, { media, metafields }), variantRows);
  return { action: "saved" as const, variants: variantRows.length };
}

export async function deleteProduct(merchantId: string, shopifyProductId: bigint) {
  const count = await markProductDeleted(forMerchant(merchantId), shopifyProductId);
  return { action: "deleted" as const, count };
}

// ------------------------------------------------------------------ inventory (webhooks)

export async function refreshInventory(
  merchantId: string,
  change: { inventoryItemId: bigint; locationId: bigint | null; available: number | null },
  admin: AdminGraphql,
) {
  const db = forMerchant(merchantId);
  const variant = await db.productVariant.findFirst({
    where: { inventoryItemId: change.inventoryItemId },
    select: { id: true, productId: true },
  });
  if (!variant) return { action: "skipped" as const, reason: "Variant not synced yet" };

  const data = await adminQuery(admin, INVENTORY_ITEM_QUERY, { id: toGid("InventoryItem", change.inventoryItemId) });
  const live = data.inventoryItem?.variant;
  if (!live) return { action: "skipped" as const, reason: "Inventory item has no variant" };

  await db.productVariant.update({
    where: { id: variant.id },
    data: { availableForSale: live.availableForSale, inventoryQuantity: live.inventoryQuantity, syncedAt: new Date() },
  });
  if (change.available != null) {
    await db.inventorySnapshot.create({
      data: { merchantId, variantId: variant.id, locationId: change.locationId, available: change.available, source: "WEBHOOK" },
    });
  }
  await refreshProductAvailability(db, variant.productId);
  return { action: "updated" as const };
}
