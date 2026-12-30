import { afterEach, describe, expect, it } from "vitest";
import { apiUrl, authUrl, customerRedirectUri, env, mcpUrl, resetEnvForTests, sharedCookieDomain, siteUrl } from "../app/env.server";
import { buyerCookieName, ensureBrowserKey } from "../app/modules/customers/customer-login.server";
import { fromOurSite, sitePreflight, withSiteCors } from "../app/modules/oauth/origins.server";

// The plan's addresses: main site, auth., mcp. and api. subdomains (all optional; one host when unset).

const KEYS = ["SHOPIFY_APP_URL", "OAUTH_ISSUER", "MCP_SERVER_URL", "API_BASE_URL", "CUSTOMER_ACCOUNT_REDIRECT_URI"] as const;
const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));

function use(values: Partial<Record<(typeof KEYS)[number], string>>) {
  for (const k of KEYS) process.env[k] = values[k] ?? (k === "SHOPIFY_APP_URL" ? saved[k] : "");
  resetEnvForTests();
}

const SPLIT = {
  SHOPIFY_APP_URL: "https://miracle-ai-commerce.com",
  OAUTH_ISSUER: "https://auth.miracle-ai-commerce.com",
  MCP_SERVER_URL: "https://mcp.miracle-ai-commerce.com/",
  API_BASE_URL: "https://api.miracle-ai-commerce.com",
};

afterEach(() => {
  for (const k of KEYS) process.env[k] = saved[k];
  resetEnvForTests();
});

describe("sharedCookieDomain", () => {
  it("one host keeps a host-only cookie", () => {
    expect(sharedCookieDomain(["https://app.example.com", "https://app.example.com/x", ""])).toBeNull();
  });
  it("subdomains share their parent domain", () => {
    expect(sharedCookieDomain(["https://miracle-ai-commerce.com", "https://auth.miracle-ai-commerce.com", "https://api.miracle-ai-commerce.com"])).toBe("miracle-ai-commerce.com");
    expect(sharedCookieDomain(["https://shop.example.co.in", "https://auth.shop.example.co.in"])).toBe("shop.example.co.in");
  });
  it("refuses addresses that cannot share a cookie", () => {
    expect(() => sharedCookieDomain(["https://a.example.com", "https://b.example.net"])).toThrow(/not on one domain/);
    expect(() => sharedCookieDomain(["https://example.com", "https://10.0.0.5"])).toThrow(/cannot share/);
  });
});

describe("addresses from .env", () => {
  it("one host: everything on SHOPIFY_APP_URL", () => {
    use({});
    expect([siteUrl(), authUrl(), mcpUrl(), apiUrl()]).toEqual(Array(4).fill("https://app.example.test"));
    expect(customerRedirectUri()).toBe("https://app.example.test/api/commerce/customer/callback");
    expect(buyerCookieName()).toBe("__Host-mac_buyer");
  });

  it("the plan's subdomains", () => {
    use(SPLIT);
    expect(siteUrl()).toBe("https://miracle-ai-commerce.com");
    expect(authUrl()).toBe("https://auth.miracle-ai-commerce.com");
    expect(mcpUrl()).toBe("https://mcp.miracle-ai-commerce.com");
    expect(apiUrl()).toBe("https://api.miracle-ai-commerce.com");
    expect(customerRedirectUri()).toBe("https://auth.miracle-ai-commerce.com/api/commerce/customer/callback");
    expect(buyerCookieName()).toBe("__Secure-mac_buyer");
    const set = ensureBrowserKey(new Request("https://miracle-ai-commerce.com/stores/x/login")).setCookie!;
    expect(set).toMatch(/^__Secure-mac_buyer=[\w-]{32,}; Path=\/; HttpOnly; SameSite=Lax; Max-Age=\d+; Secure; Domain=miracle-ai-commerce.com$/);
  });

  it("refuses a path, another domain, or a wrong callback", () => {
    use({ OAUTH_ISSUER: "https://auth.example.test/oauth" });
    expect(() => env()).toThrow(/OAUTH_ISSUER/);
    use({ API_BASE_URL: "https://api.other-domain.com" });
    expect(() => env()).toThrow(/not on one domain/);
    use({ CUSTOMER_ACCOUNT_REDIRECT_URI: "https://app.example.test/callback" });
    expect(() => env()).toThrow(/CUSTOMER_ACCOUNT_REDIRECT_URI/);
  });
});

describe("our site calling the API on its own subdomain", () => {
  const req = (origin: string | null, method = "GET") =>
    new Request("https://api.miracle-ai-commerce.com/api/commerce/customer/me?store=x", { method, headers: origin ? { Origin: origin } : {} });

  it("allows the site with the cookie, nobody else", () => {
    use(SPLIT);
    const ok = withSiteCors(req("https://miracle-ai-commerce.com"), new Response("{}"));
    expect(ok.headers.get("access-control-allow-origin")).toBe("https://miracle-ai-commerce.com");
    expect(ok.headers.get("access-control-allow-credentials")).toBe("true");
    expect(withSiteCors(req("https://evil.example"), new Response("{}")).headers.get("access-control-allow-origin")).toBeNull();
    expect(fromOurSite(req("https://miracle-ai-commerce.com", "POST"))).toBe(true);
    expect(fromOurSite(req("https://evil.example", "POST"))).toBe(false);
    expect(sitePreflight(req("https://miracle-ai-commerce.com", "OPTIONS")).status).toBe(204);
    expect(sitePreflight(req("https://evil.example", "OPTIONS")).status).toBe(403);
  });

  it("trusts the browser's Sec-Fetch-Site for form posts from our own pages", () => {
    use(SPLIT);
    const post = (headers: Record<string, string>) => new Request("https://miracle-ai-commerce.com/stores/x/buy", { method: "POST", headers });
    // Origin "null" (strict referrer policy) or another address of ours: the browser says the post came from the same origin.
    expect(fromOurSite(post({ Origin: "null", "Sec-Fetch-Site": "same-origin" }))).toBe(true);
    expect(fromOurSite(post({ Origin: "https://tunnel.example", "Sec-Fetch-Site": "same-origin" }))).toBe(true);
    // Other sites, sandboxed frames and subdomains are refused.
    expect(fromOurSite(post({ Origin: "null", "Sec-Fetch-Site": "cross-site" }))).toBe(false);
    expect(fromOurSite(post({ Origin: "null" }))).toBe(false);
    expect(fromOurSite(post({ Origin: "https://evil.example", "Sec-Fetch-Site": "cross-site" }))).toBe(false);
    expect(fromOurSite(post({ Origin: "https://shop.miracle-ai-commerce.com", "Sec-Fetch-Site": "same-site" }))).toBe(false);
  });

  it("adds nothing when site and API are one host", () => {
    use({});
    const r = withSiteCors(new Request("https://app.example.test/api/commerce/customer/me", { headers: { Origin: "https://app.example.test" } }), new Response("{}"));
    expect(r.headers.get("access-control-allow-origin")).toBeNull();
  });
});
