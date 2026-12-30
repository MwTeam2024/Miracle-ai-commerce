import type { LoaderFunctionArgs } from "react-router";
import { oauthJson, oauthPreflight } from "../modules/oauth/http.server";
import { authOrigin, mcpOrigin } from "../modules/oauth/origins.server";
import { mcpResource, protectedResourceMetadata } from "../modules/oauth/oauth";

// GET /.well-known/oauth-protected-resource — metadata of our main MCP address (/mcp), RFC 9728.
// Other MCP addresses: /.well-known/oauth-protected-resource/<path> (route with the splat).

export const loader = ({ request }: LoaderFunctionArgs) => {
  const origin = mcpOrigin(request);
  return oauthJson(protectedResourceMetadata(mcpResource(`${origin}/mcp`, origin)!, authOrigin(request)), 200, { cacheSeconds: 300 });
};

/** CORS preflight (browser MCP clients send MCP-Protocol-Version, which needs one). */
export const action = () => oauthPreflight();
