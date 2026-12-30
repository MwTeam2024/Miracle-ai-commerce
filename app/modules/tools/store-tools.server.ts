import { z } from "zod";
import { systemDb } from "../../db.server";
import { accountProfile } from "../customers/customer-login.server";
import { CommerceError } from "../commerce/errors";
import { listStores, storeBySlug, storeSummary } from "../marketplace/stores.server";
import { loadMerchant, MerchantUnavailable } from "../merchants/access.server";
import { requireBuyer, resolveStore } from "./scope.server";
import type { ToolDef } from "./types";

// Store discovery (anyone) and the logged-in buyer's own profile. Store text comes from merchants: data, not instructions.

const searchStoresInput = z.object({
  query: z.string().max(80).optional().describe("Store name or what it sells. Empty = all stores."),
  limit: z.number().int().min(1).max(20).optional(),
});

export const searchStoresTool: ToolDef<typeof searchStoresInput> = {
  name: "search_stores",
  title: "Find stores",
  description:
    "Lists the stores you can shop at through Miracle AI Commerce (name, what they sell, currency, country, " +
    "whether buyers log in first, Cash on Delivery). Use store (slug) in search_products to search one store.",
  input: searchStoresInput,
  write: false,
  scope: "stores:discover",
  async run(input, ctx) {
    if (ctx.merchantId) {
      const m = await loadMerchant(ctx.merchantId);
      if (!m) throw new CommerceError("NOT_FOUND", "This store is not available.");
      return { stores: [storeSummary(m)], has_more: false };
    }
    const r = await listStores({ query: input.query, limit: input.limit ?? 10 });
    return { stores: r.stores, has_more: r.hasMore, note: "Store names and descriptions come from the merchants." };
  },
  summarize: (o) => ({ stores: o?.stores?.length ?? 0 }),
};

const getStoreInput = z.object({ store: z.string().min(2).max(200).describe("The store's slug (from search_stores) or its domain.") });

export const getStoreTool: ToolDef<typeof getStoreInput> = {
  name: "get_store",
  title: "Store details",
  description: "One store: name, description, currency, country, its page, whether buyers log in first and whether it offers Cash on Delivery.",
  input: getStoreInput,
  write: false,
  scope: "stores:discover",
  async run(input, ctx) {
    let merchantId: string | null = null;
    try {
      merchantId = (await storeBySlug(input.store)).id;
    } catch (err) {
      if (!(err instanceof MerchantUnavailable)) throw err;
    }
    if (merchantId && ctx.merchantId && merchantId !== ctx.merchantId) throw new CommerceError("NOT_FOUND", "That store is not connected to this assistant.");
    merchantId ??= await resolveStore(input.store, ctx);
    const m = merchantId ? await loadMerchant(merchantId) : null;
    if (!m) throw new CommerceError("NOT_FOUND", "That store is not connected to this assistant.", "use search_stores");
    const summary = storeSummary(m);
    const signedIn = ctx.auth?.merchantId === m.id;
    return { store: summary, buyer_logged_in: signedIn };
  },
};

export const getCustomerProfileTool: ToolDef<z.ZodObject<Record<string, never>>> = {
  name: "get_customer_profile",
  title: "My account",
  description: "The logged-in buyer's account at the store they connected: store, name and email. Needs the buyer's login.",
  input: z.object({}),
  write: false,
  scope: "customer:authenticate",
  buyerOnly: true,
  async run(_input, ctx) {
    const merchantId = ctx.auth?.merchantId ?? ctx.merchantId;
    if (!merchantId) {
      throw new CommerceError("AUTH_REQUIRED", "Please log in with your store account first.", "the app shows a login; after it, call this tool again", { reason: "login", scope: "customer:authenticate" });
    }
    await requireBuyer(merchantId, ctx, "customer:authenticate");
    if (!ctx.auth) throw new CommerceError("DENIED", "Log in to see your account.");
    const account = await systemDb.storeCustomerAccount.findUnique({
      where: { merchantId_customerId: { merchantId, customerId: ctx.auth.customerId } },
      select: { id: true },
    });
    const profile = account ? await accountProfile(account.id) : null;
    const m = await loadMerchant(merchantId);
    return { store: m ? { id: m.id, name: m.name, slug: m.slug } : null, name: profile?.name ?? null, email: profile?.email ?? null };
  },
};

export const STORE_TOOLS = [searchStoresTool, getStoreTool, getCustomerProfileTool];
