import type { OAuthClient } from "@prisma/client";
import { systemDb } from "../../db.server";
import { authUrl, mcpUrl } from "../../env.server";
import { findClient, UnknownClient } from "./clients.server";
import { grantedScopes, mcpResource, redirectUriMatches, redirectWith, validChallenge, type McpResource, type Scope } from "./oauth";

// /oauth/authorize: check the AI app's request before the buyer sees anything.
// Problems with client_id or redirect_uri are shown on our page (never redirected: RFC 6749 4.1.2.1);
// other problems go back to the app as error=... on its redirect URI.

/** Our OAuth server's issuer (OAUTH_ISSUER, else SHOPIFY_APP_URL). */
export const issuer = () => authUrl();

export type AuthorizeRequest = {
  client: OAuthClient;
  redirectUri: string;
  state: string | null;
  codeChallenge: string;
  scopes: Scope[];
  resource: McpResource;
  /** Store chosen on our page (slug), when the MCP URL is for all stores. */
  store: string | null;
};

/** Shown on our page: the app or its redirect URI cannot be trusted. */
export class AuthorizePageError extends Error {}

/** Sent back to the app's redirect URI. */
export class AuthorizeRedirectError extends Error {
  constructor(public redirectUri: string, public state: string | null, public error: string, message: string) {
    super(message);
  }
  location() {
    return redirectWith(this.redirectUri, { error: this.error, error_description: this.message, state: this.state, iss: issuer() });
  }
}

const one = (p: URLSearchParams, k: string) => {
  const all = p.getAll(k);
  return all.length === 1 ? all[0] : all.length ? "\u0000duplicate" : null;
};

export async function parseAuthorize(params: URLSearchParams): Promise<AuthorizeRequest> {
  let client: OAuthClient;
  try {
    client = await findClient(one(params, "client_id"));
  } catch (err) {
    if (err instanceof UnknownClient) throw new AuthorizePageError(err.message);
    throw err;
  }
  const redirectUri = one(params, "redirect_uri");
  if (!redirectUri || !redirectUriMatches(client.redirectUris, redirectUri)) {
    throw new AuthorizePageError("This app asked to send you back to an address it did not register. Nothing was shared.");
  }
  const state = one(params, "state");
  const fail = (error: string, message: string) => new AuthorizeRedirectError(redirectUri, state?.includes("\u0000") ? null : state, error, message);
  if (state && (state.includes("\u0000") || state.length > 500)) throw fail("invalid_request", "state is not valid");
  if (one(params, "response_type") !== "code") throw fail("unsupported_response_type", "response_type must be code");
  const challenge = one(params, "code_challenge");
  if (one(params, "code_challenge_method") !== "S256" || !validChallenge(challenge)) {
    throw fail("invalid_request", "PKCE is required: code_challenge with code_challenge_method=S256");
  }
  const origin = mcpUrl();
  const rawResource = one(params, "resource");
  const resource = mcpResource(rawResource ?? `${origin}/mcp`, origin);
  if (!resource) throw fail("invalid_target", "resource must be one of this server's MCP addresses");
  const scope = one(params, "scope");
  if (scope?.includes("\u0000")) throw fail("invalid_scope", "scope was sent twice");
  const store = one(params, "store");
  return {
    client,
    redirectUri,
    state,
    codeChallenge: challenge,
    scopes: grantedScopes(scope),
    resource,
    store: store && /^[a-z0-9][a-z0-9-]{0,62}$/.test(store) ? store : null,
  };
}

/** The store this login is for: fixed by the MCP URL, or picked by the buyer. Null = show the picker. */
export async function authorizeStore(req: AuthorizeRequest) {
  const select = { id: true, name: true, slug: true, shopDomain: true, primaryDomain: true, logoUrl: true, status: true, settings: true } as const;
  if (req.resource.shop) {
    const shop = req.resource.shop;
    return systemDb.merchant.findFirst({ where: { OR: [{ shopDomain: shop }, { primaryDomain: shop }, { primaryDomain: `www.${shop}` }] }, select });
  }
  if (!req.store) return null;
  return systemDb.merchant.findUnique({ where: { slug: req.store }, select });
}

/** Hidden form fields that carry the app's request through our pages. */
export function requestFields(params: URLSearchParams): [string, string][] {
  const keep = ["response_type", "client_id", "redirect_uri", "state", "code_challenge", "code_challenge_method", "scope", "resource"];
  return keep.flatMap((k) => {
    const v = params.get(k);
    return v == null ? [] : [[k, v] as [string, string]];
  });
}
