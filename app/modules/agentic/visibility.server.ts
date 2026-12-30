import type { Prisma } from "@prisma/client";
import { forMerchant, systemDb } from "../../db.server";
import type { ReadinessReport } from "../connectors/readiness.server";
import { log } from "../observability/log.server";
import { adminQuery, type AdminGraphql } from "../shopify/admin.server";
import { checkProduct, ISSUES, restrictedGroupOf, type IssueId } from "./catalog-rules";
import { checkStore, type StoreFacts } from "./store-rules";

// AI visibility page data: Shopify Catalog checks of every product (stored by the sync), store requirements, and
// the countries the store ships to (for each AI channel's countries).

/** Products the merchant sells: active or unlisted. Drafts and archived products are not counted. */
const FOR_SALE = { deletedAt: null, status: { in: ["ACTIVE", "UNLISTED"] } } satisfies Prisma.ProductWhereInput;

/** Score from which a listing counts as complete. */
export const GOOD_SCORE = 80;

// ---------------------------------------------------------------- checks of stored products

const BATCH = 200;

/**
 * Runs the Shopify Catalog checks again on the stored rows: products synced before the checks existed, or after a
 * rule change. The sync itself checks every product it saves (catalog/normalize.ts).
 */
export async function recheckStoredProducts(merchantId: string, opts: { onlyUnchecked?: boolean } = {}) {
  const db = forMerchant(merchantId);
  let last = "";
  let checked = 0;
  for (;;) {
    const rows = await db.product.findMany({
      where: { deletedAt: null, id: { gt: last }, ...(opts.onlyUnchecked ? { aiCheckedAt: null } : {}) },
      orderBy: { id: "asc" },
      take: BATCH,
      select: {
        id: true,
        title: true,
        descriptionText: true,
        productType: true,
        vendor: true,
        tags: true,
        status: true,
        publishedOnline: true,
        images: true,
        featuredImageUrl: true,
        category: true,
        minPrice: true,
        options: true,
        hiddenFromSearch: true,
        reviewCount: true,
        variants: { select: { barcode: true } },
      },
    });
    if (!rows.length) break;
    const now = new Date();
    for (const p of rows) {
      const images = Array.isArray(p.images) ? p.images.length : 0;
      const r = checkProduct({
        title: p.title,
        descriptionText: p.descriptionText,
        productType: p.productType,
        vendor: p.vendor,
        tags: p.tags,
        status: p.status,
        publishedOnline: p.publishedOnline,
        imageCount: images || (p.featuredImageUrl ? 1 : 0),
        category: p.category,
        minPrice: p.minPrice != null ? Number(p.minPrice) : null,
        options: Array.isArray(p.options) ? (p.options as { name: string; values: string[] }[]) : [],
        hiddenFromSearch: p.hiddenFromSearch,
        reviewCount: p.reviewCount,
        variants: p.variants,
      });
      await db.product.update({ where: { id: p.id }, data: { aiEligible: r.eligible, aiScore: r.score, aiIssues: r.issues, aiCheckedAt: now } });
    }
    checked += rows.length;
    last = rows[rows.length - 1].id;
  }
  return { checked };
}

// ---------------------------------------------------------------- shop facts

const SHOP_INFO_QUERY = `#graphql
  query ShopInfoForAgentic {
    shop {
      shipsToCountries
      plan { publicDisplayName partnerDevelopment }
    }
  }`;

/** Plan and the countries the store ships to (AI channels need sales to certain countries). */
export async function refreshShopInfo(merchantId: string, admin: AdminGraphql) {
  try {
    const data = await adminQuery<{ shop: { shipsToCountries: string[]; plan: { publicDisplayName: string | null; partnerDevelopment: boolean } | null } }>(
      admin,
      SHOP_INFO_QUERY,
      {},
    );
    const plan = data.shop.plan;
    await systemDb.merchant.update({
      where: { id: merchantId },
      data: { ...(plan ? { shopifyPlan: plan.publicDisplayName ?? null, isDevStore: Boolean(plan.partnerDevelopment) } : {}) },
    });
    await forMerchant(merchantId).merchantSetting.update({
      where: { merchantId },
      data: { shipsToCountries: data.shop.shipsToCountries ?? [], shopInfoCheckedAt: new Date() },
    });
    return { ok: true as const };
  } catch (err) {
    log.warn("shop info for AI visibility failed", { merchantId, error: String(err) });
    return { ok: false as const, error: String(err) };
  }
}

