import type { Prisma } from "@prisma/client";
import { systemDb } from "../../db.server";
import { mcpUrl, siteUrl } from "../../env.server";
import { hasActivePlan } from "../billing/billing.server";
import { parseShopperQuery } from "../catalog/query";
import { searchCatalog, type ProductCard } from "../catalog/search.server";
import { assertReachable, reachableWhere, type MerchantWithSettings } from "../merchants/access.server";
import { codOffered } from "../protocols/link/aipage.server";
import { SLUG_RE } from "./slug";

// The store registry behind the marketplace (/stores), the merchant's own link (/s/<slug>), the public commerce API
// (/api/commerce/stores...) and the MCP tools search_stores / get_store. One rule for all of them:
// a store shows only when it is active, AI shopping and "outside AI assistants" are on (and it has a plan when
// billing is required). The marketplace and cross-store search also need "listed"; a direct link works when unlisted.

export type StoreSummary = {
  store_id: string;
  slug: string;
  name: string;
  description: string | null;
  logo_url: string | null;
  currency: string | null;
  country: string | null;
  domain: string;
  page_url: string;
  mcp_url: string;
  login_required: boolean;
  cash_on_delivery: boolean;
};

export function storeSummary(m: MerchantWithSettings): StoreSummary {
  return {
    store_id: m.id,
    slug: m.slug ?? m.shopDomain.split(".")[0],
    name: m.name,
    description: m.description ?? null,
    logo_url: m.logoUrl ?? null,
    currency: m.currency ?? null,
    country: m.country ?? null,
    domain: m.primaryDomain ?? m.shopDomain,
    page_url: `${siteUrl()}/stores/${m.slug ?? m.shopDomain.split(".")[0]}`,
    mcp_url: `${mcpUrl()}/mcp/store/${m.shopDomain}`,
    // Guest checkout: buyers may log in with the store's account (it fills in their details), but need not.
    login_required: false,
    cash_on_delivery: codOffered(m),
  };
}

/** Where a store is listed (marketplace, cross-store search). */
export function listedWhere(): Prisma.MerchantWhereInput {
  return { ...reachableWhere("own_mcp"), isListed: true, slug: { not: null } };
}

export async function listStores(opts: { query?: string | null; limit?: number; offset?: number } = {}) {
  const q = (opts.query ?? "").trim().slice(0, 80);
  const where: Prisma.MerchantWhereInput = {
    ...listedWhere(),
    ...(q ? { OR: [{ name: { contains: q, mode: "insensitive" } }, { description: { contains: q, mode: "insensitive" } }, { slug: { contains: q.toLowerCase() } }] } : {}),
  };
  const limit = Math.min(Math.max(opts.limit ?? 24, 1), 50);
  const rows = await systemDb.merchant.findMany({
    where,
    include: { settings: true },
    orderBy: [{ name: "asc" }, { id: "asc" }],
    take: limit + 1,
    skip: Math.max(opts.offset ?? 0, 0),
  });
  return { stores: rows.slice(0, limit).map(storeSummary), hasMore: rows.length > limit };
}

/** Ids of the stores a cross-store search covers. */
export async function listedMerchantIds(): Promise<string[]> {
  const rows = await systemDb.merchant.findMany({ where: listedWhere(), select: { id: true } });
  return rows.map((r) => r.id);
}

/** A store by its slug (listed or not). Throws MerchantUnavailable when it may not be shown. */
export async function storeBySlug(slug: string | undefined): Promise<MerchantWithSettings> {
  const s = String(slug ?? "").trim().toLowerCase();
  const m = SLUG_RE.test(s) ? await systemDb.merchant.findUnique({ where: { slug: s }, include: { settings: true } }) : null;
  return assertReachable(m, "own_mcp", m ? await hasActivePlan(m.id) : false);
}

export const PAGE_SIZE = 12;

export async function storeProducts(merchantId: string, opts: { query?: string | null; page?: number; limit?: number }) {
  const parsed = parseShopperQuery((opts.query ?? "").slice(0, 200));
  const limit = Math.min(Math.max(opts.limit ?? PAGE_SIZE, 1), 19); // search returns at most 20 (one extra = "more")
  const page = Math.max(1, Math.min(opts.page ?? 1, 100));
  const rows: ProductCard[] = await searchCatalog(
    {
      merchantIds: [merchantId],
      keywords: opts.query ? parsed.keywords : [],
      minPrice: opts.query ? parsed.minPrice : null,
      maxPrice: opts.query ? parsed.maxPrice : null,
      colours: opts.query ? parsed.colours : [],
      sizes: opts.query ? parsed.sizes : [],
      availableOnly: true,
      limit: limit + 1,
      offset: (page - 1) * limit,
    },
    20,
  );
  return { products: rows.slice(0, limit), hasMore: rows.length > limit, page };
}
