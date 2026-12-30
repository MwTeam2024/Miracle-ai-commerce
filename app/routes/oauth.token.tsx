import type { ActionFunctionArgs } from "react-router";
import { log } from "../modules/observability/log.server";
import { clientIdOf, oauthErrorJson, oauthJson, oauthPreflight, readParams } from "../modules/oauth/http.server";
import { exchangeCode, OAuthError, refreshTokens } from "../modules/oauth/tokens.server";
import { clientIp, hit } from "../modules/security/rate-limit.server";

// POST /oauth/token — authorization_code (with PKCE) and refresh_token. Public clients: client_id, no secret.

export const loader = () => oauthErrorJson("invalid_request", "Use POST", 405);

export const action = async ({ request }: ActionFunctionArgs) => {
  if (request.method === "OPTIONS") return oauthPreflight();
  if (request.method !== "POST") return oauthErrorJson("invalid_request", "Use POST", 405);
  const limit = await hit({ key: `oauth-token:${clientIp(request)}`, max: 120, windowSec: 60 });
  if (!limit.ok) return oauthErrorJson("temporarily_unavailable", "Too many requests. Try again in a minute.", 429);
  let p: URLSearchParams;
  try {
    p = await readParams(request);
  } catch {
    return oauthErrorJson("invalid_request", "The request body could not be read");
  }
  const clientId = clientIdOf(request, p);
  if (!clientId) return oauthErrorJson("invalid_client", "client_id is required", 401);
  try {
    const grant = p.get("grant_type");
    if (grant === "authorization_code") {
      const code = p.get("code");
      const redirectUri = p.get("redirect_uri");
      if (!code || !redirectUri) return oauthErrorJson("invalid_request", "code and redirect_uri are required");
      return oauthJson(await exchangeCode({ code, clientId, redirectUri, verifier: p.get("code_verifier") ?? "", resource: p.get("resource") }));
    }
    if (grant === "refresh_token") {
      const refreshToken = p.get("refresh_token");
      if (!refreshToken) return oauthErrorJson("invalid_request", "refresh_token is required");
      return oauthJson(await refreshTokens({ refreshToken, clientId, scope: p.get("scope"), resource: p.get("resource") }));
    }
    return oauthErrorJson("unsupported_grant_type", "Use authorization_code or refresh_token");
  } catch (err) {
    if (err instanceof OAuthError) return oauthErrorJson(err.error, err.message, err.status);
    log.error("oauth token failed", err);
    return oauthErrorJson("server_error", "Something went wrong", 500);
  }
};
