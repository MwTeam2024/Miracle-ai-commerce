import { describe, expect, it } from "vitest";
import { formatMoney, sameMoney, toAmount } from "../app/modules/catalog/money";
import {
  buildSearchText,
  groupBulkLines,
  isOnOnlineStore,
  pickMetafields,
  toProductRow,
  toVariantRow,
  type AdminProduct,
  type AdminVariant,
} from "../app/modules/catalog/normalize";
import { detectIntent, looksHinglish, parseShopperQuery, stem } from "../app/modules/catalog/query";
import { buildSearchQuery } from "../app/modules/catalog/search.server";
import { gidToId, gidType, toGid } from "../app/modules/shopify/gid";

const product: AdminProduct = {
  id: "gid://shopify/Product/101",
  handle: "running-shoe",
  title: "Running Shoe",
  description: "Light running shoe with a breathable mesh upper.",
  productType: "Shoes",
  vendor: "Acme",
  tags: ["Sport", "hidden"],
  status: "ACTIVE",
  onlineStoreUrl: "https://shop.example/products/running-shoe",
  publishedAt: "2026-11-20T08:00:00Z",
  updatedAt: "2026-12-01T10:00:00Z",
  category: { fullName: "Apparel & Accessories > Shoes" },
  options: [{ name: "Size", optionValues: [{ name: "8" }, { name: "9" }] }],
  featuredMedia: { preview: { image: { url: "https://cdn.example/featured.jpg", altText: "Shoe" } } },
};

const variant = (n: number, price: string, available = true): AdminVariant => ({
  id: `gid://shopify/ProductVariant/${n}`,
  title: `Size ${n}`,
  sku: `SKU-${n}`,
  barcode: n === 1 ? "8901234567890" : null,
  price,
  compareAtPrice: null,
  availableForSale: available,
  inventoryQuantity: 5,
  inventoryPolicy: "DENY",
  taxable: true,
  position: n,
  selectedOptions: [{ name: "Size", value: String(n) }],
  inventoryItem: { id: `gid://shopify/InventoryItem/${n + 1000}`, requiresShipping: true },
});

describe("Shopify ids", () => {
  it("converts GIDs", () => {
    expect(gidToId("gid://shopify/Product/123")).toBe(123n);
    expect(gidType("gid://shopify/ProductVariant/9")).toBe("ProductVariant");
    expect(toGid("Product", 5n)).toBe("gid://shopify/Product/5");
    expect(() => gidToId("123")).toThrow();
  });
});

