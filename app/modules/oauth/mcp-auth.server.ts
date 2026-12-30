import { mcpUnauthorized, type McpAuthInfo } from "../protocols/mcp/server.server";
import { bearerToken, protectedResourceMetadataUrl, resourceForRequest, wwwAuthenticate, type McpResource } from "./oauth";
import { mcpOrigin } from "./origins.server";
import { verifyAccessToken, type BuyerAuth } from "./tokens.server";

// The first step of every request to our MCP endpoints (/mcp, /mcp/secure, /mcp/store/<shop>[/secure]).
// No token: anyone may search; tools that act for a buyer ask for a login (or, on /secure URLs, 401 at once).
// A token: it must be valid, not revoked, and for this MCP address; the buyer and store come only from it.

export type McpAuth = { auth: BuyerAuth | null; resource: McpResource; info: McpAuthInfo };

export async function authenticateMcp(request: Request): Promise<McpAuth | Response> {
  const origin = mcpOrigin(request);
  const resource = resourceForRequest(request.url, origin);
  if (!resource) return mcpUnauthorized(`Bearer error="invalid_request"`, "Not an MCP address");
  const info = { metadataUrl: protectedResourceMetadataUrl(resource, origin) };
  const token = bearerToken(request.headers.get("authorization"));
  if (token === "") {
    return mcpUnauthorized(wwwAuthenticate(info.metadataUrl, { error: "invalid_token", description: "Malformed Authorization header" }), "Malformed Authorization header");
  }
  if (token === null) {
    if (resource.secure) return mcpUnauthorized(wwwAuthenticate(info.metadataUrl), "Log in to use this MCP server");
    return { auth: null, resource, info };
  }
  const v = await verifyAccessToken(token, resource, origin);
  if (!v.ok) return mcpUnauthorized(wwwAuthenticate(info.metadataUrl, { error: "invalid_token", description: v.reason }), v.reason);
  return { auth: v.auth, resource, info };
}