type SettingsForFacts = {
  readiness: unknown;
  policies: unknown;
  policiesSyncedAt: Date | null;
  shipsToCountries: string[];
  shopInfoCheckedAt: Date | null;
} | null;

export function storeFactsOf(merchant: { shopDomain: string; isDevStore: boolean; shopifyPlan: string | null }, settings: SettingsForFacts): StoreFacts {
  const r = (settings?.readiness ?? null) as ReadinessReport | null;
  const passwordProtected = r ? (r.structuredData?.passwordProtected ? true : r.structuredData?.checked ? false : null) : null;
  const policies = Array.isArray(settings?.policies) ? (settings!.policies as { type?: string; source?: string; summary?: string; url?: string | null }[]) : [];
  const policyTypes = settings?.policiesSyncedAt
    ? policies.filter((p) => p.source === "shopify" && p.type && (p.summary?.trim() || p.url)).map((p) => String(p.type))
    : null;
  return {
    shopDomain: merchant.shopDomain,
    isDevStore: merchant.isDevStore,
    plan: merchant.shopifyPlan,
    passwordProtected,
    policyTypes,
    shipsTo: settings?.shopInfoCheckedAt ? settings.shipsToCountries : null,
  };
}

/**
 * AI search, the route with nothing to connect: buyers ask ChatGPT, Perplexity, Claude, Copilot or Google, which read
 * the store's own product pages. From the readiness check (connectors/readiness.server.ts): robots.txt per AI search
 * crawler, and schema.org Product data on a product page. null: not checked yet.
 */
export type AiSearchView = {
  checkedAt: string;
  passwordProtected: boolean;
  crawlers: { agent: string; purpose: string; allowed: boolean | null }[];
  blocked: string[];
  productData: { url: string | null; product: boolean; offers: boolean; gtin: boolean } | null;
};

export function aiSearchOf(settings: { readiness: unknown } | null): AiSearchView | null {
  const r = (settings?.readiness ?? null) as ReadinessReport | null;
  if (!r?.checkedAt || !Array.isArray(r.crawlers)) return null;
  const sd = r.structuredData;
  return {
    checkedAt: r.checkedAt,
    passwordProtected: Boolean(sd?.passwordProtected),
    crawlers: r.crawlers.map((c) => ({ agent: c.agent, purpose: c.purpose, allowed: c.allowed })),
    blocked: r.crawlers.filter((c) => c.allowed === false).map((c) => c.agent),
    productData: sd?.checked ? { url: sd.url, product: sd.product, offers: sd.offers, gtin: sd.gtin } : null,
  };
}

export function storeChecksOf(merchant: Parameters<typeof storeFactsOf>[0], settings: SettingsForFacts) {
  return checkStore(storeFactsOf(merchant, settings));
}

// ---------------------------------------------------------------- catalogue summary and product list

export type IssueCount = { id: IssueId; title: string; fix: string; kind: "blocker" | "improve"; count: number };

export type CatalogSummary = {
  forSale: number;
  eligible: number;
  blocked: number;
  complete: number;
  unchecked: number;
  notForSale: number;
  averageScore: number | null;
  issues: IssueCount[];
};

