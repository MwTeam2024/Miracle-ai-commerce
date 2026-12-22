import { afterEach, describe, expect, it, vi } from "vitest";
import {
  FORWARD_JS,
  checkoutConfig,
  forwardPageHtml,
  scriptJson,
  sourceOf,
  trustedPermalink,
  type ForwardConfig,
} from "../app/modules/protocols/link/checkout-link";
import { discoverUcp } from "../app/modules/protocols/ucp/client.server";

// The browser part is plain JavaScript text: run that same text here.
const checkoutTarget = new Function(
  `${FORWARD_JS}; return checkoutTarget;`,
)() as (cfg: ForwardConfig, hash: string) => string;

const BUY = checkoutConfig({
  permalink: "https://demo.myshopify.com/buy",
  ucpVersion: "2026-08-25",
  shopDomain: "demo.myshopify.com",
  variantId: "4567",
  qty: 2,
  country: "IN",
  source: "chatgpt.com",
});
const BASE =
  "https://demo.myshopify.com/buy/4567:2?ucp/version=2026-08-25&context/address_country=IN&attribution/utm_source=chatgpt.com&attribution/utm_medium=ai_page";
const DEST = "fulfillment/methods/0/destinations/0/";

describe("store checkout link", () => {
  it("points at the store's /buy permalink with the item, quantity, country and source", () => {
    expect(BUY.base).toBe(BASE);
  });

  it("falls back to the legacy cart permalink when the store has no /buy", () => {
    const cart = checkoutConfig({
      permalink: null,
      ucpVersion: null,
      shopDomain: "demo.myshopify.com",
      variantId: "4567",
      qty: 1,
      country: "IN",
      source: "ai_assistant",
    });
    expect(cart.base).toBe(
      "https://demo.myshopify.com/cart/4567:1?ref=ai_assistant",
    );
    expect(cart.countryParam).toBe("India");
  });

  it("accepts only Shopify's numeric variant id", () => {
    expect(() =>
      checkoutConfig({
        ...{
          permalink: null,
          ucpVersion: null,
          shopDomain: "d.myshopify.com",
          qty: 1,
          country: null,
          source: "x",
        },
        variantId: "cmabc",
      }),
    ).toThrow();
  });

  it("trusts the /buy endpoint only on the store's own https domains", () => {
    const domains = ["demo.myshopify.com", "demo.in", null];
    expect(trustedPermalink("https://demo.myshopify.com/buy", domains)).toBe(
      "https://demo.myshopify.com/buy",
    );
    expect(trustedPermalink("https://DEMO.in/buy/", domains)).toBe(
      "https://demo.in/buy",
    );
    expect(trustedPermalink("https://evil.example/buy", domains)).toBeNull();
    expect(
      trustedPermalink("http://demo.myshopify.com/buy", domains),
    ).toBeNull();
    expect(
      trustedPermalink("https://demo.myshopify.com/buy?x=1", domains),
    ).toBeNull();
    expect(
      trustedPermalink("https://demo.myshopify.com:8443/buy", domains),
    ).toBeNull();
    expect(trustedPermalink("not a url", domains)).toBeNull();
    expect(trustedPermalink(null, domains)).toBeNull();
  });

  it("keeps a clean utm_source and labels the rest", () => {
    expect(sourceOf("chatgpt.com")).toBe("chatgpt.com");
    expect(sourceOf("ChatGPT.com")).toBe("chatgpt.com");
    expect(sourceOf("a b")).toBe("ai_assistant");
    expect(sourceOf(null)).toBe("ai_assistant");
  });
});

