import type { ActionFunctionArgs } from "react-router";
import { safeReturnPath } from "../modules/customers/customer-auth";
import { anyWebCustomerId, CustomerLoginUnavailable, ensureBrowserKey, startCustomerLogin } from "../modules/customers/customer-login.server";
import { jsonResponse } from "../modules/gateway/auth.server";
import { apiError, publicLimit } from "../modules/marketplace/api.server";
import { storeBySlug } from "../modules/marketplace/stores.server";
import { fromOurSite, sitePreflight, withSiteCors } from "../modules/oauth/origins.server";

// POST /api/commerce/stores/<slug>/auth/start {return?: "/path"} — starts the buyer's login at this store
// (our own site only: Origin check; CORS with the cookie when the API is on its own subdomain). Answers { url } of the store's Shopify login; the callback brings the buyer
// back to "return" with a session for this store.

export const action = async ({ request, params }: ActionFunctionArgs) => {
  if (request.method === "OPTIONS") return sitePreflight(request);
  if (request.method !== "POST") return jsonResponse({ error: { code: "METHOD", message: "Use POST" } }, 405);
  if (!fromOurSite(request)) return jsonResponse({ error: { code: "FORBIDDEN", message: "Only from our own pages" } }, 403);
  return withSiteCors(request, await start(request, params.slug));
};

async function start(request: Request, slug: string | undefined): Promise<Response> {
  const limited = await publicLimit(request, "api-auth-start", 20);
  if (limited) return limited;
  try {
    const m = await storeBySlug(slug);
    let body: any = {};
    try {
      body = await request.json();
    } catch {
      body = {};
    }
    const browser = ensureBrowserKey(request);
    const url = await startCustomerLogin(m.id, browser.key, {
      purpose: "WEB",
      returnTo: safeReturnPath(body?.return, `/stores/${m.slug}`),
      linkCustomerId: await anyWebCustomerId(request),
    });
    return jsonResponse({ url }, 200, browser.setCookie ? { "Set-Cookie": browser.setCookie } : {});
  } catch (err) {
    if (err instanceof CustomerLoginUnavailable) return jsonResponse({ error: { code: "LOGIN_UNAVAILABLE", message: err.message } }, 503);
    return apiError(err);
  }
}