export async function catalogSummary(merchantId: string): Promise<CatalogSummary> {
  const db = forMerchant(merchantId);
  const [forSale, eligible, complete, unchecked, notForSale, avg, issueRows] = await Promise.all([
    db.product.count({ where: FOR_SALE }),
    db.product.count({ where: { ...FOR_SALE, aiEligible: true } }),
    db.product.count({ where: { ...FOR_SALE, aiEligible: true, aiScore: { gte: GOOD_SCORE } } }),
    db.product.count({ where: { deletedAt: null, aiCheckedAt: null } }),
    db.product.count({ where: { deletedAt: null, status: { in: ["DRAFT", "ARCHIVED"] } } }),
    db.product.aggregate({ where: { ...FOR_SALE, aiScore: { not: null } }, _avg: { aiScore: true } }),
    systemDb.$queryRaw<{ issue: string; n: bigint }[]>`
      SELECT issue, count(*)::bigint AS n
      FROM "products", unnest("aiIssues") AS issue
      WHERE "merchantId" = ${merchantId} AND "deletedAt" IS NULL AND "status" IN ('ACTIVE', 'UNLISTED')
      GROUP BY issue`,
  ]);
  const issues = issueRows
    .filter((r) => r.issue in ISSUES)
    .map((r) => {
      const info = ISSUES[r.issue as IssueId];
      return { id: r.issue as IssueId, title: info.title, fix: info.fix, kind: info.kind, count: Number(r.n) };
    })
    .sort((a, b) => (a.kind === b.kind ? b.count - a.count : a.kind === "blocker" ? -1 : 1));
  return {
    forSale,
    eligible,
    blocked: forSale - eligible,
    complete,
    unchecked,
    notForSale,
    averageScore: avg._avg.aiScore != null ? Math.round(avg._avg.aiScore) : null,
    issues,
  };
}

export type ProductFilter = "all" | "blocked" | "improve" | "ready";
export const PRODUCT_FILTERS: ProductFilter[] = ["all", "blocked", "improve", "ready"];
export const PAGE_SIZE = 25;

export type ProductListRow = {
  id: string;
  shopifyProductId: string;
  title: string;
  imageUrl: string | null;
  eligible: boolean | null;
  score: number | null;
  restricted: string | null;
  issues: { id: IssueId; title: string; kind: "blocker" | "improve" }[];
};

export async function productList(merchantId: string, filter: ProductFilter, page: number): Promise<{ rows: ProductListRow[]; total: number; page: number; pages: number }> {
  const db = forMerchant(merchantId);
  const where: Prisma.ProductWhereInput =
    filter === "blocked"
      ? { ...FOR_SALE, aiEligible: false }
      : filter === "improve"
        ? { ...FOR_SALE, aiEligible: true, aiScore: { lt: GOOD_SCORE } }
        : filter === "ready"
          ? { ...FOR_SALE, aiEligible: true, aiScore: { gte: GOOD_SCORE } }
          : FOR_SALE;
  const total = await db.product.count({ where });
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const p = Math.min(Math.max(1, page), pages);
  const rows = await db.product.findMany({
    where,
    orderBy: [{ aiEligible: { sort: "asc", nulls: "first" } }, { aiScore: { sort: "asc", nulls: "first" } }, { title: "asc" }],
    skip: (p - 1) * PAGE_SIZE,
    take: PAGE_SIZE,
    select: { id: true, shopifyProductId: true, title: true, featuredImageUrl: true, category: true, productType: true, aiEligible: true, aiScore: true, aiIssues: true },
  });
  return {
    total,
    page: p,
    pages,
    rows: rows.map((r) => ({
      id: r.id,
      shopifyProductId: r.shopifyProductId.toString(),
      title: r.title,
      imageUrl: r.featuredImageUrl,
      eligible: r.aiEligible,
      score: r.aiScore,
      restricted: r.aiIssues.includes("restricted") ? restrictedGroupOf({ category: r.category, productType: r.productType, title: r.title }) : null,
      issues: r.aiIssues
        .filter((i): i is IssueId => i in ISSUES)
        .map((i) => ({ id: i, title: ISSUES[i].title, kind: ISSUES[i].kind }))
        .sort((a, b) => (a.kind === b.kind ? 0 : a.kind === "blocker" ? -1 : 1)),
    })),
  };
}
