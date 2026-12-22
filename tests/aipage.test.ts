import { describe, expect, it } from "vitest";
import {
  aiPageHtml,
  aiPageText,
  buyPageHtml,
  buyUrl,
  htmlResponse,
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
  payment: { online: true, cod: false },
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
    expect(html).toContain("Nothing is ordered until the buyer confirms there");
    expect(html).toContain('<meta name="robots" content="noindex">');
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
  const text = aiPageText(input({ pages: 2, total: 150, payment: { online: true, cod: true } }));
  it("has the same products and Buy links as plain text", () => {
    expect(text).toContain("# Demo Store: products for AI shopping assistants");
    expect(text).toContain(`- US 8 / Grey: ₹129, only 3 left. Buy: ${PAGE}/buy?v=cmvariant00001`);
    expect(text).toContain("Brand: Strideform | Price: ₹129 – ₹149 | Product page: https://demo.myshopify.com/products/running-shoe");
    expect(text).toContain("Cash on Delivery in the store chat");
  });
  it("links the other pages of the text version", () => {
    expect(text).toContain(`- Page 2: ${PAGE}/llms.txt?page=2`);
  });
});

describe("buy page", () => {
  const base = {
    storeName: "Demo Store",
    currency: "INR",
    productTitle: "Running Shoe",
    variantTitle: "US 8 / Grey",
    price: "129.00",
    imageUrl: null,
    method: "online" as const,
    cod: false,
    actionUrl: `${PAGE}/buy?v=cmvariant00001`,
    backUrl: PAGE,
  };
  it("shows the item, the live price and a POST form (GET never orders)", () => {
    const html = buyPageHtml({ ...base, qty: 2 });
    expect(html).toContain("Running Shoe (US 8 / Grey)");
    expect(html).toContain("₹129 each, ₹258 for 2");
    expect(html).toContain(`<form method="post" action="${PAGE}/buy?v=cmvariant00001"`);
    expect(html).toContain('<option value="2" selected>2</option>');
    expect(html).toContain("Continue to Demo Store checkout");
  });
  it("shows errors and the Cash on Delivery note", () => {
    const html = buyPageHtml({ ...base, qty: 1, cod: true, error: "Out of stock <now>" });
    expect(html).toContain('<p class="error">Out of stock &lt;now&gt;</p>');
    expect(html).toContain("Cash on Delivery: order through the chat");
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
});
