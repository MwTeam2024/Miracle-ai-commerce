import { describe, expect, it } from "vitest";
import {
  codPageHtml,
  codSmsText,
  COD_TAGS,
  isCodGateway,
  isTokenShape,
  tokenHash,
  type CodPageInput,
} from "../app/modules/commerce/cod-verify";

const page = (over: Partial<CodPageInput> = {}): CodPageInput => ({
  storeName: "Miracle <Store>",
  orderName: "#1001",
  totalText: "₹18",
  items: [{ title: "Cleanser (150 ml)", quantity: 1 }],
  phoneMasked: "+91 ******3210",
  status: "PENDING",
  actionUrl: "/cod/abc",
  ...over,
});

describe("COD order confirmation", () => {
  it("recognises Shopify's Cash on Delivery payment method only", () => {
    expect(isCodGateway(["Cash on Delivery (COD)"])).toBe(true);
    expect(isCodGateway(["cash on delivery"])).toBe(true);
    expect(isCodGateway(["COD"])).toBe(true);
    expect(isCodGateway(["manual", "shopify_payments", "bogus"])).toBe(false);
    expect(isCodGateway(["Recode payments"])).toBe(false);
    expect(isCodGateway([null])).toBe(false);
    expect(isCodGateway(undefined)).toBe(false);
  });

  it("stores only a hash of the link token and accepts only well-formed tokens", () => {
    const token = "a".repeat(32);
    expect(tokenHash(token)).toMatch(/^[0-9a-f]{64}$/);
    expect(tokenHash(token)).not.toContain(token);
    expect(tokenHash(token)).toBe(tokenHash(token));
    expect(isTokenShape(token)).toBe(true);
    expect(isTokenShape("short")).toBe(false);
    expect(isTokenShape(`${"a".repeat(31)}/`)).toBe(false);
  });

  it("asks a pending buyer to confirm or cancel, with escaped store data", () => {
    const html = codPageHtml(page());
    expect(html).toContain('name="decision" value="confirm"');
    expect(html).toContain('name="decision" value="decline"');
    expect(html).toContain("Miracle &lt;Store&gt;");
    expect(html).not.toContain("<Store>");
    expect(html).toContain("Cleanser (150 ml) × 1");
  });

  it("shows the result without buttons once decided or expired", () => {
    for (const status of ["CONFIRMED", "DECLINED", "EXPIRED"] as const) {
      const html = codPageHtml(page({ status }));
      expect(html).not.toContain("<form");
    }
    expect(codPageHtml(page({ status: "CONFIRMED" }))).toContain(
      "Order confirmed",
    );
    expect(codPageHtml(page({ status: "EXPIRED" }))).toContain("expired");
  });

  it("puts the order, total and link in the SMS", () => {
    const text = codSmsText({
      storeName: "Store",
      orderName: "#1001",
      totalText: "₹18",
      link: "https://x.test/cod/t",
      hours: 24,
    });
    expect(text).toContain("#1001");
    expect(text).toContain("₹18");
    expect(text).toContain("https://x.test/cod/t");
    expect(text).toContain("24 hours");
  });

  it("uses Shopify tags that fit the 40-character limit", () => {
    for (const t of Object.values(COD_TAGS))
      expect(t.length).toBeLessThanOrEqual(40);
  });
});
