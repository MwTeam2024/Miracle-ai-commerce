import type { ActionFunctionArgs } from "react-router";
import { clientIdOf, oauthErrorJson, oauthJson, oauthPreflight, readParams } from "../modules/oauth/http.server";
import { revokeToken } from "../modules/oauth/tokens.server";
import { clientIp, hit } from "../modules/security/rate-limit.server";

// POST /oauth/revoke — RFC 7009. Always 200, also for unknown tokens. A refresh token ends the whole login.

export const loader = () => oauthErrorJson("invalid_request", "Use POST", 405);

export const action = async ({ request }: ActionFunctionArgs) => {
  if (request.method === "OPTIONS") return oauthPreflight();
  if (request.method !== "POST") return oauthErrorJson("invalid_request", "Use POST", 405);
  const limit = await hit({ key: `oauth-revoke:${clientIp(request)}`, max: 120, windowSec: 60 });
  if (!limit.ok) return oauthErrorJson("temporarily_unavailable", "Too many requests", 429);
  let p: URLSearchParams;
  try {
    p = await readParams(request);
  } catch {
    return oauthErrorJson("invalid_request", "The request body could not be read");
  }
  const token = p.get("token");
  if (!token) return oauthErrorJson("invalid_request", "token is required");
  await revokeToken(token, clientIdOf(request, p));
  return oauthJson({});
};
