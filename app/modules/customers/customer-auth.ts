import { randomBytes } from "node:crypto";
import { s256 } from "../oauth/oauth";

// Buyer login with the store's own Shopify customer account (Customer Account API, OAuth 2.0 + PKCE).
// Our app is a public client with its own client ID (shopify.app.toml [customer_authentication]): no client secret,
// no refresh token. Pure helpers here; network and database in customer-login.server.ts.
// shopify.dev: /docs/api/customer and /docs/storefronts/headless/building-with-the-customer-account-api/

export const CUSTOMER_SCOPE = "openid email customer-account-api:full";

export type CustomerAuthConfig = {
  issuer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  endSessionEndpoint: string | null;
};

const https = (v: unknown): string | null => {
  if (typeof v !== "string") return null;
  try {
    return new URL(v).protocol === "https:" ? v : null;
  } catch {
    return null;
  }
};

/** https://<store>/.well-known/openid-configuration: the store's login endpoints (never hard-coded). */
export function parseOpenIdConfiguration(doc: unknown): CustomerAuthConfig {
  const d = (doc ?? {}) as Record<string, unknown>;
  const issuer = https(d.issuer);
  const authorizationEndpoint = https(d.authorization_endpoint);
  const tokenEndpoint = https(d.token_endpoint);
  if (!issuer || !authorizationEndpoint || !tokenEndpoint) throw new Error("The store's login configuration is incomplete");
  return { issuer, authorizationEndpoint, tokenEndpoint, endSessionEndpoint: https(d.end_session_endpoint) };
}

/** https://<store>/.well-known/customer-account-api: the GraphQL endpoint for the logged-in buyer. */
export function parseCustomerApiDiscovery(doc: unknown): { graphqlApi: string } {
  const graphqlApi = https((doc as Record<string, unknown> | null)?.graphql_api);
  if (!graphqlApi) throw new Error("The store's Customer Account API address is missing");
  return { graphqlApi };
}

export function newLoginSecrets() {
  const verifier = randomBytes(48).toString("base64url"); // 64 characters
  return { verifier, challenge: s256(verifier), state: randomBytes(24).toString("base64url"), nonce: randomBytes(24).toString("base64url") };
}

export function customerAuthorizeUrl(
  cfg: CustomerAuthConfig,
  p: { clientId: string; redirectUri: string; state: string; nonce: string; challenge: string; locale?: string | null },
): string {
  const u = new URL(cfg.authorizationEndpoint);
  u.searchParams.set("client_id", p.clientId);
  u.searchParams.set("response_type", "code");
  u.searchParams.set("redirect_uri", p.redirectUri);
  u.searchParams.set("scope", CUSTOMER_SCOPE);
  u.searchParams.set("state", p.state);
  u.searchParams.set("nonce", p.nonce);
  u.searchParams.set("code_challenge", p.challenge);
  u.searchParams.set("code_challenge_method", "S256");
  if (p.locale && /^[a-z]{2}(-[A-Z]{2})?$/.test(p.locale)) u.searchParams.set("locale", p.locale);
  return u.toString();
}

/** Body of the token request (public client: client_id + code_verifier, no secret). */
export function tokenRequestBody(p: { clientId: string; redirectUri: string; code: string; verifier: string }) {
  return new URLSearchParams({
    grant_type: "authorization_code",
    client_id: p.clientId,
    redirect_uri: p.redirectUri,
    code: p.code,
    code_verifier: p.verifier,
  });
}

export type CustomerTokens = { accessToken: string; expiresIn: number; idToken: string | null };

export function parseTokenResponse(body: unknown): CustomerTokens {
  const b = (body ?? {}) as Record<string, unknown>;
  if (typeof b.access_token !== "string" || !b.access_token) throw new Error("The store's login did not return an access token");
  const expiresIn = Number(b.expires_in);
  return {
    accessToken: b.access_token,
    // No expiry given: assume one hour (we never use the token after that).
    expiresIn: Number.isFinite(expiresIn) && expiresIn > 0 ? Math.min(expiresIn, 30 * 24 * 3600) : 3600,
    idToken: typeof b.id_token === "string" ? b.id_token : null,
  };
}

/** The payload of a JWT, without checking its signature. */
export function jwtPayload(jwt: string): Record<string, unknown> {
  const parts = jwt.split(".");
  if (parts.length !== 3) throw new Error("ID token is not a JWT");
  const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
  if (!payload || typeof payload !== "object") throw new Error("ID token payload is not an object");
  return payload;
}

/**
 * ID token checks (OpenID Connect Core 3.1.3.7). The token came straight from the store's token endpoint over TLS,
 * so TLS stands in for the signature check (allowed by 3.1.3.7 point 6); issuer, audience, expiry and our nonce
 * are still checked, so a token made for another app or another login is refused.
 */
export function checkIdToken(idToken: string, expect: { issuer: string; clientId: string; nonce: string; nowSec?: number }) {
  const p = jwtPayload(idToken);
  const now = expect.nowSec ?? Math.floor(Date.now() / 1000);
  if (p.iss !== expect.issuer) throw new Error("ID token is from another issuer");
  const aud = Array.isArray(p.aud) ? p.aud : [p.aud];
  if (!aud.includes(expect.clientId)) throw new Error("ID token is for another app");
  if (Array.isArray(p.aud) && p.aud.length > 1 && p.azp !== undefined && p.azp !== expect.clientId) throw new Error("ID token is for another app");
  if (typeof p.exp !== "number" || p.exp + 60 < now) throw new Error("ID token has expired");
  if (p.nonce !== expect.nonce) throw new Error("ID token nonce does not match this login");
  return { sub: typeof p.sub === "string" ? p.sub : null, email: typeof p.email === "string" ? p.email : null };
}

/** Shopify's customer id: always a Customer gid. */
export function customerGid(id: unknown): string {
  const s = String(id ?? "");
  if (!/^gid:\/\/shopify\/Customer\/\d+$/.test(s)) throw new Error("The store returned no customer id");
  return s;
}

/** Only our own pages as a place to go back to after the login (no open redirects). */
export function safeReturnPath(raw: unknown, fallback: string): string {
  const s = typeof raw === "string" ? raw : "";
  return /^\/(?!\/)[\w\-./?=&%+~]*$/.test(s) && !s.includes("\\") && s.length <= 300 ? s : fallback;
}
