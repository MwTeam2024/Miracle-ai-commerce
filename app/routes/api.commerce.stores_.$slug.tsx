import type { LoaderFunctionArgs } from "react-router";
import { apiError, publicJson, publicLimit } from "../modules/marketplace/api.server";
import { storeBySlug, storeSummary } from "../modules/marketplace/stores.server";

// GET /api/commerce/stores/<slug> — one store (public; also unlisted stores, by their slug).

export const loader = async ({ request, params }: LoaderFunctionArgs) => {
  const limited = await publicLimit(request, "api-store");
  if (limited) return limited;
  try {
    return publicJson({ store: storeSummary(await storeBySlug(params.slug)) });
  } catch (err) {
    return apiError(err);
  }
};
