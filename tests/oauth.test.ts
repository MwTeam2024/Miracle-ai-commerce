import { describe, expect, it } from "vitest";
import {
  authorizationServerMetadata,
  bearerToken,
  ClientMetadataError,
  DEFAULT_SCOPES,
  grantedScopes,
  isMetadataClientId,
  mcpResource,
  narrowScopes,
  parseMetadataDocument,
  parseRegistration,
  pkceMatches,
  platformOf,
  protectedResourceMetadata,
  protectedResourceMetadataUrl,
  redirectUriMatches,
  redirectUriProblem,
  redirectWith,
  resourceForRequest,
  s256,
  sameFamily,
  tokenHash,
  validChallenge,
  wwwAuthenticate,
} from "../app/modules/oauth/oauth";
import { isPrivateAddress } from "../app/modules/oauth/clients.server";

// OAuth for AI apps (docs/07-customers-oauth.md): the pure parts.

const ORIGIN = "https://app.example.test";

describe("scopes", () => {
  it("grants the shopping defaults when nothing is asked, never orders:read by default", () => {
    expect(grantedScopes(null)).toEqual(DEFAULT_SCOPES);
    expect(grantedScopes("")).not.toContain("orders:read");
  });
  it("keeps known scopes, drops unknown ones", () => {
    expect(grantedScopes("cart:read admin:all orders:read cart:read")).toEqual(["cart:read", "orders:read"]);
    expect(grantedScopes("admin:all")).toEqual(DEFAULT_SCOPES);
  });
  it("a refresh may narrow scopes but never widen them", () => {
    expect(narrowScopes(["cart:read", "cart:write"], "cart:read")).toEqual(["cart:read"]);
    expect(narrowScopes(["cart:read"], "cart:read orders:read")).toBeNull();
    expect(narrowScopes(["cart:read"], null)).toEqual(["cart:read"]);
  });
});

