import type { LoaderFunctionArgs } from "react-router";
import { publicJson, publicLimit } from "../modules/marketplace/api.server";
import { listStores } from "../modules/marketplace/stores.server";

// GET /api/commerce/stores?q=&limit=&offset= — listed stores (public).

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const limited = await publicLimit(request, "api-stores");
  if (limited) return limited;
  const p = new URL(request.url).searchParams;
  const r = await listStores({
    query: p.get("q"),
    limit: Number.parseInt(p.get("limit") ?? "24", 10) || 24,
    offset: Math.min(Number.parseInt(p.get("offset") ?? "0", 10) || 0, 5000),
  });
  return publicJson({ stores: r.stores, has_more: r.hasMore });
};
