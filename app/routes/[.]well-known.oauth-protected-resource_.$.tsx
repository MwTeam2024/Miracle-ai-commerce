import type { LoaderFunctionArgs } from "react-router";
import { oauthErrorJson, oauthJson, oauthPreflight } from "../modules/oauth/http.server";
import { authOrigin, mcpOrigin } from "../modules/oauth/origins.server";
import { mcpResource, protectedResourceMetadata } from "../modules/oauth/oauth";

// GET /.well-known/oauth-protected-resource/<mcp path> — RFC 9728 metadata of one MCP address
// (/mcp, /mcp/secure, /mcp/store/<shop>, /mcp/store/<shop>/secure). The "resource" is exactly that address.

export const loader = ({ request, params }: LoaderFunctionArgs) => {
  const origin = mcpOrigin(request);
  const r = mcpResource(`${origin}/${String(params["*"] ?? "")}`, origin);
  if (!r) return oauthErrorJson("not_found", "No MCP server at that address", 404);
  return oauthJson(protectedResourceMetadata(r, authOrigin(request)), 200, { cacheSeconds: 300 });
};

/** CORS preflight (browser MCP clients send MCP-Protocol-Version, which needs one). */
export const action = () => oauthPreflight();
