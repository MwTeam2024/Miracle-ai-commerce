import { jsonResponse } from "../gateway/auth.server";
import { MerchantUnavailable } from "../merchants/access.server";
import { clientIp, hit, tooManyRequests } from "../security/rate-limit.server";

// Public commerce API (/api/commerce/...): store discovery and products are open to anyone (CORS *, no cookies);
// customer endpoints use the buyer's cookie session and answer only our own origin.

export const PUBLIC_CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET, OPTIONS" };

export const publicJson = (body: unknown, status = 200) => jsonResponse(body, status, PUBLIC_CORS);

export async function publicLimit(request: Request, key: string, max = 120) {
  const r = await hit({ key: `${key}:${clientIp(request)}`, max, windowSec: 60 });
  return r.ok ? null : tooManyRequests(r);
}

export function apiError(err: unknown) {
  if (err instanceof MerchantUnavailable) {
    return publicJson({ error: { code: err.code, message: err.message } }, err.code === "NOT_FOUND" ? 404 : 403);
  }
  throw err;
}
