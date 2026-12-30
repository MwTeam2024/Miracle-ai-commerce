import type { ActionFunctionArgs } from "react-router";
import { webLogout } from "../modules/customers/customer-login.server";
import { jsonResponse } from "../modules/gateway/auth.server";
import { apiError } from "../modules/marketplace/api.server";
import { storeBySlug } from "../modules/marketplace/stores.server";
import { fromOurSite, sitePreflight, withSiteCors } from "../modules/oauth/origins.server";

// POST /api/commerce/customer/logout[?store=<slug>] — ends this browser's session at one store, or at every store.
// Our own site only (Origin check; CORS with the cookie when the API is on its own subdomain).

export const action = async ({ request }: ActionFunctionArgs) => {
  if (request.method === "OPTIONS") return sitePreflight(request);
  if (request.method !== "POST") return jsonResponse({ error: { code: "METHOD", message: "Use POST" } }, 405);
  if (!fromOurSite(request)) return jsonResponse({ error: { code: "FORBIDDEN", message: "Only from our own pages" } }, 403);
  try {
    const slug = new URL(request.url).searchParams.get("store");
    const merchantId = slug ? (await storeBySlug(slug)).id : null;
    return withSiteCors(request, jsonResponse({ logged_out: await webLogout(request, merchantId) }));
  } catch (err) {
    return withSiteCors(request, apiError(err));
  }
};
