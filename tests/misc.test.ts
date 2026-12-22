import { afterEach, describe, expect, it } from "vitest";
import { resetEnvForTests } from "../app/env.server";
import { billingStatusOf } from "../app/modules/billing/billing.server";
import { gatewayClient, jsonResponse, parseGatewayKeys } from "../app/modules/gateway/auth.server";
import { htmlToText, merchantPolicies, summarizePolicy } from "../app/modules/merchants/policies.server";
import { codeHash, codeMatches, newCode } from "../app/modules/payments/otp.server";
import { agentProfile, UCP_VERSION } from "../app/modules/protocols/ucp/client.server";
import { appProxyClientIp, clientIp, hit, hitAll } from "../app/modules/security/rate-limit.server";

const KEY_A = "a".repeat(40);
const KEY_B = "b".repeat(40);

describe("gateway API keys", () => {
  afterEach(() => {
    process.env.GATEWAY_API_KEYS = "";
    resetEnvForTests();
  });

  it("parses name:key pairs and refuses short keys or bad names", () => {
    expect(parseGatewayKeys(`whatsapp:${KEY_A}, partner:${KEY_B}`).map((k) => k.name)).toEqual(["whatsapp", "partner"]);
    expect(parseGatewayKeys(undefined)).toEqual([]);
    expect(() => parseGatewayKeys("whatsapp:short")).toThrow(/32 characters/);
    expect(() => parseGatewayKeys(`bad name:${KEY_A}`)).toThrow();
    expect(() => parseGatewayKeys(KEY_A)).toThrow();
  });

  it("identifies the caller by bearer key", () => {
    process.env.GATEWAY_API_KEYS = `whatsapp:${KEY_A},partner:${KEY_B}`;
    resetEnvForTests();
    const req = (auth?: string) => new Request("https://app.example.test/api/v1/tools", { headers: auth ? { Authorization: auth } : {} });
    expect(gatewayClient(req(`Bearer ${KEY_B}`))).toBe("partner");
    expect(gatewayClient(req(`bearer ${KEY_A}`))).toBe("whatsapp");
    expect(gatewayClient(req(`Bearer ${KEY_A}x`))).toBeNull();
    expect(gatewayClient(req(KEY_A))).toBeNull();
    expect(gatewayClient(req())).toBeNull();
  });

  it("writes JSON with big integers as text and no caching", async () => {
    const res = jsonResponse({ id: 5123456789012345678n }, 201);
    expect(res.status).toBe(201);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.text()).toBe('{"id":"5123456789012345678"}');
  });
});

describe("store policies", () => {
  it("turns policy HTML into text", () => {
    const html = `<style>p{color:red}</style><h2>Returns</h2><p>Return within&nbsp;7 days &amp; get a refund.</p><ul><li>Unused</li><li>Tags &#x27;on&#39;</li></ul><script>alert(1)</script>&constructor;`;
    expect(htmlToText(html)).toBe("Returns\nReturn within 7 days & get a refund.\nUnused\nTags 'on'\n&constructor;");
  });

  it("summarises long text at a sentence end", () => {
    const text = `${"Returns are accepted within seven days of delivery. ".repeat(20)}`;
    const summary = summarizePolicy(text, 200);
    expect(summary.length).toBeLessThanOrEqual(202);
    expect(summary.endsWith(". …")).toBe(true);
    expect(summarizePolicy("Short policy.", 200)).toBe("Short policy.");
  });

  it("keeps only the merchant's own notes when Shopify policies are synced again", () => {
    const stored = [
      { type: "REFUND_POLICY", title: "Refund", url: null, summary: "x", source: "shopify" },
      { type: "NOTE", title: "Delivery", url: null, summary: "We ship in 2 days", source: "merchant" },
      null,
    ];
    expect(merchantPolicies(stored).map((p) => p.title)).toEqual(["Delivery"]);
    expect(merchantPolicies("nope")).toEqual([]);
  });
});

describe("billing status", () => {
  it.each([
    ["active", "ACTIVE"],
    ["ACCEPTED", "PENDING"],
    ["CANCELLED", "CANCELLED"],
    ["FROZEN", "FROZEN"],
    ["constructor", "PENDING"],
    [null, "PENDING"],
  ])("%s → %s", (input, status) => expect(billingStatusOf(input)).toBe(status));
});

describe("COD one-time codes", () => {
  it("makes 6-digit codes", () => {
    for (let i = 0; i < 20; i++) expect(newCode()).toMatch(/^\d{6}$/);
  });

  it("matches a code only for its own checkout", () => {
    const stored = codeHash("chk_1", "123456");
    expect(codeMatches("chk_1", "123456", stored)).toBe(true);
    expect(codeMatches("chk_1", "654321", stored)).toBe(false);
    expect(codeMatches("chk_2", "123456", stored)).toBe(false);
    expect(codeMatches("chk_1", "12345", codeHash("chk_1", "12345"))).toBe(false);
    expect(codeMatches("chk_1", "123456", null)).toBe(false);
  });
});

describe("rate limits", () => {
  it("allows up to the limit in a window, then refuses with a retry time", async () => {
    const limit = { key: `test-${Math.random()}`, max: 3, windowSec: 60 };
    const results = [];
    for (let i = 0; i < 4; i++) results.push(await hit(limit));
    expect(results.map((r) => r.ok)).toEqual([true, true, true, false]);
    expect(results[3].retryAfterSec).toBeGreaterThan(0);
  });

  it("stops at the first limit that is over", async () => {
    const tight = { key: `tight-${Math.random()}`, max: 1, windowSec: 60 };
    const loose = { key: `loose-${Math.random()}`, max: 100, windowSec: 60 };
    expect((await hitAll([loose, tight])).ok).toBe(true);
    expect((await hitAll([loose, tight])).ok).toBe(false);
  });

  it("reads the client address only from the proxy's header in production", () => {
    const req = (h: Record<string, string>) => new Request("https://app.example.test/mcp", { headers: h });
    expect(clientIp(req({ "x-real-ip": "203.0.113.7", "x-forwarded-for": "198.51.100.1" }))).toBe("203.0.113.7");
    // Development (tests run as non-production): Cloudflare tunnel headers are accepted too.
    expect(clientIp(req({ "cf-connecting-ip": "198.51.100.2" }))).toBe("198.51.100.2");
    process.env.NODE_ENV = "production";
    resetEnvForTests();
    try {
      expect(clientIp(req({ "x-forwarded-for": "198.51.100.1" }))).toBe("unknown");
    } finally {
      process.env.NODE_ENV = "test";
      resetEnvForTests();
    }
  });

  it("takes the buyer address that Shopify puts first on app proxy requests", () => {
    const req = (h: Record<string, string>) => new Request("https://app.example.test/proxy/chat", { headers: h });
    expect(appProxyClientIp(req({ "x-forwarded-for": "198.51.100.9, 23.227.38.1", "x-real-ip": "23.227.38.1" }))).toBe("198.51.100.9");
    expect(appProxyClientIp(req({ "x-real-ip": "23.227.38.1" }))).toBe("23.227.38.1");
  });
});

describe("UCP agent profile", () => {
  it("declares the shopping service over MCP and no payment handlers", () => {
    const p = agentProfile().ucp;
    expect(p.version).toBe(UCP_VERSION);
    expect(p.services["dev.ucp.shopping"][0].transport).toBe("mcp");
    expect(Object.keys(p.capabilities)).toContain("dev.ucp.shopping.checkout");
    expect(p.payment_handlers).toEqual({});
  });
});