describe("product normalisation", () => {
  const rows = [toVariantRow(variant(1, "1999.00"), "INR"), toVariantRow(variant(2, "1499.00", false), "INR")];

  it("maps a variant", () => {
    expect(rows[0]).toMatchObject({
      shopifyVariantId: 1n,
      inventoryItemId: 1001n,
      sku: "SKU-1",
      barcode: "8901234567890",
      price: "1999.00",
      currency: "INR",
      availableForSale: true,
      requiresShipping: true,
      selectedOptions: [{ name: "Size", value: "1" }],
    });
    expect(rows[1].barcode).toBeNull();
  });

  it("maps a product with price range, stock, images, metafields and exclusion", () => {
    const row = toProductRow(product, rows, { currency: "INR", excludedTags: ["HIDDEN "] }, {
      media: [
        { id: "gid://shopify/MediaImage/1", image: { url: "https://cdn.example/1.jpg", altText: "Side" } },
        { id: "gid://shopify/MediaImage/2", image: null },
      ],
      metafields: [{ id: "gid://shopify/Metafield/1", namespace: "custom", key: "material", type: "single_line_text_field", value: "Mesh" }],
    });
    expect(row).toMatchObject({
      shopifyProductId: 101n,
      status: "ACTIVE",
      publishedOnline: true,
      minPrice: "1499.00",
      maxPrice: "1999.00",
      available: true,
      excluded: true,
      category: "Apparel & Accessories > Shoes",
      featuredImageUrl: "https://cdn.example/featured.jpg",
      images: [{ url: "https://cdn.example/1.jpg", alt: "Side" }],
      metafields: [{ key: "custom.material", value: "Mesh" }],
      options: [{ name: "Size", values: ["8", "9"] }],
    });
  });

  it("counts a product as on the Online Store by publishedAt (password-protected stores have no onlineStoreUrl)", () => {
    const ctx = { currency: "INR", excludedTags: [] };
    expect(toProductRow({ ...product, onlineStoreUrl: null }, rows, ctx)).toMatchObject({ publishedOnline: true, onlineStoreUrl: null });
    expect(toProductRow({ ...product, onlineStoreUrl: null, publishedAt: null }, rows, ctx).publishedOnline).toBe(false);
    // The same rule for the live check before a cart (Admin API product of a variant).
    expect(isOnOnlineStore({ publishedAt: "2026-12-18T06:41:23Z", onlineStoreUrl: null })).toBe(true);
    expect(isOnOnlineStore({ publishedAt: null, onlineStoreUrl: "https://shop.example/products/x" })).toBe(true);
    expect(isOnOnlineStore({ publishedAt: null, onlineStoreUrl: null })).toBe(false);
    expect(isOnOnlineStore(null)).toBe(false);
  });

  it("uses the featured image when there is no media, and treats unknown statuses as draft", () => {
    const row = toProductRow({ ...product, status: "SOMETHING_NEW", tags: [] }, rows, { currency: "INR", excludedTags: [] });
    expect(row.images).toEqual([{ url: "https://cdn.example/featured.jpg", alt: "Shoe" }]);
    expect(row.status).toBe("DRAFT");
    expect(row.available).toBe(false);
    expect(row.excluded).toBe(false);
  });

  it("keeps only public metafields and formats their values", () => {
    const picked = pickMetafields([
      { id: "1", namespace: "custom", key: "cost_price", type: "number_decimal", value: "120" },
      { id: "2", namespace: "global", key: "title_tag", type: "single_line_text_field", value: "SEO" },
      { id: "3", namespace: "custom", key: "colours", type: "list.single_line_text_field", value: '["Red","Blue"]' },
      { id: "4", namespace: "specs", key: "length", type: "dimension", value: '{"value":12.5,"unit":"CENTIMETERS"}' },
      { id: "5", namespace: "custom", key: "rating", type: "rating", value: '{"value":"4.5","scale_min":"1.0","scale_max":"5.0"}' },
      { id: "6", namespace: "custom", key: "data", type: "json", value: "{}" },
      { id: "7", namespace: "custom", key: "supplier_name", type: "single_line_text_field", value: "X Ltd" },
    ]);
    expect(picked).toEqual([
      { key: "custom.colours", value: "Red, Blue" },
      { key: "specs.length", value: "12.5 centimeters" },
      { key: "custom.rating", value: "4.5/5.0" },
    ]);
  });

  it("builds a short search text without repeats or the default variant title", () => {
    const text = buildSearchText({ ...product, tags: ["Sport", "sport"] }, [toVariantRow({ ...variant(1, "10"), title: "Default Title" }, "INR")]);
    expect(text).toContain("running shoe acme");
    expect(text).toContain("8901234567890");
    expect(text).not.toContain("default");
    expect(text.split(" ").filter((w) => w === "sport")).toHaveLength(1);
  });

  it("groups bulk export lines even when a child comes before its product", () => {
    const grouped = groupBulkLines([
      { ...variant(1, "10"), __parentId: product.id },
      product,
      { id: "gid://shopify/MediaImage/1", image: { url: "u" }, __parentId: product.id },
      { id: "gid://shopify/Metafield/1", namespace: "custom", key: "k", type: "boolean", value: "true", __parentId: product.id },
      { id: "gid://shopify/Collection/5" },
      null,
    ]);
    expect(grouped.size).toBe(1);
    const entry = grouped.get(product.id)!;
    expect(entry.product?.title).toBe("Running Shoe");
    expect(entry.variants).toHaveLength(1);
    expect(entry.media).toHaveLength(1);
    expect(entry.metafields).toHaveLength(1);
  });
});

describe("parseShopperQuery (English and Hinglish)", () => {
  it("reads a Hinglish budget, colour, product word and size", () => {
    expect(parseShopperQuery("mujhe 2000 ke andar kala joota chahiye size 9")).toEqual({
      keywords: ["shoes"],
      minPrice: null,
      maxPrice: 2000,
      colours: ["black"],
      sizes: ["9"],
    });
  });

  it("reads a price range written with k and se ... tak", () => {
    expect(parseShopperQuery("red kurta 1.5k se 3k tak")).toEqual({ keywords: ["kurta"], minPrice: 1500, maxPrice: 3000, colours: ["red"], sizes: [] });
  });

  it("does not read model numbers as a budget", () => {
    expect(parseShopperQuery("iphone 15 to 16 case")).toMatchObject({ keywords: ["iphone", "case"], minPrice: null, maxPrice: null });
  });

  it("reads rupee signs, thousands separators and minimum prices", () => {
    expect(parseShopperQuery("watch under ₹5,000")).toMatchObject({ keywords: ["watch"], maxPrice: 5000 });
    expect(parseShopperQuery("shoes above 1000")).toMatchObject({ keywords: ["shoes"], minPrice: 1000, maxPrice: null });
  });

  it("reads letter sizes", () => {
    expect(parseShopperQuery("XL t-shirt")).toMatchObject({ keywords: ["shirt"], sizes: ["xl"] });
  });

  it("treats words like 'constructor' as plain words", () => {
    expect(parseShopperQuery("constructor toy")).toEqual({ keywords: ["constructor", "toy"], minPrice: null, maxPrice: null, colours: [], sizes: [] });
  });
});

