import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { accountProfile, webBuyer } from "../modules/customers/customer-login.server";
import { jsonResponse } from "../modules/gateway/auth.server";
import { apiError } from "../modules/marketplace/api.server";
import { storeBySlug } from "../modules/marketplace/stores.server";
import { sitePreflight, withSiteCors } from "../modules/oauth/origins.server";

// GET /api/commerce/customer/me?store=<slug> — is this browser logged in at that store, and as whom.
// Cookie session. Readable by our own site only (CORS with the cookie when the API is on its own subdomain).

export const loader = async ({ request }: LoaderFunctionArgs) => withSiteCors(request, await me(request));

export const action = ({ request }: ActionFunctionArgs) => sitePreflight(request);

async function me(request: Request): Promise<Response> {
  const slug = new URL(request.url).searchParams.get("store");
  if (!slug) return jsonResponse({ error: { code: "INVALID", message: "Add ?store=<slug>" } }, 400);
  try {
    const m = await storeBySlug(slug);
    const buyer = await webBuyer(request, m.id);
    if (!buyer) return jsonResponse({ logged_in: false, store: { slug: m.slug, name: m.name } });
    const profile = await accountProfile(buyer.accountId);
    return jsonResponse({ logged_in: true, store: { slug: m.slug, name: m.name }, customer: { id: buyer.customerId, name: profile?.name ?? null, email: profile?.email ?? null } });
  } catch (err) {
    return apiError(err);
  }
}
