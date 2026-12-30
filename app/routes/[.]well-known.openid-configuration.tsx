import type { LoaderFunctionArgs } from "react-router";
import { oauthJson, oauthPreflight } from "../modules/oauth/http.server";
import { authOrigin } from "../modules/oauth/origins.server";
import { authorizationServerMetadata } from "../modules/oauth/oauth";

// GET /.well-known/openid-configuration — the same metadata, for clients that only look here. We are an OAuth
// server, not an OpenID provider: no ID tokens are issued.

export const loader = ({ request }: LoaderFunctionArgs) => oauthJson(authorizationServerMetadata(authOrigin(request)), 200, { cacheSeconds: 300 });

/** CORS preflight (browser MCP clients send MCP-Protocol-Version, which needs one). */
export const action = () => oauthPreflight();