describe("stem and language", () => {
  it.each([
    ["shoes", "shoe"],
    ["watches", "watch"],
    ["dresses", "dress"],
    ["berries", "berry"],
    ["glass", "glass"],
    ["bus", "bus"],
  ])("stem(%s) = %s", (word, out) => expect(stem(word)).toBe(out));

  it("spots Hinglish", () => {
    expect(looksHinglish("mujhe kala joota chahiye")).toBe(true);
    expect(looksHinglish("show me black shoes")).toBe(false);
  });
});

describe("detectIntent", () => {
  it.each([
    ["2", { type: "pick", index: 2, qty: 1 }],
    ["#3 x 2", { type: "pick", index: 3, qty: 2 }],
    ["doosra wala", { type: "pick", index: 2, qty: 1 }],
    ["hello", { type: "greet" }],
    ["cart dikhao", { type: "cart" }],
    ["checkout", { type: "checkout" }],
    ["return policy kya hai", { type: "policies" }],
    ["where is my order #1023", { type: "track", orderName: "#1023" }],
    ["compare 1 and 2", { type: "compare" }],
    ["constructor", { type: "search" }],
    ["blue jeans", { type: "search" }],
    ["", { type: "none" }],
  ])("%s", (message, intent) => expect(detectIntent(message)).toEqual(intent));
});

describe("money", () => {
  it("formats amounts, Indian style for INR", () => {
    expect(formatMoney("1499.00", "INR")).toBe("₹1,499");
    expect(formatMoney("1499.5", "INR")).toBe("₹1,499.50");
    expect(formatMoney("100000", "INR")).toBe("₹1,00,000");
    expect(formatMoney("10", "xx")).toBe("$10");
    expect(formatMoney(null, "INR")).toBe("");
  });
  it("compares amounts to the paisa", () => {
    expect(sameMoney("10.00", 10)).toBe(true);
    expect(sameMoney("10.01", "10")).toBe(false);
    expect(sameMoney(null, 0)).toBe(false);
    expect(toAmount("abc")).toBeNull();
    expect(toAmount({ toString: () => "5.5" })).toBe(5.5);
  });
});

describe("buildSearchQuery", () => {
  it("always limits results to the given stores and to sellable products", () => {
    const q = buildSearchQuery({ merchantIds: ["m1", "m2"], keywords: ["Running Shoes"] });
    expect(q.sql).toContain('p."merchantId" IN (?,?)');
    for (const part of ['p."deletedAt" IS NULL', "p.excluded = false", "p.status = 'ACTIVE'", 'p."publishedOnline" = true', "p.available = true"]) {
      expect(q.sql).toContain(part);
    }
    expect(q.values).toEqual(expect.arrayContaining(["m1", "m2", "%running%", "%shoe%"]));
    // Shopper words are parameters, never SQL text.
    expect(q.sql).not.toContain("running");
  });

  it("caps the page size and escapes LIKE wildcards", () => {
    const q = buildSearchQuery({ merchantIds: ["m1"], keywords: [], vendor: "50%_off", limit: 500, offset: -5 });
    expect(q.values.slice(-2)).toEqual([20, 0]);
    expect(q.values).toContain("%50\\%\\_off%");
  });

  it("adds price, size and colour filters only when asked", () => {
    const plain = buildSearchQuery({ merchantIds: ["m1"], keywords: ["shirt"], availableOnly: false });
    expect(plain.sql).not.toContain("p.available = true");
    expect(plain.sql).not.toContain("v.price");
    const filtered = buildSearchQuery({ merchantIds: ["m1"], keywords: ["shirt"], minPrice: 500, maxPrice: 1000, sizes: ["XL"], colours: ["Red"] });
    expect(filtered.sql).toContain("v.price >= ?");
    expect(filtered.sql).toContain("v.price <= ?");
    expect(filtered.values).toEqual(expect.arrayContaining([500, 1000, "xl", "size xl", "%red%"]));
  });
});