describe("details from the chat (browser part)", () => {
  it("fills every detail into the store's checkout link", () => {
    const hash =
      "#name=Asha%20Rani%20Verma&phone=%2B91%2098765%2043210&address=12%20MG%20Road%2C%20Shivaji%20Nagar&city=Pune&state=maharashtra&pin=411%20005&email=asha%40example.com";
    expect(checkoutTarget(BUY, hash)).toBe(
      BASE +
        "&fulfillment/methods/0/type=shipping" +
        "&buyer/email=asha%40example.com" +
        "&buyer/phone_number=%2B919876543210" +
        `&${DEST}phone_number=%2B919876543210` +
        `&${DEST}first_name=Asha` +
        `&${DEST}last_name=Rani%20Verma` +
        `&${DEST}street_address=12%20MG%20Road%2C%20Shivaji%20Nagar` +
        `&${DEST}address_locality=Pune` +
        `&${DEST}address_region=MH` +
        `&${DEST}postal_code=411005` +
        `&${DEST}address_country=IN`,
    );
  });

  it("sends the plain link when the chat gave no details", () => {
    expect(checkoutTarget(BUY, "")).toBe(BASE);
    expect(checkoutTarget(BUY, "#")).toBe(BASE);
    expect(checkoutTarget(BUY, "#utm_source=chatgpt.com")).toBe(BASE);
  });

  it("leaves out values that do not look right, so the buyer types them at checkout", () => {
    const url = checkoutTarget(
      BUY,
      "#name=Asha&phone=12345&email=not-an-email&state=Somewhere&city=Pune",
    );
    expect(url).not.toContain("phone_number");
    expect(url).not.toContain("buyer/email");
    expect(url).toContain(`${DEST}last_name=Asha`); // one word: Shopify asks for the last name
    expect(url).not.toContain("first_name");
    expect(url).toContain(`${DEST}address_region=Somewhere`);
  });

  it("reads Indian mobile numbers in their usual forms", () => {
    for (const phone of [
      "9876543210",
      "09876543210",
      "919876543210",
      "%2B91-98765-43210",
    ]) {
      expect(checkoutTarget(BUY, `#phone=${phone}`)).toContain(
        "buyer/phone_number=%2B919876543210",
      );
    }
    expect(checkoutTarget(BUY, "#phone=5876543210")).not.toContain(
      "phone_number",
    ); // not a mobile number
  });

  it("takes + as a space, drops control characters and caps long values", () => {
    const url = checkoutTarget(
      BUY,
      `#name=Asha+Verma&city=Pu%0Ane&address=${"a".repeat(300)}`,
    );
    expect(url).toContain(`${DEST}first_name=Asha&${DEST}last_name=Verma`);
    expect(url).toContain(`${DEST}address_locality=Pu%20ne`);
    expect(url).toContain(`${DEST}street_address=${"a".repeat(120)}&`);
  });

  it("never writes a parameter twice", () => {
    const url = checkoutTarget(
      BUY,
      "#name=A%20B&name=C%20D&phone=9876543210&mobile=9123456789",
    );
    const keys = new URL(url).search
      .slice(1)
      .split("&")
      .map((p) => p.split("=")[0]);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("outside India keeps only international phone numbers and the state as written", () => {
    const us = checkoutConfig({
      permalink: "https://shop.example/buy",
      ucpVersion: null,
      shopDomain: "s.myshopify.com",
      variantId: "1",
      qty: 1,
      country: "US",
      source: "x",
    });
    expect(checkoutTarget(us, "#phone=5551234567")).not.toContain(
      "phone_number",
    );
    const url = checkoutTarget(
      us,
      "#phone=%2B1%20555%20123%204567&state=Texas&zip=78701",
    );
    expect(url).toContain("buyer/phone_number=%2B15551234567");
    expect(url).toContain(`${DEST}address_region=Texas`);
    expect(url).toContain(`${DEST}postal_code=78701`);
  });

  it("uses the legacy field names on the cart permalink", () => {
    const cart = checkoutConfig({
      permalink: null,
      ucpVersion: null,
      shopDomain: "demo.myshopify.com",
      variantId: "4567",
      qty: 1,
      country: "IN",
      source: "ai_assistant",
    });
    const url = checkoutTarget(
      cart,
      "#name=Asha%20Verma&state=Punjab&email=a%40b.in",
    );
    expect(url).toBe(
      "https://demo.myshopify.com/cart/4567:1?ref=ai_assistant" +
        "&checkout[email]=a%40b.in" +
        "&checkout[shipping_address][first_name]=Asha" +
        "&checkout[shipping_address][last_name]=Verma" +
        "&checkout[shipping_address][province]=PB" +
        "&checkout[shipping_address][country]=India",
    );
  });
});

describe("forwarding page", () => {
  const html = forwardPageHtml({
    storeName: "Demo <Store>",
    itemName: "Tee (M)",
    cfg: BUY,
    nonce: "n0nce",
  });
  const script =
    html.match(/<script nonce="n0nce">([\s\S]*?)<\/script>/)?.[1] ?? "";

  it("escapes store data and offers the plain link as a fallback", () => {
    expect(html).toContain("Opening Demo &lt;Store&gt; checkout");
    expect(html).toContain(`href="${BASE.replace(/&/g, "&amp;")}"`);
    expect(script).not.toBe("");
  });

  it("forwards the buyer with the details from the part after #", () => {
    const replace = vi.fn();
    const go = { href: "" };
    new Function("location", "document", script)(
      { hash: "#name=Asha%20Verma&pin=411005", replace },
      { getElementById: () => go },
    );
    expect(replace).toHaveBeenCalledOnce();
    const url = replace.mock.calls[0][0] as string;
    expect(url.startsWith(BASE)).toBe(true);
    expect(url).toContain(`${DEST}postal_code=411005`);
    expect(go.href).toBe(url);
  });

  it("cannot be broken out of by data in the config", () => {
    expect(
      scriptJson({ a: "</script><script>alert(1)</script>" }),
    ).not.toContain("</script>");
    const evil = forwardPageHtml({
      storeName: "S",
      itemName: "I",
      cfg: { ...BUY, base: "https://x/</script>" },
      nonce: "n",
    });
    expect(evil.match(/<\/script>/g)).toHaveLength(1);
  });
});

describe("UCP discovery", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("reads the /buy endpoint from the store's profile", async () => {
    const profile = {
      ucp: {
        version: "2026-08-25",
        services: {
          "dev.ucp.shopping": [
            {
              transport: "mcp",
              endpoint: "https://demo.myshopify.com/api/ucp/mcp",
            },
          ],
        },
        capabilities: {
          "dev.ucp.shopping.permalink": [
            {
              version: "2026-08-25",
              config: { endpoint: "https://demo.myshopify.com/buy" },
            },
          ],
        },
      },
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify(profile), { status: 200 })),
    );
    const d = await discoverUcp("demo.myshopify.com", 1000);
    expect(d.permalinkEndpoint).toBe("https://demo.myshopify.com/buy");
    expect(d.version).toBe("2026-08-25");
  });

  it("reports no endpoint when the store does not list one", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(JSON.stringify({ ucp: { version: "2026-08-25" } }), {
            status: 200,
          }),
      ),
    );
    expect(
      (await discoverUcp("demo.myshopify.com", 1000)).permalinkEndpoint,
    ).toBeNull();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("nope", { status: 404 })),
    );
    expect(
      (await discoverUcp("demo.myshopify.com", 1000)).permalinkEndpoint,
    ).toBeNull();
  });
});
