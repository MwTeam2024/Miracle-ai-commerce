import type { ActionFunctionArgs } from "react-router";
import { systemDb } from "../db.server";
import { webBuyer } from "../modules/customers/customer-login.server";
import { jsonResponse } from "../modules/gateway/auth.server";
import { apiError, publicLimit } from "../modules/marketplace/api.server";
import { storeBySlug, storeSummary } from "../modules/marketplace/stores.server";
import { DEFAULT_SCOPES, WEB_CLIENT_ID } from "../modules/oauth/oauth";
import { fromOurSite, sitePreflight, withSiteCors } from "../modules/oauth/origins.server";

// POST /api/commerce/stores/<slug>/connect — the buyer, logged in at this store on our site (cookie session),
// connects the store to their account: the store connection (shopping permissions) is recorded with our own site as
// the app. Answers the store with the MCP address AI apps use. AI apps get their own connection at their login.
// Not logged in: 401 with the login page. Our own site only.

export const action = async ({ request, params }: ActionFunctionArgs) => {
  if (request.method === "OPTIONS") return sitePreflight(request);
  if (request.method !== "POST") return jsonResponse({ error: { code: "METHOD", message: "Use POST" } }, 405);
  if (!fromOurSite(request)) return jsonResponse({ error: { code: "FORBIDDEN", message: "Only from our own pages" } }, 403);
  return withSiteCors(request, await connect(request, params.slug));
};

async function connect(request: Request, slug: string | undefined): Promise<Response> {
  const limited = await publicLimit(request, "api-connect", 30);
  if (limited) return limited;
  try {
    const m = await storeBySlug(slug);
    const buyer = await webBuyer(request, m.id);
    if (!buyer) {
      return jsonResponse({ error: { code: "AUTH_REQUIRED", message: `Log in with your ${m.name} account first.`, login: `/stores/${m.slug}/login` } }, 401);
    }
    const scopes = [...DEFAULT_SCOPES];
    const key = { customerId: buyer.customerId, merchantId: m.id, clientId: WEB_CLIENT_ID };
    const c = await systemDb.storeConnection.upsert({
      where: { customerId_merchantId_clientId: key },
      create: { ...key, scopes },
      update: { status: "ACTIVE", revokedAt: null, scopes },
    });
    return jsonResponse({ connected: true, store: storeSummary(m), scopes: c.scopes, connected_at: c.createdAt.toISOString() });
  } catch (err) {
    return apiError(err);
  }
}
