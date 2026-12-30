import type { LoaderFunctionArgs } from "react-router";
import { systemDb } from "../db.server";
import { siteUrl } from "../env.server";
import { CustomerLoginFailed, CustomerLoginUnavailable, finishCustomerLogin, readBrowserKey } from "../modules/customers/customer-login.server";
import { safeReturnPath } from "../modules/customers/customer-auth";
import { log } from "../modules/observability/log.server";
import { issuer } from "../modules/oauth/authorize.server";
import { redirectWith } from "../modules/oauth/oauth";
import { oauthErrorHtml, oauthHtmlResponse } from "../modules/oauth/pages";
import { issueCode } from "../modules/oauth/tokens.server";
import { clientIp, hit } from "../modules/security/rate-limit.server";

// GET /api/commerce/customer/callback — the store's Shopify customer login sends the buyer back here
// (registered in shopify.app.toml [customer_authentication] redirect_uris).
//   Login for an AI app (OAUTH): one-time code to the app's redirect URI (with its state and our issuer).
//   Login on our store page (WEB): back to that page on the main site, now logged in (cookie session per store).
// This address may be on the OAuth subdomain (CUSTOMER_ACCOUNT_REDIRECT_URI); the cookie is shared (env.server.ts).

const redirect = (location: string) => new Response(null, { status: 302, headers: { Location: location, "Cache-Control": "no-store" } });

async function storePath(merchantId: string) {
  const m = await systemDb.merchant.findUnique({ where: { id: merchantId }, select: { slug: true } });
  return m?.slug ? `/stores/${m.slug}` : "/stores";
}

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const limit = await hit({ key: `customer-callback:${clientIp(request)}`, max: 30, windowSec: 60 });
  if (!limit.ok) return oauthHtmlResponse(oauthErrorHtml("Too many requests", "Please wait a minute and try again."), 429);
  const q = new URL(request.url).searchParams;
  try {
    const r = await finishCustomerLogin({ state: q.get("state"), code: q.get("code"), error: q.get("error") }, readBrowserKey(request));
    const req = r.request;
    if (req.purpose === "OAUTH") {
      const code = await issueCode({
        merchantId: r.merchantId,
        customerId: r.customerId,
        sessionId: r.sessionId,
        clientId: req.clientId!,
        redirectUri: req.redirectUri!,
        codeChallenge: req.codeChallenge!,
        scopes: req.scopes,
        resource: req.resource!,
      });
      return redirect(redirectWith(req.redirectUri!, { code, state: req.clientState, iss: issuer() }));
    }
    return redirect(`${siteUrl() || new URL(request.url).origin}${safeReturnPath(req.returnTo, await storePath(r.merchantId))}`);
  } catch (err) {
    if (err instanceof CustomerLoginFailed) {
      const req = err.request;
      if (req?.purpose === "OAUTH" && req.redirectUri && err.code !== "invalid_request") {
        return redirect(redirectWith(req.redirectUri, { error: err.code, error_description: err.message, state: req.clientState, iss: issuer() }));
      }
      const back = req ? safeReturnPath(req.returnTo, await storePath(req.merchantId)) : "/stores";
      return oauthHtmlResponse(
        oauthErrorHtml("Login not finished", req?.purpose === "WEB" ? `${err.message} Go back to ${back} and try again.` : err.message),
        400,
      );
    }
    if (err instanceof CustomerLoginUnavailable) return oauthHtmlResponse(oauthErrorHtml("Login not available", err.message), 503);
    log.error("customer login callback failed", err);
    return oauthHtmlResponse(oauthErrorHtml("Something went wrong", "Please try again in a minute."), 500);
  }
};
