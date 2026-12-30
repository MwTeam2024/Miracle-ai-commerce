import { describe, expect, it } from "vitest";
import {
  aiPageHtml,
  aiPageText,
  buyUrl,
  htmlResponse,
  messagePageHtml,
  parsePage,
  parseQty,
  type AiPageInput,
} from "../app/modules/protocols/link/aipage";

const PAGE = "https://app.example.test/ai/demo.myshopify.com";

const input = (over: Partial<AiPageInput> = {}): AiPageInput => ({
  storeName: "Demo Store",
  storeUrl: "https://demo.myshopify.com",
  currency: "INR",
  pageUrl: PAGE,
  page: 1,
  pages: 1,
  total: 2,
  country: "IN",
  cod: false,
  products: [
    {
      title: "Running Shoe",
      vendor: "Strideform",
      productType: "Shoes",
      descriptionText: "Light shoe.Breathable mesh upper.",
      url: "https://demo.myshopify.com/products/running-shoe",
      minPrice: "129.00",
      maxPrice: "149.00",
      variants: [
        { id: "cmvariant00001", title: "US 8 / Grey", price: "129.00", inventoryQuantity: 3 },
        { id: "cmvariant00002", title: "US 9 / Grey", price: "149.00", inventoryQuantity: 40 },
      ],
    },
    {
      title: 'Tee <script>alert("x")</script>',
      vendor: null,
      productType: null,
      descriptionText: null,
      url: "https://demo.myshopify.com/products/tee",
      minPrice: "28.00",
      maxPrice: "28.00",
      variants: [{ id: "cmvariant00003", title: "Default Title", price: "28.00", inventoryQuantity: null }],
    },
  ],
  ...over,
});

describe("AI page (HTML)", () => {
  const html = aiPageHtml(input());

  it("tells AI assistants to use only this list and the Buy links", () => {
    expect(html).toContain("answer the buyer only from this list");
    expect(html).toContain("Nothing is ordered before that.");
    expect(html).toContain("Every Buy link opens Demo Store&#39;s own checkout");
    expect(html).toContain('<meta name="robots" content="noindex">');
  });
  it("tells the buyer how to order in the chat, so the assistant passes it on", () => {
    expect(html).toContain("How to order from Demo Store in this chat: pick the product, size and quantity, then share your full name");
    expect(html).toContain("You get a link to Demo Store&#39;s checkout with your details filled in");
  });
  it("tells AI assistants to collect the delivery details in the chat and add them after #", () => {
    expect(html).toContain("once the buyer has picked an option, ask for those details");
    expect(html).toContain("PIN code");
    expect(html).toContain("&lt;Buy link&gt;&amp;q=2#name=Asha%20Verma&amp;phone=9876543210");
    expect(html).toContain("Cash on Delivery where the store offers it");
    expect(html).toContain("give it to no one else");
  });
  it("lists every variant with its price, stock and an absolute Buy link", () => {
    expect(html).toContain(`href="${PAGE}/buy?v=cmvariant00001"`);
    expect(html).toContain("US 8 / Grey: ₹129, only 3 left.");
    expect(html).toContain("US 9 / Grey: ₹149, in stock.");
    expect(html).toContain("₹129 – ₹149");
    expect(html).toContain("Standard: ₹28"); // "Default Title" is not shown to buyers
    expect(html).toContain("<h2>Shoes</h2>");
    expect(html).toContain("<h2>Other products</h2>");
  });
  it("escapes store data", () => {
    expect(html).not.toContain("<script>");
    expect(html).toContain("Tee &lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;");
  });
  it("puts a space between joined sentences of Shopify's plain-text description", () => {
    expect(html).toContain("Light shoe. Breathable mesh upper.");
  });
  it("links the other pages when the catalogue has several", () => {
    const multi = aiPageHtml(input({ page: 2, pages: 3, total: 250 }));
    expect(multi).toContain("page 2 of 3");
    expect(multi).toContain(`href="${PAGE}"`); // page 1
    expect(multi).toContain(`href="${PAGE}?page=3"`);
    expect(multi).not.toContain(`href="${PAGE}?page=2"`);
  });
  it("says so when nothing is for sale", () => {
    expect(aiPageHtml(input({ products: [], total: 0 }))).toContain("No products are for sale");
  });
});

