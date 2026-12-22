import { systemDb } from "../../db.server";
import { ShopifyApiError } from "./admin.server";
import { loadStorefrontToken } from "./session-storage.server";

// Storefront API (carts → checkoutUrl). Token: created at install (onboarding) and stored encrypted.
// Same API version as the Admin client (shopify.server.ts).

export const STOREFRONT_API_VERSION = "2026-10";

export interface StorefrontClient {
  query<T = any>(query: string, variables?: Record<string, unknown>): Promise<T>;
}

export class StorefrontUnavailable extends Error {}

const TIMEOUT_MS = 15000;

export function storefrontClient(shop: string, token: string): StorefrontClient {
  return {
    async query<T>(query: string, variables?: Record<string, unknown>) {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
      let res: Response;
      try {
        res = await fetch(`https://${shop}/api/${STOREFRONT_API_VERSION}/graphql.json`, {
          method: "POST",
          signal: ctrl.signal,
          headers: {
            "Content-Type": "application/json",
            "X-Shopify-Storefront-Access-Token": token,
          },
          body: JSON.stringify({ query, variables }),
        });
      } catch (err: any) {
        throw new ShopifyApiError(`Storefront API request failed: ${err?.name === "AbortError" ? "timeout" : err?.message}`);
      } finally {
        clearTimeout(timer);
      }
      if (!res.ok) throw new ShopifyApiError(`Storefront API HTTP ${res.status}`);
      const body: any = await res.json();
      if (body?.errors?.length) {
        throw new ShopifyApiError(`Storefront API errors: ${JSON.stringify(body.errors).slice(0, 500)}`, body.errors);
      }
      return body.data as T;
    },
  };
}

/** Storefront client for a merchant, or StorefrontUnavailable when the token is missing. */
export async function storefrontFor(merchantId: string): Promise<StorefrontClient> {
  const m = await systemDb.merchant.findUnique({ where: { id: merchantId }, select: { shopDomain: true } });
  if (!m) throw new StorefrontUnavailable("Unknown merchant");
  const token = await loadStorefrontToken(systemDb, m.shopDomain);
  if (!token) throw new StorefrontUnavailable("The store has no Storefront API token (reinstall the app)");
  return storefrontClient(m.shopDomain, token);
}
