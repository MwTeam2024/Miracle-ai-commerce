import type { ActionFunctionArgs } from "react-router";
import { registerClient, registrationResponse } from "../modules/oauth/clients.server";
import { oauthErrorJson, oauthJson, oauthPreflight, readJson } from "../modules/oauth/http.server";
import { ClientMetadataError } from "../modules/oauth/oauth";
import { clientIp, hit } from "../modules/security/rate-limit.server";

// POST /oauth/register — dynamic client registration (RFC 7591) for AI apps. Public clients only (PKCE, no secret).
// AI platforms register from shared servers, so the per-address limit is generous; a global cap stops floods.

export const loader = () => oauthErrorJson("invalid_request", "Use POST", 405);

export const action = async ({ request }: ActionFunctionArgs) => {
  if (request.method === "OPTIONS") return oauthPreflight();
  if (request.method !== "POST") return oauthErrorJson("invalid_request", "Use POST", 405);
  const [perIp, all] = await Promise.all([
    hit({ key: `oauth-register:${clientIp(request)}`, max: 300, windowSec: 3600 }),
    hit({ key: "oauth-register:all", max: 5000, windowSec: 3600 }),
  ]);
  if (!perIp.ok || !all.ok) return oauthErrorJson("temporarily_unavailable", "Too many registrations. Try again later.", 429);
  let body: unknown;
  try {
    body = await readJson(request);
  } catch {
    return oauthErrorJson("invalid_client_metadata", "Send the client metadata as JSON");
  }
  try {
    return oauthJson(registrationResponse(await registerClient(body)), 201);
  } catch (err) {
    if (err instanceof ClientMetadataError) return oauthErrorJson(err.error, err.message);
    throw err;
  }
};