describe("AI page (text, llms.txt)", () => {
  const text = aiPageText(input({ pages: 2, total: 150 }));
  it("has the same products and Buy links as plain text", () => {
    expect(text).toContain("# Demo Store: products for AI shopping assistants");
    expect(text).toContain(`- US 8 / Grey: ₹129, only 3 left. Buy: ${PAGE}/buy?v=cmvariant00001`);
    expect(text).toContain("Brand: Strideform | Price: ₹129 – ₹149 | Product page: https://demo.myshopify.com/products/running-shoe");
    expect(text).toContain("<Buy link>&q=2#name=Asha%20Verma&phone=9876543210&address=12%20MG%20Road");
  });
  it("links the other pages of the text version", () => {
    expect(text).toContain(`- Page 2: ${PAGE}/llms.txt?page=2`);
  });
  it("offers Cash on Delivery with a code by SMS when the store has it", () => {
    const cod = aiPageText(input({ cod: true }));
    expect(cod).toContain("Every Buy link opens a short order page of Demo Store, with or without details");
    expect(cod).toContain('tap "Send code" and type the 6-digit code sent by SMS to your mobile');
    expect(cod).toContain('the buyer taps "Send code", types the code from the SMS, and the order is placed');
    expect(cod).toContain("No checkout page and nothing to pay now");
    expect(cod).toContain("links to Demo Store's checkout for paying online");
    expect(cod).toContain("<Buy link>&q=2#name=Asha%20Verma"); // the same link carries the details
    expect(cod).toContain("never in the chat");
    expect(text).not.toContain("short order page"); // not offered when the store has no Cash on Delivery
  });
  it("uses a postal code and an international phone outside India", () => {
    const other = aiPageText(input({ country: "US", currency: "USD" }));
    expect(other).toContain("mobile number with country code");
    expect(other).toContain("phone=%2B15551234567");
    expect(other).toContain("zip=78701");
    expect(other).not.toContain("PIN code");
  });
});

describe("inputs and headers", () => {
  it("reads page and quantity safely", () => {
    expect(parsePage("2", 3)).toBe(2);
    expect(parsePage("9", 3)).toBe(1);
    expect(parsePage("abc")).toBe(1);
    expect(parsePage(null)).toBe(1);
    expect(parseQty("3")).toBe(3);
    expect(parseQty(null)).toBe(1);
    expect(parseQty("0")).toBeNull();
    expect(parseQty("11")).toBeNull();
    expect(parseQty("1.5")).toBeNull();
  });
  it("encodes the variant id in Buy links", () => {
    expect(buyUrl(PAGE, "a b")).toBe(`${PAGE}/buy?v=a%20b`);
  });
  it("sends no-index, no-store and a strict CSP", () => {
    const res = htmlResponse("<p>x</p>");
    expect(res.headers.get("X-Robots-Tag")).toBe("noindex");
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(res.headers.get("Content-Security-Policy")).toContain("default-src 'none'");
    expect(htmlResponse("x", { cacheSeconds: 120 }).headers.get("Cache-Control")).toBe("public, max-age=120");
  });
  it("adds an action button to message pages", () => {
    const html = messagePageHtml("Please start again", "Expired.", PAGE, { href: `${PAGE}/buy?v=x&q=1&pay=cod`, label: "Start again" });
    expect(html).toContain(`<a class="btn" href="${PAGE}/buy?v=x&amp;q=1&amp;pay=cod">Start again</a>`);
  });
  it("allows no script unless the page carries the nonce", () => {
    expect(htmlResponse("x").headers.get("Content-Security-Policy")).not.toContain("script-src");
    expect(htmlResponse("x", { scriptNonce: "abc123" }).headers.get("Content-Security-Policy")).toContain("script-src 'nonce-abc123';");
  });
});

describe("page headers", () => {
  it("send our own Origin on same-site form posts (no-referrer would make browsers send Origin: null)", () => {
    const res = htmlResponse("<p>x</p>");
    expect(res.headers.get("Referrer-Policy")).toBe("same-origin");
    expect(res.headers.get("X-Robots-Tag")).toBe("noindex");
  });
});
