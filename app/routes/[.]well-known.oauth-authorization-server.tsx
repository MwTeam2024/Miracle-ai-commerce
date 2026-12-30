import type { LoaderFunctionArgs } from "react-router";
import { oauthJson, oauthPreflight } from "../modules/oauth/http.server";
import { authOrigin } from "../modules/oauth/origins.server";
import { authorizationServerMetadata } from "../modules/oauth/oauth";

// GET /.well-known/oauth-authorization-server — our OAuth server for AI apps (RFC 8414). See docs/07-customers-oauth.md.

export const loader = ({ request }: LoaderFunctionArgs) => oauthJson(authorizationServerMetadata(authOrigin(request)), 200, { cacheSeconds: 300 });

/** CORS preflight (browser MCP clients send MCP-Protocol-Version, which needs one). */
export const action = () => oauthPreflight();