describe("PKCE", () => {
  const verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
  it("matches the RFC 7636 example", () => {
    expect(s256(verifier)).toBe("E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
    expect(pkceMatches(verifier, "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM")).toBe(true);
  });
  it("refuses wrong, short or odd verifiers", () => {
    expect(pkceMatches(verifier.replace("d", "e"), s256(verifier))).toBe(false);
    expect(pkceMatches("short", s256("short"))).toBe(false);
    expect(pkceMatches(`${verifier}!`, s256(`${verifier}!`))).toBe(false);
    expect(pkceMatches(null, s256(verifier))).toBe(false);
  });
  it("accepts only S256-shaped challenges", () => {
    expect(validChallenge(s256(verifier))).toBe(true);
    expect(validChallenge("plain-challenge")).toBe(false);
  });
  it("hashes tokens case-sensitively", () => {
    expect(tokenHash("mac_at_Abc")).not.toBe(tokenHash("mac_at_abc"));
  });
});

describe("MCP resources", () => {
  it("knows every MCP address and its family", () => {
    expect(mcpResource(`${ORIGIN}/mcp`, ORIGIN)).toEqual({ resource: `${ORIGIN}/mcp`, family: `${ORIGIN}/mcp`, shop: null, secure: false });
    expect(mcpResource(`${ORIGIN}/mcp/secure/`, ORIGIN)).toMatchObject({ resource: `${ORIGIN}/mcp/secure`, family: `${ORIGIN}/mcp`, secure: true });
    expect(mcpResource(`${ORIGIN}/mcp/store/shop-a.myshopify.com`, ORIGIN)).toMatchObject({ family: `${ORIGIN}/mcp/store/shop-a.myshopify.com`, shop: "shop-a.myshopify.com" });
  });
  it("refuses other origins, other paths and query strings", () => {
    expect(mcpResource("https://evil.example/mcp", ORIGIN)).toBeNull();
    expect(mcpResource(`${ORIGIN}/oauth/token`, ORIGIN)).toBeNull();
    expect(mcpResource(`${ORIGIN}/mcp?x=1`, ORIGIN)).toBeNull();
    expect(mcpResource("not a url", ORIGIN)).toBeNull();
  });
  it("a token for /mcp also works on /mcp/secure, never on a store's address", () => {
    const secure = mcpResource(`${ORIGIN}/mcp/secure`, ORIGIN)!;
    const store = mcpResource(`${ORIGIN}/mcp/store/shop-a.myshopify.com`, ORIGIN)!;
    expect(sameFamily(`${ORIGIN}/mcp`, secure, ORIGIN)).toBe(true);
    expect(sameFamily(`${ORIGIN}/mcp`, store, ORIGIN)).toBe(false);
    expect(sameFamily(`${ORIGIN}/mcp/store/shop-b.myshopify.com`, store, ORIGIN)).toBe(false);
  });
  it("uses the public origin, not the address the request came in on", () => {
    expect(resourceForRequest("http://localhost:3000/mcp/store/shop-a.myshopify.com", ORIGIN)?.resource).toBe(`${ORIGIN}/mcp/store/shop-a.myshopify.com`);
  });
  it("puts the resource path after the well-known part (RFC 9728)", () => {
    expect(protectedResourceMetadataUrl(mcpResource(`${ORIGIN}/mcp/secure`, ORIGIN)!, ORIGIN)).toBe(`${ORIGIN}/.well-known/oauth-protected-resource/mcp/secure`);
  });
});

describe("redirect URIs", () => {
  it("accepts https, localhost http and reverse-domain app schemes", () => {
    expect(redirectUriProblem("https://chatgpt.com/connector_platform_oauth_redirect")).toBeNull();
    expect(redirectUriProblem("http://127.0.0.1:33418/callback")).toBeNull();
    expect(redirectUriProblem("com.example.app:/oauth")).toBeNull();
  });
  it("refuses plain http, fragments, script schemes and bare custom schemes", () => {
    expect(redirectUriProblem("http://evil.example/cb")).toMatch(/localhost/);
    expect(redirectUriProblem("https://a.example/cb#x")).toMatch(/fragment/);
    expect(redirectUriProblem("javascript:alert(1)")).toMatch(/not allowed/);
    expect(redirectUriProblem("myapp:/cb")).toMatch(/reverse domain/);
    expect(redirectUriProblem(42)).not.toBeNull();
  });
  it("matches exactly, except the port of a loopback address", () => {
    const reg = ["https://claude.ai/api/mcp/auth_callback", "http://127.0.0.1/callback"];
    expect(redirectUriMatches(reg, "https://claude.ai/api/mcp/auth_callback")).toBe(true);
    expect(redirectUriMatches(reg, "https://claude.ai/api/mcp/auth_callback/")).toBe(false);
    expect(redirectUriMatches(reg, "http://127.0.0.1:51234/callback")).toBe(true);
    expect(redirectUriMatches(reg, "http://127.0.0.1:51234/other")).toBe(false);
    expect(redirectUriMatches(reg, null)).toBe(false);
  });
  it("adds code, state and iss to the redirect", () => {
    const u = new URL(redirectWith("https://a.example/cb?x=1", { code: "c1", state: "s1", iss: ORIGIN, empty: null }));
    expect(Object.fromEntries(u.searchParams)).toEqual({ x: "1", code: "c1", state: "s1", iss: ORIGIN });
  });
});

describe("clients", () => {
  it("registers public clients only", () => {
    const c = parseRegistration({ client_name: "Claude", redirect_uris: ["https://claude.ai/api/mcp/auth_callback"], token_endpoint_auth_method: "none" });
    expect(c).toMatchObject({ name: "Claude", redirectUris: ["https://claude.ai/api/mcp/auth_callback"] });
    expect(() => parseRegistration({ redirect_uris: ["https://a.example/cb"], token_endpoint_auth_method: "client_secret_basic" })).toThrow(ClientMetadataError);
    expect(() => parseRegistration({ redirect_uris: [] })).toThrow(/at least one/);
    expect(() => parseRegistration({ redirect_uris: ["https://a.example/cb"], grant_types: ["client_credentials"] })).toThrow(/authorization_code/);
  });
  it("cleans client names (they are shown on the consent page)", () => {
    expect(parseRegistration({ client_name: "<b>Evil</b>\u0000", redirect_uris: ["https://a.example/cb"] }).name).toBe("bEvil/b");
  });
  it("accepts a metadata document only when its client_id is its own URL", () => {
    const id = "https://chatgpt.com/oauth/client.json";
    expect(isMetadataClientId(id)).toBe(true);
    expect(isMetadataClientId("https://chatgpt.com/")).toBe(false);
    expect(isMetadataClientId("http://chatgpt.com/oauth/client.json")).toBe(false);
    const doc = { client_id: id, client_name: "ChatGPT", redirect_uris: ["https://chatgpt.com/connector_platform_oauth_redirect"], token_endpoint_auth_methods_supported: ["none", "private_key_jwt"] };
    expect(parseMetadataDocument(id, doc).name).toBe("ChatGPT");
    expect(() => parseMetadataDocument(id, { ...doc, client_id: "https://evil.example/client.json" })).toThrow(/equal its URL/);
  });
  it("recognises AI platforms by their addresses", () => {
    expect(platformOf(["https://chatgpt.com/connector_platform_oauth_redirect"])).toBe("CHATGPT");
    expect(platformOf(["https://claude.ai/api/mcp/auth_callback"])).toBe("CLAUDE");
    expect(platformOf(["http://127.0.0.1:3000/cb"])).toBe("OTHER");
    expect(platformOf(["https://evilchatgpt.com/cb"])).toBe("OTHER");
  });
  it("never fetches client documents from private addresses", () => {
    for (const ip of ["127.0.0.1", "10.1.2.3", "172.16.0.1", "192.168.1.1", "169.254.169.254", "::1", "fd00::1", "::ffff:10.0.0.1", "0.0.0.0"]) {
      expect(isPrivateAddress(ip)).toBe(true);
    }
    for (const ip of ["8.8.8.8", "104.18.32.1", "2606:4700::1111"]) expect(isPrivateAddress(ip)).toBe(false);
  });
});

describe("metadata and headers", () => {
  it("publishes the server metadata AI apps need", () => {
    const m = authorizationServerMetadata(ORIGIN);
    expect(m).toMatchObject({
      issuer: ORIGIN,
      authorization_endpoint: `${ORIGIN}/oauth/authorize`,
      token_endpoint: `${ORIGIN}/oauth/token`,
      registration_endpoint: `${ORIGIN}/oauth/register`,
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      client_id_metadata_document_supported: true,
      authorization_response_iss_parameter_supported: true,
    });
    const r = protectedResourceMetadata(mcpResource(`${ORIGIN}/mcp/store/shop-a.myshopify.com`, ORIGIN)!, ORIGIN);
    expect(r).toMatchObject({ resource: `${ORIGIN}/mcp/store/shop-a.myshopify.com`, authorization_servers: [ORIGIN] });
  });
  it("builds WWW-Authenticate values", () => {
    expect(wwwAuthenticate(`${ORIGIN}/.well-known/oauth-protected-resource/mcp`)).toBe(`Bearer resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp"`);
    expect(wwwAuthenticate("u", { error: "insufficient_scope", description: 'Log "in"', scope: ["cart:write"] })).toBe(
      'Bearer resource_metadata="u", scope="cart:write", error="insufficient_scope", error_description="Log in"',
    );
  });
  it("reads bearer tokens", () => {
    expect(bearerToken(null)).toBeNull();
    expect(bearerToken("Bearer mac_at_abc-DEF_1")).toBe("mac_at_abc-DEF_1");
    expect(bearerToken("Basic abc")).toBe("");
    expect(bearerToken("Bearer a b")).toBe("");
  });
});
