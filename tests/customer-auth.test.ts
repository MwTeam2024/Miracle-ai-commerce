import { describe, expect, it } from "vitest";
import {
  checkIdToken,
  CUSTOMER_SCOPE,
  customerAuthorizeUrl,
  customerGid,
  jwtPayload,
  newLoginSecrets,
  parseCustomerApiDiscovery,
  parseOpenIdConfiguration,
  parseTokenResponse,
  safeReturnPath,
  tokenRequestBody,
} from "../app/modules/customers/customer-auth";
import { s256 } from "../app/modules/oauth/oauth";
import { cleanLogoUrl, slugFromShop, slugProblem } from "../app/modules/marketplace/slug";

// Buyer login with the store's Shopify customer account (Customer Account API), and store addresses.

const OIDC = {
  issuer: "https://shopify.com/123",
  authorization_endpoint: "https://shopify.com/authentication/123/oauth/authorize",
  token_endpoint: "https://shopify.com/authentication/123/oauth/token",
  end_session_endpoint: "https://shopify.com/authentication/123/logout",
  jwks_uri: "https://shopify.com/authentication/123/.well-known/jwks.json",
};

const jwt = (payload: Record<string, unknown>) =>
  `${Buffer.from('{"alg":"ES256"}').toString("base64url")}.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.sig`;

describe("Customer Account API discovery", () => {
  it("reads the store's login endpoints", () => {
    expect(parseOpenIdConfiguration(OIDC)).toEqual({
      issuer: OIDC.issuer,
      authorizationEndpoint: OIDC.authorization_endpoint,
      tokenEndpoint: OIDC.token_endpoint,
      endSessionEndpoint: OIDC.end_session_endpoint,
    });
  });
  it("refuses incomplete or non-https configuration", () => {
    expect(() => parseOpenIdConfiguration({ ...OIDC, token_endpoint: undefined })).toThrow();
    expect(() => parseOpenIdConfiguration({ ...OIDC, authorization_endpoint: "http://shopify.com/x" })).toThrow();
    expect(() => parseOpenIdConfiguration(null)).toThrow();
  });
  it("reads the GraphQL endpoint", () => {
    expect(parseCustomerApiDiscovery({ graphql_api: "https://shopify.com/123/account/customer/api/2026-10/graphql" }).graphqlApi).toMatch(/graphql$/);
    expect(() => parseCustomerApiDiscovery({})).toThrow();
  });
});

describe("login request", () => {
  it("builds the authorization URL with PKCE, state and nonce", () => {
    const s = newLoginSecrets();
    expect(s.challenge).toBe(s256(s.verifier));
    expect(s.verifier.length).toBeGreaterThanOrEqual(43);
    const u = new URL(
      customerAuthorizeUrl(parseOpenIdConfiguration(OIDC), { clientId: "app-key", redirectUri: "https://app.example.test/api/commerce/customer/callback", state: s.state, nonce: s.nonce, challenge: s.challenge }),
    );
    expect(u.origin + u.pathname).toBe(OIDC.authorization_endpoint);
    expect(Object.fromEntries(u.searchParams)).toEqual({
      client_id: "app-key",
      response_type: "code",
      redirect_uri: "https://app.example.test/api/commerce/customer/callback",
      scope: CUSTOMER_SCOPE,
      state: s.state,
      nonce: s.nonce,
      code_challenge: s.challenge,
      code_challenge_method: "S256",
    });
  });
  it("exchanges the code as a public client (verifier, no secret)", () => {
    const body = Object.fromEntries(tokenRequestBody({ clientId: "app-key", redirectUri: "https://x/cb", code: "c", verifier: "v" }));
    expect(body).toEqual({ grant_type: "authorization_code", client_id: "app-key", redirect_uri: "https://x/cb", code: "c", code_verifier: "v" });
    expect(body).not.toHaveProperty("client_secret");
  });
  it("reads the token response", () => {
    expect(parseTokenResponse({ access_token: "shcat_1", expires_in: 7200, id_token: "a.b.c" })).toEqual({ accessToken: "shcat_1", expiresIn: 7200, idToken: "a.b.c" });
    expect(parseTokenResponse({ access_token: "shcat_1" }).expiresIn).toBe(3600);
    expect(() => parseTokenResponse({ error: "invalid_grant" })).toThrow();
  });
});

describe("ID token", () => {
  const now = 1_800_000_000;
  const good = { iss: OIDC.issuer, aud: "app-key", exp: now + 3600, nonce: "n1", sub: "gid://shopify/Customer/1", email: "a@b.in" };
  const expect_ = { issuer: OIDC.issuer, clientId: "app-key", nonce: "n1", nowSec: now };
  it("accepts a token for this app and this login", () => {
    expect(checkIdToken(jwt(good), expect_)).toEqual({ sub: good.sub, email: good.email });
    expect(checkIdToken(jwt({ ...good, aud: ["app-key"] }), expect_).sub).toBe(good.sub);
  });
  it("refuses another issuer, another app, an old token or another login's nonce", () => {
    expect(() => checkIdToken(jwt({ ...good, iss: "https://evil.example" }), expect_)).toThrow(/issuer/);
    expect(() => checkIdToken(jwt({ ...good, aud: "other-app" }), expect_)).toThrow(/another app/);
    expect(() => checkIdToken(jwt({ ...good, exp: now - 3600 }), expect_)).toThrow(/expired/);
    expect(() => checkIdToken(jwt({ ...good, nonce: "n2" }), expect_)).toThrow(/nonce/);
    expect(() => jwtPayload("not-a-jwt")).toThrow();
  });
  it("needs a Shopify customer gid", () => {
    expect(customerGid("gid://shopify/Customer/42")).toBe("gid://shopify/Customer/42");
    expect(() => customerGid("gid://shopify/Order/42")).toThrow();
  });
});

describe("return paths and store addresses", () => {
  it("goes back only to our own pages", () => {
    expect(safeReturnPath("/stores/my-shop?q=shoes", "/stores")).toBe("/stores/my-shop?q=shoes");
    for (const bad of ["https://evil.example", "//evil.example", "/\\evil.example", "javascript:alert(1)", 5, null]) {
      expect(safeReturnPath(bad, "/stores")).toBe("/stores");
    }
  });
  it("makes default slugs from the myshopify handle", () => {
    expect(slugFromShop("Miracle-Agentic-Commerce.myshopify.com")).toBe("miracle-agentic-commerce");
  });
  it("checks slugs merchants choose", () => {
    expect(slugProblem("pc-arena")).toBeNull();
    expect(slugProblem("ab")).toMatch(/3 to 63/);
    expect(slugProblem("-shop")).toMatch(/hyphens/);
    expect(slugProblem("my--shop")).toMatch(/hyphens/);
    expect(slugProblem("Shop Name")).toMatch(/lowercase/);
    expect(slugProblem("api")).toMatch(/reserved/);
  });
  it("accepts only https logos", () => {
    expect(cleanLogoUrl("https://cdn.shopify.com/logo.png")).toBe("https://cdn.shopify.com/logo.png");
    expect(cleanLogoUrl("http://x.example/logo.png")).toBeNull();
    expect(cleanLogoUrl("javascript:alert(1)")).toBeNull();
  });
});
