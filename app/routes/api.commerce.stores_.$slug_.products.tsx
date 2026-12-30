import type { LoaderFunctionArgs } from "react-router";
import { apiError, publicJson, publicLimit } from "../modules/marketplace/api.server";
import { storeBySlug, storeProducts } from "../modules/marketplace/stores.server";

// GET /api/commerce/stores/<slug>/products?q=&page=&limit= — the store's products in stock (public).
// Product text is the merchant's data.

export const loader = async ({ request, params }: LoaderFunctionArgs) => {
  const limited = await publicLimit(request, "api-products");
  if (limited) return limited;
  try {
    const m = await storeBySlug(params.slug);
    const p = new URL(request.url).searchParams;
    const r = await storeProducts(m.id, {
      query: p.get("q"),
      page: Number.parseInt(p.get("page") ?? "1", 10) || 1,
      limit: Number.parseInt(p.get("limit") ?? "12", 10) || 12,
    });
    return publicJson({ products: r.products, page: r.page, has_more: r.hasMore });
  } catch (err) {
    return apiError(err);
  }
};
