import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { hasActivePlan } from "../modules/billing/billing.server";
import { CustomerLoginUnavailable, ensureBrowserKey, startCustomerLogin } from "../modules/customers/customer-login.server";
import { listStores } from "../modules/marketplace/stores.server";
import { assertReachable, loadMerchant, MerchantUnavailable } from "../modules/merchants/access.server";
import { log } from "../modules/observability/log.server";
import {
  AuthorizePageError,
  AuthorizeRedirectError,
  authorizeStore,
  issuer,
  parseAuthorize,
  requestFields,
  type AuthorizeRequest,
} from "../modules/oauth/authorize.server";
import { authOrigin } from "../modules/oauth/origins.server";
import { redirectWith, type Platform } from "../modules/oauth/oauth";
import { consentHtml, oauthErrorHtml, oauthHtmlResponse, storePickerHtml } from "../modules/oauth/pages";
import { clientIp, hit } from "../modules/security/rate-limit.server";

// /oauth/authorize — an AI app asks to shop for a buyer.
//   GET : check the request; MCP URL for all stores -> the buyer picks a store; then the consent page.
//   POST: "Continue" -> the store's own Shopify customer login (Customer Account API); the callback
//         (/api/commerce/customer/callback) issues the code to the app. "Cancel" -> error=access_denied.

const redirect = (location: string, headers: Record<string, string> = {}) =>
  new Response(null, { status: 302, headers: { Location: location, "Cache-Control": "no-store", ...headers } });

async function reachableStore(req: AuthorizeRequest) {
  const found = await authorizeStore(req);
  if (!found) return null;
  const m = await loadMerchant(found.id);
  return assertReachable(m, "own_mcp", m ? await hasActivePlan(m.id) : false);
}

function handleError(err: unknown) {
  if (err instanceof AuthorizePageError) return oauthHtmlResponse(oauthErrorHtml("This app cannot connect", err.message), 400);
  if (err instanceof AuthorizeRedirectError) return redirect(err.location());
  throw err;
}

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const limit = await hit({ key: `oauth-authorize:${clientIp(request)}`, max: 60, windowSec: 60 });
  if (!limit.ok) return oauthHtmlResponse(oauthErrorHtml("Too many requests", "Please wait a minute and try again."), 429);
  const params = new URL(request.url).searchParams;
  try {
    const req = await parseAuthorize(params);
    const platform = req.client.platform as Platform;
    let store;
    try {
      store = await reachableStore(req);
    } catch (err) {
      if (!(err instanceof MerchantUnavailable)) throw err;
      if (req.resource.shop) throw new AuthorizeRedirectError(req.redirectUri, req.state, "access_denied", err.message);
      store = null;
    }
    if (!store) {
      const q = params.get("q")?.slice(0, 80) ?? null;
      const { stores } = await listStores({ query: q, limit: 20 });
      return oauthHtmlResponse(storePickerHtml({ clientName: req.client.name, platform, stores, query: q, fields: requestFields(params) }));
    }
    return oauthHtmlResponse(
      consentHtml({ clientName: req.client.name, platform, storeName: store.name, storeSlug: store.slug ?? "", scopes: req.scopes, fields: requestFields(params) }),
    );
  } catch (err) {
    return handleError(err);
  }
};

export const action = async ({ request }: ActionFunctionArgs) => {
  if (request.method !== "POST") return oauthHtmlResponse(oauthErrorHtml("Not allowed", "Use the buttons on the page."), 405);
  // Our own page posts here; another site cannot start a login for this browser.
  const origin = request.headers.get("origin");
  if (origin && origin !== authOrigin(request)) return oauthHtmlResponse(oauthErrorHtml("Not allowed", "Start again from the app."), 403);
  const limit = await hit({ key: `oauth-authorize:${clientIp(request)}`, max: 60, windowSec: 60 });
  if (!limit.ok) return oauthHtmlResponse(oauthErrorHtml("Too many requests", "Please wait a minute and try again."), 429);
  const form = await request.formData();
  const params = new URLSearchParams();
  for (const [k, v] of form) if (typeof v === "string") params.append(k, v);
  try {
    const req = await parseAuthorize(params);
    if (params.get("decision") !== "allow") {
      return redirect(redirectWith(req.redirectUri, { error: "access_denied", error_description: "The buyer cancelled", state: req.state, iss: issuer() }));
    }
    let store;
    try {
      store = await reachableStore(req);
    } catch (err) {
      if (!(err instanceof MerchantUnavailable)) throw err;
      throw new AuthorizeRedirectError(req.redirectUri, req.state, "access_denied", err.message);
    }
    if (!store) return oauthHtmlResponse(oauthErrorHtml("Choose a store", "Go back and choose a store."), 400);
    const browser = ensureBrowserKey(request);
    try {
      const url = await startCustomerLogin(store.id, browser.key, {
        purpose: "OAUTH",
        clientId: req.client.clientId,
        redirectUri: req.redirectUri,
        clientState: req.state,
        codeChallenge: req.codeChallenge,
        scopes: req.scopes,
        resource: req.resource.resource,
      });
      return redirect(url, browser.setCookie ? { "Set-Cookie": browser.setCookie } : {});
    } catch (err) {
      if (err instanceof CustomerLoginUnavailable) {
        log.warn("oauth: store has no customer login", { store: store.id });
        return oauthHtmlResponse(oauthErrorHtml(`${store.name} login is not available`, `${err.message} Please try again later or shop on the store's website.`), 503);
      }
      throw err;
    }
  } catch (err) {
    return handleError(err);
  }
};
