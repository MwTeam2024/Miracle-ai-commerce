import { apiUrl, authUrl, mcpUrl, siteUrl } from "../../env.server";

// Which public address we answer for, per role (env.server.ts: SHOPIFY_APP_URL, OAUTH_ISSUER, MCP_SERVER_URL,
// API_BASE_URL). One app serves all of them; when none is set (local tests) the request's own origin is used.

const or = (configured: string, request: Request) => configured || new URL(request.url).origin;

/** Main site: store pages and the merchant dashboard. */
export const siteOrigin = (request: Request) => or(siteUrl(), request);
/** OAuth server for AI apps (issuer). */
export const authOrigin = (request: Request) => or(authUrl(), request);
/** MCP endpoints. */
export const mcpOrigin = (request: Request) => or(mcpUrl(), request);
/** Commerce API. */
export const apiOrigin = (request: Request) => or(apiUrl(), request);

/**
 * A browser request from our own site (no Origin header: not a cross-site browser request). Browsers also say it in
 * Sec-Fetch-Site, which pages cannot set: "same-origin" counts even when the Origin is "null" (form posts from a page
 * with a strict referrer policy) or is the address the buyer opened rather than the configured one.
 */
export function fromOurSite(request: Request): boolean {
  const origin = request.headers.get("origin");
  if (!origin || origin === siteOrigin(request)) return true;
  return request.headers.get("sec-fetch-site") === "same-origin";
}

/**
 * CORS headers for our site's own scripts calling the commerce API on another subdomain (with the buyer cookie).
 * Empty when the API and the site are one origin.
 */
export function siteCors(request: Request): Record<string, string> {
  const site = siteOrigin(request);
  if (site === apiOrigin(request) || request.headers.get("origin") !== site) return {};
  return {
    "Access-Control-Allow-Origin": site,
    "Access-Control-Allow-Credentials": "true",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Max-Age": "600",
    Vary: "Origin",
  };
}

/** The response with siteCors headers added. */
export function withSiteCors(request: Request, response: Response): Response {
  for (const [k, v] of Object.entries(siteCors(request))) response.headers.set(k, v);
  return response;
}

/** Answer to a CORS preflight from our site (OPTIONS goes to a route's action). */
export function sitePreflight(request: Request): Response {
  const headers = siteCors(request);
  return new Response(null, { status: Object.keys(headers).length ? 204 : 403, headers });
}
