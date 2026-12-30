import type { LoaderFunctionArgs } from "react-router";
import { apiError, publicJson, publicLimit } from "../modules/marketplace/api.server";
import { storeBySlug } from "../modules/marketplace/stores.server";
import { clientIp } from "../modules/security/rate-limit.server";
import { executeTool } from "../modules/tools/registry.server";

// GET /api/commerce/stores/<slug>/products/<product_id> — product details with every option (public).
// Same tool as get_product_details, fixed to this store (a product of another store is "not found").

export const loader = async ({ request, params }: LoaderFunctionArgs) => {
  const limited = await publicLimit(request, "api-product");
  if (limited) return limited;
  try {
    const m = await storeBySlug(params.slug);
    const r = await executeTool("get_product_details", { product_id: String(params.id ?? "") }, {
      surface: "own_mcp",
      channel: "API",
      merchantId: m.id,
      ip: clientIp(request),
      actor: "commerce-api",
    });
    if (!r.ok) return publicJson({ error: { code: r.error.code, message: r.error.message } }, r.error.code === "NOT_FOUND" ? 404 : 400);
    return publicJson(r.data);
  } catch (err) {
    return apiError(err);
  }
};
